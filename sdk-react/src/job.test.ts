import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { attachJob, createJob, type CodegenState } from "./job";

type Reply = (res: ServerResponse) => void;

let server: Server;
let base: string;
let requests: string[];
let bodies: string[];
let createReplies: Reply[];
let jobReplies: Reply[];
let states: CodegenState[];

// `retry` shortens the 3 s that `EventSource` waits before it reconnects.
const stream = (res: ServerResponse) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("retry: 5\n\n");
};
const send = (res: ServerResponse, type: string, data: object = {}) =>
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const queueing = (res: ServerResponse) =>
  send(res, "queueing", { payload: { sessionId: "job-1" } });
const done = (res: ServerResponse) =>
  send(res, "done", { payload: { sessionId: "job-1", tokenUsage: 1 } });

/** The connection breaks once the client got the given events. */
const dropAfter =
  (...events: Reply[]): Reply =>
  (res) => {
    stream(res);
    events.forEach((event) => event(res));
    setTimeout(() => res.destroy(), 20);
  };
/** The server sends the given events and ends the stream. */
const endAfter =
  (...events: Reply[]): Reply =>
  (res) => {
    stream(res);
    events.forEach((event) => event(res));
    res.end();
  };
const refuse =
  (status: number, body = ""): Reply =>
  (res) => {
    res.writeHead(status);
    res.end(body);
  };
const jobNotFound = refuse(
  404,
  JSON.stringify({ type: "error", payload: { message: "Job not found" } })
);

const params = { prompt: "x", animaAccessToken: "token" } as never;
const onState = (state: CodegenState) => states.push(state);
const create = (jobsUrl: string | undefined = `${base}/jobs`) =>
  createJob(`${base}/create`, "POST", params, onState, jobsUrl);
/** Long enough for several reconnects at `retry: 5`. */
const waitForLateRequests = () =>
  new Promise((resolve) => setTimeout(resolve, 100));

beforeEach(async () => {
  requests = [];
  bodies = [];
  createReplies = [];
  jobReplies = [];
  states = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});

  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(body);
      const replies = req.url === "/create" ? createReplies : jobReplies;
      // The last reply repeats.
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      (reply ?? refuse(418))(res);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
});

test.each([
  "P2C Processing Error",
  "Error in the p2c route",
  "Job cancelled",
  "Error",
])(
  'a server error called "%s" ends the job and is reported once',
  async (name) => {
    createReplies = [
      endAfter(queueing, (res) =>
        send(res, "error", { payload: { name, message: "Unknown" } })
      ),
    ];

    const { result, error } = await create();
    await waitForLateRequests();

    expect(result).toBeNull();
    expect(error).toMatchObject({ name, message: "Unknown" });
    expect(requests).toEqual(["POST /create"]);
    expect(states.filter(({ status }) => status === "error")).toHaveLength(1);
  }
);

test("an aborted job ends once and is not started again", async () => {
  createReplies = [endAfter(queueing, (res) => send(res, "aborted"))];

  const { error } = await create();
  await waitForLateRequests();

  expect(error).toMatchObject({ name: "Aborted" });
  expect(states.at(-1)).toMatchObject({
    status: "aborted",
    jobSessionId: "job-1",
  });
  expect(requests).toEqual(["POST /create"]);
});

