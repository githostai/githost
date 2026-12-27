// The instance's line (index.ts EngineService /instance) in workerd: the engine Worker built as it
// deploys and run in Miniflare, called as api calls it for a site administrator, on
// S(api, instance-status). Another caller's seal is refused. And its cron, where no machine image is pinned.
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
  method = "GET",
): Promise<{ status: number; json: unknown }> {
  const res = await mf.dispatchFetch("https://engine.local" + path, {
    method,
    headers: { authorization: "Bearer " + bearer },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? null : JSON.parse(text) };
}

void describe("the instance's line in workerd", () => {
  void it("answers its version and when it was uploaded, and nothing else", async () => {
    const first = await ask("/instance", await seal("api", "instance-status"));
    assert.equal(first.status, 200);
    const v = first.json;
    assert.ok(typeof v === "object" && v !== null);
    assert.deepEqual(Object.keys(v).sort(), ["deployed_at", "version"]);
    const version: unknown = Reflect.get(v, "version");
    const deployedAt: unknown = Reflect.get(v, "deployed_at");
    assert.ok(typeof version === "string" || version === null);
    assert.ok(typeof deployedAt === "number" || deployedAt === null);
  });

  void it("answers only api's seal for it", async () => {
    for (const bearer of [
      await seal("repo", "instance-status"),
      await seal("api", "x"),
    ])
      assert.ok([401, 403].includes((await ask("/instance", bearer)).status));
  });
});

void describe("a workflow's plan in workerd", () => {
  void it("is made only on repo's seal for it", async () => {
    const good = await ask(
      "/plan/start",
      await seal("repo", "ci.plan"),
      "POST",
    );
    assert.ok(![401, 403].includes(good.status), String(good.status));
    for (const bearer of [
      await seal("api", "ci.plan"),
      await seal("repo", "x"),
    ])
      for (const route of ["start", "step", "called"])
        assert.equal(
          (await ask(`/plan/${route}`, bearer, "POST")).status,
          403,
          route,
        );
  });
});

void describe("the engine's cron in workerd", () => {
  void it("reaches the machine tools' own object, which has nothing to do with no image pinned", async () => {
    const engine = await mf.getWorker();
    const ran = await engine.scheduled({ cron: "*/2 * * * *" });
    assert.equal(ran.outcome, "ok");
  });
});
