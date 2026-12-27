// The default-checks aspect's ops: whether the default branch passes (Home's answer), kept in the
// transaction of whatever changes it, and sent to the owner's Tenant only when it changes.
//
// - A check's last say on the branch counts, whatever has passed since: one that failed stands until it finishes again
//   on that commit or a newer one and passes (githost#1147). A long test that runs once a night isn't mended because a
//   small check passes at the next push. The branch fails while any check stands failed. A job is its workflow's: two
//   workflows may each have a `test`.
// - What a pull request's run said of a commit that then came to the branch ends as anything passes on a newer one:
//   the branch may never run that check itself.
// - Skipped, neutral and cancelled say nothing of the code: a run stopped because a newer push replaced it, a job
//   filtered out, githost's own `overlaps`. Time doesn't end a failure either: that would be a false all-clear, later.
// - One that can't have another say ends too: its workflow finished on a newer commit with no job of that name, or is
//   turned off, or its file is gone (runEnded, workflowOff, workflowsRead). A status or an app's check that's never
//   reported again stands: githost can't know that it's gone.
// - An older commit's check that finishes late counts, unless the same check has had its say on a newer one.
// - `newer` is about the newest commit: whether its checks are running, or it has none that say anything.
// - The check named is the one that failed on the newest commit, and stays while it's as new as any. `since` stands
//   while the branch fails; `commit` and the check's page are what it was named for, and `last` is its last failure.
//   What else stands failed is `others`: the first to finish is named, and a longer one may fail after it.
// - Who's on it: while it fails, each issue, pull request and comment written here is read for a commit
//   that failed since the branch turned, or a run on one. An issue or pull request's own words count too where
//   they say the branch and a check that stands failed are failing, whichever is named here, which is how people and
//   agents mostly put it (githost#388): "`gate` fails on main". GitHub's `referenced` event is the other direction (a commit naming
//   an issue), so nothing else records this. What was written before the branch turned isn't found.
//
// Every function runs inside its caller's transaction and reads only this repository's rows.
import type { SqlStorage } from "@cloudflare/workers-types";
import { closingReferences } from "@githost/lib/closing-words";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import type * as DefaultChecks from "./default-checks.ts";
import * as DefaultChecksSql from "./default-checks-sql.ts";

type Context = Pick<Repo.Context, "sql" | "entity">;

/** The most commits kept waiting for their checks: past it the oldest can no longer decide. */
const MAX_TIPS = 20;
/** The most checks kept as failed at once: past it, another isn't noted until one of them has ended. */
const MAX_STANDING = 50;
/** The most of the other failed checks that are named beside the first: the rest are counted. */
const MAX_OTHERS = 3;
/** An older commit's late failure is held against this many newer ones: past them, it counts. */
const MAX_LATER = 100;
/** The most failed commits a link is matched against: the one that turned it, and the newest. */
const MAX_FAILED = 20;
/** The most commits and runs of one text that are looked up. */
const MAX_NAMED = 20;
/** The latest references to an issue looked at for a pull request that would close it. */
const MAX_NAMING = 30;
/** A longer URL isn't kept: the row stays small in every stream that carries it. */
const MAX_URL = 2_000;

const SHA_ALONE = /(?<![0-9a-z])([0-9a-f]{7,40})(?![0-9a-z])/gi;
/** A commit's link, `…/commit/<sha>`: what a comment must give for a commit to count as named. */
const COMMIT_LINK = /\/commits?\/([0-9a-f]{7,40})(?![0-9a-z])/gi;
/** A run's page: `…/<owner>/<name>/actions/runs/<id>`, as a link to one of its jobs starts too. */
const RUN = /\/([\w.-]+)\/actions\/runs\/(\d{1,15})/g;

type Standing = DefaultChecksSql.Standing;

/** The branch as it's kept: its row, and the checks that stand failed. */
interface Kept {
  readonly row: DefaultChecksSql.Row;
  readonly standing: readonly Standing[];
}

/** A check failed at a commit, as it stands from now. */
const stood = (
  said: DefaultChecksSql.Said,
  commit: string,
  seq: number,
): Standing => ({
  name: said.name,
  commit,
  seq,
  at: said.at,
  url:
    said.url !== null && said.url !== "" && said.url.length <= MAX_URL
      ? said.url
      : null,
  run: said.run,
  workflow: said.workflow,
  event: said.event,
  key: said.key,
  running: false,
});

