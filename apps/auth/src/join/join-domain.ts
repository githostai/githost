// The join aspect's routes (backend-routing), at the account a computer will belong to.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as JoinOps from "./join-ops.ts";

async function bodyOf(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  const body = await AccountOps.readJson(request);
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  return body;
}

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** POST /joins. */
async function postJoins(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await JoinOps.make(access, Date.now()), 201);
}

/** GET /joins/:id. */
async function getJoin(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await JoinOps.look(access, id, Date.now()));
}

/** POST /joins/:id/add. */
async function postAdd(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const { words } = await bodyOf(request);
  return AccountOps.json(
    await JoinOps.add(access, id, textOf(words), Date.now()),
  );
}

/** POST /joins/:id/refuse. */
async function postRefuse(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await JoinOps.refuse(access, id, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /joins/answer. */
async function postAnswer(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = JoinOps.parseAnswer(await AccountOps.readJson(request));
  return AccountOps.json(await JoinOps.answer(access, body, Date.now()));
}

/** POST /joins/:id/said. */
async function postSaid(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const { secret, yes } = await bodyOf(request);
  await JoinOps.said(
    access,
    id,
    // Anything but a yes is a no.
    { secret: textOf(secret), yes: yes === true },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** POST /joins/:id/collect. */
async function postCollect(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const { secret } = await bodyOf(request);
  return AccountOps.json(
    await JoinOps.collect(access, id, textOf(secret), Date.now()),
  );
}

/** GET /stands. */
const getStands = (access: Account.ContextAccess): Response =>
  AccountOps.json(JoinOps.stands(access.context));

export {
  getJoin,
  getStands,
  postAdd,
  postAnswer,
  postCollect,
  postJoins,
  postRefuse,
  postSaid,
};
