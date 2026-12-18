// The overlaps aspect's ops (MECHANISMS.md §5, "Overlaps, redesigned"): which open branches change
// the same paths, said when it can still change what someone does: in a push's answer and
// commit_files', and as one check run on each pull request, `overlaps`, by githost[bot]. Never a
// notification. The check is neutral either way, its title saying what overlaps: an overlap isn't a
// failure, and a red dot for a busy file would teach everyone to read red as noise.
//
// - One row per open branch: the paths it changes against its base. A pull request's head branch is
//   measured by its merge/compute, merge-base(base tip, head)..head, from the mergeability call it
//   makes anyway (+0 subrequests): `measured` writes it, only when it changed. Any other branch's
//   row is rewritten by its own push (`refMoved`), from the paths the push's engine call answered.
// - The default branch moving queues the sweep, which measures every other branch whole against it,
//   SWEEP_PAGE per engine call: work it took in, by merge, squash or cherry-pick, stops showing, and a
//   branch with no row gets one.
// - A push's answer (`pushLines`) reads the PAGE most recently pushed branches, since nobody waits
//   for more than a page, and says when there were more.
// - The check is computed right after (`measured`, same transaction), and again when another pull
//   request's check gains or loses this one: each check compares its row with a page of PAGE
//   others (≤ PAGE + 1 rows read, whatever the number open); past a page it goes on in an
//   overlaps/check step, so no step grows with the number of branches. merge/compute runs when a
//   pull request opens, its head moves, its base moves, and when the merge gate finds its facts
//   stale: the times product asks for.
// - A check whose list of overlapping pull requests changed re-checks the ones that joined or left
//   it (at most 2 × LISTED, coalesced), so the first of two pull requests hears of the second
//   without a push. That re-check reads rows only, never the engine, and converges: a re-check that
//   finds the same list re-checks no one.
// - A pull request merged loses its row; one closed unmerged leaves its branch's row as open work
//   (IssuesOps.setState). Either way the pull requests its check named are checked again, so theirs
//   stop naming it at once.
// - Two branches that are one line of work (one is the other's base) never overlap: the upper one is
//   already measured against the lower one.
import { GITHOST_ID } from "@githost/directory/read";
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiSql from "../ci/ci-sql.ts";
import { codeGrant } from "../code/code-ops.ts";
import type * as Ci from "../ci/ci.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Overlaps from "./overlaps.ts";
import * as OverlapsSql from "./overlaps-sql.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

/** githost itself, as a check run's creator. */
const GITHOST: Repo.Actor = { accountId: GITHOST_ID, ownerId: null };

/** Where one pull request's check stands partway through the open branches' rows. */
interface Tally {
  /** The overlapping branches found so far, by ref, at most LISTED. */
  readonly found: readonly Overlaps.Found[];
  /** Overlapping branches found past LISTED. */
  readonly more: number;
  /** Other branches' rows compared so far. */
  readonly compared: number;
}

const EMPTY: Tally = { found: [], more: 0, compared: 0 };

/** The overlaps/check message: pull request `number`'s check, from rows after ref `after`. */
interface CheckMessage {
  readonly type: "overlaps/check";
  readonly number: number;
  /** The head the walk began at; a step finding another head stops (that head has its own). */
  readonly head: string;
  readonly after: string;
  readonly tally: Tally;
}

/**
 * overlaps/sweep: the default branch moved, so each branch that isn't a pull request's is measured
 * again against it, SWEEP_PAGE per step (one engine call), from ref `after`; a branch whose work the
 * default branch now holds loses its row. overlaps/measure: one branch measured whole (a force-push,
 * or a push whose paths weren't known).
 */
type SweepMessage =
  | { readonly type: "overlaps/sweep"; readonly after: string }
  | {
      readonly type: "overlaps/measure";
      readonly ref: string;
      readonly head: string;
    };

/** A row's branch name, or null for refs/pull/<n>/head. Pure. */
const branchOf = (ref: string): string | null =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null;

/** Whether `a` and `b` are one line of work: one's branch is the other's base. Pure. */
function oneLine(a: Overlaps.Row, b: Overlaps.Row): boolean {
  const ab = branchOf(a.ref);
  const bb = branchOf(b.ref);
  return (ab !== null && ab === b.baseRef) || (bb !== null && bb === a.baseRef);
}

