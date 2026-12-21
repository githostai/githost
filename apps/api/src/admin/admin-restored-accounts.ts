// A site administrator puts back the people and agents a backup carries (scripts/backup.ts's restore).
// An organization's is admin-orgs.ts's.
//
//   PUT /api/admin/accounts/:name {admin?, fullName?, bio?, token?, restore?, placeholder?}
//     → 201 {name, kind, admin, id, type, owner, token, restore?, message?}
//
// The name says which: a person's login, or an agent's `owner/name` (one segment, `owner%2Fname`), as
// GET /api/admin/accounts/:name exports it. A site administrator's only (siteAdmin: 403 for anyone else);
// the name within 100 characters (400).
// - A person: auth's POST /service/accounts on the caller's seal, then, when `admin`, their Account's
//   PUT /site-admin, which takes a session the administrator signed in to or the instance's restore
//   (403 sign-in-required on a token, before anyone is made). `token` is null whatever was asked, and `message` says how they get in: a
//   one-time sign-in link (POST /api/admin/signin/links). Only the person makes a full token of theirs
//   (auth refuses anyone else, 403), so an administrator never holds one.
// - An agent: made at its owner's Account (a person or an organization here, 422 otherwise) by POST
//   /agents/restore with S(api, admin): `restore {creator, grant}` rebuilds it no wider than it was, its
//   creator by login and its grant to come empty until PUT /api/admin/accounts/:name/grant sets it, and
//   `restore.stopped`, a stop that stood on it, made with it as it was (#197), `restore.may_start`,
//   whether it may start agents (githost#530), and `restore.endedAt`, when its access last ended there,
//   which its home keeps instead of taking the restore as an end (#188). Its
//   first token is answered once, unless `token: false` or the caller is the instance's restore
//   (instance-restore.ts), which never gets one.
// - With `placeholder: true`, a retired agent of an organization that a backup's history names and its
//   accounts don't carry: made already retired, with no token, grant or budget, so the restored rows
//   still say who acted (its Account's POST /agents/placeholders with S(api, admin)). 200 when it's
//   there already; 409 when a real agent has or had the name, which names them already.
// 409 for a name taken.
//
// Calls: the caller (CALLER_CALLS) and auth's site-admin (1); then a person's create (1) and
// site-admin flag (≤1), or an agent's owner on the directory's primary (1) and its Account's
// restore (1).
import { setSiteAdmin } from "@githost/auth/account-client";
import {
  makePlaceholder,
  restoreOwnedAgent,
} from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { validAgentName } from "@githost/auth/names";
import { raiseIdsAbove, registerAccount } from "@githost/auth/service-client";
import { invalidLogin, validLogin } from "@githost/auth/names";
import { accountsByLoginsQuery, primary } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  adminAccess,
  siteAdmin,
  type AdminCall,
  type AdminWho,
} from "./admin-ops.ts";
import { ownSeal } from "./instance-export.ts";
import { isRestoreCaller } from "./instance-restore.ts";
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

/**
 * A restore's `{creator, grant, stopped, may_start}` (main's restoreTree): only null or absent grant says none.
 * `may_start` is whether it may start agents (githost#530), true or false as the backup kept it: 400
 * otherwise, so a damaged line never restores it wider. With no restore at all, on.
 * `stopped` is the stop that stood on it, as GET /api/admin/accounts/:name exports it (its time an
 * ISO string); auth checks the rest of its shape (422).
 */
function rebuildOf(v: unknown): {
  readonly creator: string | null;
  readonly grant: "pending" | "empty" | null;
  readonly stopped: Agents.RestoredStop | null;
  readonly mayStart: boolean;
  readonly endedAt?: number | null;
} {
  const r = isRecord(v) ? v : {};
  const ended = endedOf(r["endedAt"]);
  const creator = r["creator"];
  const grant = r["grant"];
  return {
    creator: typeof creator === "string" && creator !== "" ? creator : null,
    grant:
      grant === "empty"
        ? "empty"
        : grant === undefined || grant === null
          ? null
          : "pending",
    stopped: stoppedOf(r["stopped"]),
    // No restore at all is an administrator making an agent, not a backup's line: on, as its owner's.
    mayStart: isRecord(v) ? mayStartOf(r["may_start"]) : true,
    ...(ended === undefined ? {} : { endedAt: ended }),
  };
}

/** A restore's `may_start` (githost#530): true or false, 400 otherwise. */
function mayStartOf(v: unknown): boolean {
  return typeof v === "boolean"
    ? v
    : fail(400, "restore.may_start must be true or false");
}

