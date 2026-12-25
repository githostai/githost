// What an agent's Claude Code asks a person, such as whether it may run a command, and the answer somebody gives on
// githost (githost/githost#841). An answer lets a command run where the agent works, often a person's own computer,
// so three things hold here and rest on nothing else:
//
// - Who answers may type where the agent runs already (requireAnswerer). Never an agent, the one that asked included.
// - What's allowed is what was read: a yes names the digest of the words shown, and none is taken for a question that
//   holds back a part of them.
// - An answer counts only while whoever gave it can still be told so: it's taken within Question.TAKE_WITHIN_MS or
//   not at all. The take checks that itself, against the time of the press, and is a write in this one object, as
//   the withdrawal is, so one of them wins.
//
// The words that were asked and said go as soon as the question is over (settle). What a person replied to a question of
// the agent's own is kept as their message to it (question-reply-ops.ts).
import { failureLine } from "@githost/lib/failure-line";
import { accountsByIds } from "@githost/directory/read";
import { MAX_ASKS } from "@githost/lib/asked-tool";
import { viaOf } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineOps from "../machine/machine-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import type * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import * as LateOps from "./late-ops.ts";
import * as Permission from "./permission.ts";
import * as PermissionLineOps from "./permission-line-ops.ts";
import * as PermissionOps from "./permission-ops.ts";
import * as PermissionSql from "./permission-sql.ts";
import * as Question from "./question.ts";
import * as QuestionNoticeOps from "./question-notice-ops.ts";
import * as QuestionReplyOps from "./question-reply-ops.ts";
import * as QuestionSql from "./question-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not Found" });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An id Claude Code or the plugin gives: a step's, a tool's name. */
const isName = (v: unknown): v is string =>
  typeof v === "string" && /^[\w.:/-]{1,200}$/.test(v);

const isDigest = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** Optional words, at most `most` characters: null for none. */
function wordsIn(v: unknown, name: string, most: number): string | null {
  const words = v ?? null;
  if (words !== null && (typeof words !== "string" || words.length > most))
    throw invalid(name + ": at most " + String(most) + " characters");
  return typeof words === "string" && words.trim() !== "" ? words : null;
}

/** The asking side's part of a body. */
function parseFrom(body: unknown): Question.From {
  const live = (isRecord(body) ? body.live : undefined) ?? null;
  if (
    live !== null &&
    !(typeof live === "number" && Number.isSafeInteger(live))
  )
    throw invalid("live: the window's generation, a whole number");
  return { live: typeof live === "number" ? live : null };
}

/** POST /questions's body. */
function parseOpenBody(body: unknown): Question.OpenBody {
  const from = parseFrom(body);
  const b = isRecord(body) ? body : {};
  const { step, tool, input, digest } = b;
  const said = b.hidden ?? null;
  const hidden = Question.HIDDEN.find((h) => h === said) ?? null;
  const untold = Question.untold(hidden);
  if (!isName(step) || typeof tool !== "string" || untold !== (tool === ""))
    throw invalid(
      "step and tool: names, tool empty where hidden is rule, unsaid or unshared alone",
    );
  if (!untold && !isName(tool)) throw invalid("tool: a name");
  if (
    typeof input !== "string" ||
    new TextEncoder().encode(input).length > Question.MAX_INPUT
  )
    throw invalid(
      "input: a string of at most " + String(Question.MAX_INPUT) + " bytes",
    );
  if (!isDigest(digest)) throw invalid("digest: input's SHA-256, in hex");
  if (hidden !== said) throw invalid("hidden: " + Question.HIDDEN.join(", "));
  // Its person hasn't turned on answering from here, or it isn't to leave there: nothing of it is to be kept.
  const off = Question.staysThere(hidden);
  if (off && input !== "")
    throw invalid("input: empty where hidden is off, rule, unsaid or unshared");
  const words = (name: "reason" | "folder" | "helper"): string | null => {
    const given = wordsIn(b[name], name, Question.MAX_REASON);
    return off ? null : given;
  };
  return {
    ...from,
    step,
    tool,
    input,
    digest,
    hidden,
    reason: words("reason"),
    folder: words("folder"),
    helper: words("helper"),
    noRule: b.noRule === true,
    held: b.held !== false,
    rule: off ? null : wordsIn(b.rule, "rule", Permission.MAX_RULE),
    uses: b.uses === true,
    points: b.points === true,
  };
}