/** `tally` with one page of rows compared against `me`. Pure. */
function tallied(
  me: Overlaps.Row,
  page: readonly Overlaps.Row[],
  tally: Tally,
): Tally {
  const mine = new Set(me.paths);
  const found = [...tally.found];
  let { more, compared } = tally;
  for (const other of page) {
    if (other.ref === me.ref) continue;
    compared++;
    if (oneLine(me, other)) continue;
    const both = other.paths.filter((p) => mine.has(p));
    if (both.length === 0) continue;
    if (found.length < Overlaps.LISTED)
      found.push({
        ref: other.ref,
        pull: other.pull,
        paths: both.slice(0, Overlaps.PATHS_SHOWN),
        count: both.length,
      });
    else more++;
  }
  return { found, more, compared };
}

const code = (p: string): string => "`" + p.replaceAll("`", "'") + "`";

/** How the output names an overlapping branch: its pull request, else its branch. Pure. */
const nameOf = (f: Overlaps.Found): string =>
  f.pull !== null ? "#" + String(f.pull) : (branchOf(f.ref) ?? f.ref);

/** The check run's title and summary. Pure but for `titleOf`, the pull requests' titles. */
function outputOf(
  me: Overlaps.Row,
  tally: Tally,
  titleOf: (number: number) => string | null,
): { readonly title: string; readonly summary: string } {
  if (me.wide === "unrelated")
    return {
      title: "Not measured: this branch shares no history with its base",
      summary:
        "Its head and its base have no commit in common, so what it changes can't be told apart " +
        "from everything it holds. Overlaps are measured again when its head or base moves.",
    };
  const notes: string[] = [];
  if (me.wide === "capped")
    notes.push(
      `This pull request changes more than ${String(Overlaps.CAP_PATHS)} files; only the first ` +
        `${String(Overlaps.CAP_PATHS)} by path are compared.`,
    );
  const compared =
    `Compared with ${String(tally.compared)} other open ` +
    (tally.compared === 1 ? "branch" : "branches") +
    ", each against its own base.";
  if (tally.found.length === 0)
    return {
      title: "No other open branch changes these files",
      summary: [compared, ...notes].join("\n\n"),
    };
  const names = tally.found.map(nameOf);
  const others = names.length - Overlaps.TITLE_NAMES + tally.more;
  const first = tally.found[0]?.paths[0];
  const files = new Set(tally.found.flatMap((f) => f.paths));
  const title =
    "Overlaps " +
    names.slice(0, Overlaps.TITLE_NAMES).join(", ") +
    (others > 0 ? ` and ${String(others)} more` : "") +
    (first === undefined
      ? ""
      : " on " +
        first +
        (files.size > 1 ? ` (+${String(files.size - 1)} files)` : ""));
  const lines = tally.found.map((f) => {
    const title = f.pull === null ? null : titleOf(f.pull);
    const rest = f.count - f.paths.length;
    return (
      "- " +
      (f.pull === null ? code(nameOf(f)) : nameOf(f)) +
      (title === null ? "" : " " + title) +
      ": " +
      f.paths.map(code).join(", ") +
      (rest > 0 ? ` and ${String(rest)} more` : "")
    );
  });
  if (tally.more > 0)
    lines.push(
      `- and ${String(tally.more)} more open branches changing some of these files`,
    );
  return {
    title: title.slice(0, 1024),
    summary: [
      "Other open work changes some of the same files:",
      lines.join("\n"),
      compared,
      ...notes,
    ].join("\n\n"),
  };
}

/** The open pull request `number` at `head`, or undefined when it's closed, merged or moved on. */
function openAt(
  sql: Repo.Context["sql"],
  number: number,
  head: string,
): ReturnType<typeof PullsSql.selectRow> {
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined || pull.headOid !== head || pull.mergedAt !== null)
    return undefined;
  return IssuesSql.selectRow(sql, number)?.state === "open" ? pull : undefined;
}

