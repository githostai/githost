// Whether the default branch passes (default-checks-ops.ts): which commit decides, what stands while a
// newer one is checked, who's on a failure, and that the Tenant is told only of a change.
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as CiOps from "../src/ci/ci-ops.ts";
import type * as Ci from "../src/ci/ci.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as DefaultChecksOps from "../src/default-checks/default-checks-ops.ts";
import type * as DefaultChecks from "../src/default-checks/default-checks.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { actOf } from "./fixtures/acts.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);
const D = "d4".repeat(20);
const owner = acting(OWNER, "admin");

function push(
  access: Repo.ContextAccess,
  old: string,
  next: string,
  now: number,
  name = "refs/heads/main",
): void {
  const [r] = access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next }],
      { act: actOf(OWNER, null, {}), reason: "push", session: null },
      now,
      true,
    ),
  );
  if (r?.ok !== true) throw new Error("refused: " + JSON.stringify(r));
}

const status = (
  access: Repo.ContextAccess,
  oid: string,
  state: Ci.StatusState,
  now: number,
  context = "ci/test",
): void => {
  CiOps.createStatus(
    access,
    acting(AGENT, "write", OWNER),
    oid,
    { state, context },
    now,
  );
};

const check = (
  access: Repo.ContextAccess,
  oid: string,
  name: string,
  conclusion: Ci.Conclusion,
  now: number,
): void => {
  CiOps.createCheck(
    access,
    acting(AGENT, "write", OWNER),
    { headOid: oid, name, status: "completed", conclusion },
    now,
  );
};

/** Every value the Tenant is yet to be sent, in order. */
const sent = (access: Repo.ContextAccess): DefaultChecks.Val[] =>
  ReplicationOps.pending(access.context)
    .map(
      (r) => JSON.parse(r.event) as { type: string; checks: DefaultChecks.Val },
    )
    .filter((e) => e.type === "repo/checks")
    .map((e) => e.checks);

const last = (access: Repo.ContextAccess): DefaultChecks.Val => {
  const v = sent(access).at(-1);
  if (v === undefined) throw new Error("nothing was sent");
  return v;
};

const open = (
  access: Repo.ContextAccess,
  title: string,
  body: string,
  now: number,
): number =>
  IssuesOps.openIssue(
    access,
    owner,
    { create: { title, body }, mentions: [] },
    now,
  ).number;

const edit = (
  access: Repo.ContextAccess,
  number: number,
  patch: { title?: string; state?: "open" | "closed" },
  now: number,
): void => {
  IssuesOps.editIssue(access, owner, { number, patch, mentions: [] }, now);
};

