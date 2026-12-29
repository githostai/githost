// The code of a project brought from GitHub (githost#1180): every branch and tag with all their history, fetched by
// githost itself before anything that hangs on them, into a repository that has no branch.
//
// - **It lands all at once or not at all.** The engine fetches in a pack job (crates/engine fetch.rs), checks it as a push
//   is checked, and stores one pack. Only then, in one transaction, are the branches and tags written and the pack
//   listed. However it stops before that, its pack is let go and the repository is as empty as it was.
// - **Only GitHub is asked, and only for this project.** The Container's calls go through a door (apps/engine
//   github-door.ts) that asks here on each one whether this fetch still goes on (`door`). The person's token is opened for
//   that answer, sealed to the door, and never in the Container.
// - **It answers to someone,** as the rest of the copy does: they must still administer the repository when it begins, on
//   each call to GitHub, and when it lands.
// - **Its size is held to three things:** what a repository here can be, what whoever pays has left, and the bytes as
//   they arrive, since GitHub's word for a project's size is only near. At most a few come to one account at a time.
// - **Nobody else writes code meanwhile** (can's `arrives`), so nothing of theirs is lost to it.
// - **Nothing runs because it came:** one push of the default branch is told, and it starts no workflow.
//
// Steps (github-import/step): one begins the job, and the job's end queues the next, which lands it. A job that ended in
// GitHub's trouble or ours begins again, a few times.
import type { FetchResult } from "@githost/engine/contract";
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { sealBox } from "@githost/lib/sealed-box";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import { tokensRule } from "../git/git-receive.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import { jobDeadlineMs, type SwapMessage } from "../packs/jobs.ts";
import * as OrphansOps from "../packs/orphans-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import type { Verdict } from "../pushhooks/pushhooks.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { canStill, type Answer as CanAnswer } from "../repo/can.ts";
import * as Leaked from "../repo/leaked.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { LARGEST_REPOSITORY } from "../repo/too-large.ts";
import * as TemplatesSql from "../templates/templates-sql.ts";
import * as GithubCode from "./github-code.ts";
import * as GithubFilesOps from "./github-files-ops.ts";
import * as GithubImportSql from "./github-import-sql.ts";
import type * as GithubImport from "./github-import.ts";
import * as GithubRead from "./github-read.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

/** Why the code of a project isn't brought where somebody has pushed. */
const NOT_EMPTY =
  "Somebody has pushed a branch or a tag to this repository already, and the code comes only into an empty one.";

/** Trouble of GitHub's or ours, this many fetches in a row, stops it: each may have brought most of a large project. */
const MAX_FAILED = 4;
/** Until it asks again whether its turn has come. */
const IN_LINE_MS = 60_000;
/** What's held where GitHub doesn't say how large it is. */
const UNKNOWN_BYTES = 1 << 30;
/** The share of a job's time that a pack may take to arrive: what's left checks and stores it. */
const ARRIVING = 0.6;
/** The most of a refusal's words kept. */
const MAX_REFUSED = 1000;

/** How a step ends when the copy does: why, and what the page says of the code. */
interface GithubCodeStop {
  readonly why: GithubImport.Stopped;
  readonly code?: Partial<GithubImport.Code> | undefined;
}

const COMING: GithubImport.Code = {
  state: "coming",
  step: "asking",
  bytes: 0,
  heardAt: 0,
};

/** Whether a copy begun now brings the code: nothing here is anybody's, or on its way from a template. */
function brings(context: Repo.Context): boolean {
  const { sql, entity } = context;
  const row = GithubImportSql.select(sql);
  return (
    row?.state !== "running" &&
    (row === undefined || GithubCode.codeOf(row)?.state !== "here") &&
    entity.wikiOf === null &&
    !RefsSql.hasBranches(sql) &&
    TemplatesSql.select(sql) === undefined
  );
}

/**
 * One line as a copy's code begins to come and one as that ends, so the copies between the two can be found: going back
 * to a release that doesn't know of them means stopping each first (githost#1180). Ids alone.
 */
function logCode(
  context: Repo.Context,
  run: string,
  code: GithubImport.Code["state"],
): void {
  console.log(
    JSON.stringify({
      githubCode: code,
      repo: `r${String(context.entity.repoId)}`,
      run,
    }),
  );
}

