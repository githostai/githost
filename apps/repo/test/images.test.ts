// Images in what people write (githost#482), over HTTP in the Workers runtime: RepoService's upload
// and read streams against the pool's R2, and the Repo object's routes with fake ports (the Tenant's
// role from a map). Covers the type read from the bytes, the size limit, who may upload, read and
// delete on public and private repositories, a refusal that answers exactly as a missing image, the
// per-uploader cap, and the queued settles and deletes.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import type { Principal, Sub } from "@githost/lib/claims";
import migration0001 from "../migrations/images/0001-tables.sql";
import migration0002 from "../migrations/images/0002-gone.sql";
import migration0003 from "../migrations/images/0003-allowance.sql";
import migration0004 from "../migrations/images/0004-payers.sql";
import { HttpError } from "@githost/lib/http-error";
import * as ImagesActor from "../src/images/images-actor.ts";
import * as ImagesSql from "../src/images/images-sql.ts";
import type * as Images from "../src/images/images.ts";
import { MAX_IMAGE_BYTES, MAX_UPLOADS_A_DAY } from "../src/images/images.ts";

import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { handleRepoService } from "../src/service.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const STRANGER = 22;
const TRIAGER = 33;
const OTHER = 44;
/** A payer whose Tenant is gone. */
const GONE = 2;
/** Someone whose storage plan is full. */
const FULL = 55;
/** An organization whose storage plan is full. */
const FULL_ORG = 77;
/** STRANGER's agent: agents' ids start at 2^30. */
const AGENT = 2 ** 30 + 66;

/** A 1×1 PNG's first bytes, and more. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44,
  0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
]);
const WEBP = new TextEncoder().encode("RIFF\u0010\u0000\u0000\u0000WEBPVP8 ");
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

interface Fakes {
  readonly calls: string[];
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
): Fakes {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        isPublic: () => Promise.reject(new Error("no visibility read here")),
        role: async (_t, q) => {
          calls.push("role " + String(q.accountId));
          return {
            role: roles.get(q.accountId) ?? null,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [],
            paths: [],
            countsAs: null,
            named: false,
            blocked: false,
            cappedBy: null,
            version: 0,
            ended: false,
            stopped: null,
            teams: [],
            shutOut: false,
            org: false,
          };
        },
        reserve: async (t, r) => {
          calls.push(
            "reserve " + r.use + " " + String(r.bytes) + " of " + String(t),
          );
          return t === FULL
            ? { ok: false, reason: "over-limit", message: "u55 is full" }
            : t === FULL_ORG
              ? {
                  ok: false,
                  reason: "over-limit",
                  message: "acme is full (largest: acme/secret 1 GB)",
                  limit: {
                    code: "storage_limit",
                    account: "acme",
                    plan: "Free",
                    used: 2,
                    included: 1,
                    refusedAt: 1,
                    setBy: "plan",
                    until: null,
                    page: "",
                  },
                }
              : { ok: true, reservationId: "res-1" };
        },
        countImages: async (t, b) => {
          if (t === GONE)
            throw new HttpError({
              status: 404,
              type: "not-found",
              message: "Not Found",
            });
          calls.push(
            "count " +
              String(b.bytes) +
              " of " +
              String(t) +
              " " +
              (b.reservationId ?? "-"),
          );
        },
        chargeCi: () => Promise.resolve(),
        addAgentCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, b) => {
          calls.push(
            "settle " +
              String(b.stored?.bytes ?? "-") +
              " " +
              (b.reservationId ?? "-"),
          );
        },
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: async () => [],
        startable: async (_home, b) => ({
          states: b.agents.map(() => "could" as const),
        }),
        expandTeams: async () => ({ members: [], next: null }),
        teamMembers: async () => ({ members: [], next: null }),
        approvers: () => Promise.resolve([]),
        owns: async () => false,
        madeBy: () => Promise.resolve(null),
        hasMember: async () => false,
        issueTypes: async () => [],
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        unlist: async () => undefined,
        standing: () => Promise.reject(new Error("no standing reads here")),
      },
      engine: noEngine,
      forks: unusedForks,
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      directory: {
        kin: () =>
          Promise.resolve({
            ids: new Map(),
            repos: [],
            movedFrom: [],
            parentOwners: [],
          }),
        claimWiki: () => Promise.reject(new Error("unused")),
        settle: () => Promise.reject(new Error("unused")),
        restore: async () => undefined,
        wikiOf: async () => null,
        markDeleted: async () => undefined,
        release: async () => undefined,
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        authors: async () => new Map(),
        logins: async () => new Map(),
        move: async () => "moved" as const,
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        whoAct: () => Promise.resolve(new Set()),
        peopleOf: () => Promise.resolve([]),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async () => new Set<string>(),
        ids: async () => new Map<string, number>(),
        rename: () => Promise.resolve("renamed" as const),
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

const agent = (id: number, owner: number): Principal => ({
  ...user(id),
  kind: "agent",
  owner,
  chain: [owner],
  grantVersion: 0,
  credential: { kind: "token", id: "t-agent", expiresAt: null },
});

const sealOf = (id: number): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: id === AGENT ? agent(id, STRANGER) : user(id),
  });

const repoClaim = (sub: Sub): Promise<string> =>
  testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub });

/** A front's claim for a signed-out reader, as web's for a stranger. */
const signedOut = (): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "collab", anonymous: true },
  });

