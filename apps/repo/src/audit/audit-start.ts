// Where a kind of access starts being recorded in a repository that already held some: an entry for each one
// standing then, by nobody, `already-there`, so the log says what stood before its first change. A migration
// calls it right after the one that makes the kind's triggers, in the same start of the object, so nothing
// changes unseen between the two.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActor from "./audit-actor.ts";

/** Run `write`, which adds what stands to the log, with copies for the owner's Tenant, queued to go. */
function alreadyThere(
  storage: DurableObjectStorage,
  write: (repoId: number) => void,
): void {
  const { sql } = storage;
  // A repository being made has no row yet, and nothing standing.
  const [repo] = sql
    .exec<{ repoId: number; tenantId: number }>(
      "SELECT repo_id AS repoId, tenant_id AS tenantId FROM repo",
    )
    .toArray();
  if (repo === undefined) return;
  const now = Date.now();
  AuditSql.act(
    storage,
    {
      actor: Audit.NOBODY,
      now,
      from: { act: null, why: "already-there" },
      homes: [repo.tenantId],
    },
    () => {
      write(repo.repoId);
      AuditActor.queue(sql, now);
    },
  );
}

/** The Actions secrets a repository keeps (migrations/ci 0036). */
const secrets = (storage: DurableObjectStorage): void =>
  alreadyThere(storage, (repoId) => {
    storage.sql.exec(
      "INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', ?, NULL, " +
        "json_object('name', name, 'for', 'actions', 'updatedAt', updated_at) FROM ci_secrets",
      repoId,
    );
  });

export { alreadyThere, secrets };
