// The person an agent's pull request answers to (githost#1207), kept with it in an organization's Tenant: the one who is
// told once it's finished and nobody else will move it.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import { idsOf } from "@githost/lib/creator-path";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as AccessSetSql from "../reach/access-set-sql.ts";
import * as MadeSql from "../reach/made-sql.ts";

const personIn = (chain: readonly number[]): number | undefined =>
  chain.find((id) => !isAgentId(id));

/**
 * The person at the head of `agentId`'s chain: as its home here keeps it, as this Tenant heard of one an agent made, or for
 * a person's own agent as its role on the repository names its owner. Undefined where none of them says, as for another
 * organization's agent that a person made.
 */
function headOf(
  sql: SqlStorage,
  tenantId: number,
  repoId: number,
  agentId: number,
): number | undefined {
  const made = MadeSql.select(sql, agentId)?.chain;
  const chain =
    DirectorySql.selectChain(sql, agentId) ??
    (made === undefined ? [] : (JSON.parse(made) as number[]));
  const path = AccessSetSql.selectAccessPath(sql, repoId, agentId)?.creatorPath;
  const [owner] = path == null ? [] : idsOf(path);
  const head = personIn(chain) ?? owner;
  // An organization at the head is nobody in particular, this one or another: only a person's own Tenant hears.
  return head === tenantId ? undefined : head;
}

export { headOf };