/**
 * When an agent's access last ended, as GET /api/admin/accounts/:name exports it: an ISO time, or null for
 * never. Absent stays absent: the backup can't say, and the agent's home takes the restore as the end
 * (fail closed). 400 when it's there and isn't one, never read as absent.
 */
function endedOf(v: unknown): number | null | undefined {
  if (v === undefined || v === null) return v;
  const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isNaN(ms) || ms <= 0
    ? fail(400, "restore.endedAt must be null or an ISO 8601 time")
    : ms;
}

/** An exported stop: {by, at: ISO, rank, why}, or none. 400 when it isn't one. */
function stoppedOf(v: unknown): Agents.RestoredStop | null {
  if (v === undefined || v === null) return null;
  const shape =
    "restore.stopped must be null or {by, at: an ISO 8601 time, rank: agent, person or owner, why}";
  if (!isRecord(v)) return fail(400, shape);
  const { by, at, rank, why } = v;
  const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
  if (
    typeof by !== "string" ||
    Number.isNaN(ms) ||
    (rank !== "agent" && rank !== "person" && rank !== "owner") ||
    typeof why !== "string"
  )
    return fail(400, shape);
  return { by, at: ms, rank, why };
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

/** Whether the caller signed in to githost themselves, or is the instance's own restore. */
function mayMakeAdmin(caller: AdminWho["caller"]): boolean {
  return (
    isRestoreCaller(caller) ||
    ("credential" in caller.principal &&
      caller.principal.credential.kind === "signed-in")
  );
}

/** Who a restore puts back: a person by login, or an agent `owner/name` under its owner. */
interface Restored {
  readonly name: string;
  readonly kind: "user" | "agent";
  readonly owner: string;
}

/**
 * Puts back a person or an agent as a backup carries them, for `PUT /api/admin/accounts/:name`. The
 * caller is checked before the body is read, so only a site administrator hears what's wrong with one; `whoOf` reads who from it.
 */
async function restoreAccount(
  call: AdminCall,
  whoOf: (v: Readonly<Record<string, unknown>>) => Restored,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const v = await readBody(call.request);
  const { name, kind, owner } = whoOf(v);
  const fullName =
    optText(v["fullName"] ?? v["display_name"], "fullName", MAX_FULL_NAME) ??
    "";
  const bio = optText(v["bio"], "bio", MAX_BIO);
  const createdAt = createdAtOf(v, caller, req.now);
  const formerIds = formerIdsOf(v, caller);
  const seal = ownSeal(caller);

  if (kind === "user") {
    if (!validLogin(name)) return fail(400, invalidLogin("invalid name", name));
    const admin = v["admin"] === true;
    // Before anyone is made: the new Account would refuse it after (auth's putSiteAdmin).
    if (admin && !mayMakeAdmin(caller))
      throw new HttpError({
        status: 403,
        type: "sign-in-required",
        message:
          "A site administrator is made by another, signed in to githost themselves. A token, or a session opened with one, can't",
      });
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
      { login: name, type: "User", name: fullName, bio, createdAt, formerIds },
    ).catch(takenAs409);
    const account = { AccountDomain: call.env.AccountDomain, token: seal };
    const ref = { accountId: made.accountId };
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
        message:
          "A person makes their own tokens once signed in. Give them a one-time sign-in link, from a session you signed in to: POST /api/admin/signin/links " +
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
  if (v["placeholder"] === true) {
    if (o.type !== "Organization")
      return fail(422, "a placeholder is an organization's");
    const held = await makePlaceholder(
      {
        AccountDomain: call.env.AccountDomain,
        token: (await adminAccess(call.env, caller, req)).token,
      },
      { accountId: o.id },
      { name: own, createdAt: createdAt ?? null },
    ).catch(takenAs409);
    return json(
      {
        name: held.agent.login,
        kind,
        admin: false,
        id: held.agent.accountId,
        type: "Bot",
        owner: o.login,
        token: null,
        placeholder: true,
      },
      held.created ? 201 : 200,
    );
  }
  const rebuild = rebuildOf(v["restore"]);
  // An agent's end keeps its home from reading the restore's empty grant as one: only the instance's
  // own restore, whose backup says when it was, sets it (#188).
  if (rebuild.endedAt !== undefined && !isRestoreCaller(caller))
    return fail(
      403,
      "restore.endedAt: only the instance's own restore carries an agent's end: POST /api/admin/restore",
    );
  const body: Agents.RebuildBody = {
    name: own,
    displayName: fullName === "" ? null : fullName,
    creator: rebuild.creator,
    grant: rebuild.grant,
    // Never a restore's, whatever it asks: a run makes accounts, and no credential.
    token: v["token"] !== false && !isRestoreCaller(caller),
    // Made stopped, in the transaction that makes it, so it's never here unstopped (#197).
    stopped: rebuild.stopped,
    mayStart: rebuild.mayStart,
    // When its access last ended where it was backed up, which its home keeps as it is (#188).
    ...(rebuild.endedAt === undefined ? {} : { endedAt: rebuild.endedAt }),
    createdAt: createdAt ?? null,
    formerIds,
  };
  // On the caller's own seal, so auth sees whether it's the instance's restore, the one caller whose
  // end for the agent it takes (#188).
  const made = await restoreOwnedAgent(
    {
      AccountDomain: call.env.AccountDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "on", seal },
          rid: req.rid,
        },
        req.now,
      ),
    },
    { accountId: o.id },
    body,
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
      ...(v["restore"] !== undefined ? { restore: made.report } : {}),
    },
    201,
  );
}

