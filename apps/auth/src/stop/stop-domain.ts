// The routes of stopping an agent with everyone under it (backend-routing). An agent's own stop is the
// session aspect's (PUT and DELETE /stop).
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as StopWalkOps from "./stop-walk-ops.ts";

/** PUT /stop/tree. */
async function putTree(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { why } = SessionOps.parseStopBody(
    request.body === null ? null : await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await StopWalkOps.stopAll(access, why, Date.now()),
    202,
  );
}

/** DELETE /stop/tree. */
async function deleteTree(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await StopWalkOps.startAll(access, Date.now()), 202);
}

/** GET /stop/tree?which=&after=. */
async function getTree(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  const which = url.searchParams.get("which") ?? "open";
  const after = Number(url.searchParams.get("after") ?? "0");
  if (
    (which !== "open" && which !== "all") ||
    !Number.isSafeInteger(after) ||
    after < 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "which: open or all; after: a page's `next`",
    });
  return AccountOps.json(await StopWalkOps.view(access, which, after));
}

/** POST /stop/tree, from the top. */
async function postReach(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = StopWalkOps.parseReach(await AccountOps.readJson(request));
  return AccountOps.json(await StopWalkOps.reach(access, body, Date.now()));
}

/** POST /stop/tree/lift, from the top. */
async function postLift(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = StopWalkOps.parseLift(await AccountOps.readJson(request));
  return AccountOps.json(await StopWalkOps.lift(access, body, Date.now()));
}

/** POST /stop/told, from an agent under this one. */
async function postTold(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  StopWalkOps.hear(
    access,
    StopWalkOps.parseTold(await AccountOps.readJson(request)),
  );
  return new Response(null, { status: 204 });
}

export { deleteTree, getTree, postLift, postReach, postTold, putTree };
