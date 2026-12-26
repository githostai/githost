// The mirror (the wiki's How-an-agent-uses-a-key-it-never-sees): githost's own push of a repository's
// default branch and v* tags to a remote, from the engine's Container, with a saved key given to the
// mirror that only the key door ever holds.
//
// 1. A push is wanted (the row's due_at) when one of those refs moves (noteRefs, in the write's
//    transaction, DELAY_MS on, so a burst of pushes mirrors once), when the mirror is set up, and when
//    an admin asks.
// 2. packs/mirror starts it as a pack job ("mirror"), one at a time with the repository's others: the
//    refs as they stand, and the key as the keys object gives it to the mirror now. Two calls, and two
//    more before them for a repository that isn't public.
// 3. The engine pushes fast-forwards only (push.rs: a mirror never forces, nor moves a tag); its
//    report comes back by queue as every job's, and its swap records how the push ended (recordPush).
//
// **A private repository goes only where strangers can't read it.** Before each of its pushes the engine asks the
// other side for it with no key, at the address it's about to push to, and sends nothing unless a stranger is turned
// away (push.rs, `closed_to_strangers`). A mirror set up while the repository was public doesn't go on by itself once
// it's private: a person sets it up again, or presses Push now (private_at); an agent's ask doesn't count. And it goes
// only while whoever set it up can still reach it here (setterNow): the other side is theirs, and somebody who left
// mustn't go on receiving private code. Then nothing is sent, and the repository's owner hears instead of them.
//
// A push that fails is recorded and tried again RETRY_MS on, then further and further apart (retryAfter), unless
// nothing would change by then (the key not given or refused, the repository private since it was set up): another
// host isn't asked the same thing over and over. Whoever set the mirror up is told when it stops, once each
// time (tellStopped): the other side may be what puts their site online, and nobody looks at this page.
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { MirrorResult } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantFor } from "../git/git-fetch.ts";
import * as AccountNotice from "../notify/account-notice.ts";
import * as Notify from "../notify/notify.ts";
import { JOB_DEADLINE_MS, type SwapMessage } from "../packs/jobs.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { objectsOf } from "../packs/plan.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Mirror from "./mirror.ts";
import * as MirrorSql from "./mirror-sql.ts";
import { mirrorKeyOf } from "./mirror-seams.ts";
import { pushFailure } from "./mirror-words.ts";

const HEADS = "refs/heads/";
/** The tags a mirror carries: releases, by the usual name. */
const TAGS = "refs/tags/v";
/** A push's mirror waits this long, so a burst of pushes mirrors once. */
const DELAY_MS = 10_000;
/** A push that didn't go, and may later: tried again after this, then each time after as long again as it has failed. */
const RETRY_MS = 15 * 60_000;
/** And never further apart than this. */
const RETRY_MOST_MS = 24 * 60 * 60_000;
/** A failure that's tried again is told once it has lasted this long: a host that's down for minutes isn't news. */
const TELL_AFTER_MS = 60 * 60_000;
/** Recorded when whoever set the mirror up has left a repository that isn't public (mirror-words.ts matches it). */
const SETTER_GONE =
  "whoever set the mirror up can't reach this repository now, and it isn't public: nothing was sent";
/** The most of the other side's words kept with a push it refused (push.rs, MAX_SAID). */
const MAX_SAID = 2_000;
/** The most tags one push carries (the engine's MAX_MIRROR_REFS, less the branch). */
const MAX_TAGS = 999;

const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

/** `github.com/owner/name`, with or without `https://` and `.git`: 422 for anything else. */
function remoteOf(text: unknown): Mirror.Remote {
  const bad = (): never => {
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "remote: host/owner/name, as github.com/octo/repo",
    });
  };
  if (typeof text !== "string") return bad();
  const parts = text
    .trim()
    .replace(/^https:\/\//i, "")
    .replace(/\.git$/i, "")
    .split("/");
  const [host, owner, name] = parts;
  if (
    parts.length !== 3 ||
    host === undefined ||
    owner === undefined ||
    name === undefined ||
    !HOST.test(host.toLowerCase()) ||
    !NAME.test(owner) ||
    !NAME.test(name)
  )
    return bad();
  return { host: host.toLowerCase(), path: owner + "/" + name };
}

/**
 * Why the key `name` can't push to `remote`; undefined when it can. The two requests a push makes (push.rs), judged as the
 * key door will: a key kept for another repository, or not sent as git signs in, is told of as it's chosen, not by a push.
 */
