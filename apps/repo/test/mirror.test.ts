// The mirror in the Workers runtime (mirror/mirror-ops.ts): set up, a push started as a Container job on
// a fake engine with the default branch and v* tags only, its report swapped into how the push ended, and
// a start that fails tried again later. The keys object's say-so (KeysClient.mirrorKey) is faked here, and
// read through the seams (mirror-seams.ts) as the mirror reads it.
import { MIRROR_ROUTES } from "../src/mirror/mirror-routes.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import type {
  JobRequest,
  MirrorKey,
  MirrorResult,
  PackJobReport,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as KeysClient from "../src/keys/keys-client.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as MirrorOps from "../src/mirror/mirror-ops.ts";
import * as MirrorSql from "../src/mirror/mirror-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { rowsIn } from "./rows-of.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";

const KEY: MirrorKey = {
  key: "r1.k1",
  name: "GITHUB_MIRROR",
  shape: { prefix: "gho_", length: 40, alphabet: "base62" },
  hosts: ["github.com"],
};

/** What the keys object answers: the key given to the mirror (by name), and where it may go. */
const seams = vi.hoisted(() => ({
  place: {
    hosts: ["github.com"],
    headers: [{ header: "authorization", how: "basic" }],
    calls: null,
  } as KeyPlace.Place,
  given: new Set<string>(["GITHUB_MIRROR"]),
  giver: 11,
  asked: [] as number[],
}));

/** The organization whose repositories these are; 11 sets their mirrors up. */
const OWNER = 30;

/** Who has a role in every repository here, as its Tenant answers, and the people of their owner. */
const standing = {
  here: new Set<number>([11]),
  /** Whose account was revoked on the whole site. */
  revoked: new Set<number>(),
  down: false,
  owners: [21, 22] as readonly number[],
};
vi.mock("../src/keys/keys-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof KeysClient>()),
  mirrorKey: (_a: unknown, home: { repoId: number }, name: string) => {
    seams.asked.push(home.repoId);
    return Promise.resolve(
      seams.given.has(name)
        ? { key: { ...KEY, name }, place: seams.place, givenBy: seams.giver }
        : { key: null, place: null, givenBy: null },
    );
  },
}));

const oid = (n: number): string => n.toString(16).padStart(40, "0");

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

