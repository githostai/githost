// The commits of pull requests closed or merged on GitHub, which a copy brings after the project's own code
// (githost#1025), so that what each one changed can be read here even once the project on GitHub is gone.
//
// - **They never hold up or stop the rest.** They come once the releases are here and before the reviews, which GitHub
//   gives one pull request at a time, for hours in a busy project. Whatever goes wrong ends this part alone: the copy goes
//   on, its page says how many stayed on GitHub, and each of those links there.
// - **A few thousand at a time,** each fetch one pack job as the code's own is (github-code-ops.ts), through the same door
//   and with the same things asked first. What it stores is counted as the owner's, like everything else here.
// - **No ordinary clone is given them.** Their pack is listed hidden, and the pull requests' heads aren't among what a
//   clone may reach (PullsCopied.commitsCame). They do show as `refs/pull/<n>/head`, as GitHub's do, to whoever lists
//   every ref or makes a mirror clone, and are sent to whoever asks for one.
// - **A pull request comes whole or not at all:** its head, the commit it was compared with and its merge, since reclaim
//   walks from each. The engine says which are (`whole`).
// - **They never use up the room somebody needs for their own work.** Nobody chose to bring them, and in a busy project
//   they're several times its branches. So they take whoever pays up to 80% of their plan's storage and no further, where
//   githost starts to warn (Usage.ReserveBody.spare), and the rest stay on GitHub.
// - **They bring nothing back that was removed here for good.** Nobody sends them, and one may still hold on GitHub what
//   somebody had removed from this repository. Once there's a removal, the rest stay there: looked at before each fetch,
//   and as it lands.
// - **One that can't be taken doesn't keep the others away.** A fetch is refused whole, so a refused one is asked for
//   again in halves, down to the pull request that caused it.
//
// Steps (github-import/step): one begins a fetch, and the job's end queues the next, which lands it.
import type { FetchResult } from "@githost/engine/contract";
import { jobDeadlineMs, MAX_FETCHED_PULLS } from "@githost/engine/contract";
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as ActsSql from "../acts/acts-sql.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import { tokensRule } from "../git/git-receive.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import type { SwapMessage } from "../packs/jobs.ts";
import * as OrphansOps from "../packs/orphans-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { objectsOf } from "../packs/plan.ts";
import * as PullsCopied from "../pulls/pulls-copied.ts";
import * as Leaked from "../repo/leaked.ts";
import type * as Repo from "../repo/repo.ts";
import { LARGEST_REPOSITORY } from "../repo/too-large.ts";
import * as GithubCode from "./github-code.ts";
import * as GithubCodeOps from "./github-code-ops.ts";
import * as GithubCommits from "./github-commits.ts";
import * as GithubImportSql from "./github-import-sql.ts";
import type * as GithubImport from "./github-import.ts";

/** Trouble of GitHub's or ours, this many fetches in a row, leaves the rest there. */
const MAX_FAILED = 4;
/** Fetches refused for something in them, in all: a few such pull requests are found, and a project full of them isn't. */
const MAX_REFUSED = 40;
/** Until it asks again whether its turn has come. */
const IN_LINE_MS = 60_000;
/**
 * What's held for a fetch, since GitHub doesn't say how much it is: the project's own size this many times over. Eleven
 * projects took from nothing to seven times it, for all of their pull requests (githost#1025).
 */
const TIMES = 8;
const LEAST_BYTES = 64 << 20;
/** Less room than this isn't worth asking GitHub for. */
const WORTH_BYTES = 1 << 20;
const MOST_BYTES = 1 << 30;
/** The share of a job's time that a pack may take to arrive: what's left checks and stores it. */
const ARRIVING = 0.6;

const BEGUN: GithubCommits.Kept = {
  state: "coming",
  came: 0,
  left: 0,
  bytes: 0,
  why: undefined,
  after: 0,
  most: MAX_FETCHED_PULLS,
  failed: 0,
  refused: 0,
};

const keptNow = (row: GithubImportSql.Row): GithubCommits.Kept =>
  GithubCommits.keptOf(row) ?? BEGUN;

/** Whether they're what the copy does next: everything but the reviews is here. */
const isNext = (row: GithubImportSql.Row): boolean =>
  row.list === "reviews" && row.pulls === 1 && keptNow(row).state === "coming";