function cantPush(
  name: string,
  place: KeyPlace.Place,
  remote: Mirror.Remote,
): string | undefined {
  const { host, path } = remote;
  const headers = [{ header: "authorization", how: "basic" }] as const;
  for (const [method, end] of [
    ["GET", "info/refs"],
    ["POST", "git-receive-pack"],
  ] as const) {
    const verdict = KeyPlace.judge(place, {
      host,
      method,
      path: `/${path}.git/${end}`,
      headers,
    });
    if (verdict.may) continue;
    return verdict.why === "host"
      ? `The key ${name} doesn't go to ${host}`
      : verdict.why === "header"
        ? `The key ${name} isn't sent as a Basic sign-in, which is how git sends it. Change how it's sent on its page`
        : `The key ${name} doesn't push to ${host}/${path}`;
  }
  return undefined;
}

/** The refs a push carries, as they stand: the default branch, then v* tags. */
function mirroredRefs(
  sql: SqlStorage,
  defaultBranch: string,
): [string, string][] {
  const head = RefsSql.select(sql, HEADS + defaultBranch);
  const tags = RefsSql.selectMany(sql, {
    prefix: TAGS,
    after: "",
    limit: MAX_TAGS,
  });
  return [
    ...(head === undefined ? [] : [[head.name, head.oid] as [string, string]]),
    ...tags.map((t): [string, string] => [t.name, t.oid]),
  ];
}

/** The commit a job's inputs name: "" or none is none. */
const shaOf = (input: string | undefined): string | null =>
  input === undefined || input === "" ? null : input;

/** A push wanted by `at`, and packs/mirror sent for it. Nothing without a mirror. */
function wantAt(sql: SqlStorage, at: number): void {
  const due = MirrorSql.want(sql, at);
  if (due !== undefined) stepAt(sql, due);
}

function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<Mirror.MirrorMessage>(
    sql,
    { type: "packs/mirror" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Refs a write moved: the default branch or a v* tag wants a push, a little later. In its transaction. */
function noteRefs(
  sql: SqlStorage,
  defaultBranch: string,
  moved: readonly string[],
  now: number,
): void {
  if (moved.some((n) => n === HEADS + defaultBranch || n.startsWith(TAGS)))
    wantAt(sql, now + DELAY_MS);
}

/** After a pack job ends: a push that found it running goes now. */
function afterJob(sql: SqlStorage, now: number): void {
  const due = MirrorSql.select(sql)?.dueAt;
  if (due !== undefined && due !== null) stepAt(sql, Math.max(now, due));
}

/**
 * GET /mirror's answer at `now`. A push is pending until how it went is recorded, or is wanted within DELAY_MS; a try
 * again after a failure isn't pending but `retryAt`, so the failure is what it shows.
 */
function view(
  sql: SqlStorage,
  defaultBranch: string,
  now: number,
): Mirror.View | null {
  const row = MirrorSql.select(sql);
  if (row === undefined) return null;
  // Reported and not yet recorded too: until then nothing here says how it went (githost#1128).
  const running = PacksSql.selectJobUnderWay(sql)?.kind === "mirror";
  const soon = row.dueAt !== null && row.dueAt <= now + DELAY_MS;
  return {
    remote: row.remote,
    key: { name: row.keyName },
    refs: [HEADS + defaultBranch, TAGS + "*"],
    setBy: row.setBy,
    setAt: row.setAt,
    lastPush: row.lastPush,
    pending: running || soon,
    retryAt: running || soon ? null : row.dueAt,
  };
}

/**
 * PUT /mirror: set up by `setBy`, a person, who must be the one who gave the key to the mirror: one act,
 * "mirror this repository to that remote with my key". A key given to the mirror goes to a host, not a
 * remote, so another admin pointing it elsewhere would write with someone's key where they never said;
 * so only its giver says where it goes, and each push checks its giver still is (start). 422 when the key isn't given to the mirror, or can't
 * push to the remote (cantPush); 403 not-giver for anyone but its giver. One call.
 */
async function put(
  context: Repo.Context,
  body: { readonly [K in keyof Mirror.PutBody]: unknown },
  setBy: number,
): Promise<{ readonly view: Mirror.View; readonly created: boolean }> {
  const remote = remoteOf(body.remote);
  const name = body.key;
  if (typeof name !== "string" || name === "")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "key: the name of a saved key given to the mirror",
    });
  const given = await mirrorKeyOf(context, name);
  const cant =
    given === null
      ? `Give the key ${name} to the mirror first`
      : cantPush(name, given.place, remote);
  if (given === null || cant !== undefined)
    throw new HttpError({
      status: 422,
      type: "key-not-given",
      message: cant ?? "",
    });
  if (given.givenBy !== setBy)
    throw new HttpError({
      status: 403,
      type: "not-giver",
      message: `Only whoever gave the key ${name} to the mirror sets where it pushes`,
    });
  const now = Date.now();
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const created = MirrorSql.put(sql, remote, name, setBy, now);
    if (context.entity.visibility !== "public")
      MirrorSql.markForPrivate(sql, now);
    wantAt(sql, now);
    const v = view(sql, context.entity.defaultBranch, now);
    if (v === null) throw new Error("mirror: not kept");
    return { view: v, created };
  });
}

