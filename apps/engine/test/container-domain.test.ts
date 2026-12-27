// ContainerDomain's door (container-domain.ts): the engine Worker built as it deploys and run in
// Miniflare, where no Container is bound. Who may boot what, and that a githost without containers says
// so. A container's life is container-life.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { signPortGrant } from "@githost/lib/port-grant";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import {
  agentStart,
  codespaceStart,
  imageOf,
  isMissing,
} from "../src/agent-start.ts";
import * as MachineTools from "../src/machine-tools.ts";
import { engineMaxSubrequests } from "../src/routes.ts";
import { builtWorker } from "./built-worker.ts";

const keys = makeKeys();
const BODY = { kind: "agent", runnerId: "runner-a", ownerId: 101, agentId: 7 };
/** A person's own codespace, of account 101. */
const OWN = {
  kind: "codespace",
  runnerId: "runner-a",
  ownerId: 101,
  codespace: "harbor-x7",
  idleMinutes: 30,
};
let mf: Miniflare;

/** The Worker with one path more, `/test/keep`: what a start would have kept in this container's object. */
const keeping = (inner: string): { name: string; contents: string } => ({
  name: "keeping.js",
  contents: `import * as engine from "./${inner}";
export * from "./${inner}";
export default engine.default;
export class ContainerDomain extends engine.ContainerDomain {
  async fetch(request) {
    if (new URL(request.url).pathname !== "/test/keep") return super.fetch(request);
    for (const [key, value] of Object.entries(await request.json())) this.ctx.storage.kv.put(key, value);
    return new Response(null, { status: 204 });
  }
}
`,
});

