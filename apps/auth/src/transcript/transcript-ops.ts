// The transcript aspect's ops. At an agent's own object.
//
// The session's runner appends by offset, so a retry repeats nothing: PUT asks where a part would
// start (no calls), POST puts its bytes in R2 under a key of their own (1) and records them, checked
// again after the put, since another append may have landed meanwhile; a loser's object goes to the
// gone list. A reader gets a page: the part holding `from`, read from R2 from there (1).
//
// Retention: a transcript is kept for good (githost#765), whatever became of its session's row, unless its
// program set a number of days, counted from its session's end, or a person deletes it. The keys of what
// goes, and of parts dropped past MAX_BYTES, are deleted from R2 after GONE_GRACE_MS by the
// transcript/retention message (one batched delete).
//
// Merging, on the actor queue: an append that leaves MERGE_AT small parts at a
// transcript's end marks it due, and queues the one transcript/merge message. A merge folds the
// run's parts (MERGE_PARTS at most) into one object: their bytes read from R2 (≤ MERGE_PARTS gets), the
// merged object put (1), then, in one transaction, their rows become its row and their keys go to
// the gone list in one row, deleted after GONE_GRACE_MS. A reader sees the same bytes at the same offsets
// before, during and after: the old objects outlive any read that found them. An append during a
// merge lands after its parts, and the swap touches only the parts it read. A large part (SMALL or
// more) is never merged: the run begins past it. One merge a message; the next is queued if any
// transcript is still due. So a transcript holds about bytes / SMALL parts however long its
// session runs (2,064 at the very most: see MAX_PARTS), and an append past MAX_PARTS is refused.
//
// How long is the goal repository's to say (`transcripts:`, `transcripts_days:` in its
// .githost/config), read once as the session starts (goal-repo-ops.ts keptDays) and kept with it
// (begin): a later change is for later sessions, and deletes nothing already kept. Off (0 days),
// every append is refused as closed, whatever the runner sends.
import { failureLine } from "@githost/lib/failure-line";
import type { R2ObjectBody, R2UploadedPart } from "@cloudflare/workers-types";
import * as ChainSince from "@githost/lib/chain-since";
import { HttpError } from "@githost/lib/http-error";
import { SNIFF_BYTES, sniffType } from "@githost/lib/image-type";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineOps from "../machine/machine-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as Session from "../session/session.ts";
import * as PermissionOps from "../question/permission-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptAnswers from "./transcript-answers.ts";
import * as TranscriptChanges from "./transcript-changes.ts";
import * as AnswersSql from "./transcript-answers-sql.ts";
import * as PicturesSql from "./transcript-pictures-sql.ts";
import * as TranscriptMoment from "./transcript-moment.ts";
import * as TranscriptSql from "./transcript-sql.ts";
import * as SubagentsSql from "./transcript-subagents-sql.ts";
import * as TranscriptTasks from "./transcript-tasks.ts";
import * as TasksSql from "./transcript-tasks-sql.ts";

const noSession = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-session",
    message: "No such session",
  });

const deleted = (): HttpError =>
  new HttpError({
    status: 410,
    type: "deleted",
    message: "This transcript was deleted for good",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** A new session's transcript is kept `days`: 0 none, null for good. In the start's transaction. */
function begin(
  context: Account.Context,
  session: string,
  days: number | null,
): void {
  if (days !== null)
    TranscriptSql.insertKept(
      context.sql,
      { accountId: context.entity.accountId, session },
      days,
    );
}

/** Where bytes cut from a longer text end whole: before a last character left unfinished. */
function charEnd(bytes: Uint8Array): number {
  let i = bytes.length;
  // Back over continuation bytes (10xxxxxx) to the last character's lead byte.
  let back = 0;
  while (
    back < 4 &&
    i - back - 1 >= 0 &&
    (bytes[i - back - 1]! & 0xc0) === 0x80
  )
    back++;
  const lead = i - back - 1;
  if (lead < 0) return i;
  const b = bytes[lead]!;
  const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
  return back + 1 >= need ? i : lead;
}

const NEWLINE = 10;

/** A byte offset from the query: a whole number, `fallback` when absent. */
function offsetOf(
  params: URLSearchParams,
  name: string,
  fallback: number | null,
): number {
  const text = params.get(name);
  if (text === null) {
    if (fallback === null) throw invalid(name + ": a byte offset");
    return fallback;
  }
  if (!/^\d{1,15}$/.test(text)) throw invalid(name + ": a byte offset");
  return Number(text);
}

/** PUT's body. */
function parseCheckBody(body: unknown): Session.TranscriptCheckBody {
  if (typeof body !== "object" || body === null)
    throw invalid("Expected an object");
  const start: unknown = Reflect.get(body, "start");
  const length: unknown = Reflect.get(body, "length");
  if (
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0
  )
    throw invalid("start, length: byte counts");
  return { start, length };
}

/**
 * A session the caller may append to, and on a person's machine what its person's yes covers, and
 * which yes that is (undefined for a runner's, which sends all of it).
 */
type Appending = {
  readonly row: Session.Val;
  /** What was said there before the yes may go too. */
  readonly earlier: boolean | undefined;
  /** The pictures looked at there may go too. */
  readonly pictures: boolean | undefined;
  /** What subagents started there do may go too. */
  readonly subagents: boolean | undefined;
  readonly yes: string | undefined;
};

/**
 * The session, when the caller may append to it: the runner that holds it (its runner claims name
 * the session's runner and owner), or the agent itself for its own session on a person's machine
 * (machinesSession). Otherwise why not.
 */
async function appendersSession(
  access: Account.ContextAccess,
  session: string,
): Promise<Appending | Session.TranscriptRefusal> {
  const { caller, context } = access;
  if (caller.kind === "claims" && AccountOps.isSelf(access))
    return await machinesSession(access, session);
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    return "no-session";
  const claims = caller.opened.claims;
  if (context.entity.type !== "Bot") return "no-session";
  const row = SessionSql.select(context.sql, {
    accountId: context.entity.accountId,
    id: session,
  });
  if (
    row === undefined ||
    row.runner !== claims.runner ||
    row.runnerOwnerId !== claims.owner
  )
    return "no-session";
  return {
    row,
    earlier: undefined,
    pictures: undefined,
    subagents: undefined,
    yes: undefined,
  };
}

/**
 * The agent itself appends to its own session on a person's machine (githost's plugin, which has no
 * runner), only while its person says that machine's transcripts go to githost (requirements §7):
 * otherwise `not-chosen`, and the plugin keeps them on the machine. The person's own object is asked
 * at every append (1 call, and 1 to see they're still in the organization that owns the agent), so
 * turning it off, or leaving, stops the next one. A runner's session is never the agent's
 * to append to: its runner holds it. With the yes comes whether what was said before it may go too:
 * the plugin sends from where it first hears the yes unless so (githost/githost#479).
 */
async function machinesSession(
  access: Account.ContextAccess,
  session: string,
): Promise<Appending | Session.TranscriptRefusal> {
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") return "no-session";
  const ref = { accountId: agent.accountId, id: session };
  const row = SessionSql.select(context.sql, ref);
  if (row === undefined || !Machine.onMachine(row.runner)) return "no-session";
  const on = MachineSql.selectSessionMachine(
    context.sql,
    ref.accountId,
    session,
  );
  if (on === undefined) return "not-chosen";
  const answer = await MachineOps.askPerson(access, agent, on.askedId, {
    id: on.machineId,
    name: on.name,
  });
  if (answer.answer !== "githost") {
    // What stays there now is their choice, not an old plugin's doing: the page stops asking for an update.
    MachineSql.setPluginOld(context.sql, ref.accountId, session, false);
    return "not-chosen";
  }
  // After the await: the session as it stands now.
  const kept = SessionSql.select(context.sql, ref);
  return kept === undefined
    ? "no-session"
    : {
        row: kept,
        earlier: answer.earlier,
        pictures: answer.pictures,
        subagents: answer.subagents,
        yes: answer.yes,
      };
}

/**
 * Whether a session's transcript can go on (githost#315): one deleted, closed with its last piece, or
 * past its days since the session ended (let go, or about to be) can't, and its conversation begins a
 * new session. One with nothing sent yet has no row, and goes on.
 */
function goesOn(
  context: Account.Context,
  session: { readonly id: string; readonly endedAt: number | null },
  now: number,
): boolean {
  const t = TranscriptSql.select(context.sql, {
    accountId: context.entity.accountId,
    session: session.id,
  });
  if (t !== undefined && (t.deletedAt !== null || t.finalAt !== null))
    return false;
  const days = t?.keepDays ?? 0;
  return (
    session.endedAt === null ||
    days === 0 ||
    now - session.endedAt < days * Transcript.DAY_MS
  );
}

/**
 * May a part go now: the check, and a runner's closed a day after its session ended. A machine's
 * closed one takes what it kept there while its person's answer sends earlier conversations too.
 */
function checkAt(
  appending: Appending,
  t: Transcript.Val,
  start: number,
  length: number,
  now: number,
): Session.TranscriptCheck {
  const session = appending.row;
  const c = Transcript.check(t, start, length, appending.earlier === true);
  if (!("ok" in c)) return c;
  // A session on a person's machine stays open until its plugin sends the last piece: what waits
  // there for the person's answer goes up whenever they say yes (requirements §7).
  if (
    session.endedAt !== null &&
    !Machine.onMachine(session.runner) &&
    now - session.endedAt > Transcript.OPEN_AFTER_END_MS
  )
    return { refused: "closed" };
  return c;
}

function transcriptOf(
  context: Account.Context,
  session: string,
): Transcript.Val {
  const ref = { accountId: context.entity.accountId, session };
  return TranscriptSql.select(context.sql, ref) ?? Transcript.emptyOf(ref);
}

/** Who deleted a session's transcript for good, and when; null where nobody did. */
function deletionOf(
  context: Account.Context,
  session: string,
): { readonly at: number; readonly by: number } | null {
  return (
    TranscriptSql.selectDeletion(context.sql, {
      accountId: context.entity.accountId,
      session,
    }) ?? null
  );
}

/**
 * PUT /transcripts/:session: where would a part of `length` bytes at `start` stand? No subrequests
 * for a runner, at most 2 for a session on a person's machine (its person's answer);
 * a transcript at MAX_PARTS has its merge run armed (queued) on the way.
 */
async function checkTranscript(
  access: Account.ContextAccess,
  session: string,
  body: Session.TranscriptCheckBody,
  now: number,
): Promise<Session.TranscriptCheck> {
  const appending = await appendersSession(access, session);
  if (typeof appending === "string") return { refused: appending };
  const t = transcriptOf(access.context, session);
  armIfFull(access.context, t);
  const c = checkAt(appending, t, body.start, body.length, now);
  return "ok" in c && appending.earlier !== undefined
    ? {
        ok: true,
        earlier: appending.earlier,
        pictures: appending.pictures,
        subagents: appending.subagents,
        yes: appending.yes,
      }
    : c;
}

/**
 * When the first line of a transcript that has a time was written, as Claude Code stamps each. Older
 * than its session, the conversation was copied from an earlier one, which no id says.
 */
function firstTimeIn(bytes: ArrayBuffer): number | undefined {
  const text = new TextDecoder().decode(bytes);
  const at = Date.parse(
    /"timestamp":\s*"(\d{4}-\d\d-\d\dT[^"]{1,20})"/.exec(text)?.[1] ?? "",
  );
  return Number.isNaN(at) ? undefined : at;
}