/** Conclusions that say nothing of the code. A run waiting for approval hasn't run. */
const QUIET: ReadonlySet<string | null> = new Set([
  "action_required",
  "cancelled",
  "skipped",
  "neutral",
  "stale",
]);

const isFailure = ({ conclusion }: DefaultChecksSql.Said): boolean =>
  conclusion !== null && conclusion !== "success" && !QUIET.has(conclusion);

/** Runs that judge a pull request: the branch may never have such a check of its own. */
const isPulls = ({ event }: Standing): boolean =>
  event === "pull_request" || event === "pull_request_target";

/**
 * `standing` once the check `name` was heard at `commit`, move `seq`; and whether it passed there. A job speaks for its
 * own workflow's alone: a nightly `test` that failed isn't mended by the `test` of every push.
 */
function heard(
  sql: SqlStorage,
  ref: string,
  before: readonly Standing[],
  name: string,
  commit: string,
  seq: number,
): { readonly standing: readonly Standing[]; readonly passed: boolean } {
  const said = DefaultChecksSql.saidBy(sql, commit, name);
  let standing = before;
  let passed = false;
  for (const workflow of new Set(said.map((s) => s.workflow))) {
    const own = said.filter((s) => s.workflow === workflow);
    const failure = own.find(isFailure);
    const isRunning = own.some((s) => s.conclusion === null);
    const isPassed =
      failure === undefined &&
      !isRunning &&
      own.some((s) => s.conclusion === "success");
    passed ||= isPassed;
    const was = standing.find(
      (s) => s.name === name && s.workflow === workflow,
    );
    if (was === undefined) {
      if (
        failure !== undefined &&
        standing.length < MAX_STANDING &&
        !DefaultChecksSql.saidSince(sql, ref, seq, failure, MAX_LATER)
      )
        standing = [...standing, stood(failure, commit, seq)];
      continue;
    }
    // It failed on a newer commit than this one, which says no more of it.
    if (was.seq > seq) continue;
    const next =
      failure !== undefined
        ? stood(failure, commit, seq)
        : isPassed
          ? undefined
          : { ...was, running: isRunning };
    // In its place, so a list that says the same is the same.
    standing = standing.flatMap((s) =>
      s !== was ? [s] : next === undefined ? [] : [next],
    );
  }
  return { standing: passed ? pullsOver(standing, seq) : standing, passed };
}

/** Something passed on the commit of move `seq`: what a pull request's run said of an older one is over. */
const pullsOver = (
  standing: readonly Standing[],
  seq: number,
): readonly Standing[] =>
  standing.some((s) => isPulls(s) && s.seq < seq)
    ? standing.filter((s) => !isPulls(s) || s.seq >= seq)
    : standing;

/** `standing` once all that `commit` holds was heard: what stands there, and what failed. */
function heardAll(
  sql: SqlStorage,
  ref: string,
  before: readonly Standing[],
  commit: string,
  seq: number,
): readonly Standing[] {
  const names = new Set([
    ...before.map((s) => s.name),
    ...DefaultChecksSql.failing(sql, commit, MAX_STANDING),
  ]);
  let standing = before;
  for (const name of names)
    standing = heard(sql, ref, standing, name, commit, seq).standing;
  return standing.some((s) => isPulls(s) && s.seq < seq) &&
    DefaultChecksSql.finished(sql, commit).passed
    ? pullsOver(standing, seq)
    : standing;
}

/**
 * The checks that stand failed, worked out from the commits the branch last pointed at, the oldest first, and `decided`,
 * the last whose checks finished, which may be from before them.
 */
function standingNow(
  sql: SqlStorage,
  ref: string,
  decided: string | null,
): readonly Standing[] {
  const tips = DefaultChecksSql.selectTips(sql, ref, MAX_TIPS).toReversed();
  if (decided !== null && !tips.some((t) => t.oid === decided)) {
    const seq = DefaultChecksSql.movedTo(sql, ref, decided);
    if (seq !== undefined) tips.unshift({ oid: decided, seq });
  }
  let standing: readonly Standing[] = [];
  for (const { oid, seq } of tips)
    standing = heardAll(sql, ref, standing, oid, seq);
  return standing;
}

