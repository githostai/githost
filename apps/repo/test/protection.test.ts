// Branch protection's writes over real DO SQL (collab-world): a rule put, edited and removed with
// its events, the 100-pattern cap, bypass teams resolved by slug, the paged redo a change queues,
// and PUT's body as parseRuleWrite reads it.
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as ProtectionActor from "../src/protection/protection-actor.ts";
import { parseRuleWrite } from "../src/protection/protection-http.ts";
import * as ProtectionOps from "../src/protection/protection-ops.ts";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import { rowsIn } from "./rows-of.ts";
import * as Rules from "./fixtures/rules.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as CiOps from "../src/ci/ci-ops.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  eventTypes,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const admin = acting(OWNER, "admin");

/** A rule with nothing on but a pull request with one approval. */
const write: Protection.RuleWrite = {
  reviews: {
    count: 1,
    dismissStale: false,
    lastPush: false,
    codeOwners: false,
  },
  checks: null,
  enforceAdmins: false,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

/** `access` with a Tenant that knows the owner org's teams `teams`. */
function withTeams(
  access: Repo.ContextAccess,
  teams: readonly {
    readonly slug: string;
    readonly teamId: number;
    readonly name: string;
  }[],
  calls: string[],
): Repo.ContextAccess {
  const { ports } = access.context;
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...ports,
        tenant: {
          ...ports.tenant,
          teamIds: (orgId, slugs) => {
            calls.push("teamIds " + String(orgId) + " " + slugs.join(","));
            return Promise.resolve(teams.filter((t) => slugs.includes(t.slug)));
          },
        },
      },
    },
  };
}

/** The queued protection/changed steps' payloads, in order. */
function steps(access: Repo.ContextAccess): ProtectionActor.ChangedMessage[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'protection/changed' ORDER BY messageId",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as ProtectionActor.ChangedMessage);
}

/** What protection/changed declares it reads and writes a step. */
function declaredRows(): NonNullable<
  (typeof ProtectionActor.policies)["protection/changed"]["rows"]
> {
  const rows = ProtectionActor.policies["protection/changed"].rows;
  if (rows === undefined)
    throw new Error("protection/changed declares no rows");
  return rows;
}

function clearQueue(access: Repo.ContextAccess): void {
  access.context.sql.exec("DELETE FROM actor_queue");
}