/** Queue pull request `number`'s check from the start, unless that one is queued already. */
function requestCheck(
  context: Repo.Context,
  number: number,
  now: number,
): void {
  const row = OverlapsSql.selectByPull(context.sql, number);
  if (row === undefined) return;
  QueueSql.ensure(
    context.sql,
    {
      type: "overlaps/check",
      number,
      head: row.headOid,
      after: "",
      tally: EMPTY,
    } satisfies CheckMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * Write pull request `number`'s check run at `me`'s head: githost[bot]'s `overlaps`, completed and
 * neutral. Updates the one it made there already, and writes nothing when the words are the same
 * (rule 3); records checks.completed when it writes. Then re-checks the pull requests that joined or
 * left its list.
 */
function finish(
  access: Repo.ContextAccess,
  me: Overlaps.Row,
  tally: Tally,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const words = outputOf(
    me,
    tally,
    (n) => IssuesSql.selectRow(sql, n)?.title ?? null,
  );
  const output: Ci.CheckOutput = {
    title: words.title,
    summary: words.summary,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  };
  const before = CiSql.selectCheckNamed(
    sql,
    repoId,
    me.headOid,
    Overlaps.CHECK_NAME,
  );
  const ours =
    before?.kind === "check" && before.creator.accountId === GITHOST_ID
      ? before
      : undefined;
  let written: Ci.CheckVal | undefined;
  if (ours === undefined)
    written = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "check",
        headOid: me.headOid,
        headBranch: branchOf(me.ref),
        name: Overlaps.CHECK_NAME,
        creator: GITHOST,
        status: "completed",
        conclusion: "neutral",
        detailsUrl: null,
        externalId: null,
        startedAt: now,
        completedAt: now,
        output,
      },
      now,
    );
  else if (
    ours.output.title !== output.title ||
    ours.output.summary !== output.summary ||
    ours.conclusion !== "neutral"
  )
    written = CiSql.updateCheck(
      sql,
      repoId,
      ours,
      {
        status: "completed",
        conclusion: "neutral",
        detailsUrl: ours.detailsUrl,
        externalId: ours.externalId,
        startedAt: ours.startedAt ?? now,
        completedAt: now,
        output,
      },
      now,
    );
  if (written !== undefined) {
    RecordEvent.event(
      context,
      {
        type: "checks.completed",
        actor: GITHOST,
        subject: { kind: "check", id: String(written.checkId) },
        payload: {
          name: written.name,
          headOid: written.headOid,
          status: written.status,
          conclusion: written.conclusion,
        },
      },
      now,
    );
    MergeQueueOps.checksChanged(
      access,
      MergeQueuePath.domainPath,
      me.headOid,
      now,
    );
  }
  // The pull requests that joined or left the list hear of it: theirs name this one now, or no longer.
  const listed = tally.found
    .flatMap((f) => (f.pull === null ? [] : [f.pull]))
    .toSorted((a, b) => a - b);
  const was = new Set(me.listed);
  const is = new Set(listed);
  OverlapsSql.setListed(sql, me.ref, listed);
  for (const n of [...listed, ...me.listed])
    if (was.has(n) !== is.has(n)) requestCheck(context, n, now);
}

/**
 * One step of pull request `number`'s check at `head`: a page of other rows after `after` tallied,
 * then the next page queued, or the check written. Local SQL only: ≤ PAGE + 1 rows read, plus the
 * check's own and at most LISTED titles at the end. In the caller's transaction.
 */
function checkStep(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  after: string,
  tally: Tally,
  now: number,
): void {
  const { sql } = access.context;
  const me = OverlapsSql.selectByPull(sql, number);
  if (me === undefined || me.headOid !== head) return;
  if (openAt(sql, number, head) === undefined) return;
  if (me.wide === "unrelated") {
    finish(access, me, EMPTY, now);
    return;
  }
  const page = OverlapsSql.selectPage(sql, after, Overlaps.PAGE + 1);
  const next = tallied(me, page.slice(0, Overlaps.PAGE), tally);
  const last = page[Overlaps.PAGE - 1];
  if (page.length > Overlaps.PAGE && last !== undefined) {
    QueueSql.enqueue(
      sql,
      {
        type: "overlaps/check",
        number,
        head,
        after: last.ref,
        tally: next,
      } satisfies CheckMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    return;
  }
  finish(access, me, next, now);
}

/** What the engine's mergeability call answers for `paths`. */
interface Measure {
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly unrelated?: true | undefined;
}

/**
 * merge/compute measured pull request `number` at `head`: what it changes against its base (the
 * engine's mergeability `paths`). Its head branch's row written when it changed, then its check, in
 * one transaction. A head that moved meanwhile, or a pull request closed, records nothing.
 */
function measured(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  measure: Measure,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const pull = openAt(context.sql, number, head);
    if (pull === undefined) return;
    const own =
      pull.headRepoId === context.entity.repoId && pull.topic === null;
    const sorted = [...measure.paths].toSorted();
    const unrelated = measure.unrelated === true;
    OverlapsSql.putMeasure(context.sql, {
      ref: own ? HEADS + pull.headRef : "refs/pull/" + String(number) + "/head",
      baseRef: pull.baseRef,
      headOid: head,
      paths: unrelated ? [] : sorted.slice(0, Overlaps.CAP_PATHS),
      wide: unrelated
        ? "unrelated"
        : measure.truncated || sorted.length > Overlaps.CAP_PATHS
          ? "capped"
          : null,
      pull: number,
      pushedAt: now,
    });
    checkStep(access, number, head, "", EMPTY, now);
  });
}

