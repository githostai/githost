// What an agent asked and its session then fell asleep on, answered later (githost/githost#1004): an agent asks in the
// evening, and its person reads it in the morning.
//
// The session no longer waits for it, so an answer goes to the agent as a message from them, which wakes it, on this
// computer or another. An answer to a question of its own, "Which database?", allows nothing. A yes to a step waits for
// the agent to ask for the very same step again on that computer (PermissionOps.keepLate), and is that question's from
// then on: under its id, and gone from here.
//
// One case is told apart. A laptop whose lid was closed may still have the question on its screen, though githost took
// the session for gone. Its plugin asks the same step again once it's back (QuestionOps.open). The question then stands
// again under its own id, and with the answer it was given meanwhile, so Claude Code goes on. The agent hears the
// message as well. Holding that back until the laptop returned would keep the agent from going on anywhere else.
import { askedTool, mayAllow, partOf } from "@githost/lib/asked-tool";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import type * as Session from "../session/session.ts";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import type * as Permission from "./permission.ts";
import * as PermissionOps from "./permission-ops.ts";
import * as Question from "./question.ts";
import * as QuestionOps from "./question-ops.ts";
import * as QuestionReplyOps from "./question-reply-ops.ts";
import * as QuestionSql from "./question-sql.ts";

const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });

/** Whether nobody has answered it, and somebody still can. */
const isLate = (q: Question.Val): boolean =>
  q.endedAt !== null && q.input !== null;

/**
 * The oldest of `late` that `person` may answer: asked on their computer or codespace, or on one of its organization's.
 */
const oldestFor = (
  context: Account.Context,
  late: readonly Question.Val[],
  person: number,
): Question.Val | undefined =>
  late.find((q) => q.whose === person || q.whose === context.entity.ownerId);

/** Whether the agent and its person are still those of when it was asked, and the conversation it's from is kept. */
const itsOwnStill = (context: Account.Context, q: Question.Val): boolean => {
  const { retiredAt, revokedAt } = context.entity;
  const { keepDays, deletedAt } = TranscriptOps.transcriptOf(
    context,
    q.session,
  );
  return (
    retiredAt === null &&
    revokedAt === null &&
    keepDays !== 0 &&
    deletedAt === null &&
    !SessionOps.beforeItsPerson(context, q.askedAt)
  );
};

/** Whether what's kept of `q` may still be read, and used: its session is the agent's, and nothing has parted them. */
const stands = (
  context: Account.Context,
  live: Session.Val | undefined,
  q: Question.Val,
): boolean => live?.id === q.session && itsOwnStill(context, q);

/**
 * Whether `q` has only run out, in a window that still has it open. The agent stands still for it there, so it's shown
 * as open (QuestionOps.list), and an answer goes there as ever.
 */
const ranOut = (
  context: Account.Context,
  live: Session.Val | undefined,
  q: Question.Val,
): boolean =>
  isLate(q) && q.ended === "expired" && QuestionOps.standing(context, q, live);

/**
 * Whether `q`, which is over for its session as `how`, can still be answered: a reply to a question of its own, or a yes
 * to a step that was shown whole, where githost can tell which computer that was on.
 */
const goesLate = (
  context: Account.Context,
  q: Question.Val,
  how: Question.Ended,
  live: Session.Val | undefined,
): how is "left" | "expired" =>
  // Ended, or in another session: somebody stopped the agent, or it went on without this.
  live?.id === q.session &&
  (how === "expired" || (how === "left" && live.state === "asleep")) &&
  q.takenAt === null &&
  q.whose !== null &&
  // As if nobody had answered: an answer nobody took wasn't one.
  Question.answersTo(
    { ...q, endedAt: null, answeredAt: null, missedAt: null },
    0,
  ).some(
    (a) =>
      a === "reply" ||
      (a === "yes" &&
        q.same !== null &&
        q.runner !== null &&
        q.folder !== null),
  ) &&
  itsOwnStill(context, q);

/**
 * Those kept past their session, as they stand now, in the caller's transaction (QuestionOps.settle): the ones that can
 * still be answered, the oldest first. What nobody can answer any more, and no step can come back for, loses its words.
 */
function settle(
  context: Account.Context,
  live: Session.Val | undefined,
): readonly Question.Val[] {
  const { sql } = context;
  const stand = QuestionSql.selectLate(sql).filter((q) => {
    const kept = stands(context, live, q);
    if (!kept) QuestionSql.forget(sql, q.id);
    else if (q.ended === "expired" && live?.state !== "running")
      QuestionSql.setLeft(sql, q.id);
    return kept;
  });
  const past = stand.length - Question.MAX_LATE;
  for (const q of stand.slice(0, Math.max(0, past)))
    QuestionSql.forget(sql, q.id);
  return stand.slice(Math.max(0, past)).filter(isLate);
}

/**
 * The agent asks the very same thing in another step, or one command by itself out of the several it asked for at once:
 * that one is the question now. A longer one that `live` still stands still for stays, though, as where a subagent asks
 * for the shorter: its command waits for an answer. In the caller's transaction.
 */
