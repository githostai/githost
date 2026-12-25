// What an agent on githost's own machine asked its person for, and went on without (githost/githost#918). Nothing
// stands still for it, so the question has no time limit, and its yes waits here until the agent asks Claude Code to
// run the very same step again.
//
// A yes runs a command hours after somebody pressed it, so everything it rests on is asked again when it's used, never
// remembered (`use`): the same tool, input and folder; under a day old; the agent at work on githost's own machine,
// going by its live session; whoever pressed it still let into that machine, on a sign-in or token that still stands.
// It's used by one step, for good.
//
// A step on somebody's own computer or codespace comes here once it's allowed, where its session had fallen asleep on
// the question (late-ops.ts, githost/githost#1004). Its yes runs on that computer alone, and only while it's still
// theirs, or their organization's. Nobody else reads what it was. However the same question ends on that computer's own
// screen, its yes ends with it: what was said there came last.
//
// What ends a yes ends it for good, as it happens: somebody who may answer takes it back, the agent is suspended or
// retired, or somebody else takes it over (settle). Lifting a suspension doesn't bring one back.
import { isAgentId } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import {
  commandOf,
  fromElsewhere,
  mayAllow,
  partOf,
  sameStep,
  settingsOf,
  stepIn,
  takesPlaceOf,
} from "@githost/lib/asked-tool";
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
/** After this long, a yes on githost's own machines says to look first at what has changed. */
const LOOK_FIRST_MS = 60 * 60_000;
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
  const there = stepIn(tool, input, folder);
  const step = sameStep(tool, there.input);
  return step === undefined
    ? undefined
    : await QuestionOps.sha256Of(JSON.stringify([there.folder, step]));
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

/** How long after the agent asked it was said, as a message says it: a time of day would be somebody else's. */
function spanOf(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const [n, unit] =
    minutes < 90
      ? [minutes, "minute"]
      : minutes < 48 * 60
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / (24 * 60)), "day"];
  return String(n) + " " + unit + (n === 1 ? "" : "s");
}

/**
 * What a person said about `q`, to the agent. In the transaction that keeps it. Everybody above the agent reads its
 * messages, so one from somebody's own computer names neither the command nor a folder there.
 */
