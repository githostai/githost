// What repo's Worker keeps in memory of a pack it relays from storage: nothing that grows with the
// pack. Every clone in an isolate shares its 128 MB, and a JavaScript stream piped into the answer
// kept about 100 bytes for each 4 KiB chunk until it ended (githost#1116). Local workerd doesn't enforce the 128 MB, so this
// reads the isolate's heap, with repo's own answer() and followAnswer(), while the pack is still
// going: its last bytes wait until the heap has been read.
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPATIBILITY_DATE } from "../../../../config/worker-config.ts";

const MIB = 2 ** 20;
const PART = 32 * MIB;
/** Part 0 of 1 MiB, then eight of 32: relayed the old way, this kept about 8 MiB. */
const PARTS = 9;
const TOTAL = MIB + (PARTS - 1) * PART;
const FILL = 7;

/** The parts as storage has them, the last one's last 4 MiB held until `release` is called. */
let release = (): void => {};
const held = new Promise<void>((resolve) => {
  release = resolve;
});

const store: Server = createServer((req, res) => {
  const n = Number(req.url?.slice(1));
  const size = n === 0 ? MIB : PART;
  const chunk = Buffer.alloc(MIB, FILL);
  const send = async (): Promise<void> => {
    res.writeHead(200, { "content-length": size });
    for (let at = 0; at < size; at += chunk.length) {
      if (n === PARTS - 1 && at === size - 4 * chunk.length) await held;
      if (!res.write(chunk)) await once(res, "drain");
    }
    res.end();
  };
  send().catch(() => res.destroy());
});

const repoWorker = (port: number): string => `
import { answer } from "./git-answer.ts";
import { followAnswer } from "./follow.ts";
const line = (v) => new TextEncoder().encode(JSON.stringify(v) + "\\n");
const hash = "a".repeat(64);
export default {
  async fetch() {
    const bucket = {
      async get(key) {
        const res = await fetch("http://127.0.0.1:${String(port)}/" + key.split("/").at(-1));
        return { size: Number(res.headers.get("content-length")), body: res.body };
      },
    };
    const done = { done: true, total: ${String(TOTAL)}, trailer: "07".repeat(20), parts: ${String(PARTS)} };
    return answer([
      followAnswer(
        {
          bucket,
          repo: "r7",
          prefix: "flights/r7/" + hash,
          plan: { hash, part0: ${String(MIB)}, size: ${String(PART)}, count: 32 },
          open: async () => new Response(JSON.stringify(done) + "\\n").body,
        },
        { progress: (text) => line({ progress: text }), pack: line({ pack: true }) },
      ),
    ]);
  },
};`;

/** git's Worker reads the answer in its own slices, as it does a clone's. */
const GIT = `
import { sliced } from "./sliced.ts";
export default {
  async fetch(request, env) {
    return new Response(sliced((await env.REPO.fetch("http://repo/")).body));
  },
};`;

async function bundle(contents: string, dir: string): Promise<string> {
  const built = await build({
    stdin: {
      contents,
      resolveDir: fileURLToPath(new URL(dir, import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  return built.outputFiles[0]?.text ?? "";
}

let mf: Miniflare;
let url: URL;

beforeAll(async () => {
  store.listen(0, "127.0.0.1");
  await once(store, "listening");
  const address = store.address() as AddressInfo;
  const repo = await bundle(repoWorker(address.port), "../../../repo/src/git");
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "git",
          compatibilityDate: COMPATIBILITY_DATE,
          env: { REPO: { type: "worker", worker: "repo" } },
          manifest: {
            mainModule: "git.js",
            modules: {
              "git.js": {
                type: "esm",
                contents: await bundle(GIT, "../../src"),
              },
            },
          },
        },
      },
      {
        config: {
          name: "repo",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "repo.js",
            modules: {
              "repo.js": {
                type: "esm",
                contents: repo,
              },
            },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
    inspectorPort: 0,
  });
  url = await mf.ready;
}, 60_000);

afterAll(async () => {
  release();
  await mf.dispose();
  store.close();
});

/** repo's isolate's JavaScript heap once what's garbage is gone, in bytes. */
async function heap(): Promise<number> {
  const inspector = await mf.getInspectorURL();
  const ws = new WebSocket(new URL("/core:user:repo", inspector));
  await once(ws, "open");
  // Collected first; its own answer comes only when the isolate next runs, so it isn't waited for.
  ws.send(JSON.stringify({ id: 1, method: "HeapProfiler.collectGarbage" }));
  let least = Number.POSITIVE_INFINITY;
  for (let id = 2; id < 7; id++) {
    await new Promise((r) => setTimeout(r, 200));
    const answered = new Promise<number>((resolve) => {
      ws.addEventListener("message", (m: MessageEvent) => {
        const data: unknown = m.data;
        const said: unknown = JSON.parse(String(data));
        if (Reflect.get(Object(said), "id") !== id) return;
        const result: unknown = Reflect.get(Object(said), "result");
        resolve(Number(Reflect.get(Object(result), "usedSize")));
      });
    });
    ws.send(JSON.stringify({ id, method: "Runtime.getHeapUsage" }));
    least = Math.min(least, await answered);
  }
  ws.close();
  return least;
}

describe("repo's relay of a stored pack", () => {
  it("keeps nothing that grows with the pack", async () => {
    const before = await heap();
    const res = await fetch(url);
    if (res.body === null) throw new Error("no answer");
    let got = 0;
    let during: number | undefined;
    for await (const chunk of res.body) {
      const piece: unknown = chunk;
      if (!(piece instanceof Uint8Array)) throw new Error("not bytes");
      got += piece.byteLength;
      if (during === undefined && got > TOTAL - 8 * MIB) {
        during = await heap();
        release();
      }
    }
    expect(got).toBe('{"pack":true}\n'.length + TOTAL);
    expect(during).toBeDefined();
    expect((during ?? 0) - before).toBeLessThan(2 * MIB);
  }, 120_000);
});
