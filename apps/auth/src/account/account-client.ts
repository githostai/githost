// The account aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type { PitrAnswer, PitrTarget } from "@githost/lib/pitr";
import * as Client from "../client.ts";
import type * as Account from "./account.ts";

/** `POST /`: construct the account (auth `create`). */
async function createAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Account.CreateBody,
): Promise<Account.Val> {
  const response = await Client.callAccount(access, ref, "POST", "/", {
    json: body,
  });
  return response.json<Account.Val>();
}

/** `GET /`: the profile: whole to the account, its person owner or an administrator; public to anyone else. */
async function getAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Account.View> {
  const response = await Client.callAccount(access, ref, "GET", "/", null);
  return response.json<Account.View>();
}

/** `PATCH /`: change the profile (the account itself). */
async function updateProfile(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Account.ProfileChange,
): Promise<Account.Val> {
  const response = await Client.callAccount(access, ref, "PATCH", "/", {
    json: body,
  });
  return response.json<Account.Val>();
}

/** `PUT /zone`: the time zone the person's browser is in (the person themself). */
async function setZone(
  access: Client.AccountAccess,
  ref: Account.Ref,
  zone: string,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/zone", { json: { zone } });
}

/** `GET /whoami`: the caller's own account, current session and budget (the account itself). */
async function whoAmI(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Account.WhoAmI> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/whoami",
    null,
  );
  return response.json<Account.WhoAmI>();
}

/** `GET /site-admin`: whether this account is a site administrator (auth `site-admin`). */
async function getSiteAdmin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  token?: string,
): Promise<Account.SiteAdminView> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/site-admin" +
      (token === undefined ? "" : "?token=" + encodeURIComponent(token)),
    null,
  );
  return response.json<Account.SiteAdminView>();
}

/** `POST /site-admin/tokens`: at an administrator's own Account, a token they made for a stand-in (S(auth, "site-admin")). */
async function recordStandInToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Account.StandInToken,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/site-admin/tokens", {
    json: body,
  });
}

/** `PUT /site-admin`: make or unmake a site administrator. */
async function setSiteAdmin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly siteAdmin: boolean },
): Promise<Account.Val> {
  const response = await Client.callAccount(access, ref, "PUT", "/site-admin", {
    json: body,
  });
  return response.json<Account.Val>();
}

/**
 * `POST /pitr` (S(api, admin)): the account's next session starts at the moment asked. 422 when the
 * storage refuses it.
 */
async function pitrAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
  to: PitrTarget,
): Promise<PitrAnswer> {
  const response = await Client.callAccount(access, ref, "POST", "/pitr", {
    json: to,
  });
  return response.json<PitrAnswer>();
}

/** `POST /pitr/restart` (S(api, admin)): the object ends its session; the call always fails. */
async function restartAccount(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/pitr/restart", null);
}

/**
 * `POST /pitr/ended` (S(api, admin)), after the restart: its running totals end, and its home is told
 * what it is now. `at`: when the recovery was made, the same each time it's sent. Safe twice. 503
 * while its home can't be reached, which the account retries itself.
 */
async function endPitr(
  access: Client.AccountAccess,
  ref: Account.Ref,
  at: number,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/pitr/ended", {
    json: { at },
  });
}

export {
  endPitr,
  createAccount,
  pitrAccount,
  restartAccount,
  getAccount,
  updateProfile,
  setZone,
  whoAmI,
  getSiteAdmin,
  recordStandInToken,
  setSiteAdmin,
};