describe("whether the default branch passes", () => {
  it("is none until a commit's checks finish, then that commit's answer, sent only when it changes", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      push(access, ZERO_OID, B, T0, "refs/heads/topic");
      status(access, B, "failure", T0 + 1);
      status(access, A, "pending", T0 + 2);
      status(access, A, "success", T0 + 3);
      status(access, A, "success", T0 + 4, "ci/more");
      return sent(access);
    });
    expect(out).toEqual([
      {
        state: "none",
        since: null,
        commit: null,
        check: null,
        newer: null,
        on: null,
      },
      {
        state: "none",
        since: null,
        commit: null,
        check: null,
        newer: "checking",
        on: null,
      },
      {
        state: "passing",
        since: T0 + 3,
        commit: A,
        check: null,
        newer: null,
        on: null,
      },
    ]);
  });

  it("keeps the last answer while a newer commit is checked, and an older one finishing late still decides", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "success", T0 + 1);
      push(access, A, B, T0 + 2);
      const unchecked = last(access);
      status(access, B, "pending", T0 + 3);
      push(access, B, C, T0 + 4);
      status(access, C, "pending", T0 + 5);
      const checking = last(access);
      status(access, B, "failure", T0 + 6);
      const late = last(access);
      // A commit older than the one that decided says nothing any more.
      const before = sent(access).length;
      status(access, A, "failure", T0 + 7);
      const quiet = sent(access).length === before;
      status(access, C, "success", T0 + 8);
      return { unchecked, checking, late, quiet, now: last(access) };
    });
    expect(out.unchecked).toMatchObject({
      state: "passing",
      commit: A,
      newer: "unchecked",
    });
    expect(out.checking).toMatchObject({
      state: "passing",
      commit: A,
      newer: "checking",
    });
    expect(out.late).toMatchObject({
      state: "failing",
      since: T0 + 6,
      commit: B,
      check: { name: "ci/test", url: null, run: null },
      newer: "checking",
    });
    expect(out.quiet).toBe(true);
    expect(out.now).toMatchObject({
      state: "passing",
      since: T0 + 8,
      commit: C,
      newer: null,
    });
  });

  it("doesn't turn on a cancelled check, and turns on one that failed beside it", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "success", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "build", "cancelled", T0 + 3);
      const cancelled = last(access);
      check(access, B, "lint", "failure", T0 + 4);
      return { cancelled, failed: last(access) };
    });
    expect(out.cancelled).toMatchObject({
      state: "passing",
      commit: A,
      newer: "unchecked",
    });
    expect(out.failed).toMatchObject({
      state: "failing",
      commit: B,
      check: { name: "lint" },
    });
  });

  it("doesn't turn on checks that were only skipped or neutral, and turns on one that succeeded beside them", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "overlaps", "neutral", T0 + 1);
      const none = last(access);
      status(access, A, "failure", T0 + 2);
      push(access, A, B, T0 + 3);
      check(access, B, "lint", "skipped", T0 + 4);
      check(access, B, "overlaps", "neutral", T0 + 5);
      const skipped = last(access);
      check(access, B, "unit", "success", T0 + 6);
      status(access, B, "success", T0 + 7);
      return { none, skipped, passed: last(access) };
    });
    expect(out.none).toMatchObject({ state: "none" });
    expect(out.skipped).toMatchObject({ state: "failing", commit: A });
    expect(out.passed).toMatchObject({ state: "passing", commit: B });
  });

  it("says since when it has failed across later failures, and names a check that still fails", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "failure", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "build", "failure", T0 + 3);
      const other = last(access);
      push(access, B, C, T0 + 4);
      check(access, C, "build", "failure", T0 + 5);
      return { other, same: last(access) };
    });
    expect(out.other).toMatchObject({
      since: T0 + 1,
      commit: B,
      check: { name: "build" },
    });
    expect(out.same).toMatchObject({
      since: T0 + 1,
      commit: B,
      check: { name: "build" },
    });
  });

  it("takes the answer another branch already has when that becomes the default", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      open(access, "On main", A, T0 + 2);
      push(access, ZERO_OID, B, T0 + 2, "refs/heads/next");
      status(access, B, "success", T0 + 3);
      push(access, B, C, T0 + 4, "refs/heads/next");
      access.context.entity = {
        ...access.context.entity,
        defaultBranch: "next",
      };
      DefaultChecksOps.tipMoved(access.context, T0 + 9);
      return last(access);
    });
    expect(out).toEqual({
      state: "passing",
      since: T0 + 3,
      commit: B,
      check: null,
      newer: "unchecked",
      on: null,
    });
  });
});

/** A run of the workflow at `path` on `oid`, over, with these jobs, as the ci aspect leaves it: heard job by job, then as it ends. */
function ran(
  access: Repo.ContextAccess,
  path: string,
  oid: string,
  jobs: readonly {
    readonly name: string;
    readonly key?: string;
    readonly conclusion: Ci.Conclusion;
  }[],
  now: number,
  event = "push",
): void {
  const { context } = access;
  const { sql } = context;
  sql.exec(
    "INSERT OR IGNORE INTO ci_workflows (path, name, created_at, updated_at) VALUES (?1, ?1, 0, 0)",
    path,
  );
  const { workflowId } = sql
    .exec<{ workflowId: number }>(
      "SELECT workflow_id AS workflowId FROM ci_workflows WHERE path = ?",
      path,
    )
    .one();
  const { runId, suiteId } = sql
    .exec<{ runId: number; suiteId: number }>(
      "INSERT INTO ci_runs (workflow_id, run_number, event, head_oid, actor_id, triggering_actor_id, act, status, suite_id, " +
        "created_at, updated_at, started_at) VALUES (?1, (SELECT count(*) + 1 FROM ci_runs), ?3, ?2, 1, 1, 1, 'completed', 1, 0, 0, 0) " +
        "RETURNING run_id AS runId, suite_id AS suiteId",
      workflowId,
      oid,
      event,
    )
    .one();
  for (const { name, key = name, conclusion } of jobs) {
    CiSql.insertCheck(
      sql,
      context.entity.repoId,
      {
        kind: "job",
        headOid: oid,
        headBranch: "main",
        name,
        creator: { accountId: OWNER, ownerId: null },
        status: "completed",
        conclusion,
        detailsUrl: null,
        externalId: null,
        startedAt: now,
        completedAt: now,
        output: null,
        job: { runId, suiteId, attempt: 1, key, needs: [], perms: {} },
      },
      now,
    );
    DefaultChecksOps.checksChanged(context, oid, name, now);
  }
  DefaultChecksOps.runEnded(
    context,
    { runId, workflowId, attempt: 1, event, headOid: oid },
    now,
  );
}

