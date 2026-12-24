// engine-size.ts untilRead in the Workers runtime, whose own streams it is made of: the engine's answer
// passes through one on its way to whoever asked.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

const WORKER = `import { untilRead } from "./engine-size.ts";
/** One byte, then nothing more until \`ms\` have passed. */
const slow = (ms) => {
  const { readable, writable } = new IdentityTransformStream();
  const write = async () => {
    const w = writable.getWriter();
    await w.write(new Uint8Array([46]));
    await scheduler.wait(ms);
    await w.close();
  };
  write().catch(() => undefined);
  return readable;
};
/** The Container's stand-in: its body comes over a call, as a Container's does. */
const CASES = {
  async whole(from) {
    let done = 0;
    const text = await new Response(untilRead(from, undefined, () => done++)).text();
    await scheduler.wait(10);
    return { text, done };
  },
  async left(from) {
    const caller = new AbortController();
    const began = Date.now();
    const ended = new Promise((done) => {
      const reader = untilRead(from, undefined, () => done("let go"), caller.signal).getReader();
      reader.read().then(() => { caller.abort(); return reader.read(); }).catch(() => undefined);
    });
    return { ended: await Promise.race([ended, scheduler.wait(2_000).then(() => "held")]), ms: Date.now() - began };
  },
};
export default {
  async fetch(request, env) {
    const name = new URL(request.url).pathname.slice(1);
    if (name === "box-soon") return new Response(slow(1));
    if (name === "box-late") return new Response(slow(10_000));
    const box = await env.SELF.fetch(name === "left" ? "http://x/box-late" : "http://x/box-soon");
    return Response.json(await CASES[name](box.body));
  },
};`;

void describe("untilRead, in the Workers runtime", () => {
  let mf: Miniflare;

  before(async () => {
    const built = await build({
      stdin: {
        contents: WORKER,
        resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      external: ["cloudflare:*"],
      write: false,
    });
    mf = new Miniflare({
      workers: [
        {
          config: {
            name: "until-read",
            compatibilityDate: COMPATIBILITY_DATE,
            env: { SELF: { type: "worker", worker: "until-read" } },
            manifest: {
              mainModule: "w.js",
              modules: {
                "w.js": {
                  type: "esm",
                  contents: built.outputFiles[0]?.text ?? "",
                },
              },
            },
          },
        },
      ],
      cf: false,
      enableDevRegistry: false,
    });
    await mf.ready;
  });

  after(async () => {
    await mf.dispose();
  });

  const ask = async (name: string): Promise<unknown> =>
    (await mf.dispatchFetch(`http://x/${name}`)).json();

  void it("hands an answer on whole, and says once that it was read", async () => {
    assert.deepEqual(await ask("whole"), { text: ".", done: 1 });
  });

  void it("lets go of an answer that has stalled as soon as its caller leaves", async () => {
    const said = await ask("left");
    assert.equal(Reflect.get(Object(said), "ended"), "let go");
  });
});