/** DELETE /mirror: 404 when there was none. A push running ends as it would, recorded nowhere. */
function remove(context: Repo.Context): void {
  if (!context.storage.transactionSync(() => MirrorSql.remove(context.sql)))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This repository has no mirror",
    });
}

/**
 * POST /mirror/push: a push now. Only a person's (`byPerson`) lets a mirror set up while the repository was public go
 * on now that it isn't: an agent's is wanted too, and stops there (start).
 */
function pushNow(context: Repo.Context, byPerson: boolean): Mirror.View {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const now = Date.now();
    if (byPerson && context.entity.visibility !== "public")
      MirrorSql.markForPrivate(sql, now);
    wantAt(sql, now);
    const v = view(sql, context.entity.defaultBranch, now);
    if (v === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "This repository has no mirror",
      });
    return v;
  });
}

/**
 * Tell whoever set the mirror up that its pushes don't go, once for each time it stops: at once when nothing
 * tries again by itself, or after TELL_AFTER_MS of trying. After recordPush, in its transaction. `instead`: whom to
 * tell when whoever set it up can't reach this repository now.
 */
function tellStopped(
  context: Repo.Context,
  now: number,
  again: boolean,
  instead?: readonly number[],
): void {
  const { sql, entity } = context;
  const row = MirrorSql.select(sql);
  if (row === undefined || row.failingSince === null) return;
  // Told since it was set up as it is now: whoever sets it up again hasn't been.
  if (row.toldAt !== null && row.toldAt >= row.setAt) return;
  if (again && now - row.failingSince < TELL_AFTER_MS) return;
  const { host, path } = row.remote;
  const why = pushFailure(row.lastPush?.error ?? "", host).said;
  const repoId = String(entity.repoId);
  MirrorSql.markTold(sql, now);
  const delivery = AccountNotice.delivery(
    {
      event: `mirror-stopped:r${repoId}.${String(row.failingSince)}`,
      id: `mirror:r${repoId}`,
      title: `Changes in ${entity.name} aren't reaching ${host}/${path}: ${why.replace(/\.$/, "")}`,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        visibility: entity.visibility,
      },
      url: `/repos/${repoId}/settings/mirror`,
    },
    now,
  );
  const outbox = ReplicationOps.inboxOutbox(context, entity, now);
  for (const id of instead ?? [row.setBy])
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: now,
      delivery,
    });
}

/** How long until the next try of a push that has failed since `since`: RETRY_MS at first, doubling, a day at most. */
function retryAfter(now: number, since: number | null): number {
  return Math.min(Math.max(RETRY_MS, now - (since ?? now)), RETRY_MOST_MS);
}

/** A push that ended without going: recorded, and tried again later when that could change it. */
function failed(
  context: Repo.Context,
  sha: string | null,
  error: string,
  now: number,
  again: boolean,
  instead?: readonly number[],
): void {
  const { sql } = context;
  // Whoever set it up may have been told of another reason before they left: the owner's people haven't.
  const handedOver =
    instead !== undefined &&
    MirrorSql.select(sql)?.lastPush?.error !== SETTER_GONE;
  MirrorSql.recordPush(sql, {
    at: now,
    sha,
    ok: false,
    bytes: null,
    ms: null,
    error,
    refs: [],
  });
  if (again)
    wantAt(
      sql,
      now + retryAfter(now, MirrorSql.select(sql)?.failingSince ?? null),
    );
  if (handedOver) MirrorSql.clearTold(sql);
  tellStopped(context, now, again, instead);
}

/** Whether whoever set the mirror up can still reach this repository; when not, `tell` is whom to tell instead. */
type Setter =
  | { readonly setBy: number; readonly here: true }
  | {
      readonly setBy: number;
      readonly here: false;
      readonly error: string;
      readonly again: boolean;
      readonly tell: readonly number[] | undefined;
    };

