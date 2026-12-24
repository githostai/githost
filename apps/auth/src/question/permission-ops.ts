// What an agent on githost's own machine asked its person for, and went on without (githost/githost#918). Nothing
// stands still for it, so the question has no time limit, and its yes waits here until the agent asks Claude Code to
// run the very same step again.
//
// A yes runs a command hours after somebody pressed it, so everything it rests on is asked again when it's used, never
// remembered (`use`): the same tool, input and folder; under a day old; the agent at work on githost's own machine,
// going by its live session; whoever pressed it still let into that machine, on a sign-in or token that still stands.
// It's used by one step, for good.
//
// What ends a yes ends it for good, as it happens: somebody who may answer takes it back, the agent is suspended or
// retired, or somebody else takes it over (settle). Lifting a suspension doesn't bring one back.
import { mayAllow, sameStep } from "@githost/lib/asked-tool";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as Permission from "./permission.ts";
import * as PermissionSql from "./permission-sql.ts";
import * as Question from "./question.ts";
import * as QuestionNoticeOps from "./question-notice-ops.ts";
import * as QuestionOps from "./question-ops.ts";
import * as QuestionReplyOps from "./question-reply-ops.ts";
import * as QuestionSql from "./question-sql.ts";

/** Tries at an agent's Inbox that doesn't take what was said, over about three hours, before it's let go. */
const SAY_TRIES = 40;
/** The most of a step a message names, in characters. */
const NAMED_MOST = 120;

const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not Found" });

/** question/said: what a person answered, on its way to the agent as their message to it. */
interface SaidMessage {
  readonly type: "question/said";
  readonly said: InboxClient.PersonSaid;
  /** The question it says yes to, where it says yes. */
  readonly yesTo?: string | undefined;
  /** Failures before this try. */
  readonly attempt?: number | undefined;
}

const saidPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why: "The agent went on without an answer, and this is all that tells it there is one: lost, a yes runs out unused, or a yes that was taken back is asked for again. Queued in the step that keeps the answer. The receiver never throws: an Inbox that refuses or doesn't answer is asked again with backoff, a 404 too, since one still on the last release doesn't know the route; after SAY_TRIES it's logged and let go. Its id is the question's and what was said, so a repeat lands once.",
  cost: 1,
  rows: { read: 5, written: 4 },
};

/** What stands for a step, to know it again: what it does and where. Undefined where that can't be read. */
async function sameOf(
  tool: string,
  input: string,
  folder: string | null,
): Promise<string | undefined> {
  const step = sameStep(tool, input);
  return step === undefined
    ? undefined
    : await QuestionOps.sha256Of(JSON.stringify([folder, step]));
}

