import { afterEach, expect, it, vi } from "vitest";
import { Anima } from "./anima";
import { attachToGenerationJobResponseEventStream } from "./dataStream";

afterEach(() => vi.unstubAllGlobals());

it("forwards an aborted job when reattached, and ends the stream", async () => {
  const cancel = vi.fn();
  // The API leaves its stream open after an abort.
  const body = new ReadableStream({
    start: (controller) =>
      [{ type: "start", sessionId: "job-1" }, { type: "aborted" }].forEach(
        (event) =>
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
          )
      ),
    cancel,
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  const anima = new Anima({ auth: { token: "token-1", teamId: "team-1" } });

  const response = await attachToGenerationJobResponseEventStream(anima, {
    sessionId: "job-1",
  });
  const text = await response.text();

  expect(text.match(/^event: .*$/gm)).toEqual([
    "event: start",
    "event: aborted",
  ]);
  expect(cancel).toHaveBeenCalledOnce();
});