/**
 * Asked before a push of a repository that isn't public: `setBy`'s role by a grant, a membership or a team, or as its
 * owner, and whether their account can act at all. An answer that doesn't come sends nothing, and is asked again. At most three calls. Never throws.
 */
async function setterNow(
  context: Repo.Context,
  setBy: number,
): Promise<Setter> {
  const { entity, ports } = context;
  try {
    const [{ roles }, acting] = await Promise.all([
      ports.tenant.roles(entity.tenantId, {
        repos: [entity.repoId],
        accounts: [setBy],
        people: true,
        granted: true,
      }),
      // An account revoked on the whole site keeps its roles, and can't sign in to use them.
      ports.directory.whoAct([setBy]),
    ]);
    if (acting.has(setBy) && roles.some((r) => r.accountId === setBy))
      return { setBy, here: true };
    return {
      setBy,
      here: false,
      error: SETTER_GONE,
      again: false,
      tell: await ports.directory.peopleOf(entity.ownerId),
    };
  } catch (error) {
    console.warn(
      failureLine(`mirror: r${String(entity.repoId)} setter unknown`, error),
    );
    return {
      setBy,
      here: false,
      error:
        "not started: couldn't tell whether whoever set the mirror up can still reach this repository",
      again: true,
      tell: undefined,
    };
  }
}

/** Whom a push due at `now` rests on, when it may start and the repository isn't public. */
function setterToAsk(context: Repo.Context, now: number): number | undefined {
  const { sql, entity } = context;
  const row = MirrorSql.select(sql);
  return entity.visibility !== "public" &&
    entity.state === "live" &&
    row !== undefined &&
    row.dueAt !== null &&
    row.dueAt <= now &&
    !PacksSql.selectJobRunning(sql)
    ? row.setBy
    : undefined;
}

/**
 * packs/mirror: start the push as a Container job. Nothing due yet, or another pack job running (its
 * end sends this again): nothing. Never throws.
 */
async function start(context: Repo.Context): Promise<void> {
  const { sql, entity } = context;
  const asking = setterToAsk(context, Date.now());
  const setter =
    asking === undefined ? undefined : await setterNow(context, asking);
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    const row = MirrorSql.select(sql);
    if (row?.dueAt === undefined || row.dueAt === null) return undefined;
    if (row.dueAt > now) {
      stepAt(sql, row.dueAt);
      return undefined;
    }
    if (entity.state !== "live" || PacksSql.selectJobRunning(sql))
      return undefined;
    // Set up by somebody else while that was asked, or due only since: asked about them, at once.
    if (entity.visibility !== "public" && setter?.setBy !== row.setBy) {
      stepAt(sql, now);
      return undefined;
    }
    MirrorSql.clearDue(sql);
    if (setter?.here === false) {
      failed(context, null, setter.error, now, setter.again, setter.tell);
      return undefined;
    }
    if (entity.visibility !== "public" && !row.forPrivate) {
      failed(
        context,
        null,
        "the repository isn't public, and was when the mirror was set up: a person has to ask for a push",
        now,
        false,
      );
      return undefined;
    }
    const refs = mirroredRefs(sql, entity.defaultBranch);
    // Its rows' items: the refs it pushes, a row each.
    countItems(refs.length);
    if (refs.length === 0) return undefined;
    const job: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "mirror",
      // The default branch's commit it pushes, which its swap records.
      inputs: [refs[0]?.[0] === HEADS + entity.defaultBranch ? refs[0][1] : ""],
      outputKey: null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, job);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.deadline },
    );
    return { job, row, refs, packs: PacksSql.select(sql) };
  });
  if (started === undefined) return;
  const { job, row, refs, packs } = started;
  const sha = shaOf(job.inputs[0]);
  let again = true;
  try {
    const given = await mirrorKeyOf(context, row.keyName);
    if (given === null) {
      again = false;
      throw new Error(`the key ${row.keyName} isn't given to the mirror`);
    }
    // Given again since by someone else: theirs goes only where they say, so its giver sets it up again.
    if (given.givenBy !== row.setBy) {
      again = false;
      throw new Error(
        `the key ${row.keyName} was given to the mirror by someone else since: they set the mirror up again`,
      );
    }
    const { key } = given;
    await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, packs)),
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: job.jobId,
      job: {
        kind: "mirror",
        repoId: entity.repoId,
        // As it stands now: one made private since the push was wanted is asked about.
        ...(entity.visibility === "public"
          ? { remote: row.remote }
          : { privateRemote: row.remote }),
        refs,
        key,
      },
    });
  } catch (error) {
    const reason =
      "not started: " +
      (error instanceof Error ? error.message : String(error));
    console.warn(
      failureLine(`mirror: r${String(entity.repoId)} not started`, error),
    );
    context.storage.transactionSync(() => {
      const t = Date.now();
      PacksSql.endJob(sql, job.jobId, "refused", reason);
      failed(context, sha, reason, t, again);
    });
  }
}