function say(
  context: Account.Context,
  q: Pick<
    Permission.Val,
    "id" | "tool" | "input" | "folder" | "whose" | "askedAt"
  >,
  what: "yes" | "no" | "back",
  by: InboxClient.PersonSaid["by"],
  words: string | null,
  now: number,
  // A message's id is hex, and each of the three is said once.
  id = q.id + Question.SAID_AS[what],
): void {
  // More people read an agent's messages than could read what it asked for, and for longer (githost#1004): the message
  // has only the step's beginning, and of one on somebody's own computer nothing at all. The agent is handed the rest
  // beside it (take_delivery), or finds it in its own call.
  const theirs = q.whose !== null;
  const { name, cut } = theirs
    ? {
        name: `the step you asked about ${spanOf(now - q.askedAt)} before this message, on the computer you were on then`,
        cut: false,
      }
    : nameOf(q);
  const whole = theirs
    ? " The whole of it is in the call you made."
    : cut
      ? " That's only how it begins: the whole of it is in the call you made."
      : "";
  // By the time it reads this it may be in another folder, where the same step is another one.
  const where =
    theirs || q.folder === null
      ? ""
      : ", in " + codeOf(q.folder, Question.MAX_REASON);
  // The yes is to the step as it stood. The agent runs it, so it can look first at what hours have changed. Somebody's own
  // computer may be off until long after they answered, and nobody knows here for how long.
  const since =
    (theirs ? "" : ` You asked ${spanOf(now - q.askedAt)} ago.`) +
    (theirs || now - q.askedAt >= LOOK_FIRST_MS
      ? " Something may have changed since, so look first."
      : "");
  const text = {
    yes: `Allowed, once, until tomorrow: ${name}.${whole}${since} If you still need it, do exactly the same again${where}.`,
    no: `No to ${name}.` + (words === null ? "" : "\n\n" + words),
    back: `The yes to ${name} was taken back. Don't do it.`,
  }[what];
  QueueSql.enqueue<SaidMessage>(
    context.sql,
    {
      type: "question/said",
      said: { id, by, text },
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
    console.error(
      failureLine("question/said: " + (last ? "let go" : "failed"), error),
    );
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
 * What the agent was allowed and hasn't run yet, where it asks for nearly that: the very same command in another folder,
 * since it woke somewhere else than it asked, or a line that runs that command among others (`part`), since it added
 * something of its own. It's told how to run what it was allowed, in place of its person being asked again
 * (githost/githost#1004). Nothing is allowed here, or used. Asked for again as it stands (without `points`), or with a
 * `cd` that says so, it's meant, and its person is asked.
 */
function nearlyAllowed(
  sql: Account.Context["sql"],
  live: Session.Val,
  { tool, input, folder }: Question.OpenBody,
): Permission.Near | undefined {
  const step = sameStep(tool, input);
  if (step === undefined || folder === null) return undefined;
  const asked = stepIn(tool, input, folder);
  const saysWhere = asked.input !== input;
  let near: Permission.Near | undefined;
  for (const q of PermissionSql.selectOpen(sql)) {
    if (q.answer !== "yes" || q.usedAt !== null || !runsOn(q, live)) continue;
    if (q.input === null || q.folder === null) continue;
    const there = stepIn(q.tool, q.input, q.folder);
    if (there.folder === null || (saysWhere && asked.folder !== there.folder))
      continue;
    const part = partOf(
      { tool: q.tool, input: there.input },
      { tool, input: asked.input },
    );
    if (!part && (saysWhere || sameStep(q.tool, there.input) !== step))
      continue;
    const run =
      there.folder === folder
        ? commandOf(there.input)
        : fromElsewhere(q.tool, there.input, there.folder);
    if (run === undefined) continue;
    const found = {
      id: q.id,
      run,
      folder: there.folder,
      settings: settingsOf(q.tool, there.input),
    };
    // The very same command comes before one that's only in the line.
    if (!part) return found;
    near ??= { ...found, part: true };
  }
  return near;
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
  const { folder } = body;
  if (folder === null)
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
      (q) => q.usedAt === null && runsOn(q, live),
    );
    if (before !== undefined)
      return {
        moved: false,
        id: before.id,
        held: false,
        allowed: before.answer === "yes",
      };
    const run = body.points ? nearlyAllowed(sql, live, body) : undefined;
    if (run !== undefined)
      return { moved: false, ...run, held: false, allowed: false };
    // Told to ask for one command by itself, the agent does: a person is asked once, not for the longer one as well.
    // One they've already allowed stands.
    for (const q of PermissionSql.selectOpen(sql))
      if (q.answer === null && runsOn(q, live) && takesPlaceOf(body, q))
        PermissionSql.end(sql, q.id, "left", now);
    if (PermissionSql.selectOpen(sql).length >= Permission.MAX_OPEN)
      throw tooMany();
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
      runner: null,
      whose: null,
    });
    QuestionOps.wrote(context, now);
    return { moved: false, id, held: false, allowed: false };
  });
}

/** Whether `live` runs where `q` was asked: on githost's own machine, or on that very computer, still its owner's. */
const runsOn = (
  q: Pick<Permission.Val, "runner" | "whose">,
  live: Session.Val,
): boolean =>
  q.runner === null
    ? live.place === "githost"
    : live.place !== "githost" &&
      live.runner === q.runner &&
      live.runnerOwnerId === q.whose;

/** The yeses that wait, unused, for the step `same` stands for where `live` runs: one at most. */
const waitingFor = (
  context: Account.Context,
  live: Session.Val,
  same: string,
): readonly Permission.Val[] =>
  PermissionSql.selectSame(context.sql, same).filter(
    (q) => q.answer === "yes" && q.usedAt === null && runsOn(q, live),
  );

/**
 * The yes that waits for the step `same`, for a plugin that comes to use it (`use` checks it whole). In the caller's
 * transaction, as are the next two.
 */
function standingYes(
  context: Account.Context,
  live: Session.Val,
  same: string,
  now: number,
): Permission.Val | undefined {
  settle(context, now);
  return waitingFor(context, live, same)[0];
}

/** Its person is being asked about that step anew: what they say now is their word on it. */
function askedAnew(
  context: Account.Context,
  live: Session.Val,
  same: string,
  now: number,
): void {
  for (const q of waitingFor(context, live, same))
    PermissionSql.end(context.sql, q.id, "left", now);
}

/**
 * Something is asked on the computer `live` is on, and its words stay there (Question.staysThere). Which step it is can't
 * be told, and what's said to it there comes last: every yes that waits for that computer ends.
 */