async function seal(
  iss: "repo" | "api",
  purpose: string,
  agentId: number,
): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return signClaims(key, {
    sub: { kind: "service", purpose, for: agentId },
    aud: ["engine"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

async function boot(
  body: unknown,
  bearer: string,
  path = "boot",
  runnerId = "runner-a",
): Promise<{ status: number; text: string }> {
  const ns = await mf.getDurableObjectNamespace(
    "ContainerDomain",
    "githost-engine",
  );
  const res = await ns.getByName(runnerId).fetch("https://container/" + path, {
    method: "POST",
    headers: { authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/** Account 101's own codespace, by the kind of name auth gives one. */
const MY_CODESPACE = "harbor-" + "7".repeat(16);
/** The container's object by its runner's name. */
const container = async (runnerId: string) =>
  (
    await mf.getDurableObjectNamespace("ContainerDomain", "githost-engine")
  ).getByName(runnerId);

/** Three machines, as booted: an agent's, one that holds account 101's own secrets, and 101's own codespace. */
async function machines(): Promise<void> {
  const record = (of: object): object => ({ of });
  const agent = { ownerId: 101, agentId: 7 };
  for (const [runnerId, kept] of [
    ["m-agent", { container: record({ ...agent, runnerId: "m-agent" }) }],
    [
      "m-holds",
      {
        container: record({ ...agent, runnerId: "m-holds" }),
        "secrets-of": 101,
      },
    ],
    [
      "m-own",
      {
        container: record({
          ownerId: 101,
          codespace: MY_CODESPACE,
          runnerId: "m-own",
        }),
      },
    ],
  ] as const) {
    const res = await (
      await container(runnerId)
    ).fetch("https://container/test/keep", {
      method: "POST",
      body: JSON.stringify(kept),
    });
    assert.equal(res.status, 204);
  }
}

/** A grant to see an app, signed `at` by `iss`: auth's is the one that opens it. */
async function port(
  grant: Parameters<typeof signPortGrant>[1],
  iss: "auth" | "repo" = "auth",
  at = Date.now(),
): Promise<string> {
  const ring = keys.service[iss];
  assert.ok(ring !== undefined);
  const key = await importSigningKey(ring, { iss, ring: "service" });
  return (await signPortGrant(key, grant, at)).grant;
}

before(async () => {
  const built = await builtWorker(resolve(import.meta.dirname, ".."));
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  mf = new Miniflare({
    workers: [
      workerOptions(
        built,
        {
          SERVICE_KEYS: ring,
          SERVICE_PUBLIC_KEYS: keys.servicePublic,
          PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
          RUNNER_SECRET: "s".repeat(40),
        },
        undefined,
        keeping,
      ),
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

void describe("ContainerDomain", () => {
  void it("takes only repo's seal for this agent, and only this container", async () => {
    const good = await seal("repo", "container.boot", 7);
    for (const [bearer, body, status] of [
      [await seal("api", "container.boot", 7), BODY, 403],
      [await seal("repo", "runner.dispatch", 7), BODY, 403],
      [await seal("repo", "container.boot", 8), BODY, 403],
      [good, { ...BODY, runnerId: "runner-b" }, 400],
      [good, { ...BODY, kind: "job" }, 400],
      [good, { ...BODY, ownerId: "101" }, 400],
      [good, { ...BODY, size: "standard-9" }, 400],
      [good, { ...BODY, size: "basic" }, 400],
      [good, { ...BODY, image: "safari" }, 400],
    ] as const) {
      const r = await boot(body, bearer);
      assert.equal(r.status, status, r.text);
    }
  });

  void it("carries a machine call only under repo's seal for its own agent, and only while it runs", async () => {
    const ns = await mf.getDurableObjectNamespace(
      "ContainerDomain",
      "githost-engine",
    );
    const call = async (
      bearer: string | null,
      path = "machine/ls?path=",
      method = "GET",
      runnerId = "runner-m",
    ): Promise<number> => {
      const res = await ns
        .getByName(runnerId)
        .fetch("https://container/" + path, {
          method,
          headers: bearer === null ? {} : { authorization: "Bearer " + bearer },
        });
      await res.text();
      return res.status;
    };
    const good = await seal("repo", "container.machine", 7);
    assert.equal(await call(null), 401);
    assert.equal(await call(await seal("api", "container.machine", 7)), 403);
    assert.equal(await call(await seal("repo", "container.boot", 7)), 403);
    // No agent has been booted here: nobody's machine to open.
    assert.equal(await call(good), 403);
    assert.equal(await call(good, "machine/rm?path=x"), 404);
    assert.equal(await call(good, "machine/ls", "PUT"), 405);
    // Running ones are machine-door.test.ts's: Miniflare binds no Container.
  });

  void it("opens a machine only for whom it's booted, and one that holds a person's own secrets for them alone", async () => {
    await machines();
    const mine = await seal("repo", "container.machine", 7);
    const another = await seal("repo", "container.machine", 8);
    const person = await seal("repo", "container.machine", 101);
    const stranger = await seal("repo", "container.machine", 102);
    // 409: let in, and it isn't running.
    for (const [machine, bearer, by, status, type] of [
      ["m-agent", mine, 102, 409, "not-running"],
      ["m-agent", another, 101, 403, "service-refused"],
      ["m-agent", person, 101, 403, "service-refused"],
      ["m-holds", mine, 101, 409, "not-running"],
      ["m-holds", mine, 102, 403, "machine-secrets-person-only"],
      ["m-holds", mine, undefined, 403, "machine-secrets-person-only"],
      ["m-own", person, 101, 409, "not-running"],
      ["m-own", person, 102, 403, "service-refused"],
      ["m-own", person, undefined, 403, "service-refused"],
      ["m-own", stranger, 102, 403, "service-refused"],
    ] as const) {
      const res = await (
        await container(machine)
      ).fetch("https://container/machine/ls?path=", {
        headers: {
          authorization: "Bearer " + bearer,
          ...(by === undefined ? {} : { "x-githost-by": String(by) }),
        },
      });
      const text = await res.text();
      const at = `${machine} by ${String(by)}: ${text}`;
      assert.equal(res.status, status, at);
      assert.ok(text.includes(type), at);
    }
  });

  void it("shows an app only on auth's grant for this machine, and the person's own to them alone", async () => {
    await machines();
    const now = Date.now();
    const agent = { agentId: 7, runnerId: "m-agent", by: 102, port: 3000 };
    const own = {
      codespace: MY_CODESPACE,
      runnerId: "m-own",
      by: 101,
      port: 3000,
    };
    const holds = { ...agent, runnerId: "m-holds" };
    for (const [machine, grant, status, type] of [
      ["m-agent", await port(agent), 409, "not-running"],
      ["m-agent", undefined, 403, "service-refused"],
      ["m-agent", await port(agent, "repo"), 403, "service-refused"],
      [
        "m-agent",
        await port(agent, "auth", now - 120_000),
        403,
        "service-refused",
      ],
      ["m-agent", await port(holds), 403, "service-refused"],
      ["m-agent", await port({ ...agent, agentId: 8 }), 403, "service-refused"],
      [
        "m-agent",
        await port({ ...own, runnerId: "m-agent" }),
        403,
        "service-refused",
      ],
      [
        "m-none",
        await port({ ...agent, runnerId: "m-none" }),
        403,
        "service-refused",
      ],
      ["m-holds", await port({ ...holds, by: 101 }), 409, "not-running"],
      ["m-holds", await port(holds), 403, "machine-secrets-person-only"],
      ["m-own", await port(own), 409, "not-running"],
      ["m-own", await port({ ...own, by: 102 }), 403, "service-refused"],
      [
        "m-own",
        await port({ ...own, codespace: "harbor-" + "8".repeat(16) }),
        403,
        "service-refused",
      ],
      [
        "m-own",
        await port({ ...agent, runnerId: "m-own" }),
        403,
        "service-refused",
      ],
    ] as const) {
      const res = await (
        await container(machine)
      ).fetch("https://container/port/", {
        headers: grant === undefined ? {} : { "x-githost-grant": grant },
      });
      const text = await res.text();
      const at = `${machine} on ${String(grant)}: ${text}`;
      assert.equal(res.status, status, at);
      assert.ok(text.includes(type), at);
    }
  });

  void it("says when this githost runs no containers", async () => {
    const r = await boot(BODY, await seal("repo", "container.boot", 7));
    assert.equal(r.status, 501);
    assert.match(r.text, /runs no containers/);
  });

  void it("deletes a retired agent's folder and no other's, and never boots it again", async () => {
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    const of = { ...BODY, runnerId: "runner-r" };
    await Promise.all([
      ...Array.from({ length: 1_005 }, (_, i) =>
        folders.put(`runner-r/pack-${String(i)}`, "x"),
      ),
      folders.put("runner-r2/manifest", "x"),
      folders.put("runner-a/manifest", "x"),
    ]);
    const forget = await seal("repo", "container.forget", 7);
    const wrong = await boot(
      of,
      await seal("repo", "container.boot", 7),
      "forget",
      "runner-r",
    );
    assert.equal(wrong.status, 403);
    for (let i = 0; i < 2; i++)
      assert.equal((await boot(of, forget, "forget", "runner-r")).status, 202);
    const left = async (): Promise<string[]> =>
      (await folders.list()).objects.map((o) => o.key).sort();
    for (let i = 0; i < 100 && (await left()).length > 2; i++)
      await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(await left(), ["runner-a/manifest", "runner-r2/manifest"]);
    const again = await boot(
      of,
      await seal("repo", "container.boot", 7),
      "boot",
      "runner-r",
    );
    assert.equal(again.status, 422);
    assert.match(again.text, /retired/);
  });

  void it("keeps a codespace's downloads when it's deleted because nobody used it, and nothing else it had (githost#925)", async () => {
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    const forget = await seal("repo", "container.forget", 7);
    const left = async (): Promise<string[]> =>
      (await folders.list({ prefix: "runner-u" })).objects
        .map((o) => o.key)
        .sort();
    // Deleted by its person, all of it goes.
    for (const [id, why] of [
      ["runner-u1", "unused"],
      ["runner-u2", "person"],
    ] as const) {
      await Promise.all([
        folders.put(`${id}/left-0x1.zip`, "the zip"),
        folders.put(`${id}/manifest`, "x"),
        folders.put(`${id}/pack-1`, "x"),
      ]);
      const of = { ...BODY, runnerId: id, why };
      assert.equal((await boot(of, forget, "forget", id)).status, 202);
    }
    for (let i = 0; i < 100 && (await left()).length > 1; i++)
      await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(await left(), ["runner-u1/left-0x1.zip"]);
  });

  void it("reads and deletes one download of a retired agent's, on repo's seal for that, and nothing else of its folder", async () => {
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    const of = { ...BODY, runnerId: "runner-l" };
    await Promise.all([
      folders.put("runner-l/left-0.zip", "the zip"),
      folders.put("runner-l/manifest", "x"),
    ]);
    const good = await seal("repo", "container.left", 7);
    const left = (
      body: object,
      bearer = good,
    ): Promise<{ status: number; text: string }> =>
      boot({ ...of, ...body }, bearer, "left", "runner-l");
    assert.deepEqual(await left({ name: "left-0.zip" }), {
      status: 200,
      text: "the zip",
    });
    for (const name of ["manifest", "../runner-a/left-0.zip", 7, undefined])
      assert.equal((await left({ name })).status, 400);
    assert.equal((await left({ name: "left-1.zip" })).status, 404);
    for (const wrong of [
      await seal("api", "container.left", 7),
      await seal("repo", "container.boot", 7),
      await seal("repo", "container.left", 8),
    ])
      assert.equal((await left({ name: "left-0.zip" }, wrong)).status, 403);
    // Deleted twice, as a step asked again does.
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await left({ name: "left-0.zip", drop: true })).status,
        204,
      );
    assert.equal((await left({ name: "left-0.zip" })).status, 404);
    assert.notEqual(await folders.head("runner-l/manifest"), null);
    // Named none, every download goes, and nothing else.
    await Promise.all([
      folders.put("runner-l/left-0x1.zip", "a"),
      folders.put("runner-l/left-1files.zip", "b"),
    ]);
    assert.equal((await left({ drop: true })).status, 204);
    assert.deepEqual(
      (await folders.list({ prefix: "runner-l/" })).objects.map((o) => o.key),
      ["runner-l/manifest"],
    );
  });

  void it("starts a container at the size asked, the smallest when none was", () => {
    assert.equal(
      agentStart("image", "https://githost.example", "key").instance,
      "standard-1",
    );
    assert.equal(
      agentStart("image", "https://githost.example", "key", {}, "standard-4")
        .instance,
      "standard-4",
    );
  });

  void it("starts the image asked, the standard one when the deploy hasn't the one asked", () => {
    const both = { agent: "reg/agent@1", "agent-web": "reg/agent-web@1" };
    assert.equal(imageOf(both, "standard"), "reg/agent@1");
    assert.equal(imageOf(both, "web"), "reg/agent-web@1");
    assert.equal(imageOf({ agent: "reg/agent@1" }, "web"), "reg/agent@1");
    assert.equal(imageOf({}, "standard"), undefined);
    // A codespace is told, and only when the standard one took its place.
    assert.equal(isMissing(both, "web"), false);
    assert.equal(isMissing({ agent: "reg/agent@1" }, "web"), true);
    assert.equal(isMissing({}, "web"), false);
    const from = { image: "reg/agent@1" };
    const told = codespaceStart(from, "https://g", "standard-1", "d", "web");
    assert.equal(told.env?.["GITHOST_IMAGE_MISSING"], "web");
  });

  void it("starts a container with no secret in its environment", () => {
    assert.deepEqual(
      agentStart("image", "https://githost.example", "key").env,
      {
        GITHOST_URL: "https://githost.example",
        GITHOST_GATEWAY: "http://gateway.internal",
        GITHOST_LOGIN_DOOR: "http://login.internal",
        GITHOST_CLAUDE: "key",
        GITHOSTD_TOKEN: "added-outside",
        GITHOST_SIZE: "standard-1",
      },
    );
  });

  void it("boots a person's codespace only on repo's seal for them", async () => {
    const good = await seal("repo", "container.boot", 101);
    for (const [bearer, body, status] of [
      [await seal("api", "container.boot", 101), OWN, 403],
      [await seal("repo", "container.machine", 101), OWN, 403],
      // Another person's, and an agent's.
      [await seal("repo", "container.boot", 102), OWN, 403],
      [await seal("repo", "container.boot", 7), OWN, 403],
      [good, { ...OWN, agentId: 7 }, 400],
      [good, { ...OWN, codespace: "" }, 400],
      [good, { ...OWN, runnerId: "runner-b" }, 400],
      [good, { ...OWN, idleMinutes: undefined }, 400],
      [good, { ...OWN, idleMinutes: 0 }, 400],
      [good, { ...OWN, pressed: "yes" }, 400],
      [good, { ...OWN, idleMinutes: 1.5 }, 400],
      // Whole, on a githost that runs no containers.
      [good, OWN, 501],
      [
        await seal("repo", "container.boot", 7),
        { ...BODY, idleMinutes: 30 },
        400,
      ],
      [
        await seal("repo", "container.boot", 7),
        { ...BODY, pressed: true },
        400,
      ],
      [
        await seal("repo", "container.boot", 7),
        { ...BODY, codespace: "harbor-x7" },
        400,
      ],
    ] as const) {
      const r = await boot(body, bearer);
      assert.equal(r.status, status, JSON.stringify(body) + r.text);
    }
  });

  void it("never boots a deleted codespace again", async () => {
    const own = { ...OWN, runnerId: "runner-d" };
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    await folders.put("runner-d/manifest", "x");
    const starts = async (): Promise<number> =>
      (
        await boot(
          own,
          await seal("repo", "container.boot", 101),
          "boot",
          "runner-d",
        )
      ).status;
    for (const [account, said, status] of [
      [102, { deleted: true }, 403],
      // Its person has it still, for all this says: nothing goes, and it still starts (501: Miniflare binds no Container).
      [101, {}, 409],
      [101, { deleted: "yes" }, 409],
    ] as const) {
      const r = await boot(
        { ...own, ...said },
        await seal("repo", "container.forget", account),
        "forget",
        "runner-d",
      );
      assert.equal(r.status, status, r.text);
      assert.equal(await starts(), 501);
      assert.notEqual(await folders.head("runner-d/manifest"), null);
    }
    const gone = await boot(
      { ...own, deleted: true },
      await seal("repo", "container.forget", 101),
      "forget",
      "runner-d",
    );
    assert.equal(gone.status, 202, gone.text);
    const again = await boot(
      own,
      await seal("repo", "container.boot", 101),
      "boot",
      "runner-d",
    );
    assert.equal(again.status, 422);
    assert.match(again.text, /deleted/);
  });

  void it("takes a codespace's new idle limit on repo's seal for its person, and only a codespace's", async () => {
    for (const [seals, body, status] of [
      [await seal("repo", "container.idle", 102), OWN, 403],
      [await seal("repo", "container.boot", 101), OWN, 403],
      [
        await seal("repo", "container.idle", 101),
        { ...OWN, idleMinutes: 0 },
        400,
      ],
      [await seal("repo", "container.idle", 7), BODY, 400],
      [await seal("repo", "container.idle", 101), OWN, 204],
    ] as const)
      assert.equal((await boot(body, seals, "idle")).status, status);
  });

  void it("starts a codespace with nothing secret but its own door's key", () => {
    assert.deepEqual(
      codespaceStart(
        { image: "image" },
        "https://githost.example",
        "standard-2",
        "door",
      ),
      {
        image: "image",
        instance: "standard-2",
        env: {
          GITHOST_MACHINE: "codespace",
          GITHOST_URL: "https://githost.example",
          GITHOST_GATEWAY: "http://gateway.internal",
          GITHOSTD_TOKEN: "added-outside",
          GITHOST_SIZE: "standard-2",
          GITHOSTD_DOOR_KEY: "door",
        },
      },
    );
  });

  void it("starts a codespace with its person's secrets, never over a name of githost's own", () => {
    const { env } = codespaceStart(
      { image: "image" },
      "https://githost.example",
      "standard-1",
      "door",
      undefined,
      { MINE: "v", GITHOST_URL: "x", GITHOST_PERSONS_SECRET_ENV: "MINE" },
      { SSL_CERT_FILE: "/ca" },
    );
    assert.equal(env?.["MINE"], "v");
    assert.equal(env["GITHOST_PERSONS_SECRET_ENV"], "MINE");
    assert.equal(env["GITHOST_URL"], "https://githost.example");
    // What every session there is passed is the key door's certificates alone.
    assert.equal(env["GITHOST_PASS_ENV"], "SSL_CERT_FILE");
    assert.equal(env["GITHOST_INTERCEPT"], "1");
  });

  void it("starts a codespace that has a saved disk from it, never from the image too, with the current programs", () => {
    const containerSnapshot = { id: "5f0c2f1e-0000-4000-8000-000000000001" };
    const start = (tools: MachineTools.MachineTools | undefined) =>
      codespaceStart(
        { containerSnapshot, tools },
        "https://githost.example",
        "standard-1",
        "door",
      );
    const with_ = start({ of: "a".repeat(64), sha256: "b".repeat(64) });
    assert.deepEqual(with_.containerSnapshot, containerSnapshot);
    assert.equal("image" in with_, false);
    assert.equal(with_.env?.["GITHOST_TOOLS"], "a".repeat(64));
    assert.equal(with_.env["GITHOST_TOOLS_SHA256"], "b".repeat(64));
    // Without them it still starts, on what it has.
    const without = start(undefined);
    assert.deepEqual(without.entrypoint, with_.entrypoint);
    assert.equal(without.env?.["GITHOST_TOOLS"], undefined);
  });

  void it("reads githost's programs out of the image once it's up, and keeps them by its digest", async () => {
    const digest = "c".repeat(64);
    const image = `registry.cloudflare.com/a/githost-agent@sha256:${digest}`;
    assert.equal(MachineTools.digestOf(image), digest);
    assert.equal(MachineTools.digestOf("githost-agent:main"), undefined);
    const did: string[] = [];
    let notYet = 2;
    let asked = 0;
    let exitCode = 0;
    const container: MachineTools.MakerContainer = {
      running: false,
      start: (o) => did.push(`start ${o.image} ${String(o.enableInternet)}`),
      exec: (cmd) => {
        asked++;
        if (notYet-- > 0) return Promise.reject(new Error("not running"));
        did.push(cmd.slice(0, 3).join(" "));
        const stdout = new TextEncoder().encode("set").buffer;
        return Promise.resolve({
          output: () => Promise.resolve({ stdout, exitCode }),
        });
      },
      destroy: () => {
        did.push("destroy");
        return Promise.resolve();
      },
    };
    const folders = await mf.getR2Bucket("folders", "githost-engine");
    const make = () =>
      MachineTools.makeTools(container, folders, image, digest, () =>
        Promise.resolve(),
      );
    // One that never comes up is given up on after a fixed number of asks, well within what the engine may make.
    notYet = Infinity;
    await assert.rejects(make(), /not running/);
    assert.equal(asked, MachineTools.MAKE_ASKS);
    assert.ok(asked < engineMaxSubrequests());
    notYet = 0;
    exitCode = 2;
    await assert.rejects(make(), /tar exited 2/);
    assert.equal(await MachineTools.toolsOf(folders, digest), undefined);
    exitCode = 0;
    did.length = 0;
    await make();
    assert.deepEqual(did, [`start ${image} false`, "tar -czC /", "destroy"]);
    const set = await MachineTools.toolsOf(folders, digest);
    assert.equal(set?.of, digest);
    assert.equal(set.sha256, createHash("sha256").update("set").digest("hex"));
    await folders.delete(MachineTools.keyOf(digest));
  });
});