/** The code of a copy just begun, or going on: to be fetched, already here, or this repository's own. In its transaction. */
function begin(
  context: Repo.Context,
  run: string,
  isComing: boolean,
  now: number,
): void {
  const { sql } = context;
  const row = GithubImportSql.select(sql);
  if (row === undefined) return;
  if (isComing) {
    GithubImportSql.setCode(sql, run, { ...COMING, heardAt: now }, null);
    logCode(context, run, "coming");
  } else if (GithubCode.codeOf(row)?.state === "missing")
    // Pushed here since it stopped.
    GithubImportSql.setCode(sql, run, null, null);
}

/** What `run` wants of the code next: undefined once it's here, or was never to come. */
const isComing = (row: GithubImportSql.Row): boolean =>
  GithubCode.codeOf(row)?.state === "coming";

/**
 * The copy ends without its code: what a fetch held is let go, its pack with it. Whatever the engine is still doing is
 * for nobody (`tellEngine`). In the caller's transaction, after the row's end.
 */
function drop(
  context: Repo.Context,
  row: GithubImportSql.Row,
  how: Partial<GithubImport.Code>,
  now: number,
): void {
  const code = GithubCode.codeOf(row);
  if (code?.state !== "coming") return;
  letGo(context, row, "the copy ended", now);
  GithubImportSql.setCode(
    context.sql,
    row.run,
    { ...code, ...how, state: "missing", inLine: undefined },
    null,
  );
  logCode(context, row.run, "missing");
}

/** A fetch's job ended, its room and its pack let go. In the caller's transaction. */
function letGo(
  context: Repo.Context,
  row: GithubImportSql.Row,
  why: string,
  now: number,
): void {
  const { sql } = context;
  const fetch = GithubCode.fetchOf(row);
  if (fetch === undefined) return;
  const job = PacksSql.selectJob(sql, fetch.jobId);
  if (job?.state === "running" || job?.state === "reported") {
    PacksSql.endJob(sql, fetch.jobId, "refused", why);
    PacksSql.insertGarbage(sql, fetch.key, why, now);
  }
  PacksActor.enqueueSettleOf(sql, fetch.reservation);
}

/** Has the engine stop fetching for `row`, if it is. One call; what it holds is let go whether it hears or not. */
async function tellEngine(
  context: Repo.Context,
  row: GithubImportSql.Row | undefined,
): Promise<void> {
  const fetch = row === undefined ? undefined : GithubCode.fetchOf(row);
  if (fetch === undefined) return;
  try {
    await context.ports.engine.lookAtJob({
      ...(await grantFor(context, "job", null, PacksSql.select(context.sql))),
      job_id: fetch.jobId,
      stop: true,
    });
  } catch (error) {
    console.warn(
      failureLine(
        `github-import: r${String(context.entity.repoId)}'s fetch not told to stop`,
        error,
      ),
    );
  }
}

/** The engine is done with it, and its branches aren't here yet: the copy's next step looks at what came, and lands it. */
const arrived = (): ReturnType<typeof GithubCode.progressOf> => ({
  step: "checking",
  objects: undefined,
  bytes: 0,
  heardAt: Date.now(),
});

/** How far the fetch is this moment, as the engine says: undefined when none is running, or it can't say. One call at most. */
async function live(
  context: Repo.Context,
): Promise<ReturnType<typeof GithubCode.progressOf> | undefined> {
  const { sql } = context;
  const row = GithubImportSql.select(sql);
  const fetch = row === undefined ? undefined : GithubCode.fetchOf(row);
  if (fetch === undefined) return undefined;
  const state = PacksSql.selectJob(sql, fetch.jobId)?.state;
  if (state === "reported") return arrived();
  if (state !== "running") return undefined;
  try {
    const { progress, ended } = await context.ports.engine.lookAtJob({
      ...(await grantFor(context, "job", null, PacksSql.select(sql))),
      job_id: fetch.jobId,
    });
    if (ended) return arrived();
    return progress === null ? undefined : GithubCode.progressOf(progress);
  } catch (error) {
    console.warn(
      failureLine(
        `github-import: how far r${String(context.entity.repoId)}'s fetch is`,
        error,
      ),
    );
    return undefined;
  }
}

/**
 * POST /github-import/door: may the fetch `jobId` ask GitHub now, and for what. `mayGoOn` asks whether whoever began the
 * copy still may (1 call). The token leaves only sealed to the door, for this fetch alone.
 */