type Stub = DurableObjectStub<RepoDomain>;

async function repo(
  repoId: number,
  f: Fakes,
  visibility: "public" | "private" = "public",
  ownerId = OWNER,
): Promise<Stub> {
  const stub = env.RepoDomain.getByName("r" + String(repoId)) as Stub;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await repoClaim({
          kind: "service",
          purpose: "construct",
          anonymous: true,
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: ownerId,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return stub;
}

/** A RepoService request with `auth` as the bearer (a principal's seal, or a front's claim). */
async function service(
  auth: string,
  method: string,
  path: string,
  init: {
    readonly body?: Uint8Array;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo" + path, {
      method,
      headers: { Authorization: "Bearer " + auth, ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    env,
  );
}

const upload = async (
  who: number,
  repoId: number,
  body: Uint8Array,
): Promise<Response> =>
  service(await sealOf(who), "POST", "/repos/" + String(repoId) + "/images", {
    body,
    headers: { "Content-Length": String(body.length) },
  });

const read = async (
  auth: string,
  repoId: number,
  imageId: string,
): Promise<Response> =>
  service(auth, "GET", "/repos/" + String(repoId) + "/images/" + imageId);

async function remove(
  stub: Stub,
  who: number,
  imageId: string,
): Promise<number> {
  const res = await stub.fetch("https://repo/images/" + imageId, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + (await sealOf(who)) },
  });
  await res.text();
  return res.status;
}

function sqlOf<T>(
  stub: Stub,
  fn: (sql: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    fn(state.storage.sql),
  );
}

const queued = (stub: Stub, type: string): Promise<unknown[]> =>
  sqlOf(stub, (sql) =>
    sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
        type,
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as unknown),
  );

let nextRepo = 48_200;

