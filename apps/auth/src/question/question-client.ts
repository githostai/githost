// The question aspect's typed client (backend-client).
import type { Older } from "@githost/lib/older";
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Question from "./question.ts";

const at = (id: string, what: "answer" | "take" | "over"): string =>
  "/questions/" + Client.segment(id) + "/" + what;

/** One as an account from before 64 answers it: nothing of how its step went. */
type Before = Older<Question.View, "result">;
const viewIn = ({ result = null, ...q }: Before): Question.View => ({
  ...q,
  result,
});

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
  const list = await response.json<
    Omit<Question.List, "open" | "ended"> & {
      readonly open: readonly Before[];
      readonly ended: readonly Before[];
    }
  >();
  return {
    ...list,
    open: list.open.map(viewIn),
    ended: list.ended.map(viewIn),
  };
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
  const said = await response.json<
    Omit<Question.Answered, "question"> & { readonly question: Before }
  >();
  return { ...said, question: viewIn(said.question) };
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
  return response.json<Question.Taken>();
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

/** `GET /questions/allowed`: the agent itself, for the yeses that wait for it (githost/githost#1004). */
async function listAllowed(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Question.AllowedList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/questions/allowed",
    null,
  );
  return response.json<Question.AllowedList>();
}

/** `POST /questions/use`: the agent's plugin, for a yes that waits for this step (githost/githost#918). */
async function useYes(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Question.UseBody,
): Promise<Question.Used> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/questions/use",
    { json: body },
  );
  return response.json<Question.Used>();
}

export {
  answerQuestion,
  endQuestion,
  listAllowed,
  listQuestions,
  openQuestion,
  takeAnswer,
  useYes,
};
