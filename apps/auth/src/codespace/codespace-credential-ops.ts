// What `git` and `gh` use in a codespace's terminal (githost/program#474): a credential that is its person's,
// for every repository they can reach and an hour. githostd asks for one as its runner, and hands it only to
// what its person runs; an agent working there has its own (GET /session/token). Whoever uses it is held to
// what its person may do in each repository then, as any limited token of theirs is, and is refused
// wherever a limited one is: making a credential or a repository, or anything of the person's own account or
// codespaces. An organization's rule on codespaces is about making one on its code (codespace-make-ops.ts), and
// not where a member clones it, as on a laptop.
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
 * POST /codespaces/credential: one more, where its person may use codespaces on its repository now (2 calls;
 * none for one with no repository). It fails, and gives none, when that can't be asked. Its text is answered once. Given whether or not its
 * person's agents may work there.
 */
async function give(
  access: Account.ContextAccess,
): Promise<Codespace.Credential> {
  const { context, rid } = access;
  const asked = requireRunnerOf(access);
  const use =
    asked.on === null
      ? undefined
      : await CodespaceToldOps.askUse(context, asked, rid);
  if (use?.may === false)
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
    // Read again: it may have been deleted, locked, or its access ended, while the repository was asked.
    const c = requireRunnerOf(access);
    const shut = Codespace.closedBy(c);
    // Its machine is being stopped, and there's no answer to keep: it isn't that they lost the repository.
    if (shut === "locked")
      throw new HttpError({
        status: 409,
        type: "locked",
        message: "It's stopped until its person starts it",
      });
    if (shut === "saving")
      throw new HttpError({
        status: 409,
        type: "not-running",
        message: "It's up only so that its files are saved",
      });
    if (shut !== undefined) return { token: null, why: "no-access" };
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