/** POST /questions/use's body. */
function parseUseBody(body: unknown): Question.UseBody {
  const { step, tool, input, folder } = isRecord(body) ? body : {};
  if (!isName(step) || !isName(tool)) throw invalid("step and tool: names");
  if (typeof input !== "string") throw invalid("input: a string");
  return {
    step,
    tool,
    input,
    folder: wordsIn(folder, "folder", Question.MAX_REASON),
  };
}

/** POST /questions/:id/over's body. */
function parseOverBody(body: unknown): Question.OverBody {
  const from = parseFrom(body);
  const said: unknown = isRecord(body) ? body.how : undefined;
  const how = Question.SAID.find((s) => s === said);
  if (how === undefined) throw invalid("how: " + Question.SAID.join(", "));
  const gave: unknown = isRecord(body) ? (body.result ?? null) : null;
  const result = Question.RESULTS.find((r) => r === gave) ?? null;
  if (gave !== null && (result === null || how !== "allowed"))
    throw invalid("result, with how: allowed: " + Question.RESULTS.join(", "));
  return { ...from, how, result };
}

/** A reply's own part: whether it answers what was asked is judged beside that (QuestionReplyOps.requireFits). */
function parseReplies(given: unknown): readonly Question.Reply[] {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_ASKS)
    throw invalid("replies: one for each question");
  return given.map((r: unknown) => {
    const { picked, words } = isRecord(r) ? r : {};
    if (
      !Array.isArray(picked) ||
      !picked.every((p): p is number => Number.isSafeInteger(p) && p >= 0)
    )
      throw invalid("picked: each choice's place, from 0");
    return { picked, words: wordsIn(words, "words", Question.MAX_WORDS) };
  });
}

/** POST /questions/:id/answer's body. */
function parseAnswerBody(body: unknown): Question.AnswerBody {
  const { digest, answer, words, replies } = isRecord(body) ? body : {};
  if (!isDigest(digest)) throw invalid("digest: of the words you were shown");
  if (
    answer !== "yes" &&
    answer !== "no" &&
    answer !== "reply" &&
    answer !== "back"
  )
    throw invalid("answer: yes, no, reply or back");
  if ((answer === "reply") !== ((replies ?? null) !== null))
    throw invalid("replies: with a reply, and only then");
  const said = wordsIn(words, "words", Question.MAX_WORDS);
  // Claude Code has nowhere to put them: they'd be lost without a word of it.
  if (said !== null && answer !== "no") throw invalid("words: only with a no");
  return {
    digest,
    answer,
    words: said,
    replies: answer === "reply" ? parseReplies(replies) : null,
  };
}

