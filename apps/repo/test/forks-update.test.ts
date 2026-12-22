// POST /forks/update-branch (forks-update.ts, #622): a fork's branch takes in a pull request's base from
// another repository, on nothing but the caller's own access here and there. The world is collab-world's:
// repository 1001, owned by OWNER, is the fork; 2002, faked at the forks port, is the base.
import type { CodeActions } from "@githost/engine/contract";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Forks from "../src/forks/forks.ts";
import type * as ForksPort from "../src/forks/forks-port.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { updateFromBase } from "../src/forks/forks-update.ts";
import * as MergeClient from "../src/merge/merge-client.ts";
import type * as Merge from "../src/merge/merge.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { OTHER, OWNER, T0, withCollab } from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";

const FORK = 1001;
const BASE = 2002;
const NETWORK = 77;
const OURS = "b".repeat(40);
const THEIRS = "a".repeat(40);
const MADE = "c".repeat(40);
const MOVED = "d".repeat(40);
const LENT = "r2002/base.pack";

type EngineMerge = CodeActions["merge"]["answer"];

const person = (
  id: number,
  login: string,
  token: Principal["token"] = null,
): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** A token that writes contents, but only in `repos`. */
const limitedTo = (repos: number[]): NonNullable<Principal["token"]> => ({
  id: "t-1",
  scopes: { contents: "write" },
  repos,
  refs: null,
  paths: null,
  expiresAt: null,
  agentsOrg: null,
});

interface Given {
  readonly claims?: Principal;
  readonly req?: Partial<Merge.UpdateFromBase>;
  readonly visibility?: Repo.Visibility;
  /** What the base answers the loan with; its branch's tip unless said. */
  readonly upstream?: Awaited<ReturnType<ForksPort.Port["upstream"]>>;
  /** The fork's parent: the base, unless said. */
  readonly parentId?: number;
  /** The paths each side changes, by the head of the dry run that asks. */
  readonly changes?: Readonly<Record<string, readonly string[]>>;
  /** The fork is made public while the base answers. */
  readonly madePublic?: boolean;
  readonly during?: (access: Repo.ContextAccess) => void;
}

/** One update asked of the fork, and everything it left behind. */
const run = (g: Given = {}) =>
  withCollab(async (plain) => {
    const { context } = plain;
    const { sql } = context;
    const asked: unknown[] = [];
    const borrowed: string[] = [];
    const merges: Record<string, unknown>[] = [];
    const packs: Forks.Lent["packs"] = [
      {
        key: LENT,
        objects: 5,
        bytes: 500,
        duplicates: 0,
        stray: false,
      },
    ];
    const access: Repo.ContextAccess = {
      ...plain,
      iss: "auth",
      claims: g.claims ?? person(OWNER, "octo"),
      context: {
        ...context,
        entity: {
          ...context.entity,
          visibility: g.visibility ?? "private",
          parentId: g.parentId ?? BASE,
        },
        ports: {
          ...context.ports,
          forks: {
            ...unusedForks,
            upstream: async (repoId, fork, networkId, branch, _act, caller) => {
              asked.push([repoId, fork, networkId, branch, caller?.id]);
              if (g.madePublic === true)
                access.context.entity = {
                  ...access.context.entity,
                  visibility: "public",
                };
              return g.upstream ?? { keys: [LENT], tip: THEIRS, packs };
            },
            borrow: async (_network, _holder, keys) => {
              borrowed.push(...keys);
            },
          },
          engine: {
            ...noEngine,
            async code<T>(_g: unknown, action: string, params: Engine.Params) {
              // The change's paths, for a writer held to some; and the push hooks' inputs.
              if (action !== "merge")
                return {
                  ok: true,
                  value: {
                    refs: [],
                    paths: {
                      paths: g.changes?.[String(params["theirs"])] ?? [
                        "src/a.ts",
                      ],
                      truncated: false,
                    },
                  },
                } as Engine.Answer<T>;
              merges.push({ ...params });
              g.during?.(access);
              const rebase = params["method"] === "rebase-onto";
              const value: EngineMerge = {
                method: rebase ? "rebase" : "merge",
                oid: MADE,
                conflicts: [],
                conflictsTotal: 0,
                rewritten: rebase ? [[OURS, MADE]] : [],
                pack: { key: "k", objects: 3, bytes: 120 },
              };
              return { ok: true, value } as Engine.Answer<T>;
            },
          },
          tenant: {
            ...context.ports.tenant,
            reserve: async () => ({
              ok: true,
              reservationId: "res-1",
              warnings: [],
            }),
            role: async () => ({
              role: "read",
              inside: false,
              epoch: 1,
              refs: [],
              paths: [],
              countsAs: null,
              named: false,
              blocked: false,
              cappedBy: null,
              version: 1,
              ended: false,
              stopped: null,
              teams: [],
              shutOut: false,
              org: false,
            }),
          },
        },
      },
    };
    ForksSql.setNetwork(sql, NETWORK);
    context.storage.transactionSync(() =>
      RefsOps.apply(
        plain,
        [{ name: "refs/heads/work", old: "0".repeat(40), new: OURS }],
        { act: actOf(OWNER), reason: "push", session: null },
        T0,
        true,
      ),
    );
    let out: unknown;
    try {
      out = await updateFromBase(
        access,
        {
          branch: "work",
          base: { repoId: BASE, branch: "main" },
          method: "merge",
          ...g.req,
        },
        T0,
      );
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      out = { status: e.status, message: e.message };
    }
    return {
      out,
      asked,
      borrowed,
      merges,
      work: RefsSql.select(sql, "refs/heads/work")?.oid,
      packs: PacksSql.select(sql).map((p) => p.key),
      workflows: RefsSql.selectPushAct(sql, "refs/heads/work", MADE)?.credential
        .scopes,
      // The updates of it: its first push is the world's.
      pushed: EventsSql.selectAfter(sql, 0, 100)
        .filter((e) => e.type === "refs.pushed" && e.payload["old"] === OURS)
        .map((e) => [e.actor?.accountId, e.payload["forced"]]),
    };
  });

