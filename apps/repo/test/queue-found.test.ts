// An alarm's drain runs each message as its own unit of work, with its own directory Reads, and a
// lookup a replica can't answer asks the primary once per Reads (d1.ts found). So each message may
// make one call more than its type declares. drainBudget charges it (perMessage), and this holds a
// drain of messages that all miss on a replica to the alarm's budget.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  FOUND_RETRIES,
  reads,
  type D1Like,
  type D1SessionLike,
  type D1StatementLike,
} from "@githost/directory/d1";
import { repoByName } from "@githost/directory/read";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";

type Message = { readonly type: "test/lookup"; readonly n: number };

/** A replicated directory that has nothing: a replica answers every session but `first-primary`. */
function emptyReplicated(): { db: D1Like; calls: () => number } {
  let calls = 0;
  const session = (constraint: string | undefined): D1SessionLike => {
    const meta = { served_by_primary: constraint === "first-primary" };
    const statement = (): D1StatementLike => ({
      bind: () => statement(),
      all: <T>() => {
        calls++;
        return Promise.resolve({ results: [] as T[], meta });
      },
    });
    return {
      prepare: () => statement(),
      batch: (statements) => {
        calls++;
        return Promise.resolve(statements.map(() => ({ results: [], meta })));
      },
      getBookmark: () => null,
    };
  };
  return { db: { withSession: session }, calls: () => calls };
}

describe("an alarm's drain of messages that each look up a name no replica has", () => {
  it("stays within its budget, each message charged its found() retry", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("queue-found"),
      async (_instance, state: DurableObjectState) => {
        applyAspectMigrations(state.storage, QueueSql.migrations);
        const context: Queue.Context = {
          storage: state.storage,
          sql: state.storage.sql,
          activeStream: undefined,
        };
        const now = Date.now();
        try {
          for (let n = 0; n < 10; n++)
            QueueSql.enqueue<Message>(
              context.sql,
              { type: "test/lookup", n },
              { priority: 0, scheduled: now },
            );
          const directory = emptyReplicated();
          const budget = 7;
          const policies: Queue.Policies<Message> = {
            // One directory lookup.
            "test/lookup": { kind: "may-be-dropped", why: "a test's", cost: 1 },
          };
          const drained = await QueueOps.drain<Queue.Context, Message>(
            context,
            {
              entity: "test",
              now: () => now,
              retryAfter: () => 1_000,
              policies,
              ...QueueOps.drainBudget<Queue.Context, Message>(
                budget,
                policies,
                // Each message its own unit, with its own Reads, as the Domains' drains run them.
                async () => {
                  const found = await repoByName(
                    reads(directory.db),
                    "octo",
                    "nothing",
                  );
                  expect(found).toBeUndefined();
                },
                FOUND_RETRIES,
              ),
            },
          );
          // Each lookup: the replica's miss, then the primary's.
          expect(directory.calls()).toBe(drained.done * (1 + FOUND_RETRIES));
          expect(directory.calls()).toBeLessThanOrEqual(budget);
          expect(drained.done).toBe(Math.floor(budget / (1 + FOUND_RETRIES)));
          expect(drained.more).toBe(true);
        } finally {
          QueueOps.forget(context);
          await state.storage.deleteAlarm();
        }
      },
    );
  });
});
