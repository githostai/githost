// The question aspect's routes (backend-routing), at an agent's own object.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as PermissionOps from "./permission-ops.ts";
import * as QuestionOps from "./question-ops.ts";

/** GET /questions. */
async function getQuestions(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await QuestionOps.list(access, Date.now()));
}

/** POST /questions. */
async function postQuestion(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = QuestionOps.parseOpenBody(await AccountOps.readJson(request));
  return AccountOps.json(await QuestionOps.open(access, body, Date.now()));
}

/** POST /questions/:id/answer. */
async function postAnswer(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const body = QuestionOps.parseAnswerBody(await AccountOps.readJson(request));
  return AccountOps.json(await QuestionOps.answer(access, id, body));
}

/** POST /questions/:id/take. */
async function postTake(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const from = QuestionOps.parseFrom(await AccountOps.readJson(request));
  return AccountOps.json(QuestionOps.take(access, id, from, Date.now()));
}

/** POST /questions/:id/over. */
async function postOver(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const body = QuestionOps.parseOverBody(await AccountOps.readJson(request));
  QuestionOps.over(access, id, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /questions/use. */
async function postUse(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = QuestionOps.parseUseBody(await AccountOps.readJson(request));
  return AccountOps.json(await PermissionOps.use(access, body));
}

/** GET /questions/allowed. */
function getAllowed(access: Account.ContextAccess): Response {
  return AccountOps.json(PermissionOps.allowed(access, Date.now()));
}

export {
  getAllowed,
  getQuestions,
  postAnswer,
  postOver,
  postQuestion,
  postTake,
  postUse,
};