/** `text` as a message quotes it: on one line, and at most `most` characters. */
function codeOf(text: string, most: number): string {
  const line = text.replace(/[\s`\u0085\u2028\u2029]+/g, " ").trim();
  return (
    "`" +
    (line.length > most
      ? line.slice(0, most).toWellFormed().trimEnd() + "…"
      : line) +
    "`"
  );
}

/** What a message names Claude Code's own tools' steps by. */
const NAMED_BY: Readonly<Record<string, string>> = {
  Bash: "command",
  Edit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
  WebFetch: "url",
};

/**
 * The step as a message names it, on one line: "make deploy", or the file it writes. Any other tool by its name and
 * what it was given, so an agent with two such steps can tell which was answered.
 */
function nameOf(q: Pick<Permission.Val, "tool" | "input">): {
  readonly name: string;
  readonly cut: boolean;
} {
  const input: unknown = JSON.parse(q.input ?? "{}");
  const by = Object.hasOwn(NAMED_BY, q.tool) ? NAMED_BY[q.tool] : undefined;
  const named: unknown =
    by !== undefined && typeof input === "object" && input !== null
      ? Reflect.get(input, by)
      : undefined;
  const text = typeof named === "string" ? named : `${q.tool} ${q.input ?? ""}`;
  const name = codeOf(text, NAMED_MOST);
  return { name, cut: name !== codeOf(text, text.length) };
}

/** What a person said about `q`, to the agent. In the transaction that keeps it. */
function say(
  context: Account.Context,
  q: Permission.Val,
  what: "yes" | "no" | "back",
  by: InboxClient.PersonSaid["by"],
  words: string | null,
): void {
  // More people read an agent's messages than could read what it asked for, and for longer (githost#1004): the message
  // has only the step's beginning. The agent is handed the rest beside it (take_delivery), or finds it in its own call.
  const { name, cut } = nameOf(q);
  const begins = cut
    ? " That's only how it begins: the whole of it is in the call you made."
    : "";
  // By the time it reads this it may be in another folder, where the same step is another one.
  const where =
    q.folder === null ? "" : ", in " + codeOf(q.folder, Question.MAX_REASON);
  const text = {
    yes: `Allowed, once, until tomorrow: ${name}.${begins} If you still need it, do exactly the same again${where}.`,
    no: `No to ${name}.` + (words === null ? "" : "\n\n" + words),
    back: `The yes to ${name} was taken back. Don't do it.`,
  }[what];
  QueueSql.enqueue<SaidMessage>(
    context.sql,
    {
      type: "question/said",
      // A message's id is hex, and each of the three is said once.
      said: { id: q.id + Question.SAID_AS[what], by, text },
      ...(what === "yes" ? { yesTo: q.id } : {}),
    },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
  );
}

/** The question/said message: the agent's Inbox takes it, which wakes the agent (1). Never throws. */
async function send(
  context: Account.Context,
  message: SaidMessage,
): Promise<void> {
  const { env, entity } = context;
  if (entity.type !== "Bot") return;
  const attempt = message.attempt ?? 0;
  // A yes that's over or used by the time this gets through is no news, and would read as one that still stands.
  if (message.yesTo !== undefined) {
    const q = PermissionSql.select(context.sql, message.yesTo);
    if (q === undefined || q.endedAt !== null || q.usedAt !== null) return;
  }
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "person-said",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.personSaid(
      { InboxDomain: env.InboxDomain, token },
      { accountId: entity.accountId },
      message.said,
    );
  } catch (error) {
    const last = attempt + 1 >= SAY_TRIES;
    console.error("question/said: " + (last ? "let go" : "failed"), error);
    if (last) return;
    QueueSql.enqueue<SaidMessage>(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

const isStopped = (context: Account.Context): boolean =>
  StopSql.selectMark(context.sql, context.entity.accountId) !== undefined;

/** How one is over at `now` with nobody saying so; undefined while it isn't. */
function overBy(
  context: Account.Context,
  q: Permission.Val,
  stopped: () => boolean,
  now: number,
): Question.Ended | undefined {
  const { retiredAt, revokedAt } = context.entity;
  if (
    retiredAt !== null ||
    revokedAt !== null ||
    SessionOps.beforeItsPerson(context, q.askedAt)
  )
    return "left";
  if (q.answer === null) return undefined;
  // Its step has it already: how that went is the plugin's to say.
  if (q.usedAt !== null)
    return now >= q.usedAt + Question.ENDS_WITHIN_MS ? "unknown" : undefined;
  if (stopped()) return "suspended";
  // As much of whether they could still give it as this object knows, such as whose Claude login the agent runs on.
  if (q.answeredBy === null || !SessionOps.mayStillOpen(context, q.answeredBy))
    return "no_access";
  return now >= (Permission.goodUntil(q) ?? 0) ? "expired" : undefined;
}

/** When one still open is next to be looked at; undefined where only somebody's answer changes it. */
function nextOf(q: Permission.Val, now: number): number | undefined {
  if (q.usedAt !== null) return q.usedAt + Question.ENDS_WITHIN_MS;
  const until = Permission.goodUntil(q);
  if (until !== null) return until;
  const tellAt = QuestionNoticeOps.tellAt(q);
  return now < tellAt ? tellAt : undefined;
}

/**
 * Those open as they stand now, in the caller's transaction: what's over ends. Those nobody has answered, the oldest
 * first, and when the next is to be looked at.
 */
function settle(
  context: Account.Context,
  now: number,
): {
  readonly waiting: readonly Permission.Val[];
  readonly next: readonly number[];
  /** Whether any was over. */
  readonly ended: boolean;
} {
  const { sql } = context;
  let mark: boolean | undefined;
  const stopped = (): boolean => (mark ??= isStopped(context));
  const open = PermissionSql.selectOpen(sql);
  const left = open.filter((q) => {
    const how = overBy(context, q, stopped, now);
    if (how !== undefined) PermissionSql.end(sql, q.id, how, now);
    return how === undefined;
  });
  return {
    waiting: left.filter((q) => q.answer === null),
    next: left.flatMap((q) => nextOf(q, now) ?? []),
    ended: left.length < open.length,
  };
}

/**
 * POST /questions with `held` false, once QuestionOps.open has settled that the agent asks from its live session `live`
 * and that what it asks may be kept. The same step asked for again while it's open is the same question.
 */
function open(
  context: Account.Context,
  live: Session.Val,
  body: Question.OpenBody,
  same: string | undefined,
  now: number,
): Question.Opened {
  if (live.place !== "githost")
    throw conflict(
      "held-there",
      "Only an agent on githost's own machine goes on without an answer: elsewhere Claude Code waits for one",
    );
  if (
    same === undefined ||
    body.hidden !== null ||
    !mayAllow(body.tool, body.input)
  )
    throw conflict("not-here", "This one can't be allowed on githost");
  // Without it, a yes would be to the same step in any folder.
  if (body.folder === null)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "folder: where it would run",
    });
  const { sql } = context;
  return context.storage.transactionSync(() => {
    // A yes that has just run out isn't one to wait for: it's asked anew.
    settle(context, now);
    // One whose yes has been used is over but for how it went.
    const before = PermissionSql.selectSame(sql, same).find(
      (q) => q.usedAt === null,
    );
    if (before !== undefined)
      return {
        moved: false,
        id: before.id,
        held: false,
        allowed: before.answer === "yes",
      };
    if (PermissionSql.selectOpen(sql).length >= Permission.MAX_OPEN)
      throw conflict(
        "too-many",
        "Too many questions wait for an answer already",
      );
    const id = SessionOps.newSessionId();
    PermissionSql.insert(sql, {
      id,
      session: live.id,
      helper: body.helper,
      tool: body.tool,
      input: body.input,
      digest: body.digest,
      same,
      reason: body.reason,
      rule: body.rule,
      folder: body.folder,
      askedAt: now,
    });
    QuestionOps.wrote(context, now);
    return { moved: false, id, held: false, allowed: false };
  });
}

/** The sign-in or token a yes is given on, by its id at its person's Account, which it ends with. */
function openedWith(
  credential: SessionOps.MachineOpener["principal"]["credential"],
): string | undefined {
  if (credential.kind === "signed-in") return credential.webSession;
  return credential.kind === "token"
    ? (credential.webSession ?? credential.id)
    : undefined;
}

/** POST /questions/:id/answer, for one nothing holds: QuestionOps.answer has settled who asks. No call. */
function answer(
  access: Account.ContextAccess,
  principal: SessionOps.MachineOpener["principal"],
  id: string,
  body: Question.AnswerBody,
  now: number,
): Permission.Val {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const q = PermissionSql.select(sql, id);
    if (q === undefined) throw NOT_FOUND();
    if (
      q.endedAt !== null ||
      overBy(context, q, () => isStopped(context), now) !== undefined
    )
      throw conflict("over", "It isn't waiting for this any more");
    if (q.digest !== body.digest)
      throw conflict("changed", "That isn't what it asks");
    if (!Permission.answersTo(q).includes(body.answer))
      throw q.answer === null
        ? conflict("not-here", "It takes a yes or a no")
        : conflict(
            "answered",
            q.usedAt === null
              ? "Somebody has allowed this already"
              : "It has run already",
          );
    QuestionReplyOps.requireShort(body.words);
    const by = {
      id: principal.id,
      login: principal.login,
      ...QuestionOps.viaFor(principal),
    };
    if (body.answer === "back") PermissionSql.end(sql, id, "taken_back", now);
    else if (body.answer === "yes" || body.answer === "no") {
      const on = openedWith(principal.credential);
      if (body.answer === "yes" && on === undefined)
        throw conflict(
          "sign-in",
          "A yes that waits is given signed in, or on a full-access token",
        );
      if (body.answer === "yes" && isStopped(context))
        throw conflict(
          "suspended",
          "The agent is suspended: unsuspend it first",
        );
      PermissionSql.setAnswer(sql, id, {
        answer: body.answer,
        by: principal.id,
        through: QuestionOps.throughOf(principal),
        openedWith: on ?? null,
        at: now,
      });
      if (body.answer === "no") PermissionSql.end(sql, id, "refused", now);
    }
    if (body.answer !== "reply") say(context, q, body.answer, by, body.words);
    QuestionOps.wrote(context, now);
    const after = PermissionSql.select(sql, id);
    if (after === undefined) throw NOT_FOUND();
    return after;
  });
}