/** Whether the copy is as `row` has it: it may have been stopped, or gone on, while something answered. */
function isStill(context: Repo.Context, row: GithubImportSql.Row): boolean {
  const at = GithubImportSql.select(context.sql);
  return (
    at?.run === row.run &&
    at.state === "running" &&
    at.fetch === row.fetch &&
    at.commits === row.commits
  );
}

/** Where they are now, with no fetch under way, and the copy's next step at `at`. In the caller's transaction. */
function goOn(
  context: Repo.Context,
  row: GithubImportSql.Row,
  to: GithubCommits.Kept,
  at: number,
): void {
  GithubImportSql.setCommits(context.sql, row.run, to, null);
  GithubCode.queueStep(context.sql, row.run, at);
}

/** Ended without the rest: they stay on GitHub, for `why`, and the copy goes on. In the caller's transaction. */
function leaveRest(
  context: Repo.Context,
  row: GithubImportSql.Row,
  why: GithubImport.CommitsLeft,
  now: number,
): void {
  const kept = keptNow(row);
  const rest = PullsCopied.countWithout(context.sql, kept.after);
  countItems(rest);
  goOn(
    context,
    row,
    { ...kept, state: "missing", left: kept.left + rest, why },
    now,
  );
}

/**
 * One line as a fetch of them begins and one as it ends, however it does, so one under way can be found. A release that
 * doesn't know of them would never end its job, which holds up every repack and clean-up there (githost#1025). Ids alone.
 */
function logFetch(
  context: Repo.Context,
  run: string,
  commits: "coming" | "ended",
): void {
  console.log(
    JSON.stringify({
      githubCommits: commits,
      repo: `r${String(context.entity.repoId)}`,
      run,
    }),
  );
}

/**
 * The next step of a copy whose commits are next. Begins a fetch (the payer 1, the engine 1), or lands one (githost
 * tokens 2). → "token" where the person's has ended: the copy stops, since the reviews need it too, and going on with
 * another brings the rest of these.
 */
async function step(
  access: Repo.ContextAccess,
  row: GithubImportSql.Row,
): Promise<"token" | undefined> {
  const { context } = access;
  const { sql, storage } = context;
  const fetch = GithubCode.fetchOf(row);
  if (fetch === undefined) {
    await fetchBegins(context, row);
    return undefined;
  }
  const job = PacksSql.selectJob(sql, fetch.jobId);
  // Its end queues the step that takes it.
  if (job?.state === "running") return undefined;
  const result =
    job?.state === "reported" ? GithubCodeOps.resultOf(job) : undefined;
  if (result === undefined) await GithubCodeOps.tellEngine(context, row);
  else if (
    result.tokens.length > 0 &&
    !(await Leaked.send(
      access,
      result.tokens,
      "pull requests brought from GitHub",
      result.why !== undefined,
    ))
  )
    // The message is tried again: a token that works never sits in code here with nothing left to end it.
    throw new Error("github-import: githost tokens not sent to be ended");
  const hasEnded = result?.why === "unauthorized" && row.token !== null;
  storage.transactionSync(() => {
    if (!isStill(context, row)) return;
    const now = Date.now();
    logFetch(context, row.run, "ended");
    if (PacksSql.hasRemoval(sql)) {
      GithubCodeOps.letGo(context, row, "a commit was removed here", now);
      return leaveRest(context, row, "removal", now);
    }
    if (result?.why === undefined && result?.whole !== undefined)
      return land(context, row, fetch, { ...result, whole: result.whole }, now);
    GithubCodeOps.letGo(context, row, "its commits didn't come", now);
    if (hasEnded) return goOn(context, row, keptNow(row), now);
    // An engine from before it knew of them brings the branches and tags again, and says nothing of which are whole.
    if (result?.why === undefined) return tryAgain(context, row, now);
    failed(context, row, fetch, result, now);
  });
  return hasEnded ? "token" : undefined;
}

