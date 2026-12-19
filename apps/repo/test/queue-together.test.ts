// What one transaction queues for now goes in one row, and each message of it still runs as one in a
// row of its own would: by its priority, its place in line, its lane, its cost and its retries. On a
// real object's storage, with what an evicted object leaves behind.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";

const HOUR_MS = 3_600_000;

interface Message {
  readonly type: "send/out" | "a/one" | "a/two" | "b/one" | "c/one";
  readonly n?: number;
}

const POLICY: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why: "a test's",
  cost: 1,
};
const POLICIES: Queue.Policies<Message> = {
  "send/out": POLICY,
  "a/one": POLICY,
  "a/two": POLICY,
  "b/one": POLICY,
  "c/one": POLICY,
};

const FIRST: Queue.EnqueueParams = { priority: Queue.PRIORITY_FOREGROUND };
const THEN: Queue.EnqueueParams = { priority: Queue.PRIORITY_BACKGROUND };

/** Run `fn` with the queue of an object of its own. */
async function withQueue(
  name: string,
  fn: (context: Queue.Context) => Promise<void> | void,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("queue-together-" + name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, QueueSql.migrations);
      const context = {
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
      };
      try {
        await fn(context);
      } finally {
        QueueOps.forget(context);
        await state.storage.deleteAlarm();
      }
    },
  );
}

interface DrainParams {
  readonly ran: string[];
  readonly at?: number;
  readonly budget?: number;
  readonly retrying?: boolean;
  /** Runs inside each message. */
  readonly during?: (message: Message) => void;
}

/** One drain, recording what ran. */
function drain(
  context: Queue.Context,
  { ran, at, budget = 100, retrying, during }: DrainParams,
): Promise<QueueOps.Drained> {
  let left = budget;
  return QueueOps.drain<Queue.Context, Message>(context, {
    entity: "test",
    receive: async (_access, message) => {
      left -= 1;
      during?.(message);
      ran.push(message.type);
      await Promise.resolve();
    },
    policies: POLICIES,
    now: () => at ?? Date.now(),
    budgetLeft: () => left,
    retryAfter: () => HOUR_MS,
    retrying,
  });
}

/** What waits, in order: a group as its steps' types in brackets. */
const waiting = (context: Queue.Context): string[] =>
  context.sql
    .exec<{ type: string; payload: string }>(
      "SELECT type, payload FROM actor_queue ORDER BY priority, scheduled, messageId",
    )
    .toArray()
    .map(({ type, payload }) =>
      type === "queue/group"
        ? "[" +
          (JSON.parse(payload) as { steps: { message: Message }[] }).steps
            .map((s) => s.message.type)
            .join(" ") +
          "]"
        : type,
    );

/** A write that queues `types`, the first at the front and the rest behind it. */
function write(
  context: Queue.Context,
  ...types: readonly Message["type"][]
): void {
  QueueSql.together(context.storage, () => {
    for (const type of types)
      QueueSql.ensure<Message>(
        context.sql,
        { type },
        type === "send/out" ? FIRST : THEN,
      );
  });
}

describe("messages queued together", () => {
  it("wait in one row, run in order, and leave none", async () => {
    await withQueue("one-row", async (context) => {
      write(context, "a/one", "send/out", "b/one", "a/one");
      expect(waiting(context)).toEqual(["[a/one send/out b/one]"]);
      const ran: string[] = [];
      expect(await drain(context, { ran })).toEqual({
        done: 3,
        dropped: 0,
        more: false,
      });
      expect(ran).toEqual(["send/out", "a/one", "b/one"]);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("are one message's own row when there's one, and keep rows of their own for later or for a lull", async () => {
    await withQueue("alone", (context) => {
      QueueSql.together(context.storage, () => {
        QueueSql.enqueue<Message>(context.sql, { type: "a/one" }, THEN);
        QueueSql.ensure<Message>(
          context.sql,
          { type: "b/one" },
          { ...THEN, scheduled: Date.now() + HOUR_MS },
        );
        QueueSql.enqueue<Message>(
          context.sql,
          { type: "c/one" },
          { priority: Queue.PRIORITY_IDLE },
        );
      });
      expect(waiting(context)).toEqual(["a/one", "b/one", "c/one"]);
    });
  });

  it("take turns with the rows: what's more urgent, or was queued first, goes before", async () => {
    await withQueue("turns", async (context) => {
      QueueSql.enqueue<Message>(context.sql, { type: "a/two" }, THEN);
      write(context, "send/out", "a/one", "b/one");
      const ran: string[] = [];
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type === "a/one")
            QueueSql.enqueue<Message>(context.sql, { type: "c/one" }, FIRST);
        },
      });
      expect(ran).toEqual(["send/out", "a/two", "a/one", "c/one", "b/one"]);
    });
  });

  it("are forgotten when the write throws, and join the outer write's when inside one", async () => {
    await withQueue("throws", (context) => {
      expect(() =>
        QueueSql.together(context.storage, () => {
          QueueSql.ensure<Message>(context.sql, { type: "a/one" }, THEN);
          throw new Error("refused");
        }),
      ).toThrow("refused");
      expect(waiting(context)).toEqual([]);
      QueueSql.together(context.storage, () => {
        QueueSql.ensure<Message>(context.sql, { type: "a/one" }, THEN);
        write(context, "b/one");
        expect(() =>
          QueueSql.together(context.storage, () => {
            QueueSql.ensure<Message>(context.sql, { type: "c/one" }, THEN);
            throw new Error("refused");
          }),
        ).toThrow("refused");
      });
      expect(waiting(context)).toEqual(["[a/one b/one]"]);
    });
  });
});

