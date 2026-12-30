import {
  AnimaSDKResult,
  CodegenError,
  GetCodeFromWebsiteParams,
  GetCodeParams,
  ProgressMessage,
  StreamCodgenMessage,
  JobType,
  GetCodeFromPromptParams,
} from "@animaapp/anima-sdk";
import { EventSource } from "eventsource";
import { arrayBufferToBase64 } from "./utils";

type Status = "idle" | "pending" | "success" | "aborted" | "error";

type TaskStatus = "pending" | "running" | "finished";

export type CodegenState = {
  status: Status;
  error: CodegenError | null;
  result: AnimaSDKResult | null;
  progressMessages: ProgressMessage[];
  tasks: {
    fetchDesign: { status: TaskStatus };
    codeGeneration: { status: TaskStatus; progress: number };
    uploadAssets: { status: TaskStatus };
  };
  jobSessionId: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jobStatus: Record<string, any>;
  jobType: JobType | null;
};

export const initialProgress: CodegenState = {
  status: "idle",
  error: null,
  result: null,
  progressMessages: [],
  tasks: {
    fetchDesign: { status: "pending" },
    codeGeneration: { status: "pending", progress: 0 },
    uploadAssets: { status: "pending" },
  },
  jobSessionId: null,
  jobStatus: {},
  jobType: null,
};

type StreamMessageByType<T extends StreamCodgenMessage["type"]> = Extract<
  StreamCodgenMessage,
  { type: T }
>;

const MAX_RETRIES_AFTER_ERROR = 10; // How many times in a row can we tolerate transient errors before terminating the request

const ASSET_DOWNLOAD_TIMEOUT_MS = 60_000; // A stuck image must not keep the job from finishing

type LocalAssetsStorage =
  | { strategy: "local"; path: string }
  | { strategy: "local"; filePath: string; referencePath: string };

export type UseAnimaParams =
  | (Omit<GetCodeParams, "assetsStorage"> & {
      assetsStorage?: GetCodeParams["assetsStorage"] | LocalAssetsStorage;
    })
  | (Omit<GetCodeFromPromptParams, "assetsStorage"> & {
      assetsStorage?:
        | GetCodeFromPromptParams["assetsStorage"]
        | LocalAssetsStorage;
    })
  | (Omit<GetCodeFromWebsiteParams, "assetsStorage"> & {
      assetsStorage?:
        | GetCodeFromWebsiteParams["assetsStorage"]
        | LocalAssetsStorage;
    });