/** Room held, and the job begun for the next of them; or the end of them. */
async function fetchBegins(
  context: Repo.Context,
  row: GithubImportSql.Row,
): Promise<void> {
  const { sql, entity, storage } = context;
  const kept = keptNow(row);
  const pulls = PullsCopied.selectWithout(sql, kept.after, kept.most);
  countItems(pulls.length);
  const last = pulls.at(-1);
  const inTransaction = (act: (now: number) => void): void =>
    storage.transactionSync(() => {
      if (isStill(context, row)) act(Date.now());
    });
  if (last === undefined)
    return inTransaction((now) => {
      const state = kept.came === 0 && kept.left > 0 ? "missing" : "here";
      goOn(context, row, { ...kept, state }, now);
    });
  const inLine = (): void =>
    inTransaction((now) => {
      goOn(context, row, kept, now + IN_LINE_MS);
    });
  if (PacksSql.selectJobRunning(sql)) return inLine();
  if (PacksSql.hasRemoval(sql))
    return inTransaction((now) => {
      leaveRest(context, row, "removal", now);
    });
  const packs = PacksSql.select(sql);
  const stored = packs.reduce((n, p) => n + p.bytes, 0);
  const asked = Math.min(
    MOST_BYTES,
    LARGEST_REPOSITORY - stored,
    Math.max(LEAST_BYTES, stored * TIMES),
  );
  if (asked <= 0)
    return inTransaction((now) => {
      leaveRest(context, row, "too-large", now);
    });
  let room: Awaited<ReturnType<typeof context.ports.tenant.reserve>>;
  try {
    room = await context.ports.tenant.reserve(entity.tenantId, {
      repoId: entity.repoId,
      bytes: asked,
      use: "push",
      guess: true,
      spare: true,
      fetching: true,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.type !== "fetching") throw error;
    return inLine();
  }
  if (!room.ok)
    return inTransaction((now) => {
      leaveRest(context, row, "no-room", now);
    });
  const held = room.bytes ?? asked;
  const isShort = held < asked;
  if (isShort && held < WORTH_BYTES)
    return inTransaction((now) => {
      PacksActor.enqueueSettleOf(sql, room.reservationId);
      leaveRest(context, row, "no-room", now);
    });
  const now = Date.now();
  // What its machine is sized for, and its deadline worked out from.
  const bytes = stored + held;
  const deadline = jobDeadlineMs(bytes);
  const fetch: GithubCode.Fetch = {
    jobId: crypto.randomUUID(),
    key: `${storageKey(entity.repoId)}/${String(now)}-${crypto.randomUUID()}.pack`,
    reservation: room.reservationId,
    held,
    maxBytes: held,
    through: last.number,
    isShort,
  };
  const begun = storage.transactionSync(() => {
    if (!isStill(context, row) || PacksSql.selectJobRunning(sql)) {
      PacksActor.enqueueSettleOf(sql, fetch.reservation);
      return false;
    }
    PacksSql.insertJob(sql, {
      jobId: fetch.jobId,
      kind: "fetch",
      inputs: [],
      outputKey: fetch.key,
      startedAt: now,
      deadline: now + deadline,
    });
    OrphansOps.noteWriter(sql, now);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: fetch.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + deadline },
    );
    GithubImportSql.setCommits(sql, row.run, kept, fetch);
    logFetch(context, row.run, "coming");
    return true;
  });
  if (!begun) return inLine();
  const act = ActsSql.select(sql, row.act);
  try {
    await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, packs)),
      objects: objectsOf(packs),
      bytes,
      job_id: fetch.jobId,
      job: {
        kind: "fetch",
        repoId: entity.repoId,
        repository: row.repository,
        key: fetch.key,
        maxBytes: fetch.maxBytes,
        seconds: Math.floor((deadline / 1000) * ARRIVING),
        coming: held,
        tokens: tokensRule(context, { accountId: act.accountId }, now),
        pulls,
      },
    });
  } catch (error) {
    console.warn(
      failureLine(
        `github-import: r${String(entity.repoId)}'s pull requests' commits not asked for`,
        error,
      ),
    );
    storage.transactionSync(() => {
      const at = GithubImportSql.select(sql);
      if (
        at?.run !== row.run ||
        at.state !== "running" ||
        GithubCode.fetchOf(at)?.jobId !== fetch.jobId
      )
        return;
      const then = Date.now();
      GithubCodeOps.letGo(context, at, "not started", then);
      logFetch(context, at.run, "ended");
      tryAgain(context, at, then);
    });
  }
}