describe("a step that can't run now", () => {
  it("fails alone: it waits in its own row, its lane behind it, and the other lanes go on", async () => {
    await withQueue("fails", async (context) => {
      write(context, "a/one", "b/one", "a/two", "c/one");
      const ran: string[] = [];
      const at = Date.now();
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type === "a/one") throw new Error("down");
        },
      });
      expect(ran).toEqual(["b/one", "c/one"]);
      expect(waiting(context)).toEqual(["a/one", "a/two"]);
      expect(
        context.sql
          .exec(
            "SELECT attempts FROM actor_queue WHERE type = 'a/one' AND heldUntil IS NOT NULL",
          )
          .one(),
      ).toEqual({ attempts: 1 });
      // Another write's: its lane is held, the rest goes.
      write(context, "a/two", "b/one");
      await drain(context, { ran });
      expect(ran).toEqual(["b/one", "c/one", "b/one"]);
      await drain(context, { ran, at: at + 2 * HOUR_MS });
      expect(ran.slice(3)).toEqual(["a/one", "a/two"]);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("waits for the next alarm when its cost no longer fits, without the steps that ended", async () => {
    await withQueue("budget", async (context) => {
      write(context, "send/out", "a/one", "b/one", "c/one");
      const ran: string[] = [];
      expect(await drain(context, { ran, budget: 2 })).toEqual({
        done: 2,
        dropped: 0,
        more: true,
      });
      expect(waiting(context)).toEqual(["[b/one c/one]"]);
      await drain(context, { ran, budget: 1 });
      expect(waiting(context)).toEqual(["c/one"]);
      await drain(context, { ran });
      expect(ran).toEqual(["send/out", "a/one", "b/one", "c/one"]);
    });
  });
});

describe("a drain that ends in the middle of a group", () => {
  it("at its cap leaves the rest, without the steps that ended", async () => {
    await withQueue("cap", async (context) => {
      for (let n = 0; n < 48; n++)
        QueueSql.enqueue<Message>(context.sql, { type: "a/two", n }, THEN);
      write(context, "a/one", "b/one", "c/one");
      const ran: string[] = [];
      expect(await drain(context, { ran })).toEqual({
        done: 50,
        dropped: 0,
        more: true,
      });
      expect(waiting(context)).toEqual(["c/one"]);
    });
  });

  it("by throwing keeps its row and an alarm for it", async () => {
    await withQueue("thrown", async (context) => {
      write(context, "a/one", "b/one");
      const ran: string[] = [];
      let left = 1;
      await expect(
        QueueOps.drain<Queue.Context, Message>(context, {
          entity: "test",
          receive: async (_access, message) => {
            ran.push(message.type);
            await Promise.resolve();
          },
          policies: POLICIES,
          budgetLeft: () => {
            if (left-- === 0) throw new Error("lost");
            return 100;
          },
          retryAfter: () => HOUR_MS,
        }),
      ).rejects.toThrow("lost");
      expect(ran).toEqual(["a/one"]);
      await QueueOps.scheduleNextAlarm(context, Date.now());
      expect(await context.storage.getAlarm()).not.toBeNull();
      await drain(context, { ran, retrying: true });
      expect(ran).toEqual(["a/one", "a/one", "b/one"]);
      expect(waiting(context)).toEqual([]);
    });
  });
});