function askedUnsaid(
  context: Account.Context,
  live: Session.Val,
  now: number,
): void {
  for (const q of PermissionSql.selectOpen(context.sql))
    if (
      q.runner !== null &&
      q.answer === "yes" &&
      q.usedAt === null &&
      runsOn(q, live)
    )
      PermissionSql.end(context.sql, q.id, "left", now);
}

/** `q`, whose session fell asleep on it, is allowed: its yes waits under the same id, and the agent is told. */
function keepLate(
  context: Account.Context,
  q: Question.Val,
  principal: SessionOps.MachineOpener["principal"],
  now: number,
): Permission.Val {
  const { sql } = context;
  const on = openedWith(principal.credential);
  if (on === undefined) throw needsSignIn();
  if (isStopped(context)) throw stoppedFirst();
  if (PermissionSql.selectOpen(sql).length >= Permission.MAX_OPEN)
    throw tooMany();
  PermissionSql.insert(sql, { ...q, rule: null });
  PermissionSql.setAnswer(sql, q.id, {
    answer: "yes",
    by: principal.id,
    through: QuestionOps.throughOf(principal),
    openedWith: on,
    at: now,
  });
  const kept = PermissionSql.select(sql, q.id);
  if (kept === undefined) throw NOT_FOUND();
  say(context, kept, "yes", byOf(principal), null, now);
  return kept;
}

const byOf = (
  principal: SessionOps.MachineOpener["principal"],
): InboxClient.PersonSaid["by"] => ({
  id: principal.id,
  login: principal.login,
  ...QuestionOps.viaFor(principal),
});

const needsSignIn = (): HttpError =>
  conflict(
    "sign-in",
    "A yes that waits is given signed in, or on a full-access token",
  );
const stoppedFirst = (): HttpError =>
  conflict("suspended", "The agent is suspended: unsuspend it first");
const tooMany = (): HttpError =>
  conflict("too-many", "Too many questions wait for an answer already");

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
    if (body.answer === "back") PermissionSql.end(sql, id, "taken_back", now);
    else if (body.answer === "yes" || body.answer === "no") {
      const on = openedWith(principal.credential);
      if (body.answer === "yes" && on === undefined) throw needsSignIn();
      if (body.answer === "yes" && isStopped(context)) throw stoppedFirst();
      PermissionSql.setAnswer(sql, id, {
        answer: body.answer,
        by: principal.id,
        through: QuestionOps.throughOf(principal),
        openedWith: on ?? null,
        at: now,
      });
      if (body.answer === "no") PermissionSql.end(sql, id, "refused", now);
    }
    if (body.answer !== "reply")
      say(context, q, body.answer, byOf(principal), body.words, now);
    QuestionOps.wrote(context, now);
    const after = PermissionSql.select(sql, id);
    if (after === undefined) throw NOT_FOUND();
    return after;
  });
}

/**
 * GET /questions/allowed: the yeses that wait for the agent where it runs now, with each step whole, for its own live
 * session alone. It may be on its way up still. No call: `use` asks the rest once the step comes. Nothing's written.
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
    live === undefined ||
    live.id !== session ||
    isStopped(context)
  )
    return { allowed: [] };
  return {
    allowed: PermissionSql.selectOpen(context.sql).flatMap((q) =>
      q.answer === "yes" &&
      q.usedAt === null &&
      q.input !== null &&
      runsOn(q, live) &&
      overBy(context, q, () => false, now) === undefined
        ? [
            {
              id: q.id,
              tool: q.tool,
              input: q.input,
              folder: q.folder,
            },
          ]
        : [],
    ),
  };
}

/**
 * The agent's live session where a yes may be used: at work, on a runner's own token, as who asks. One that asks before
 * githost has heard it's at work is told so, as `open` tells it: "no yes waits" would be believed.
 */
function atWork(
  context: Account.Context,
  session: string | null,
): Session.Val | undefined {
  const live = SessionSql.selectOpen(context.sql, context.entity.accountId);
  if (live === undefined || live.id !== session) return undefined;
  if (live.state !== "running")
    throw conflict("not-running", "The session isn't at work");
  return live;
}

