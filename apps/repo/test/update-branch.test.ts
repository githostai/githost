// PUT /pulls/:n/update-branch (update-branch.ts): the base's tip into the head branch, judged as a
// push of it. The world is collab-world's: repository 1001, owned by OWNER, whose pull 1 (the
// agent's) is `feature` at B into main at A.
import { REBASE_LIMIT, type CodeActions } from "@githost/engine/contract";
import type { Claims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Merge from "../src/merge/merge.ts";
import { REBASE_COMMITS } from "../src/merge/merge-routes.ts";
import { updateBranch } from "../src/merge/update-branch.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import * as Protection from "../src/protection/protection.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import { actOf } from "./fixtures/acts.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { publish } from "../src/wiki/wiki-publish.ts";
import { rowsIn } from "./rows-of.ts";
import * as Rules from "./fixtures/rules.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const T0 = 1_765_000_000_000;

type EngineMerge = CodeActions["merge"]["answer"];

const person = (id: number, login: string): Claims => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});
const agent: Claims = {
  kind: "agent",
  id: AGENT,
  login: "octo/helper",
  owner: OWNER,
  chain: [OWNER],
  token: null,
  credential: { kind: "token", id: "t-agent", expiresAt: null },
  grantVersion: 1,
  session: null,
};

const made = (
  value: Partial<EngineMerge> = {},
): Engine.Answer<EngineMerge> => ({
  ok: true,
  value: {
    method: "merge",
    oid: C,
    conflicts: [],
    conflictsTotal: 0,
    rewritten: [],
    pack: { key: "k", objects: 3, bytes: 120 },
    ...value,
  },
});

interface Given {
  /** What's asked of the world, in place of pull 1's update. */
  readonly ask?: (access: Repo.ContextAccess) => Promise<unknown>;
  readonly claims?: Claims;
  readonly req?: Partial<Merge.UpdateBranch>;
  readonly engine?: (access: Repo.ContextAccess) => Engine.Answer<EngineMerge>;
  readonly before?: (access: Repo.ContextAccess) => void;
  /** The head's repository: another than 1001 is a fork's. */
  readonly head?: number;
  /** The base branch: main unless said. */
  readonly base?: string;
  /** The caller's path limits, as the Tenant answers them; and what the pull changes. */
  readonly paths?: { readonly scope: string[]; readonly changed: string[] };
}