/** A repository with a pack, main, a dev branch and tags v1 and nightly; its engine's starts recorded. */
async function repository(
  repoId: number,
  visibility: "public" | "private",
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    const ports = instance.portsOf(reads(env.directory));
    instance.ports = {
      ...ports,
      tenant: {
        ...ports.tenant,
        roles: (_tenantId, body) =>
          standing.down
            ? Promise.reject(new Error("tenant unreachable"))
            : Promise.resolve({
                roles: body.repos.flatMap((id) =>
                  body.accounts
                    .filter((a) => standing.here.has(a))
                    .map((accountId) => ({
                      repoId: id,
                      accountId,
                      role: "admin" as const,
                    })),
                ),
              }),
      },
      directory: {
        ...ports.directory,
        whoAct: (ids) =>
          Promise.resolve(
            new Set(ids.filter((id) => !standing.revoked.has(id))),
          ),
        peopleOf: () => Promise.resolve(standing.owners),
      },
      engine: {
        ...noEngine,
        startJob(req) {
          started.push(req);
          return engine.down
            ? Promise.reject(new Error("engine unreachable"))
            : Promise.resolve({ job_id: req.job_id, forgotten: [] });
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: 11,
      name: "mirror" + String(repoId),
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() => {
      listPack(
        context.sql,
        {
          key: `r${String(repoId)}/1700000000000-p0.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
      for (const [name, n] of [
        ["refs/heads/main", 1],
        ["refs/heads/dev", 2],
        ["refs/tags/v1", 3],
        ["refs/tags/nightly", 4],
      ] as const)
        context.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          name,
          oid(n),
        );
    });
  });
}

async function post(
  repoId: number,
  jobId: string,
  body: PackJobReport,
): Promise<Response> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  return stub(repoId).fetch(`https://repo/packs/jobs/${jobId}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Report `value` for the mirror job `req` started, and swap it. */
async function reportAndSwap(
  repoId: number,
  req: JobRequest,
  value: MirrorResult,
): Promise<void> {
  const report: PackJobReport = {
    repo: "r" + String(repoId),
    job_id: req.job_id,
    kind: "mirror",
    result: { ok: true, kind: "mirror", value },
  };
  expect((await post(repoId, req.job_id, report)).status).toBe(200);
  await inRepo(repoId, async (c) => {
    await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
  });
}

/** Run the wanted push now, whenever it was wanted for. */
async function pushNow(repoId: number): Promise<void> {
  await inRepo(repoId, async (c) => {
    c.sql.exec("UPDATE mirror SET due_at = 0 WHERE due_at IS NOT NULL");
    await MirrorOps.start(c);
  });
}

/** What `who` was told (11 set the mirror up), as the Inbox's outbox holds it. */
const told = (repoId: number, who = 11): Promise<Inbox.Delivery[]> =>
  inRepo(repoId, (c) =>
    ReplicationOps.pending(c)
      .filter((r) => r.dest === "inbox:" + String(who))
      .flatMap((r) => {
        const v = JSON.parse(r.event) as {
          type: string;
          delivery?: Inbox.Delivery;
        };
        return v.type === "inbox/delivery" && v.delivery !== undefined
          ? [v.delivery]
          : [];
      }),
  );

const ok = (refs: [string, string][], bytes: number): MirrorResult => ({
  refs: refs.map(([ref, sha]) => ({
    ref,
    old: "0".repeat(40),
    new: sha,
    ok: true,
    message: "",
  })),
  bytes,
  ms: 900,
});

describe("mirror", () => {
  it("pushes the default branch and v* tags, with the key given to the mirror", async () => {
    const started: JobRequest[] = [];
    await repository(9601, "public", started);
    const set = await inRepo(9601, (c) =>
      MirrorOps.put(
        c,
        { remote: "https://github.com/c9r/githost.git", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    expect(set.created).toBe(true);
    expect(set.view.remote).toEqual({
      host: "github.com",
      path: "c9r/githost",
    });
    expect(set.view.pending).toBe(true);
    await pushNow(9601);
    expect(started).toHaveLength(1);
    const [req] = started;
    if (req === undefined) throw new Error("not started");
    expect(req.job).toEqual({
      kind: "mirror",
      repoId: 9601,
      remote: { host: "github.com", path: "c9r/githost" },
      refs: [
        ["refs/heads/main", oid(1)],
        ["refs/tags/v1", oid(3)],
      ],
      key: KEY,
    });
    // The key is asked of this repository's own keys object, and only of it.
    expect(new Set(seams.asked)).toEqual(new Set([9601]));
    await reportAndSwap(
      9601,
      req,
      ok(
        [
          ["refs/heads/main", oid(1)],
          ["refs/tags/v1", oid(3)],
        ],
        4096,
      ),
    );
    const v = await inRepo(9601, (c) =>
      MirrorOps.view(c.sql, "main", Date.now()),
    );
    expect(v?.pending).toBe(false);
    expect(v?.lastPush).toMatchObject({
      sha: oid(1),
      ok: true,
      bytes: 4096,
      ms: 900,
      error: null,
    });
  });

  it("is pending until how the push went is recorded", async () => {
    const started: JobRequest[] = [];
    await repository(9699, "public", started);
    await inRepo(9699, (c) =>
      MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    await pushNow(9699);
    const jobId = started[0]?.job_id ?? "";
    await inRepo(9699, async (c) => {
      const pending = () => {
        const v = MirrorOps.view(c.sql, "main", Date.now());
        return { pending: v?.pending, ok: v?.lastPush?.ok };
      };
      const report = JSON.stringify({ ok: false, error: "no way there" });
      expect(PacksSql.reportJob(c.sql, jobId, report)).toBe(true);
      // Reported, and its swap still to come: a page read now would say that nothing was pushed, for good.
      expect(pending()).toEqual({ pending: true, ok: undefined });
      await JobsOps.swap(c, { type: "packs/swap", jobId });
      expect(pending()).toEqual({ pending: false, ok: false });
    });
  });

  it("wants a push when the default branch or a v* tag moves, and not for others", async () => {
    await repository(9602, "public", []);
    await inRepo(9602, async (c) => {
      await MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      );
      MirrorSql.clearDue(c.sql);
      const now = 1_800_000_000_000;
      MirrorOps.noteRefs(
        c.sql,
        "main",
        ["refs/heads/dev", "refs/tags/nightly"],
        now,
      );
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(null);
      MirrorOps.noteRefs(c.sql, "main", ["refs/tags/v2"], now);
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(now + MirrorOps.DELAY_MS);
      MirrorOps.noteRefs(c.sql, "main", ["refs/heads/main"], now - 5_000);
      expect(MirrorSql.select(c.sql)?.dueAt).toBe(
        now - 5_000 + MirrorOps.DELAY_MS,
      );
    });
  });

  it("is set up only by the key's giver; given again by someone else, or taken away, the next push stops", async () => {
    const started: JobRequest[] = [];
    await repository(9607, "public", started);
    // Another admin can't point someone's key anywhere.
    await expect(
      inRepo(9607, (c) =>
        MirrorOps.put(
          c,
          { remote: "github.com/b/private-thing", key: "GITHUB_MIRROR" },
          12,
        ),
      ),
    ).rejects.toMatchObject({ status: 403, type: "not-giver" });
    expect(
      await inRepo(9607, (c) => MirrorOps.view(c.sql, "main", Date.now())),
    ).toBe(null);
    await inRepo(9607, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    // Given to the mirror again, by someone else: it lapses until they set it up.
    seams.giver = 12;
    await pushNow(9607);
    const lapsed = await inRepo(9607, (c) => MirrorSql.select(c.sql));
    expect(lapsed?.lastPush?.error).toMatch(/by someone else since/);
    expect(lapsed?.dueAt).toBe(null);
    seams.giver = 11;
    // Taken away by its giver (or the key removed): the next start finds no giving, and stops.
    seams.given.delete("GITHUB_MIRROR");
    await inRepo(9607, (c) => {
      MirrorOps.pushNow(c, true);
    });
    await pushNow(9607);
    const taken = await inRepo(9607, (c) => MirrorSql.select(c.sql));
    expect(taken?.lastPush?.error).toMatch(/isn't given to the mirror/);
    expect(taken?.dueAt).toBe(null);
    seams.given.add("GITHUB_MIRROR");
    expect(started).toHaveLength(0);
  });

  it("is refused for a key not given to the mirror or not for the host", async () => {
    await repository(9605, "public", []);
    for (const [remote, key] of [
      ["github.com/c9r/x", "NOT_GIVEN"],
      ["gitlab.com/c9r/x", "GITHUB_MIRROR"],
    ] as const)
      await expect(
        inRepo(9605, (c) => MirrorOps.put(c, { remote, key }, 11)),
      ).rejects.toMatchObject({ status: 422, type: "key-not-given" });
    for (const remote of [
      "github.com/c9r",
      "github.com/../x",
      "github.com/c9r/..",
    ])
      await expect(
        inRepo(9605, (c) =>
          MirrorOps.put(c, { remote, key: "GITHUB_MIRROR" }, 11),
        ),
      ).rejects.toBeInstanceOf(HttpError);
    expect(
      await inRepo(9605, (c) => MirrorOps.view(c.sql, "main", Date.now())),
    ).toBe(null);
  });

  it("is refused, as it's set up, for a key that couldn't push there", async () => {
    await repository(9650, "public", []);
    const put = (name: string) =>
      inRepo(9650, (c) =>
        MirrorOps.put(
          c,
          { remote: `github.com/c9r/${name}`, key: "GITHUB_MIRROR" },
          11,
        ),
      );
    const whole = seams.place;
    const push = (method: "GET" | "POST", end: string) => ({
      name: "push",
      method,
      path: `/c9r/x.git/${end}`,
    });
    try {
      // Kept for one repository, as the mirror's form keeps it.
      seams.place = {
        ...whole,
        calls: [push("GET", "info/refs"), push("POST", "git-receive-pack")],
      };
      await expect(put("other")).rejects.toMatchObject({
        type: "key-not-given",
        message: "The key GITHUB_MIRROR doesn't push to github.com/c9r/other",
      });
      // To read alone.
      seams.place = { ...whole, calls: [push("GET", "info/refs")] };
      await expect(put("x")).rejects.toMatchObject({
        message: "The key GITHUB_MIRROR doesn't push to github.com/c9r/x",
      });
      seams.place = {
        ...whole,
        headers: [{ header: "authorization", how: "bearer" }],
      };
      await expect(put("x")).rejects.toThrow(/isn't sent as a Basic sign-in/);
      seams.place = {
        ...whole,
        calls: [push("GET", "info/refs"), push("POST", "git-receive-pack")],
      };
      expect((await put("x")).created).toBe(true);
    } finally {
      seams.place = whole;
    }
  });

  it("records a start that fails, and tries again later; a key taken away isn't tried again", async () => {
    const started: JobRequest[] = [];
    const engine = { down: true };
    await repository(9606, "public", started, engine);
    await inRepo(9606, (c) =>
      MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    const before = Date.now();
    await pushNow(9606);
    const failed = await inRepo(9606, (c) => MirrorSql.select(c.sql));
    expect(failed?.lastPush?.error).toMatch(/not started: engine unreachable/);
    expect(failed?.dueAt).toBeGreaterThanOrEqual(before + MirrorOps.RETRY_MS);
    // Its page shows the failure and when it tries again, not a push on its way.
    const shown = await inRepo(9606, (c) =>
      MirrorOps.view(c.sql, "main", Date.now()),
    );
    expect(shown?.pending).toBe(false);
    expect(shown?.retryAt).toBe(failed?.dueAt);
    // The pack job slot is free again.
    engine.down = false;
    seams.given.delete("GITHUB_MIRROR");
    await pushNow(9606);
    const taken = await inRepo(9606, (c) => MirrorSql.select(c.sql));
    expect(taken?.lastPush?.error).toMatch(/isn't given to the mirror/);
    expect(taken?.dueAt).toBe(null);
    seams.given.add("GITHUB_MIRROR");
  });

  it("tells whoever set it up that it stopped, at once when nothing tries again, and once each time", async () => {
    const started: JobRequest[] = [];
    await repository(9608, "public", started);
    await inRepo(9608, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    /** A push here, and what the other side made of it. */
    const pushed = async (message: string): Promise<void> => {
      await inRepo(9608, (c) => {
        MirrorOps.pushNow(c, true);
      });
      await pushNow(9608);
      const req = started.at(-1);
      if (req === undefined) throw new Error("not started");
      const [ref] = ok([["refs/heads/main", oid(1)]], 10).refs;
      if (ref === undefined) throw new Error("no ref");
      await reportAndSwap(9608, req, {
        refs: [{ ...ref, ok: message === "", message }],
        bytes: 10,
        ms: 5,
      });
    };
    await pushed("");
    expect(await told(9608)).toEqual([]);
    await pushed("not a fast-forward; a mirror never forces");
    const first = await told(9608);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      reason: "account",
      repo: { repoId: 9608 },
      subject: {
        type: "AccountNotice",
        title:
          "Changes in mirror9608 aren't reaching github.com/b/x: github.com has commits this one doesn't, and a mirror never overwrites them. Bring them here, or remove them there",
        url: "/repos/9608/settings/mirror",
      },
    });
    // The next pushes fail the same way, and say nothing more.
    await pushed("not a fast-forward; a mirror never forces");
    expect(await told(9608)).toHaveLength(1);
    // Mended, then stopped again: that's news.
    await pushed("");
    await pushed("not a fast-forward; a mirror never forces");
    const again = await told(9608);
    expect(again).toHaveLength(2);
    expect(new Set(again.map((d) => d.event)).size).toBe(2);
  });

  it("tells whoever set it up again, though the last one was told", async () => {
    await repository(9613, "public", []);
    await inRepo(9613, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    seams.given.delete("GITHUB_MIRROR");
    await pushNow(9613);
    expect(await told(9613)).toHaveLength(1);
    // Set up again by the release before this one, which leaves told_at as it was.
    await inRepo(9613, (c) => {
      c.sql.exec("UPDATE mirror SET set_at = told_at + 1");
      MirrorOps.pushNow(c, true);
    });
    await pushNow(9613);
    seams.given.add("GITHUB_MIRROR");
    expect(await told(9613)).toHaveLength(2);
  });

  it("keeps what the other side said of a push it turned down, tells once, and logs why without names", async () => {
    const started: JobRequest[] = [];
    await repository(9651, "public", started);
    await inRepo(9651, (c) =>
      MirrorOps.put(
        c,
        { remote: "github.com/c9r/x", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    await pushNow(9651);
    const [req] = started;
    if (req === undefined) throw new Error("not started");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refusal = ok([["refs/heads/main", oid(1)]], 10);
    await reportAndSwap(9651, req, {
      ...refusal,
      refs: refusal.refs.map((r) => ({
        ...r,
        ok: false,
        message: "protected branch hook declined",
      })),
      said: "error: GH006: Protected branch update failed for refs/heads/main.\nerror: Changes must be made through a pull request.",
    });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(lines).toEqual([
      "mirror: r9651 push refused (GH006): protected branch hook declined",
    ]);
    const row = await inRepo(9651, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(
      /^refs\/heads\/main: protected branch hook declined\nerror: GH006.*\nerror: Changes must be made/,
    );
    // Trying again changes nothing: it waits for a push here, or for somebody to ask.
    expect(row?.dueAt).toBe(null);
    expect((await told(9651)).map((d) => d.subject.title)).toEqual([
      expect.stringMatching(
        /aren't reaching github\.com\/c9r\/x: That branch is protected on github\.com/,
      ),
    ]);
  });

  it("doesn't try a refused key again by itself, and tries what may pass further and further apart", async () => {
    const started: JobRequest[] = [];
    await repository(9620, "public", started);
    await inRepo(9620, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    /** A push the engine couldn't make, for `error`, `failingFor` after the first: how long until the next try. */
    const wait = async (
      error: string,
      failingFor: number,
    ): Promise<number | null> => {
      await inRepo(9620, (c) => {
        MirrorOps.pushNow(c, true);
        c.sql.exec(
          "UPDATE mirror SET failing_since = ?",
          Date.now() - failingFor,
        );
      });
      await pushNow(9620);
      const req = started.at(-1);
      if (req === undefined) throw new Error("not started");
      const report: PackJobReport = {
        repo: "r9620",
        job_id: req.job_id,
        kind: "mirror",
        result: { ok: false, error },
      };
      expect((await post(9620, req.job_id, report)).status).toBe(200);
      await inRepo(9620, (c) =>
        JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id }),
      );
      const row = await inRepo(9620, (c) => MirrorSql.select(c.sql));
      expect(row?.lastPush?.error).toContain(error);
      return row?.dueAt === null || row?.dueAt === undefined
        ? null
        : row.dueAt - (row.lastPush?.at ?? 0);
    };
    for (const status of ["401", "404", "301"])
      expect(
        await wait(`the remote answered ${status} to discovery: `, 0),
      ).toBe(null);
    // Our own key door's refusal: nothing changes until somebody changes the key.
    const door =
      'the remote answered 403 to discovery: {"message":"githost: K goes only in authorization (bearer)"}';
    expect(await wait(door, 0)).toBe(null);
    // Nor for a repository archived there, or one that moved, found while asking whether strangers can read it.
    for (const never of [
      "the remote answered 403 to discovery: This repository was archived so it is read-only.",
      "couldn't tell whether the remote is private: it answered 301",
    ])
      expect(await wait(never, 0)).toBe(null);
    // Told at once, since nothing more happens by itself, and once.
    expect(await told(9620)).toHaveLength(1);
    const hour = 60 * 60_000;
    const busy = "the remote answered 403 to discovery: ";
    expect(await wait(busy, 0)).toBe(MirrorOps.RETRY_MS);
    const later = await wait(busy, 3 * hour);
    expect(later).toBeGreaterThanOrEqual(3 * hour);
    expect(later).toBeLessThan(3 * hour + 60_000);
    expect(await wait(busy, 90 * hour)).toBe(24 * hour);
  });

  it("tells of a failure it tries again only once that has lasted an hour", async () => {
    await repository(9609, "public", [], { down: true });
    await inRepo(9609, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    await pushNow(9609);
    await pushNow(9609);
    expect(await told(9609)).toEqual([]);
    await inRepo(9609, (c) => {
      c.sql.exec(
        "UPDATE mirror SET failing_since = failing_since - ?",
        MirrorOps.TELL_AFTER_MS,
      );
    });
    await pushNow(9609);
    await pushNow(9609);
    expect(await told(9609)).toHaveLength(1);
  });

  it("pushes a private repository only where the engine finds it private too, and stops at once where it doesn't", async () => {
    const started: JobRequest[] = [];
    await repository(9604, "private", started);
    await inRepo(9604, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    await pushNow(9604);
    const [req] = started;
    if (req === undefined) throw new Error("not started");
    expect(req.job).toMatchObject({
      kind: "mirror",
      privateRemote: { host: "github.com", path: "b/x" },
    });
    // An engine a release behind reads only this one, and finds nowhere to push.
    expect(req.job).not.toHaveProperty("remote");
    const report: PackJobReport = {
      repo: "r9604",
      job_id: req.job_id,
      kind: "mirror",
      result: {
        ok: false,
        error:
          "the remote is public, and this repository isn't: nothing was sent",
      },
    };
    expect((await post(9604, req.job_id, report)).status).toBe(200);
    await inRepo(9604, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
    });
    const row = await inRepo(9604, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.ok).toBe(false);
    // Only somebody there can change it, so nothing tries again, and whoever set it up is told.
    expect(row?.dueAt).toBe(null);
    expect((await told(9604)).map((d) => d.subject.title)).toEqual([
      "Changes in mirror9604 aren't reaching github.com/b/x: Anybody can read that repository on github.com, and this one is private. Nothing was sent. Make it private there, then press Push now on the mirror's page",
    ]);
  });

  it("doesn't go on by itself once a public repository is private, until somebody asks for a push", async () => {
    const started: JobRequest[] = [];
    await repository(9614, "public", started);
    await inRepo(9614, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    const asPrivate = (c: Repo.Context): Repo.Context => ({
      ...c,
      entity: { ...c.entity, visibility: "private" },
    });
    await inRepo(9614, async (c) => {
      c.sql.exec("UPDATE mirror SET due_at = 0");
      await MirrorOps.start(asPrivate(c));
    });
    expect(started).toHaveLength(0);
    await inRepo(9614, async (c) => {
      MirrorOps.pushNow(asPrivate(c), true);
      c.sql.exec("UPDATE mirror SET due_at = 0");
      await MirrorOps.start(asPrivate(c));
    });
    expect(started[0]?.job).toHaveProperty("privateRemote");
    expect(started[0]?.job).not.toHaveProperty("remote");
  });

  it("doesn't take an agent's Push now for a person's yes, once the repository is private", async () => {
    const started: JobRequest[] = [];
    await repository(9616, "public", started);
    await inRepo(9616, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    const ask = (byPerson: boolean): Promise<void> =>
      inRepo(9616, async (c) => {
        const now: Repo.Context = {
          ...c,
          entity: { ...c.entity, visibility: "private" },
        };
        MirrorOps.pushNow(now, byPerson);
        c.sql.exec("UPDATE mirror SET due_at = 0");
        await MirrorOps.start(now);
      });
    await ask(false);
    expect(started).toHaveLength(0);
    const row = await inRepo(9616, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(/a person has to ask/);
    expect(row?.dueAt).toBe(null);
    await ask(true);
    expect(started).toHaveLength(1);
  });

  it("sends nothing private once whoever set it up has left, and tells the owner's people instead, once", async () => {
    const started: JobRequest[] = [];
    await repository(9617, "private", started);
    await inRepo(9617, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    // Stopped for another reason first, which they were told while they were here.
    seams.given.delete("GITHUB_MIRROR");
    await pushNow(9617);
    seams.given.add("GITHUB_MIRROR");
    expect(await told(9617)).toHaveLength(1);
    standing.here.delete(11);
    try {
      for (let i = 0; i < 2; i++) {
        await inRepo(9617, (c) => {
          MirrorOps.pushNow(c, true);
        });
        await pushNow(9617);
      }
    } finally {
      standing.here.add(11);
    }
    expect(started).toHaveLength(0);
    const row = await inRepo(9617, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(/can't reach this repository now/);
    expect(row?.dueAt).toBe(null);
    expect(await told(9617)).toHaveLength(1);
    for (const owner of standing.owners)
      expect((await told(9617, owner)).map((d) => d.subject.title)).toEqual([
        "Changes in mirror9617 aren't reaching github.com/b/x: Whoever set the mirror up can't reach this repository now, and it's private, so nothing was sent. To go on, stop mirroring, then set it up again with a key of your own",
      ]);
  });

  it("sends nothing private for somebody whose account was revoked, though their role still stands", async () => {
    const started: JobRequest[] = [];
    await repository(9619, "private", started);
    await inRepo(9619, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    standing.revoked.add(11);
    try {
      await pushNow(9619);
    } finally {
      standing.revoked.delete(11);
    }
    expect(started).toHaveLength(0);
    const row = await inRepo(9619, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(/can't reach this repository now/);
    expect(row?.dueAt).toBe(null);
    expect(await told(9619)).toEqual([]);
    for (const owner of standing.owners)
      expect(await told(9619, owner)).toHaveLength(1);
  });

  it("sends nothing private when nobody can say whether they still have a role, and asks again later", async () => {
    const started: JobRequest[] = [];
    await repository(9618, "private", started);
    await inRepo(9618, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    const before = Date.now();
    standing.down = true;
    try {
      await pushNow(9618);
    } finally {
      standing.down = false;
    }
    expect(started).toHaveLength(0);
    const row = await inRepo(9618, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(/couldn't tell whether/);
    expect(row?.dueAt).toBeGreaterThanOrEqual(before + MirrorOps.RETRY_MS);
    await pushNow(9618);
    expect(started).toHaveLength(1);
  });

  it("never carries a yes to sending private code over to a remote set up since", async () => {
    const started: JobRequest[] = [];
    await repository(9615, "private", started);
    const as = (
      c: Repo.Context,
      visibility: "public" | "private",
    ): Repo.Context => ({ ...c, entity: { ...c.entity, visibility } });
    // Private, and set up: a yes, for this remote.
    await inRepo(9615, async (c) => {
      await MirrorOps.put(
        c,
        { remote: "github.com/b/x", key: "GITHUB_MIRROR" },
        11,
      );
      // Its own first push would be on its way, and hold the next one back.
      MirrorSql.clearDue(c.sql);
    });
    expect(await inRepo(9615, (c) => MirrorSql.select(c.sql)?.forPrivate)).toBe(
      true,
    );
    // Made public, and set up again for another remote, a moment later.
    await new Promise((r) => setTimeout(r, 5));
    await inRepo(9615, (c) =>
      MirrorOps.put(
        as(c, "public"),
        { remote: "github.com/contractor/x", key: "GITHUB_MIRROR" },
        11,
      ),
    );
    // Private again: nobody said yes to that one.
    await inRepo(9615, async (c) => {
      c.sql.exec("UPDATE mirror SET due_at = 0");
      await MirrorOps.start(as(c, "private"));
    });
    expect(started).toHaveLength(0);
    const row = await inRepo(9615, (c) => MirrorSql.select(c.sql));
    expect(row?.lastPush?.error).toMatch(/isn't public/);
  });

  it("tells whoever set it up when the repository stops being public", async () => {
    await repository(9610, "public", []);
    await inRepo(9610, (c) =>
      MirrorOps.put(c, { remote: "github.com/b/x", key: "GITHUB_MIRROR" }, 11),
    );
    await inRepo(9610, async (c) => {
      c.sql.exec("UPDATE mirror SET due_at = 0");
      await MirrorOps.start({
        ...c,
        entity: { ...c.entity, visibility: "private" },
      });
    });
    const [notice] = await told(9610);
    expect(notice?.subject.title).toBe(
      "Changes in mirror9610 aren't reaching github.com/b/x: This repository is private now, and the mirror was set up when it was public. To go on, press Push now on the mirror's page",
    );
  });

  it("stays within its rows for each ref it pushes, at 2 tags and at 200", async () => {
    const { rows } = PacksActor.policies["packs/mirror"];
    if (rows?.each === undefined) throw new Error("no rows for each ref");
    const { each } = rows;
    for (const [repoId, n] of [
      [9611, 2],
      [9612, 200],
    ] as const) {
      const started: JobRequest[] = [];
      await repository(repoId, "public", started);
      await inRepo(repoId, (c) => {
        c.storage.transactionSync(() => {
          for (let i = 0; i < n; i++)
            c.sql.exec(
              "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
              `refs/tags/v2.${String(i)}`,
              oid(10 + i),
            );
        });
      });
      // Each of /mirror's routes beside them, its permission check aside (a few rows of its own).
      const routes = await inRepo(repoId, async (c) => {
        const put = await rowsIn(
          c.sql,
          () =>
            MirrorOps.put(
              c,
              {
                remote: "https://github.com/c9r/githost.git",
                key: "GITHUB_MIRROR",
              },
              11,
            ),
          true,
        );
        const get = await rowsIn(
          c.sql,
          async () => MirrorOps.view(c.sql, "main", Date.now()),
          true,
        );
        const push = await rowsIn(
          c.sql,
          async () => MirrorOps.pushNow(c, true),
          true,
        );
        return { put, get, push };
      });
      for (const [method, path, used] of [
        ["PUT", "/mirror", routes.put],
        ["GET", "/mirror", routes.get],
        ["POST", "/mirror/push", routes.push],
      ] as const) {
        const declared = MIRROR_ROUTES.find(
          (r) => r.method === method && r.path === path,
        )?.rows;
        expect(used.read, method + " " + path).toBeLessThanOrEqual(
          declared?.read ?? 0,
        );
        expect(used.written, method + " " + path).toBeLessThanOrEqual(
          declared?.written ?? 0,
        );
      }
      const used = await inRepo(repoId, async (c) => {
        c.sql.exec("UPDATE mirror SET due_at = 0 WHERE due_at IS NOT NULL");
        return rowsIn(c.sql, () => MirrorOps.start(c), true);
      });
      expect(started).toHaveLength(1);
      // The default branch, v1, the nightly tag and the ones added: each read.
      const refs = n + 3;
      expect(used.read).toBeLessThanOrEqual(rows.read + each.read * refs);
      expect(used.written).toBeLessThanOrEqual(
        rows.written + each.written * refs,
      );
      const removed = await inRepo(repoId, (c) =>
        rowsIn(c.sql, async () => MirrorOps.remove(c), true),
      );
      const gone = MIRROR_ROUTES.find(
        (r) => r.method === "DELETE" && r.path === "/mirror",
      )?.rows;
      expect(removed.read).toBeLessThanOrEqual(gone?.read ?? 0);
      expect(removed.written).toBeLessThanOrEqual(gone?.written ?? 0);
    }
  });
});