describe("a check that failed, when others pass on a newer commit (githost#1147)", () => {
  it("still fails until that check has its say again, and says that it hasn't been tried", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "success", T0 + 1);
      check(access, A, "nightly", "failure", T0 + 2);
      const failed = last(access);
      push(access, A, B, T0 + 3);
      check(access, B, "lint", "success", T0 + 4);
      const other = last(access);
      status(access, B, "pending", T0 + 5, "nightly");
      const running = last(access);
      status(access, B, "success", T0 + 6, "nightly");
      return { failed, other, running, passed: last(access) };
    });
    expect(out.failed).toMatchObject({
      state: "failing",
      check: { name: "nightly" },
      last: { commit: A, at: T0 + 2, again: null },
    });
    expect(out.other).toMatchObject({
      state: "failing",
      since: T0 + 2,
      commit: A,
      check: { name: "nightly" },
      last: { commit: A, at: T0 + 2, again: "no" },
      newer: null,
    });
    expect(out.running).toMatchObject({
      state: "failing",
      last: { again: "running" },
    });
    expect(out.passed).toMatchObject({
      state: "passing",
      since: T0 + 6,
      commit: B,
      check: null,
    });
    expect(out.passed).not.toHaveProperty("last");
  });

  it("remembers each that failed, whichever is named, and one that passed in between is over", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "nightly", "failure", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "lint", "failure", T0 + 3);
      const both = last(access);
      push(access, B, C, T0 + 4);
      check(access, C, "lint", "success", T0 + 5);
      const one = last(access);
      check(access, C, "unit", "failure", T0 + 6);
      check(access, C, "nightly", "success", T0 + 7);
      push(access, C, D, T0 + 8);
      check(access, D, "unit", "success", T0 + 9);
      return { both, one, none: last(access) };
    });
    expect(out.both).toMatchObject({
      commit: B,
      check: { name: "lint" },
      others: { count: 1, names: ["nightly"] },
    });
    expect(out.one).not.toHaveProperty("others");
    expect(out.one).toMatchObject({
      state: "failing",
      since: T0 + 1,
      commit: A,
      check: { name: "nightly" },
    });
    expect(out.none).toMatchObject({ state: "passing", commit: D });
  });

  it("says what else failed when a longer check fails after the one that's named, and counts past the first few", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "quick", "failure", T0 + 1);
      const alone = last(access);
      check(access, A, "gate", "failure", T0 + 2);
      const two = last(access);
      for (const name of ["b", "c", "d"])
        check(access, A, name, "failure", T0 + 3);
      const five = last(access);
      push(access, A, B, T0 + 4);
      for (const name of ["quick", "b", "c", "d"])
        check(access, B, name, "success", T0 + 5);
      return { alone, two, five, gate: last(access) };
    });
    expect(out.alone).not.toHaveProperty("others");
    expect(out.two).toMatchObject({
      check: { name: "quick" },
      others: { count: 1, names: ["gate"], running: false },
    });
    expect(out.five).toMatchObject({
      check: { name: "quick" },
      others: { count: 4, names: ["b", "c", "d"] },
    });
    expect(out.gate).toMatchObject({
      state: "failing",
      since: T0 + 1,
      check: { name: "gate" },
    });
    expect(out.gate).not.toHaveProperty("others");
  });

  it("counts a long test that ends after newer commits have passed theirs, unless it passed on one of them", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "success", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "lint", "success", T0 + 3);
      check(access, A, "nightly", "failure", T0 + 4);
      const late = last(access);
      check(access, B, "nightly", "success", T0 + 5);
      check(access, A, "nightly", "failure", T0 + 6);
      return { late, now: last(access) };
    });
    expect(out.late).toMatchObject({
      state: "failing",
      check: { name: "nightly" },
      last: { commit: A, again: "no" },
    });
    expect(out.now).toMatchObject({ state: "passing" });
  });

  it("ends one whose job isn't in its workflow any more, and not a matrix's that was skipped whole", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      ran(
        access,
        "ci.yml",
        A,
        [
          { name: "old", conclusion: "failure" },
          { name: "test (18)", conclusion: "failure" },
        ],
        T0 + 1,
      );
      push(access, A, B, T0 + 2);
      // Another workflow's run says nothing of these.
      ran(
        access,
        "docs.yml",
        B,
        [{ name: "d", conclusion: "success" }],
        T0 + 3,
      );
      const other = last(access);
      ran(
        access,
        "ci.yml",
        B,
        [
          { name: "new", conclusion: "success" },
          { name: "test", conclusion: "skipped" },
        ],
        T0 + 4,
      );
      const renamed = last(access);
      push(access, B, C, T0 + 5);
      ran(
        access,
        "ci.yml",
        C,
        [
          { name: "new", conclusion: "success" },
          { name: "test (20)", conclusion: "success" },
        ],
        T0 + 6,
      );
      return { other, renamed, now: last(access) };
    });
    expect(out.other).toMatchObject({
      state: "failing",
      check: { name: "old" },
    });
    expect(out.renamed).toMatchObject({
      state: "failing",
      check: { name: "test (18)" },
    });
    expect(out.now).toMatchObject({ state: "passing", commit: C });
  });

  it("names the workflow of the one that failed, and whether it can be started by hand", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO_OID, A, T0);
      ran(
        access,
        "night.yml",
        A,
        [{ name: "all", conclusion: "failure" }],
        T0 + 1,
      );
      const { id, name } = sql
        .exec<{ id: number; name: string }>(
          "SELECT workflow_id AS id, name FROM ci_workflows",
        )
        .one();
      const not = last(access).last;
      sql.exec(
        "UPDATE ci_workflows SET asks = ?",
        JSON.stringify([
          ["schedule", null],
          ["workflow_dispatch", null],
        ]),
      );
      push(access, A, B, T0 + 2);
      check(access, B, "lint", "success", T0 + 3);
      return { id, name, not, can: last(access).last };
    });
    expect(out.not).toMatchObject({ workflow: out.id, byHand: null });
    expect(out.can).toMatchObject({
      workflow: out.id,
      byHand: out.name,
      again: "no",
    });
  });

  it("ends one whose workflow is turned off, or gone from the branch, and no other's", async () => {
    const out = await withCollab((access) => {
      const { context } = access;
      const states: string[] = [];
      const see = (): void => {
        const { state, check: named } = last(access);
        states.push(state + " " + (named?.name ?? ""));
      };
      push(access, ZERO_OID, A, T0);
      ran(access, "a.yml", A, [{ name: "a", conclusion: "failure" }], T0 + 1);
      ran(access, "b.yml", A, [{ name: "b", conclusion: "failure" }], T0 + 1);
      status(access, A, "failure", T0 + 1, "outside");
      see();
      DefaultChecksOps.workflowOff(context, "a.yml", T0 + 2);
      see();
      DefaultChecksOps.workflowsRead(context, new Set(["b.yml"]), T0 + 3);
      see();
      DefaultChecksOps.workflowsRead(context, new Set(), T0 + 4);
      see();
      return states;
    });
    expect(out).toEqual([
      "failing a",
      "failing b",
      "failing b",
      "failing outside",
    ]);
  });

  it("doesn't take one workflow's job for another's by the same name, on a newer commit or the same one", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      const test = (conclusion: Ci.Conclusion) => [
        { name: "test", conclusion },
      ];
      ran(access, "nightly.yml", A, test("failure"), T0 + 1, "schedule");
      ran(access, "ci.yml", A, test("success"), T0 + 2);
      const same = last(access);
      push(access, A, B, T0 + 3);
      ran(access, "ci.yml", B, test("success"), T0 + 4);
      const newer = last(access);
      // Worked out again, it's found though the newest `test` there passed.
      access.context.sql.exec("DELETE FROM default_checks_standing");
      access.context.sql.exec(
        "UPDATE ci_runs SET conclusion = 'failure' WHERE event = 'schedule'",
      );
      push(access, B, C, T0 + 5);
      const again = last(access);
      ran(access, "nightly.yml", C, test("success"), T0 + 6, "schedule");
      return { same, newer, again, now: last(access) };
    });
    expect(out.same).toMatchObject({ state: "failing", last: { commit: A } });
    expect(out.newer).toMatchObject({
      state: "failing",
      last: { commit: A, again: "no" },
    });
    expect(out.again).toMatchObject({ state: "failing", last: { commit: A } });
    expect(out.now).toMatchObject({ state: "passing", commit: C });
  });

  it("lets a run say that a job is gone only where the same event started both", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      const gate = (name: string, conclusion: Ci.Conclusion) => [
        { name: "gate (" + name + ")", conclusion },
      ];
      ran(access, "gate.yml", A, gate("rows", "failure"), T0 + 1, "schedule");
      push(access, A, B, T0 + 2);
      ran(access, "gate.yml", B, gate("types", "success"), T0 + 3);
      const pushed = last(access);
      ran(access, "gate.yml", B, gate("types", "success"), T0 + 4, "schedule");
      return { pushed, nightly: last(access) };
    });
    expect(out.pushed).toMatchObject({
      state: "failing",
      check: { name: "gate (rows)" },
    });
    expect(out.nightly).toMatchObject({ state: "passing" });
  });

  it("lets what a pull request's run said of a commit go once something passes on a newer one", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      ran(
        access,
        "pr.yml",
        A,
        [{ name: "title", conclusion: "failure" }],
        T0 + 1,
        "pull_request",
      );
      const landed = last(access);
      const test = [{ name: "test", conclusion: "success" as const }];
      ran(access, "ci.yml", A, test, T0 + 2);
      const same = last(access);
      push(access, A, B, T0 + 3);
      ran(access, "ci.yml", B, test, T0 + 4);
      return { landed, same, now: last(access) };
    });
    expect(out.landed).toMatchObject({
      state: "failing",
      check: { name: "title" },
    });
    expect(out.same).toMatchObject({ state: "failing" });
    expect(out.now).toMatchObject({ state: "passing", commit: B });
  });

  it("finds what an earlier release forgot, or didn't hear end, at the branch's next check", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO_OID, A, T0);
      check(access, A, "nightly", "failure", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "lint", "success", T0 + 3);
      // As that release left it: its row passes, and it never had the list.
      const row = JSON.stringify({ state: "passing" });
      sql.exec(
        "UPDATE default_checks SET state = 'passing', commit_oid = ?, check_name = NULL, failed = '[]', sent = ?",
        B,
        row,
      );
      sql.exec("DELETE FROM default_checks_standing");
      check(access, B, "unit", "success", T0 + 4);
      const found = last(access);
      // It went back to that release, which heard the check pass and kept only its own row.
      sql.exec("UPDATE default_checks SET sent = ?", row);
      sql.exec(
        "UPDATE ci_checks SET conclusion = 'success' WHERE name = 'nightly'",
      );
      check(access, B, "more", "success", T0 + 5);
      return { found, over: last(access) };
    });
    expect(out.found).toMatchObject({
      state: "failing",
      since: T0 + 1,
      commit: A,
      check: { name: "nightly" },
      last: { again: "no" },
    });
    expect(out.over).toMatchObject({ state: "passing" });
  });
});

