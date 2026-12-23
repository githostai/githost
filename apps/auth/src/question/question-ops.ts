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
import { accountsByIds } from "@githost/directory/read";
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

/** As many replies as a body may hold; Claude Code asks four at once at most. */
const MAX_REPLIES = 20;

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
  if (!isName(step) || !isName(tool)) throw invalid("step and tool: names");
  if (
    typeof input !== "string" ||
    new TextEncoder().encode(input).length > Question.MAX_INPUT
  )
    throw invalid(
      "input: a string of at most " + String(Question.MAX_INPUT) + " bytes",
    );
  if (!isDigest(digest)) throw invalid("digest: input's SHA-256, in hex");
  if (hidden !== said) throw invalid("hidden: " + Question.HIDDEN.join(", "));
  // Its person hasn't turned on answering from here: nothing of what's asked is to be kept.
  const off = hidden === "off";
  if (off && input !== "") throw invalid("input: empty where hidden is off");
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
  };
}

/** POST /questions/:id/over's body. */
function parseOverBody(body: unknown): Question.OverBody {
  const from = parseFrom(body);
  const said: unknown = isRecord(body) ? body.how : undefined;
  const how = Question.SAID.find((s) => s === said);
  if (how === undefined) throw invalid("how: " + Question.SAID.join(", "));
  return { ...from, how };
}

/** A reply's own part: whether it answers what was asked is judged beside that (QuestionReplyOps.requireFits). */
function parseReplies(given: unknown): readonly Question.Reply[] {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_REPLIES)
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
  if (answer !== "yes" && answer !== "no" && answer !== "reply")
    throw invalid("answer: yes, no or reply");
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
 * withdrawn, whoever may answer is told once it has stood a while (QuestionNoticeOps.look), and the session says since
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
  if (rows.length === 0 && !wrote) return false;
  const left: Question.Val[] = [];
  for (const q of rows) {
    const how = overBy(context, q, live, now);
    if (how !== undefined) {
      QuestionSql.end(sql, q.id, how, now);
      continue;
    }
    if (q.answeredAt !== null && Question.stateOf(q, now) === "missed")
      QuestionSql.withdraw(sql, q.id, q.answeredAt);
    left.push(q);
  }
  if (left.length > 0)
    QueueSql.ensure(
      sql,
      { type: "question/look" },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: Math.min(...left.map((q) => nextOf(q, now))),
      },
    );
  // The last one waiting ends it, whichever of the agent's helpers asked.
  const waiting = left.filter((q) => q.takenAt === null);
  QuestionNoticeOps.look(context, live, waiting, now);
  return (
    live !== undefined &&
    SessionSql.setQuestionSince(sql, live, waiting[0]?.askedAt ?? null)
  );
}

/** After a write to a question, in its transaction. */
function wrote(context: Account.Context, now: number): void {
  if (settle(context, liveOf(context), now, true))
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
  // nor once somebody has deleted what was kept.
  const kept = TranscriptOps.transcriptOf(context, live.id);
  if (
    kept.keepDays === 0 ||
    kept.deletedAt !== null ||
    (live.place !== "githost" && !body.noRule) ||
    (Machine.onMachine(live.runner) &&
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
  return context.storage.transactionSync(() => {
    const same = QuestionSql.selectStep(sql, live.id, body.step);
    if (same !== undefined) {
      if (same.digest !== body.digest)
        throw conflict("step-changed", "The same step asked something else");
      // githost ended it, as when its computer slept long enough to look gone, and Claude Code still asks: it's asked
      // anew, so whoever may answer hears of it again. One the plugin ended, or took an answer to, stays as it is.
      if (
        same.takenAt !== null ||
        (same.ended !== "left" && same.ended !== "expired")
      )
        return { moved: false, id: same.id };
      QuestionSql.remove(sql, same.id);
    }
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
      live: session === null ? body.live : null,
      askedAt: now,
    });
    wrote(context, now);
    return { moved: false, id };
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
    const q = itsOwn(access, id, body);
    if (q.endedAt !== null) {
      QuestionSql.setEnded(context.sql, id, body.how);
      return;
    }
    // Before its words go.
    QuestionReplyOps.keep(context, q, body.how, now);
    QuestionSql.end(context.sql, id, body.how, now);
    wrote(context, now);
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
  const { context } = access;
  const live = liveOf(context);
  if (live === undefined || live.place === "githost")
    return { principal, live };
  const whose = Machine.onMachine(live.runner)
    ? MachineSql.selectSessionMachine(context.sql, live.accountId, live.id)
        ?.askedId
    : live.runnerOwnerId;
  if (whose === principal.id) return { principal, live };
  const owner =
    whose === undefined || Machine.onMachine(live.runner)
      ? undefined
      : (await accountsByIds(context.directory, [whose])).get(whose);
  if (owner?.type !== "Organization")
    throw new HttpError({
      status: 403,
      type: "their-computer",
      message:
        "It's running on somebody else's computer, so only they can read what it asks there and answer",
    });
  return { principal, live };
}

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
  const { session: _s, live: _l, step: _t, words: _w, ...shown } = q;
  const theirs = q.endedAt === null || q.answeredBy === reader;
  return {
    ...shown,
    digest: theirs ? q.digest : null,
    through:
      theirs || q.through === null
        ? q.through
        : { kind: q.through.kind, id: null, name: null },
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

/** GET /questions: for whoever may answer them (requireAnswerer), and with one open, whether its plugin is there (1). */
async function list(
  access: Account.ContextAccess,
  now: number,
): Promise<Question.List> {
  const { live, principal } = await requireAnswerer(access);
  const { context } = access;
  const open = QuestionSql.selectOpen(context.sql).filter((q) =>
    standing(context, q, live),
  );
  const [first] = open;
  const there =
    first === undefined
      ? null
      : await tellPlugin(access, first, null).catch((error: unknown) => {
          console.error("questions: asking whether its plugin is there", error);
          return null;
        });
  return {
    open: open.map((q) => viewOf(q, now, principal.id)),
    ended: QuestionSql.selectEnded(context.sql, ENDED_SHOWN).map((q) =>
      viewOf(q, now, principal.id),
    ),
    there,
  };
}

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
  const { principal, live: judged } = await requireAnswerer(access);
  const { context } = access;
  const { sql } = context;
  // After the calls: when it was pressed, as its 30 seconds count it.
  const now = Date.now();
  const kept = context.storage.transactionSync(() => {
    const q = QuestionSql.select(sql, id);
    if (q === undefined) throw NOT_FOUND();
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
    if (!Question.answersTo(q, now).includes(body.answer))
      throw Question.answersTo(q, now).length === 0
        ? conflict("not-here", "This one is answered where the agent runs")
        : conflict(
            "hidden",
            body.answer === "reply"
              ? "It doesn't take a reply here"
              : "Not all of this can be shown, so it can only be allowed where the agent runs",
          );
    if (body.replies !== null) QuestionReplyOps.requireFits(q, body.replies);
    QuestionSql.setAnswer(sql, id, {
      answer: body.answer,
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
    console.error("questions: telling its plugin of an answer", error);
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
  lookNow,
  open,
  over,
  parseAnswerBody,
  parseFrom,
  parseOpenBody,
  parseOverBody,
  settle,
  take,
};
