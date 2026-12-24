// What a person says to a question of the agent's own, "Which database?" with three choices (githost/githost#948). It
// allows nothing: Claude Code goes on with it as if they had picked it where the agent runs.
//
// Once Claude Code has gone on with it, it's kept at the agent's home as a message from them to the agent, read by
// whoever reads those, so "you chose Postgres" is there a week later. The question here loses its words all the same.
// It never goes through the agent's Inbox: the agent has it already, and it mustn't wake it.
//
// A no to a step it asked to take is kept the same way, so that whoever comes back tomorrow finds that it asked and was
// told no. The step itself isn't in it: more people read an agent's messages than may read what it runs, and its session
// has all of it.
import { failureLine } from "@githost/lib/failure-line";
import { askedTool, type AskedQuestion } from "@githost/lib/asked-tool";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as Session from "../session/session.ts";
import { signService } from "../sign.ts";
import * as TranscriptAnswers from "../transcript/transcript-answers.ts";
import type * as Question from "./question.ts";

/** A message's most bytes at the agent's home (its Timeline.MAX_TEXT). */
const MAX_TEXT = 16 * 1024;
/** Of those, the most that may be the person's own. The agent's are cut to what's left. */
const MAX_OWN = 12 * 1024;
/** Tries at a home that doesn't take it, over about three hours, before it's let go. */
const KEEP_TRIES = 40;

const CUT = "… (cut)";

/** question/keep: what was replied, on its way to the agent's home. */
interface KeepMessage {
  readonly type: "question/keep";
  readonly kept: TenantClient.Timeline.Answered;
  /** Failures before this try. */
  readonly attempt?: number | undefined;
}

const keepPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "tidying",
  why: "The question's words go in the step that queues this, so it's all that keeps what a person answered: lost, their conversation with the agent has a gap where they decided something. The agent has the answer whatever becomes of it. The receiver never throws: a home that refuses or doesn't answer is asked again with backoff, a 404 or a 403 too, since one still on the last release doesn't know the route; after KEEP_TRIES it's logged and let go. Its id is the question's, so a repeat keeps it once.",
  cost: 1,
  rows: { read: 5, written: 4 },
};

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** `text` in at most `most` bytes, never through a character, and said to be cut where it is. */
function cut(text: string, most: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= most) return text;
  const { read } = new TextEncoder().encodeInto(
    text,
    new Uint8Array(Math.max(0, most - bytesOf(CUT))),
  );
  return text.slice(0, read) + CUT;
}

const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** The agent's words, each line marked as quoted, so that none of them reads as the person's. */
const quoted = (text: string): string =>
  text
    .split(LINE_END)
    .map((line) => "> " + line)
    .join("\n");

/** What was replied to `q`, as it's kept until the question is over. */
const repliesOf = (q: Question.Val): readonly Question.Reply[] =>
  JSON.parse(q.words ?? "[]") as readonly Question.Reply[];

/** That a reply answers what `q` asks: each question once, in order, with choices it gave, words, or both. */
function requireFits(
  q: Question.Val,
  replies: readonly Question.Reply[],
): void {
  const { asks } = askedTool(q.tool, q.input);
  if (replies.length !== asks.length)
    throw invalid("replies: one for each question");
  for (const [i, ask] of asks.entries()) {
    const { picked, words } = replies[i] ?? { picked: [], words: null };
    if (
      new Set(picked).size !== picked.length ||
      picked.some((p) => p >= ask.choices.length)
    )
      throw invalid("picked: a choice it gave, each once");
    if (picked.length > 1 && !ask.several)
      throw invalid("picked: only one, to a question that takes one");
    if (picked.length === 0 && words === null)
      throw invalid("replies: a choice, words or both, to each question");
  }
  // Said now, while they can still shorten it. What the agent asked, they can't.
  if (replies.reduce((n, r) => n + bytesOf(r.words ?? ""), 0) > MAX_OWN)
    throw invalid(
      "words: at most " + String(MAX_OWN) + " bytes in all of the replies",
    );
}

/** Said now, while they can still shorten it: a message that's too long is never taken. */
function requireShort(words: string | null): void {
  if (bytesOf(words ?? "") > MAX_OWN)
    throw invalid("words: at most " + String(MAX_OWN) + " bytes");
}