async function sha256Of(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const liveOf = (context: Account.Context): Session.Val | undefined =>
  SessionSql.selectOpen(context.sql, context.entity.accountId);

/** Whether a question's plugin may still take an answer: the agent is at work where it asked, for the same person. */
const standing = (
  context: Account.Context,
  q: Question.Val,
  live: Session.Val | undefined,
): boolean =>
  live !== undefined &&
  live.id === q.session &&
  live.state === "running" &&
  (q.live === null ||
    q.live ===
      MachineSql.selectLive(context.sql, context.entity.accountId, live.id)) &&
  !SessionOps.beforeItsPerson(context, q.askedAt);

/** How a question is over at `now` with nobody saying so; undefined while it isn't. */
function overBy(
  context: Account.Context,
  q: Question.Val,
  live: Session.Val | undefined,
  now: number,
): Question.Ended | undefined {
  if (!standing(context, q, live)) return "left";
  if (q.takenAt !== null)
    return now >= q.takenAt + Question.ENDS_WITHIN_MS ? "unknown" : undefined;
  return now >= q.askedAt + Question.OPEN_FOR_MS &&
    Question.stateOf(q, now) !== "sending"
    ? "expired"
    : undefined;
}

/** When a question still open is next to be looked at. */
const nextOf = (q: Question.Val, now: number): number => {
  if (q.takenAt !== null) return q.takenAt + Question.ENDS_WITHIN_MS;
  if (q.answeredAt !== null && Question.stateOf(q, now) === "sending")
    return q.answeredAt + Question.TAKE_WITHIN_MS;
  const tellAt = QuestionNoticeOps.tellAt(q);
  return now < tellAt ? tellAt : q.askedAt + Question.OPEN_FOR_MS;
};

/**
 * The open questions as they stand now, in the caller's transaction: what's over ends, an answer nobody took is
 * withdrawn, whoever may answer hears of it once it has stood a while (PermissionLineOps.look), and the session says since
 * when it waits for somebody. Whether that last changed, so the agent's home is
 * to hear. Called as the agent's run changes (SessionOps.recompact), and after each write here (`wrote`).
 */
function settle(
  context: Account.Context,
  live: Session.Val | undefined,
  now: number,
  wrote = false,
): boolean {
  const { sql } = context;
  const rows = QuestionSql.selectOpen(sql);
  // Those nothing holds: a line in their person's Inbox says so too, and never that the session waits.
  const unheld = PermissionOps.settle(context, now);
  // With none open here and none just over, nobody has anything to be told.
  if (
    rows.length === 0 &&
    QuestionSql.selectLate(sql).length === 0 &&
    unheld.next.length + unheld.waiting.length === 0 &&
    !unheld.ended &&
    !wrote
  )
    return false;
  const left: Question.Val[] = [];
  for (const q of rows) {
    const how = overBy(context, q, live, now);
    // Answered while its laptop slept, and not taken there now that it's back: its person isn't asked again.
    if (
      q.lateAt !== null &&
      q.takenAt === null &&
      (how !== undefined || Question.stateOf(q, now) === "missed")
    ) {
      QuestionSql.setToldAgain(sql, q.id);
      continue;
    }
    if (how !== undefined) {
      if (LateOps.goesLate(context, q, how, live))
        QuestionSql.endLate(sql, q.id, how, now);
      else QuestionSql.end(sql, q.id, how, now);
      continue;
    }
    if (q.answeredAt !== null && Question.stateOf(q, now) === "missed")
      QuestionSql.withdraw(sql, q.id, q.answeredAt);
    left.push(q);
  }
  const late = LateOps.settle(context, live);
  const next = [
    ...left.map((q) => nextOf(q, now)),
    ...late.map(QuestionNoticeOps.tellAt).filter((at) => now < at),
    ...unheld.next,
  ];
  if (next.length > 0)
    QueueSql.ensure(
      sql,
      { type: "question/look" },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: Math.min(...next),
      },
    );
  // One that has only run out still holds the agent up in a window that has it open.
  const ranOut = late.filter((q) => LateOps.ranOut(context, live, q));
  // The last one waiting ends it, whichever of the agent's helpers asked.
  const waiting = [...ranOut, ...left.filter((q) => q.takenAt === null)];
  PermissionLineOps.look(
    context,
    live,
    {
      waiting,
      late: late.filter((q) => !ranOut.includes(q)),
      unheld: unheld.waiting,
    },
    now,
  );
  return (
    live !== undefined &&
    SessionSql.setQuestionSince(sql, live, waiting[0]?.askedAt ?? null)
  );
}

/**
 * After a write to a question, in its transaction. `late`: to one its session fell asleep on, so the agent's home hears
 * whether any is still to be answered (SessionOps.recordRun).
 */
function wrote(context: Account.Context, now: number, late = false): void {
  if (settle(context, liveOf(context), now, true) || late)
    SessionOps.recordNow(context);
}

/** The question/look message. */
function lookNow(context: Account.Context, now: number): void {
  context.storage.transactionSync(() => wrote(context, now));
}

/**
 * In a window, its person's answer about sharing what's said there, asked now and kept beside the session (at most 2):
 * they may have said no for the whole computer since it last was, and a question takes what it asks with it.
 */