function replacedBy(
  context: Account.Context,
  live: Session.Val,
  body: Pick<Question.OpenBody, "tool" | "input" | "digest" | "folder">,
  same: string | undefined,
): void {
  for (const q of QuestionSql.selectLate(context.sql))
    if (
      isLate(q) &&
      ((q.tool === body.tool && q.digest === body.digest) ||
        (q.same !== null && q.same === same) ||
        (q.folder === body.folder &&
          partOf(body, q) &&
          !ranOut(context, live, q)))
    )
      QuestionSql.remove(context.sql, q.id);
}

/** The id of the message an answer became. Hex, as a message's id is, and none of permission-ops.ts's three. */
const messageOf = (id: string): string => id + "d";

/** The bytes kept for the message's first line, and the lines between its parts. */
const ABOUT = 64;

/**
 * What the agent reads: that it's about what it asked earlier, so that one which had the same answer in its session
 * doesn't take it for a second decision; what it asked, quoted; and what its person said to it.
 */
function textOf(
  q: Question.Val,
  body: Question.AnswerBody,
  now: number,
): string {
  const { asks } = askedTool(q.tool, q.input);
  const about =
    "About what you asked " +
    PermissionOps.spanOf(now - (q.firstAskedAt ?? q.askedAt)) +
    " before this message:";
  if (body.replies !== null)
    return (
      about +
      "\n\n" +
      QuestionReplyOps.textOf(
        asks,
        body.replies,
        QuestionReplyOps.MAX_TEXT - ABOUT,
      )
    );
  return [
    about,
    QuestionReplyOps.cut(
      QuestionReplyOps.quoted(asks.map((a) => a.question).join("\n")),
      QuestionReplyOps.MAX_TEXT - QuestionReplyOps.MAX_OWN - ABOUT,
    ),
    body.words ?? "",
  ].join("\n\n");
}

/**
 * After an answer, in its transaction: with nothing else to be answered, the agent waits for nobody. Its computer's last
 * word is still that something is asked, and it may be gone until morning. Back, it says again what's so. That nobody is
 * signed in to Claude there is no question, and stays.
 */
function answered(context: Account.Context, now: number): void {
  const live = QuestionOps.liveOf(context);
  if (
    live?.state === "asleep" &&
    live.asking !== null &&
    live.asking.for !== "sign-in" &&
    settle(context, live).length === 0
  )
    SessionSql.setAsking(context.sql, live, null);
  QuestionOps.wrote(context, now, true);
}

/**
 * POST /questions/:id/answer, for one that's late: only whoever's computer it was asked on, or anybody who may open the
 * agent's machine where that's an organization's. The agent hears of it as a message, queued in the step that keeps it.
 * One closed without a word sends nothing, and wakes nobody. At most 3 calls.
 */
async function answer(
  access: Account.ContextAccess,
  id: string,
  body: Question.AnswerBody,
): Promise<Question.Val | Permission.Val> {
  const { context } = access;
  const { sql } = context;
  const { principal } = await SessionOps.requireMachineOpener(access);
  const asked = QuestionSql.select(sql, id);
  const theirs = await QuestionOps.placesOf(context, principal.id, [
    asked?.whose ?? null,
  ]);
  const now = Date.now();
  return context.storage.transactionSync(() => {
    const q = QuestionSql.select(sql, id);
    if (q === undefined || !theirs(q.whose)) throw QuestionOps.theirComputer();
    // Settled as it's written, so what ended since the page was read is over.
    const live = QuestionOps.liveOf(context);
    if (!settle(context, live).some((l) => l.id === id))
      throw q.lateAt === null
        ? conflict("over", "It isn't waiting for this any more")
        : conflict("answered", "Somebody has answered this already");
    if (q.digest !== body.digest)
      throw conflict("changed", "That isn't what it asks");
    const step = mayAllow(q.tool, q.input);
    if (body.answer === "back" || body.answer === (step ? "reply" : "yes"))
      throw conflict(
        "not-here",
        step ? "It takes a yes or a no" : "It takes a reply, or to be closed",
      );
    if (body.answer === "yes") {
      QuestionSql.remove(sql, id);
      const kept = PermissionOps.keepLate(context, q, principal, now);
      answered(context, now);
      return kept;
    }
    if (body.replies !== null) QuestionReplyOps.requireFits(q, body.replies);
    QuestionReplyOps.requireShort(body.words);
    // The agent stopped for a step, and hears a no to it with or without words.
    const said = step || body.replies !== null || body.words !== null;
    if (step)
      PermissionOps.say(
        context,
        q,
        "no",
        PermissionOps.byOf(principal),
        body.words,
        now,
        messageOf(q.id),
      );
    else if (said)
      QueueSql.enqueue<PermissionOps.SaidMessage>(
        sql,
        {
          type: "question/said",
          said: {
            id: messageOf(q.id),
            by: PermissionOps.byOf(principal),
            text: textOf(q, body, now),
          },
        },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
      );
    QuestionSql.setLateAnswer(sql, id, {
      ended: said ? "told" : "refused",
      answer: body.answer,
      words: body.replies === null ? body.words : JSON.stringify(body.replies),
      by: principal.id,
      through: QuestionOps.throughOf(principal),
      at: now,
    });
    answered(context, now);
    return QuestionSql.select(sql, id) ?? q;
  });
}

export {
  answer,
  goesLate,
  isLate,
  messageOf,
  oldestFor,
  ranOut,
  replacedBy,
  settle,
  stands,
};
