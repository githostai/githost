// The left aspect's HTTP handlers.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as LeftOps from "./left-ops.ts";
import * as Left from "./left.ts";

const contract = (message: string): HttpError =>
  new HttpError({ status: 400, type: "contract", message });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isAsked = (v: unknown): v is Left.ReadsBody["repositories"][number] =>
  isObj(v) && typeof v["name"] === "string" && typeof v["owner"] === "boolean";

/** GET /left. */
async function getLeft(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await LeftOps.view(access));
}

/** GET /left/:folder. */
async function openLeft(
  access: Account.ContextAccess,
  folder: string,
): Promise<WorkersResponse> {
  return await LeftOps.open(access, folder);
}

/** DELETE /left/:folder. */
async function deleteLeft(
  access: Account.ContextAccess,
  folder: string,
): Promise<Response> {
  await LeftOps.remove(access, folder);
  return new Response(null, { status: 204 });
}

/** POST /left/reads. */
async function postReads(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body: unknown = await AccountOps.readJson(request);
  const repositories = isObj(body) ? body["repositories"] : undefined;
  if (
    !Array.isArray(repositories) ||
    repositories.length > Left.SHOWN ||
    !repositories.every(isAsked)
  )
    throw contract("reads takes {repositories: [{name, owner}]}, a few");
  return AccountOps.json(await LeftOps.reads(access, { repositories }));
}

/** POST /left/notices. */
async function postNotice(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body: unknown = await AccountOps.readJson(request);
  if (!isObj(body)) throw contract("a notice is {agent, repository, at}");
  const { agent, repository, at } = body;
  if (
    typeof agent !== "string" ||
    !(repository === null || typeof repository === "string") ||
    typeof at !== "number"
  )
    throw contract("a notice is {agent, repository, at}");
  const { context } = access;
  context.storage.transactionSync(() => {
    LeftOps.notice(context, { agent, repository, at }, at);
  });
  return new Response(null, { status: 204 });
}

export {
  deleteLeft as remove,
  getLeft as get,
  openLeft as open,
  postNotice,
  postReads,
};