async function askAgain(access: Account.ContextAccess): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const live = liveOf(context);
  const on =
    live !== undefined && Machine.onMachine(live.runner)
      ? MachineSql.selectSessionMachine(context.sql, live.accountId, live.id)
      : undefined;
  if (entity.type === "Bot" && on !== undefined)
    await MachineOps.askPerson(access, entity, on.askedId, {
      id: on.machineId,
      name: on.name,
    });
}

/** POST /questions: the agent's Claude Code asks, in the session it's live in. In a window, at most 2 calls. */
async function open(
  access: Account.ContextAccess,
  body: Question.OpenBody,
  now: number,
): Promise<Question.Opened> {
  const { session } = AccountOps.requireSelf(access);
  // Worked out here, from the words kept, so it can't belong to others than the ones shown.
  if ((await sha256Of(body.input)) !== body.digest)
    throw invalid("digest: isn't input's");
  const { context } = access;
  const { sql } = context;
  const { accountId } = context.entity;
  const same = await PermissionOps.sameOf(body.tool, body.input, body.folder);
  await askAgain(access);
  // After the calls: where the agent is live, and what its person answered, as they are now.
  const live = liveOf(context);
  if (
    live === undefined ||
    (session !== null
      ? session !== live.id
      : body.live === null ||
        body.live !== MachineSql.selectLive(sql, accountId, live.id))
  )
    return { moved: true };
  if (live.state !== "running")
    throw conflict("not-running", "The session isn't at work");
  // What was asked is the conversation's, so it goes where the conversation may: not where its repository keeps none,
  // nor once somebody has deleted what was kept. In a window whose person hasn't shared what's said there, only that
  // something is asked may come, so that they hear of it (githost/githost#1005).
  const kept = TranscriptOps.transcriptOf(context, live.id);
  if (
    kept.keepDays === 0 ||
    kept.deletedAt !== null ||
    (live.place !== "githost" &&
      !body.noRule &&
      !Question.untold(body.hidden)) ||
    (body.hidden !== "unshared" &&
      Machine.onMachine(live.runner) &&
      MachineSql.selectSessionMachine(sql, accountId, live.id)?.transcripts !==
        "githost")
  )
    throw conflict(
      "stays-there",
      "What's said there stays there: the question is asked only where the agent runs",
    );
  if (SessionOps.beganUnderAnother(context, live))
    throw conflict(
      "another-person",
      "The conversation began before somebody took the agent over: the question is asked only where it runs",
    );
  if (!body.held) return PermissionOps.open(context, live, body, same, now);
  const from = session === null ? body.live : null;
  return context.storage.transactionSync(() => {
    const before = QuestionSql.selectStep(sql, live.id, body.step);
    if (before !== undefined) {
      if (before.digest !== body.digest)
        throw conflict("step-changed", "The same step asked something else");
      // githost ended it, as when its computer slept long enough to look gone, and Claude Code still asks: it's asked
      // anew, so whoever may answer hears of it again. One the plugin ended, or took an answer to, stays as it is.
      if (
        before.takenAt !== null ||
        (before.ended !== "left" &&
          before.ended !== "expired" &&
          before.lateAt === null)
      )
        return { moved: false, id: before.id, held: true, allowed: false };
      // Its laptop slept with it on the screen: it stands as it did, with the answer it has been given meanwhile.
      if (
        LateOps.isLate(before) ||
        // Its words may have gone since: then it's asked anew.
        (before.lateAt !== null &&
          (before.answer === "no" || before.words !== null))
      ) {
        QuestionSql.revive(sql, before.id, { ...body, live: from }, now);
        wrote(context, now);
        return { moved: false, id: before.id, held: true, allowed: false };
      }
      QuestionSql.remove(sql, before.id);
    }
    if (Question.staysThere(body.hidden) && from === null)
      PermissionOps.askedUnsaid(context, live, now);
    // Only on a runner's own token: a window opened by hand can't say which computer it's on.
    if (same !== undefined && from === null) {
      const yes =
        body.uses && before === undefined
          ? PermissionOps.standingYes(context, live, same, now)
          : undefined;
      if (yes !== undefined)
        return { moved: false, id: yes.id, held: true, allowed: true };
      // Told once how to run what was allowed, in place of its person being asked again (githost/githost#1004).
      const near =
        body.uses && body.points && before === undefined
          ? PermissionOps.nearlyAllowed(sql, live, body)
          : undefined;
      if (near !== undefined)
        return { moved: false, ...near, held: true, allowed: false };
      PermissionOps.askedAnew(context, live, same, now);
    }
    LateOps.replacedBy(context, live, body, same);
    if (QuestionSql.selectOpen(sql).length >= Question.MAX_OPEN)
      throw conflict(
        "too-many",
        "Too many questions are open: it's asked only where the agent runs",
      );
    const id = SessionOps.newSessionId();
    QuestionSql.insert(sql, {
      ...body,
      id,
      session: live.id,
      live: from,
      askedAt: now,
      firstAskedAt:
        before === undefined ? null : (before.firstAskedAt ?? before.askedAt),
      whose: live.place === "githost" ? null : (whoseOf(context, live) ?? null),
      same: same ?? null,
      runner: live.place === "githost" || from !== null ? null : live.runner,
    });
    wrote(context, now);
    return { moved: false, id, held: true, allowed: false };
  });
}