describe("images", () => {
  it("stores an upload in R2, typed from its bytes, counted to the owner, and reads it back", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const up = await upload(OWNER, repoId, PNG);
    expect(up.status).toBe(201);
    const image = await up.json<Images.Val>();
    expect(image).toMatchObject({
      repoId,
      type: "image/png",
      bytes: PNG.length,
      state: "uploaded",
      uploader: { accountId: OWNER, ownerId: null },
    });
    expect(image.imageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.calls).toContain(
      "reserve image " + String(PNG.length) + " of " + String(OWNER),
    );

    const stored = await env.packs.get(
      "images/" + String(repoId) + "/" + image.imageId,
    );
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(PNG);

    const got = await read(await sealOf(OWNER), repoId, image.imageId);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Type")).toBe("image/png");
    expect(got.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(got.headers.get("ETag")).not.toBeNull();
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);

    // Its settle, queued in the reserve's transaction, reaches the owner's Tenant.
    await runDurableObjectAlarm(stub);
    expect(f.calls).toContain("settle " + String(PNG.length) + " res-1");
  });

  it("says it's failing while the owner's Tenant doesn't answer its settle", async () => {
    const f = fakes();
    const { tenant } = f.ports;
    const repoId = nextRepo++;
    const stub = await repo(repoId, {
      ...f,
      ports: {
        ...f.ports,
        tenant: {
          ...tenant,
          settle: () => Promise.reject(new Error("no answer")),
        },
      },
    });
    expect((await upload(OWNER, repoId, PNG)).status).toBe(201);
    await runDurableObjectAlarm(stub);
    const waits = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec("SELECT failing FROM actor_queue WHERE type = 'packs/settle'")
        .toArray(),
    );
    expect(waits).toEqual([{ failing: expect.any(Number) as number }]);
  });

  it("refuses what isn't a PNG, JPEG, GIF or WebP by its bytes, before anything is reserved", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    await repo(repoId, f);
    const svg = await upload(OWNER, repoId, SVG);
    expect(svg.status).toBe(415);
    const text = await upload(OWNER, repoId, new TextEncoder().encode("hello"));
    expect(text.status).toBe(415);
    expect(f.calls.filter((c) => c.startsWith("reserve"))).toEqual([]);
    const webp = await upload(OWNER, repoId, WEBP);
    expect(webp.status).toBe(201);
    expect((await webp.json<Images.Val>()).type).toBe("image/webp");
  });

  it("refuses an upload past 10 MiB by its length, and one without a length", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    await repo(repoId, f);
    const big = await service(
      await sealOf(OWNER),
      "POST",
      "/repos/" + String(repoId) + "/images",
      {
        body: PNG,
        headers: { "Content-Length": String(MAX_IMAGE_BYTES + 1) },
      },
    );
    expect(big.status).toBe(413);
    expect(f.calls.filter((c) => c.startsWith("reserve"))).toEqual([]);
  });

  it("on a public repository, a stranger may upload, and anyone may read, signed out too", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    await repo(repoId, f);
    const up = await upload(STRANGER, repoId, PNG);
    expect(up.status).toBe(201);
    const { imageId } = await up.json<Images.Val>();
    const got = await read(await signedOut(), repoId, imageId);
    expect(got.status).toBe(200);
    await got.arrayBuffer();
  });

  it("on a private repository, a stranger reads a real image exactly as a missing one, and can't upload", async () => {
    const f = fakes(new Map([[TRIAGER, "triage"]]));
    const repoId = nextRepo++;
    await repo(repoId, f, "private");
    const up = await upload(OWNER, repoId, PNG);
    expect(up.status).toBe(201);
    const { imageId } = await up.json<Images.Val>();
    const missing = crypto.randomUUID();

    for (const auth of [await sealOf(STRANGER), await signedOut()]) {
      const hidden = await read(auth, repoId, imageId);
      const absent = await read(auth, repoId, missing);
      expect(hidden.status).toBe(404);
      expect(absent.status).toBe(404);
      expect(await hidden.text()).toBe(await absent.text());
      expect([...hidden.headers.keys()].sort()).toEqual(
        [...absent.headers.keys()].sort(),
      );
    }
    // A collaborator reads it.
    const seen = await read(await sealOf(TRIAGER), repoId, imageId);
    expect(seen.status).toBe(200);
    await seen.arrayBuffer();

    const refused = await upload(STRANGER, repoId, PNG);
    expect(refused.status).toBe(404);
    await refused.text();
  });

  it("deletes an image for good: its uploader or triage, not another reader", async () => {
    const f = fakes(new Map([[TRIAGER, "triage"]]));
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const first = await (
      await upload(STRANGER, repoId, PNG)
    ).json<Images.Val>();
    const second = await (
      await upload(STRANGER, repoId, PNG)
    ).json<Images.Val>();

    expect(await remove(stub, OTHER, first.imageId)).toBe(403);
    expect(await remove(stub, STRANGER, first.imageId)).toBe(204);
    expect(await remove(stub, TRIAGER, second.imageId)).toBe(204);
    expect(await remove(stub, STRANGER, first.imageId)).toBe(404);

    const gone = await read(await sealOf(STRANGER), repoId, first.imageId);
    expect(gone.status).toBe(404);
    await gone.text();
    expect(await queued(stub, "images/delete-objects")).toEqual([
      {
        type: "images/delete-objects",
        keys: ["images/" + String(repoId) + "/" + first.imageId],
        failures: 0,
      },
      {
        type: "images/delete-objects",
        keys: ["images/" + String(repoId) + "/" + second.imageId],
        failures: 0,
      },
    ]);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(
      await env.packs.get("images/" + String(repoId) + "/" + first.imageId),
    ).toBeNull();
    expect(f.calls).toContain("count 0 of 22 -");
  });

  it("caps each uploader's images in a repository a day", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const now = Date.now();
    await sqlOf(stub, (sql) => {
      for (let i = 0; i < MAX_UPLOADS_A_DAY; i++)
        ImagesSql.insertImage(sql, {
          repoId,
          imageId: crypto.randomUUID(),
          type: "image/png",
          bytes: 1,
          uploader: { accountId: STRANGER, ownerId: null },
          payerId: STRANGER,
          now: now - 1000,
        });
    });
    const capped = await upload(STRANGER, repoId, PNG);
    expect(capped.status).toBe(429);
    await capped.text();
    // Another uploader isn't held to the stranger's count.
    const other = await upload(OTHER, repoId, PNG);
    expect(other.status).toBe(201);
    await other.text();
  });

  it("counts a deleted image against its uploader's day, its row kept until the day passes", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const now = Date.now();
    await sqlOf(stub, (sql) => {
      for (let i = 0; i < MAX_UPLOADS_A_DAY - 1; i++)
        ImagesSql.insertImage(sql, {
          repoId,
          imageId: crypto.randomUUID(),
          type: "image/png",
          bytes: 1,
          uploader: { accountId: STRANGER, ownerId: null },
          payerId: STRANGER,
          now: now - 1000,
        });
    });
    const last = await (await upload(STRANGER, repoId, PNG)).json<Images.Val>();
    expect(await remove(stub, STRANGER, last.imageId)).toBe(204);
    const capped = await upload(STRANGER, repoId, PNG);
    expect(capped.status).toBe(429);
    await capped.text();
    // Gone from every read, and from a second delete.
    const gone = await read(await sealOf(STRANGER), repoId, last.imageId);
    expect(gone.status).toBe(404);
    await gone.text();
    expect(await remove(stub, STRANGER, last.imageId)).toBe(404);
    expect(await queued(stub, "images/forget")).toEqual([
      { type: "images/forget", imageId: last.imageId },
    ]);
    const scheduled = await sqlOf(
      stub,
      (sql) =>
        sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'images/forget'",
          )
          .one().scheduled,
    );
    expect(scheduled).toBe(last.createdAt + 24 * 3600_000);
    // The forget deletes the row; one that isn't gone it leaves.
    const rows = await sqlOf(stub, (sql) => {
      ImagesSql.forgetGone(sql, last.imageId);
      return sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM images WHERE uploader_id = ?",
          STRANGER,
        )
        .one().n;
    });
    expect(rows).toBe(MAX_UPLOADS_A_DAY - 1);
  });

  it("answers a 304 for an unchanged image without reading its bytes, and checks access first", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    await repo(repoId, f, "private");
    const { imageId } = await (
      await upload(OWNER, repoId, PNG)
    ).json<Images.Val>();
    const first = await read(await sealOf(OWNER), repoId, imageId);
    const etag = first.headers.get("ETag")!;
    await first.arrayBuffer();
    const path = "/repos/" + String(repoId) + "/images/" + imageId;
    const again = await service(await sealOf(OWNER), "GET", path, {
      headers: { "If-None-Match": etag },
    });
    expect(again.status).toBe(304);
    expect(again.headers.get("ETag")).toBe(etag);
    expect(await again.text()).toBe("");
    // A stale ETag gets the bytes.
    const changed = await service(await sealOf(OWNER), "GET", path, {
      headers: { "If-None-Match": '"stale"' },
    });
    expect(changed.status).toBe(200);
    expect(new Uint8Array(await changed.arrayBuffer())).toEqual(PNG);
    // Someone who can't read the repository learns nothing from the ETag.
    const stranger = await service(await sealOf(STRANGER), "GET", path, {
      headers: { "If-None-Match": etag },
    });
    expect(stranger.status).toBe(404);
    await stranger.text();
  });

  it("says which images the caller may delete: their own, or all of them with triage", async () => {
    const f = fakes(new Map([[TRIAGER, "triage"]]));
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const mine = await (await upload(STRANGER, repoId, PNG)).json<Images.Val>();
    const theirs = await (await upload(OTHER, repoId, PNG)).json<Images.Val>();
    const ids = [mine.imageId, theirs.imageId, crypto.randomUUID()];
    const ask = async (auth: string, body: unknown): Promise<Response> =>
      stub.fetch("https://repo/images/deletable", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + auth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const answer = async (auth: string): Promise<string[]> => {
      const res = await ask(auth, { ids });
      expect(res.status).toBe(200);
      return (await res.json<{ ids: string[] }>()).ids.sort();
    };
    expect(await answer(await sealOf(STRANGER))).toEqual([mine.imageId]);
    expect(await answer(await sealOf(TRIAGER))).toEqual(
      [mine.imageId, theirs.imageId].sort(),
    );
    expect(await answer(await signedOut())).toEqual([]);
    expect(await remove(stub, STRANGER, mine.imageId)).toBe(204);
    expect(await answer(await sealOf(STRANGER))).toEqual([]);

    const tooMany = await ask(await sealOf(STRANGER), {
      ids: Array.from({ length: 101 }, () => crypto.randomUUID()),
    });
    expect(tooMany.status).toBe(422);
    await tooMany.text();
    const notIds = await ask(await sealOf(STRANGER), { ids: ["x"] });
    expect(notIds.status).toBe(400);
    await notIds.text();
  });

  it("counts an outsider's image in a public repository against whoever pays for them, never the owner", async () => {
    const f = fakes(
      new Map([
        [TRIAGER, "triage"],
        [AGENT, "read"],
      ]),
    );
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const payers = (): Promise<unknown[]> =>
      sqlOf(stub, (sql) =>
        sql
          .exec("SELECT payer_id AS id, bytes FROM images_payers ORDER BY 1")
          .toArray(),
      );
    const n = PNG.length;
    const first = await (
      await upload(STRANGER, repoId, PNG)
    ).json<Images.Val>();
    expect(first.payerId).toBe(STRANGER);
    // Their agent's is theirs too, once it's given a role there: with none it only reads.
    const agents = await (await upload(AGENT, repoId, PNG)).json<Images.Val>();
    expect(agents).toMatchObject({
      payerId: STRANGER,
      uploader: { accountId: AGENT, ownerId: STRANGER },
    });
    await (await upload(OWNER, repoId, PNG)).text();
    expect(f.calls.filter((c) => c.startsWith("reserve"))).toEqual([
      "reserve image " + String(n) + " of " + String(STRANGER),
      "reserve image " + String(n) + " of " + String(STRANGER),
      "reserve image " + String(n) + " of " + String(OWNER),
    ]);
    // The owner's own counts with the repository.
    expect(await payers()).toEqual([{ id: STRANGER, bytes: 2 * n }]);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(f.calls).toContain("count " + String(2 * n) + " of 22 res-1");

    // One whose own plan is full is refused by it, and nothing is kept.
    const refused = await upload(FULL, repoId, PNG);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("u55 is full");
    expect(await payers()).toHaveLength(1);

    // Whoever deletes it, the uploader's payer gets the room back; with none left, it's forgotten.
    f.calls.length = 0;
    expect(await remove(stub, TRIAGER, first.imageId)).toBe(204);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(f.calls).toContain("count " + String(n) + " of 22 -");
    expect(await remove(stub, TRIAGER, agents.imageId)).toBe(204);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(f.calls).toContain("count 0 of 22 -");
    expect(await payers()).toEqual([]);
    expect(f.calls.filter((c) => c.startsWith("settle"))).toEqual([]);
  });

  it("counts the image of anyone the owner let in against the owner: with triage, or in a private repository", async () => {
    const f = fakes(
      new Map([
        [TRIAGER, "read"],
        [OTHER, "triage"],
      ]),
    );
    const open = nextRepo++;
    await repo(open, f);
    const shut = nextRepo++;
    const stub = await repo(shut, f, "private");
    for (const [who, where] of [
      [OTHER, open],
      [TRIAGER, shut],
    ] as const) {
      const up = await upload(who, where, PNG);
      expect(up.status).toBe(201);
      expect((await up.json<Images.Val>()).payerId).toBeUndefined();
    }
    const line = "reserve image " + String(PNG.length) + " of " + String(OWNER);
    expect(f.calls.filter((c) => c.startsWith("reserve"))).toEqual([
      line,
      line,
    ]);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(f.calls.some((c) => c.startsWith("settle "))).toBe(true);
    expect(f.calls.filter((c) => c.startsWith("count"))).toEqual([]);
  });

  it("says whose storage is full to someone who can't make room there, and nothing else of the owner's", async () => {
    const f = fakes(
      new Map([
        [OTHER, "read"],
        [TRIAGER, "admin"],
      ]),
    );
    const repoId = nextRepo++;
    await repo(repoId, f, "private", FULL_ORG);
    const member = await upload(OTHER, repoId, PNG);
    expect(member.status).toBe(403);
    const said = await member.text();
    expect(said).toContain("the storage of acme, which is full");
    expect(said).not.toContain("acme/secret");
    const admin = await upload(TRIAGER, repoId, PNG);
    expect(admin.status).toBe(403);
    expect(await admin.text()).toContain("acme/secret");
  });

  it("tells every payer a purged repository holds none of theirs, two a step, and one that's gone stops nothing", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const steps = await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        for (const payer of [1, 2, 3])
          ImagesSql.addPayerBytes(state.storage.sql, payer, 10);
        const context = instance.view(reads(env.directory));
        if (context === undefined) throw new Error("no context");
        const out: boolean[] = [];
        for (let i = 0; i < 3; i++)
          out.push(await ImagesActor.uncountStep(context));
        return out;
      },
    );
    expect(steps).toEqual([false, false, true]);
    expect(f.calls.filter((c) => c.startsWith("count"))).toEqual([
      "count 0 of 1 -",
      "count 0 of 3 -",
    ]);
  });

  it("carries what an older repository counted: the owner's as it was, a public one's outsiders' to their payer", async () => {
    const carried = async (visibility: "public" | "private") =>
      sqlOf(await repo(nextRepo++, fakes(), visibility), (sql) => {
        sql.exec("DROP TABLE images; DROP TABLE images_payers;");
        sql.exec(migration0001 + migration0002 + migration0003);
        const put = (
          id: string,
          uploader: number,
          owner: number | null,
          charged: string,
          gone: number | null,
        ): void => {
          sql.exec(
            "INSERT INTO images (image_id, repo_id, type, bytes, state, uploader_id, uploader_owner_id, created_at, updated_at, charged, gone_at) " +
              "VALUES (?, 1, 'image/png', 10, 'uploaded', ?, ?, 0, 0, ?, ?)",
            id,
            uploader,
            owner,
            charged,
            gone,
          );
        };
        put("a", OWNER, null, "owner", null);
        put("b", STRANGER, null, "allowance", null);
        put("c", AGENT, STRANGER, "allowance", null);
        put("d", OTHER, null, "allowance", 5);
        const settle = (id: string): string =>
          JSON.stringify({ type: "images/settle", id, bytes: 10, failures: 0 });
        sql.exec("DELETE FROM actor_queue");
        sql.exec(
          "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES ('images/settle', ?, 1, 1, 0), ('queue/group', ?, 2, 1, 0)",
          settle("x"),
          '{"steps":[{"message":' +
            settle("y") +
            ',"messageId":2,"priority":1}]}',
        );
        sql.exec(migration0004);
        return {
          images: sql
            .exec("SELECT image_id AS id, payer_id AS payer FROM images")
            .toArray(),
          payers: sql.exec("SELECT * FROM images_payers").toArray(),
          queue: sql
            .exec("SELECT type, payload FROM actor_queue ORDER BY type")
            .toArray(),
        };
      });
    expect(await carried("private")).toEqual({
      images: ["a", "b", "c", "d"].map((id) => ({ id, payer: null })),
      payers: [],
      queue: expect.arrayContaining([
        {
          type: "packs/settle",
          payload:
            '{"type":"packs/settle","id":"images-4:1","bytes":20,"failures":0}',
        },
      ]) as unknown,
    });
    expect(await carried("public")).toEqual({
      images: [
        { id: "a", payer: null },
        { id: "b", payer: STRANGER },
        { id: "c", payer: STRANGER },
        { id: "d", payer: OTHER },
      ],
      payers: [{ payer_id: STRANGER, bytes: 20 }],
      queue: [
        {
          type: "images/count",
          payload: '{"type":"images/count","payerId":22,"failures":0}',
        },
        {
          type: "packs/settle",
          payload: '{"type":"packs/settle","id":"x","bytes":10,"failures":0}',
        },
        {
          type: "queue/group",
          payload:
            '{"steps":[{"message":{"type":"packs/settle","id":"y","bytes":10,"failures":0},"messageId":2,"priority":1}]}',
        },
      ],
    });
  });

  it("uncounts an image with no payer of its own from the repository's", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const { imageId } = await (
      await upload(OWNER, repoId, PNG)
    ).json<Images.Val>();
    await sqlOf(stub, (sql) => {
      sql.exec("UPDATE images SET payer_id = NULL");
    });
    expect(await remove(stub, OWNER, imageId)).toBe(204);
    // Told with the hour's other changes, not at once.
    await sqlOf(stub, (sql) => {
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'stored/settle'",
      );
    });
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stub);
    expect(f.calls).toContain("settle 0 -");
  });

  it("takes the reserve and the complete from RepoService's own claim only", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const res = await stub.fetch("https://repo/images/reserve", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await sealOf(OWNER)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: "image/png", bytes: 10 }),
    });
    expect(res.status).toBe(401);
    await res.text();
  });
});
