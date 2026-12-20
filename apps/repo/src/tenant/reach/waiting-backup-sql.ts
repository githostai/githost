// The statements only a backup's invitations and makers need (waiting-backup-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { InvitationRow } from "./reach-sql.ts";
import type { Waiting } from "./waiting-backup.ts";

/** How many invitations here haven't lapsed, counting no further than `cap`. */
function countLive(sql: SqlStorage, now: number, cap: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM invitations WHERE expires_at > ? LIMIT ?)",
      now,
      cap,
    )
    .one().n;
}

/**
 * An invitation as a backup has it; undefined, and nothing written, where the invitee has one to the
 * same place already.
 */
function insertWaiting(
  sql: SqlStorage,
  repoId: number | null,
  i: Waiting,
): Pick<InvitationRow, "inviteId"> | undefined {
  return sql
    .exec<Pick<InvitationRow, "inviteId">>(
      "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at, refs, paths) " +
        "VALUES ((SELECT COALESCE(MAX(invite_id), 0) + 1 FROM invitations), ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING invite_id AS inviteId",
      repoId === null ? "org" : "repo",
      repoId,
      i.inviteeId,
      i.role,
      i.invitedBy,
      i.createdAt,
      i.expiresAt,
      i.refs === null ? null : JSON.stringify(i.refs),
      i.paths === null ? null : JSON.stringify(i.paths),
    )
    .toArray()[0];
}

/** The agents that made `repoId`, by id, at most `limit`. */
function selectMakers(
  sql: SqlStorage,
  repoId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly agentId: number }>(
      "SELECT agent_id AS agentId FROM agent_made_repos WHERE repo_id = ? ORDER BY agent_id LIMIT ?",
      repoId,
      limit,
    )
    .toArray()
    .map((r) => r.agentId);
}

export { countLive, insertWaiting, selectMakers };
