// An administrator's sign-in settings:
// - `GET /api/admin/signin` → {name, join, domains, verifiedEmail, invites, providers}: invites name
//   who invited and who used each by login;
// - `PUT /api/admin/signin {join, domains, verifiedEmail}` → the policy;
// - `PUT /api/admin/instance {name}` → {name};
// - `POST /api/admin/signin/invites {email}` → 201 the invite.
// Each maps onto auth's `/service/signin/*`, which takes S(api, admin) for the caller and answers 403
// for anyone not a site administrator (admin-ops.ts adminCaller). Subrequests: the caller's (≤2),
// auth's route (1), and GET's one directory read for the logins.
import {
  createInvite,
  getSignInSettings,
  setInstanceName,
  setSignInPolicy,
} from "@githost/auth/service-client";
import type { SignInPolicyChange } from "@githost/auth/service";
import { namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { adminAccess, adminCaller, type AdminCall } from "./admin-ops.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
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

/** @route GET /api/admin/signin */
async function getSignIn(call: AdminCall): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const s = await getSignInSettings(await adminAccess(call.env, caller, req));
  const ids = [
    ...new Set(
      s.invites.flatMap((i) =>
        i.usedBy === null ? [i.invitedBy] : [i.invitedBy, i.usedBy],
      ),
    ),
  ];
  const named = await namedByIds(call.directory, ids);
  const login = (id: number | null): string | null =>
    id === null ? null : (named.accounts.get(id)?.login ?? null);
  return json({
    name: s.name,
    join: s.join,
    domains: s.domains,
    verifiedEmail: s.verifiedEmail,
    invites: s.invites.map((i) => ({
      email: i.email,
      invitedBy: login(i.invitedBy),
      createdAt: i.createdAt,
      usedBy: login(i.usedBy),
      usedAt: i.usedAt,
    })),
    providers: s.providers,
  });
}

/** @route PUT /api/admin/signin */
async function putSignIn(call: AdminCall): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const { join, domains, verifiedEmail } = await bodyOf(call.request);
  if (join !== "open" && join !== "domains" && join !== "invite")
    return invalid("join must be open, domains or invite");
  const list: unknown = domains ?? [];
  if (!Array.isArray(list)) return invalid("domains must be a list");
  const named: string[] = [];
  for (const d of list) {
    if (typeof d !== "string") return invalid("domains must be a list");
    named.push(d);
  }
  // Omitted keeps the current setting.
  if (verifiedEmail !== undefined && typeof verifiedEmail !== "boolean")
    return invalid("verifiedEmail must be true or false");
  const policy: SignInPolicyChange =
    verifiedEmail === undefined
      ? { join, domains: named }
      : { join, domains: named, verifiedEmail };
  return json(
    await setSignInPolicy(await adminAccess(call.env, caller, req), policy),
  );
}

/** @route PUT /api/admin/instance */
async function putInstance(call: AdminCall): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const { name } = await bodyOf(call.request);
  if (typeof name !== "string") return invalid("name must be a string");
  return json(
    await setInstanceName(await adminAccess(call.env, caller, req), { name }),
  );
}

/** @route POST /api/admin/signin/invites */
async function postInvite(call: AdminCall): Promise<Response> {
  const { caller, req } = await adminCaller(call);
  const b = await bodyOf(call.request);
  if (typeof b.email !== "string") return invalid("email must be a string");
  return json(
    await createInvite(await adminAccess(call.env, caller, req), {
      email: b.email,
    }),
    201,
  );
}

export { getSignIn, postInvite, putInstance, putSignIn };
