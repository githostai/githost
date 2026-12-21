// What a way into a machine was opened with: the sign-in or token whose ending closes it (session/shell-relay.ts,
// and a port's pass, port/port-ops.ts). A page names its browser's own session, a tunnel token the token gh used.
// It's looked up at its person's Account, where it lives: here for a codespace of their own, and by a call from an
// agent's (POST /tokens/stands).
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as Credential from "./credential.ts";
import * as CredentialSql from "./credential-sql.ts";

const SHA256 = /^[0-9a-f]{64}$/;
/** Longest id read: a token's is a UUID. */
const MAX_ID = 64;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const ended = (): HttpError =>
  new HttpError({
    status: 403,
    type: "credential-ended",
    message: "What this was opened with has ended: sign in again",
  });

/** The full token the caller presented, by its id; undefined for anything else, a browser it opened included. */
function tokenOf(access: Account.ContextAccess): string | undefined {
  const credential = AccountOps.principalOf(access)?.credential;
  return credential?.kind === "token" && credential.opened === undefined
    ? credential.id
    : undefined;
}

/**
 * The token a tunnel token is asked for with: 403 for a caller on anything else, whose seal has no id to name in
 * it. That's all it is: an app they connected is its person, and its seal says only the app's name. Once a seal
 * carries its connection's id, that names it here as a token's does.
 */
function requireToken(access: Account.ContextAccess): string {
  const token = tokenOf(access);
  if (token === undefined)
    throw new HttpError({
      status: 403,
      type: "token-required",
      message: "A codespace's tunnel is opened with a token: use gh",
    });
  return token;
}

/**
 * What a person's call into a machine is made with: the browser its page names, else their token. 403 for a
 * call that names neither, since nothing could tell when what it opens is to close.
 */
function ofCall(
  access: Account.ContextAccess,
  request: Request,
): Credential.OpenedWith {
  const session = request.headers.get(Credential.SESSION_HEADER);
  if (session !== null) {
    if (!SHA256.test(session))
      throw invalid(Credential.SESSION_HEADER + ": a SHA-256, in hex");
    return { session };
  }
  return { token: requireToken(access) };
}

/** Whether token or session `tokenId` still stands for this object's person, and they do. Reads two rows. */
function stands(
  context: Account.Context,
  tokenId: string,
  now: number,
): boolean {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined) return false;
  const token = CredentialSql.select(context.sql, {
    accountId: entity.accountId,
    tokenId,
  });
  return (
    entity.type === "User" &&
    entity.revokedAt === null &&
    token !== undefined &&
    token.full &&
    Credential.isLive(token, now)
  );
}

/** The id of what `by` names, where it still stands for this object's person; undefined otherwise. */
function idOf(
  context: Account.Context,
  by: Credential.OpenedWith,
  now: number,
): string | undefined {
  let id: string;
  if ("token" in by) id = by.token;
  else {
    const session = CredentialSql.selectByHash(context.sql, by.session);
    if (session?.kind !== "s") return undefined;
    id = session.tokenId;
  }
  return stands(context, id, now) ? id : undefined;
}

/** idOf, for a call that goes no further without it: 403 `credential-ended`. */
function requireId(
  context: Account.Context,
  by: Credential.OpenedWith,
  now: number,
): string {
  const id = idOf(context, by, now);
  if (id === undefined) throw ended();
  return id;
}

/** POST /tokens/stands's body: 422 for anything but one of the two. */
function parse(body: unknown): Credential.OpenedWith {
  if (AccountOps.isRecord(body)) {
    const { session, token } = body;
    if (typeof session === "string" && SHA256.test(session)) return { session };
    if (typeof token === "string" && token !== "" && token.length <= MAX_ID)
      return { token };
  }
  throw invalid("session: a session's SHA-256; or token: a token's id");
}

export { ended, idOf, ofCall, parse, requireId, requireToken, stands };
