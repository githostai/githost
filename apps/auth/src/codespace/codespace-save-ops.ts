// Saving what a retired agent hadn't pushed in this person's codespace, as the codespace next starts
// (githost/program#474). The agent's own access ended with it, and its codespace may have slept for weeks since, so
// its githostd pushes with a credential of the person's instead: it creates `refs/heads/ended/<agent>/<time>`, once
// in each repository where they may push at that moment (repo's can.ts keepRole), and does nothing else.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as Credential from "../credential/credential.ts";
import { endedTime } from "./codespace-keep-ops.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as Codespace from "./codespace.ts";

/**
 * POST /codespaces/save: one for the work of `agent`, its login, in this person's codespace `id`. The route takes
 * only auth's own seal for it, which the agent's object makes for its own session's runner once that agent is
 * retired and its work isn't saved. 404 for one that isn't theirs, or that nothing opens now. The newest replaces
 * any before.
 */
async function give(
  access: Account.ContextAccess,
  id: string,
  agent: string,
  now: number,
): Promise<Codespace.SaveCredential> {
  const { context } = access;
  const { accountId } = context.entity;
  const token = Credential.mint("m", accountId);
  const hash = await Credential.hash(token);
  const expiresAt = now + Codespace.KEEP_TOKEN_MS;
  const ref = "refs/heads/ended/" + agent + "/" + endedTime(now);
  return context.storage.transactionSync(() => {
    const c = CodespaceSql.selectById(context.sql, id);
    if (
      CodespaceOps.livePerson(context) === undefined ||
      c === undefined ||
      Codespace.closedBy(c) !== undefined
    )
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "No such codespace",
      });
    CodespaceSql.putSave(context.sql, {
      hash,
      codespaceId: id,
      agent,
      ref,
      expiresAt,
    });
    return { token, expiresAt, ref };
  });
}

export { give };