/**
 * GET /questions/allowed: the yeses that wait for the agent, with each step whole, for its own live session alone, on
 * githost's own machine. It may be on its way up still. No call: `use` asks the rest once the step comes. Nothing's
 * written.
 */
function allowed(
  access: Account.ContextAccess,
  now: number,
): Question.AllowedList {
  const { session } = AccountOps.requireSelf(access);
  const { context } = access;
  const live = SessionSql.selectOpen(context.sql, context.entity.accountId);
  if (
    session === null ||
    live?.id !== session ||
    live.place !== "githost" ||
    isStopped(context)
  )
    return { allowed: [] };
  return {
    allowed: PermissionSql.selectOpen(context.sql).flatMap((q) =>
      q.answer === "yes" &&
      q.usedAt === null &&
      q.input !== null &&
      overBy(context, q, () => false, now) === undefined
        ? [{ id: q.id, tool: q.tool, input: q.input, folder: q.folder }]
        : [],
    ),
  };
}

/** The agent's live session where a yes may be used: at work on githost's own machine, as who asks. */
function atWork(
  context: Account.Context,
  session: string | null,
): Session.Val | undefined {
  const live = SessionSql.selectOpen(context.sql, context.entity.accountId);
  return live !== undefined &&
    live.id === session &&
    live.state === "running" &&
    live.place === "githost"
    ? live
    : undefined;
}