/** The question, for the session that asked it: 404 for anybody else, the agent in another session included. */
function itsOwn(
  access: Account.ContextAccess,
  id: string,
  from: Question.From,
): Question.Val {
  const { session } = AccountOps.requireSelf(access);
  const q = QuestionSql.select(access.context.sql, id);
  if (
    q === undefined ||
    (session !== null
      ? session !== q.session
      : from.live === null || from.live !== q.live)
  )
    throw NOT_FOUND();
  return q;
}

/**
 * POST /questions/:id/take: the plugin that asked takes the answer, before it tells Claude Code. Only within
 * TAKE_WITHIN_MS of the press, whether or not the withdrawal has run. Taken again, as when the first reply was
 * lost, it's the same answer until the question is over.
 */
function take(
  access: Account.ContextAccess,
  id: string,
  from: Question.From,
  now: number,
): Question.Taken {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const q = itsOwn(access, id, from);
    const state = Question.stateOf(q, now);
    if (
      q.answer === null ||
      (state !== "sending" && state !== "taken") ||
      !standing(context, q, liveOf(context))
    )
      return { answer: null };
    if (state === "sending") {
      QuestionSql.setTaken(context.sql, id, now);
      wrote(context, now);
    }
    const reply = q.answer === "reply";
    return {
      answer: {
        answer: q.answer,
        words: reply ? null : q.words,
        replies: reply ? QuestionReplyOps.repliesOf(q) : null,
        digest: q.digest,
      },
    };
  });
}

/**
 * POST /questions/:id/over: the plugin saw how it ended. Where githost had given up on it, that's put right; who
 * answered never changes.
 */
function over(
  access: Account.ContextAccess,
  id: string,
  body: Question.OverBody,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (PermissionSql.select(context.sql, id) !== undefined) {
      PermissionOps.over(access, id, body, now);
      return;
    }
    const q = itsOwn(access, id, body);
    // Its laptop woke with it on the screen, and somebody answered it there first: nobody is asked for it any more.
    if (LateOps.isLate(q)) {
      QuestionSql.endThere(context.sql, id, body.how, now);
      wrote(context, now, true);
      return;
    }
    if (q.endedAt !== null) QuestionSql.setEnded(context.sql, id, body.how);
    else {
      // Before its words go.
      QuestionReplyOps.keep(context, q, body.how, now);
      QuestionSql.end(context.sql, id, body.how, now);
      wrote(context, now);
    }
    if (
      body.result !== null &&
      QuestionSql.setResult(context.sql, id, body.result)
    )
      wrote(context, now, true);
  });
}

/** Who may read an agent's questions and answer them, and its live session as that was judged. */
interface Answerer {
  readonly principal: SessionOps.MachineOpener["principal"];
  readonly live: Session.Val | undefined;
}

/**
 * Who may answer: whoever may type where the agent runs, since that's what an answer does. The machine rule
 * (requireMachineOpener: a person in its chain, in full, and on somebody's Claude login only they), and
 * besides, on a person's own computer or codespace only that person: having made the agent doesn't let anybody
 * run a command on somebody else's. An organization's computer, like githost's, is nobody's in particular. At most 2
 * calls.
 */
