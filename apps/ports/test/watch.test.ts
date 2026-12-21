// An answer that goes on is ended once its person may no longer open the machine (src/watch.ts, program#474).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Standing } from "../src/serve.ts";
import { watched } from "../src/watch.ts";

const pipe = () => new TransformStream<Uint8Array, Uint8Array>();
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** An app's answer that sends a line whenever asked, and never ends by itself. */
function goingOn(): {
  readonly body: ReadableStream<Uint8Array>;
  readonly say: (text: string) => void;
} {
  let say: (text: string) => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      say = (text) => c.enqueue(bytes(text));
    },
  });
  return { body, say: (text) => say(text) };
}

void describe("an answer that goes on", () => {
  void it("passes on unchanged, and never asks when it ends sooner", async () => {
    let asked = 0;
    const out = watched(
      new Response("all of it").body ?? new ReadableStream(),
      pipe(),
      async () => {
        asked += 1;
        return "may";
      },
      20,
    );
    assert.equal(await new Response(out).text(), "all of it");
    await wait(60);
    assert.equal(asked, 0);
  });

  void it("goes on while they may, and ends once they may not", async () => {
    const app = goingOn();
    const answers: Standing[] = ["may", "unknown", "may-not"];
    let asked = 0;
    const out = watched(
      app.body,
      pipe(),
      async () => answers[asked++] ?? "may-not",
      20,
    );
    const reader = out.getReader();
    app.say("one");
    assert.deepEqual((await reader.read()).value, bytes("one"));
    await wait(50);
    app.say("two");
    assert.deepEqual((await reader.read()).value, bytes("two"));
    await wait(80);
    await assert.rejects(async () => {
      for (;;) if ((await reader.read()).done) return;
    });
    assert.equal(asked, 3);
  });

  void it("stops asking when the browser goes away", async () => {
    const app = goingOn();
    let asked = 0;
    const out = watched(
      app.body,
      pipe(),
      async () => {
        asked += 1;
        return "may";
      },
      20,
    );
    await out.cancel();
    await wait(70);
    assert.equal(asked, 0);
  });
});