/** When the newest line kept of a session's transcript was written; undefined where that isn't known. */
const lastSaidAt = (
  context: Account.Context,
  session: string,
): number | undefined =>
  TranscriptSql.selectLastSaid(context.sql, {
    accountId: context.entity.accountId,
    session,
  });

/** How much of an append's end is read for when its newest line was written. */
const LAST_SAID_BYTES = 64 * 1024;

/** When the newest line of these bytes with a time was written, by the clock where it was. */
function lastTimeIn(bytes: ArrayBuffer): number | undefined {
  const end = new TextDecoder().decode(
    new Uint8Array(bytes).subarray(-LAST_SAID_BYTES),
  );
  const last = [
    ...end.matchAll(/"timestamp":\s*"(\d{4}-\d\d-\d\dT[^"]{1,20})"/g),
  ].at(-1)?.[1];
  const at = Date.parse(last ?? "");
  return Number.isNaN(at) ? undefined : at;
}

/**
 * POST /transcripts/:session?start=&final=: append a part (its bytes the body; none for a bare
 * close). Checked, put in R2 (1), then recorded under the check again.
 */
async function appendTranscript(
  access: Account.ContextAccess,
  session: string,
  params: URLSearchParams,
  bytes: ArrayBuffer,
  now: number,
): Promise<Session.TranscriptAppended> {
  const start = offsetOf(params, "start", null);
  const final = params.get("final") === "true";
  const { context } = access;
  const appending = await appendersSession(access, session);
  if (typeof appending === "string") return { refused: appending };
  const { row } = appending;
  const length = bytes.byteLength;
  // Its text was read before it was sent, and the yes it names stands now, so that yes stood while it
  // was said. Under another, or none, a no may have come between that nobody told the plugin of.
  if (Machine.onMachine(row.runner) && length > 0) {
    const named = params.get("yes");
    // Every plugin that knows of yeses names one: text without it is from an older one.
    MachineSql.setPluginOld(
      context.sql,
      row.accountId,
      session,
      named === null,
    );
    if (appending.yes === undefined || named !== appending.yes)
      return { refused: "changed" };
  }
  const before = transcriptOf(context, session);
  armIfFull(context, before);
  const first = checkAt(appending, before, start, length, now);
  if (!("ok" in first)) return first;
  const ref = { accountId: context.entity.accountId, session };
  const objectKey = Transcript.partKey(ref, start, crypto.randomUUID());
  const saidAt = length > 0 ? lastTimeIn(bytes) : undefined;
  // Only the conversation in it is stored, its credentials written over (transcript-leaks.ts).
  const scanned =
    length > 0
      ? await TranscriptLeaks.scanAppend(
          access,
          ref,
          start,
          new Uint8Array(bytes),
        )
      : null;
  if (scanned !== null)
    await context.env.transcripts.put(objectKey, scanned.stored, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  // After the put: what the record holds now decides.
  return context.storage.transactionSync(() => {
    const again = checkAt(
      appending,
      transcriptOf(context, session),
      start,
      length,
      Date.now(),
    );
    if (!("ok" in again)) {
      if (length > 0)
        TranscriptSql.markGone(
          context.sql,
          ref.accountId,
          objectKey,
          now + Transcript.GONE_GRACE_MS,
        );
      scheduleGone(context);
      return again;
    }
    const keptBack =
      scanned === null
        ? undefined
        : TranscriptAnswers.keptBackBy(
            context.sql,
            ref,
            start,
            scanned.stored,
            now,
          );
    const said = TranscriptSql.selectLastWords(context.sql, ref);
    const dropped = TranscriptSql.appendPart(
      context.sql,
      ref,
      { start, length, objectKey },
      final,
      now,
      scanned?.tail,
      saidAt === undefined ? undefined : Math.min(saidAt, now),
      scanned === null
        ? said
        : TranscriptAnswers.lastSaidIn(said, start, scanned.stored, now),
    );
    if (dropped > 0) scheduleGone(context);
    if (keptBack !== undefined)
      TranscriptSql.setKeptBack(context.sql, ref, keptBack);
    if (scanned !== null) {
      TranscriptAnswers.note(context.sql, ref, start, scanned.stored);
      TranscriptTasks.note(context.sql, ref, scanned.stored, now);
    }
    const oldest = start === 0 ? firstTimeIn(bytes) : undefined;
    if (oldest !== undefined)
      SessionSql.beganBy(
        context.sql,
        { accountId: ref.accountId, id: session },
        oldest,
      );
    // A runner's turn with nothing heard from its plugin since the session came up: its plugin
    // couldn't reach githost (#470). The row is read again only when what was read before the
    // awaits says so, since the plugin may have reported meanwhile.
    if (
      length > 0 &&
      !Machine.onMachine(row.runner) &&
      row.unheardAt === null &&
      !SessionOps.heardSinceUp(row)
    ) {
      const live = SessionSql.select(context.sql, {
        accountId: ref.accountId,
        id: session,
      });
      if (live !== undefined) SessionOps.turnUnheard(context, live, now);
    }
    const t = transcriptOf(context, session);
    if (length > 0) noteRun(context, t);
    return { bytes: t.bytes, final: t.finalAt !== null };
  });
}

/** Whose computer the session ran on, a past one's too; undefined for a runner's. */
function askedOf(
  context: Account.Context,
  session: string,
): number | undefined {
  const { accountId } = context.entity;
  return (
    MachineSql.selectSessionMachine(context.sql, accountId, session)?.askedId ??
    SessionSql.selectPastAsked(context.sql, { accountId, id: session })
  );
}

/**
 * Who may read its transcripts: the agent itself, its person owner, or its chain (still a member,
 * 1), and no one else: not a site administrator, not an organization's owner outside the
 * chain, and never because a repository is public (requirements.md, "Every mechanism"). Anyone else
 * is answered as if there were no such session, the same 404. Only a full credential reads one (a
 * session, or a full-access token): a fine-grained token names repositories and permissions, and
 * none of them is an agent's transcript. Whoever came to be above it since it was made (they adopted
 * it, or were handed it) reads the sessions started from then on, and one from before as if there were
 * none. One that goes on with a conversation from before counts as from before: its transcript may
 * hold what was said then, or a summary of it.
 * The one exception is the person asked about this session's computer (its SessionMachine row's
 * askedId, or its SessionPast's), with a full credential, for an organization's agent only and while they're still a member
 * of it (1): they read this session only, whatever the adoption (it came off their own computer). A
 * person's agent has no such exception: its owner is the one asked, and nobody else reads it by that.
 */
async function requireReader(
  access: Account.ContextAccess,
  session: string,
): Promise<void> {
  const { context } = access;
  const { accountId, type } = context.entity;
  const principal = AccountOps.principalOf(access);
  if (type !== "Bot" || principal?.token !== null) throw noSession();
  const own = AccountOps.isSelf(access) || AccountOps.isPersonOwner(access);
  const from = SessionSql.selectFrom(context.sql, { accountId, id: session });
  const chain = AgentsSql.selectTree(context.sql, accountId)?.chain ?? [];
  // An organization's agent: its chain ends in the person who made it, who isn't its owner. No tree
  // row (no chain) is never one.
  const orgOwned = chain.length > 0 && chain.at(-1) !== context.entity.ownerId;
  if (
    !own &&
    orgOwned &&
    principal.kind === "user" &&
    askedOf(context, session) === principal.id
  ) {
    const { member } = await AccountOps.orgStandingOf(
      access,
      context.entity.ownerId,
      principal.id,
    );
    if (!member || from === undefined) throw noSession();
    return;
  }
  if (!own && !(await AccountOps.isChainMember(access, chain)))
    throw noSession();
  if (from === undefined || !readsFrom(access, chain, from)) throw noSession();
}

/**
 * Whether the caller reads a conversation of its that holds something from `from` on: the agent itself, its person
 * owner, or an account in its chain since before then, with a full credential. Who's in its chain is still a member
 * is the caller's to settle. What else says some of a conversation's words asks this too.
 */
function readsFrom(
  access: Account.ContextAccess,
  chain: readonly number[],
  from: number,
): boolean {
  const principal = AccountOps.principalOf(access);
  if (principal?.token !== null) return false;
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access))
    return true;
  const { sql, entity } = access.context;
  return (
    chain.includes(principal.id) &&
    from >=
      ChainSince.sinceOf(
        AgentsSql.selectSince(sql, entity.accountId),
        principal.id,
      )
  );
}