async function requireAnswerer(
  access: Account.ContextAccess,
): Promise<Answerer> {
  const { principal } = await SessionOps.requireMachineOpener(access);
  const answerer = { principal, live: liveOf(access.context) };
  if (!(await isTheirs(access, answerer))) throw theirComputer();
  return answerer;
}

const theirComputer = (): HttpError =>
  new HttpError({
    status: 403,
    type: "their-computer",
    message:
      "It's running on somebody else's computer, so only they can read what it asks there and answer",
  });

/** Whose computer or codespace a session is on: a person's id, or an organization's. */
const whoseOf = (
  context: Account.Context,
  live: Session.Val,
): number | undefined =>
  (Machine.onMachine(live.runner)
    ? MachineSql.selectSessionMachine(context.sql, live.accountId, live.id)
        ?.askedId
    : live.runnerOwnerId) ?? undefined;

/** Which of the places in `whose` are this person's, or an organization's and so nobody's in particular (1). */
async function placesOf(
  context: Account.Context,
  person: number,
  whose: readonly (number | null)[],
): Promise<(place: number | null) => boolean> {
  const others = [...new Set(whose)].filter(
    (w): w is number => w !== null && w !== person,
  );
  const known =
    others.length === 0
      ? undefined
      : await accountsByIds(context.directory, others);
  return (place) =>
    place !== null &&
    (place === person || known?.get(place)?.type === "Organization");
}

/** Which of these, that nothing holds, are this person's to read: all but what somebody else's own computer asked (1). */
async function seesUnheld(
  context: Account.Context,
  person: number,
  all: readonly Permission.Val[],
): Promise<(q: Permission.Val) => boolean> {
  const theirs = await placesOf(
    context,
    person,
    all.map((q) => q.whose),
  );
  return (q) => q.whose === null || theirs(q.whose);
}

/** Whether where the agent runs now is this person's, or nobody's in particular (1). */
async function isTheirs(
  { context }: Account.ContextAccess,
  { principal, live }: Answerer,
): Promise<boolean> {
  if (live === undefined || live.place === "githost") return true;
  const whose = whoseOf(context, live) ?? null;
  return (await placesOf(context, principal.id, [whose]))(whose);
}

/** What somebody answered through, for anyone but them once it's over: which token or app of theirs it was is left out. */
const throughFor = (
  through: Question.Through | null,
  whole: boolean,
): Question.Through | null =>
  whole || through === null
    ? through
    : { kind: through.kind, id: null, name: null };

/**
 * As `reader` sees it. Once it's over, everybody who may type where the agent runs now reads that it was asked,
 * whoever's computer it was on: so without the digest, which a guess at a short command can be tried against, and
 * without which token or app of theirs somebody answered through, but to whoever that was.
 */
const viewOf = (
  q: Question.Val,
  now: number,
  reader: number,
): Question.View => {
  const {
    live: _l,
    step: _t,
    words: _w,
    whose: _o,
    lateAt: _a,
    same: _s,
    runner: _r,
    ...shown
  } = q;
  const late = LateOps.isLate(q);
  const theirs = q.endedAt === null || late || q.answeredBy === reader;
  return {
    ...shown,
    digest: theirs ? q.digest : null,
    held: !late,
    message: q.ended === "told" ? LateOps.messageOf(q.id) : null,
    rule: null,
    goodUntil: null,
    saidNo: null,
    through: throughFor(q.through, theirs),
    state: Question.stateOf(q, now),
    can: Question.answersTo(q, now),
  };
};

/**
 * Tell the plugin that asked that there's an answer, or with `until` null only ask, and whether it's there: null where
 * its Inbox can't tell (1).
 */
async function tellPlugin(
  access: Account.ContextAccess,
  q: Question.Val,
  until: number | null,
): Promise<boolean | null> {
  const { env, entity } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "question-answered",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  const { hears } = await InboxClient.questionAnswered(
    { InboxDomain: env.InboxDomain, token },
    { accountId: entity.accountId },
    {
      sessionId: q.session,
      ...(q.live === null ? {} : { live: q.live }),
      until,
    },
  );
  return hears === "unknown" ? null : hears !== "nobody";
}

