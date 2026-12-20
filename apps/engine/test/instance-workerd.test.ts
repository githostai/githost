// The instance's line (index.ts EngineService /instance, backup-domain.ts instance) in
// workerd: the engine Worker built as it deploys and run in Miniflare, called as api calls it for a site
// administrator, on S(api, backup). Another caller's seal is refused.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { builtWorker } from "./built-worker.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();
let mf: Miniflare;

async function seal(iss: "api" | "repo", purpose: string): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return signClaims(key, {
    sub: { kind: "service", purpose, for: 1 },
    aud: ["engine"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

before(async () => {
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        RUNNER_GATEWAY: "https://githost.example",
        RUNNER_SECRET: "s".repeat(40),
      }),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

async function ask(
  path: string,
  bearer: string,
): Promise<{ status: number; json: unknown }> {
  const res = await mf.dispatchFetch("https://engine.local" + path, {
    headers: { authorization: "Bearer " + bearer },
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? null : JSON.parse(text) };
}

void describe("the instance's line in workerd", () => {
  void it("answers its version, and no backup at first", async () => {
    const admin = await seal("api", "backup");
    const first = await ask("/instance", admin);
    assert.equal(first.status, 200);
    const v = first.json;
    assert.ok(typeof v === "object" && v !== null);
    assert.deepEqual(
      [Reflect.get(v, "backup"), Reflect.get(v, "backup_running")],
      [null, false],
    );
    const version: unknown = Reflect.get(v, "version");
    const deployedAt: unknown = Reflect.get(v, "deployed_at");
    assert.ok(typeof version === "string" || version === null);
    assert.ok(typeof deployedAt === "number" || deployedAt === null);
  });

  void it("answers when the newest good backup was made on its own seal, which opens nothing else", async () => {
    const newest = await seal("api", "backup.newest");
    assert.deepEqual(await ask("/backup/newest", newest), {
      status: 200,
      json: { at: null },
    });
    for (const path of ["/backup", "/instance"])
      assert.ok([401, 403].includes((await ask(path, newest)).status));
    const admin = await seal("api", "backup");
    assert.ok([401, 403].includes((await ask("/backup/newest", admin)).status));
  });

  void it("answers only api's seal for a site administrator's backup calls", async () => {
    for (const bearer of [await seal("repo", "backup"), await seal("api", "x")])
      assert.ok([401, 403].includes((await ask("/instance", bearer)).status));
  });
});