async function door(
  context: Repo.Context,
  jobId: string,
  opens: {
    /** Whether `row` still wants what a fetch brings: its code, or closed pull requests' commits. */
    readonly wants: (row: GithubImportSql.Row) => boolean;
    readonly mayGoOn: (row: GithubImportSql.Row) => Promise<boolean>;
    readonly tokenOf: (row: GithubImportSql.Row) => Promise<string | null>;
  },
): Promise<GithubImport.Door> {
  const { sql, entity, env } = context;
  const going = (): GithubImportSql.Row | undefined => {
    const row = GithubImportSql.select(sql);
    return row !== undefined &&
      row.state === "running" &&
      opens.wants(row) &&
      GithubCode.fetchOf(row)?.jobId === jobId &&
      PacksSql.selectJob(sql, jobId)?.state === "running"
      ? row
      : undefined;
  };
  const row = going();
  if (row === undefined || !(await opens.mayGoOn(row))) return { may: false };
  const token = row.token === null ? null : await opens.tokenOf(row);
  if (row.token !== null && token === null) return { may: false };
  const box =
    token === null
      ? null
      : await sealBox(
          env.KEYS_PUBLIC_KEYS,
          `github-fetch/r${String(entity.repoId)}/${jobId}`,
          token,
        );
  // Asked again: it may have been stopped meanwhile.
  return going()?.run === row.run
    ? { may: true, repository: row.repository, box }
    : { may: false };
}

/**
 * The code's next step, for a run whose code is coming; `stop` ends the copy. Begins the fetch (GitHub 2, the payer 1,
 * the engine 1), or lands what it brought (`landing`).
 */
async function step(
  access: Repo.ContextAccess,
  row: GithubImportSql.Row,
  asking: {
    readonly token: string | null;
    readonly send: GithubRead.Send;
    /** GithubImportOps.isUnlimited: what a copy asks of whoever began it. */
    readonly isUnlimited: (answer: CanAnswer) => boolean;
  },
): Promise<GithubCodeStop | undefined> {
  const { context } = access;
  const fetch = GithubCode.fetchOf(row);
  if (fetch === undefined) return await fetchBegins(context, row, asking);
  const job = PacksSql.selectJob(context.sql, fetch.jobId);
  // Its end queues the step that takes it.
  if (job?.state === "running") return undefined;
  const result = job?.state === "reported" ? resultOf(job) : undefined;
  if (result === undefined) {
    await tellEngine(context, row);
    return tryAgain(context, row, null);
  }
  if (
    result.tokens.length > 0 &&
    !(await Leaked.send(
      access,
      result.tokens,
      "a project brought from GitHub",
      result.why !== undefined,
    ))
  )
    // The message is tried again: a token that works never sits in code here with nothing left to end it.
    throw new Error("github-import: githost tokens not sent to be ended");
  return result.why === undefined
    ? await landing(access, row, fetch, result, asking.isUnlimited)
    : failed(context, row, fetch, result);
}

/** A reported job's answer; undefined for the engine's own failure. */
function resultOf(job: PacksSql.JobVal): FetchResult | undefined {
  const result = JobsOps.parseResult(JSON.parse(job.result ?? "null"));
  return result.ok && result.kind === "fetch" ? result.value : undefined;
}

/** Another fetch in a while, or the end of the copy after a few. */
function tryAgain(
  context: Repo.Context,
  row: GithubImportSql.Row,
  how: Partial<GithubImport.Code> | null,
): GithubCodeStop | undefined {
  const tries = row.failed + 1;
  if (tries >= MAX_FAILED) return { why: "trouble", code: how ?? undefined };
  again(context, row, Date.now() + 60_000 * 2 ** tries, tries);
  return undefined;
}

/** The step once more at `at`, with nothing under way. */
function again(
  context: Repo.Context,
  row: GithubImportSql.Row,
  at: number,
  tries: number,
  inLine?: true,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const now = Date.now();
    if (!isStill(context, row)) return;
    letGo(context, row, "to be fetched again", now);
    GithubImportSql.setCode(
      sql,
      row.run,
      { ...COMING, heardAt: now, inLine },
      null,
    );
    if (inLine === true || GithubImportSql.wait(sql, row.run, at, tries))
      GithubCode.queueStep(sql, row.run, at);
  });
}

/** Whether the copy is as `row` has it: it may have been stopped, or gone on, while something answered. */
function isStill(context: Repo.Context, row: GithubImportSql.Row): boolean {
  const at = GithubImportSql.select(context.sql);
  return (
    at !== undefined &&
    at.run === row.run &&
    at.state === "running" &&
    at.fetch === row.fetch &&
    isComing(at)
  );
}

