// The question aspect's typed client (backend-client).
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type { Older } from "@githost/lib/older";
import type * as Question from "./question.ts";

type Taken = NonNullable<Question.Taken["answer"]>;

const at = (id: string, what: "answer" | "take" | "over"): string =>
  "/questions/" + Client.segment(id) + "/" + what;

/** One from a release that kept none that nothing holds, or that an answer can't reach late, says nothing of it. */
type OlderView = Older<
  Question.View,
  | "session"
  | "held"
  | "rule"
  | "goodUntil"
  | "saidNo"
  | "firstAskedAt"
  | "message"
>;
const viewIn = (q: OlderView): Question.View => ({
  ...q,
  session: q.session ?? "",
  held: q.held ?? true,
  rule: q.rule ?? null,
  goodUntil: q.goodUntil ?? null,
  saidNo: q.saidNo ?? null,
  firstAskedAt: q.firstAskedAt ?? null,
  message: q.message ?? null,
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
  const list = await response.json<{
    open: readonly OlderView[];
    ended: readonly OlderView[];
    there: boolean | null;
  }>();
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
  const opened = await response.json<
    | Extract<Question.Opened, { readonly moved: true }>
    | Older<
        Extract<Question.Opened, { readonly moved: false }>,
        "held" | "allowed"
      >
  >();
  return opened.moved
    ? opened
    : {
        ...opened,
        held: opened.held ?? true,
        allowed: opened.allowed ?? false,
      };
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
  const answered = await response.json<{
    question: OlderView;
    there: boolean;
  }>();
  return { ...answered, question: viewIn(answered.question) };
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
