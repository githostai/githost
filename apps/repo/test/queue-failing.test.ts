// What a Domain has stuck is told to the directory (githost/githost#854), whichever way its receivers try
// again: by throwing, or by catching the failure and queueing their own next try. The queue keeps when a
// step first failed from one try to the next; half an hour on the object says so, again while it lasts, and
// once more when it's over. While nothing fails, nothing is said.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";

const MINUTE_MS = 60_000;

/** `walk` catches its own failure and queues the next try, its payload counting them; `send` throws. */
type Message =
  | { readonly type: "walk/step"; readonly tries: number }
  | { readonly type: "send/one"; readonly n: number }
  | { readonly type: "note/one"; readonly n: number };

const POLICIES: Queue.Policies<Message> = {
  "walk/step": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "a test's",
    cost: 1,
  },
  "send/one": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "a test's",
    cost: 1,
  },
  "note/one": { kind: "may-be-dropped", why: "a test's", cost: 1 },
};

const AT = { priority: Queue.PRIORITY_FOREGROUND } as const;

/** A queue whose clock the test moves, whose steps fail while `down`, and what it told. */
class Bench {
  readonly context: Queue.Context;
  now = Date.now() + 60 * MINUTE_MS;
  down = true;
  readonly told: (readonly QueueOps.Stuck[])[] = [];
  /** The next telling fails. */
  refuses = false;

  constructor(context: Queue.Context) {
    this.context = context;
  }

  queue(message: Message, params: Partial<Queue.EnqueueParams> = {}): void {
    QueueSql.enqueue(this.context.sql, message, {
      ...AT,
      scheduled: this.now,
      ...params,
    });
  }

  async drain(afterMs = 0): Promise<void> {
    this.now += afterMs;
    await QueueOps.drain<Queue.Context, Message>(this.context, {
      entity: "test",
      policies: POLICIES,
      now: () => this.now,
      budgetLeft: () => 100,
      retryAfter: () => 1_000,
      receive: async (_access, message) => {
        await Promise.resolve();
        if (!this.down) return;
        if (message.type !== "walk/step") throw new Error("no answer");
        this.queue(
          { type: "walk/step", tries: message.tries + 1 },
          { scheduled: this.now + MINUTE_MS, failing: true },
        );
      },
      tellStuck: async (stuck) => {
        await Promise.resolve();
        if (this.refuses) throw new Error("the directory didn't answer");
        this.told.push(stuck);
      },
    });
  }

  failing(): (number | null)[] {
    return this.context.sql
      .exec<{ failing: number | null }>(
        "SELECT failing FROM actor_queue ORDER BY type, payload",
      )
      .toArray()
      .map((r) => r.failing);
  }
}

async function bench(
  name: string,
  fn: (b: Bench) => Promise<void>,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      const b = new Bench({
        storage: state.storage,
        sql: state.storage.sql,
        activeStream: undefined,
      });
      // What a receiver queues is timed by the clock, not by the drain's `now`.
      vi.spyOn(Date, "now").mockImplementation(() => b.now);
      await fn(b);
      await state.storage.deleteAlarm();
    },
  );
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a step that queues its own next try", () => {
  it("is told as stuck half an hour after it first failed, though each try is another message", async () => {
    await bench("failing-own", async (b) => {
      const first = b.now;
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 30; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.failing()).toEqual([first]);
      expect(b.told).toEqual([]);
      await b.drain(MINUTE_MS);
      expect(b.told).toEqual([
        [
          {
            type: "walk/step",
            means: "access",
            since: first,
            until: b.now + QueueOps.STUCK_TELL_MS + QueueOps.STUCK_COUNTS_MS,
          },
        ],
      ]);
    });
  });

  it("is told again every half hour, not at each try, and once more when it's over", async () => {
    await bench("failing-over", async (b) => {
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 80; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.told.map((t) => t.length)).toEqual([1, 1]);
      b.down = false;
      await b.drain(MINUTE_MS);
      expect(b.told.map((t) => t.length)).toEqual([1, 1, 0]);
      expect(b.failing()).toEqual([]);
      b.queue({ type: "walk/step", tries: 0 });
      await b.drain(MINUTE_MS);
      expect(b.told).toHaveLength(3);
    });
  });

  it("says it's over in a wake that never said it was stuck", async () => {
    await bench("failing-woke", async (b) => {
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 32; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.told).toHaveLength(1);
      QueueOps.forget(b.context);
      b.down = false;
      await b.drain(MINUTE_MS);
      expect(b.told.at(-1)).toEqual([]);
    });
  });

  it("isn't failing any longer once one try goes through, whatever comes after", async () => {
    await bench("failing-fresh", async (b) => {
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 20; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      b.down = false;
      await b.drain(MINUTE_MS);
      b.down = true;
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 20; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.told).toEqual([]);
    });
  });

  it("keeps its first failure when it's asked for again meanwhile, now or later", async () => {
    await bench("failing-asked", async (b) => {
      const first = b.now;
      b.queue({ type: "walk/step", tries: 0 });
      await b.drain();
      b.queue({ type: "walk/step", tries: 1 });
      b.queue(
        { type: "walk/step", tries: 1 },
        { scheduled: b.now + 5 * MINUTE_MS },
      );
      expect(b.failing()).toEqual([first]);
      QueueSql.replace(
        b.context.sql,
        { type: "walk/step", tries: 1 } satisfies Message,
        { ...AT, scheduled: b.now + 2 * MINUTE_MS },
      );
      expect(b.failing()).toEqual([first]);
    });
  });

  it("keeps it when the step that failed was one of a group", async () => {
    await bench("failing-group", async (b) => {
      const at = b.now;
      QueueSql.together(b.context.storage, () => {
        QueueSql.enqueue(
          b.context.sql,
          { type: "walk/step", tries: 0 } satisfies Message,
          AT,
        );
        QueueSql.enqueue(
          b.context.sql,
          { type: "send/one", n: 1 } satisfies Message,
          AT,
        );
      });
      await b.drain();
      expect(b.failing()).toEqual([at, at]);
    });
  });
});

describe("a step that throws", () => {
  it("is told as stuck after its tries in the first half hour, and a dropped kind never is", async () => {
    await bench("failing-thrown", async (b) => {
      const first = b.now;
      b.queue({ type: "send/one", n: 1 });
      b.queue({ type: "note/one", n: 1 });
      for (let i = 0; i < 40; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.told).toHaveLength(1);
      expect(b.told[0]).toMatchObject([
        { type: "send/one", means: "untold", since: first },
      ]);
      // It counts until an hour past its next try, six hours on.
      expect(b.told[0]?.[0]?.until).toBeGreaterThan(b.now + 6 * 60 * MINUTE_MS);
      await b.drain(6 * 60 * MINUTE_MS);
      expect(b.told).toHaveLength(2);
    });
  });
});

describe("the telling", () => {
  it("is tried again by the next drain when the directory didn't answer, and stops no message", async () => {
    await bench("failing-refused", async (b) => {
      b.refuses = true;
      b.queue({ type: "walk/step", tries: 0 });
      for (let i = 0; i < 35; i++) await b.drain(i === 0 ? 0 : MINUTE_MS);
      expect(b.told).toEqual([]);
      b.refuses = false;
      await b.drain(MINUTE_MS);
      expect(b.told).toHaveLength(1);
    });
  });
});