/** GitHub's word for its size, room held for that, and the job begun. */
async function fetchBegins(
  context: Repo.Context,
  row: GithubImportSql.Row,
  asking: { readonly token: string | null; readonly send: GithubRead.Send },
): Promise<GithubCodeStop | undefined> {
  const { sql, entity } = context;
  const repository = GithubRead.repositoryOf(row.repository);
  if (repository === undefined) throw new Error("not a repository's name");
  const got = await GithubRead.readLook(
    asking.send,
    repository,
    asking.token,
    Date.now(),
  );
  if (got.kind === "refused") return { why: got.why };
  if (got.kind === "wait") {
    if (!got.limited) return tryAgain(context, row, null);
    again(context, row, got.at, row.failed);
    return undefined;
  }
  // Said now, so a fetch that fails can ask for the token a private project needs.
  if (isStill(context, row)) GithubImportSql.setPrivate(sql, got.look.private);
  const said = got.look.bytes ?? 0;
  if (said > LARGEST_REPOSITORY)
    return { why: "code-too-large", code: { bytes: 0 } };
  if (RefsSql.hasRefs(sql) || PacksSql.selectJobRunning(sql)) {
    // A tag from before the copy, or a push that had begun by then, is somebody's; a job that's ending makes way.
    if (RefsSql.hasRefs(sql))
      return { why: "code-refused", code: { refused: NOT_EMPTY } };
    again(context, row, Date.now() + IN_LINE_MS, row.failed, true);
    return undefined;
  }
  const asked = got.look.bytes ?? UNKNOWN_BYTES;
  let room: Awaited<ReturnType<typeof context.ports.tenant.reserve>>;
  try {
    room = await context.ports.tenant.reserve(entity.tenantId, {
      repoId: entity.repoId,
      bytes: asked,
      use: "push",
      guess: true,
      fetching: true,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.type !== "fetching") throw error;
    again(context, row, Date.now() + IN_LINE_MS, row.failed, true);
    return undefined;
  }
  if (!room.ok) return { why: "no-room" };
  const held = room.bytes ?? asked;
  const now = Date.now();
  // Less held than was asked is all there's left: it stops there, rather than once all of it has come.
  const maxBytes = held < asked ? held : LARGEST_REPOSITORY;
  const deadline = jobDeadlineMs(said);
  const fetch: GithubCode.Fetch = {
    jobId: crypto.randomUUID(),
    key: `${storageKey(entity.repoId)}/${String(now)}-${crypto.randomUUID()}.pack`,
    reservation: room.reservationId,
    held,
    maxBytes,
  };
  const begun = context.storage.transactionSync(() => {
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
    GithubImportSql.setCode(sql, row.run, { ...COMING, heardAt: now }, fetch);
    return true;
  });
  if (!begun) {
    if (isStill(context, row))
      again(context, row, Date.now() + IN_LINE_MS, row.failed, true);
    return undefined;
  }
  const act = ActsSql.select(sql, row.act);
  try {
    await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, PacksSql.select(sql))),
      objects: 0,
      // What its machine is sized for, and its deadline worked out from.
      bytes: said,
      job_id: fetch.jobId,
      job: {
        kind: "fetch",
        repoId: entity.repoId,
        repository: row.repository,
        key: fetch.key,
        maxBytes,
        seconds: Math.floor((deadline / 1000) * ARRIVING),
        coming: said,
        tokens: tokensRule(context, { accountId: act.accountId }, now),
      },
    });
  } catch (error) {
    console.warn(
      failureLine(
        `github-import: r${String(entity.repoId)}'s fetch not started`,
        error,
      ),
    );
    const latest = GithubImportSql.select(sql);
    return latest?.run === row.run && latest.state === "running"
      ? tryAgain(context, latest, null)
      : undefined;
  }
  return undefined;
}

/** The engine brought nothing, and says why. */
function failed(
  context: Repo.Context,
  row: GithubImportSql.Row,
  fetch: GithubCode.Fetch,
  result: Extract<FetchResult, { why: string }>,
): GithubCodeStop | undefined {
  const { why, error, progress } = result;
  console.warn(
    `github-import: r${String(context.entity.repoId)}'s fetch ended (${why}): ${wordsShown(error)}`,
  );
  const how: Partial<GithubImport.Code> =
    progress === null ? {} : GithubCode.progressOf(progress);
  switch (why) {
    case "not-found":
      return { why: "not-found", code: how };
    case "unauthorized":
      // Asked without a token, GitHub says this of a project that's private or isn't there.
      return { why: row.token === null ? "not-found" : "token", code: how };
    case "moved":
      return { why: "unreadable", code: how };
    case "too-large":
      return {
        why: fetch.maxBytes < LARGEST_REPOSITORY ? "no-room" : "code-too-large",
        code: how,
      };
    case "too-many-refs":
      return {
        why: "too-many-refs",
        code: { ...how, refs: result.refs_count },
      };
    case "too-long":
      return { why: "too-long", code: how };
    case "refused":
      return {
        why: "code-refused",
        code: { ...how, refused: error.slice(0, MAX_REFUSED) },
      };
    case "stopped":
    case "host":
      return tryAgain(context, row, how);
  }
}

