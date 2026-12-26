// What repo's Worker keeps in memory of a release file it passes to storage: nothing that grows
// with the file. Uploads in one isolate share its 128 MB, and a count that steps once for each
// small piece a body comes in keeps some of it until the upload ends. Local workerd doesn't enforce
// the 128 MB, so this reads the isolate's heap, with repo's own exactBody(), while the file is still
// coming: its last bytes wait until the heap has been read.
//
// The Worker fetches the file and answers with what R2 would take. Sending it large bodies, or having
// it send them on, sometimes stops partway in local workerd on a Mac, whatever the Worker does with
// them (2026-12-26).
import { once } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPATIBILITY_DATE } from "../../../../config/worker-config.ts";

const MIB = 2 ** 20;
/** Counted in the small pieces it comes in, this much kept 17 to 23 MiB. */
const TOTAL = 512 * MIB;

let release = (): void => {};
let held = Promise.resolve();

/** A file of as many bytes as its path says, its last 4 MiB held until `release` is called. */
const store: Server = createServer((req, res) => {
  const total = Number(req.url?.slice(1));
  const chunk = Buffer.alloc(MIB, 7);
  const send = async (): Promise<void> => {
    res.writeHead(200, { "content-length": total });
    for (let at = 0; at < total; at += chunk.length) {
      if (at === total - 4 * MIB) await held;
      if (!res.write(chunk)) await once(res, "drain");
    }
    res.end();
  };
  send().catch(() => res.destroy());
});

const worker = (port: number): string => `
import { exactBody } from "./exact-body.ts";
let last;
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/whole") return Response.json(await last);
    const file = await fetch("http://127.0.0.1:${String(port)}" + pathname);
    const { readable, whole } = exactBody(file.body, Number(pathname.slice(1)));
    last = whole;
    return new Response(readable);
  },
};`;

let mf: Miniflare;
let url: URL;

beforeAll(async () => {
  store.listen(0, "127.0.0.1");
  await once(store, "listening");
  const address = store.address() as AddressInfo;
  const built = await build({
    stdin: {
      contents: worker(address.port),
      resolveDir: fileURLToPath(new URL("../../../repo/src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "repo",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "repo.js",
            modules: {
              "repo.js": {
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
    inspectorPort: 0,
  });
  url = await mf.ready;
}, 40_000);

afterAll(async () => {
  await mf.dispose();
  store.close();
});

/** What the isolate keeps once what's garbage is gone, in bytes: its JavaScript heap, and the buffers beside it. */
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
        resolve(
          Number(Reflect.get(Object(result), "usedSize")) +
            Number(Reflect.get(Object(result), "backingStorageSize")),
        );
      });
    });
    ws.send(JSON.stringify({ id, method: "Runtime.getHeapUsage" }));
    least = Math.min(least, await answered);
  }
  ws.close();
  return least;
}

/** Passes a file of `total` bytes through, with `pause` before its last ones come: how many came. */
async function pass(
  total: number,
  pause: () => Promise<void>,
): Promise<number> {
  held = new Promise((resolve) => {
    release = resolve;
  });
  const res = await fetch(new URL(`/${String(total)}`, url));
  if (res.body === null) throw new Error("no answer");
  let got = 0;
  let waited = false;
  for await (const chunk of res.body) {
    const piece: unknown = chunk;
    if (!(piece instanceof Uint8Array)) throw new Error("not bytes");
    got += piece.byteLength;
    if (!waited && got > total - 8 * MIB) {
      waited = true;
      await pause();
      release();
    }
  }
  return got;
}

describe("repo's passing of an upload to storage", () => {
  it("keeps nothing that grows with the file", async () => {
    await pass(16 * MIB, async () => {});
    const before = await heap();
    let during = Number.POSITIVE_INFINITY;
    const got = await pass(TOTAL, async () => {
      during = await heap();
    });
    expect(got).toBe(TOTAL);
    expect(await (await fetch(new URL("/whole", url))).json()).toBe(true);
    expect(during - before).toBeLessThan(4 * MIB);
  }, 40_000);
});