describe("who's on a failing default branch", () => {
  it("keeps and sends nothing for a wiki, which has no checks and which its owner's Tenant doesn't list", async () => {
    const out = await withCollab((access) => {
      access.context.sql.exec("UPDATE repo SET wiki_of = 1");
      const { context } = access;
      const wiki = {
        ...access,
        context: { ...context, entity: { ...context.entity, wikiOf: 1 } },
      };
      push(wiki, ZERO_OID, A, T0);
      push(wiki, A, B, T0 + 1);
      const kept = context.sql.exec("SELECT * FROM default_checks").toArray();
      return { sent: sent(wiki), kept };
    });
    expect(out).toEqual({ sent: [], kept: [] });
  });

  it("is the newest open issue that names a failed commit; the next when it closes, and as it's titled now", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      open(access, "Early", "before it failed: " + A, T0);
      status(access, A, "failure", T0 + 1);
      open(access, "Unrelated", "nothing about " + B, T0 + 2);
      const none = last(access).on;
      const first = open(
        access,
        "Main is red",
        "since `" + A.slice(0, 7) + "`",
        T0 + 3,
      );
      // A second failure: a fix that names the first still counts.
      push(access, A, B, T0 + 4);
      status(access, B, "failure", T0 + 5);
      const second = open(access, "Fix " + A, "", T0 + 6);
      const newest = last(access).on;
      edit(access, second, { title: "Fix the test" }, T0 + 7);
      const retitled = last(access).on;
      edit(access, second, { state: "closed" }, T0 + 8);
      const next = last(access).on;
      edit(access, first, { state: "closed" }, T0 + 9);
      const nobody = last(access).on;
      edit(access, first, { state: "open" }, T0 + 10);
      const again = last(access).on;
      push(access, B, C, T0 + 11);
      status(access, C, "success", T0 + 12);
      const passed = last(access).on;
      const left = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      // Failing again: who was on the last stretch isn't on this one.
      push(access, C, D, T0 + 13);
      status(access, D, "failure", T0 + 14);
      const anew = last(access);
      return {
        first,
        second,
        none,
        newest,
        retitled,
        next,
        nobody,
        again,
        passed,
        left,
        anew,
      };
    });
    expect(out.none).toBeNull();
    expect(out.newest).toEqual({
      number: out.second,
      title: "Fix " + A,
      isPull: false,
    });
    expect(out.retitled).toMatchObject({ title: "Fix the test" });
    expect(out.next).toMatchObject({ number: out.first });
    expect(out.nobody).toBeNull();
    expect(out.again).toMatchObject({ number: out.first });
    expect(out.passed).toBeNull();
    // Kept, not deleted: turning writes no link.
    expect(out.left).toBe(2);
    expect(out.anew).toMatchObject({ state: "failing", commit: D, on: null });
  });

  it("says who that's assigned to as it changes, for the owner's Tenant to judge (githost#1130)", async () => {
    const agent = AGENT_IDS + 44;
    const on = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "gate", "failure", T0 + 1);
      const n = open(access, "gate fails", "At " + A, T0 + 2);
      const nobody = last(access).on;
      // People's ids come before any agent's, so three of them would leave it out.
      const assign = (mode: "add" | "remove", now: number) => {
        IssuesOps.assignIssue(access, owner, n, [1, 2, 3, agent], mode, now);
        return last(access).on;
      };
      return {
        nobody,
        given: assign("add", T0 + 3),
        taken: assign("remove", T0 + 4),
      };
    });
    expect(on.nobody).not.toHaveProperty("assigned");
    expect(on.given).toMatchObject({ assigned: [agent] });
    expect(on.taken).toEqual(on.nobody);
  });

  it("says which open pull request would close it, until that's closed or merged (githost#1130)", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      check(access, A, "gate", "failure", T0 + 1);
      const n = open(access, "gate fails", "At " + A, T0 + 2);
      const other = open(access, "Tidy", "", T0 + 2);
      const pull = (
        body: string,
        base: string,
        now: number,
        by = acting(AGENT, "write", OWNER),
      ) => {
        push(access, ZERO_OID, B, now, "refs/heads/fix-" + String(now));
        return PullsOps.openPull(
          access,
          by,
          {
            create: {
              title: "Read the ready list",
              body,
              head: { ref: "fix-" + String(now), oid: B, repoId: 1001 },
              base: { ref: base, oid: A, repoId: 1001 },
            },
            mentions: [],
          },
          now,
        ).number;
      };
      const main = access.context.entity.defaultBranch;
      const fix = () => last(access).on?.fix;
      pull(`See #${String(n)}, fixes #${String(other)}`, main, T0 + 3);
      pull(`Fixes #${String(n)}`, "release", T0 + 4);
      const none = fix();
      const first = pull(`Fixes #${String(n)}`, main, T0 + 5);
      const found = fix();
      edit(access, first, { state: "closed" }, T0 + 6);
      const closed = fix();
      edit(access, first, { state: "open" }, T0 + 7);
      const again = fix();
      // Anybody may say that theirs closes it, and theirs isn't what Home calls the fix.
      pull(`Fixes #${String(n)}`, main, T0 + 8, acting(33, null));
      const stranger = fix();
      const rewrite = (body: string, now: number) => {
        IssuesOps.editIssue(
          access,
          owner,
          { number: first, patch: { body }, mentions: [] },
          now,
        );
        return fix();
      };
      const unnamed = rewrite("Reads the ready list", T0 + 9);
      return {
        none,
        first,
        found,
        closed,
        again,
        stranger,
        unnamed,
        named: rewrite(`Closes #${String(n)}`, T0 + 10),
      };
    });
    expect(out).toEqual({
      none: undefined,
      first: out.first,
      found: out.first,
      closed: undefined,
      again: out.first,
      stranger: out.first,
      unnamed: undefined,
      named: out.first,
    });
  });

  it("counts an issue or pull request that says the branch and the check are failing, and no comment that does (githost#388)", async () => {
    const said = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      const check = last(access).check?.name ?? "";
      const branch = access.context.entity.defaultBranch;
      const none = open(access, "Tidy the readme", "", T0 + 2);
      const on = (title: string, body: string) => {
        const n = open(access, title, body, T0 + 3);
        const found = last(access).on?.number === n;
        edit(access, n, { state: "closed" }, T0 + 4);
        return found;
      };
      const out = {
        both: on(
          `${branch} fails its system tests`,
          `Since the page merged, \`${check}\` fails on ${branch}.`,
        ),
        noCheck: on(`${branch} fails its system tests`, "I'm on it."),
        noBranch: on(`${check} is broken`, "On my branch."),
        notFailing: on(`Run ${check} on ${branch} only`, ""),
        within: on(`The ${check} fails`, `In x/${branch}-page.`),
      };
      IssuesOps.commentOn(
        access,
        owner,
        {
          number: none,
          body: `${check} fails on ${branch} again`,
          mentions: [],
        },
        T0 + 5,
      );
      return { ...out, comment: last(access).on };
    });
    expect(said).toEqual({
      both: true,
      noCheck: false,
      noBranch: false,
      notFailing: false,
      within: false,
      comment: null,
    });
  });

  it("counts an issue about any check that stands failed, by its name or its commit, and not about one that passed since (githost#1147)", async () => {
    const out = await withCollab((access) => {
      const branch = access.context.entity.defaultBranch;
      push(access, ZERO_OID, A, T0);
      check(access, A, "lint", "failure", T0 + 1);
      push(access, A, B, T0 + 2);
      check(access, B, "quick", "failure", T0 + 3);
      check(access, B, "gate", "failure", T0 + 4);
      push(access, B, C, T0 + 5);
      check(access, C, "links", "failure", T0 + 6);
      const named = last(access).check?.name;
      const about = (title: string, body = "") => {
        const n = open(access, title, body, T0 + 7);
        const found = last(access).on?.number === n;
        edit(access, n, { state: "closed" }, T0 + 8);
        return found;
      };
      const words = about(`gate fails on ${branch}`);
      const commit = about("Something broke", "Since " + B + ".");
      push(access, C, D, T0 + 9);
      check(access, D, "gate", "success", T0 + 10);
      return { named, words, commit, passed: about(`gate fails on ${branch}`) };
    });
    expect(out).toEqual({
      named: "links",
      words: true,
      commit: true,
      passed: false,
    });
  });

  it("counts a comment only where it links the failed commit: one citing its id about other work isn't on it (githost#157)", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      const other = open(access, "Agent pages", "", T0 + 2);
      IssuesOps.commentOn(
        access,
        owner,
        {
          number: other,
          body: "Landed at " + A.slice(0, 11) + ".",
          mentions: [],
        },
        T0 + 3,
      );
      const cited = last(access).on;
      const fix = open(access, "Something else", "", T0 + 4);
      IssuesOps.commentOn(
        access,
        owner,
        {
          number: fix,
          body:
            "Looking at https://githost.ai/o/r/commit/" +
            A.slice(0, 11) +
            " now.",
          mentions: [],
        },
        T0 + 5,
      );
      return { cited, fix, linked: last(access).on };
    });
    expect(out.cited).toBeNull();
    expect(out.linked).toMatchObject({ number: out.fix });
  });

  it("counts a link to a run of this repository's on a failed commit, and no other run", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      status(access, A, "failure", T0 + 1);
      const run = (oid: string): number =>
        access.context.sql
          .exec<{ id: number }>(
            "INSERT INTO ci_runs (workflow_id, run_number, event, head_oid, actor_id, triggering_actor_id, act, status, " +
              "suite_id, created_at, updated_at, started_at) " +
              "VALUES (1, (SELECT COUNT(*) + 1 FROM ci_runs), 'push', ?, 1, 1, 1, 'completed', 1, 0, 0, 0) RETURNING run_id AS id",
            oid,
          )
          .one().id;
      const url = (name: string, id: number): string =>
        "https://githost.test/mona/" + name + "/actions/runs/" + String(id);
      const name = access.context.entity.name;
      const failed = run(A);
      open(access, "Another commit's", url(name, run(B)), T0 + 2);
      open(access, "Another repository's", url("other", failed), T0 + 3);
      const none = last(access).on;
      const n = open(access, "Ours", url(name, failed) + "/job/9", T0 + 4);
      return { none, n, on: last(access).on };
    });
    expect(out.none).toBeNull();
    expect(out.on).toMatchObject({ number: out.n });
  });
});