/**
 * Why whoever gave this yes couldn't give it now, on what they gave it with; undefined where they still could. At most
 * 2 calls; throws where one fails.
 */
async function goneFrom(
  access: Account.ContextAccess,
  q: Permission.Val,
): Promise<"signed_out" | "no_access" | undefined> {
  if (q.answeredBy === null || q.openedWith === null) return "no_access";
  try {
    await SessionOps.requireMachineOpenerFor(access, q.answeredBy, false);
  } catch (error) {
    if (SessionOps.refusedIt(error)) return "no_access";
    throw error;
  }
  const on = await SessionOps.standingId(access, q.answeredBy, {
    token: q.openedWith,
  });
  return on === undefined ? "signed_out" : undefined;
}

/**
 * POST /questions/use: Claude Code's own check says to ask about this step, and the plugin comes for a yes that waits.
 * The yes, once: the step that has it may ask again, as when the reply was lost, and no other step gets it. What this
 * object knows is read again after the calls, in the transaction that writes the use, since somebody may take the yes
 * back meanwhile. At most 2 calls.
 */
async function use(
  access: Account.ContextAccess,
  body: Question.UseBody,
): Promise<Question.Used> {
  const { session } = AccountOps.requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const NONE = { yes: null };
  const same = await sameOf(body.tool, body.input, body.folder);
  if (same === undefined || atWork(context, session) === undefined) return NONE;
  const stands = (now: number): Permission.Val | undefined => {
    const all = PermissionSql.selectSame(sql, same);
    const q =
      all.find((p) => p.usedStep === body.step) ??
      all.find((p) => p.usedStep === null);
    return q?.answer === "yes" &&
      now < (Permission.goodUntil(q) ?? 0) &&
      !isStopped(context) &&
      overBy(context, q, () => false, now) === undefined
      ? q
      : undefined;
  };
  // What ended since anything last looked, such as with a change of whose Claude login it runs on, ends now.
  const found = context.storage.transactionSync(() => {
    const at = Date.now();
    if (settle(context, at).ended) QuestionOps.wrote(context, at);
    return stands(at);
  });
  if (found === undefined) return NONE;
  const gone = await goneFrom(access, found);
  const now = Date.now();
  return context.storage.transactionSync(() => {
    const q = stands(now);
    if (
      q === undefined ||
      q.id !== found.id ||
      atWork(context, session) === undefined
    )
      return NONE;
    if (gone !== undefined) {
      // The step that has it already may have run: how that went stays the plugin's to say.
      if (q.usedStep !== null) return NONE;
      PermissionSql.end(sql, q.id, gone, now);
      QuestionOps.wrote(context, now);
      return NONE;
    }
    if (q.usedStep === null) {
      PermissionSql.setUsed(sql, q.id, body.step, now);
      QuestionOps.wrote(context, now);
    }
    return { yes: { id: q.id } };
  });
}