describe("a protection rule's writes", () => {
  it("protects a pattern, edits it in place and unprotects it, each with its event and a redo", () =>
    withCollab(async (access) => {
      const made = await ProtectionOps.putRule(
        access,
        admin,
        "release/*",
        write,
        T0,
      );
      expect(made.pattern).toBe("refs/heads/release/*");
      expect(made.migrated).toBe(false);
      expect(made.rule.reviews?.count).toBe(1);
      expect(made.updatedBy).toBe(OWNER);
      expect(made.updatedAt).toBe(T0);

      await ProtectionOps.putRule(access, admin, "main", write, T0);
      const edited = await ProtectionOps.putRule(
        access,
        admin,
        "release/*",
        { ...write, lock: true },
        T0 + 1,
      );
      expect(edited.rule.lock).toBe(true);
      // An edit keeps the pattern's place: it was protected first.
      expect(
        ProtectionSql.list(access.context.sql).map((r) => r.pattern),
      ).toEqual(["refs/heads/release/*", "refs/heads/main"]);

      ProtectionOps.removeRule(access, admin, "refs/heads/release/*", T0 + 2);
      expect(ProtectionSql.select(access.context.sql, "release/*")).toBe(
        undefined,
      );
      expect(eventTypes(access)).toEqual([
        "protection.created",
        "protection.created",
        "protection.edited",
        "protection.deleted",
      ]);
      // One step per pattern waiting: the edit's and the removal's join the one that waits, which
      // reads the rule as it stands when it runs.
      expect(steps(access).map((s) => s.pattern)).toEqual([
        "refs/heads/release/*",
        "refs/heads/main",
      ]);
      expect(steps(access)[0]).toEqual({
        type: "protection/changed",
        pattern: "refs/heads/release/*",
        pulls: 0,
        bases: "",
      });
    }));

  it("numbers each rule 1, 2, … for its ruleset id, never using a number again, and keeps it when the rule moves to another pattern", () =>
    withCollab(async (access) => {
      const { sql } = access.context;
      const put = (pattern: string, from?: string) =>
        ProtectionOps.putRule(
          access,
          admin,
          pattern,
          { ...write, ...(from === undefined ? {} : { from }) },
          T0,
        );
      const a = await put("release/*");
      const b = await put("main");
      expect([a.number, b.number]).toEqual([1, 2]);
      // An edit keeps it; a removal doesn't free it for the next.
      expect((await put("main")).number).toBe(2);
      ProtectionOps.removeRule(access, admin, "main", T0);
      expect((await put("dev")).number).toBe(3);
      // Moved to another pattern: the same number, the old pattern gone, its place kept.
      const moved = await put("rel/*", "release/*");
      expect(moved.number).toBe(1);
      expect(ProtectionSql.list(sql).map((r) => [r.pattern, r.number])).toEqual(
        [
          ["refs/heads/rel/*", 1],
          ["refs/heads/dev", 3],
        ],
      );
      // Onto a pattern that has a rule, or from one that has none: refused, nothing written.
      const onto = await put("dev", "rel/*").catch((e: unknown) => e);
      expect(onto instanceof HttpError && onto.status).toBe(422);
      const none = await put("x/*", "nothing/*").catch((e: unknown) => e);
      expect(none instanceof HttpError && none.status).toBe(404);
      expect(ProtectionSql.list(sql).map((r) => r.number)).toEqual([1, 3]);
    }));

  it("refuses to unprotect a pattern that isn't protected", () =>
    withCollab((access) => {
      const e = thrown(() => {
        ProtectionOps.removeRule(access, admin, "main", T0);
      });
      expect(e.status).toBe(404);
      expect(eventTypes(access)).toEqual([]);
    }));

  it("leaves block_creations off for a new rule, and as it is when a write doesn't name it", () =>
    withCollab(async (access) => {
      const put = async (w: Protection.RuleWrite) =>
        (await ProtectionOps.putRule(access, admin, "release/*", w, T0)).rule
          .blockCreations;
      expect(await put(write)).toBe(false);
      expect(await put({ ...write, blockCreations: true })).toBe(true);
      expect(await put({ ...write, lock: true })).toBe(true);
      expect(await put({ ...write, blockCreations: false })).toBe(false);
    }));

  it("switches a rule off and on again as it was, saying who and when, and a write that doesn't say leaves it (githost#603)", () =>
    withCollab(async (access) => {
      const { sql } = access.context;
      const put = async (w: Partial<Protection.RuleWrite>, at: number) =>
        (
          await ProtectionOps.putRule(
            access,
            admin,
            "main",
            { ...write, lock: true, ...w },
            at,
          )
        ).rule;
      const locked = await put({}, T0);
      expect(locked.off).toBe(null);
      const off = { byId: OWNER, at: T0 + 1 };
      expect(await put({ on: false }, T0 + 1)).toEqual({ ...locked, off });
      // Kept and listed, and applied nowhere.
      expect(ProtectionSql.list(sql).length).toBe(1);
      expect(ProtectionSql.applied(sql)).toEqual([]);
      expect(ProtectionSql.patterns(sql)).toEqual([]);
      // Changed while it's off, and said off again: off since when it was turned off.
      expect((await put({ linearHistory: true }, T0 + 2)).off).toEqual(off);
      expect((await put({ on: false }, T0 + 3)).off).toEqual(off);
      expect(await put({ on: true }, T0 + 4)).toEqual(locked);
      expect(ProtectionSql.applied(sql).length).toBe(1);
      // One stored before rules could be off has no say of it: it's on.
      Rules.inAct(sql, () => {
        sql.exec("UPDATE protection SET rule = json_remove(rule, '$.off')");
      });
      expect(ProtectionSql.applied(sql)[0]?.rule).toEqual(locked);
    }));

  it("refuses a rule nothing could land under, or that asks a pull request of a tag (githost#603)", () =>
    withCollab(async (access) => {
      const { entity } = access.context;
      const refused = (pattern: string, w: Partial<Protection.RuleWrite>) =>
        ProtectionOps.putRule(access, admin, pattern, { ...write, ...w }, T0)
          .then(() => null)
          .catch((e: unknown) => (e instanceof HttpError ? e.message : e));
      const queue: Protection.QueueConfig = {
        timeout: 60,
        grouping: "ALLGREEN",
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 0,
        method: "MERGE",
      };
      expect(
        await refused("main", { linearHistory: true, mergeQueue: queue }),
      ).toMatch(/the merge queue lands pull requests by a merge commit/);
      expect(await refused("refs/tags/v*", {})).toMatch(/a tag isn't changed/);
      expect(await refused("refs/tags/v*", { reviews: null })).toBe(null);
      access.context.entity = {
        ...entity,
        settings: {
          ...entity.settings,
          allowSquashMerge: false,
          allowRebaseMerge: false,
        },
      };
      expect(await refused("main", { linearHistory: true })).toMatch(
        /land only by a merge commit/,
      );
      expect(await refused("main", {})).toBe(null);
      // One saved before either was refused can still be changed in its other parts.
      const { bypassTeams: _, ...parts } = write;
      const rule = {
        ...parts,
        checksOnCreate: false,
        exclude: [],
        name: null,
        bypassTeams: [],
        off: null,
      };
      const put = (pattern: string, more: Partial<Protection.Rule>) =>
        Rules.put(
          access.context.sql,
          pattern,
          { ...Protection.MIGRATED, ...rule, ...more, blockCreations: false },
          null,
          T0,
        );
      put("old", { linearHistory: true });
      put("refs/tags/old", {});
      expect(await refused("old", { linearHistory: true, lock: true })).toBe(
        null,
      );
      expect(await refused("refs/tags/old", { lock: true })).toBe(null);
    }));

  it("refuses a rule that can't stand beside another on the same branches, unless one leaves the other's out (githost#1047)", () =>
    withCollab(async (access) => {
      const refused = (pattern: string, w: Partial<Protection.RuleWrite>) =>
        ProtectionOps.putRule(access, admin, pattern, { ...write, ...w }, T0)
          .then(() => null)
          .catch((e: unknown) => (e instanceof HttpError ? e.message : e));
      const queue: Protection.QueueConfig = {
        timeout: 60,
        grouping: "ALLGREEN",
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 0,
        method: "MERGE",
      };
      expect(await refused("release/*", { mergeQueue: queue })).toBe(null);
      const linear = { linearHistory: true };
      expect(await refused("release/1", linear)).toMatch(
        /the rule for release\/\* covers some of the same branches, and its merge queue/,
      );
      expect(await refused("main", linear)).toBe(null);
      expect(await refused("**", { ...linear, exclude: ["main"] })).toMatch(
        /the rule for release\/\*/,
      );
      const out = { ...linear, exclude: ["refs/heads/release/*"] };
      expect(await refused("**", out)).toBe(null);
      // The other way round.
      expect(await refused("main", { mergeQueue: queue })).toMatch(
        /the rule for \*\* covers some of the same branches and refuses merge commits/,
      );
      // Off, it holds nothing, so it's no trouble to another.
      expect(await refused("**", { ...out, on: false })).toBe(null);
      expect(await refused("main", { mergeQueue: queue })).toBe(null);
      // On again, it is.
      expect(await refused("**", { ...out, on: true })).toMatch(
        /the rule for main/,
      );
      // Leaving out everything holds nothing.
      expect(await refused("dev", { exclude: ["refs/heads/*"] })).toMatch(
        /leaves out every branch/,
      );
      // A branch's checks are bounded together.
      const some = (from: number, n: number) => ({
        strict: false,
        contexts: Array.from({ length: n }, (_, i) => "c" + String(from + i)),
        runner: [],
      });
      expect(await refused("x", { checks: some(0, 30) })).toBe(null);
      expect(await refused("*x", { checks: some(20, 30) })).toBe(null);
      expect(await refused("x*", { checks: some(40, 30) })).toMatch(
        /at most 50 required checks/,
      );
    }));

  it("keeps what a rule leaves out when a write doesn't say, and says it in the audit log", () =>
    withCollab(async (access) => {
      const put = (w: Partial<Protection.RuleWrite>) =>
        ProtectionOps.putRule(access, admin, "**", { ...write, ...w }, T0);
      const exclude = ["refs/heads/wip/*"];
      expect((await put({ exclude })).rule.exclude).toEqual(exclude);
      expect((await put({ lock: true })).rule.exclude).toEqual(exclude);
      expect((await put({ exclude: [] })).rule.exclude).toEqual([]);
      // One stored before a rule could leave any out leaves none out.
      Rules.inAct(access.context.sql, () => {
        access.context.sql.exec(
          "UPDATE protection SET rule = json_remove(rule, '$.exclude')",
        );
      });
      expect(
        ProtectionSql.applied(access.context.sql)[0]?.rule.exclude,
      ).toEqual([]);
    }));

  it("keeps its ruleset's name and whether its checks hold a new branch when a write doesn't say (githost#1048)", () =>
    withCollab(async (access) => {
      const put = async (w: Partial<Protection.RuleWrite>) => {
        const { rule } = await ProtectionOps.putRule(
          access,
          admin,
          "main",
          { ...write, ...w },
          T0,
        );
        return [rule.name, rule.checksOnCreate];
      };
      const checks = { strict: false, contexts: ["test"], runner: [] };
      expect(await put({ checks })).toEqual([null, false]);
      expect(
        await put({ checks, name: "Protect main", checksOnCreate: true }),
      ).toEqual(["Protect main", true]);
      expect(await put({ checks, lock: true })).toEqual(["Protect main", true]);
      // With no check left there's nothing to have passed.
      expect(await put({ checks: null, name: null })).toEqual([null, false]);
      // One stored before a rule had either.
      Rules.inAct(access.context.sql, () => {
        access.context.sql.exec(
          "UPDATE protection SET rule = json_remove(rule, '$.name', '$.checksOnCreate')",
        );
      });
      expect(ProtectionSql.applied(access.context.sql)[0]?.rule).toMatchObject({
        name: null,
        checksOnCreate: false,
      });
      for (const name of ["", " ", "a\nb", "x".repeat(256), 1])
        expect(() => parseRuleWrite({ name })).toThrow(/name/);
      expect(parseRuleWrite({ name: null }).name).toBeNull();
      expect(parseRuleWrite({})).not.toHaveProperty("name");
    }));

  it("holds at most 100 patterns, and still edits one at the cap", () =>
    withCollab(async (access) => {
      for (let i = 0; i < Protection.MAX_RULES; i++)
        Rules.put(access.context.sql, "b" + String(i), null, null, T0);
      await expect(
        ProtectionOps.putRule(access, admin, "one-more", write, T0),
      ).rejects.toMatchObject({ status: 422, type: "validation" });
      const edited = await ProtectionOps.putRule(
        access,
        admin,
        "b7",
        write,
        T0,
      );
      expect(edited.migrated).toBe(false);
    }));

  it("names bypass teams by the owner org's id, and refuses a team it doesn't have", () =>
    withCollab(async (plain) => {
      const calls: string[] = [];
      const access = withTeams(
        plain,
        [{ slug: "core", teamId: 7, name: "Core" }],
        calls,
      );
      const made = await ProtectionOps.putRule(
        access,
        admin,
        "main",
        { ...write, bypassTeams: ["core"] },
        T0,
      );
      expect(made.rule.bypassTeams).toEqual([{ id: 7, slug: "core" }]);
      expect(calls).toEqual(["teamIds " + String(OWNER) + " core"]);

      const refused = await ProtectionOps.putRule(
        access,
        admin,
        "main",
        { ...write, bypassTeams: ["core", "ghosts"] },
        T0,
      ).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(HttpError);
      expect((refused as HttpError).status).toBe(422);
      expect((refused as HttpError).message).toContain('"ghosts"');
      // The refused write changed nothing.
      expect(
        ProtectionSql.select(access.context.sql, "main")?.rule.bypassTeams,
      ).toEqual([{ id: 7, slug: "core" }]);
    }));

  it("writes the whole rule in the audit log, before and after, its teams by id alone", () =>
    withCollab(async (plain) => {
      const teams = [{ slug: "core", teamId: 7, name: "Core" }];
      const access = withTeams(plain, teams, []);
      const put = (w: Protection.RuleWrite): Promise<Protection.Val> =>
        ProtectionOps.putRule(access, admin, "main", w, T0);
      await put({ ...write, bypassTeams: ["core"] });
      await put({ ...write, bypassTeams: ["core"] });
      await put({ ...write, lock: true });
      ProtectionOps.removeRule(access, admin, "main", T0);
      const rule = {
        ...write,
        checksOnCreate: false,
        exclude: [],
        name: null,
        blockCreations: false,
        bypassTeams: [7],
        off: null,
      };
      const state = (r: object): object => ({
        pattern: "refs/heads/main",
        rule: r,
      });
      const locked = {
        ...write,
        checksOnCreate: false,
        exclude: [],
        name: null,
        blockCreations: false,
        lock: true,
        off: null,
      };
      const entries = AuditSql.selectAfter(access.context.sql, 0, 10);
      expect(
        entries.map(({ entry: e }) => [e.what, e.before, e.after]),
      ).toEqual([
        ["rule", null, state(rule)],
        ["rule", state(rule), state(locked)],
        ["rule", state(locked), null],
      ]);
    }));

  it("asks the Tenant nothing for a rule without teams", () =>
    withCollab(async (plain) => {
      const calls: string[] = [];
      await ProtectionOps.putRule(
        withTeams(plain, [], calls),
        admin,
        "main",
        write,
        T0,
      );
      expect(calls).toEqual([]);
    }));
});

describe("protection/changed", () => {
  it("recomputes the open pulls into the bases the pattern covers, a page at a time, then the queues", () =>
    withCollab((access) => {
      const { sql } = access.context;
      const into = (n: number): string =>
        n % 3 === 0 ? "dev" : n % 3 === 1 ? "release/1" : "release/2";
      for (let n = 1; n <= ProtectionOps.PULLS_PAGE + 10; n++)
        MergeSql.putOpen(sql, n, into(n));

      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: 0,
          bases: "",
        },
        T0,
      );
      const covered = (upTo: number): number =>
        Array.from({ length: upTo }, (_, i) => i + 1).filter(
          (n) => into(n) !== "dev",
        ).length;
      expect(
        queued(access).filter((m) => m.type === "merge/compute").length,
      ).toBe(covered(ProtectionOps.PULLS_PAGE));
      expect(steps(access)).toEqual([
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: ProtectionOps.PULLS_PAGE,
          bases: "",
        },
      ]);

      clearQueue(access);
      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: ProtectionOps.PULLS_PAGE,
          bases: "",
        },
        T0,
      );
      expect(
        queued(access).filter((m) => m.type === "merge/compute").length,
      ).toBe(
        covered(ProtectionOps.PULLS_PAGE + 10) -
          covered(ProtectionOps.PULLS_PAGE),
      );
      // The pulls are done: the next step pages the merge queues.
      expect(steps(access)).toEqual([
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: null,
          bases: "",
        },
      ]);

      clearQueue(access);
      ProtectionOps.changedStep(
        access,
        {
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls: null,
          bases: "",
        },
        T0,
      );
      // No queues: nothing more.
      expect(queued(access)).toEqual([]);
    }));
  it("holds a queues step within what it declares, each entry settled the same beside 3 queued and 100", async () => {
    const G = "9".repeat(40);
    const settled = async (entries: number) =>
      withCollab(async (access) => {
        const { sql } = access.context;
        Rules.put(
          sql,
          "main",
          {
            ...Protection.MIGRATED,
            reviews: null,
            checks: { strict: false, contexts: ["ci/test"], runner: [] },
            mergeQueue: {
              timeout: 60,
              grouping: "ALLGREEN",
              maxBuild: 5,
              maxMerge: 5,
              minMerge: 1,
              minWait: 0,
              method: "SQUASH",
            },
          },
          OWNER,
          T0,
        );
        CiOps.createStatus(
          access,
          acting(AGENT, "write", OWNER),
          G,
          { state: "success", context: "ci/test" },
          T0,
        );
        // Each waiting on its group's checks, which have passed: settling moves every one.
        for (let n = 1; n <= entries; n++)
          sql.exec(
            "INSERT INTO merge_queue_entries (number, base, seq, head, state, enqueuer_id, act, enqueued_at, group_head) " +
              "VALUES (?, 'main', ?, ?, 'awaiting_checks', ?, 1, ?, ?)",
            n,
            n,
            "a".repeat(40),
            OWNER,
            T0,
            G,
          );
        clearQueue(access);
        const rows = await rowsIn(sql, async () => {
          ProtectionOps.changedStep(
            access,
            {
              type: "protection/changed",
              pattern: "refs/heads/main",
              pulls: null,
              bases: "",
            },
            T0,
          );
          await Promise.resolve();
        });
        const moved = sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM merge_queue_entries WHERE state = 'mergeable'",
          )
          .one().n;
        return { rows, moved };
      });
    const few = await settled(3);
    const many = await settled(100);
    console.log("protection/changed queues", JSON.stringify({ few, many }));
    // The queue's first entry is the one schedule() takes up; every other is settled.
    expect(few.moved).toBe(2);
    expect(many.moved).toBe(99);
    const declared = declaredRows();
    const each = declared.each;
    if (each === undefined)
      throw new Error("protection/changed declares no each");
    for (const [r, n] of [
      [few.rows, 3],
      [many.rows, 100],
    ] as const) {
      expect(r.read).toBeLessThanOrEqual(declared.read + each.read * n);
      expect(r.written).toBeLessThanOrEqual(
        declared.written + each.written * n,
      );
    }
  });

  it("holds a step within what it declares, a full page the same beside 60 open pulls and 120", async () => {
    const step = async (open: number) =>
      withCollab(async (access) => {
        const { sql } = access.context;
        for (let n = 1; n <= open; n++)
          MergeSql.putOpen(sql, n, "release/" + String(n));
        clearQueue(access);
        const message = (
          pulls: number | null,
        ): ProtectionActor.ChangedMessage => ({
          type: "protection/changed",
          pattern: "refs/heads/release/*",
          pulls,
          bases: "",
        });
        // A page of pulls, every one covered, and the queues' step with no queues.
        const pulls = await rowsIn(sql, async () => {
          ProtectionOps.changedStep(access, message(0), T0);
          await Promise.resolve();
        });
        const bases = await rowsIn(sql, async () => {
          ProtectionOps.changedStep(access, message(null), T0);
          await Promise.resolve();
        });
        return { pulls, bases };
      });
    const few = await step(ProtectionOps.PULLS_PAGE + 10);
    const many = await step(2 * ProtectionOps.PULLS_PAGE + 20);
    console.log("protection/changed rows", JSON.stringify({ few, many }));
    expect(many.pulls).toEqual(few.pulls);
    const declared = declaredRows();
    for (const r of [few.pulls, many.pulls, few.bases, many.bases]) {
      expect(r.read).toBeLessThanOrEqual(declared.read);
      expect(r.written).toBeLessThanOrEqual(declared.written);
    }
  });
});

