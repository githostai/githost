// POST /audit/sign-ins: what changed in how this person signs in, from the sign-in D1 (signin/
// signin-changes.ts), written in their audit log as it was made: by whom, when, and before and after.
// A change that's here already writes nothing, so a delivery cut off and sent again keeps one.
//
// A method taken away signs out the browsers signed in with it, in the same transaction: whoever holds
// the other end of it isn't its person any more.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import type { SignInAct } from "../signin/signin-acts.ts";
import * as AuditActs from "./audit-acts.ts";

/** The most changes one call carries. */
const MAX_CHANGES = 100;

/** A way to sign in added or taken away, or an administrator's sign-in link made or ended. */
type SignInChange = {
  readonly act: SignInAct;
  readonly made: boolean;
} & (
  | {
      readonly what: "method";
      /** The identity by its digest, which the log keeps; its email goes in audit_names. */
      readonly identity: string;
      readonly provider: string;
      readonly issuer: string;
      readonly email: string | null;
    }
  | { readonly what: "link"; readonly expiresAt: number }
);

interface SignInChangesBody {
  readonly changes: readonly SignInChange[];
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";

/** An act as the D1's row has it: who, as another object's cause is read, and when and why. */
function parseAct(v: unknown): SignInAct {
  const cause = Audit.parseCause(v);
  if (cause === null || !AccountOps.isRecord(v) || typeof v["at"] !== "number")
    throw invalid("act: an audit act");
  const from = v["from"];
  return {
    ...cause,
    at: v["at"],
    from:
      AccountOps.isRecord(from) && isText(from["why"])
        ? {
            act: isText(from["act"]) ? from["act"] : null,
            // auth's own statements wrote it, from an Audit.Why.
            why: from["why"] as Audit.Why,
          }
        : null,
  };
}

function parseChange(v: unknown): SignInChange {
  if (!AccountOps.isRecord(v) || typeof v["made"] !== "boolean")
    throw invalid("changes: each {act, what, made, ...}");
  const base = { act: parseAct(v["act"]), made: v["made"] };
  if (v["what"] === "link" && typeof v["expiresAt"] === "number")
    return { ...base, what: "link", expiresAt: v["expiresAt"] };
  const { identity, provider, issuer, email } = v;
  if (
    v["what"] !== "method" ||
    !isText(identity) ||
    !isText(provider) ||
    !isText(issuer) ||
    !(email === null || isText(email))
  )
    throw invalid("changes: a method's identity, provider, issuer and email");
  return { ...base, what: "method", identity, provider, issuer, email };
}

function parseSignInChanges(body: unknown): SignInChangesBody {
  const changes = AccountOps.isRecord(body) ? body["changes"] : undefined;
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES)
    throw invalid("changes: at most " + String(MAX_CHANGES));
  return { changes: changes.map(parseChange) };
}

/** What a change's entry says stood, on the side where it stood. */
const stateOf = (c: SignInChange): Audit.State =>
  c.what === "link"
    ? { link: "made", expiresAt: c.expiresAt }
    : { identity: c.identity, provider: c.provider, issuer: c.issuer };

const whatOf = (c: SignInChange): Audit.What =>
  c.what === "link" ? "sign-in" : "sign-in-method";

/** Whether the change is in the log: by its act and which way in it was. One act makes or ends one link at most. */
const isKept = (sql: SqlStorage, c: SignInChange): boolean =>
  sql
    .exec(
      "SELECT 1 FROM audit_log WHERE json_extract(entry, '$.act') = ? AND json_extract(entry, '$.what') = ? " +
        "AND (json_type(entry, '$.before') = 'null') = ? AND origin IS NULL " +
        "AND coalesce(json_extract(entry, '$.after.identity'), json_extract(entry, '$.before.identity')) IS ? LIMIT 1",
      c.act.act,
      whatOf(c),
      c.made ? 1 : 0,
      c.what === "method" ? c.identity : null,
    )
    .toArray().length > 0;

/** Record each change that isn't yet, as it was made, all or none. */
function record(context: Account.Context, body: SignInChangesBody): void {
  const { sql, storage, entity } = context;
  countItems(body.changes.length);
  const account = { kind: "account", id: entity.accountId } as const;
  storage.transactionSync(() => {
    for (const c of body.changes) {
      if (isKept(sql, c)) continue;
      const { act, at, by, admin, through, from, reason } = c.act;
      AuditActs.act(
        context,
        {
          actor: { by, through, login: null },
          now: at,
          admin,
          act,
          from: from ?? undefined,
          reason,
        },
        () => {
          if (c.what === "method" && c.email !== null)
            AuditSql.noteName(sql, "sign-in", c.identity, c.email, at);
          AuditSql.entry(sql, {
            what: whatOf(c),
            who: account,
            on: account,
            before: c.made ? null : stateOf(c),
            after: c.made ? stateOf(c) : null,
          });
          if (c.what === "method" && !c.made)
            CredentialSql.deleteSessionsSignedInWith(
              sql,
              entity.accountId,
              c.identity,
              at,
            );
        },
      );
    }
  });
}

/** POST /audit/sign-ins: auth's own, for the account it acts for. */
async function postSignInChanges(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  const forId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (forId !== context.entity.accountId || context.entity.type !== "User")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "How a person signs in is recorded at their own account",
    });
  record(context, parseSignInChanges(await AccountOps.readJson(request)));
  return new Response(null, { status: 204 });
}

export type { SignInChange, SignInChangesBody };
export { MAX_CHANGES, postSignInChanges };