type Brought = Extract<FetchResult, { stored: boolean }>;

/**
 * Whoever began it judged again as they stand (1), the rest of its room held (1), the default branch's mods asked (≤2),
 * then `land`.
 */
async function landing(
  access: Repo.ContextAccess,
  row: GithubImportSql.Row,
  fetch: GithubCode.Fetch,
  brought: Brought,
  isUnlimited: (answer: CanAnswer) => boolean,
): Promise<GithubCodeStop | undefined> {
  const { context } = access;
  const { sql, entity } = context;
  const act = ActsSql.select(sql, row.act);
  const answer = await mayWrite(access, act, brought.refs, isUnlimited);
  if (answer === undefined) return { why: "access" };
  const more = brought.bytes - fetch.held;
  const rest =
    more <= 0
      ? undefined
      : await context.ports.tenant.reserve(entity.tenantId, {
          repoId: entity.repoId,
          bytes: more,
          use: "push",
          along: fetch.held,
          counted: ReplicationOps.streams(entity),
        });
  if (rest?.ok === false) return { why: "no-room" };
  const letRestGo = (): void =>
    PacksActor.enqueueSettleOf(sql, rest?.reservationId ?? "");
  try {
    const branch =
      brought.head === null
        ? entity.defaultBranch
        : brought.head.slice(HEADS.length);
    const tip = brought.refs.find((r) => r.ref === HEADS + branch);
    const judged: { readonly verdict: Verdict | null } | string =
      tip === undefined
        ? { verdict: null }
        : await PushHooksWrite.judgeWrite(asDefault(access, branch), {
            ref: tip.ref,
            old: ZERO_OID,
            new: tip.oid,
            admin: true,
            packs: [fetch.key],
          }).then((a) => ("refused" in a ? a.refused : a));
    if (typeof judged === "string") {
      letRestGo();
      return {
        why: "code-refused",
        code: { refused: judged.slice(0, MAX_REFUSED) },
      };
    }
    try {
      const landed = context.storage.transactionSync(() => {
        const at = isStill(context, row)
          ? land(access, { row, fetch, brought, act, branch }, judged.verdict)
          : "over";
        letRestGo();
        return at;
      });
      // A stop that came meanwhile has said so itself.
      if (landed === "over") return undefined;
      if (landed === undefined) logCode(context, row.run, "here");
      return landed;
    } catch (error) {
      // Nothing of it was written, and the same bytes would fail the same way: from nothing again, and an end to that.
      // The row went back with the rest, and what's in memory didn't: a default branch that was never stored.
      context.entity = RepoSql.select(sql) ?? context.entity;
      console.error(
        failureLine(
          `github-import: r${String(entity.repoId)}'s code not landed`,
          error,
        ),
      );
      context.storage.transactionSync(letRestGo);
      return tryAgain(context, row, null);
    }
  } catch (error) {
    context.storage.transactionSync(letRestGo);
    throw error;
  }
}

/** `access` to the repository as it is once `branch` is its default, whose mods then count. */
const asDefault = (
  access: Repo.ContextAccess,
  branch: string,
): Repo.ContextAccess => ({
  ...access,
  context: {
    ...access.context,
    entity: { ...access.context.entity, defaultBranch: branch },
  },
});

/** Whoever began it, as they stand: undefined unless they may still push all of it, each branch by its own name. */
async function mayWrite(
  access: Repo.ContextAccess,
  act: Acts.Def,
  refs: Brought["refs"],
  isUnlimited: (answer: CanAnswer) => boolean,
): Promise<CanAnswer | undefined> {
  try {
    const answer = await canStill(access, act, "contents:write", {
      ref: HEADS + access.context.entity.defaultBranch,
      create: true,
      arrives: true,
    });
    const { madeBy } = access.context.entity;
    // As permissionToCopy has it: an administrator, or the agent that made the repository.
    if (
      !isUnlimited(answer) ||
      (answer.role !== "admin" && (madeBy === null || madeBy !== act.accountId))
    )
      return undefined;
    for (const { ref } of refs) answer.on(ref, { create: true });
    return answer;
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    return undefined;
  }
}

