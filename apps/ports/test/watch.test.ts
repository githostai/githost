// An answer that goes on is ended once its person may no longer open the machine (src/watch.ts, program#474).
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Standing } from "../src/serve.ts";
import { watched } from "../src/watch.ts";

const pipe = () => new TransformStream<Uint8Array, Uint8Array>();
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** How often it asks, on a clock that only the test moves, so a busy machine changes nothing. */
const EVERY = 20;

/** Move the clock on to the next time it would ask, and let what that sets off finish. */
async function nextCheck(t: TestContext): Promise<void> {
  t.mock.timers.tick(EVERY);
  await settled();
}

const settled = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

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
  void it("passes on unchanged, and never asks when it ends sooner", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let asked = 0;
    const out = watched(
      new Response("all of it").body ?? new ReadableStream(),
      pipe(),
      async () => {
        asked += 1;
        return "may";
      },
      EVERY,
    );
    assert.equal(await new Response(out).text(), "all of it");
    await settled();
    await nextCheck(t);
    assert.equal(asked, 0);
  });

  void it("goes on while they may, and ends once they may not", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const app = goingOn();
    const answers: Standing[] = ["may", "unknown", "may-not"];
    let asked = 0;
    const out = watched(
      app.body,
      pipe(),
      async () => answers[asked++] ?? "may-not",
      EVERY,
    );
    const reader = out.getReader();
    app.say("one");
    assert.deepEqual((await reader.read()).value, bytes("one"));
    await nextCheck(t);
    await nextCheck(t);
    assert.equal(asked, 2);
    app.say("two");
    assert.deepEqual((await reader.read()).value, bytes("two"));
    await nextCheck(t);
    await assert.rejects(reader.read());
    await nextCheck(t);
    assert.equal(asked, 3);
  });

  void it("stops asking when the browser goes away", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const app = goingOn();
    let asked = 0;
    const out = watched(
      app.body,
      pipe(),
      async () => {
        asked += 1;
        return "may";
      },
      EVERY,
    );
    await nextCheck(t);
    assert.equal(asked, 1);
    await out.cancel();
    await settled();
    await nextCheck(t);
    assert.equal(asked, 1);
  });
});
