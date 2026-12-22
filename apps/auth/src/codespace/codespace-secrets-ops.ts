// The Codespaces secrets a person's own codespace starts with (githost/program#474), as the engine asks for them:
// whose they are and for which repository, from its record and never from the machine, and which of an
// organization's it was given, so the organization's owners see it did.
import type * as Account from "../account/account.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import type * as Codespace from "./codespace.ts";

/**
 * POST /codespaces/start-secrets: whether its person may use codespaces on its repository is asked again now (2
 * calls). Null once they may not: it then comes up only for githost to keep their work.
 */
async function forStart(
  access: Account.ContextAccess,
  id: string,
): Promise<Codespace.StartSecrets> {
  const { person, codespace } = CodespaceOps.requireMachineOf(access, id);
  const { accountId: personId } = person;
  if (codespace.on === null) return { personId, repoId: null };
  if (codespace.accessEndedAt !== null) return null;
  return (await CodespaceToldOps.askAccess(
    access.context,
    codespace,
    access.rid,
  ))
    ? { personId, repoId: codespace.on.repoId }
    : null;
}

/**
 * POST /codespaces/org-secrets: the names of its repository's organization's secrets this start gives it, kept
 * before they're given. False, and none are, once its person's access has ended.
 */
function given(
  access: Account.ContextAccess,
  id: string,
  names: readonly string[],
): boolean {
  const { codespace } = CodespaceOps.requireMachineOf(access, id);
  if (codespace.on === null || codespace.accessEndedAt !== null) return false;
  CodespaceSql.addOrgSecrets(access.context.sql, codespace.id, names);
  return true;
}

export { forStart, given };