/**
 * The branches and tags written and the pack listed, then each compared with GitHub's list: what the page says came is
 * what somebody may delete the original for. In the caller's transaction.
 */
function land(
  access: Repo.ContextAccess,
  l: {
    readonly row: GithubImportSql.Row;
    readonly fetch: GithubCode.Fetch;
    readonly brought: Brought;
    readonly act: Acts.Def;
    /** GitHub's default branch, which becomes this one's. */
    readonly branch: string;
  },
  verdict: Verdict | null,
): GithubCodeStop | undefined {
  const { context } = access;
  const { sql } = context;
  const { row, fetch, brought, act, branch } = l;
  const now = Date.now();
  const { refs } = brought;
  countItems(refs.length);
  // A push asks whether it may as it opens, so one that opened before the copy began can land while the code is coming.
  // What somebody pushed stays, and the copy is over: trying again would find the same.
  if (RefsSql.hasRefs(sql))
    return { why: "code-refused", code: { refused: NOT_EMPTY } };
  if (branch !== context.entity.defaultBranch)
    RefsOps.setDefault(context, branch, act, now);
  // Before its refs, so what follows a moved one finds what it holds.
  PacksSql.endJob(sql, fetch.jobId, "swapped", null);
  if (brought.stored)
    PacksSql.insert(
      sql,
      {
        key: fetch.key,
        objects: brought.objects,
        bytes: brought.bytes,
        agent: String(act.accountId ?? "github"),
        cut: brought.cut,
        merged: null,
      },
      { kind: "counted", duplicates: brought.duplicates, against: [] },
      now,
    );
  else PacksSql.insertGarbage(sql, fetch.key, "nothing to bring", now);
  const write: Refs.Write = {
    act,
    reason: "github",
    session: null,
    visibleOnly: true,
    // GitHub's own names a branch that isn't there: one of those that came.
    choosesDefault: brought.head === null,
  };
  const wrong = RefsOps.apply(
    access,
    refs.map((r) => ({
      name: r.ref,
      old: ZERO_OID,
      new: r.oid,
      peeled: r.peeled,
      forced: false,
    })),
    write,
    now,
    true,
  ).find((r) => !r.ok);
  if (wrong !== undefined)
    throw new Error(`github-import: ${wordsShown(wrong.name)} not written`);
  const tip = refs.find((r) => r.ref === HEADS + context.entity.defaultBranch);
  if (tip !== undefined) {
    PushHooksWrite.commitWrite(
      access,
      verdict,
      { act, ref: tip.ref, old: ZERO_OID, new: tip.oid, pull: null },
      now,
    );
    RefsOps.recordPushed(
      access,
      { ref: tip.ref, old: ZERO_OID, new: tip.oid },
      // GitHub's own event for a branch that's there now, to whatever listens here.
      { ...write, reason: "push" },
      now,
      false,
      true,
    );
  }
  if (brought.stored) JobsOps.noteInsert(sql, now);
  PacksActor.enqueueSettleOf(sql, fetch.reservation);
  for (const r of refs)
    if (RefsSql.select(sql, r.ref)?.oid !== r.oid)
      throw new Error(
        `github-import: ${wordsShown(r.ref)} isn't where GitHub has it`,
      );
  GithubImportSql.came(sql, row.run);
  GithubImportSql.setCode(
    sql,
    row.run,
    {
      state: "here",
      step: "checking",
      bytes: brought.bytes,
      heardAt: now,
      objects:
        brought.objects === 0
          ? undefined
          : { arrived: brought.objects, of: brought.objects },
      here: {
        listedAt: brought.listed_at,
        branches: refs.filter((r) => r.ref.startsWith(HEADS)).length,
        tags: refs.filter((r) => r.ref.startsWith(TAGS)).length,
        largeFiles:
          brought.lfs === null
            ? { count: 0, bytes: 0 }
            : { count: brought.lfs.files, bytes: brought.lfs.bytes },
        workflows: tip?.workflows,
      },
    },
    null,
  );
  GithubFilesOps.begin(context, row.run, brought.lfs);
  GithubCode.queueStep(sql, row.run, now);
  return undefined;
}

export type { GithubCodeStop as Stop };
export {
  begin,
  brings,
  door,
  drop,
  isComing,
  letGo,
  live,
  resultOf,
  step,
  tellEngine,
};
