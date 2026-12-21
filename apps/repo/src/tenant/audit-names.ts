// The accounts this Tenant's audit log has a name for, checked against the directory once a day: a
// deleted one's name goes (its entries stay), and a renamed one's new name is noted. It covers
// whoever the log names, a member or not: somebody named only in a repository's copied entries is in no
// other list here. An agent's name stays when it's retired, as the directory keeps it.
//
// A page of names a message, each one directory read; the last queues the next day's first. A Tenant's first walk
// is queued as it's made (begin), so a log checks its names however it heard them.
import { accountsByIds, isAgentId } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/audit-checked/0001-names.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Tenant from "./tenant.ts";

const checkedMigrations: readonly Migration[] = [
  { aspect: "audit-checked", version: 1, name: "names", sql: migration0001 },
];

interface AuditNamesMessage {
  readonly type: "reach/audit-names";
  /** The last id the page before read, as audit_names keeps it; "" starts the walk. */
  readonly after: string;
}

const CHECK_MS = 24 * 3600_000;
/** Names a step checks: the directory's cap on one read by ids. */
const NAMES_STEP = 100;

function queue(sql: SqlStorage, after: string, at: number): void {
  QueueSql.ensure(
    sql,
    { type: "reach/audit-names", after },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** The first walk, a day after a Tenant is made: from then on each queues the next. */
function begin(sql: SqlStorage, now: number): void {
  queue(sql, "", now + CHECK_MS);
}

/** `reach/audit-names`, one page. A failed directory read throws, and the drain tries it again. */
async function step(
  context: Tenant.Context,
  after: string,
  now: number,
): Promise<void> {
  const { sql } = context;
  const page = AuditSql.selectNamed(sql, after, NAMES_STEP);
  const last = page.at(-1);
  countItems(page.length);
  if (last === undefined) {
    queue(sql, "", now + CHECK_MS);
    return;
  }
  const named = page.filter(
    (n) => n.name !== null && Number(n.id) > 0 && !isAgentId(Number(n.id)),
  );
  const found = await accountsByIds(
    context.directory,
    named.map((n) => Number(n.id)),
  );
  context.storage.transactionSync(() => {
    for (const { id, name, since } of named) {
      const account = found.get(Number(id));
      // Missing, it may only be too new for the copy of the directory that was read.
      if (
        account === undefined
          ? since < now - CHECK_MS
          : account.retiredAt !== undefined
      ) {
        AuditSql.removeNames(sql, "account", id, "account-deleted", now);
        // The person's own Tenant also has the emails they signed in with.
        if (Number(id) === context.entity.tenantId)
          AuditSql.removeSignInNames(sql, "account-deleted", now);
      } else if (account !== undefined && account.login !== name)
        AuditSql.noteName(sql, "account", id, account.login, now);
    }
    if (page.length === NAMES_STEP) queue(sql, last.id, now);
    else queue(sql, "", now + CHECK_MS);
  });
}

export type { AuditNamesMessage as Message };
export { NAMES_STEP, begin, checkedMigrations as migrations, step };
