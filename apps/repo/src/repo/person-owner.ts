// Whether the caller is the repository's owner as themselves, which is more than administering it: only its
// owner deletes it for good (repo-ops.ts purge), and only they see every private fork of it (forks-ops.ts).
import { actsAsPerson } from "@githost/lib/claims";
import * as Can from "./can.ts";
import type * as Repo from "./repo.ts";

/**
 * `owner`: the person who owns the repository or pays for it, or an owner of its organization (1 subrequest).
 * `other`: somebody who isn't. `not-a-person`: an agent, a fine-grained token, a job or nobody, whoever's they
 * are: lib's actsAsPerson.
 */
async function personOwner(
  access: Repo.ContextAccess,
): Promise<"owner" | "other" | "not-a-person"> {
  const c = Can.decidingClaims(access.claims);
  if (c?.kind !== "user" || !actsAsPerson(c)) return "not-a-person";
  const { entity, ports } = access.context;
  if (c.id === entity.ownerId || c.id === entity.tenantId) return "owner";
  return (await ports.tenant.owns(entity.tenantId, c.id)) ? "owner" : "other";
}

export { personOwner };
