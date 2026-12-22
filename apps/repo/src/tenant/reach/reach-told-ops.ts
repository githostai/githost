// A collaborator's change, told to its repository, whose webhooks and hooks hear it (repo/members.ts).
// Queued in the change's transaction (`told/role`) and sent from the drain: one call. Only what
// GitHub's `member` is about: a direct grant on one repository. A team's grant, an organization's base
// role and the grants a repository is made with tell nothing.
//
// It's in the `told` lane, after the Tenant's other work: a repository that fails holds up only other
// tellings, and one that doesn't answer holds the queue for `within`'s limit at most.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Members from "../../repo/members.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as RepoClient from "../../repo/repo-client.ts";
import type * as Repo from "../../repo/repo.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import { within } from "./within.ts";

/** `told/role`: a direct grant on `repoId` changed. */
interface ToldMessage {
  readonly type: "told/role";
  readonly repoId: number;
  readonly change: Members.Change;
}

/**
 * Who is asking, as an event's actor; null for githost's own call. A front acting on someone's own seal
 * is them (githost#729): named as githost, their own change would be told back to them.
 */
function actorOf(access: Tenant.ContextAccess): Repo.Actor | null {
  const claims = access.opened?.claims;
  if (claims?.kind === "service" && claims.acting.kind !== "on") return null;
  const p = TenantAuth.principalOf(access);
  return { accountId: p.id, ownerId: p.owner };
}

/**
 * Queue the telling, in the change's transaction, and an agent's own (reach-agent-told-ops.ts). A change of
 * limits alone leaves the role: nothing. `making`: the agent is being made with this role, so it isn't told.
 */
function queue(
  access: Tenant.ContextAccess,
  repoId: number,
  change: Pick<Members.Change, "accountId" | "from" | "to">,
  now: number,
  making = false,
): void {
  queueBy(access.context, repoId, change, actorOf(access), now, making);
}

/** The same, from a queued step with no caller: `by` is whose act it follows from, null for githost's own. */
function queueBy(
  context: Tenant.Context,
  repoId: number,
  change: Pick<Members.Change, "accountId" | "from" | "to">,
  by: Repo.Actor | null,
  now: number,
  making = false,
): void {
  if (change.from === change.to) return;
  const message: ToldMessage = {
    type: "told/role",
    repoId,
    change: { ...change, by, at: now },
  };
  // An agent hears it too, and its person where somebody else did it (githost#674).
  if (!making)
    ReachAgentToldOps.queue(context, {
      repoId,
      accountId: change.accountId,
      from: change.from,
      to: change.to,
      by: by?.accountId ?? null,
      at: now,
    });
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: now,
  });
}

/** One call. A repository that's gone hears nothing; any other failure throws, and is tried again. */
async function tell(
  context: Tenant.Context,
  message: ToldMessage,
): Promise<void> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "roles", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    await within(
      RepoClient.roleChanged(
        { RepoDomain: context.env.RepoDomain, token },
        message.repoId,
        message.change,
      ),
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
}

export type { ToldMessage };
export { actorOf, queue, queueBy, tell };