describe("an object that goes away in the middle of a group", () => {
  it("loses no step: each runs, those that ended once more, and one that kills its run is counted alone", async () => {
    await withQueue("evicted", async (context) => {
      write(context, "a/one", "b/one", "c/one");
      const first = QueueSql.claim<Message>(context.sql, Date.now()).claimed;
      if (first === undefined) throw new Error("nothing claimed");
      expect(first.type).toBe("a/one");
      QueueSql.ack(context.sql, first);
      expect(QueueSql.claim(context.sql, Date.now()).claimed?.type).toBe(
        "b/one",
      );
      // Evicted here: what's in memory goes, the row doesn't.
      QueueSql.forget(context.sql);
      expect(waiting(context)).toEqual(["[a/one b/one c/one]"]);
      const ran: string[] = [];
      const attempts: unknown[] = [];
      await drain(context, {
        ran,
        retrying: true,
        during: () => {
          attempts.push(
            ...context.sql
              .exec("SELECT type FROM actor_queue WHERE attempts > 0")
              .toArray(),
          );
        },
      });
      expect(ran).toEqual(["a/one", "b/one", "c/one"]);
      expect(attempts).toEqual([
        { type: "a/one" },
        { type: "b/one" },
        { type: "c/one" },
      ]);
      expect(waiting(context)).toEqual([]);
    });
  });
});

describe("a step its receiver finishes in its own transaction", () => {
  it("never runs again once that commits, though the object goes away; and does when it rolls back", async () => {
    await withQueue("finishes", (context) => {
      const { sql, storage } = context;
      const run = (type: Message["type"], commits: boolean): void => {
        const { claimed } = QueueSql.claim<Message>(sql, Date.now());
        expect(claimed?.type).toBe(type);
        const finish = (): void => {
          storage.transactionSync(() => {
            QueueSql.finish(sql);
            if (!commits) throw new Error("refused");
          });
        };
        if (commits) finish();
        else expect(finish).toThrow("refused");
      };
      write(context, "a/one", "b/one", "c/one");
      run("a/one", false);
      QueueSql.forget(sql);
      expect(waiting(context)).toEqual(["[a/one b/one c/one]"]);
      run("a/one", true);
      QueueSql.forget(sql);
      expect(waiting(context)).toEqual(["[b/one c/one]"]);
      run("b/one", true);
      QueueSql.forget(sql);
      expect(waiting(context)).toEqual(["[c/one]"]);
      run("c/one", true);
      QueueSql.forget(sql);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("ends as any step does in a drain, committed or rolled back, and one like it asked for since runs", async () => {
    await withQueue("finishes-drain", async (context) => {
      const { sql, storage } = context;
      write(context, "a/one", "b/one", "c/one", "a/two");
      const ran: string[] = [];
      await drain(context, {
        ran,
        during: ({ type }) => {
          const finish = (): void => {
            storage.transactionSync(() => {
              QueueSql.finish(sql);
              if (type === "b/one") throw new Error("refused");
            });
          };
          if (type === "b/one") expect(finish).toThrow("refused");
          else finish();
          if (type === "a/one" && ran.length === 0)
            QueueSql.enqueue<Message>(sql, { type }, THEN);
        },
      });
      expect(ran).toEqual(["a/one", "b/one", "c/one", "a/two", "a/one"]);
      expect(waiting(context)).toEqual([]);
    });
  });
});

describe("a message asked for again", () => {
  it("joins one waiting in a group, or in a row, and is taken out when it's wanted sooner", async () => {
    await withQueue("joins", (context) => {
      write(context, "a/one", "b/one");
      QueueSql.ensure<Message>(context.sql, { type: "a/one" }, THEN);
      write(context, "a/one", "b/one");
      expect(waiting(context)).toEqual(["[a/one b/one]"]);
      QueueSql.enqueue<Message>(context.sql, { type: "c/one" }, THEN);
      write(context, "c/one", "b/one", "a/two");
      expect(waiting(context)).toEqual(["[a/one b/one]", "c/one", "a/two"]);
      QueueSql.enqueue<Message>(context.sql, { type: "a/one" }, FIRST);
      expect(waiting(context)).toEqual(["a/one", "b/one", "c/one", "a/two"]);
    });
  });

  it("as its group runs: the running one and one that ended run again, one to come runs once", async () => {
    await withQueue("again", async (context) => {
      write(context, "a/one", "b/one", "c/one");
      const ran: string[] = [];
      let asked = false;
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type !== "b/one" || asked) return;
          asked = true;
          for (const again of ["a/one", "b/one", "c/one"] as const)
            QueueSql.ensure<Message>(context.sql, { type: again }, THEN);
        },
      });
      expect(ran).toEqual(["a/one", "b/one", "c/one", "a/one", "b/one"]);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("for later and for now, as it runs: it runs again now, and at the later time", async () => {
    await withQueue("later-and-now", async (context) => {
      write(context, "a/one", "b/one");
      const at = Date.now();
      const ran: string[] = [];
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type !== "a/one" || ran.length > 0) return;
          for (const scheduled of [at + HOUR_MS, at])
            QueueSql.enqueue<Message>(
              context.sql,
              { type },
              { ...THEN, scheduled },
            );
        },
      });
      expect(ran).toEqual(["a/one", "b/one", "a/one"]);
      expect(
        context.sql.exec("SELECT type, scheduled FROM actor_queue").toArray(),
      ).toEqual([{ type: "a/one", scheduled: at + HOUR_MS }]);
    });
  });

  it("for later, as it runs: the time is in a row of its own at once", async () => {
    await withQueue("later", async (context) => {
      write(context, "a/one", "b/one");
      const at = Date.now();
      const ran: string[] = [];
      const rows: unknown[] = [];
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type !== "a/one" || rows.length > 0) return;
          QueueSql.enqueue<Message>(
            context.sql,
            { type },
            { ...THEN, scheduled: at + HOUR_MS },
          );
          rows.push(
            ...context.sql
              .exec("SELECT scheduled FROM actor_queue WHERE type = 'a/one'")
              .toArray(),
          );
        },
      });
      expect(rows).toEqual([{ scheduled: at + HOUR_MS }]);
      expect(ran).toEqual(["a/one", "b/one"]);
      expect(waiting(context)).toEqual(["a/one"]);
    });
  });
});

