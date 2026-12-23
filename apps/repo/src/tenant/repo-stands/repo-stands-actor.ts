// The repo-stands aspect's queued work (githost#628): a repository was deleted or restored, and each agent with a
// role on it is told, a page at a time, so the deletion costs the same however many there are. Each agent's Account
// decides what it means there (auth's POST /session/repo-stands, through githost-session-moved): one working in it
// stops, and goes on once it's restored.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as RepoStandsSql from "./repo-stands-sql.ts";

interface RepoStandsMessage {
  readonly type: "repo/stands";
  readonly repoId: number;
  /** owner/name. */
  readonly name: string;
  readonly deleted: boolean;
  /** When, by the repository's clock, ms. */
  readonly at: number;
  /** The last agent told. */
  readonly after: number;
}

/** Agents told in one run, in one call. */
const PAGE = 50;

const repoStandsPolicies: Queue.Policies<RepoStandsMessage> = {
  "repo/stands": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "Agents working in a deleted repository go on spending on work that can't be saved there, and once it's restored nothing else starts them again. Queued because any number may have a role on it, and the deletion shouldn't wait for them. A send that fails throws, and the drain tries it again.",
    cost: 1,
    // A page off each of two indexes, the listing's row, and the next page's message.
    rows: { read: 4 * PAGE + 10, written: 6 },
  },
};

/** Tell the agents with a role on it. In the caller's transaction, while it's listed. */
function queue(
  sql: SqlStorage,
  repoId: number,
  deleted: boolean,
  at: number,
): void {
  const repo = DirectorySql.selectRepo(sql, repoId);
  if (repo === undefined) return;
  const owner = DirectorySql.selectAccount(sql, repo.ownerId)?.login ?? "";
  QueueSql.enqueue<RepoStandsMessage>(
    sql,
    {
      type: "repo/stands",
      repoId,
      name: owner + "/" + repo.name,
      deleted,
      at,
      after: 0,
    },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

async function receiveRepoStandsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: RepoStandsMessage,
): Promise<void> {
  const { env, sql } = access.context;
  const { repoId, name, deleted, at, after } = message;
  // It has been restored or deleted since: that word's own walk tells every agent, those told here included.
  const listed = DirectorySql.selectRepo(sql, repoId) !== undefined;
  if (listed === deleted) return;
  const agents = RepoStandsSql.selectAgents(sql, repoId, after, PAGE);
  const last = agents.at(-1)?.id;
  if (last === undefined) return;
  const told = agents.map(({ id, writes }): Inbound.RepoStandsMessage => ({
    kind: "repo/stands",
    agentId: id,
    ...(writes ? { writes } : {}),
    repo: { id: repoId, name },
    deleted,
    at,
  }));
  await env.SessionMovedQueue.sendBatch(told.map((body) => ({ body })));
  if (agents.length === PAGE)
    QueueSql.enqueue<RepoStandsMessage>(
      sql,
      { ...message, after: last },
      { priority: Queue.PRIORITY_FOREGROUND },
    );
}

export type { RepoStandsMessage as Message };
export {
  PAGE,
  repoStandsPolicies as policies,
  queue,
  receiveRepoStandsMessage as receive,
};