test("a dropped connection resumes the same job", async () => {
  const progress = { progressMessages: [{ id: "1", title: "Reading" }] };
  createReplies = [
    dropAfter(queueing, (res) =>
      send(res, "progress_messages_updated", { payload: progress })
    ),
  ];
  jobReplies = [endAfter(done)];

  const { result, error } = await create();
  await waitForLateRequests();

  expect(error).toBeNull();
  expect(result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toEqual(["POST /create", "POST /jobs/job-1"]);
  expect(JSON.parse(bodies[1])).toMatchObject({ animaAccessToken: "token" });
  expect(states.at(-1)).toMatchObject({ status: "success", ...progress });
});

test.each([
  {
    name: "Connection",
    message: "Connection closed before the 'done' message",
  },
  { name: "TypeError", message: "terminated" },
  { name: "TypeError", message: "fetch failed" },
])("resumes the job when our server lost the API ($name)", async (payload) => {
  createReplies = [
    endAfter(queueing, (res) => send(res, "error", { payload })),
  ];
  jobReplies = [endAfter(done)];

  const { result } = await create();

  expect(result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toEqual(["POST /create", "POST /jobs/job-1"]);
});

test("keeps trying to resume while the server is restarting", async () => {
  createReplies = [dropAfter(queueing)];
  jobReplies = [refuse(503), refuse(502), endAfter(done)];

  const { result } = await create();

  expect(result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toEqual([
    "POST /create",
    ...Array(3).fill("POST /jobs/job-1"),
  ]);
});

test("stops trying to resume after 10 attempts", async () => {
  createReplies = [dropAfter(queueing)];
  jobReplies = [refuse(503)];

  const { error } = await create();
  await waitForLateRequests();

  expect(error).toMatchObject({ name: "Connection" });
  expect(states.at(-1)?.status).toBe("error");
  expect(requests).toEqual([
    "POST /create",
    ...Array(10).fill("POST /jobs/job-1"),
  ]);
});

test("keeps trying to resume while our server can't reach the API", async () => {
  createReplies = [dropAfter(queueing)];
  jobReplies = [
    endAfter((res) =>
      send(res, "error", {
        payload: { name: "TypeError", message: "fetch failed" },
      })
    ),
  ];

  const { error } = await create();
  await waitForLateRequests();

  expect(error).toMatchObject({ name: "Connection" });
  expect(requests).toHaveLength(11);

  requests = [];
  jobReplies.push(endAfter(done));
  expect((await create()).result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toEqual([
    "POST /create",
    ...Array(2).fill("POST /jobs/job-1"),
  ]);
});

test("only counts failed attempts in a row", async () => {
  const start: Reply = (res) => send(res, "start", { sessionId: "job-1" });
  const failures = Array(6).fill(refuse(503));
  createReplies = [dropAfter(queueing)];
  jobReplies = [...failures, dropAfter(start), ...failures, endAfter(done)];

  const { result } = await create();

  expect(result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toHaveLength(15);
});

test("reports a job that is gone when resuming it", async () => {
  createReplies = [dropAfter(queueing)];
  jobReplies = [jobNotFound];

  const { error } = await create();
  await waitForLateRequests();

  expect(error).toMatchObject({ message: "Job not found", status: 404 });
  expect(states.at(-1)).toMatchObject({
    status: "error",
    jobSessionId: "job-1",
  });
  expect(requests).toEqual(["POST /create", "POST /jobs/job-1"]);
});

test("does not create again when the connection drops before the job has an id", async () => {
  createReplies = [dropAfter()];

  const { error } = await create();
  await waitForLateRequests();

  expect(error).toMatchObject({ name: "Connection" });
  expect(requests).toEqual(["POST /create"]);
});

test("does not create again when there is no response at all", async () => {
  createReplies = [(res) => res.destroy()];

  const { error } = await create();

  expect(error).toMatchObject({ name: "Connection" });
  expect(requests).toEqual(["POST /create"]);
}, 10_000);

test("does not create again without a jobsUrl", async () => {
  createReplies = [dropAfter(queueing)];

  const { error } = await create("");
  await waitForLateRequests();

  expect(error).toMatchObject({ name: "Connection" });
  expect(requests).toEqual(["POST /create"]);
});

test("rejects when the create request is refused", async () => {
  createReplies = [refuse(403, "Not allowed")];

  await expect(create()).rejects.toMatchObject({
    name: "Request failed",
    message: "Not allowed",
    status: 403,
  });
  expect(requests).toEqual(["POST /create"]);
});

test("attachJob resumes after a dropped connection", async () => {
  jobReplies = [
    dropAfter((res) => send(res, "start", { sessionId: "job-1" })),
    refuse(503),
    endAfter(done),
  ];

  const { result } = await attachJob(`${base}/jobs/job-1`, params, onState);

  expect(result).toMatchObject({ sessionId: "job-1" });
  expect(requests).toEqual(Array(3).fill("POST /jobs/job-1"));
});

test("attachJob rejects when the job is gone", async () => {
  jobReplies = [jobNotFound];

  await expect(
    attachJob(`${base}/jobs/job-1`, params, onState)
  ).rejects.toMatchObject({ message: "Job not found" });
});