describe("PUT /protection/:pattern's body", () => {
  it("reads what a rule leaves out as whole refs, each once, and refuses what no ref is named", () => {
    const read = (exclude: unknown) => parseRuleWrite({ exclude }).exclude;
    expect(parseRuleWrite({})).not.toHaveProperty("exclude");
    expect(read(["wip/*", "refs/heads/wip/*", "refs/tags/x"])).toEqual([
      "refs/heads/wip/*",
      "refs/tags/x",
    ]);
    expect(() => read(["a?"])).toThrow(/no branch or tag has "\?"/);
    expect(() => read(["a b"])).toThrow(/without spaces/);
    expect(() => read("main")).toThrow(/exclude/);
    expect(() =>
      read(Array.from({ length: 51 }, (_, i) => "b" + String(i))),
    ).toThrow(/at most 50/);
  });

  it("reads absent flags as off and absent parts as null", () => {
    expect(parseRuleWrite({})).toEqual({
      reviews: null,
      checks: null,
      enforceAdmins: false,
      linearHistory: false,
      forcePushes: false,
      deletions: false,
      lock: false,
      conversationResolution: false,
      bypass: [],
      bypassTeams: [],
      mergeQueue: null,
    });
  });

  it("requires a runner's contexts too, drops duplicates and lowercases team slugs", () => {
    const w = parseRuleWrite({
      reviews: { count: 2, dismissStale: true },
      checks: { strict: true, contexts: ["lint", "lint"], runner: ["build"] },
      bypass: [5, 5, 6],
      bypassTeams: ["Core", "core"],
      mergeQueue: {
        timeout: 60,
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 5,
        method: "SQUASH",
      },
    });
    expect(w.reviews).toEqual({
      count: 2,
      dismissStale: true,
      lastPush: false,
      codeOwners: false,
    });
    expect(w.checks).toEqual({
      strict: true,
      contexts: ["lint", "build"],
      runner: ["build"],
    });
    expect("blockCreations" in w).toBe(false);
    expect(parseRuleWrite({ blockCreations: true }).blockCreations).toBe(true);
    expect(w.bypass).toEqual([5, 6]);
    expect(w.bypassTeams).toEqual(["core"]);
    expect(w.mergeQueue?.grouping).toBe("ALLGREEN");
  });

  it("refuses values out of range with 422 and bodies it can't read with 400", () => {
    const status = (body: unknown): number =>
      thrown(() => parseRuleWrite(body)).status;
    expect(status({ reviews: { count: 7 } })).toBe(422);
    expect(
      status({
        checks: {
          contexts: Array.from({ length: Protection.MAX_CHECKS + 1 }, (_, i) =>
            String(i),
          ),
        },
      }),
    ).toBe(422);
    expect(
      status({
        mergeQueue: {
          timeout: 60,
          grouping: "HEADGREEN",
          maxBuild: 5,
          maxMerge: 5,
          minMerge: 1,
          minWait: 5,
          method: "MERGE",
        },
      }),
    ).toBe(422);
    expect(status({ lock: "yes" })).toBe(400);
    expect(status({ bypass: ["alice"] })).toBe(400);
    expect(status([])).toBe(400);
  });
});
