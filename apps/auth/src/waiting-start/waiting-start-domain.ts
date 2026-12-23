// The waiting-start aspect's HTTP handlers, on an owner's object.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as WaitingStartOps from "./waiting-start-ops.ts";
import * as WaitingStartQueue from "./waiting-start-queue.ts";
import * as WaitingStartSql from "./waiting-start-sql.ts";

/** GET /waiting-starts. */
async function getList(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await WaitingStartOps.list(access));
}

/**
 * DELETE /waiting-starts/:agentId?until=&key=: the agent itself says its wait is over. An assignment that's over may leave
 * a message of its waiting, which is tried in its place.
 */
function remove(
  access: Account.ContextAccess,
  agent: string,
  params: URLSearchParams,
): Response {
  const { caller, context } = access;
  const agentId = Number(agent);
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== agentId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An agent ends only its own waits",
    });
  const until = Number(params.get("until") ?? "x");
  if (!Number.isFinite(until))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "until: when it was over",
    });
  const { sql } = context;
  context.storage.transactionSync(() => {
    WaitingStartSql.end(sql, agentId, params.get("key"), until);
    if (WaitingStartSql.waitsFor(sql, agentId)) WaitingStartQueue.look(sql);
  });
  return new Response(null, { status: 204 });
}

export { getList, remove };