/**
 * @route PUT /api/admin/accounts/:name
 */
async function putRestoredAccount(
  call: AdminCall,
  name: string,
): Promise<Response> {
  const slash = name.indexOf("/");
  return restoreAccount(call, () => {
    if (name.length > MAX_LOGIN)
      return fail(400, "name must be a string of at most " + String(MAX_LOGIN));
    return slash < 0
      ? { name, kind: "user", owner: "" }
      : { name, kind: "agent", owner: name.slice(0, slash) };
  });
}

/**
 * @route POST /api/admin/ids-above
 *
 * `{account, agent}`: the highest person or organization id and the highest agent id a backup
 * carries, its people's former ids included, so every account made from now on gets an id above
 * them, and a commit's noreply address naming a backup's id never names someone new (githost#197).
 * The instance's restore alone (403 for anyone else, a site administrator's token included), before
 * it puts back any account: auth's POST /service/accounts/ids-above on the caller's seal (1). 204;
 * the same again changes nothing, and ids already past them stay.
 */
async function postIdsAbove(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  if (!isRestoreCaller(caller))
    return fail(403, "Only an instance restore raises the next account ids");
  const v = await readBody(call.request);
  const id = (k: string): number => {
    const x = v[k];
    return typeof x === "number" && Number.isSafeInteger(x) && x >= 0
      ? x
      : fail(422, k + ": an account id, or 0");
  };
  const above = { account: id("account"), agent: id("agent") };
  await raiseIdsAbove(
    {
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "create",
          acting: { kind: "on", seal: ownSeal(caller) },
          rid: req.rid,
        },
        req.now,
      ),
    },
    above,
  );
  return new Response(null, { status: 204 });
}

export type { Restored };
/**
 * `formerIds` in a body (as a backup's accounts.jsonl gives them, with its `id` last): the ids the
 * account had on the instances the backup came from, so a commit's noreply address naming one is
 * theirs (githost#197). Only an instance restore says so; from any other caller it's refused. Absent
 * or empty: none.
 */
function formerIdsOf(
  v: Readonly<Record<string, unknown>>,
  caller: Parameters<typeof isRestoreCaller>[0],
): readonly number[] | undefined {
  const ids = v["formerIds"];
  if (ids === undefined || ids === null) return undefined;
  if (!isRestoreCaller(caller))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an instance restore says what ids an account had before",
    });
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_FORMER_IDS ||
    !ids.every((x) => Number.isSafeInteger(x) && Number(x) > 0)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: `formerIds: at most ${String(MAX_FORMER_IDS)} account ids`,
    });
  return ids.length === 0
    ? undefined
    : ids.filter((x): x is number => typeof x === "number");
}

/** The most former ids an account carries: one more each time it's restored. */
const MAX_FORMER_IDS = 100;

/**
 * `createdAt` in a body (ms, as a backup's accounts.jsonl has it): when the account was made on the
 * instance the backup came from. Only an instance restore says so, since it's the backup's word; from
 * any other caller it's refused. Absent or null: now.
 */
function createdAtOf(
  v: Readonly<Record<string, unknown>>,
  caller: Parameters<typeof isRestoreCaller>[0],
  now: number,
): number | undefined {
  const at = v["createdAt"];
  if (at === undefined || at === null) return undefined;
  if (!isRestoreCaller(caller))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an instance restore says when an account was made",
    });
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1 || at > now)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "createdAt: a time in ms, not ahead",
    });
  return at;
}

export {
  MAX_LOGIN,
  createdAtOf,
  fail,
  optText,
  postIdsAbove,
  putRestoredAccount,
  takenAs409,
  text,
};