/** Refused, with nothing asked of the engine and the branch where it was. */
const untouched = { merges: [], work: OURS, packs: [], pushed: [] };

describe("a fork's branch brought up to its pull request's base", () => {
  it("merges the tip the base itself answers, as the caller, and a private fork stores what it brings", async () => {
    const r = await run();
    expect(r.out).toEqual({ oid: MADE, method: "merge" });
    // The base is asked as the caller, and told who'd be able to read what it lends.
    expect(r.asked).toEqual([
      [BASE, { repoId: FORK, visibility: "private" }, NETWORK, "main", OWNER],
    ]);
    expect(r.merges).toMatchObject([
      {
        ours: OURS,
        theirs: THEIRS,
        method: "merge",
        carry: true,
        message: "Merge branch 'main' into work\n",
        name: "octo",
      },
    ]);
    expect(r.work).toBe(MADE);
    expect(r.pushed).toEqual([[OWNER, false]]);
    // The update's own pack, and none of the base's: its other branches stay out of the fork's reach.
    expect(r.packs).toHaveLength(1);
    expect(r.packs).not.toContain(LENT);
    expect(r.borrowed).toEqual([]);
  });

  it("lists the base's packs in a public fork, where nothing need be carried", async () => {
    const r = await run({ visibility: "public" });
    expect(r.out).toEqual({ oid: MADE, method: "merge" });
    expect(r.borrowed).toEqual([LENT]);
    expect(r.packs).toContain(LENT);
    expect(r.merges[0]).not.toHaveProperty("carry");
  });

  it("rebases as a force push, replaying the branch on the base", async () => {
    const r = await run({ req: { method: "rebase" } });
    expect(r.out).toEqual({ oid: MADE, method: "rebase" });
    expect(r.merges).toMatchObject([
      { ours: OURS, theirs: THEIRS, method: "rebase-onto", carry: true },
    ]);
    expect(r.pushed).toEqual([[OWNER, true]]);
  });

  it("gives the runs of a branch it can't tell the pusher of no secrets", async () => {
    expect((await run()).workflows).toBeNull();
    const other = await run({
      req: { base: { repoId: BASE, branch: "release" } },
    });
    expect(other.work).toBe(MADE);
    expect(other.workflows).toEqual({});
    // The default branch's name in another fork of the network is no more known.
    const sameName = await run({ parentId: 3003 });
    expect(sameName.work).toBe(MADE);
    expect(sameName.workflows).toEqual({});
  });

  it("refuses whoever can't push here, before the base is asked: a reader, or a token that doesn't reach the fork", async () => {
    for (const claims of [
      person(OTHER, "maintainer"),
      person(OWNER, "octo", limitedTo([BASE])),
    ]) {
      const r = await run({ claims });
      expect([403, 404]).toContain(Reflect.get(Object(r.out), "status"));
      expect(r).toMatchObject({ ...untouched, asked: [] });
    }
    const both = await run({
      claims: person(OWNER, "octo", limitedTo([BASE, FORK])),
    });
    expect(both.out).toEqual({ oid: MADE, method: "merge" });
  });

  it("holds a writer limited to some paths to what the base brings, not only to the branch's own change", async () => {
    const claims = person(OWNER, "octo", {
      ...limitedTo([BASE, FORK]),
      paths: ["docs/"],
    });
    for (const method of ["merge", "rebase"] as const) {
      const outside = await run({
        claims,
        req: { method },
        changes: { [OURS]: ["docs/a.md"], [THEIRS]: ["src/x.ts"] },
      });
      expect(outside.out).toMatchObject({
        status: 403,
        message: expect.stringContaining("src/x.ts") as string,
      });
      expect(outside).toMatchObject(untouched);
    }
    const inside = await run({
      claims,
      changes: { [OURS]: ["docs/a.md"], [THEIRS]: ["docs/b.md"] },
    });
    expect(inside.work).toBe(MADE);
  });

  it("refuses when the fork is made public while the base, which allowed fewer readers, answers", async () => {
    const r = await run({ madePublic: true });
    expect(r.out).toMatchObject({ status: 409 });
    expect(r).toMatchObject({ ...untouched, borrowed: [] });
  });

  it("refuses a base the caller can't read, and one that fewer people read than the fork", async () => {
    const unread = await run({ upstream: "unreadable" });
    expect(unread.out).toMatchObject({ status: 403 });
    expect(unread).toMatchObject(untouched);
    const narrower = await run({ visibility: "public", upstream: "refused" });
    expect(narrower.out).toMatchObject({ status: 422 });
    expect(narrower).toMatchObject({ ...untouched, borrowed: [] });
  });

  it("refuses when the branch isn't where the caller saw it, or moves meanwhile", async () => {
    const elsewhere = await run({ req: { expected: MOVED } });
    expect(elsewhere.out).toEqual({
      status: 422,
      message: "expected head sha didn't match current head ref.",
    });
    expect(elsewhere).toMatchObject({ ...untouched, asked: [] });
    const raced = await run({
      during: (access) => {
        access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/work'",
          MOVED,
        );
      },
    });
    expect(raced.out).toMatchObject({ status: 409 });
    expect(raced).toMatchObject({ work: MOVED, packs: [], pushed: [] });
  });

  it("has nothing to do when the base has no such branch or nothing new", async () => {
    for (const tip of [null, OURS]) {
      const r = await run({ upstream: { keys: [LENT], tip, packs: [] } });
      expect(r.out).toMatchObject({ status: 422 });
      expect(r).toMatchObject(untouched);
    }
  });
});

