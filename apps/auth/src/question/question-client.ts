// The question aspect's typed client (backend-client).
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type { Older } from "@githost/lib/older";
import type * as Question from "./question.ts";

type Taken = NonNullable<Question.Taken["answer"]>;

const at = (id: string, what: "answer" | "take" | "over"): string =>
  "/questions/" + Client.segment(id) + "/" + what;

/** `GET /questions`: for whoever may answer them. */
async function listQuestions(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Question.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/questions",
    null,
  );
  return response.json<Question.List>();
}

/** `POST /questions`: the agent's plugin, as Claude Code asks. */
async function openQuestion(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Question.OpenBody,
): Promise<Question.Opened> {
  const response = await Client.callAccount(access, ref, "POST", "/questions", {
    json: body,
  });
  return response.json<Question.Opened>();
}

/** `POST /questions/:id/answer`: a person who may type where the agent runs. */
async function answerQuestion(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  body: Question.AnswerBody,
): Promise<Question.Answered> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    at(id, "answer"),
    { json: body },
  );
  return response.json<Question.Answered>();
}

/** `POST /questions/:id/take`: the plugin that asked. */
async function takeAnswer(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  from: Question.From,
): Promise<Question.Taken> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    at(id, "take"),
    { json: from },
  );
  const { answer } = await response.json<{
    answer: Older<Taken, "replies"> | null;
  }>();
  return {
    answer:
      answer === null ? null : { ...answer, replies: answer.replies ?? null },
  };
}

/** `POST /questions/:id/over`: the plugin that asked, saying how it ended. */
async function endQuestion(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  body: Question.OverBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", at(id, "over"), { json: body });
}

export { answerQuestion, endQuestion, listQuestions, openQuestion, takeAnswer };