/** Another fetch in a while, or the end of them after a few. In the caller's transaction, after the last was let go. */
function tryAgain(
  context: Repo.Context,
  row: GithubImportSql.Row,
  now: number,
): void {
  const kept = keptNow(row);
  const failed = kept.failed + 1;
  if (failed >= MAX_FAILED) return leaveRest(context, row, "trouble", now);
  goOn(context, row, { ...kept, failed }, now + 60_000 * 2 ** failed);
}

/** The engine brought none of them, and says why. In the caller's transaction, after the fetch was let go. */
function failed(
  context: Repo.Context,
  row: GithubImportSql.Row,
  fetch: GithubCode.Fetch,
  result: Extract<FetchResult, { why: string }>,
  now: number,
): void {
  const { why, error } = result;
  console.warn(
    `github-import: r${String(context.entity.repoId)}'s pull requests' commits didn't come (${why}): ${wordsShown(error)}`,
  );
  switch (why) {
    case "stopped":
    case "host":
      return tryAgain(context, row, now);
    case "not-found":
    case "unauthorized":
    case "moved":
    case "too-many-refs":
      return leaveRest(context, row, "trouble", now);
    case "too-large":
    case "too-long":
    case "refused":
  }
  const kept = keptNow(row);
  const refused = kept.refused + 1;
  if (refused >= MAX_REFUSED) return leaveRest(context, row, "refused", now);
  const through = fetch.through ?? kept.after;
  const asked = PullsCopied.countWithout(context.sql, kept.after, through);
  countItems(asked);
  // Not even one more fits in the room that's left.
  if (why === "too-large" && fetch.isShort === true && asked <= 1)
    return leaveRest(context, row, "no-room", now);
  goOn(
    context,
    row,
    asked > 1
      ? { ...kept, failed: 0, refused, most: Math.ceil(asked / 2) }
      : // The one it was: it stays on GitHub, and the ones after it are asked for a few at first.
        {
          ...kept,
          failed: 0,
          refused,
          after: through,
          left: kept.left + asked,
          most: 2,
        },
    now,
  );
}

/** Their pack listed where no clone is given it, and each pull request that's whole holds its commits. In the caller's transaction. */
function land(
  context: Repo.Context,
  row: GithubImportSql.Row,
  fetch: GithubCode.Fetch,
  brought: Extract<FetchResult, { stored: boolean }> & {
    readonly whole: readonly number[];
  },
  now: number,
): void {
  const { sql } = context;
  const kept = keptNow(row);
  const through = fetch.through ?? kept.after;
  const asked = PullsCopied.countWithout(sql, kept.after, through);
  countItems(asked);
  const came = PullsCopied.commitsCame(sql, brought.whole, {
    after: kept.after,
    through,
  });
  PacksSql.endJob(sql, fetch.jobId, "swapped", null);
  // One that brought commits for none that's whole holds nothing anybody asks for.
  const isListed = brought.stored && came > 0;
  if (isListed) {
    PacksSql.insert(
      sql,
      {
        key: fetch.key,
        objects: brought.objects,
        bytes: brought.bytes,
        agent: String(ActsSql.select(sql, row.act).accountId ?? "github"),
        cut: null,
        merged: null,
        hidden: true,
      },
      { kind: "counted", duplicates: brought.duplicates, against: [] },
      now,
    );
    JobsOps.noteInsert(sql, now);
  } else PacksSql.insertGarbage(sql, fetch.key, "no commits to keep", now);
  PacksActor.enqueueSettleOf(sql, fetch.reservation);
  goOn(
    context,
    row,
    {
      ...kept,
      came: kept.came + came,
      left: kept.left + asked - came,
      bytes: kept.bytes + (isListed ? brought.bytes : 0),
      after: through,
      failed: 0,
      // With all the room there was held for these, twice as many won't fit in what's left of it.
      most:
        fetch.isShort === true
          ? kept.most
          : Math.min(MAX_FETCHED_PULLS, kept.most * 2),
    },
    now,
  );
}

/** The copy ends while they come: what a fetch held is let go. They go on from there with it. In the caller's transaction. */
function drop(
  context: Repo.Context,
  row: GithubImportSql.Row,
  now: number,
): void {
  if (!isNext(row) || row.fetch === null) return;
  GithubCodeOps.letGo(context, row, "the copy ended", now);
  logFetch(context, row.run, "ended");
  GithubImportSql.setCommits(context.sql, row.run, keptNow(row), null);
}

export { drop, isNext, step };