describe("the client asks the fork as the same caller", () => {
  /** What the base answers, then what the fork does. */
  const asking = async (fork: Response) => {
    const sent: { object: string; token: string | null; path: string }[] = [];
    const update = { branch: "work", method: "merge" };
    const elsewhere = { repoId: FORK, update };
    const done = await MergeClient.updateBranch(
      {
        token: "the-callers",
        RepoDomain: {
          getByName: (object) => ({
            fetch: async (url, init) => {
              sent.push({
                object,
                token: new Headers(init?.headers).get("authorization"),
                path: new URL(String(url)).pathname,
              });
              return object === `r${String(BASE)}`
                ? Response.json({ elsewhere })
                : fork;
            },
          }),
        },
      },
      BASE,
      7,
      { method: "merge" },
    ).catch((e: unknown) =>
      e instanceof HttpError ? [e.status, e.message] : Promise.reject(e),
    );
    return { sent, done };
  };

  it("with their own token, and says nothing of a fork they can't see", async () => {
    const { sent, done } = await asking(
      Response.json({ oid: MADE, method: "merge" }),
    );
    expect(done).toEqual({ oid: MADE, method: "merge", inFork: true });
    expect(sent.map((s) => [s.object, s.path])).toEqual([
      ["r2002", "/pulls/7/update-branch"],
      ["r1001", "/forks/update-branch"],
    ]);
    expect(new Set(sent.map((s) => s.token)).size).toBe(1);
    const hidden = await asking(
      Response.json(
        { type: "not-found", message: "octo/secret-fork not found" },
        { status: 404 },
      ),
    );
    const refused = [
      403,
      "you can't push to this pull request's branch, in a fork (ask its author to make the change, or to allow maintainers' edits)",
    ];
    expect(hidden.done).toEqual(refused);
    // The fork's own words name "this repository", which would read as the pull request's.
    const reader = await asking(
      Response.json(
        {
          type: "forbidden",
          message:
            "pushing to this repository needs the write role (you have read)",
          code: "role_required",
        },
        { status: 403 },
      ),
    );
    expect(reader.done).toEqual(refused);
  });
});