/**
 * DELETE /transcripts/:session: deleted for good, by a person who answers for the session (requirements
 * §7): the one the agent answers to, for sessions since they took it on, and the one whose computer this
 * session ran on; in an organization, only while a member. Not the agent itself, nor another agent of
 * its chain, nor an organization's owners. Those are the people requireReader lets read it, so it's
 * asked; should reading ever open to more people, deleting doesn't, and needs a check of its own. Its reads are 410 from now, what comes later is
 * refused `deleted`, and its bytes (parts and whole) go from R2 at the next retention pass, a grace
 * after. Anyone else: 404, as for a session they can't see.
 */
async function deleteTranscript(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<void> {
  await requireReader(access, session);
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  // requireReader settled a full credential; deleting for good is a person's alone.
  if (principal?.kind !== "user") throw noSession();
  const ref = { accountId: context.entity.accountId, session };
  context.storage.transactionSync(() => {
    TranscriptSql.markDeleted(
      context.sql,
      ref,
      principal.id,
      now,
      now + Transcript.GONE_GRACE_MS,
    );
    TasksSql.dropAll(context.sql, ref);
    PermissionOps.deletedWith(context, session, now);
    scheduleAfterChange(context);
  });
}

/** What goes beside a conversation is taken while the conversation is kept, until a day after its session ended. */
function stillTaken(
  t: Transcript.Val,
  endedAt: number | null,
  now: number,
): boolean {
  return (
    t.keepDays !== 0 &&
    (endedAt === null || now - endedAt <= Transcript.OPEN_AFTER_END_MS)
  );
}

/**
 * PUT /transcripts/:session/changes: what the session's agent has changed and not pushed, from whoever
 * may append its transcript, replaced whole. Refused as an append is where the conversation isn't kept,
 * was deleted, or its session ended over a day ago. Its last piece doesn't close this: what a stop left
 * behind is looked at after it.
 */
async function putChanges(
  access: Account.ContextAccess,
  session: string,
  body: unknown,
  now: number,
): Promise<Session.ChangesTaken> {
  const clones = TranscriptChanges.parseChanges(body);
  const appending = await appendersSession(access, session);
  if (typeof appending === "string") return { refused: appending };
  const { context } = access;
  const t = transcriptOf(context, session);
  if (t.deletedAt !== null) return { refused: "deleted" };
  const { endedAt } = appending.row;
  if (!stillTaken(t, endedAt, now)) return { refused: "closed" };
  context.storage.transactionSync(() => {
    TranscriptSql.putChanges(
      context.sql,
      { accountId: context.entity.accountId, session },
      JSON.stringify(clones),
      now,
    );
  });
  return { at: now };
}

/** GET /transcripts/:session/changes: the same, to whoever may read the transcript. */
async function readChanges(
  access: Account.ContextAccess,
  session: string,
): Promise<Session.Changes> {
  await requireReader(access, session);
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  if (transcriptOf(context, session).deletedAt !== null) throw deleted();
  const held = TranscriptSql.selectChanges(context.sql, ref);
  if (held === undefined) return { at: null, clones: [] };
  // Written by putChanges alone, from what parseChanges let through.
  const clones: unknown = JSON.parse(held.changes);
  return { at: held.at, clones: TranscriptChanges.parseChanges({ clones }) };
}

const lowerHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/**
 * PUT /transcripts/:session/pictures/:sha256: a picture the agent looked at (githost/githost#764), from
 * its session's runner, before the line that names it. The same one again changes only when it was last
 * looked at. Past MAX_PICTURES the agent's oldest goes. A session on a person's own computer sends its
 * own, only while its person's yes covers pictures, and naming that yes.
 */
async function putPicture(
  access: Account.ContextAccess,
  session: string,
  sha256: string,
  bytes: ArrayBuffer,
  yes: string | undefined,
  now: number,
): Promise<Session.PictureTaken> {
  const appending = await appendersSession(access, session);
  if (typeof appending === "string") return { refused: appending };
  const { row } = appending;
  if (Machine.onMachine(row.runner)) {
    if (appending.pictures !== true) return { refused: "not-chosen" };
    // Sent under a yes they've since taken back, pictures included (githost/githost#657).
    if (yes === undefined || yes !== appending.yes)
      return { refused: "changed" };
  }
  const { context } = access;
  const type = sniffType(
    new Uint8Array(bytes, 0, Math.min(bytes.byteLength, SNIFF_BYTES)),
  );
  if (type === undefined) return { refused: "not-a-picture" };
  if (lowerHex(await crypto.subtle.digest("SHA-256", bytes)) !== sha256)
    throw new HttpError({
      status: 422,
      type: "changed",
      message: "The bytes aren't the ones the address names",
    });
  const ref = { accountId: context.entity.accountId, session };
  const refusal = (): Session.PictureTaken | undefined => {
    const t = transcriptOf(context, session);
    if (t.deletedAt !== null) return { refused: "deleted" };
    return stillTaken(t, row.endedAt, now) ? undefined : { refused: "closed" };
  };
  const refused = refusal();
  if (refused !== undefined) return refused;
  if (PicturesSql.seeAgain(context.sql, ref, sha256, now))
    return { kept: true };
  const objectKey = Transcript.pictureKey(ref, sha256, crypto.randomUUID());
  await context.env.transcripts.put(objectKey, bytes, {
    httpMetadata: { contentType: type },
  });
  // After the put: what the record holds now decides.
  return context.storage.transactionSync((): Session.PictureTaken => {
    const after = now + Transcript.GONE_GRACE_MS;
    const since = refusal();
    if (
      since !== undefined ||
      PicturesSql.seeAgain(context.sql, ref, sha256, now)
    ) {
      PicturesSql.letGo(context.sql, ref.accountId, objectKey, after);
      scheduleGone(context);
      return since ?? { kept: true };
    }
    PicturesSql.insert(
      context.sql,
      ref,
      sha256,
      { objectKey, type, bytes: bytes.byteLength },
      now,
      Transcript.MAX_PICTURES,
      after,
    );
    // It may have made the row of a session that has ended, which goes when its days pass.
    if (row.endedAt === null) scheduleGone(context);
    else scheduleAfterChange(context);
    return { kept: true };
  });
}

/** GET /transcripts/:session/pictures/:sha256: one of them, to whoever may read the transcript. */
async function readPicture(
  access: Account.ContextAccess,
  session: string,
  sha256: string,
): Promise<{
  readonly picture: PicturesSql.Picture;
  readonly body: R2ObjectBody["body"];
}> {
  await requireReader(access, session);
  const { context } = access;
  if (transcriptOf(context, session).deletedAt !== null) throw deleted();
  const ref = { accountId: context.entity.accountId, session };
  const picture = PicturesSql.select(context.sql, ref, sha256);
  const object =
    picture === undefined
      ? null
      : await context.env.transcripts.get(picture.objectKey);
  if (picture === undefined || object === null)
    throw new HttpError({
      status: 404,
      type: "no-picture",
      message: "That picture isn't kept",
    });
  return { picture, body: object.body };
}

/** `yet`: it may still come, as its session is running and has room for it. */
const noSubagent = (yet = false): HttpError =>
  new HttpError({
    status: 404,
    type: yet ? Session.SUBAGENT_NOT_YET : Session.SUBAGENT_NOT_KEPT,
    message: yet
      ? "What that subagent did comes once it has finished"
      : "What that subagent did isn't kept",
  });

/** `yours`: the reader is the person whose yes it is. */
const notChosen = (yours: boolean): HttpError =>
  new HttpError({
    status: 404,
    type: yours ? Session.SUBAGENT_YOURS : Session.SUBAGENT_NOT_CHOSEN,
    message:
      "What that subagent did stayed on the computer it ran on, as its person hasn't said it may come to githost",
  });

/**
 * PUT /transcripts/:session/subagents/:call: what a subagent did (githost/githost#612), from its session's
 * runner, in place of what was there under the call that started it. What's stored of it is what's
 * stored of the session's own conversation (transcript-leaks.ts). A session on a person's own computer
 * sends its own, only while its person's yes covers subagents, and naming that yes.
 */
async function putSubagent(
  access: Account.ContextAccess,
  session: string,
  callId: string,
  state: Session.SubagentState,
  bytes: Uint8Array,
  yes: string | undefined,
  now: number,
): Promise<Session.SubagentTaken> {
  const appending = await appendersSession(access, session);
  if (typeof appending === "string") return { refused: appending };
  const { row } = appending;
  if (Machine.onMachine(row.runner)) {
    if (appending.subagents !== true) return { refused: "not-chosen" };
    // Sent under a yes they've since taken back, subagents included (githost/githost#657).
    if (yes === undefined || yes !== appending.yes)
      return { refused: "changed" };
  }
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  const refusal = (): Session.SubagentTaken | undefined => {
    const t = transcriptOf(context, session);
    if (t.deletedAt !== null) return { refused: "deleted" };
    if (!stillTaken(t, row.endedAt, now)) return { refused: "closed" };
    return SubagentsSql.select(context.sql, ref, callId) === undefined &&
      SubagentsSql.count(context.sql, ref) >= Transcript.MAX_SUBAGENTS
      ? { refused: "full" }
      : undefined;
  };
  // It's sent once it has ended, whether or not it's kept.
  TasksSql.drop(context.sql, ref, callId);
  const refused = refusal();
  if (refused !== undefined) return refused;
  const stored = await TranscriptLeaks.scanSubagent(access, ref, bytes);
  const objectKey = Transcript.subagentKey(ref, crypto.randomUUID());
  await context.env.transcripts.put(objectKey, stored, {
    httpMetadata: { contentType: "application/x-ndjson" },
  });
  // After the put: what the record holds now decides.
  return context.storage.transactionSync((): Session.SubagentTaken => {
    const after = now + Transcript.GONE_GRACE_MS;
    const since = refusal();
    const old = SubagentsSql.select(context.sql, ref, callId);
    const goes = since === undefined ? old?.objectKey : objectKey;
    if (goes !== undefined)
      TranscriptSql.markGone(context.sql, ref.accountId, goes, after);
    if (since === undefined)
      SubagentsSql.put(
        context.sql,
        ref,
        callId,
        { objectKey, state, bytes: stored.byteLength },
        now,
      );
    // It may have made the row of a session that has ended, which goes when its days pass.
    if (row.endedAt === null) scheduleGone(context);
    else scheduleAfterChange(context);
    return since ?? { kept: true };
  });
}

/** GET /transcripts/:session/subagents/:call: one of them, to whoever may read the transcript. */
async function readSubagent(
  access: Account.ContextAccess,
  session: string,
  callId: string,
): Promise<{
  readonly subagent: SubagentsSql.Subagent;
  readonly body: R2ObjectBody["body"];
}> {
  await requireReader(access, session);
  const { context } = access;
  if (transcriptOf(context, session).deletedAt !== null) throw deleted();
  const ref = { accountId: context.entity.accountId, session };
  const subagent = SubagentsSql.select(context.sql, ref, callId);
  const object =
    subagent === undefined
      ? null
      : await context.env.transcripts.get(subagent.objectKey);
  if (subagent === undefined) {
    const row = SessionSql.select(context.sql, {
      accountId: ref.accountId,
      id: session,
    });
    // A person's own computer sends none unless they've said so (githost/githost#612).
    if (
      MachineSql.selectSubagentsGo(context.sql, ref.accountId, session) ===
      false
    )
      throw notChosen(
        AccountOps.principalOf(access)?.id === askedOf(context, session),
      );
    // As its session sleeps or ends, its runner, or the plugin there, sends what there is: what isn't here then
    // isn't coming.
    throw noSubagent(
      row?.state === "running" &&
        SubagentsSql.count(context.sql, ref) < Transcript.MAX_SUBAGENTS,
    );
  }
  if (object === null) throw noSubagent();
  return { subagent, body: object.body };
}

interface Piece extends Omit<Span, "afterGone"> {
  readonly gone: boolean;
}

/** Bytes of a transcript, and where they really lie: a page's, or none where they're gone. */
interface Span {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
  /** What came just before is gone from R2, so no page before this one has its first line. */
  readonly afterGone: boolean;
}

/**
 * The kept bytes from `from` up to `to`, however many pieces they're in: at most `most` of them, read side by
 * side. Past that, or at a piece that's gone, they stop short at the end that's furthest from where the reader
 * asked: `back`, they still reach `to`, else they still start at `from`. A piece gone from R2 at that very place is
 * passed over: nothing, from its one end to the other.
 */
async function bytesIn(
  context: Account.Context,
  ref: Transcript.Ref,
  from: number,
  to: number,
  back: boolean,
  most: number = Transcript.PAGE_PARTS,
): Promise<Span> {
  const parts = back
    ? TranscriptSql.selectPartsBack(context.sql, ref, from, to, most)
    : TranscriptSql.selectPartsIn(context.sql, ref, from, to, most);
  const read = await Promise.all(
    parts.map(async (part): Promise<Piece> => {
      const start = Math.max(from, part.start);
      const end = Math.min(to, part.start + part.length);
      const object = await context.env.transcripts.get(part.objectKey, {
        range: { offset: start - part.start, length: end - start },
      });
      // Gone from R2 under a read (its grace passed): skipped, as if dropped, and said.
      if (object === null)
        console.error(
          "transcript/read: " +
            part.objectKey +
            " is missing from R2; bytes " +
            String(start) +
            " to " +
            String(end) +
            " are skipped",
        );
      const bytes =
        object === null
          ? new Uint8Array()
          : new Uint8Array(await object.arrayBuffer());
      return { start, end, bytes, gone: object === null };
    }),
  );
  const [first] = read;
  if (first === undefined) {
    const none = back ? to : from;
    return {
      start: none,
      end: none,
      bytes: new Uint8Array(),
      afterGone: false,
    };
  }
  if (first.gone) return { ...first, afterGone: false };
  const held: Piece[] = [];
  for (const r of read) {
    const last = held.at(-1);
    if (
      r.gone ||
      (last !== undefined &&
        (back ? r.end !== last.start : r.start !== last.end))
    )
      break;
    held.push(r);
  }
  if (back) held.reverse();
  const start = held[0]?.start ?? first.start;
  const end = held.at(-1)?.end ?? first.end;
  const bytes = new Uint8Array(end - start);
  for (const h of held) bytes.set(h.bytes, h.start - start);
  return {
    start,
    end,
    bytes,
    afterGone: back && read[held.length]?.gone === true,
  };
}

/**
 * GET /transcripts/:session?from=: a page, what's kept from there on, at most PAGE_BYTES of it, whatever pieces it's
 * in (PAGE_PARTS). Before what's still kept, from the first kept byte; at the end, empty. `latest=1` in its place: from
 * the first whole line in the last PAGE_BYTES to the end, so a reader reaches the newest words of a long one in one
 * read. `before=`: the same back from that byte, and up to it, so they read back from there a page at a time. In more
 * pieces than that, a page back starts later, and never ends sooner.
 * `at=`: from a line at or a little before that moment (transcript-moment.ts, READS at most, which come out of the page's), to read on from there.
 */
async function readTranscript(
  access: Account.ContextAccess,
  session: string,
  params: URLSearchParams,
): Promise<Session.TranscriptPage> {
  await requireReader(access, session);
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  const t = transcriptOf(context, session);
  if (t.deletedAt !== null) throw deleted();
  const said = {
    final: t.finalAt !== null,
    pluginOld: MachineSql.selectPluginOld(context.sql, ref.accountId, session),
  };
  // Read back from here, not on from `from`.
  const back =
    params.get("latest") === "1"
      ? t.bytes
      : params.has("before")
        ? Math.min(offsetOf(params, "before", null), t.bytes)
        : null;
  if (back !== null) {
    // Asked for what came before the first kept byte, there's nothing: it goes on from that byte.
    if (back <= t.keptFrom)
      return {
        from: t.keptFrom,
        text: "",
        next: t.keptFrom < t.bytes ? t.keptFrom : null,
        before: null,
        ...said,
      };
    const { start, end, bytes, afterGone } = await bytesIn(
      context,
      ref,
      Math.max(back - Transcript.PAGE_BYTES, t.keptFrom),
      back,
      true,
    );
    // It starts anywhere in a line: what's left of that one is dropped, all of this read when the line runs past it.
    // The first kept byte starts one already, and after a piece that's gone, no page before this has the rest of it.
    const newline = bytes.indexOf(NEWLINE);
    const skip =
      start === t.keptFrom || afterGone
        ? 0
        : newline === -1
          ? bytes.length
          : newline + 1;
    const text = new TextDecoder().decode(bytes.subarray(skip));
    // All of it one line's end, or gone: before it is where this read began, or it would be asked for again.
    const before = text === "" ? start : start + skip;
    return {
      from: text === "" ? end : start + skip,
      text,
      next: end < t.bytes ? end : null,
      before: before > t.keptFrom ? before : null,
      ...said,
    };
  }
  const moment = params.has("at")
    ? await TranscriptMoment.byteAt(
        context.sql,
        context.env.transcripts,
        t,
        offsetOf(params, "at", null),
      )
    : { from: offsetOf(params, "from", 0), reads: 0 };
  const from = Math.max(moment.from, t.keptFrom);
  const limit = Math.max(
    1,
    Math.min(
      offsetOf(params, "limit", Transcript.PAGE_BYTES),
      Transcript.PAGE_BYTES,
    ),
  );
  const { start, end, bytes } = await bytesIn(
    context,
    ref,
    from,
    Math.min(from + limit, t.bytes),
    false,
    // What's left of a page's reads: one at least (READS).
    Transcript.PAGE_PARTS - moment.reads,
  );
  // A cut inside a piece ends before a character, never inside one.
  const kept = end < t.bytes ? charEnd(bytes) : bytes.length;
  const next = bytes.length === 0 ? end : start + kept;
  return {
    from: start,
    text: new TextDecoder().decode(bytes.subarray(0, kept)),
    next: next < t.bytes ? next : null,
    before: start > t.keptFrom ? start : null,
    ...said,
  };
}

/** GET /answers's `of`: at most MAX_ANSWERS with `last` counted, each once. */
function parseAsks(params: URLSearchParams): readonly Session.AnswerAsk[] {
  const asked = params.get("of") ?? "";
  const last = params.has("last");
  if (asked === "" && last) return [];
  const most = Session.MAX_ANSWERS - (last ? 1 : 0);
  const of = [...new Set(asked.split(","))];
  if (of.length > most) throw invalid("of: at most " + String(most));
  return of.map((o) => {
    const [, session, delivery] =
      /^([\w-]{1,64})\.([0-9a-f]{8})$/.exec(o) ?? [];
    if (session === undefined || delivery === undefined)
      throw invalid("of: <session>.<delivery>, separated by commas");
    return { session, delivery };
  });
}

/** GET /answers's `last`: the session whose last words are asked for; undefined for none. */
function parseLast(params: URLSearchParams): string | undefined {
  const last = params.get("last");
  if (last === null) return undefined;
  if (!/^[\w-]{1,64}$/.test(last)) throw invalid("last: a session");
  return last;
}

/** A turn is said to be over by one clock, and its last line is stamped by another. */
const TURN_CLOCKS_MS = 2 * 60_000;

/**
 * The last thing the agent said in a session about its work: undefined for nothing here, or where it may since have said more that
 * isn't: that stayed on its computer, in a window whose person stopped sharing, or on one that went offline before it
 * sent the end of a turn. So the conversation here has to reach to when its last turn began or ended. One R2 read.
 */
async function lastWords(
  context: Account.Context,
  session: string,
): Promise<Session.LastWords | undefined> {
  const { sql, env, entity } = context;
  const ref = { accountId: entity.accountId, session };
  const { words: place, remindedAt } = TranscriptSql.selectLastWords(sql, ref);
  if (place === undefined) return undefined;
  const { keptBack, lastSaidAt } = TranscriptSql.selectKeptBack(sql, ref);
  if (
    keptBack !== undefined &&
    (keptBack.to === null || place.at < keptBack.to)
  )
    return undefined;
  const doing = SessionSql.select(sql, {
    accountId: entity.accountId,
    id: session,
  })?.doing;
  if (
    doing === undefined ||
    doing === null ||
    lastSaidAt === undefined ||
    lastSaidAt < doing.activitySince - TURN_CLOCKS_MS
  )
    return undefined;
  const said = await TranscriptAnswers.saidAt(
    sql,
    env.transcripts,
    transcriptOf(context, session),
    place,
  );
  return said === undefined
    ? undefined
    : {
        session,
        ...TranscriptAnswers.endsOf(said),
        at: place.at,
        from: place.start,
        ...(remindedAt === undefined ? {} : { remindedAt }),
      };
}

/** Those of an answer's pictures that are still kept; undefined for none. Their bytes are read by requireReader's rule again. */
function picturesKept(
  sql: Account.Context["sql"],
  ref: Transcript.Ref,
  pictures: AnswersSql.Pictures | null,
): Session.AnswerPictures | undefined {
  if (pictures === null) return undefined;
  const newest = pictures.newest.filter(
    (p) => PicturesSql.select(sql, ref, p.id) !== undefined,
  );
  if (newest.length === 0) return undefined;
  const all = newest.length === pictures.newest.length;
  return { newest, more: all ? pictures.count - newest.length : 0 };
}

/**
 * GET /answers?of=&last=: what the agent answered to messages people sent it (transcript-answers.ts), read from the
 * transcripts of the sessions that took them in, by whoever may read each: requireReader for each session, whose
 * one call is the same for all of them. One that can't be read, or isn't kept, is left out, so nothing says it's
 * there. One in a conversation that has stayed on its computer says from when to when. Two R2 reads for each message at most.
 * With `last`, the last thing it said in that session, by the same rule.
 */
async function readAnswers(
  access: Account.ContextAccess,
  params: URLSearchParams,
  now: number,
): Promise<Session.Answers> {
  const asks = parseAsks(params);
  const last = parseLast(params);
  const { context } = access;
  const { sql, env } = context;
  const { accountId } = context.entity;
  const readable = new Set<string>();
  for (const session of new Set([
    ...asks.map((a) => a.session),
    ...(last === undefined ? [] : [last]),
  ]))
    try {
      await requireReader(access, session);
      readable.add(session);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
  const answers = await Promise.all(
    asks.map(async (ask): Promise<readonly Session.AnswerView[]> => {
      if (!readable.has(ask.session)) return [];
      const ref = { accountId, session: ask.session };
      const t = transcriptOf(context, ask.session);
      const noted = AnswersSql.select(sql, ref, ask.delivery);
      if (t.deletedAt !== null) return [];
      const stage = () =>
        SessionOps.turnStage(context, { accountId, id: ask.session }, now);
      if (noted === undefined) {
        // It may have been read where the conversation stays on its computer: whoever asks knows when it was.
        const { keptBack } = TranscriptSql.selectKeptBack(sql, ref);
        return keptBack === undefined
          ? []
          : [{ ...ask, over: stage() === "over", keptBackIn: keptBack }];
      }
      const turn = noted.open ? stage() : "over";
      const wordsAt = async (place: AnswersSql.Place | null) =>
        place === null
          ? null
          : await TranscriptAnswers.wordsAt(sql, env.transcripts, t, place);
      const { first, last } = noted;
      const [firstWords, lastWords] = await Promise.all([
        wordsAt(first),
        wordsAt(
          turn !== "working" && last?.start !== first?.start ? last : null,
        ),
      ]);
      // Said, and gone since: that isn't having said nothing.
      if (firstWords === undefined || lastWords === undefined) return [];
      const pictures =
        turn === "working" || last === null
          ? undefined
          : picturesKept(sql, ref, noted.pictures);
      return [
        {
          ...ask,
          ...(firstWords === null ? {} : { first: firstWords }),
          ...(lastWords === null ? {} : { last: lastWords }),
          ...(pictures === undefined ? {} : { pictures }),
          over: turn === "over",
          ...(noted.keptBack ? { keptBack: true } : {}),
        },
      ];
    }),
  );
  const words =
    last === undefined || !readable.has(last)
      ? undefined
      : await lastWords(context, last);
  return {
    answers: answers.flat(),
    ...(words === undefined ? {} : { last: words }),
  };
}

// ---- Retention

/**
 * Have the retention pass run when it's next due (not before `notBefore`), for a change to when a
 * transcript goes or to the gone list. Call it in the transaction of the change.
 */
function scheduleAfterChange(
  context: Account.Context,
  notBefore = 0,
  failing?: true,
): void {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const due = [
    TranscriptSql.nextGone(sql, accountId),
    TranscriptSql.nextExpiry(sql, accountId),
  ].filter((t): t is number => t !== null);
  if (due.length > 0)
    schedulePass(context, Math.max(Math.min(...due), notBefore), failing);
}

/**
 * The session ended at `endedAt`, so its transcript goes its days after, if its program set any. In the
 * transaction of the end.
 */
function sessionEnded(
  context: Account.Context,
  session: string,
  endedAt: number,
): void {
  const ref = { accountId: context.entity.accountId, session };
  TasksSql.dropAll(context.sql, ref);
  if (TranscriptSql.setEnded(context.sql, ref, endedAt))
    scheduleAfterChange(context);
}

/**
 * Every conversation goes, at most `limit` at each asking, whoever has it kept: its agent is being removed for
 * good. The retention pass takes each apart, its objects in R2 before the rows that name them. Whether any is left.
 */
function letGo(context: Account.Context, limit: number, now: number): boolean {
  const { sql } = context;
  const { accountId } = context.entity;
  return context.storage.transactionSync(() => {
    const due = TranscriptSql.nextExpiry(sql, accountId);
    // The next ones once the last have gone, so no pass over them grows.
    if (
      (due === null || due > now) &&
      TranscriptSql.makeDue(sql, accountId, now, limit) > 0
    )
      scheduleAfterChange(context);
    return (
      TranscriptSql.nextExpiry(sql, accountId) !== null ||
      TranscriptSql.nextGone(sql, accountId) !== null
    );
  });
}

/** An ended session goes on again, and its transcript isn't due to go while it does. */
function sessionReopened(context: Account.Context, session: string): void {
  const ref = { accountId: context.entity.accountId, session };
  TranscriptSql.setEnded(context.sql, ref, null);
}

/** The same for a change to the gone list alone, which moves no transcript's own time. */
function scheduleGone(context: Account.Context): void {
  const dueAt = TranscriptSql.nextGone(context.sql, context.entity.accountId);
  if (dueAt !== null) schedulePass(context, dueAt);
}

/**
 * Queue the retention pass for `dueAt`, unless it's already due as soon: a sooner time takes a new
 * generation, so the message queued for the later one finds itself stale.
 */
function schedulePass(
  context: Account.Context,
  dueAt: number,
  failing?: true,
): void {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const mark = TranscriptSql.selectRetention(sql, accountId);
  if (mark !== undefined && mark.dueAt <= dueAt) return;
  const generation = (mark?.generation ?? 0) + 1;
  TranscriptSql.upsertRetention(sql, { accountId, dueAt, generation });
  QueueSql.enqueue(
    sql,
    { type: "transcript/retention", generation },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt, failing },
  );
}

/**
 * The transcript/retention message: stale (not the mark's generation) does nothing. Otherwise the
 * transcripts due go, MOVE_PER_PASS of their parts' keys to the gone list at
 * most (a transcript with more is still due, so the next pass is due at once), and one batch of
 * keys past their grace is deleted from R2 (1), then off the list; then the mark is cleared
 * and the next pass is scheduled.
 */
async function retain(
  context: Account.Context,
  generation: number,
  now: number,
): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const due = context.storage.transactionSync(() => {
    const mark = TranscriptSql.selectRetention(sql, accountId);
    if (mark?.generation !== generation) return undefined;
    let movable = Transcript.MOVE_PER_PASS;
    for (const { session, kept } of TranscriptSql.selectDue(
      sql,
      accountId,
      now,
      Transcript.EXPIRE_PER_PASS,
    )) {
      if (movable <= 0) break;
      movable -= TranscriptSql.dropTranscript(
        sql,
        { accountId, session },
        now + Transcript.GONE_GRACE_MS,
        movable,
        kept,
      );
    }
    const gone = TranscriptSql.selectGoneDue(
      sql,
      accountId,
      now,
      Transcript.GONE_PER_PASS,
    );
    const keys = gone.flatMap((g) => [g.objectKey, ...g.also]);
    countItems(Transcript.MOVE_PER_PASS - movable + keys.length);
    return { rows: gone.map((g) => g.objectKey), keys };
  });
  if (due === undefined) return;
  const { rows, keys } = due;
  // R2 first: a failed delete keeps the keys, for a pass a grace later. The mark goes only as the next
  // pass is set, so a run that stops in between is run again, and nothing due meanwhile is passed over.
  try {
    if (keys.length > 0) await context.env.transcripts.delete(keys);
  } catch (error) {
    console.error(failureLine("transcript/retention: deleting from R2", error));
    context.storage.transactionSync(() => {
      TranscriptSql.deleteRetention(sql, accountId);
      scheduleAfterChange(context, Date.now() + Transcript.GONE_GRACE_MS, true);
    });
    return;
  }
  context.storage.transactionSync(() => {
    TranscriptSql.deleteGone(sql, accountId, rows);
    TranscriptSql.deleteRetention(sql, accountId);
    scheduleAfterChange(context);
  });
}

