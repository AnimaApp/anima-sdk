import { afterEach, describe, expect, it, vi } from "vitest";
import { Anima } from "./anima";

const FIGMA_FILE_URL = "https://api.figma.com/v1/files/file-1";

/** Figma answers with a page that has one frame ("1:2") and one text ("1:3"); Anima finishes at once. */
const stubFetch = () => {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (`${input}`.startsWith(FIGMA_FILE_URL)) {
      return new Response(
        JSON.stringify({
          document: {
            id: "0:0",
            type: "DOCUMENT",
            children: [
              {
                id: "0:1",
                type: "CANVAS",
                children: [
                  { id: "1:2", type: "FRAME", children: [] },
                  { id: "1:3", type: "TEXT" },
                ],
              },
            ],
          },
        })
      );
    }

    const done = { type: "done", payload: { sessionId: "s-1", tokenUsage: 0 } };
    return new Response(`data: ${JSON.stringify(done)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", fetch);

  const urls = () => fetch.mock.calls.map(([input]) => new URL(`${input}`));
  return {
    figmaUrls: () => urls().filter((url) => url.host === "api.figma.com"),
    codegenUrls: () => urls().filter((url) => url.pathname === "/v1/codegen"),
  };
};

const generateCode = (nodesId: string[]) =>
  new Anima({
    apiBaseAddress: "https://api.example.com",
    auth: { token: "token-1", teamId: "team-1" },
  }).generateCode({
    fileKey: "file-1",
    figmaToken: "figu_test-token",
    nodesId,
    settings: { language: "typescript", framework: "react", styling: "tailwind" },
  });

afterEach(() => vi.unstubAllGlobals());

describe("Anima.generateCode", () => {
  it("downloads only the selected nodes from Figma to validate them", async () => {
    const { figmaUrls, codegenUrls } = stubFetch();

    await generateCode(["1:2", "0:1"]);

    expect(figmaUrls()).toHaveLength(1);
    expect(figmaUrls()[0].searchParams.get("ids")).toBe("1:2,0:1");
    expect(codegenUrls()).toHaveLength(1);
  });

  it("still rejects a node that cannot be turned into code, before calling the API", async () => {
    const { codegenUrls } = stubFetch();

    await expect(generateCode(["1:3"])).rejects.toMatchObject({
      message: "Selected node type is not supported",
    });
    expect(codegenUrls()).toHaveLength(0);
  });
});
