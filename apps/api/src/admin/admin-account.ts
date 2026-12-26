// An administrator's reads and writes of one account:
// - `GET /api/admin/accounts/:name` → its profile, whether it's revoked, a person's or an agent's rate
//   caps, a person's sign-in identities and an agent's owner;
// - `GET /api/admin/accounts/:login/plan` → its plan and usage as it sees them, and `assignment`, the plan set for it;
// - `PUT /api/admin/accounts/:login/plan {plan, reason?}` → {account, plan};
// - `PATCH /api/admin/users/:login/rate_limit {rate_limit}` → {login, rate_limit}, the caps by the
//   API's names (writes_per_minute…).
// - `POST /api/admin/accounts/:name/retell` → 202 `{telling: true}`: an agent's account tells its owner's search every
//   goal it was given again, from its queue; `GET` → 200 `{telling}`, false once that has taken all of them.
// Each is a site administrator's (admin-ops.ts siteAdmin: the caller, then auth's word, 403), then
// the account's Account object on the caller's own seal (whole to an administrator), by its id from
// the directory. The plan routes answer 404 to anyone else, as main's and GitHub's admin routes do.
import { getAccount } from "@githost/auth/account-client";
import { goalsTold } from "@githost/auth/goal-client";
import { getPlanUsage, setPlan } from "@githost/auth/plan-client";
import { getRate, setRateCaps } from "@githost/auth/ratelimit-client";
import type { IdentityList } from "@githost/auth/service";
import { listIdentitiesOf } from "@githost/auth/service-client";
import {
  accountsByIdsQuery,
  accountsByLoginsQuery,
  agentsByIdsNow,
  agentsByLogins,
  agentsByLoginsQuery,
  batch,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Caps } from "@githost/lib/ratelimit";
import { serviceClaim } from "../claims/service-claims.ts";
import {
  adminAccess,
  siteAdmin,
  siteAdminFree,
  type AdminCall,
  type AdminWho,
} from "./admin-ops.ts";
import { adminPlanShape } from "@githost/rest/plans";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function bodyOf(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return invalid("body must be a JSON object");
  }
  return isRecord(v) ? v : invalid("body must be a JSON object");
}

/** The account named `name` (a login, or an agent's `owner/name`): its id, or 404. One batch. */
async function idOf(call: AdminCall, name: string): Promise<number> {
  const [rows] = await batch(call.directory, [
    name.includes("/")
      ? agentsByLoginsQuery([name])
      : accountsByLoginsQuery([name]),
  ]);
  return (rows[0] ?? notFound()).id;
}

/** The account's object, on the administrator's own seal, which it's whole to. */
const accountAccess = (call: AdminCall, caller: AdminWho["caller"]) => ({
  AccountDomain: call.env.AccountDomain,
  token: caller.seal,
});

/** A site administrator's call: 404 for anyone else, as the plan routes answer. */
async function siteAdminOr404(call: AdminCall): Promise<AdminWho> {
  try {
    return await siteAdmin(call);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return notFound();
    throw error;
  }
}

/** @route GET /api/admin/accounts/:name */
async function getAdminAccount(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const accountId = await idOf(call, name);
  const access = accountAccess(call, caller);
  const ref = { accountId };
  const a = await getAccount(access, ref);
  // An administrator sees the whole account; the public view would be a refusal in disguise.
  if (!("siteAdmin" in a)) return notFound();
  const [rate, identities, owner] = await Promise.all([
    a.type === "Organization" ? null : getRate(access, ref),
    a.type === "User" ? identitiesOf(call, caller, req, a.login) : [],
    a.ownerId === null ? null : ownerLogin(call, a.ownerId),
  ]);
  return json({
    login: a.login,
    id: a.accountId,
    type: a.type,
    name: a.name,
    bio: a.bio,
    owner,
    siteAdmin: a.siteAdmin,
    rateLimit: rate?.caps ?? null,
    revoked: a.revokedAt !== null,
    createdAt: a.createdAt,
    identities,
  });
}

/** A person's linked sign-in identities (1). Someone who can't sign in any more (revoked) has none. */
async function identitiesOf(
  call: AdminCall,
  caller: AdminWho["caller"],
  req: AdminWho["req"],
  login: string,
): Promise<IdentityList["identities"]> {
  try {
    return (
      await listIdentitiesOf(await adminAccess(call.env, caller, req), login)
    ).identities;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return [];
    throw error;
  }
}

/** An agent's owner, by login (1); null for one the directory has no name for. */
async function ownerLogin(call: AdminCall, id: number): Promise<string | null> {
  const [rows] = await batch(call.directory, [
    accountsByIdsQuery([id]),
  ] as const);
  return rows[0]?.login ?? null;
}