// ---- Merging

/** Queue the one transcript/merge message, unless its mark says it's queued. */
function scheduleMerge(context: Account.Context): void {
  const { sql } = context;
  if (TranscriptSql.markMerge(sql, context.entity.accountId, Date.now()))
    QueueSql.enqueue(
      sql,
      { type: "transcript/merge" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * After an append: a run of MERGE_AT small parts at the transcript's end makes it due, and queues
 * the merge. Call it in the append's transaction.
 */
function noteRun(context: Account.Context, t: Transcript.Val): void {
  const run = TranscriptSql.selectRun(
    context.sql,
    t,
    t.runFrom,
    Transcript.MERGE_AT,
  );
  if (run.length < Transcript.MERGE_AT) return;
  TranscriptSql.setMergeDue(context.sql, t, true);
  scheduleMerge(context);
}

/**
 * A transcript at MAX_PARTS takes no part until merging frees some: its merge is queued again (if
 * its message was dropped, no append would), so the refusal is for a while, not for good.
 */
function armIfFull(context: Account.Context, t: Transcript.Val): void {
  if (t.parts < Transcript.MAX_PARTS) return;
  context.storage.transactionSync(() => {
    noteRun(context, t);
  });
}

/**
 * The bytes of a merge's parts, in order, from R2 (one get each), or the first part missing there
 * (or short).
 */
async function readParts(
  context: Account.Context,
  parts: readonly Transcript.Part[],
): Promise<
  { readonly bytes: Uint8Array } | { readonly missing: Transcript.Part }
> {
  const bodies = await Promise.all(
    parts.map(async (p) => {
      const object = await context.env.transcripts.get(p.objectKey);
      return object === null ? null : await object.arrayBuffer();
    }),
  );
  const length = parts.reduce((n, p) => n + p.length, 0);
  const whole = new Uint8Array(length);
  let at = 0;
  for (const [i, p] of parts.entries()) {
    const body = bodies[i];
    if (body === null || body === undefined || body.byteLength < p.length)
      return { missing: p };
    whole.set(new Uint8Array(body, 0, p.length), at);
    at += p.length;
  }
  return { bytes: whole };
}

/**
 * The plan for the next merge, or undefined when there's none. A due transcript's run (from
 * runFrom) of MERGE_AT parts or more: its first small parts, MERGE_PARTS and MAX_PIECE bytes at most
 * and up to a large part, are merged when there are two or more, and the run then begins past that large part. Fewer
 * than two before a large part: the run begins past it now, and the next is looked at (MERGE_AT
 * at most, each a read of MERGE_AT rows; past that it stays due, for the next message). A run under
 * MERGE_AT is due no longer. Call it in a transaction.
 */
function planMerge(context: Account.Context): Transcript.MergePlan | undefined {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const session = TranscriptSql.selectMergeDue(sql, accountId);
  if (session === undefined) return undefined;
  const ref = { accountId, session };
  for (let step = 0; step < Transcript.MERGE_AT; step++) {
    const t = TranscriptSql.select(sql, ref);
    const run =
      t === undefined
        ? []
        : TranscriptSql.selectRun(sql, ref, t.runFrom, Transcript.MERGE_AT);
    if (run.length < Transcript.MERGE_AT) {
      TranscriptSql.setMergeDue(sql, ref, false);
      return undefined;
    }
    const cut = run.findIndex((p) => p.length >= Transcript.SMALL);
    const small = cut === -1 ? run : run.slice(0, cut);
    let bytes = 0;
    const over = small.findIndex(
      (p, i) =>
        i >= Transcript.MERGE_PARTS ||
        (bytes += p.length) > Transcript.MAX_PIECE,
    );
    const parts = over === -1 ? small : small.slice(0, over);
    // The large part, when the merge reaches it.
    const large = over === -1 && cut !== -1 ? run[cut] : undefined;
    const settle = large === undefined ? null : large.start + large.length;
    const first = parts[0];
    const last = parts.at(-1);
    if (parts.length < 2 || first === undefined || last === undefined) {
      // Nothing to merge before a large part: what's before it is settled.
      if (settle === null) {
        TranscriptSql.setMergeDue(sql, ref, false);
        return undefined;
      }
      TranscriptSql.settleRun(sql, ref, settle);
      continue;
    }
    return {
      ref,
      parts,
      merged: {
        start: first.start,
        length: last.start + last.length - first.start,
        objectKey: Transcript.partKey(ref, first.start, crypto.randomUUID()),
      },
      settle,
    };
  }
  // Still due (MERGE_AT large parts settled this time): the next message goes on from here.
  return undefined;
}

/**
 * The transcript/merge message: one merge, MERGE_COST R2 calls at most. Its mark clears first. The
 * merged key goes on the gone list before its put, so a merge that dies before its swap leaves
 * nothing behind; the swap takes it off. A part missing from R2 settles the run past it (logged).
 * Then the next merge is queued if any transcript is still due.
 */
async function mergeParts(context: Account.Context): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const plan = context.storage.transactionSync(() => {
    TranscriptSql.clearMerge(sql, accountId);
    const next = planMerge(context);
    if (next === undefined) {
      if (TranscriptSql.selectMergeDue(sql, accountId) !== undefined)
        scheduleMerge(context);
      return undefined;
    }
    TranscriptSql.markGone(
      sql,
      accountId,
      next.merged.objectKey,
      Date.now() + Transcript.GONE_GRACE_MS,
    );
    scheduleGone(context);
    return next;
  });
  if (plan === undefined) return;
  const read = await readParts(context, plan.parts);
  if ("bytes" in read)
    await context.env.transcripts.put(plan.merged.objectKey, read.bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  else
    console.error(
      "transcript/merge: " +
        read.missing.objectKey +
        " is missing from R2; the run is settled past it",
    );
  context.storage.transactionSync(() => {
    if ("bytes" in read)
      TranscriptSql.swapMerged(
        sql,
        plan,
        Date.now() + Transcript.GONE_GRACE_MS,
      );
    else
      TranscriptSql.settleRun(
        sql,
        plan.ref,
        read.missing.start + read.missing.length,
      );
    scheduleGone(context);
    if (TranscriptSql.selectMergeDue(sql, accountId) !== undefined)
      scheduleMerge(context);
  });
}

// ---- The whole transcript (program#390)

/** Queue the one transcript/whole message, unless its mark says it's queued. */
function scheduleWhole(context: Account.Context): void {
  if (
    TranscriptSql.markWhole(context.sql, context.entity.accountId, Date.now())
  )
    QueueSql.enqueue(
      context.sql,
      { type: "transcript/whole" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * GET /transcripts/:session/whole: where the session's whole transcript stands. Ready when its
 * assembly reached where the transcript ends now, or, for a session still writing, for a while after it's
 * assembled (WHOLE_FRESH_MS until somebody is given it, so a reader isn't chased by its appends, then
 * WHOLE_GIVEN_MS, so the next to ask gets what came since, githost/program#474). A stale or failed one is
 * assembled again, from where the transcript is kept to its end now; one being assembled says how far it is.
 * No subrequest past the reader's check.
 */
async function askWhole(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<Transcript.WholeState> {
  const { context } = access;
  const ref = { accountId: context.entity.accountId, session };
  await requireReader(access, session);
  return context.storage.transactionSync((): Transcript.WholeState => {
    const t = transcriptOf(context, session);
    if (t.deletedAt !== null) throw deleted();
    const final = t.finalAt !== null;
    if (t.bytes === t.keptFrom)
      return {
        ready: true,
        objectKey: null,
        from: t.keptFrom,
        to: t.bytes,
        now: t.bytes,
        final,
      };
    const w = TranscriptSql.selectWhole(context.sql, ref);
    if (w !== undefined && w.failed === null && w.keptFrom === t.keptFrom) {
      if (
        w.readyAt !== null &&
        (w.upTo === t.bytes ||
          (!final &&
            (w.givenAt === null
              ? now - w.readyAt < Transcript.WHOLE_FRESH_MS
              : now - w.givenAt < Transcript.WHOLE_GIVEN_MS)))
      ) {
        if (!final && w.givenAt === null)
          TranscriptSql.giveWhole(context.sql, ref, now);
        return {
          ready: true,
          objectKey: w.objectKey,
          from: w.keptFrom,
          to: w.upTo,
          now: t.bytes,
          final: final && w.upTo === t.bytes,
        };
      }
      if (w.readyAt === null) {
        // Its message was dropped after its tries, or it's queued already and this writes nothing: whoever asks
        // sets it going again, rather than wait for good (githost#858).
        scheduleWhole(context);
        return {
          ready: false,
          done: w.done,
          of: w.upTo - w.keptFrom,
          failed: null,
        };
      }
    }
    TranscriptSql.startWhole(
      context.sql,
      {
        ...ref,
        keptFrom: t.keptFrom,
        upTo: t.bytes,
        objectKey: Transcript.wholeKey(ref, crypto.randomUUID()),
        askedAt: now,
      },
      now + Transcript.GONE_GRACE_MS,
    );
    scheduleGone(context);
    scheduleWhole(context);
    return {
      ready: false,
      done: 0,
      of: t.bytes - t.keptFrom,
      failed: w?.failed ?? null,
    };
  });
}

/**
 * The bytes `from` to `to` of a transcript, from the parts holding them (one ranged R2 get each,
 * WHOLE_GETS at most), or why not: more parts than that (the run waits for its merge), or a part
 * gone from R2 or short.
 */
async function readWindow(
  context: Account.Context,
  ref: Transcript.Ref,
  from: number,
  to: number,
): Promise<
  | { readonly bytes: Uint8Array }
  | { readonly wait: true }
  | { readonly missing: string }
> {
  const parts = TranscriptSql.selectPartsIn(
    context.sql,
    ref,
    from,
    to,
    Transcript.WHOLE_GETS + 1,
  );
  if (parts.length > Transcript.WHOLE_GETS) return { wait: true };
  const bodies = await Promise.all(
    parts.map(async (p) => {
      const at = Math.max(from, p.start);
      const end = Math.min(to, p.start + p.length);
      const object = await context.env.transcripts.get(p.objectKey, {
        range: { offset: at - p.start, length: end - at },
      });
      return {
        at,
        end,
        body:
          object === null ? null : new Uint8Array(await object.arrayBuffer()),
      };
    }),
  );
  const bytes = new Uint8Array(to - from);
  let expect = from;
  for (const [i, b] of bodies.entries()) {
    const key = parts[i]?.objectKey ?? "";
    if (
      b.at !== expect ||
      b.body === null ||
      b.body.byteLength !== b.end - b.at
    )
      return { missing: key };
    bytes.set(b.body, b.at - from);
    expect = b.end;
  }
  if (expect !== to) return { missing: "the bytes up to " + String(to) };
  return { bytes };
}

/**
 * The transcript/whole message: one step of one assembly, WHOLE_COST R2 calls at most. Its mark
 * clears first. The window after what's done is read from the parts; a whole of one window is one
 * put, a longer one an R2 multipart upload, created at its first step, a part a step, completed at
 * its last. A part gone from R2 fails it (asking again starts over); a window over more parts than
 * a step reads waits for the merge. Then the next step is queued while any assembly is due.
 */
async function stepWholes(
  context: Account.Context,
  now: number,
): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const w = context.storage.transactionSync(() => {
    TranscriptSql.clearWholeMark(sql, accountId);
    return TranscriptSql.selectWholeDue(sql, accountId);
  });
  if (w === undefined) return;
  const ref = { accountId, session: w.session };
  const from = w.keptFrom + w.done;
  const to = Math.min(w.upTo, from + Transcript.WHOLE_PART);
  const read = await readWindow(context, ref, from, to);
  if ("wait" in read) {
    context.storage.transactionSync(() => {
      scheduleMerge(context);
      scheduleWhole(context);
    });
    return;
  }
  if ("missing" in read) {
    console.error(
      "transcript/whole: " +
        read.missing +
        " is missing from R2; " +
        w.objectKey +
        " fails",
    );
    context.storage.transactionSync(() => {
      TranscriptSql.failWhole(sql, w, "a part of it is gone from storage");
      if (TranscriptSql.selectWholeDue(sql, accountId) !== undefined)
        scheduleWhole(context);
    });
    return;
  }
  const last = to === w.upTo;
  const bucket = context.env.transcripts;
  let uploadId = w.uploadId;
  let etags = w.etags;
  if (w.done === 0 && last)
    await bucket.put(w.objectKey, read.bytes, {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  else {
    const upload =
      uploadId === null
        ? await bucket.createMultipartUpload(w.objectKey, {
            httpMetadata: { contentType: "application/x-ndjson" },
          })
        : bucket.resumeMultipartUpload(w.objectKey, uploadId);
    uploadId = upload.uploadId;
    const put: unknown = JSON.parse(etags);
    const parts: R2UploadedPart[] = Array.isArray(put)
      ? put.filter(isUploaded)
      : [];
    try {
      const part = await upload.uploadPart(parts.length + 1, read.bytes);
      parts.push({ partNumber: part.partNumber, etag: part.etag });
      if (last) await upload.complete(parts);
    } catch (error) {
      // The last step run again after its complete: R2 has the whole, and takes nothing more for it (githost#858).
      const there = last
        ? await bucket.head(w.objectKey).catch(() => null)
        : null;
      if (there?.size !== w.upTo - w.keptFrom) throw error;
    }
    etags = JSON.stringify(parts);
  }
  context.storage.transactionSync(() => {
    const kept = TranscriptSql.stepWhole(sql, w, {
      done: to - w.keptFrom,
      uploadId,
      etags,
      readyAt: last ? now : null,
    });
    // Asked again meanwhile (a new key): what this step put is let go.
    if (!kept)
      TranscriptSql.markGone(
        sql,
        accountId,
        w.objectKey,
        now + Transcript.GONE_GRACE_MS,
      );
    scheduleGone(context);
    if (TranscriptSql.selectWholeDue(sql, accountId) !== undefined)
      scheduleWhole(context);
  });
}

/** A part as an earlier step kept it. */
function isUploaded(v: unknown): v is R2UploadedPart {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "partNumber") === "number" &&
    typeof Reflect.get(v, "etag") === "string"
  );
}

export {
  letGo,
  sessionEnded,
  sessionReopened,
  putPicture,
  readPicture,
  noSubagent,
  putSubagent,
  readSubagent,
  putChanges,
  readChanges,
  appendTranscript,
  lastSaidAt,
  deletionOf,
  goesOn,
  deleteTranscript,
  askWhole,
  stepWholes,
  begin,
  checkTranscript,
  mergeParts,
  parseCheckBody,
  readAnswers,
  readTranscript,
  readsFrom,
  retain,
  scheduleAfterChange,
  transcriptOf,
};
