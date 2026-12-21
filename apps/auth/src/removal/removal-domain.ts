// The removal aspect's routes (routes.ts: DELETE / and POST /removed).
import { HttpError } from "@githost/lib/http-error";
import * as Audit from "@githost/lib/audit";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import type * as Removal from "./removal.ts";

/** DELETE /: 200 when it's gone, 202 while a step that failed is being finished from the queue. */
async function deleteAccount(access: Account.ContextAccess): Promise<Response> {
  const removed = await RemovalOps.remove(access, Date.now());
  const answer: Removal.Answer = { removed };
  return AccountOps.json(answer, removed ? 200 : 202);
}

function parseRecord(body: unknown): Removal.Record {
  if (AccountOps.isRecord(body)) {
    const { accountId, login } = body;
    const cause = Audit.parseCause(body["cause"]);
    if (
      AccountOps.isId(accountId) &&
      typeof login === "string" &&
      cause !== null
    )
      return { accountId, login, cause };
  }
  throw new HttpError({
    status: 422,
    type: "invalid",
    message: "Expected {accountId, login, cause}",
  });
}

/** POST /removed: the administrator's own audit log keeps what they removed. 204, and again the same. */
async function postRemoved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const record = parseRecord(await AccountOps.readJson(request));
  RemovalOps.record(access.context, record, Date.now());
  return new Response(null, { status: 204 });
}

export { deleteAccount, postRemoved };