/** How far a commit's own checks have got. `finished`: at least one passed or failed, and none is still to. */
function lookedAt(
  sql: SqlStorage,
  code: string,
): "checking" | "unchecked" | "finished" {
  if (DefaultChecksSql.running(sql, code)) return "checking";
  const { passed, cancelled } = DefaultChecksSql.finished(sql, code);
  return (passed && !cancelled) ||
    DefaultChecksSql.failing(sql, code, 1).length > 0
    ? "finished"
    : "unchecked";
}

/** `row` with how far the commit at `tips[i]` has got. One that finished is the last to look back to. */
function looked(
  sql: SqlStorage,
  row: DefaultChecksSql.Row,
  i: number,
): DefaultChecksSql.Row {
  const code = row.tips[i];
  if (code === undefined) return row;
  const got = lookedAt(sql, code);
  if (got === "finished")
    return {
      ...row,
      tips: row.tips.slice(0, i + 1),
      decided: code,
      newer: i === 0 ? null : row.newer,
    };
  // The commit that finished last, checked again, isn't a newer one.
  return i === 0 && code !== row.decided ? { ...row, newer: got } : row;
}

/** The checks that stand failed, the one to name first: one on the newest commit any failed on, `was` where it's among them. */
function inOrder(
  standing: readonly Standing[],
  was: string | null,
): readonly Standing[] {
  return standing.toSorted((a, b) =>
    a.seq !== b.seq
      ? b.seq - a.seq
      : a.name === b.name
        ? 0
        : a.name === was
          ? -1
          : b.name === was
            ? 1
            : a.name < b.name
              ? -1
              : 1,
  );
}

/**
 * The branch's state from the checks that stand failed. `passedOn`: a commit something passed on, for a branch with
 * no answer yet or whose last failure just ended, and when it turned.
 */
function turned(
  { row, standing }: Kept,
  passedOn: { readonly commit: string; readonly at: number | null } | null,
): DefaultChecksSql.Row {
  const [named] = inOrder(standing, row.check?.name ?? null);
  if (named === undefined) {
    // Who was on the failure stays: the next failing stretch reads only links since it turned, and
    // putLink's cap ages the old ones out. So a turn writes no link, however many there were.
    if (row.state === "passing" || passedOn === null) return row;
    return {
      ...row,
      state: "passing",
      since: passedOn.at,
      commit: passedOn.commit,
      check: null,
      failed: [],
    };
  }
  const check = { name: named.name, url: named.url, run: named.run };
  if (row.state !== "failing")
    return {
      ...row,
      state: "failing",
      since: named.at,
      commit: named.commit,
      check,
      failed: [named.commit],
    };
  const [first = named.commit, ...rest] = row.failed;
  const failed = row.failed.includes(named.commit)
    ? row.failed
    : [first, ...rest.slice(-(MAX_FAILED - 2)), named.commit];
  return named.name === row.check?.name
    ? { ...row, failed }
    : { ...row, failed, commit: named.commit, check };
}

/** What's about the failure, and the open pull request that would close it, by an owner, member or collaborator. */
function onOf(
  { sql, entity }: Context,
  row: DefaultChecksSql.Row,
): DefaultChecks.On | null {
  const on = DefaultChecksSql.selectOn(sql, row.since ?? 0);
  if (on === null || on.isPull) return on;
  const own = entity.name.toLowerCase();
  const fix = IssuesSql.selectNamingPulls(
    sql,
    entity.repoId,
    on.number,
    entity.defaultBranch,
    MAX_NAMING,
  ).find(
    (p) =>
      p.state === "open" &&
      // Anybody may open one that says it closes this, and Home says this one is the fix.
      Issues.WRITERS.has(p.relation) &&
      // It names the issue here, as the reference says, so its owner's name needs no look.
      closingReferences(p.body).some(
        (r) =>
          r.number === on.number &&
          (r.repo === null || r.repo.toLowerCase().endsWith("/" + own)),
      ),
  );
  return fix === undefined ? on : { ...on, fix: fix.number };
}