/**
 * Pull request `number` closed or merged (IssuesOps.setState, in its transaction): merged, its row
 * goes; closed, its branch stays open work. The pull requests its check named are checked again.
 * O(LISTED).
 */
function pullClosed(
  access: Repo.ContextAccess,
  number: number,
  merged: boolean,
  now: number,
): void {
  const { context } = access;
  for (const n of OverlapsSql.releasePull(context.sql, number, merged))
    requestCheck(context, n, now);
}

/** overlaps/check: one step of a pull request's check (checkStep), in a transaction. */
function receiveCheck(
  access: Repo.ContextAccess,
  message: CheckMessage,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    checkStep(
      access,
      message.number,
      message.head,
      message.after,
      message.tally,
      now,
    );
  });
}

// ---- pushes ----

/** Whether `ref` is a branch whose push keeps a row: not the default, the merge queue's, or saved work. */
function pushedBranch(context: Repo.Context, ref: string): boolean {
  return (
    ref.startsWith(HEADS) &&
    ref !== HEADS + context.entity.defaultBranch &&
    !ref.startsWith(QUEUE_REFS) &&
    !isEnded(ref)
  );
}

/** Queue branch `ref`'s whole measure at `head` (coalesced per ref and head). */
function requestMeasure(
  context: Repo.Context,
  ref: string,
  head: string,
  now: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "overlaps/measure", ref, head } satisfies SweepMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * A ref moved (RefsOps.apply, in its transaction; O(1), local SQL). A branch's push rewrites only
 * its own row, against its merge base with the default branch: a new branch's paths are the
 * engine's whole set already (overlap.rs `fork`); an update's are what this push changed, joined to
 * what the row held, less what it set back to the default branch's version. A force-push, or a
 * push whose paths aren't known, is measured whole in a queued step. A pull request's branch is its
 * merge/compute's to measure. A deleted branch's row goes. The default branch moving queues the
 * sweep, which drops the branches whose work it now holds.
 */
