// A job's start whose answer never comes (engine-domain.ts missed): a repository runs one pack job at a
// time, so until the engine's object says the start is lost, nothing of the repository's is repacked.
// The engine here takes a start and never answers it, as when Cloudflare resets the object waiting.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { type GrantScope, JOB_LOST } from "../src/engine.ts";
import { scopeDigest } from "../src/grants.ts";
import { builtWorker } from "./built-worker.ts";

/** How soon a lost start is known: LAUNCH_MISSES looks, LAUNCH_LOOK_MS apart, and room for a busy computer. */
const SOON_MS = 60_000;

const keys = makeKeys();
let mf: Miniflare;
let engine: Server;
/** What the engine was asked, by path. */
const asked: string[] = [];

before(async () => {
  engine = createServer((req, res) => {
    const path = req.url ?? "";
    asked.push(path);
    req.resume();
    if (path.endsWith("/search/index")) return;
    // r1's start never reached the engine; r2's did, and its job has ended since.
    if (path === "/repos/r1/job")
      res.writeHead(404).end(JSON.stringify({ error: "unknown job" }));
    else
      res
        .writeHead(200)
        .end(
          JSON.stringify({ status: 500, answer: { error: "no such commit" } }),
        );
  });
  await new Promise<void>((ok) => engine.listen(0, "127.0.0.1", ok));
  const at = engine.address();
  assert.ok(typeof at === "object" && at !== null);
  const built = await builtWorker(resolve(import.meta.dirname, ".."));
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        ENGINE_URL: `http://127.0.0.1:${String(at.port)}`,
      }),
      {
        config: {
          name: "jobs-sink",
          compatibilityDate: built.config.compatibilityDate,
          env: { REPORTS: { type: "kv", id: "reports" } },
          triggers: [
            { type: "queue", name: "githost-pack-jobs", maxBatchTimeout: 0 },
          ],
          manifest: {
            mainModule: "sink.js",
            modules: {
              "sink.js": {
                type: "esm",
                contents: `export default {
                  async queue(batch, env) {
                    for (const m of batch.messages) {
                      await env.REPORTS.put(m.body.job_id, JSON.stringify(m.body));
                      m.ack();
                    }
                  },
                };`,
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
  engine.closeAllConnections();
  engine.close();
});

/** An index job of `repo` started: what's reported of it, or undefined if nothing is within SOON_MS. */
async function indexOf(repo: string): Promise<string | undefined> {
  const ring = keys.service.repo;
  assert.ok(ring !== undefined);
  const scope: GrantScope = { read: [repo], keys: [], forget: [] };
  const grant = await signClaims(
    await importSigningKey(ring, { iss: "repo", ring: "service" }),
    {
      sub: {
        kind: "packs",
        purpose: "job",
        for: 1,
        repo,
        write: repo,
        digest: await scopeDigest(scope),
      },
      aud: ["engine"],
      exp: Date.now() + 5 * 60_000,
      rid: "test",
    },
  );
  const ns = await mf.getDurableObjectNamespace(
    "EngineDomain",
    "githost-engine",
  );
  const started = await ns.getByName(repo).fetch("http://engine/jobs", {
    method: "POST",
    body: JSON.stringify({
      grant,
      scope,
      objects: 0,
      bytes: 0,
      job_id: `index-${repo}`,
      job: {
        kind: "index",
        target: "a".repeat(40),
        base: null,
        segments: [],
        prefix: `search/${repo}/1700000000004-idx`,
      },
    }),
  });
  assert.equal(started.status, 202, await started.text());
  const reports = await mf.getKVNamespace("REPORTS", "jobs-sink");
  for (const until = Date.now() + SOON_MS; Date.now() < until;) {
    const got = await reports.get(`index-${repo}`, "text");
    if (got !== null) return got;
    await new Promise((r) => setTimeout(r, 250));
  }
  return undefined;
}

void describe(
  "a job's start that's never answered",
  { concurrency: true },
  () => {
    void it("is reported lost in seconds when the engine doesn't have the job", async () => {
      const got = await indexOf("r1");
      assert.ok(got !== undefined, "nothing was reported");
      assert.ok(got.includes(JOB_LOST.start), got);
      assert.ok(asked.filter((p) => p === "/repos/r1/job").length > 1);
    });

    void it("is no matter when the engine has the job: its own end is what's reported", async () => {
      const got = await indexOf("r2");
      assert.ok(got !== undefined, "nothing was reported");
      assert.ok(got.includes("no such commit"), got);
    });
  },
);