function valueOf(context: Context, { row, standing }: Kept): DefaultChecks.Val {
  const { sql } = context;
  const [named, ...others] =
    row.state === "failing" ? inOrder(standing, row.check?.name ?? null) : [];
  return {
    state: row.state,
    since: row.since,
    commit: row.commit,
    check: row.check,
    ...(named === undefined
      ? {}
      : {
          last: {
            commit: named.commit,
            at: named.at,
            url: named.url,
            run: named.run,
            workflow: named.workflow,
            byHand:
              named.workflow === null
                ? null
                : DefaultChecksSql.byHand(sql, named.workflow),
            again: named.running
              ? "running"
              : named.commit === row.tips[0]
                ? null
                : "no",
          },
        }),
    ...(others.length === 0
      ? {}
      : {
          others: {
            count: others.length,
            names: others.slice(0, MAX_OTHERS).map((s) => s.name),
            running: others.some((s) => s.running),
          },
        }),
    // A branch nothing has ever finished on has no older answer for a commit to be newer than.
    newer: row.state === "none" && row.newer === "unchecked" ? null : row.newer,
    on: row.state === "failing" ? onOf(context, row) : null,
  };
}

/** Keep the branch as `next`, and send its value if it isn't the one the Tenant has. `was`: as stored. */
function keep(
  context: Context,
  was: DefaultChecksSql.Row | undefined,
  stoodBefore: readonly Standing[] | undefined,
  next: Kept,
  now: number,
): void {
  const { sql } = context;
  const value = valueOf(context, next);
  const sent = JSON.stringify(value);
  const row = { ...next.row, sent };
  // Most checks change nothing here: they write nothing.
  if (JSON.stringify(row) !== JSON.stringify(was))
    DefaultChecksSql.put(sql, row);
  if (
    sent !== was?.sent ||
    JSON.stringify(next.standing) !== JSON.stringify(stoodBefore)
  )
    DefaultChecksSql.putStanding(sql, next.standing, sent);
  if (sent !== was?.sent) ReplicationOps.recordChecks(context, value, now);
}

const refOf = ({ entity }: Context): string =>
  "refs/heads/" + entity.defaultBranch;

/**
 * The row of a branch there's none for yet: a first push, or another default branch. It starts from the checks
 * already held, at the commits the branch last pointed at, and it turned when they finished. Undefined: no tip.
 */
function begun(context: Context): Kept | undefined {
  const { sql, entity } = context;
  const ref = refOf(context);
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined) return undefined;
  const oids = [
    tip,
    ...DefaultChecksSql.selectTips(sql, ref, MAX_TIPS).map((t) => t.oid),
  ];
  const tips = [...new Set(oids)].slice(0, MAX_TIPS);
  let row: DefaultChecksSql.Row = {
    branch: entity.defaultBranch,
    tips,
    decided: null,
    newer: null,
    state: "none",
    since: null,
    commit: null,
    check: null,
    failed: [],
    sent: null,
  };
  for (let i = 0; i < tips.length && row.decided === null; i++)
    row = looked(sql, row, i);
  const { decided } = row;
  const standing = standingNow(sql, ref, decided);
  return {
    row: turned(
      { row, standing },
      decided === null
        ? null
        : { commit: decided, at: DefaultChecksSql.passedAt(sql, decided) },
    ),
    standing,
  };
}

/** The default branch moved, or is another one. Its new tip often has its checks: a queue's landing does. */
function tipMoved(context: Context, now: number): void {
  const { sql, entity } = context;
  // A wiki is part of its repository: it has no checks, and its owner's Tenant doesn't list it.
  if (entity.wikiOf !== null) return;
  const was = DefaultChecksSql.select(sql);
  if (was?.branch !== entity.defaultBranch) {
    const next = begun(context);
    if (next === undefined) return;
    // Another branch's failure, and who was on it, say nothing of this one.
    if (was !== undefined) DefaultChecksSql.clearLinks(sql);
    keep(
      context,
      was,
      undefined,
      { ...next, row: { ...next.row, sent: was?.sent ?? null } },
      now,
    );
    return;
  }
  const ref = refOf(context);
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined || was.tips[0] === tip) return;
  const stands = DefaultChecksSql.selectStanding(sql, was.sent);
  const seq = DefaultChecksSql.movedTo(sql, ref, tip);
  const standing =
    stands === undefined || seq === undefined
      ? standingNow(sql, ref, was.decided)
      : heardAll(sql, ref, stands, tip, seq);
  const row = looked(
    sql,
    { ...was, tips: [tip, ...was.tips].slice(0, MAX_TIPS) },
    0,
  );
  const passed = DefaultChecksSql.finished(sql, tip).passed;
  keep(
    context,
    was,
    stands,
    {
      row: turned(
        { row, standing },
        passed || was.state === "failing" ? { commit: tip, at: now } : null,
      ),
      standing,
    },
    now,
  );
}