/** The engine's answer for a push (push.rs), read with care: 400 for anything else. */
function resultOf(v: Record<string, unknown>): MirrorResult {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  const n = (x: unknown): number =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0
      ? x
      : bad("a mirror's report counts its bytes and ms");
  const s = (x: unknown): string =>
    typeof x === "string" ? x : bad("a mirror's report names its refs");
  const record = (x: unknown): Record<string, unknown> =>
    typeof x === "object" && x !== null && !Array.isArray(x)
      ? (x as Record<string, unknown>)
      : bad("a mirror's report lists objects");
  if (!Array.isArray(v.refs)) return bad("a mirror's report lists its refs");
  const refs = v.refs.map((x: unknown) => {
    const r = record(x);
    return {
      ref: s(r.ref),
      old: s(r.old),
      new: s(r.new),
      ok: r.ok === true,
      message: typeof r.message === "string" ? r.message : "",
    };
  });
  return {
    refs,
    ...(typeof v.unpack === "string" ? { unpack: v.unpack } : {}),
    ...(v.upToDate === true ? { upToDate: true } : {}),
    ...(typeof v.said === "string" ? { said: v.said.slice(0, MAX_SAID) } : {}),
    bytes: n(v.bytes),
    ms: n(v.ms),
  };
}

/** A mirror job's swap: how its push ended. In the swap's transaction. */
function swapMirror(
  context: Repo.Context,
  job: PacksSql.JobVal,
  value: MirrorResult,
  now: number,
): void {
  const { sql } = context;
  const bad = value.refs.filter((r) => !r.ok);
  if (bad.length > 0) {
    // Why, for whoever reads the log: GitHub's number for it and each reason once, and nobody's branch, path or words.
    const code = /\bGH\d{3}\b/.exec(value.said ?? "")?.[0];
    const whys = new Set(bad.map((r) => wordsShown(r.message)));
    console.warn(
      `mirror: r${String(context.entity.repoId)} push refused${code === undefined ? "" : ` (${code})`}: ${[...whys].slice(0, 3).join("; ")}`,
    );
  }
  MirrorSql.recordPush(sql, {
    at: now,
    sha: shaOf(job.inputs[0]),
    ok: bad.length === 0,
    bytes: value.bytes,
    ms: value.ms,
    error:
      bad.length > 0
        ? bad.map((r) => `${r.ref}: ${r.message}`).join("; ") +
          (value.said === undefined ? "" : "\n" + value.said)
        : null,
    refs: value.refs,
  });
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  // What the other side refused stays refused: nothing goes until the next push here, or somebody asks.
  if (bad.length > 0) tellStopped(context, now, false);
}

/**
 * What the engine says (push.rs) when only a person can change it: a stranger can read the other side, and this
 * repository is private; or the other side refused the key (401), has no repository there that the key sees (404),
 * or says it moved or is archived; or the key isn't one for this push (403 from our own key door, which says it's githost). Not the
 * host's own 403, which is also how one turns away a caller it limits.
 */
const FOR_A_PERSON =
  /the remote is public|is private: it answered 3\d\d|the remote answered (?:(?:401|404|3\d\d) to|403 to (?:[^{]*\{"message":"githost: |.*\barchived\b))/;

/**
 * A mirror job refused (no report by its deadline, or the engine's failure): tried again later, unless only a person
 * can change what stopped it.
 */
function refused(
  context: Repo.Context,
  job: PacksSql.JobVal,
  reason: string,
  now: number,
): void {
  failed(
    context,
    shaOf(job.inputs[0]),
    reason,
    now,
    !FOR_A_PERSON.test(reason),
  );
}

export {
  MAX_TAGS,
  afterJob,
  resultOf,
  DELAY_MS,
  noteRefs,
  pushNow,
  put,
  refused,
  remoteOf,
  remove,
  RETRY_MS,
  start,
  swapMirror,
  TELL_AFTER_MS,
  view,
};