const getAssetsLocalStrategyParams = (
  localAssetsStorage: LocalAssetsStorage
) => {
  if ("path" in localAssetsStorage) {
    return {
      filePath: localAssetsStorage.path.replace(/^\//, ""),
      referencePath:
        localAssetsStorage.path === "/" ? "" : localAssetsStorage.path, // Workaround to avoid duplicated slashes in the URL. Ideally, the fix should be done in Codegen.
    };
  }

  return {
    filePath: localAssetsStorage.filePath.replace(/^\//, ""),
    referencePath:
      localAssetsStorage.referencePath === "/"
        ? ""
        : localAssetsStorage.referencePath,
  };
};

type StreamErrorPayload = StreamMessageByType<"error">["payload"];

// Our server lost its own connection to the API. The job itself may still be running.
const isUpstreamConnectionLoss = (payload: StreamErrorPayload | undefined) =>
  payload?.name === "Connection" ||
  (payload?.name === "TypeError" &&
    ["terminated", "fetch failed"].includes(payload.message));

const subscribeToJobStream = ({
  url,
  method,
  body,
  getReconnectUrl,
  stateUpdated,
}: {
  url: string;
  method: string;
  body: string;
  /** Where to resume the job after a dropped connection. `null` if it can't be resumed. */
  getReconnectUrl: (jobSessionId: string | null) => string | null;
  stateUpdated: (state: CodegenState) => void;
}) => {
  const state = structuredClone(initialProgress);
  state.status = "pending";
  stateUpdated({ ...state });

  return new Promise<{
    result: AnimaSDKResult | null;
    error: CodegenError | null;
  }>((resolve, reject) => {
    const result: Partial<AnimaSDKResult> = {};
    let settled = false;
    let isFirstRequest = true;
    let errorCount = 0;
    let lastResponse: Response | undefined;

    // TODO: We have two workarounds here because of limitations on the `eventsource` package:
    // 1. We need to use the `fetch` function from the `EventSource` constructor to send the request with the correct method and body (https://github.com/EventSource/eventsource/issues/316#issuecomment-2525315835).
    // 2. We need to store the last response to read the body of a failed one, since it isn't exported by the package (https://github.com/EventSource/eventsource/blob/8aa7057bccd7fb819372a3b2c1292e7b53424d52/src/EventSource.ts#L348-L376)
    // We might need to use other library, or do it from our self, to improve the code quality.
    const es = new EventSource(url, {
      fetch: async (_url, init) => {
        // `EventSource` calls this again to reconnect. Only the first call may use `url`:
        // sending a create request again could start, and bill, a second job.
        const isReconnect = !isFirstRequest;
        isFirstRequest = false;

        const target = isReconnect ? getReconnectUrl(state.jobSessionId) : url;
        if (!target) {
          throw new Error("The job can't be resumed");
        }

        const response = await fetch(target, {
          ...init,
          method: isReconnect ? "POST" : method,
          body,
        });

        // `EventSource` gives up on any HTTP error, but the server may be back in a moment. Throwing makes it try again.
        if (
          isReconnect &&
          (response.status === 429 || response.status >= 500)
        ) {
          throw new Error(`Could not reconnect (status ${response.status})`);
        }

        lastResponse = response;
        return response;
      },
    });

    const fail = (
      error: CodegenError,
      status: "error" | "aborted" = "error"
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      es.close();

      state.status = status;
      state.error = error;
      stateUpdated({ ...state });

      resolve({ result: null, error });
    };

    // Add specific event listeners
    es.addEventListener("set_job_type", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"set_job_type">;
      state.jobType = message.payload.jobType;
      stateUpdated({ ...state });
    });

    es.addEventListener("start", (event) => {
      // The server sends this first when we resume a job, so the connection works again.
      errorCount = 0;

      const message = JSON.parse(event.data) as StreamMessageByType<"start">;
      result.sessionId = message.sessionId;

      state.tasks.fetchDesign.status = "running";
      state.jobSessionId = message.sessionId;
      stateUpdated({ ...state });
    });

    es.addEventListener("queueing", (event) => {
      const message = JSON.parse(event.data) as StreamMessageByType<"queueing">;

      state.jobSessionId = message.payload.sessionId;
      stateUpdated({ ...state });
    });

    es.addEventListener("pre_codegen", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"pre_codegen">;
      if (message.message === "Anima model built") {
        state.tasks.fetchDesign.status = "finished";
        state.tasks.codeGeneration.status = "running";
        state.tasks.uploadAssets.status = "running";
        stateUpdated({ ...state });
      }
    });

    es.addEventListener("figma_metadata", (e) => {
      const message = JSON.parse(
        e.data
      ) as StreamMessageByType<"figma_metadata">;
      result.figmaFileName = message.figmaFileName;
      result.figmaSelectedFrameName = message.figmaSelectedFrameName;
    });

    es.addEventListener("aborted", () => {
      fail(new CodegenError({ name: "Aborted", reason: "Unknown" }), "aborted");
    });

    es.addEventListener("generating_code", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"generating_code">;
      if (message.payload.status === "success") {
        result.files = message.payload.files;
      }

      if (message.payload.status === "failure") {
        const errorContent = message.payload.files?.error?.content;
        fail(
          new CodegenError({
            name: "Generation failed",
            reason: "Code generation failed",
            detail: errorContent,
          })
        );
        return;
      }

      state.tasks.codeGeneration.progress = message.payload.progress;
      state.tasks.codeGeneration.status = "running";
      stateUpdated({ ...state });
    });

    es.addEventListener("progress_messages_updated", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"progress_messages_updated">;

      state.progressMessages = message.payload.progressMessages;
      stateUpdated({ ...state });
    });

    es.addEventListener("job_status_updated", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"job_status_updated">;

      state.jobStatus = message.payload.jobStatus;
      stateUpdated({ ...state });
    });

    es.addEventListener("codegen_completed", () => {
      state.tasks.codeGeneration.status = "finished";
      stateUpdated({ ...state });
    });

    es.addEventListener("generation_completed", () => {
      state.tasks.codeGeneration.status = "finished";
      stateUpdated({ ...state });
    });

    es.addEventListener("assets_uploaded", () => {
      state.tasks.uploadAssets.status = "finished";
      stateUpdated({ ...state });
    });

    es.addEventListener("assets_list", (event) => {
      const message = JSON.parse(
        event.data
      ) as StreamMessageByType<"assets_list">;

      result.assets = message.payload.assets;
    });

    es.addEventListener("error", async (event: ErrorEvent | MessageEvent) => {
      if (settled) {
        return;
      }

      // The server says that the job failed. That is final, whatever the error is called.
      if (event instanceof MessageEvent) {
        let payload: StreamErrorPayload | undefined;
        try {
          payload = JSON.parse(event.data).payload;
        } catch {}

        if (
          isUpstreamConnectionLoss(payload) &&
          getReconnectUrl(state.jobSessionId)
        ) {
          // The server closes the stream next, which is handled below as a dropped connection.
          return;
        }

        fail(
          new CodegenError({
            name: payload?.name ?? "Unknown error",
            reason: payload?.message ?? "Unknown",
            status: payload?.status,
            detail: payload?.detail,
          })
        );
        return;
      }

      // The request was refused, for example because the job is not running anymore.
      if (lastResponse && !lastResponse.ok) {
        const { status } = lastResponse;
        let errorMessage = "";
        try {
          errorMessage = await lastResponse.text();
          const errorPayloadJson = JSON.parse(errorMessage);
          if (errorPayloadJson?.payload?.message) {
            errorMessage = errorPayloadJson.payload.message;
          }
        } catch {}

        const error = new CodegenError({
          name: "Request failed",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          reason: errorMessage as any,
          status,
        });

        if (state.jobSessionId) {
          fail(error);
        } else {
          settled = true;
          reject(error);
        }
        return;
      }

      // The connection dropped. `EventSource` connects again by itself, unless we close it.
      errorCount++;
      console.warn(
        `Lost the connection during code generation (attempt ${errorCount} / ${MAX_RETRIES_AFTER_ERROR})`,
        event
      );

      if (
        es.readyState === es.CLOSED ||
        !getReconnectUrl(state.jobSessionId) ||
        errorCount > MAX_RETRIES_AFTER_ERROR
      ) {
        fail(
          new CodegenError({
            name: "Connection",
            reason: "Connection closed before the 'done' message",
          })
        );
      }
    });

    es.addEventListener("done", (event) => {
      if (settled) {
        return;
      }

      const message = JSON.parse(event.data) as StreamMessageByType<"done">;
      settled = true;
      // Close the stream now, otherwise `EventSource` reconnects once the server ends it.
      es.close();

      result.tokenUsage = message.payload.tokenUsage;
      result.sessionId = message.payload.sessionId;

      state.status = "success";
      state.result = result as AnimaSDKResult;
      stateUpdated({ ...state });

      resolve({ result: result as AnimaSDKResult, error: null });
    });
  });
};