/** A check or a status changed at `oid`: `name`, or any of them where that isn't said. */
function checksChanged(
  context: Context,
  oid: Repo.Oid,
  name: string | null,
  now: number,
): void {
  const { sql } = context;
  const was = DefaultChecksSql.select(sql);
  // No row yet: it starts from all it holds, this check too.
  if (was === undefined) {
    tipMoved(context, now);
    return;
  }
  const ref = refOf(context);
  const seq = DefaultChecksSql.movedTo(sql, ref, oid);
  // A commit the default branch never pointed at, as a pull request's is.
  if (seq === undefined || was.branch !== context.entity.defaultBranch) return;
  const stands = DefaultChecksSql.selectStanding(sql, was.sent);
  const before = stands ?? standingNow(sql, ref, was.decided);
  const { standing, passed } =
    name === null
      ? { standing: heardAll(sql, ref, before, oid, seq), passed: false }
      : heard(sql, ref, before, name, oid, seq);
  const i = was.tips.indexOf(oid);
  const row = i === -1 ? was : looked(sql, was, i);
  keep(
    context,
    was,
    stands,
    {
      row: turned(
        { row, standing },
        passed || was.state === "failing" ? { commit: oid, at: now } : null,
      ),
      standing,
    },
    now,
  );
}

/** The failures that `isOver` says can't have another say end. Nothing where none stands. */
function over(
  context: Context,
  isOver: (s: Standing) => boolean,
  now: number,
): void {
  const { sql } = context;
  const was = DefaultChecksSql.select(sql);
  if (was?.state !== "failing") return;
  const stands = DefaultChecksSql.selectStanding(sql, was.sent);
  if (stands === undefined) return;
  const standing = stands.filter((s) => !isOver(s));
  const [tip] = was.tips;
  if (standing.length === stands.length || tip === undefined) return;
  keep(
    context,
    was,
    stands,
    {
      row: turned({ row: was, standing }, { commit: tip, at: now }),
      standing,
    },
    now,
  );
}

/** A workflow run as it ended. */
interface Ended {
  readonly runId: number;
  readonly workflowId: number;
  readonly attempt: number;
  /** What started it. */
  readonly event: string;
  readonly headOid: Repo.Oid;
}

/**
 * A run ended, and wasn't cancelled: a job of its workflow that failed before it and isn't among its jobs was
 * renamed or taken out, and its failure ends. Not where it may only not have been made: a matrix that was
 * skipped is one job by another name, and a workflow may make other jobs for a push than for its schedule, so only
 * a run that the same event started says so.
 */
function runEnded(context: Context, run: Ended, now: number): void {
  const { sql } = context;
  let seq: number | undefined | null = null;
  over(
    context,
    (s) => {
      if (
        s.workflow !== run.workflowId ||
        s.event !== run.event ||
        s.key === null
      )
        return false;
      if (seq === null)
        seq = DefaultChecksSql.movedTo(sql, refOf(context), run.headOid);
      return (
        seq !== undefined &&
        seq > s.seq &&
        !DefaultChecksSql.saidBy(sql, run.headOid, s.name).some(
          (said) => said.workflow === s.workflow,
        ) &&
        !DefaultChecksSql.skippedFor(sql, run.runId, run.attempt, s.key)
      );
    },
    now,
  );
}

/** The workflow at `path` was turned off: nothing runs it again. */
function workflowOff(context: Context, path: string, now: number): void {
  over(
    context,
    (s) =>
      s.workflow !== null &&
      DefaultChecksSql.workflowPath(context.sql, s.workflow) === path,
    now,
  );
}

