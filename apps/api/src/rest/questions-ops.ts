// What an agent's Claude Code asks before it goes on, over REST (docs/api/accounts.md, "What an agent asks to do"):
//
//   GET  /api/v3/users/:agent/questions              what it asks now, whole, and the newest that ended
//   POST /api/v3/users/:agent/questions/:id/answer   {digest, answer: yes|no|reply|back, words?, replies?}
//
// Thin routes over auth's question aspect at the agent's Account, on the caller's seal: the Account decides who may
// read and answer, and what may be allowed here at all. Each is the agent by login (1), the Account's route (1), and
// who answered (1).
import type * as Question from "@githost/auth/question";
import * as QuestionClient from "@githost/auth/question-client";
import { namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { json } from "./rest-http.ts";
import { bodyOf, type RestCall } from "./rest-ops.ts";
import { access, iso, notAllowed, ref, resolve } from "./sessions-ops.ts";

async function questionsOut(
  call: RestCall,
  questions: readonly Question.View[],
): Promise<(q: Question.View) => object> {
  const ids = questions.flatMap((q) =>
    [q.answeredBy, q.saidNo?.by ?? null].filter((by) => by !== null),
  );
  const named = await namedByIds(call.directory, [...new Set(ids)]);
  const loginOf = (by: number): string | null =>
    named.accounts.get(by)?.login ?? null;
  return (q) => ({
    id: q.id,
    session: q.session,
    held: q.held,
    state: q.state,
    can: q.can,
    tool: q.tool,
    input: q.input,
    digest: q.digest,
    hidden: q.hidden,
    reason: q.reason,
    rule: q.rule,
    folder: q.folder,
    helper: q.helper,
    asked_at: iso(q.askedAt),
    first_asked_at: iso(q.firstAskedAt),
    answer: q.answer,
    answered_by: q.answeredBy === null ? null : loginOf(q.answeredBy),
    through: q.through,
    answered_at: iso(q.answeredAt),
    good_until: iso(q.goodUntil),
    said_no:
      q.saidNo === null
        ? null
        : { by: loginOf(q.saidNo.by), at: iso(q.saidNo.at) },
    message: q.message,
    ended: q.ended,
    result: q.result,
    ended_at: iso(q.endedAt),
  });
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const fieldOf =
  (body: unknown) =>
  (key: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, key)
      : undefined;

function replyOf(given: unknown): Question.Reply {
  const of = fieldOf(given);
  const picked = of("picked") ?? [];
  const words = of("words") ?? null;
  if (
    !Array.isArray(picked) ||
    !picked.every((p): p is number => typeof p === "number") ||
    (words !== null && typeof words !== "string")
  )
    throw invalid(
      "replies: one `{picked, words}` for each question, `picked` the choices by place, from 0",
    );
  return { picked, words };
}

/** The answer as auth takes it, which checks it whole. */
function answerOf(body: unknown): Question.AnswerBody {
  const of = fieldOf(body);
  const [digest, answer, words] = [of("digest"), of("answer"), of("words")];
  if (typeof digest !== "string")
    throw invalid("digest: the `digest` of the question you read");
  if (
    answer !== "yes" &&
    answer !== "no" &&
    answer !== "reply" &&
    answer !== "back"
  )
    throw invalid("answer: yes, no, reply or back");
  if (words !== undefined && words !== null && typeof words !== "string")
    throw invalid("words: a string");
  const replies = of("replies") ?? null;
  if (replies !== null && !Array.isArray(replies))
    throw invalid("replies: a list, one for each question");
  return {
    digest,
    answer,
    words: words ?? null,
    replies: replies === null ? null : replies.map(replyOf),
  };
}

/**
 * `rest`: the path past `/questions`, as segments.
 *
 * @route GET /api/v3/users/:agent/questions
 * @route POST /api/v3/users/:agent/questions/:id/answer
 */
async function questionsRoute(
  call: RestCall,
  agent: string,
  rest: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  const [id, what, ...more] = rest;
  if (id === undefined) {
    if (m !== "GET") throw notAllowed();
    const r = await resolve(call, agent, false);
    const list = await QuestionClient.listQuestions(access(call, r), ref(r));
    const out = await questionsOut(call, [...list.open, ...list.ended]);
    return json({
      open: list.open.map(out),
      ended: list.ended.map(out),
      there: list.there,
    });
  }
  if (what !== "answer" || more.length > 0)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (m !== "POST") throw notAllowed();
  const body = answerOf(await bodyOf(call.request));
  const r = await resolve(call, agent, true);
  const { question, there } = await QuestionClient.answerQuestion(
    access(call, r),
    ref(r),
    id,
    body,
  );
  const out = await questionsOut(call, [question]);
  return json({ question: out(question), there });
}

export { questionsRoute };