/** @route GET /api/admin/accounts/:login/plan */
async function getAdminPlan(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const accountId = await idOf(call, login);
  const usage = await getPlanUsage(accountAccess(call, caller), { accountId });
  return json(adminPlanShape(login, usage));
}

/**
 * @route PUT /api/admin/accounts/:login/plan
 * Set as an administrator's, now, with their reason.
 */
async function putAdminPlan(call: AdminCall, login: string): Promise<Response> {
  const { caller } = await siteAdminOr404(call);
  const b = await bodyOf(call.request);
  const plan =
    typeof b.plan === "string" && b.plan !== ""
      ? b.plan
      : invalid("plan must be the name of a configured plan");
  const reason =
    b.reason === undefined || b.reason === null
      ? null
      : typeof b.reason === "string"
        ? b.reason.slice(0, 500)
        : invalid("reason must be a string");
  const accountId = await idOf(call, login);
  const set = await setPlan(
    accountAccess(call, caller),
    { accountId },
    { plan, source: "admin", reason, at: Date.now() },
  );
  return json({ account: login, plan: set.plan });
}

/** An agent, also a retired one, by `owner/name` or its id, which finds one whose name was taken again. One read. */
async function agentIdOf(call: AdminCall, name: string): Promise<number> {
  const found = /^\d{1,16}$/.test(name)
    ? (await agentsByIdsNow(call.directory, [Number(name)])).get(Number(name))
    : name.includes("/")
      ? (await agentsByLogins(call.directory, [name], "retired-too")).get(
          name.toLowerCase(),
        )
      : undefined;
  return found === undefined ? notFound() : found.id;
}

/** An agent's goals told to its owner's search again, or whether they still are: its Account, under api's admin seal (1). */
async function retold(
  call: AdminCall,
  name: string,
  method: "GET" | "POST",
): Promise<Response> {
  const { caller, req } = await siteAdminOr404(call);
  const accountId = await agentIdOf(call, name);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "admin",
      acting: { kind: "for", id: caller.principal.id },
      rid: req.rid,
    },
    req.now,
  );
  return json(
    await goalsTold(
      { AccountDomain: call.env.AccountDomain, token },
      { accountId },
      method,
    ),
    method === "POST" ? 202 : 200,
  );
}

/** @route GET /api/admin/accounts/:name/retell */
const getAdminRetell = (call: AdminCall, name: string): Promise<Response> =>
  retold(call, name, "GET");

/** @route POST /api/admin/accounts/:name/retell */
const postAdminRetell = (call: AdminCall, name: string): Promise<Response> =>
  retold(call, name, "POST");

/** The cap fields PATCH .../rate_limit takes, by the API's names (docs/api/rate-limits.md), and auth's. */
const CAP_NAMES = {
  core: "core",
  graphql: "graphql",
  pages: "web",
  writes_per_minute: "writesPerMinute",
  writes_per_hour: "writesPerHour",
} as const satisfies Record<string, keyof Caps>;

const isCapName = (name: string): name is keyof typeof CAP_NAMES =>
  Object.hasOwn(CAP_NAMES, name);

/** A cap: a positive whole number, or null for the default. */
function capOf(v: unknown, name: string): number | null {
  if (v === null) return null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  return invalid(`rate_limit.${name} must be a positive whole number`);
}

/** @route PATCH /api/admin/users/:login/rate_limit */
async function patchRateLimit(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { caller } = await siteAdminFree(call);
  const b = await bodyOf(call.request);
  if (!("rate_limit" in b))
    return invalid("rate_limit is required: an object or null");
  const raw = b.rate_limit;
  let caps: Partial<Caps> | null = null;
  if (raw !== null) {
    if (!isRecord(raw)) return invalid("rate_limit must be an object or null");
    // One left out stays as it is, so raising one never undoes another. Any other field is refused, so a
    // cap misspelled never seems to be set.
    const named: { -readonly [K in keyof Caps]?: Caps[K] } = {};
    for (const [name, value] of Object.entries(raw)) {
      if (!isCapName(name))
        return invalid(
          `rate_limit has no field ${name}; use core, graphql, pages, writes_per_minute, writes_per_hour`,
        );
      named[CAP_NAMES[name]] = capOf(value, name);
    }
    caps = named;
  }
  const accountId = await idOf(call, login);
  const view = await setRateCaps(
    accountAccess(call, caller),
    { accountId },
    { caps },
  );
  const set = view.caps;
  return json({
    login,
    rate_limit:
      set === null
        ? null
        : {
            core: set.core,
            graphql: set.graphql,
            pages: set.web,
            writes_per_minute: set.writesPerMinute,
            writes_per_hour: set.writesPerHour,
          },
  });
}

export {
  getAdminRetell,
  postAdminRetell,
  accountAccess,
  bodyOf,
  getAdminAccount,
  getAdminPlan,
  idOf,
  patchRateLimit,
  putAdminPlan,
  siteAdminOr404,
};