/** The default branch's workflows were read, and are the files at `paths`: one that isn't among them is gone. */
function workflowsRead(
  context: Context,
  paths: ReadonlySet<string>,
  now: number,
): void {
  over(
    context,
    (s) => {
      if (s.workflow === null) return false;
      const path = DefaultChecksSql.workflowPath(context.sql, s.workflow);
      return path !== undefined && !paths.has(path);
    },
    now,
  );
}

/**
 * Whether `text` names a commit in `failed`, or a run of this repository's on one. With `linked`, only a
 * commit's link counts, not its bare id: a comment cites commits all the time (where a change landed), and
 * citing one isn't being on its failure (githost#157).
 */
function names(
  context: Context,
  text: string,
  failed: readonly string[],
  linked: boolean,
): boolean {
  const { sql, entity } = context;
  const shas = new Set<string>();
  for (const [, sha = ""] of text.matchAll(linked ? COMMIT_LINK : SHA_ALONE)) {
    if (shas.size === MAX_NAMED) break;
    shas.add(sha.toLowerCase());
  }
  for (const sha of shas) {
    if (failed.some((oid) => oid.startsWith(sha))) return true;
  }
  const runs = new Set<number>();
  for (const [, name = "", id = ""] of text.matchAll(RUN)) {
    if (runs.size === MAX_NAMED) break;
    if (name.toLowerCase() === entity.name.toLowerCase()) runs.add(Number(id));
  }
  for (const run of runs) {
    const head = DefaultChecksSql.selectRunHead(sql, run);
    if (head !== undefined && failed.includes(head)) return true;
  }
  return false;
}

/** That something fails, in the words people have for it. */
const FAILS = /\b(?:fail(?:s|ed|ing|ure|ures)?|red|broke|broken|breaks)\b/i;

/** Whether `text` has `name` as a word of its own: "main" isn't in "maintain" or "feat/main-page". */
const hasName = (text: string, name: string): boolean =>
  new RegExp(
    `(?<![\\w/-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`,
    "i",
  ).test(text);

/** Whether an issue's or pull request's own words say that this branch and one of these checks are failing. */
const saysSo = (
  words: string,
  branch: string,
  checks: ReadonlySet<string>,
): boolean =>
  FAILS.test(words) &&
  hasName(words, branch) &&
  [...checks].some((name) => hasName(words, name));

/** Who's on it may be another now. */
function linked(
  context: Context,
  row: DefaultChecksSql.Row,
  now: number,
): void {
  const stands = DefaultChecksSql.selectStanding(context.sql, row.sent);
  const standing =
    stands ?? standingNow(context.sql, refOf(context), row.decided);
  keep(context, row, stands, { row, standing }, now);
}

/**
 * Issue or pull request `number` was opened, edited or commented on with `text` (a comment's, with
 * `comment`), under `title`.
 */
function written(
  context: Context,
  number: number,
  title: string,
  text: string,
  comment: boolean,
  now: number,
): void {
  const row = DefaultChecksSql.select(context.sql);
  if (row?.state !== "failing") return;
  // Any check that stands failed, and not only the one that's named: which of them is, is who finished first.
  const standing = DefaultChecksSql.selectStanding(context.sql, row.sent) ?? [];
  const failed = [
    ...new Set([...row.failed, ...standing.map((s) => s.commit)]),
  ];
  const checks = new Set([
    ...(row.check === null ? [] : [row.check.name]),
    ...standing.map((s) => s.name),
  ]);
  if (
    !names(context, title, failed, false) &&
    !names(context, text, failed, comment) &&
    (comment || !saysSo(title + "\n" + text, row.branch, checks))
  )
    return;
  DefaultChecksSql.putLink(context.sql, number, now);
  linked(context, row, now);
}

/**
 * Issue or pull request `number` was closed, reopened, retitled or assigned, or a pull request here named it: who's on it
 * may be another, or read otherwise. A pull request counts too where it names an issue that's about the failure.
 */
function itemChanged(context: Context, number: number, now: number): void {
  const { sql, entity } = context;
  const row = DefaultChecksSql.select(sql);
  if (row?.state !== "failing") return;
  if (
    !DefaultChecksSql.hasLink(sql, number) &&
    !DefaultChecksSql.namesLinked(sql, entity.repoId, number)
  )
    return;
  linked(context, row, now);
}

export {
  checksChanged,
  itemChanged,
  runEnded,
  tipMoved,
  workflowOff,
  workflowsRead,
  written,
};