export const createJob = async <T extends UseAnimaParams = UseAnimaParams>(
  url: string,
  method: string,
  params: T,
  stateUpdated: (state: CodegenState) => void,
  jobsUrl?: string
) => {
  const initialParams = structuredClone(params);

  if (params.assetsStorage?.strategy === "local") {
    const { referencePath } = getAssetsLocalStrategyParams(
      params.assetsStorage
    );
    params.assetsStorage = { strategy: "external", url: referencePath };
  }

  const { result: rawResult, error } = await subscribeToJobStream({
    url,
    method,
    body: JSON.stringify(params),
    getReconnectUrl: (jobSessionId) =>
      jobsUrl && jobSessionId ? `${jobsUrl}/${jobSessionId}` : null,
    stateUpdated,
  });

  if (error || !rawResult) {
    return { result: null, error };
  }

  const result = structuredClone(rawResult);
  await downloadResultAssets(result, initialParams);

  return { result, error: null };
};

export const attachJob = async <T extends UseAnimaParams = UseAnimaParams>(
  url: string,
  params: T,
  stateUpdated: (state: CodegenState) => void
) => {
  const initialParams = structuredClone(params);

  const { result: rawResult, error } = await subscribeToJobStream({
    url,
    method: "POST",
    body: JSON.stringify(params),
    getReconnectUrl: () => url,
    stateUpdated,
  });

  if (error || !rawResult) {
    return { result: null, error };
  }

  const result = structuredClone(rawResult);
  await downloadResultAssets(result, initialParams);

  return { result, error: null };
};

const downloadResultAssets = async <T extends UseAnimaParams = UseAnimaParams>(
  result: AnimaSDKResult,
  params: T
): Promise<void> => {
  // Ideally, we should download the assets within the `assets_uploaded` event handler, since it'll improve the performance.
  // But for some reason, it doesn't work. So, we download the assets here.
  if (params.assetsStorage?.strategy === "local" && result.assets?.length) {
    const { filePath } = getAssetsLocalStrategyParams(params.assetsStorage);

    const downloadAssetsPromises = result.assets.map(
      async (asset: { name: string; url: string }) => {
        const response = await fetch(asset.url, {
          signal: AbortSignal.timeout(ASSET_DOWNLOAD_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(
            `Failed to download the asset "${asset.name}" (status ${response.status})`
          );
        }
        const buffer = await response.arrayBuffer();
        return {
          assetName: asset.name,
          base64: arrayBufferToBase64(buffer),
        };
      }
    );

    const assets = await Promise.allSettled(downloadAssetsPromises);
    for (const assetPromise of assets) {
      const assetsList: Record<string, string> = {};
      if (assetPromise.status === "fulfilled") {
        const { assetName, base64 } = assetPromise.value;

        assetsList[assetName] = base64;

        const assetPath = filePath ? `${filePath}/${assetName}` : assetName;
        result.files[assetPath] = {
          content: base64,
          isBinary: true,
        };
      } else {
        console.warn("Could not download an asset", assetPromise.reason);
      }
    }
  }
};
