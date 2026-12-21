// Typed calls about stopping an agent with everyone under it: a front's to the top, and auth's own
// between the top and the agents under it (stop-walk-ops.ts).
import * as Client from "../client.ts";
import { query } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Walk from "./stop-walk.ts";

/** `PUT /stop/tree`: stop the agent and everyone under it; at a person's account, all of theirs. */
async function stopAll(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly why: string | null },
): Promise<Walk.View> {
  const response = await Client.callAccount(access, ref, "PUT", "/stop/tree", {
    json: body,
  });
  return response.json<Walk.View>();
}

/** `DELETE /stop/tree`: start again exactly those it stopped. */
async function startAll(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Walk.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/stop/tree",
    null,
  );
  return response.json<Walk.View>();
}

/** `GET /stop/tree`: how far it has got, and a page of its agents past `after`. */
async function getAll(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly which: Walk.Which; readonly after: number },
): Promise<Walk.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/stop/tree" + query({ which: q.which, after: q.after }),
    null,
  );
  return response.json<Walk.View>();
}

/** `POST /stop/tree`: the top puts an agent under its stop. */
async function reach(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Walk.ReachBody,
): Promise<Walk.Reached> {
  const response = await Client.callAccount(access, ref, "POST", "/stop/tree", {
    json: body,
  });
  return response.json<Walk.Reached>();
}

/** `POST /stop/tree/lift`: the top takes its stop off an agent. */
async function lift(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Walk.LiftBody,
): Promise<Walk.Stands> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/stop/tree/lift",
    { json: body },
  );
  return response.json<Walk.Stands>();
}

/** `POST /stop/told`: an agent tells the top how it stands, or of one it made. */
async function told(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Walk.ToldBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/stop/told", { json: body });
}

export { getAll, lift, reach, startAll, stopAll, told };
