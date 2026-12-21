// Where a kind of access starts being recorded in an object that already held some: an entry for each
// one standing then, by nobody, `already-there`, so the log says what stood before its first change.
// A migration calls it right after the one that makes the kind's triggers, in the same start of the
// object, so nothing changes unseen between the two.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActor from "./audit-actor.ts";

/** Run `write`, which inserts into audit_entry, with copies for the Tenant `home`, queued to go. */
function alreadyThere(
  storage: DurableObjectStorage,
  home: number,
  now: number,
  write: () => void,
): void {
  AuditSql.act(
    storage,
    {
      actor: Audit.NOBODY,
      now,
      from: { act: null, why: "already-there" },
      homes: [home],
    },
    () => {
      write();
      AuditActor.queue(storage.sql, now);
    },
  );
}

export { alreadyThere };
