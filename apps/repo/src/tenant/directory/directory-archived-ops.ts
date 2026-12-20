// The backfill of what Repos send since directory 0011 and 0012: whether a repository is archived, so
// the review lists that span repositories leave it out, and whether its default branch passes, so one
// that has failed since before 0012 says so. A page of the Tenant's repositories a message, by id past
// the cursor, each one call to its Repo (POST /facts/backfill, which sends only what it has to say);
// the cursor's row goes after the last page. A Tenant with no repositories when the migration ran has no row, and never queues it.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "./directory-sql.ts";
import * as RepoClient from "../../repo/repo-client.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import type * as Tenant from "../tenant.ts";

/**
 * Repositories one message asks: its subrequests. No more than the Tenant's alarm may make (routes.ts
 * ALARM_BUDGETS; alarms.test.ts), or the drain never runs it.
 */
const ASKED_AT_ONCE = 4;

/** At a wake: a backfill pending is queued, unless its message already waits from an earlier wake. */
function resume(context: Tenant.Context, now: number): void {
  if (DirectorySql.selectArchivedAfter(context.sql) === undefined) return;
  QueueSql.ensure(
    context.sql,
    { type: "directory/archived" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * One page: each repository past the cursor asked, then the cursor moved past them, or its row gone
 * after the last. A repository that's gone (404) has nothing to send. Another failed call throws,
 * and the drain tries the page again: the calls are idempotent.
 */
async function step(context: Tenant.Context): Promise<void> {
  const { sql } = context;
  const after = DirectorySql.selectArchivedAfter(sql);
  if (after === undefined) return;
  const ids = DirectorySql.selectRepoIdsAfter(sql, after, ASKED_AT_ONCE);
  if (ids.length > 0) {
    const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "facts-backfill", anonymous: true },
      rid: crypto.randomUUID(),
    });
    const access = { RepoDomain: context.env.RepoDomain, token };
    await Promise.all(
      ids.map(async (repoId) => {
        try {
          await RepoClient.backfillFacts(access, repoId);
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return;
          throw error;
        }
      }),
    );
  }
  const last = ids.at(-1);
  context.storage.transactionSync(() => {
    if (ids.length < ASKED_AT_ONCE || last === undefined) {
      DirectorySql.deleteArchivedAfter(sql);
      return;
    }
    DirectorySql.setArchivedAfter(sql, last);
    QueueSql.enqueue(
      sql,
      { type: "directory/archived" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() },
    );
  });
}

export { ASKED_AT_ONCE, resume, step };
