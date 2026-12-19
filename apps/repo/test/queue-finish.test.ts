// A message finished in its receiver's own transaction (queue-sql.ts finish): its row goes with what it
// did, so an invocation that dies before the drain takes it off never runs it again; a transaction that
// rolls back leaves it waiting; and one like it queued after it finished is kept.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as QueueSql from "@githost/lib/queue-sql";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const MESSAGE = { type: "test/once" } as const;

const waiting = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM actor_queue WHERE type = ?",
      MESSAGE.type,
    )
    .one().n;

/** `fn` with one message queued and claimed, as a receiver runs. */
async function claimed<T>(
  name: string,
  fn: (
    state: DurableObjectState,
    message: NonNullable<ReturnType<typeof QueueSql.claim>["claimed"]>,
  ) => T,
): Promise<T> {
  return runInDurableObject(
    env.RepoDomain.getByName(name),
    (_instance, state: DurableObjectState) => {
      const { sql } = state.storage;
      applyAspectMigrations(state.storage, MIGRATIONS);
      QueueSql.enqueue(sql, MESSAGE, { priority: 1 });
      const message = QueueSql.claim(sql, Date.now()).claimed;
      if (message?.type !== MESSAGE.type) throw new Error("not claimed");
      return fn(state, message);
    },
  );
}

describe("a message its receiver finishes", () => {
  it("is gone once that transaction commits, whether or not the drain lives to take it off", async () => {
    await claimed("queue-finish-dies", ({ storage }) => {
      storage.transactionSync(() => {
        QueueSql.finish(storage.sql);
      });
      QueueSql.unclaim(storage.sql);
      expect(waiting(storage.sql)).toBe(0);
    });
  });

  it("waits still when that transaction rolls back", async () => {
    await claimed("queue-finish-rollback", ({ storage }) => {
      expect(() => {
        storage.transactionSync(() => {
          QueueSql.finish(storage.sql);
          throw new Error("no");
        });
      }).toThrow("no");
      QueueSql.unclaim(storage.sql);
      expect(waiting(storage.sql)).toBe(1);
    });
  });

  it("is taken off by the drain where its receiver caught the rollback", async () => {
    await claimed("queue-finish-caught", ({ storage }, message) => {
      try {
        storage.transactionSync(() => {
          QueueSql.finish(storage.sql);
          throw new Error("no");
        });
      } catch {
        // Its receiver carries on.
      }
      QueueSql.ack(storage.sql, message);
      expect(waiting(storage.sql)).toBe(0);
    });
  });

  it("runs again when it was asked for again before it finished", async () => {
    await claimed("queue-finish-asked", ({ storage }, message) => {
      QueueSql.enqueue(storage.sql, MESSAGE, { priority: 1 });
      storage.transactionSync(() => {
        QueueSql.finish(storage.sql);
      });
      QueueSql.ack(storage.sql, message);
      expect(waiting(storage.sql)).toBe(1);
    });
  });

  it("leaves one like it, queued since, to run", async () => {
    await claimed("queue-finish-anew", ({ storage }, message) => {
      storage.transactionSync(() => {
        QueueSql.finish(storage.sql);
      });
      QueueSql.enqueue(storage.sql, MESSAGE, { priority: 1 });
      QueueSql.ack(storage.sql, message);
      expect(waiting(storage.sql)).toBe(1);
    });
  });
});
