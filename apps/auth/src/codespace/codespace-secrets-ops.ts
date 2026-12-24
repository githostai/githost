// The Codespaces secrets a person's own codespace starts with (githost/program#474), as the engine asks for them:
// whose they are and for which repository, from its record and never from the machine, and which of an
// organization's it was given, so the organization's owners see it did.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as SessionClient from "../session/session-client.ts";
import type * as Session from "../session/session.ts";
import { signService } from "../sign.ts";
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
  if (Codespace.closedBy(codespace) !== undefined) return null;
  if (codespace.on === null) return { personId, repoId: null };
  const may = await CodespaceToldOps.askAccess(
    access.context,
    codespace,
    access.rid,
  );
  // Read again: it may have been locked, or deleted, while the repository was asked.
  const now = CodespaceSql.selectById(access.context.sql, id);
  return may && now !== undefined && Codespace.closedBy(now) === undefined
    ? { personId, repoId: codespace.on.repoId }
    : null;
}

/**
 * POST /codespaces/agent-secrets: an agent's session starts or wakes in it. The agent is this person's own, and
 * at the agent (1 call) the session is its live one, there. Its person's access is asked again as for theirs (2): a
 * codespace they may not be in gives no agent anything, whichever repository that one works on.
 */
async function forAgent(
  access: Account.ContextAccess,
  id: string,
  of: { readonly agentId: number; readonly session: string },
): Promise<Codespace.AgentSecrets> {
  const { context, rid } = access;
  const { person } = CodespaceOps.requireMachineOf(access, id);
  const agent = AgentsSql.selectOwned(context.sql, of.agentId);
  if (agent === undefined || !agent.made || agent.revokedAt !== null)
    return null;
  if ((await forStart(access, id)) === null) return null;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "start-secrets",
    aud: ["auth"],
    acting: { for: person.accountId },
    rid,
  });
  let start: Session.StartOf;
  try {
    start = await SessionClient.getStartOf(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: of.agentId },
      { session: of.session, runner: id },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
  const now = CodespaceSql.selectById(context.sql, id);
  return now === undefined || Codespace.closedBy(now) !== undefined
    ? null
    : {
        agentId: of.agentId,
        ownerId: person.accountId,
        zone: person.zone,
        ...start,
        // As the repository was asked just now (setAccess): it may have a new owner since the last start.
        repoOwnerId: now.on?.ownerId ?? null,
      };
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
  if (codespace.on === null || Codespace.closedBy(codespace) !== undefined)
    return false;
  CodespaceSql.addOrgSecrets(access.context.sql, codespace.id, names);
  return true;
}

export { forAgent, forStart, given };
