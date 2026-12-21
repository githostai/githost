// Where a kind of access starts being recorded in a repository that already held some: an entry for each one
// standing then, by nobody, `already-there`, so the log says what stood before its first change. A migration
// calls it right after the one that makes the kind's triggers, in the same start of the object, so nothing
// changes unseen between the two.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActor from "./audit-actor.ts";

/** Run `insert`, one statement into audit_entry, with copies for the owner's Tenant, queued to go. */
function alreadyThere(storage: DurableObjectStorage, insert: string): void {
  const { sql } = storage;
  // A repository being made has no row yet, and nothing standing.
  const [repo] = sql
    .exec<{ tenantId: number }>("SELECT tenant_id AS tenantId FROM repo")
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
      sql.exec(insert);
      AuditActor.queue(sql, now);
    },
  );
}

/** The Actions secrets a repository keeps (migrations/ci 0036). */
const secrets = (storage: DurableObjectStorage): void =>
  alreadyThere(
    storage,
    "INSERT INTO audit_entry SELECT 'secret', NULL, NULL, 'repository', r.repo_id, NULL, " +
      "json_object('name', s.name, 'for', 'actions', 'updatedAt', s.updated_at) FROM ci_secrets s, repo r",
  );

/** The register.ts a repository has (migrations/pushhooks 0014). */
const mods = (storage: DurableObjectStorage): void =>
  alreadyThere(
    storage,
    "INSERT INTO audit_entry SELECT 'mods', NULL, NULL, 'repository', r.repo_id, NULL, " +
      "json_object('file', p.bundle, 'permissions', json(p.permissions), 'commit', json_extract(p.landing, '$.new'), " +
      "'pull', json_extract(p.landing, '$.pull')) FROM push_hook_registration p, repo r WHERE p.bundle IS NOT NULL",
  );

export { mods, secrets };