/** One call, and everything it left behind. */
const run = (g: Given = {}) =>
  withCollab(async (base) => {
    const { context } = base;
    const { sql } = context;
    const calls: { action: string; params: Record<string, unknown> }[] = [];
    let reserved = 0;
    const access: Repo.ContextAccess = {
      ...base,
      iss: "auth",
      claims: g.claims ?? person(OWNER, "octo"),
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine: {
            ...noEngine,
            async code<T>(_g: unknown, action: string, params: Engine.Params) {
              calls.push({ action, params: { ...params } });
              const answer =
                action === "merge"
                  ? (g.engine ?? (() => made()))(access)
                  : action === "push-hooks"
                    ? { ok: true, value: { refs: [] } }
                    : {
                        ok: true,
                        value: {
                          paths: {
                            paths: g.paths?.changed ?? [],
                            truncated: false,
                          },
                        },
                      };
              return answer as Engine.Answer<T>;
            },
          },
          tenant: {
            ...context.ports.tenant,
            reserve: async () => {
              reserved += 1;
              return { ok: true, reservationId: "res-1", warnings: [] };
            },
            role: async () => ({
              role: g.claims?.kind === "agent" ? "write" : "read",
              inside: g.claims?.kind === "agent",
              epoch: 1,
              refs: [],
              paths:
                g.paths === undefined
                  ? []
                  : [
                      {
                        accountId: AGENT,
                        login: "octo/helper",
                        patterns: g.paths.scope,
                      },
                    ],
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
    for (const [name, oid] of [
      ["refs/heads/main", A],
      ["refs/heads/feature", B],
      ["refs/heads/release", A],
    ] as const) {
      sql.exec("INSERT INTO refs (name, oid) VALUES (?, ?)", name, oid);
    }
    PullsOps.openPull(
      access,
      acting(AGENT, "write", OWNER),
      {
        create: {
          title: "Wrap the header",
          head: { ref: "feature", oid: B, repoId: g.head ?? 1001 },
          base: { ref: g.base ?? "main", oid: A, repoId: 1001 },
        },
        mentions: [],
      },
      T0,
    );
    g.before?.(access);
    let out: unknown;
    const rows = await rowsIn(sql, async () => {
      try {
        out = await (g.ask?.(access) ??
          updateBranch(access, 1, { method: "merge", ...g.req }));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out = { status: e.status, message: e.message };
      }
    });
    const count = (table: string): number =>
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM " + table).one().n;
    return {
      out,
      rows,
      calls,
      reserved,
      feature: RefsSql.select(sql, "refs/heads/feature")?.oid,
      main: RefsSql.select(sql, "refs/heads/main")?.oid,
      pullHead: PullsSql.selectRow(sql, 1)?.headOid,
      revision: PullsSql.selectRow(sql, 1)?.revision,
      packs: count("packs"),
      garbage: count("pack_garbage"),
      receives: count("receives"),
      pushed: EventsSql.selectAfter(sql, 0, 1000)
        .filter((e) => e.type === "refs.pushed")
        .map((e) => [
          e.actor?.accountId,
          e.payload["old"],
          e.payload["new"],
          e.payload["forced"],
        ]),
      // What the branch's new head is held to, as its runs' secrets are decided by.
      workflows: [C, D].flatMap((oid) => {
        const act = RefsSql.selectPushAct(sql, "refs/heads/feature", oid);
        return act === undefined
          ? []
          : [
              [
                act.accountId,
                act.credential.scopes === null
                  ? "any"
                  : (act.credential.scopes["workflows"] ?? null),
              ],
            ];
      }),
      origins: ProvenanceSql.selectCommitPushes(sql, [C, D]),
    };
  });

/** Nothing moved, and nothing the call held is left. */
const untouched = {
  feature: B,
  main: A,
  pullHead: B,
  packs: 0,
  receives: 0,
  pushed: [],
};

/** `ref` pushed to where it is by someone whose token may change no workflow, or by the owner. */
const pushed =
  (ref: string, oid: string, by: "held" | "owner") =>
  (access: Repo.ContextAccess): void => {
    const { sql } = access.context;
    sql.exec("DELETE FROM refs WHERE name = ?", ref);
    RefsOps.apply(
      access,
      [{ name: ref, old: "0".repeat(40), new: oid }],
      {
        act:
          by === "owner"
            ? actOf(OWNER, null, { role: "admin" })
            : actOf(OTHER, null, {
                role: "write",
                credential: {
                  kind: "token",
                  id: "t1",
                  scopes: { contents: "write" },
                  refs: [],
                  paths: [],
                },
              }),
        reason: "push",
        session: null,
      },
      T0,
      true,
    );
  };

describe("update-branch", () => {
  it.each(["merge", "rebase"] as const)(
    "holds what it makes to whoever pushed the work under it, whoever asks: %s",
    async (method) => {
      const made_ = method === "merge" ? C : D;
      const by = (
        head: "held" | "owner",
        base: string,
        baseBy: "held" | "owner",
      ) =>
        run({
          req: { method },
          base,
          engine: () => made({ method, oid: made_ }),
          before: (access) => {
            pushed("refs/heads/" + base, A, baseBy)(access);
            pushed("refs/heads/feature", B, head)(access);
          },
        });
      const whole = (await by("owner", "main", "owner")).workflows;
      const held = (await by("held", "main", "owner")).workflows;
      expect(held).toEqual([[OWNER, null]]);
      expect(whole).toEqual([[OWNER, "any"]]);
      // A base that isn't the default branch brings its own pusher's limits; main is the repository's.
      expect((await by("owner", "release", "held")).workflows).toEqual(held);
      expect((await by("owner", "release", "owner")).workflows).toEqual(whole);
      expect((await by("owner", "main", "held")).workflows).toEqual(whole);
    },
  );

  it("merges the base into the head branch as the caller: the pull follows, the base stays", async () => {
    const r = await run({ req: { expected: B } });
    expect(r.out).toEqual({ oid: C, method: "merge" });
    expect(r).toMatchObject({
      feature: C,
      main: A,
      pullHead: C,
      revision: 2,
      packs: 1,
      receives: 0,
      pushed: [[OWNER, B, C, false]],
    });
    expect(r.calls.find((c) => c.action === "merge")?.params).toMatchObject({
      ours: B,
      theirs: A,
      method: "merge",
      fastForward: false,
      message: "Merge branch 'main' into feature\n",
      name: "octo",
    });
    expect(r.origins.get(C)?.agentId).toBe(OWNER);
  });

  it("rebases by replaying the head on the base: a forced move, each commit naming its original", async () => {
    const r = await run({
      req: { method: "rebase" },
      engine: () => made({ method: "rebase", oid: D, rewritten: [[B, D]] }),
    });
    expect(r.out).toEqual({ oid: D, method: "rebase" });
    expect(r).toMatchObject({ feature: D, pushed: [[OWNER, B, D, true]] });
    expect(r.calls.find((c) => c.action === "merge")?.params).toMatchObject({
      ours: B,
      theirs: A,
      method: "rebase-onto",
    });
    expect(r.origins.get(D)?.origin).toBe(B);
  });

  it("refuses with GitHub's 422 what it can't do, and leaves nothing behind", async () => {
    const refused = async (g: Given, message: RegExp) => {
      const r = await run(g);
      expect(r.out).toMatchObject({
        status: 422,
        message: expect.stringMatching(message) as string,
      });
      expect(r).toMatchObject(untouched);
    };
    await refused({ req: { expected: A } }, /^expected head sha didn't match/);
    // gh looks for these very words.
    await refused(
      { engine: () => made({ conflicts: ["a.txt"], conflictsTotal: 1 }) },
      /^merge conflict between base and head$/,
    );
    await refused(
      { engine: () => made({ method: "up-to-date", oid: B }) },
      /no new commits on the base/,
    );
    // Every commit of the head is on the base already.
    await refused(
      {
        req: { method: "rebase" },
        engine: () => made({ method: "rebase", oid: A }),
      },
      /no new commits on the base/,
    );
    await refused(
      {
        before: (a) => a.context.sql.exec("UPDATE issues SET state = 'closed'"),
      },
      /closed/,
    );
  });

  it("answers what to ask a fork for when the head is there, to whoever reads the pull, and changes nothing", async () => {
    const r = await run({
      claims: person(OTHER, "reader"),
      head: 2002,
      req: { method: "rebase", expected: B },
    });
    expect(r.out).toEqual({
      elsewhere: {
        repoId: 2002,
        update: {
          branch: "feature",
          base: { repoId: 1001, branch: "main" },
          method: "rebase",
          expected: B,
        },
      },
    });
    expect(r).toMatchObject({ ...untouched, calls: [], reserved: 0 });
    const closed = await run({
      head: 2002,
      before: (a) => a.context.sql.exec("UPDATE issues SET state = 'closed'"),
    });
    expect(closed.out).toMatchObject({ status: 422 });
  });

  it("is refused to whoever couldn't push to the head branch, before the engine", async () => {
    const r = await run({ claims: person(OTHER, "reader") });
    expect(r.out).toMatchObject({ status: 403 });
    expect(r).toMatchObject({ ...untouched, calls: [], reserved: 0 });
  });

  it("holds the head branch's own rule: no rebase where force pushes aren't allowed, no merge commit where history is linear", async () => {
    const rule =
      (more: Partial<typeof Protection.MIGRATED>) =>
      (access: Repo.ContextAccess): void =>
        Rules.put(
          access.context.sql,
          "feature",
          {
            ...Protection.MIGRATED,
            reviews: null,
            enforceAdmins: true,
            forcePushes: false,
            ...more,
          },
          OWNER,
          T0,
        );
    const forced = await run({ req: { method: "rebase" }, before: rule({}) });
    expect(forced.out).toMatchObject({ status: 403 });
    expect(forced).toMatchObject({ ...untouched, calls: [] });
    const linear = await run({ before: rule({ linearHistory: true }) });
    expect(linear.out).toMatchObject({
      message: expect.stringMatching(/linear/) as string,
    });
    expect(linear).toMatchObject(untouched);
    const checks = { strict: false, contexts: ["test"], runner: [] };
    const unchecked = await run({ before: rule({ checks }) });
    expect(unchecked.out).toMatchObject({
      message: expect.stringMatching(/check "test" is expected/) as string,
    });
    expect(unchecked).toMatchObject(untouched);
  });

  it("holds a path-limited writer to the pull's whole change", async () => {
    const paths = (changed: string[]) =>
      run({ claims: agent, paths: { scope: ["docs/"], changed } });
    const outside = await paths(["docs/a.md", "src/x.ts"]);
    expect(outside.out).toMatchObject({
      status: 403,
      message: expect.stringContaining("src/x.ts") as string,
    });
    expect(outside).toMatchObject({ ...untouched, reserved: 0 });
    expect(await paths(["docs/a.md"])).toMatchObject({ feature: C });
  });

  it("is a 409 when the branch moves while the engine merges: the push that moved it stands", async () => {
    const r = await run({
      engine: (access) => {
        access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/feature'",
          D,
        );
        return made();
      },
    });
    expect(r.out).toMatchObject({ status: 409 });
    expect(r).toMatchObject({ feature: D, packs: 0, garbage: 1, receives: 0 });
  });

  it("reads and writes what it declares, and each commit a rebase replays no more than its share", async () => {
    // A rebase's commits, each [original, replayed], the last replayed the new head.
    const replayed = (n: number): [string, string][] =>
      Array.from({ length: n }, (_, i) => [
        i === n - 1 ? B : String(i).padStart(40, "e"),
        i === n - 1 ? D : String(i).padStart(40, "f"),
      ]);
    const rebased = async (n: number) =>
      (
        await run({
          req: { method: "rebase" },
          engine: () =>
            made({ method: "rebase", oid: D, rewritten: replayed(n) }),
        })
      ).rows;
    const merged = (await run({ req: { expected: B } })).rows;
    const [one, many] = [await rebased(1), await rebased(201)];
    const own = OBJECT_ROUTES["RepoDomain"]?.find(
      (r) =>
        r.method === "PUT" && r.path === "/pulls/:number(\\d+)/update-branch",
    )?.rows;
    const each = own?.each ?? { read: 0, written: 0, most: 0 };
    const floor = OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 };
    const allowed = (n: number) => ({
      read: (own?.read ?? 0) + floor.read + each.read * n,
      written: (own?.written ?? 0) + floor.written + each.written * n,
    });
    for (const [used, n] of [
      [merged, 0],
      [one, 1],
      [many, 201],
    ] as const) {
      expect(used.read).toBeLessThanOrEqual(allowed(n).read);
      expect(used.written).toBeLessThanOrEqual(allowed(n).written);
    }
    // Each commit costs its share and no more: nothing else grows with the rebase.
    expect((many.read - one.read) / 200).toBeLessThanOrEqual(each.read);
    expect((many.written - one.written) / 200).toBeLessThanOrEqual(
      each.written,
    );
  });
  it("counts a rebase's commits up to the engine's own limit", () => {
    expect(REBASE_COMMITS).toBe(REBASE_LIMIT);
  });
});

// POST /wiki/publish (wiki-publish.ts): the same merge, of a wiki's branch into its default one.
describe("a wiki's branch, published", () => {
  const LEFT = "ended/octo/helper/20261223T200000Z";
  const publishing = (
    g: Omit<Given, "ask" | "req"> & { readonly expected?: string } = {},
  ) =>
    run({
      ...g,
      before: (access) => {
        const { sql } = access.context;
        sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?)",
          "refs/heads/" + LEFT,
          D,
        );
        g.before?.(access);
      },
      ask: (access) =>
        publish(
          {
            ...access,
            context: {
              ...access.context,
              entity: {
                ...access.context.entity,
                wikiOf: 1000,
                settings: { ...access.context.entity.settings, hasWiki: true },
              },
            },
          },
          { branch: LEFT, expected: g.expected ?? D },
        ),
    });

  it("lands as one merge commit by whoever publishes it, over the branch's own", async () => {
    const r = await publishing();
    expect(r.out).toEqual({ published: true, commit: C, unchanged: false });
    expect(r).toMatchObject({
      main: C,
      packs: 1,
      receives: 0,
      pushed: [[OWNER, A, C, false]],
    });
    expect(r.calls.find((c) => c.action === "merge")?.params).toMatchObject({
      ours: A,
      theirs: D,
      method: "merge",
      fastForward: false,
      message: `Publish ${LEFT}\n`,
      name: "octo",
    });
  });

  it("names the pages both changed in the same lines, and changes nothing", async () => {
    const r = await publishing({
      engine: () => made({ conflicts: ["Home.md"], conflictsTotal: 1 }),
    });
    expect(r.out).toEqual({ published: false, conflicts: ["Home.md"] });
    expect(r).toMatchObject(untouched);
  });

  it("asked again once the wiki has it, says so and makes no second commit", async () => {
    const r = await publishing({
      engine: () => made({ method: "up-to-date", oid: A }),
    });
    expect(r.out).toEqual({ published: true, commit: A, unchanged: true });
    expect(r).toMatchObject(untouched);
  });

  it("publishes what was seen: a branch that has moved since is refused", async () => {
    const r = await publishing({ expected: B });
    expect(r.out).toMatchObject({ status: 409 });
    expect(r.calls).toEqual([]);
    expect(r).toMatchObject(untouched);
  });

  it("is for whoever may write the wiki", async () => {
    const r = await publishing({ claims: person(OTHER, "other") });
    expect(r.out).toMatchObject({ status: 403 });
    expect(r).toMatchObject(untouched);
  });

  it("holds a path-limited writer to what the branch changes", async () => {
    const as = (scope: string[]) =>
      publishing({ claims: agent, paths: { scope, changed: ["docs/A.md"] } });
    expect((await as(["docs/"])).out).toMatchObject({ published: true });
    const refused = await as(["guides/"]);
    expect(refused.out).toMatchObject({ status: 403 });
    expect(refused).toMatchObject(untouched);
  });
});
