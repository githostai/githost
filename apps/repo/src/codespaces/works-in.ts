// Which repository an agent works in, for what's kept for some repositories only: an organization's Claude credential
// (codespaces-claude.ts), as auth picks where a session starts and as api lets each call to Claude go. Both ask here, so
// they never disagree.
//
// It's the rule every other Codespaces secret goes by (api's secrets-reach.ts, githost#755; docs/using/agents.md):
//
// - Its goal's repository, where it may write there. A goal that's called done or cleared leaves it working there until
//   it's given another, so an agent isn't cut off in the middle of its last turn, nor when it's asked about that work.
// - With no goal in one, the only repository it may write in.
// - With several, none: nothing says which.
//
// So a person can say beforehand which agents a choice of repositories takes in, and an agent can't move itself into one:
// only somebody above it sets its goal. The agent's home says where it may write, and that says only where to ask. Each
// repository decides for itself.
//
// Subrequests: with a goal, the directory (1) and its repository (1). Where that doesn't settle it, the home (1), at most
// Views.WRITES_NAMED repositories (5) and the directory (1). A repository the directory doesn't find is asked for once more (1).
// At most 10.
import {
  repoByName,
  reposByIds,
  type DirectoryRepo,
  type Reads,
} from "@githost/directory/read";
import type { CollabAccess } from "../issues/issues-client.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as CodespacesClaude from "./codespaces-claude.ts";
import * as CodespacesRepoClient from "./codespaces-repo-client.ts";

interface Access {
  readonly RepoDomain: CollabAccess["RepoDomain"];
  readonly TenantDomain: Parameters<
    typeof TenantClient.agentWrites
  >[0]["TenantDomain"];
  readonly directory: Reads;
  /** The caller's own claim for the agent. */
  readonly token: string;
}

/** The agent, as its own Account says of it. */
interface Agent {
  /** The account it belongs to, whose Tenant is its home. */
  readonly homeId: number;
  /** The accounts above it, nearest first: who caps its role. */
  readonly chain: readonly number[];
  /** Its goal's repository, or its last one's where it has none now, `owner/name`; null: that goal is in none. */
  readonly goal: string | null;
}

type WorksIn =
  | {
      readonly repo: DirectoryRepo;
      /** Private or internal. */
      readonly private: boolean;
      /** Its goal is there; otherwise it's the only one it may write in. */
      readonly byGoal: boolean;
    }
  | { readonly repo: null };

async function worksIn(access: Access, agent: Agent): Promise<WorksIn> {
  const { directory, RepoDomain, TenantDomain, token } = access;
  const mayWrite = (id: number) =>
    CodespacesRepoClient.mayWrite({ RepoDomain, token }, id, {
      ownerId: agent.homeId,
      chain: agent.chain,
    });
  const [owner = "", name = ""] = (agent.goal ?? "").split("/");
  const named =
    owner === "" || name === ""
      ? undefined
      : await repoByName(directory, owner, name);
  if (named !== undefined) {
    const there = await mayWrite(named.id);
    if (there.may) return { repo: named, private: there.private, byGoal: true };
  }
  const { first, several } = await TenantClient.agentWrites(
    { TenantDomain, token },
    { tenantId: agent.homeId },
    [],
  );
  if (several) return { repo: null };
  const answers = await Promise.all(
    first.map(async (id) => ({ id, there: await mayWrite(id) })),
  );
  const [only, ...more] = answers.flatMap(({ id, there }) =>
    there.may ? [{ id, private: there.private }] : [],
  );
  if (only === undefined || more.length > 0) return { repo: null };
  const repo = (await reposByIds(directory, [only.id])).get(only.id);
  return repo === undefined
    ? { repo: null }
    : { repo, private: only.private, byGoal: false };
}

/** What `accountId`'s keys object is told of it: another owner's private repository is none of the account's. */
const toldTo = (
  { repo, ...at }: WorksIn,
  accountId: number,
): CodespacesClaude.RuntimeAt => ({
  repo:
    repo === null
      ? null
      : {
          id: repo.id,
          private: "private" in at && at.private && repo.ownerId === accountId,
        },
});

export type { Access, Agent, WorksIn };
export { toldTo, worksIn };
