// `POST /audit/copies`: entries from the objects a purge empties (a repository, its keys), kept here
// with the owner, as they were written there (@githost/lib/audit-sql).
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as ClaudeSavedOps from "./claude-saved/claude-saved-ops.ts";
import * as DirectorySql from "./directory/directory-sql.ts";
import * as SteppedInOps from "./stepped-in/stepped-in-ops.ts";
import type * as Tenant from "./tenant.ts";
import { contract, isInt, isObject, isStr, type Json } from "./tenant-parse.ts";

const ORIGIN = /^[a-z]\d{1,16}$/;

const isNamed = (v: unknown): v is Audit.NamedAccount =>
  isObject(v) && isInt(v["id"]) && isStr(v["name"]);

/** An identity's email, by its digest: only an Account's copies have one. */
const isSignIn = (v: unknown): v is Audit.NamedSignIn =>
  isObject(v) && isStr(v["id"]) && isStr(v["name"]);

/** What a key is called, by its id: only a keys object's copies have one. */
const isKey = (v: unknown): v is Audit.NamedKey =>
  isObject(v) && isStr(v["id"]) && isStr(v["name"]);

function parseCopy(v: unknown): Audit.CopiesBody["copies"][number] {
  if (!isObject(v)) return contract("A copy is {seq, entry, names}");
  const { seq, entry, names, signIn, key, reason } = v;
  if (
    !isInt(seq) ||
    !isStr(entry) ||
    !Array.isArray(names) ||
    !names.every(isNamed) ||
    !(signIn === undefined || isSignIn(signIn)) ||
    !(key === undefined || isKey(key)) ||
    !(reason === undefined || isStr(reason))
  )
    return contract("A copy is {seq, entry, names}");
  return { seq, entry, names, signIn, key, reason };
}

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * Whether account `id`'s home is this Tenant: it is the Tenant's own account (the person or the
 * organization), an agent this Tenant owns, or one whose copies it has kept already (an agent
 * deleted since leaves no account row, and its last copies still come). All local reads.
 */
function homedHere(context: Tenant.Context, id: number): boolean {
  if (id === context.entity.tenantId) return true;
  if (
    DirectorySql.selectAccount(context.sql, id)?.ownerId ===
    context.entity.tenantId
  )
    return true;
  return (
    context.sql
      .exec(
        "SELECT 1 FROM audit_log WHERE origin = ? LIMIT 1",
        "a" + String(id),
      )
      .toArray().length > 0
  );
}

/**
 * Keep the copies `body` carries. Account origins (`a<id>`) are auth's alone: auth speaks only for
 * the Account it acts for, homed here, so one Account's copies can't pass for another's or land in
 * another Tenant's log; and repo's objects never send one. An agent's first copies can beat the
 * stream that tells this Tenant it was made: refused, they're sent again with backoff.
 */
function keep(access: Tenant.ContextAccess, body: Json, now: number): void {
  const { context } = access;
  const { origin, copies } = body;
  if (!isStr(origin) || !ORIGIN.test(origin))
    return contract("origin is an object's name, as r7");
  const o = access.opened;
  if (o?.iss === "auth") {
    if (
      o.claims.kind !== "service" ||
      o.claims.acting.kind !== "for" ||
      origin !== "a" + String(o.claims.acting.id)
    )
      forbidden("auth sends an Account's own copies, as a<the id it acts for>");
    else if (!homedHere(context, o.claims.acting.id))
      forbidden(
        "This Tenant isn't account " + String(o.claims.acting.id) + "'s home",
      );
  } else if (origin.startsWith("a"))
    forbidden("An Account's copies come from auth");
  if (!Array.isArray(copies) || copies.length > AuditSql.MAX_COPIES)
    return contract(
      "copies is a list of at most " + String(AuditSql.MAX_COPIES),
    );
  const parsed = copies.map(parseCopy);
  countItems(parsed.length);
  // An email of how somebody signs in is looked up and named as an account is.
  countItems(parsed.filter((c) => c.signIn !== undefined).length);
  // So is a key.
  countItems(parsed.filter((c) => c.key !== undefined).length);
  context.storage.transactionSync(() => {
    // An agent's wake hangs on these: a saved Claude secret starts those asleep for want of one (githost#744).
    ClaudeSavedOps.hear(context, origin, parsed);
    countItems(AuditSql.insertCopies(context.sql, origin, parsed, now));
    SteppedInOps.queueCopies(
      context,
      // Each was written by an Audit act in the object it comes from.
      parsed.map((c) => JSON.parse(c.entry) as Audit.Entry),
      now,
    );
  });
}

export { keep };
