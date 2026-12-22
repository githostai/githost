// A site administrator makes a person or an agent. An organization's is admin-orgs.ts's.
//
//   PUT /api/admin/accounts/:name {admin?, fullName?, bio?, token?, stand_in?}
//     → 201 {name, kind, admin, id, type, owner, token, message?}
//
// The name says which: a person's login, or an agent's `owner/name` (one segment, `owner%2Fname`), as
// GET /api/admin/accounts/:name reads it. A site administrator's only (siteAdmin: 403 for anyone else);
// the name within 100 characters (400).
// - A person: auth's POST /service/accounts on the caller's seal, then, when `admin`, their Account's
//   PUT /site-admin. `token` is null whatever was asked, and `message` says how they get in: a
//   one-time sign-in link (POST /api/admin/signin/links). Only the person makes a full token of theirs
//   (auth refuses anyone else, 403), so an administrator never holds one. With `stand_in`, a stand-in
//   (githost#747): nobody signs in as it, an administrator makes its token, and it's never an administrator (422).
// - An agent: made at its owner's Account (a person or an organization here, 422 otherwise) by POST
//   /agents/by-admin with S(api, admin). Its first token is answered once, unless `token: false`.
// 409 for a name taken.
//
// Calls: the caller (CALLER_CALLS) and auth's site-admin (1); then a person's create (1) and
// site-admin flag (≤1), or an agent's owner on the directory's primary (1) and its Account's
// create (1).
import { setSiteAdmin } from "@githost/auth/account-client";
import { makeAgentByAdmin } from "@githost/auth/agents-client";
import { registerAccount } from "@githost/auth/service-client";
import { invalidLogin, validAgentName, validLogin } from "@githost/auth/names";
import { accountsByLoginsQuery, primary } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { adminAccess, siteAdmin, type AdminCall } from "./admin-ops.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "../rest/rest-http.ts";

/** main's limits on a login, a display name and a bio. */
const MAX_LOGIN = 100;
const MAX_FULL_NAME = 200;
const MAX_BIO = 160;

const fail = (status: number, message: string): never => {
  throw new HttpError({
    status,
    type:
      status === 400 ? "contract" : status === 403 ? "forbidden" : "invalid",
    message,
  });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A string within `max`, never empty (main's `str`). */
function text(v: unknown, what: string, max: number): string {
  return typeof v === "string" && v !== "" && v.length <= max
    ? v
    : fail(400, what + " must be a string of at most " + String(max));
}

/** An optional string within `max` (main's `optStr`); undefined when absent. */
function optText(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" && v.length <= max
    ? v
    : fail(400, what + " must be a string of at most " + String(max));
}

async function readBody(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return fail(400, "body must be a JSON object");
  }
  return isRecord(v) ? v : fail(400, "body must be a JSON object");
}

/** auth's 422 for a login or agent name taken, as main's 409. */
function takenAs409(error: unknown): never {
  if (
    error instanceof HttpError &&
    error.status === 422 &&
    error.type === "already_exists"
  )
    return fail(409, "name taken");
  throw error;
}

/** Who's made: a person by login, or an agent `owner/name` under its owner. */
interface Made {
  readonly name: string;
  readonly kind: "user" | "agent";
  readonly owner: string;
}

/**
 * Makes a person or an agent, for `PUT /api/admin/accounts/:name`. The caller is checked before the body is read, so only a site administrator hears what's wrong with one; `whoOf` reads who from it.
 */
async function makeAccount(
  call: AdminCall,
  whoOf: (v: Readonly<Record<string, unknown>>) => Made,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const v = await readBody(call.request);
  const { name, kind, owner } = whoOf(v);
  const fullName =
    optText(v["fullName"] ?? v["display_name"], "fullName", MAX_FULL_NAME) ??
    "";
  const bio = optText(v["bio"], "bio", MAX_BIO);
  const { seal } = caller;
  const standIn = v["stand_in"] ?? false;
  if (typeof standIn !== "boolean")
    return fail(400, "stand_in must be true or false");
  if (standIn && kind !== "user") return fail(422, "stand_in: a person's only");
  if (standIn && v["admin"] === true)
    return fail(422, "a stand-in can't be a site administrator");

  if (kind === "user") {
    if (!validLogin(name)) return fail(400, invalidLogin("invalid name", name));
    const made = await registerAccount(
      {
        AuthService: call.env.AuthService,
        token: await serviceClaim(
          call.env.SERVICE_KEYS,
          {
            callee: "auth",
            purpose: "create",
            acting: { kind: "on", seal },
            rid: req.rid,
          },
          req.now,
        ),
      },
      { login: name, type: "User", name: fullName, bio, standIn },
    ).catch(takenAs409);
    const account = { AccountDomain: call.env.AccountDomain, token: seal };
    const ref = { accountId: made.accountId };
    const admin = v["admin"] === true;
    if (admin) await setSiteAdmin(account, ref, { siteAdmin: true });
    return json(
      {
        name: made.login,
        kind,
        admin,
        id: made.accountId,
        type: "User",
        owner: null,
        token: null,
        message: standIn
          ? "Nobody signs in as a stand-in. Make it a token: POST /api/v3/admin/users/" +
            made.login +
            "/authorizations"
          : "A person makes their own tokens once signed in. Give them a one-time sign-in link, signed in or on your full-access token: POST /api/admin/signin/links " +
            JSON.stringify({ login: made.login }),
      },
      201,
    );
  }

  if (owner === "") return fail(422, "owner must be a user or organization");
  const slash = name.indexOf("/");
  const own = slash > 0 ? name.slice(slash + 1) : "";
  if (
    slash <= 0 ||
    name.slice(0, slash).toLowerCase() !== owner.toLowerCase() ||
    !validAgentName(own)
  )
    return fail(
      400,
      invalidLogin("invalid name: an agent is owner/name", name),
    );
  const [found] = await primary(call.directory, [
    accountsByLoginsQuery([owner]),
  ] as const);
  const o = found[0];
  if (o === undefined || o.retired_at !== null)
    return fail(422, "owner must be a user or organization");
  const made = await makeAgentByAdmin(
    {
      AccountDomain: call.env.AccountDomain,
      token: (await adminAccess(call.env, caller, req)).token,
    },
    { accountId: o.id },
    {
      name: own,
      displayName: fullName === "" ? null : fullName,
      token: v["token"] !== false,
    },
  ).catch(takenAs409);
  return json(
    {
      name: made.agent.login,
      kind,
      admin: false,
      id: made.agent.accountId,
      type: "Bot",
      owner: o.login,
      token: made.token?.token ?? null,
    },
    201,
  );
}

/**
 * @route PUT /api/admin/accounts/:name
 */
async function putAccount(call: AdminCall, name: string): Promise<Response> {
  const slash = name.indexOf("/");
  return makeAccount(call, () => {
    if (name.length > MAX_LOGIN)
      return fail(400, "name must be a string of at most " + String(MAX_LOGIN));
    return slash < 0
      ? { name, kind: "user", owner: "" }
      : { name, kind: "agent", owner: name.slice(0, slash) };
  });
}

export { fail, optText, putAccount, takenAs409, text };
