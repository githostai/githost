// Typed calls to the left aspect: at a retired agent's object, and what that asks of a person's.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import type { Older } from "@githost/lib/older";
import * as Client from "../client.ts";
import type * as Left from "./left.ts";

const pathOf = (id: number): string => "/left/" + String(id);

/** A row as an Account answers it that still runs release 61: it says nothing of what a download lacks. */
type OlderPage = Omit<Left.Page, "left"> & {
  readonly left: readonly Older<Left.View, "missing">[];
};

/** `GET /left`: what a retired agent's machine couldn't save, as this caller sees it. */
async function viewLeft(
  access: Client.AccountAccess,
  agent: Account.Ref,
): Promise<Left.Page> {
  const response = await Client.callAccount(
    access,
    agent,
    "GET",
    "/left",
    null,
  );
  const page = await response.json<OlderPage>();
  return {
    ...page,
    left: page.left.map((l) => ({ ...l, missing: l.missing ?? null })),
  };
}

/** `GET /left/:id`: one download's bytes, as they come. */
async function openLeft(
  access: Client.AccountStreamAccess,
  agent: Account.Ref,
  id: number,
): Promise<WorkersResponse> {
  return await Client.callAccountStream(access, agent, pathOf(id));
}

/** `DELETE /left/:id`: gone for good. */
async function removeLeft(
  access: Client.AccountAccess,
  agent: Account.Ref,
  id: number,
): Promise<void> {
  await Client.callAccount(access, agent, "DELETE", pathOf(id), null);
}

/** `POST /left/reads`, at a person's object. */
async function readsLeft(
  access: Client.AccountAccess,
  person: Account.Ref,
  body: Left.ReadsBody,
): Promise<Left.Reads> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/left/reads",
    { json: body },
  );
  return response.json<Left.Reads>();
}

/** `POST /left/notices`, at whoever's account the work was for. */
async function noticeLeft(
  access: Client.AccountAccess,
  owner: Account.Ref,
  body: Left.Notice,
): Promise<void> {
  await Client.callAccount(access, owner, "POST", "/left/notices", {
    json: body,
  });
}

export {
  noticeLeft as notice,
  openLeft as open,
  readsLeft as reads,
  removeLeft as remove,
  viewLeft as view,
};