/**
 * The message: each question quoted, the choices picked by name, and then the person's own words, as they wrote them.
 * In at most `room` bytes.
 */
function textOf(
  asks: readonly AskedQuestion[],
  replies: readonly Question.Reply[],
  room: number = MAX_TEXT,
): string {
  const own = replies.reduce((n, r) => n + bytesOf(r.words ?? ""), 0);
  // Two parts for each question are the agent's words, and the lines between the parts take a few bytes.
  const share = Math.floor((room - own) / (asks.length * 2)) - 8;
  return asks
    .flatMap((ask, i) => {
      const { picked, words } = replies[i] ?? { picked: [], words: null };
      const chose = picked.flatMap((p) => {
        const label = ask.choices[p]?.label;
        // On one line and as one string, so that none of its words reads as the person's.
        return label === undefined
          ? []
          : [JSON.stringify(label.replace(LINE_END, " "))];
      });
      return [
        cut(quoted(ask.question), share),
        ...(chose.length === 0
          ? []
          : [cut("Chose: " + chose.join(", "), share)]),
        ...(words === null ? [] : [words]),
      ];
    })
    .join("\n\n");
}

/** What `q`'s person said to it, as it's kept; undefined for what leaves nothing to read later. */
function saidTo(q: Question.Val, how: Question.Said): string | undefined {
  const { asks, kind } = askedTool(q.tool, q.input);
  if (how === "allowed" && q.answer === "reply")
    return asks.length === 0 ? undefined : textOf(asks, repliesOf(q));
  if (how !== "refused" || q.answer !== "no") return undefined;
  const words = q.words === null ? [] : [q.words];
  if (kind !== "question") {
    const no =
      kind === "command"
        ? "No to the command you asked to run."
        : "No to the step you asked to take.";
    // Their own words stand apart from githost's, as they do from a question's.
    return words.length === 0 ? no : [quoted(no), ...words].join("\n\n");
  }
  // Closed without a word, it says nothing.
  return words.length === 0
    ? undefined
    : [
        ...(asks.length === 0
          ? []
          : [
              cut(
                quoted(asks.map((a) => a.question).join("\n")),
                MAX_TEXT - MAX_OWN - 8,
              ),
            ]),
        ...words,
      ].join("\n\n");
}

/**
 * In the transaction that ends `q`, before its words go: what a person replied, or that they said no, is on its way to
 * the agent's home. Only an answer that was taken, once the plugin says Claude Code went on with it, and from what was
 * kept here: somebody may have answered where the agent runs just as this one was taken.
 */
function keep(
  context: Account.Context,
  q: Question.Val,
  how: Question.Said,
  now: number,
): void {
  if (
    // The agent has it as a message already (late-ops.ts).
    q.lateAt !== null ||
    q.takenAt === null ||
    q.answeredAt === null ||
    q.answeredBy === null
  )
    return;
  const text = saidTo(q, how);
  if (text === undefined) return;
  QueueSql.enqueue<KeepMessage>(
    context.sql,
    {
      type: "question/keep",
      kept: {
        id: "question-" + q.id,
        by: q.answeredBy,
        text,
        via: q.through?.name ?? null,
        at: q.answeredAt,
        heardAt: now,
        session: q.session,
        // What the agent says next is found by it. A helper's own conversation isn't the agent's.
        ...(q.helper === null
          ? { delivery: TranscriptAnswers.deliveryOfCall(q.step) }
          : {}),
      },
    },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** The question/keep message: the agent's home keeps it (1). Never throws. */
async function send(
  context: Account.Context,
  message: KeepMessage,
): Promise<void> {
  const { env, entity } = context;
  if (entity.type !== "Bot") return;
  const attempt = message.attempt ?? 0;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "answer-kept",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid: crypto.randomUUID(),
    });
    await TenantClient.keepAnswer(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: entity.ownerId },
      message.kept,
    );
  } catch (error) {
    const last = attempt + 1 >= KEEP_TRIES;
    console.error(
      failureLine("question/keep: " + (last ? "let go" : "failed"), error),
    );
    if (last) return;
    QueueSql.enqueue<KeepMessage>(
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

export type { KeepMessage };
export {
  cut,
  keep,
  keepPolicy,
  MAX_OWN,
  MAX_TEXT,
  quoted,
  repliesOf,
  requireFits,
  requireShort,
  send,
  textOf,
};