function refMoved(
  access: Repo.ContextAccess,
  command: Refs.Command,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const ref = command.name;
  if (ref === HEADS + context.entity.defaultBranch) {
    if (command.new !== ZERO_OID)
      QueueSql.ensure(
        sql,
        { type: "overlaps/sweep", after: "" } satisfies SweepMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    return;
  }
  if (!pushedBranch(context, ref)) return;
  if (command.new === ZERO_OID) {
    const gone = OverlapsSql.deleteBranch(sql, ref);
    for (const n of gone?.listed ?? []) requestCheck(context, n, now);
    return;
  }
  const row = OverlapsSql.selectBranch(sql, ref);
  if (row !== undefined && row.pull !== null) return;
  const changed = command.changed ?? null;
  const created = command.old === ZERO_OID;
  // A rewrite (undefined counts as one) or an update with no row to join to isn't the whole set.
  const whole = created || (command.forced === false && row !== undefined);
  if (changed === null || !whole)
    requestMeasure(context, ref, command.new, now);
  if (changed === null) return;
  const reverted = new Set(changed.reverted);
  const held = new Set(created ? [] : (row?.paths ?? []));
  for (const p of changed.paths) if (!reverted.has(p)) held.add(p);
  for (const p of reverted) held.delete(p);
  const sorted = [...held].toSorted();
  OverlapsSql.putMeasure(sql, {
    ref,
    baseRef: context.entity.defaultBranch,
    headOid: command.new,
    paths: sorted.slice(0, Overlaps.CAP_PATHS),
    wide:
      changed.truncated ||
      sorted.length > Overlaps.CAP_PATHS ||
      (!created && row?.wide === "capped")
        ? "capped"
        : null,
    pull: null,
    pushedAt: now,
  });
}

// ---- the synchronous reads: a push's line ----

/** Lines a push's report gives overlaps at most, and each line's length. */
const PUSH_LINES = 5;
const LINE_CHARS = 200;
/** Branches of one push answered, at most (git-receive's report lists the rest without them). */
const PUSH_BRANCHES = 5;

const cut = (line: string): string =>
  line.length <= LINE_CHARS ? line : line.slice(0, LINE_CHARS - 1) + "…";

/**
 * What a push answers on its `remote:` lines (§5): for each branch it moved, the other open branches
 * changing the same files, "also changing these files: <branch> (#<pull request>)", from one page of
 * the PAGE most recently pushed open branches (≤ PAGE + PUSH_BRANCHES rows read, nothing written),
 * then a link to the first, and when there are more open branches than the page, where the whole
 * answer is: the pull request's `overlaps` check. Call it after RefsOps.apply, so each branch's
 * own row is what this push left.
 */
function pushLines(
  context: Repo.Context,
  commands: readonly Refs.Command[],
): {
  readonly lines: string[];
  readonly link: { readonly text: string; readonly path: string } | null;
} {
  const { sql, entity } = context;
  const mine = commands
    .filter((c) => c.new !== ZERO_OID && pushedBranch(context, c.name))
    .slice(0, PUSH_BRANCHES)
    .flatMap((c) => {
      const row = OverlapsSql.selectBranch(sql, c.name);
      return row === undefined ? [] : [row];
    });
  if (mine.length === 0) return { lines: [], link: null };
  const recent = OverlapsSql.selectRecent(sql, Overlaps.PAGE + 1);
  const page = recent.slice(0, Overlaps.PAGE);
  const lines: string[] = [];
  let first: Overlaps.Found | null = null;
  for (const me of mine) {
    const t = tallied(me, page, EMPTY);
    for (const f of t.found) {
      first ??= f;
      if (lines.length >= PUSH_LINES - 1) break;
      const branch = branchOf(f.ref);
      const where =
        branch !== null && f.pull !== null
          ? branch + " (#" + String(f.pull) + ")"
          : (branch ?? nameOf(f));
      const rest = f.count - 1;
      lines.push(
        cut(
          "also changing these files: " +
            where +
            ": " +
            (f.paths[0] ?? "") +
            (rest > 0 ? " and " + String(rest) + " more" : ""),
        ),
      );
    }
  }
  if (recent.length > Overlaps.PAGE)
    lines.push(
      cut(
        `overlaps: compared with the ${String(Overlaps.PAGE)} most recently pushed open branches; ` +
          "a pull request's overlaps check compares every one",
      ),
    );
  if (first === null) return { lines, link: null };
  const branch = branchOf(first.ref);
  const [text, path] =
    first.pull !== null
      ? [
          "also changing these files: see pull request #" + String(first.pull),
          "/pull/" + String(first.pull) + "/files",
        ]
      : [
          "also changing these files: see " +
            String(branch) +
            " compared with " +
            entity.defaultBranch,
          "/compare?" +
            new URLSearchParams({
              base: entity.defaultBranch,
              head: String(branch),
            }).toString(),
        ];
  return { lines, link: { text: cut(text), path } };
}

// ---- the sweep ----

type Held = CodeActions["overlap-paths"]["answer"]["answers"][number];

/** One branch asked of the engine: its ref and the head measured, and whether it had a row. */
interface Asked {
  readonly ref: string;
  readonly head: string;
  readonly had: boolean;
}

/**
 * Branches measured whole against the default tip: a row kept, made (a branch with none: the
 * backfill), or gone when the tip holds its work. Each guarded: a branch that moved or became a
 * pull request's since it was read is left to that.
 */
function applyHeld(
  context: Repo.Context,
  asked: readonly Asked[],
  answers: readonly Held[],
  now: number,
): void {
  const { sql } = context;
  asked.forEach(({ ref, head, had }, i) => {
    const a = answers[i];
    if (a === undefined || a === null || "error" in a) return;
    if (a.unrelated !== true && a.paths.length === 0 && !a.truncated) {
      // Its work is all in the default branch (merged, squashed, cherry-picked): not open work.
      const gone = OverlapsSql.deleteBranch(sql, ref, head);
      for (const n of gone?.listed ?? []) requestCheck(context, n, now);
      return;
    }
    const sorted = a.unrelated === true ? [] : [...a.paths].toSorted();
    const paths = sorted.slice(0, Overlaps.CAP_PATHS);
    const wide =
      a.unrelated === true
        ? "unrelated"
        : a.truncated || sorted.length > Overlaps.CAP_PATHS
          ? "capped"
          : null;
    if (had) {
      OverlapsSql.keepMeasured(sql, ref, head, paths, wide);
      return;
    }
    // The backfill: a branch with no row yet, still at the head measured.
    if (
      RefsSql.select(sql, ref)?.oid !== head ||
      OverlapsSql.selectBranch(sql, ref) !== undefined
    )
      return;
    OverlapsSql.putMeasure(sql, {
      ref,
      baseRef: context.entity.defaultBranch,
      headOid: head,
      paths,
      wide,
      pull: null,
      pushedAt: RefsSql.lastMovedAt(sql, ref) ?? 0,
    });
  });
}

/** One engine call: what each of `asked` holds against `tip` (overlap-paths, ≤ SWEEP_PAGE pairs). */
async function heldAgainst(
  context: Repo.Context,
  tip: string,
  asked: readonly Asked[],
): Promise<readonly Held[]> {
  const a = await context.ports.engine.code<
    CodeActions["overlap-paths"]["answer"]
  >(await codeGrant(context, null), "overlap-paths", {
    pairs: asked.map((x) => ({ ours: tip, theirs: x.head })),
    paths: Overlaps.CAP_PATHS + 1,
  });
  if (!a.ok) throw new Error("overlap-paths answered " + String(a.status));
  return a.value.answers;
}

/**
 * One step of overlaps/sweep or overlaps/measure: a page of ≤ SWEEP_PAGE branch refs and their rows
 * read (one row for a measure), one engine call (none when nothing is asked), then each answer
 * applied in a transaction and the sweep's next page queued. The sweep walks the branches, not the
 * rows, so it also makes the rows of branches that have none: the first default-branch move after
 * this lands backfills every open branch, a page at a time.
 */
async function sweepStep(
  access: Repo.ContextAccess,
  message: SweepMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const tip = RefsSql.select(sql, HEADS + context.entity.defaultBranch)?.oid;
  if (tip === undefined) return;
  let asked: Asked[];
  let last: string | null = null;
  if (message.type === "overlaps/measure") {
    const row = OverlapsSql.selectBranch(sql, message.ref);
    asked =
      row === undefined || row.headOid !== message.head || row.pull !== null
        ? []
        : [{ ref: row.ref, head: row.headOid, had: true }];
  } else {
    // A page of the branches themselves, so one with no row yet gets one (the backfill).
    const refs = RefsSql.selectMany(sql, {
      prefix: HEADS,
      after: message.after,
      limit: Overlaps.SWEEP_PAGE,
    });
    if (refs.length === Overlaps.SWEEP_PAGE) last = refs.at(-1)?.name ?? null;
    asked = refs
      .filter((r) => pushedBranch(context, r.name))
      .flatMap((r) => {
        const row = OverlapsSql.selectBranch(sql, r.name);
        return row !== undefined && row.pull !== null
          ? []
          : [{ ref: r.name, head: r.oid, had: row !== undefined }];
      });
  }
  const answers =
    asked.length === 0 ? [] : await heldAgainst(context, tip, asked);
  context.storage.transactionSync(() => {
    applyHeld(context, asked, answers, now);
    if (last !== null)
      QueueSql.enqueue(
        sql,
        { type: "overlaps/sweep", after: last } satisfies SweepMessage,
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

export type { CheckMessage, SweepMessage, Tally, Measure };
export {
  measured,
  pullClosed,
  receiveCheck,
  refMoved,
  pushLines,
  sweepStep,
  tallied,
  outputOf,
  oneLine,
};