/** POST /questions/:id/over, for one nothing holds: how the step that had its yes went, from the agent's live session. */
function over(
  access: Account.ContextAccess,
  id: string,
  how: Question.Said,
  now: number,
): void {
  const { session } = AccountOps.requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const q = PermissionSql.select(sql, id);
  if (
    q === undefined ||
    q.usedStep === null ||
    session === null ||
    SessionSql.selectOpen(sql, context.entity.accountId)?.id !== session
  )
    throw NOT_FOUND();
  if (!Permission.RAN.some((r) => r === how))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "how: " + Permission.RAN.join(", "),
    });
  if (q.endedAt !== null) {
    PermissionSql.setEnded(sql, id, how);
    return;
  }
  PermissionSql.end(sql, id, how, now);
  QuestionOps.wrote(context, now);
}

/** The agent is suspended, by itself or with others: a yes nobody has used is over for good. In that transaction. */
function suspended(context: Account.Context, now: number): void {
  for (const q of PermissionSql.selectOpen(context.sql))
    if (q.answer === "yes" && q.usedAt === null)
      PermissionSql.end(context.sql, q.id, "suspended", now);
}

/**
 * Somebody deleted the conversation `session`: what it asked goes with it, and so does a yes nobody has used. In the
 * deletion's transaction. One that only grew too old to keep leaves both.
 */
function deletedWith(
  context: Account.Context,
  session: string,
  now: number,
): void {
  const { sql } = context;
  const its = PermissionSql.selectOpen(sql).filter(
    (q) => q.session === session,
  );
  for (const q of its) PermissionSql.end(sql, q.id, "left", now);
  const late = QuestionSql.selectLate(sql).filter((q) => q.session === session);
  for (const q of late) QuestionSql.forget(sql, q.id);
  if (its.length + late.length > 0)
    QuestionOps.wrote(context, now, late.length > 0);
}

/** As a person who may answer it reads it (QuestionOps.viewOf). */
function viewOf(
  context: Account.Context,
  q: Permission.Val,
  reader: number,
): Question.View {
  const theirs = q.endedAt === null || q.answeredBy === reader;
  const no =
    q.answer === null && q.same !== null
      ? PermissionSql.selectNo(context.sql, q.same)
      : undefined;
  return {
    id: q.id,
    session: q.session,
    held: false,
    message: null,
    tool: q.tool,
    input: q.input,
    digest: theirs ? q.digest : null,
    hidden: null,
    reason: q.reason,
    rule: q.rule,
    folder: q.folder,
    helper: q.helper,
    askedAt: q.askedAt,
    firstAskedAt: null,
    answer: q.answer,
    answeredBy: q.answeredBy,
    through: QuestionOps.throughFor(q.through, theirs),
    answeredAt: q.answeredAt,
    goodUntil: q.endedAt === null ? Permission.goodUntil(q) : null,
    takenAt: q.usedAt,
    missedAt: null,
    saidNo: no ?? null,
    ended: q.ended,
    endedAt: q.endedAt,
    state: Permission.stateOf(q),
    can: Permission.answersTo(q),
  };
}

export type { SaidMessage };
export {
  allowed,
  answer,
  deletedWith,
  open,
  over,
  sameOf,
  saidPolicy,
  send,
  settle,
  suspended,
  use,
  viewOf,
};