describe("what asks about, moves or takes back one message", () => {
  it("finds it in a group", async () => {
    await withQueue("found", (context) => {
      const { sql } = context;
      write(context, "a/one", "b/one", "c/one");
      expect(QueueSql.pending(sql, "b/one")).toBe(true);
      expect(QueueSql.pending(sql, "a/two")).toBe(false);
      QueueSql.delete<Message>(sql, { type: "b/one" });
      expect(QueueSql.pending(sql, "b/one")).toBe(false);
      expect(waiting(context)).toEqual(["[a/one c/one]"]);
      const later = Date.now() + HOUR_MS;
      QueueSql.replace<Message>(
        sql,
        { type: "a/one" },
        { ...THEN, scheduled: later },
      );
      expect(waiting(context)).toEqual(["c/one", "a/one"]);
      expect(
        sql
          .exec("SELECT scheduled FROM actor_queue WHERE type = 'a/one'")
          .one(),
      ).toEqual({ scheduled: later });
    });
  });

  it("finds the one running, and one left to run", async () => {
    await withQueue("found-running", async (context) => {
      const { sql } = context;
      write(context, "a/one", "b/one", "c/one");
      const ran: string[] = [];
      const seen: boolean[] = [];
      await drain(context, {
        ran,
        during: ({ type }) => {
          if (type !== "a/one") return;
          seen.push(
            QueueSql.pending(sql, "a/one"),
            QueueSql.pending(sql, "b/one"),
          );
          seen.push(QueueSql.pending(sql, "a/two"));
        },
      });
      expect(seen).toEqual([true, true, false]);
      expect(waiting(context)).toEqual([]);
    });
  });

  it("loses no step to a transaction rolled back as its group runs", async () => {
    await withQueue("rolled-back", async (context) => {
      const { sql, storage } = context;
      for (const undone of [
        () => QueueSql.enqueue<Message>(sql, { type: "b/one" }, FIRST),
        () => QueueSql.delete<Message>(sql, { type: "b/one" }),
        () =>
          QueueSql.replace<Message>(
            sql,
            { type: "b/one" },
            { ...THEN, scheduled: Date.now() + HOUR_MS },
          ),
      ]) {
        write(context, "a/one", "c/one", "b/one");
        const ran: string[] = [];
        await drain(context, {
          ran,
          during: ({ type }) => {
            if (type !== "a/one") return;
            expect(() =>
              storage.transactionSync(() => {
                undone();
                throw new Error("refused");
              }),
            ).toThrow("refused");
          },
        });
        expect([...ran].sort()).toEqual(["a/one", "b/one", "c/one"]);
        expect(waiting(context)).toEqual([]);
      }
    });
  });
});