describe("what it costs", () => {
  /** The rows `fn` reads and writes. */
  function rows(
    access: Repo.ContextAccess,
    fn: (a: Repo.ContextAccess) => void,
  ): { read: number; written: number } {
    const cursors: {
      readonly rowsRead: number;
      readonly rowsWritten: number;
    }[] = [];
    const sql = new Proxy(access.context.sql, {
      get(target, key) {
        if (key !== "exec") return Reflect.get(target, key) as unknown;
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      },
    });
    fn({ ...access, context: { ...access.context, sql } });
    return {
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    };
  }

  it("is a few rows a change however many checks and links there are, and none written when nothing changed", async () => {
    const out = await withCollab((access) => {
      push(access, ZERO_OID, A, T0);
      for (let i = 0; i < 60; i++)
        status(
          access,
          A,
          "failure",
          T0 + 1,
          "ci/" + String(i).padStart(2, "0"),
        );
      for (let i = 0; i < 60; i++) open(access, "Seen", A, T0 + 2 + i);
      const same = rows(access, (a) => {
        DefaultChecksOps.checksChanged(a.context, A, "ci/00", T0 + 99);
      });
      const links = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      for (let i = 0; i < 60; i++)
        CiOps.createStatus(
          access,
          acting(AGENT, "write", OWNER),
          B,
          { state: "success", context: "ci/" + String(i).padStart(2, "0") },
          T0 + 100,
        );
      const turned = rows(access, (a) => {
        push(a, A, B, T0 + 101);
      });
      const kept = access.context.sql
        .exec("SELECT * FROM default_checks_links")
        .toArray().length;
      return { same, turned, links, kept, now: last(access) };
    });
    expect(out.now).toMatchObject({ state: "passing", commit: B });
    expect(out.links).toBe(50);
    expect(out.kept).toBe(50);
    // The push and the turn together, with 50 links kept and the most failures there can be, 50, ending at once: measured
    // at 156 read, two seeks for each of them. The list of them is one row, however many end.
    expect(out.turned.written).toBeLessThanOrEqual(38);
    expect(out.turned.read).toBeLessThanOrEqual(160);
    expect(out.same.written).toBe(0);
    expect(out.same.read).toBeLessThanOrEqual(12);
  });
});
