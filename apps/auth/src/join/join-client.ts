// The join aspect's typed client (backend-client): one function per route, each one subrequest.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type { Older } from "@githost/lib/older";
import type * as Join from "./join.ts";

/** A join as an Account answers it that still runs release 60: it kept no name the page gave. */
async function viewIn(response: { json<T>(): Promise<T> }): Promise<Join.View> {
  const v = await response.json<Older<Join.View, "givenName">>();
  return { ...v, givenName: v.givenName ?? null };
}

/** `POST /joins`: a code for one computer, shown this once. The owner, signed in. */
async function make(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Join.Made> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins",
    null,
  );
  return response.json<Join.Made>();
}

/** `GET /joins/:id`: how it stands. The owner, signed in. */
async function look(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Join.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/joins/" + segment(id),
    null,
  );
  return viewIn(response);
}

/**
 * `POST /joins/:id/add`: the page's yes, to the computer whose words it showed, and who else may start
 * agents on it; `name`, what to call it here in place of what it calls itself.
 */
async function add(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  yes: {
    readonly words: string;
    readonly others: readonly number[];
    readonly name?: string | undefined;
  },
): Promise<Join.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins/" + segment(id) + "/add",
    { json: yes },
  );
  return viewIn(response);
}

/** `POST /joins/:id/refuse`: not this computer. */
async function refuse(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins/" + segment(id) + "/refuse",
    null,
  );
}

/** `POST /joins/answer`: a computer has the code (auth's service scope). */
async function answer(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Join.AnswerBody,
): Promise<Join.Answered> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins/answer",
    { json: body },
  );
  return response.json<Join.Answered>();
}

/** `POST /joins/:id/said`: what the person at the computer said (api). */
async function said(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  body: { readonly secret: string; readonly yes: boolean },
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins/" + segment(id) + "/said",
    { json: body },
  );
}

/** `POST /joins/:id/collect`: the computer's credential, once both have said yes (api). */
async function collect(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  secret: string,
): Promise<Join.Collected> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/joins/" + segment(id) + "/collect",
    { json: { secret } },
  );
  return response.json<Join.Collected>();
}

/** `GET /stands`: whether a person's account is in use (auth `join`, for an organization). */
async function stands(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<{ readonly stands: boolean }> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/stands",
    null,
  );
  return response.json<{ readonly stands: boolean }>();
}

/** `POST /service/join`: a computer's code, to whose it is and what it waits for (api; AuthService). */
async function serviceJoin(
  access: Client.ServiceAccess,
  body: Join.AnswerBody,
): Promise<Join.Answered> {
  const response = await Client.callService(access, "POST", "/service/join", {
    json: body,
  });
  return response.json<Join.Answered>();
}

export { add, answer, collect, look, make, refuse, said, serviceJoin, stands };
