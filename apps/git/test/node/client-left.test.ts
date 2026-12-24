// Who hears, in the Workers runtime, that whoever fetched has gone: git's Worker, repo's behind its
// binding, and a Durable Object behind that, as a fetch passes them on its way to the engine.
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { COMPATIBILITY_DATE } from "../../../../config/worker-config.ts";

/** Each Worker keeps what it prints, for `/said`. */
const KEPT = `import { sayWhenLeft } from "./client-left.ts";
const said = [];
console.log = (line) => { said.push(line); };
`;

const GIT = `${KEPT}
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/said")
      return Response.json([...said, ...(await (await env.REPO.fetch(request.url)).json())]);
    sayWhenLeft(request, "git " + pathname);
    // As renderFetch: read and written on by the Worker itself.
    const from = (await env.REPO.fetch(request.url)).body.getReader();
    return new Response(new ReadableStream({
      pull: async (c) => {
        const { done, value } = await from.read();
        if (done) c.close();
        else c.enqueue(value);
      },
      cancel: (reason) => from.cancel(reason),
    }));
  },
};`;

const REPO = `import { DurableObject } from "cloudflare:workers";
${KEPT}
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/said") return Response.json(said);
    sayWhenLeft(request, "repo " + pathname);
    // As answerAfter: piped by the Worker itself.
    const { readable, writable } = new IdentityTransformStream();
    const answer = await env.ENGINE.getByName("e").fetch(request.url);
    answer.body.pipeTo(writable).catch(() => undefined);
    return new Response(readable);
  },
};
export class Engine extends DurableObject {
  async fetch(request) {
    sayWhenLeft(request, "engine " + new URL(request.url).pathname);
    // As its follow: the Container's answer, written on by the object itself. Handed on as it is, the
    // object isn't told that anybody left.
    const { readable, writable } = new IdentityTransformStream();
    const answer = await this.env.BOX.fetch(request.url);
    answer.body.pipeTo(writable, { signal: request.signal }).catch(() => undefined);
    return new Response(readable);
  }
}`;

// The Container's stand-in answers a byte at once; /held then waits, on a timer: a promise nothing would
// settle is a hung Worker to the runtime, which ends it, client or no client.
const BOX = `export default {
  async fetch(request) {
    const { readable, writable } = new IdentityTransformStream();
    const answer = async () => {
      const w = writable.getWriter();
      await w.write(new Uint8Array([46]));
      if (new URL(request.url).pathname === "/held") await scheduler.wait(60_000);
      await w.close();
    };
    answer().catch(() => undefined);
    return new Response(readable);
  },
};`;

async function bundle(contents: string): Promise<string> {
  const built = await build({
    stdin: {
      contents,
      resolveDir: fileURLToPath(
        new URL("../../../../packages/lib/src", import.meta.url),
      ),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    external: ["cloudflare:*"],
    write: false,
  });
  return built.outputFiles[0]?.text ?? "";
}

let mf: Miniflare;

beforeAll(async () => {
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "git",
          compatibilityDate: COMPATIBILITY_DATE,
          env: { REPO: { type: "worker", worker: "repo" } },
          manifest: {
            mainModule: "git.js",
            modules: { "git.js": { type: "esm", contents: await bundle(GIT) } },
          },
        },
      },
      {
        config: {
          name: "repo",
          compatibilityDate: COMPATIBILITY_DATE,
          env: {
            ENGINE: {
              type: "durable-object",
              worker: "repo",
              exportName: "Engine",
            },
            BOX: { type: "worker", worker: "box" },
          },
          exports: { Engine: { type: "durable-object", storage: "sqlite" } },
          manifest: {
            mainModule: "repo.js",
            modules: {
              "repo.js": { type: "esm", contents: await bundle(REPO) },
            },
          },
        },
      },
      {
        config: {
          name: "box",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "box.js",
            modules: { "box.js": { type: "esm", contents: BOX } },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

async function said(): Promise<string[]> {
  const r = await mf.dispatchFetch("http://git/said");
  const lines: unknown = await r.json();
  return Array.isArray(lines) ? lines.map(String).sort() : [];
}

it("is all three, soon after the client goes, and none when the answer went out whole", async () => {
  await (await mf.dispatchFetch("http://git/whole")).arrayBuffer();

  const at = await mf.ready;
  const client = connect(Number(at.port), at.hostname);
  await new Promise<void>((done) => client.once("connect", done));
  client.write("GET /held HTTP/1.1\r\nHost: git\r\n\r\n");
  await new Promise<void>((done) => client.once("data", () => done()));
  client.resetAndDestroy();

  const line = (who: string): unknown =>
    expect.stringMatching(
      new RegExp(`^${who} /held: its client left after \\d+\\.\\d s$`),
    );
  await expect
    .poll(said, { timeout: 5_000 })
    .toEqual([line("engine"), line("git"), line("repo")]);
});