/** How many that ended a page is given. */
const ENDED_SHOWN = 20;

/**
 * GET /questions: for whoever may answer them (requireAnswerer), and with one open, whether its plugin is there (1).
 * What it asked on githost's own machine, and went on without, is theirs to answer and a yes to take back wherever it
 * has gone since: on somebody else's computer, those alone.
 */
async function list(
  access: Account.ContextAccess,
  now: number,
): Promise<Question.List> {
  const { context } = access;
  const { principal } = await SessionOps.requireMachineOpener(access);
  const live = liveOf(context);
  const theirs = await isTheirs(access, { principal, live });
  const kept = QuestionSql.selectLate(context.sql).filter(
    (q) => LateOps.isLate(q) && LateOps.stands(context, live, q),
  );
  const unheldOpen = PermissionSql.selectOpen(context.sql);
  const unheldEnded = PermissionSql.selectEnded(context.sql, ENDED_SHOWN);
  const places = await placesOf(context, principal.id, [
    ...kept.map((q) => q.whose),
    ...[...unheldOpen, ...unheldEnded].map((q) => q.whose),
  ]);
  const isUnheldTheirs = (q: Permission.Val): boolean =>
    q.whose === null || places(q.whose);
  const unheldTheirs = unheldOpen.filter(isUnheldTheirs);
  const answerable = kept.filter((q) => places(q.whose));
  const ranOut = (q: Question.Val): boolean => LateOps.ranOut(context, live, q);
  const late = answerable.filter((q) => !ranOut(q));
  if (!theirs && answerable.length === 0 && unheldTheirs.length === 0)
    throw theirComputer();
  const open = [
    ...(theirs
      ? QuestionSql.selectOpen(context.sql).filter((q) =>
          standing(context, q, live),
        )
      : []),
    ...answerable
      .filter(ranOut)
      .map((q): Question.Val => ({ ...q, ended: null, endedAt: null })),
  ];
  const [first] = open;
  const there =
    first === undefined
      ? null
      : await tellPlugin(access, first, null).catch((error: unknown) => {
          console.error(
            failureLine("questions: asking whether its plugin is there", error),
          );
          return null;
        });
  const { sql } = context;
  const unheld = (q: Permission.Val): Question.View =>
    PermissionOps.viewOf(context, q, principal.id);
  return {
    open: [
      ...[
        ...open.map((q) => viewOf(q, now, principal.id)),
        ...unheldTheirs.map(unheld),
      ].toSorted((a, b) => a.askedAt - b.askedAt),
      // After what it's held up by now.
      ...late.map((q) => viewOf(q, now, principal.id)),
    ],
    ended: [
      ...(theirs ? QuestionSql.selectEnded(sql, ENDED_SHOWN) : [])
        .filter((q) => !LateOps.isLate(q))
        .map((q) => viewOf(q, now, principal.id)),
      ...unheldEnded.filter(isUnheldTheirs).map(unheld),
    ]
      .toSorted((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
      .slice(0, ENDED_SHOWN),
    there,
  };
}

/** The program a person says something through, as their messages name it. */
const viaFor = (
  principal: Answerer["principal"],
): { readonly via?: string | undefined } => {
  const via = viaOf(principal);
  return via === undefined ? {} : { via };
};

function throughOf(principal: Answerer["principal"]): Question.Through {
  const { credential } = principal;
  switch (credential.kind) {
    case "token":
      return {
        kind: "token",
        id: credential.id,
        name: credential.via ?? null,
      };
    case "connector":
      return { kind: "connector", id: null, name: credential.app };
    default:
      return { kind: credential.kind, id: null, name: null };
  }
}

/**
 * POST /questions/:id/answer. It's kept, then its plugin is told; where that has gone for sure, the answer is
 * withdrawn at once, so whoever gave it isn't left waiting. A plugin that can't be asked about has its
 * TAKE_WITHIN_MS all the same. At most 3 calls.
 */
async function answer(
  access: Account.ContextAccess,
  id: string,
  body: Question.AnswerBody,
): Promise<Question.Answered> {
  const { context } = access;
  const { sql } = context;
  // One nothing holds is of githost's own machine, wherever the agent is now; or a yes that waits for somebody's own
  // computer, and then theirs alone.
  const unheld = PermissionSql.select(sql, id);
  if (unheld !== undefined) {
    const { principal } = await SessionOps.requireMachineOpener(access);
    if (!(await seesUnheld(context, principal.id, [unheld]))(unheld))
      throw theirComputer();
    return {
      question: PermissionOps.viewOf(
        context,
        PermissionOps.answer(access, principal, id, body, Date.now()),
        principal.id,
      ),
      // Nothing waits there for it: the agent hears of it as a message.
      there: true,
    };
  }
  const asked = QuestionSql.select(sql, id);
  const ranOut = (q: Question.Val): boolean =>
    LateOps.ranOut(context, liveOf(context), q);
  if (
    asked !== undefined &&
    (LateOps.isLate(asked) || asked.lateAt !== null) &&
    !ranOut(asked)
  ) {
    const q = await LateOps.answer(access, id, body);
    return {
      question:
        "usedStep" in q
          ? PermissionOps.viewOf(context, q, q.answeredBy ?? 0)
          : viewOf(q, Date.now(), q.answeredBy ?? 0),
      // Nothing waits there for it: the agent hears of it as a message.
      there: true,
    };
  }
  const { principal, live: judged } = await requireAnswerer(access);
  // After the calls: when it was pressed, as its 30 seconds count it.
  const now = Date.now();
  const pressed = body.answer;
  if (pressed === "back")
    throw conflict("not-here", "There's no yes to take back");
  const kept = context.storage.transactionSync(() => {
    const found = QuestionSql.select(sql, id);
    if (found === undefined) throw NOT_FOUND();
    if (found.input !== null && ranOut(found))
      QuestionSql.revive(sql, id, { ...found, input: found.input }, now);
    const q = QuestionSql.select(sql, id) ?? found;
    const live = liveOf(context);
    // Judged of the session it's from, and of no other the agent may have gone on in since.
    if (
      q.endedAt !== null ||
      judged?.id !== q.session ||
      !standing(context, q, live)
    )
      throw conflict("over", "It isn't waiting for this any more");
    if (q.digest !== body.digest)
      throw conflict("changed", "That isn't what it asks");
    const state = Question.stateOf(q, now);
    if (state === "sending" || state === "taken")
      throw conflict("answered", "Somebody has answered this already");
    if (!Question.answersTo(q, now).includes(pressed))
      throw Question.answersTo(q, now).length === 0
        ? conflict("not-here", "This one is answered where the agent runs")
        : conflict(
            "hidden",
            pressed === "reply"
              ? "It doesn't take a reply here"
              : "Not all of this can be shown, so it can only be allowed where the agent runs",
          );
    if (body.replies !== null) QuestionReplyOps.requireFits(q, body.replies);
    QuestionSql.setAnswer(sql, id, {
      answer: pressed,
      words: body.replies === null ? body.words : JSON.stringify(body.replies),
      by: principal.id,
      through: throughOf(principal),
      at: now,
    });
    wrote(context, now);
    return q;
  });
  const there = await tellPlugin(
    access,
    kept,
    now + Question.TAKE_WITHIN_MS,
  ).catch((error: unknown) => {
    console.error(
      failureLine("questions: telling its plugin of an answer", error),
    );
    return null;
  });
  if (there === false)
    context.storage.transactionSync(() => {
      QuestionSql.withdraw(sql, id, now);
      wrote(context, Date.now());
    });
  const after = QuestionSql.select(sql, id);
  if (after === undefined) throw NOT_FOUND();
  // Taken after all: it was there.
  return {
    question: viewOf(after, Date.now(), principal.id),
    there: there !== false || after.takenAt !== null,
  };
}

export {
  answer,
  list,
  liveOf,
  lookNow,
  open,
  over,
  parseAnswerBody,
  parseFrom,
  parseOpenBody,
  parseOverBody,
  parseUseBody,
  placesOf,
  settle,
  sha256Of,
  standing,
  take,
  theirComputer,
  throughFor,
  throughOf,
  viaFor,
  wrote,
};