/**
 * Why whoever gave this yes couldn't give it now, on what they gave it with; undefined where they still could. At most
 * 3 calls; throws where one fails.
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
  if (
    q.whose !== null &&
    !(await QuestionOps.placesOf(access.context, q.answeredBy, [q.whose]))(
      q.whose,
    )
  )
    return "no_access";
  const on = await SessionOps.standingId(access, q.answeredBy, {
    token: q.openedWith,
  });
  return on === undefined ? "signed_out" : undefined;
}

/**
 * POST /questions/use: Claude Code's own check says to ask about this step, and the plugin comes for a yes that waits.
 * The yes, once: the step that has it may ask again, as when the reply was lost, and no other step gets it. What this
 * object knows is read again after the calls, in the transaction that writes the use, since somebody may take the yes
 * back meanwhile. At most 3 calls.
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
    const live = atWork(context, session);
    if (live === undefined) return undefined;
    const all = PermissionSql.selectSame(sql, same).filter((p) =>
      runsOn(p, live),
    );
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
    if (q === undefined || q.id !== found.id) return NONE;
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

/**
 * POST /questions/:id/over, for one nothing holds: how the step that had its yes went, from the agent's live session. On
 * somebody's own computer the question may still be on the screen, and end there: a yes nobody has used ends with it.
 */
function over(
  access: Account.ContextAccess,
  id: string,
  { how, result }: Question.OverBody,
  now: number,
): void {
  const { session } = AccountOps.requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const q = PermissionSql.select(sql, id);
  const live = SessionSql.selectOpen(sql, context.entity.accountId);
  if (q === undefined || session === null || live?.id !== session)
    throw NOT_FOUND();
  if (q.usedStep === null) {
    if (q.whose === null || !runsOn(q, live)) throw NOT_FOUND();
    PermissionSql.end(sql, id, how, now);
    QuestionOps.wrote(context, now);
    return;
  }
  if (!Permission.RAN.some((r) => r === how))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "how: " + Permission.RAN.join(", "),
    });
  if (q.endedAt !== null) PermissionSql.setEnded(sql, id, how);
  else {
    PermissionSql.end(sql, id, how, now);
    QuestionOps.wrote(context, now);
  }
  if (result !== null && PermissionSql.setResult(sql, id, result))
    QuestionOps.wrote(context, now, true);
}

/**
 * `by` calls the agent's goal done, having read that it still asks about `ids`: those nobody has answered are over, and
 * nothing is allowed (githost/githost#1075). Only the ones named, since the agent may have asked something since they
 * read. Only for a person who could have answered: a lead or a site administrator may call a goal done too. It isn't
 * kept as a no, which would be told as theirs if the agent asked again. What the agent hears of it, beside the call;
 * "" where none ended. In the call's transaction.
 */
function endedWithGoal(
  context: Account.Context,
  ids: readonly string[],
  by: number,
  now: number,
): string {
  if (
    ids.length === 0 ||
    isAgentId(by) ||
    !SessionOps.mayStillOpen(context, by)
  )
    return "";
  const { sql } = context;
  const its = PermissionSql.selectOpen(sql).filter(
    (q) => q.answer === null && ids.includes(q.id),
  );
  const [first] = its;
  if (first === undefined) return "";
  PermissionSql.endAll(
    sql,
    its.map((q) => q.id),
    "goal_done",
    now,
  );
  QuestionOps.wrote(context, now);
  return its.length === 1
    ? ` Your question about ${nameOf(first).name} is closed too, and it wasn't allowed.`
    : ` Your ${String(its.length)} questions about what you may run are closed too, and none was allowed.`;
}

/** The agent is suspended, by itself or with others: a yes nobody has used is over for good. In that transaction. */
function suspended(context: Account.Context, now: number): void {
  for (const q of PermissionSql.selectOpen(context.sql))
    if (q.answer === "yes" && q.usedAt === null)
      PermissionSql.end(context.sql, q.id, "suspended", now);
  stopMoved(context, now);
}

/** The agent is stopped, or started again: whoever is told of what it asks hears no more of it, or hears again. In that transaction. */
function stopMoved(context: Account.Context, now: number): void {
  const { sql } = context;
  if (
    PermissionSql.selectOpen(sql).length > 0 ||
    QuestionSql.selectOpen(sql).length > 0 ||
    QuestionSql.selectLate(sql).length > 0
  )
    QueueSql.ensure(
      sql,
      { type: "question/look" },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
    );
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
    result: q.result,
    state: Permission.stateOf(q),
    can: Permission.answersTo(q),
  };
}

export type { SaidMessage };
export {
  spanOf,
  allowed,
  answer,
  askedAnew,
  askedUnsaid,
  byOf,
  deletedWith,
  endedWithGoal,
  keepLate,
  nearlyAllowed,
  open,
  over,
  sameOf,
  saidPolicy,
  say,
  send,
  settle,
  standingYes,
  stopMoved,
  suspended,
  use,
  viewOf,
};
