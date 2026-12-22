// The Codespaces secrets a person's own codespace starts with (githost/program#474), as the engine asks for them:
// whose they are and for which repository, from its record and never from the machine, and which of an
// organization's it was given, so the organization's owners see it did.
import type * as Account from "../account/account.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

/**
 * POST /codespaces/start-secrets: whether its person may use codespaces on its repository is asked again now (2
 * calls). Null once they may not, when it comes up only for githost to keep their work, and while it's locked.
 */
async function forStart(
  access: Account.ContextAccess,
  id: string,
): Promise<Codespace.StartSecrets> {
  const { person, codespace } = CodespaceOps.requireMachineOf(access, id);
  const { accountId: personId } = person;
  if (Codespace.shutBy(codespace) !== undefined) return null;
  if (codespace.on === null) return { personId, repoId: null };
  const may = await CodespaceToldOps.askAccess(
    access.context,
    codespace,
    access.rid,
  );
  // Read again: it may have been locked, or deleted, while the repository was asked.
  const now = CodespaceSql.selectById(access.context.sql, id);
  return may && now !== undefined && Codespace.shutBy(now) === undefined
    ? { personId, repoId: codespace.on.repoId }
    : null;
}

/**
 * POST /codespaces/org-secrets: the names of its repository's organization's secrets this start gives it, kept
 * before they're given. False, and none are, once its person's access has ended or while it's locked.
 */
function given(
  access: Account.ContextAccess,
  id: string,
  names: readonly string[],
): boolean {
  const { codespace } = CodespaceOps.requireMachineOf(access, id);
  if (codespace.on === null || Codespace.shutBy(codespace) !== undefined)
    return false;
  CodespaceSql.addOrgSecrets(access.context.sql, codespace.id, names);
  return true;
}

export { forStart, given };
