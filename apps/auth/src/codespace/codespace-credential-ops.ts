// What `git` and `gh` use in a codespace's terminal (githost/program#474): a credential that is its person's,
// for the codespace's own repository and an hour. githostd asks for one as its runner, and hands it only to
// what its person runs; an agent working there has its own (GET /session/token). Whoever uses it is held to
// what its person may do in that repository then, as any limited token of theirs is, and is refused
// wherever a limited one is: making a credential, or anything of the person's own account or codespaces.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as Credential from "../credential/credential.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const gone = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** This person's codespace that the caller's seal is the runner of; 404 for any other caller. */
function requireRunnerOf(access: Account.ContextAccess): Codespace.Val {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "runner" ||
    caller.opened.claims.owner !== context.entity.accountId
  )
    throw gone();
  CodespaceOps.requireLivePerson(context);
  const c = CodespaceSql.selectById(context.sql, caller.opened.claims.runner);
  if (c === undefined) throw gone();
  return c;
}

/**
 * POST /codespaces/credential: one more, where its person may use codespaces on its repository now (2 calls).
 * It fails, and gives none, when that can't be asked. Its text is answered once. None while it stands by for
 * its person's agents: they work there as the person's user, and their way to githost has to be walled off
 * from this before it's given (program#474, 1279).
 */
async function give(
  access: Account.ContextAccess,
): Promise<Codespace.Credential> {
  const { context, rid } = access;
  const asked = requireRunnerOf(access);
  if (asked.on === null) return { token: null, why: "no-repository" };
  if (asked.standingBy) return { token: null, why: "standing-by" };
  const use = await CodespaceToldOps.askUse(context, asked, rid);
  if (!use.may)
    return use.why === "no-access"
      ? { token: null, why: "no-access" }
      : {
          token: null,
          why: "not-allowed",
          by: "by" in use ? use.by : null,
        };
  const { accountId } = context.entity;
  const token = Credential.mint("m", accountId);
  const hash = await Credential.hash(token);
  const expiresAt = Date.now() + Codespace.TOKEN_MS;
  return context.storage.transactionSync(() => {
    // Read again: it may have been deleted, or its access ended, while the repository was asked.
    const c = requireRunnerOf(access);
    if (c.accessEndedAt !== null) return { token: null, why: "no-access" };
    if (c.standingBy) return { token: null, why: "standing-by" };
    CodespaceSql.insertToken(context.sql, {
      hash,
      codespaceId: c.id,
      expiresAt,
    });
    return {
      token,
      expiresAt,
      login: CodespaceOps.requireLivePerson(context).login,
    };
  });
}

export { give };
