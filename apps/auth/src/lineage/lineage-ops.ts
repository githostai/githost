// What a person's things were made from (lineage-sql.ts), kept as each is made, so a leak can end all that came
// from it and pause the ways to sign in it added. A person signed in to a browser is that person, whoever let the
// browser in, so what's made there says `signed-in` and an ordinary revoke of a token leaves it. Only a leak
// follows the browser back, to the way it signed in and to what added that.
import { HttpError } from "@githost/lib/http-error";
import type { Principal } from "@githost/lib/claims";
import type * as Account from "../account/account.ts";
import type * as Credential from "../credential/credential.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import type * as Lineage from "./lineage.ts";
import * as LineageSql from "./lineage-sql.ts";

/** The browser a principal's seal was signed for, by its session's id; null for a credential's own text, or an older seal. */
const webSessionOf = (
  credential: Principal["credential"] | undefined,
): string | null =>
  credential?.kind === "signed-in" || credential?.kind === "token"
    ? (credential.webSession ?? null)
    : null;

/**
 * Everything `source` is and came from, nearest first where that's known. 401 for a browser signed out since: its
 * seal outlasts it by up to a minute, and what's made then could name nothing. 409 past the most a line keeps:
 * refused, never cut, or whoever holds a leaked token could push it off the end.
 */
function lineOf(
  { sql, entity: { accountId } }: Account.Context,
  { webSession, madeWithId }: Lineage.Source,
): readonly string[] {
  const near: string[] = [];
  const tokenLine = (tokenId: string): readonly string[] =>
    CredentialSql.selectLine(sql, { accountId, tokenId });
  if (madeWithId !== null) near.push(...tokenLine(madeWithId));
  if (webSession !== null) {
    const session = CredentialSql.select(sql, {
      accountId,
      tokenId: webSession,
    });
    if (session?.kind !== "s")
      throw new HttpError({
        status: 401,
        type: "bad_credentials",
        message: "Bad credentials",
      });
    near.push(webSession);
    if (session.openedBy !== null && session.openedBy !== madeWithId)
      near.push(...tokenLine(session.openedBy));
  }
  const all = [...new Set([...near, ...LineageSql.withAbove(sql, near)])];
  if (all.length > CredentialSql.LINE_MAX)
    throw new HttpError({
      status: 409,
      type: "made-from-too-many",
      message:
        "This sign-in came through too many others, one after another, to add anything more. " +
        "Sign in another way, or ask an administrator for a sign-in link",
    });
  return all;
}

/**
 * Keep what `id` was made from, in the transaction that makes it. One made on a token's own text, where nothing
 * above it came from a browser, needs no rows: its madeWithId says it all.
 */
function keep(
  context: Account.Context,
  id: string,
  source: Lineage.Source,
): void {
  const { sql, entity } = context;
  if (source.webSession === null) {
    if (source.madeWithId === null) return;
    const ref = { accountId: entity.accountId, tokenId: source.madeWithId };
    const line = CredentialSql.selectLine(sql, ref);
    if (LineageSql.withAbove(sql, line).length === line.length) return;
  }
  LineageSql.insertMadeFrom(sql, id, lineOf(context, source));
}

/** The connection `id` a code was traded for came from all the code did. */
function carryToGrant(
  { sql }: Account.Context,
  codeHash: string,
  id: string,
): void {
  const above = LineageSql.withAbove(sql, [codeHash]);
  LineageSql.insertMadeFrom(
    sql,
    id,
    above.filter((a) => a !== codeHash),
  );
}

/**
 * 403 where the way to sign in was added from something that leaked, and the person has another that wasn't: it's
 * paused until they keep it or unlink it. With no other it lets them in, since nothing else would.
 * `leaked` is what an administrator's account said of a way in their link added. A leak since then is known here,
 * where their account tells this one of it (LeakedOps.linkLeaked).
 */
function requireNotPaused(
  { sql }: Account.Context,
  { method, leaked, others }: Credential.MethodAsked,
): void {
  const found = LineageSql.selectLeaked(sql, [
    ...method.line,
    ...method.elsewhere,
    ...others.flat(),
  ]);
  if (
    !leaked &&
    ![...method.line, ...method.elsewhere].some((id) => found.has(id))
  )
    return;
  if (!others.some((line) => !line.some((id) => found.has(id)))) return;
  throw new HttpError({
    status: 403,
    type: "method-paused",
    message:
      "This way to sign in was added with something that has since leaked, so it's paused",
  });
}

export { carryToGrant, keep, lineOf, requireNotPaused, webSessionOf };
