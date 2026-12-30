// An agent that asked another hears when that one stops (githost#1198): who's kept as having asked, what counts as
// stopped, which of them is told, and in what words.
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AskerOps from "../../src/goal/asker-ops.ts";
import * as AskerSql from "../../src/goal/asker-sql.ts";
import * as AskerToldOps from "../../src/goal/asker-told-ops.ts";
import type * as GoalActor from "../../src/goal/goal-actor.ts";
import * as GoalSql from "../../src/goal/goal-sql.ts";
import type * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as UsageOps from "../../src/usage/usage-ops.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
} from "./replay.ts";
import { spentBy } from "./rows-spent.ts";

/** The one asked: mona/scout. */
const HELPER = ACCOUNTS.agent;
/** Agents that ask it: only the first has an account here. */
const ASKER = 2 ** 40 + 77;
const OTHER = 2 ** 40 + 78;
const WORDS = { sentence: "Print the tides", body: "", issue: null };
const NOTHING_LEFT =
  "has finished its turn, and nothing of its is still running";

const accountOf = (accountId: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId }));

async function within<T>(
  id: number,
  run: (c: Account.Context) => T,
): Promise<T> {
  return await runInDurableObject(accountOf(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    return run(context);
  });
}

const post = async (
  id: number,
  path: string,
  seal: string,
  body: object,
): Promise<void> => {
  const answer = await accountOf(id).fetch("https://auth" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(answer.ok, await answer.text()).toBe(true);
};

const start = async (): Promise<void> => {
  await post(HELPER, "/session", await principalSeal("person", "session"), {
    runner: null,
    goal: null,
    message: null,
    fresh: false,
    resume: false,
  });
  await runDurableObjectAlarm(accountOf(HELPER));
  await move("running");
};
const move = (
  state: "running" | "asleep" | "ended",
  more: Parameters<typeof SessionSql.move>[4] = {},
) =>
  within(HELPER, (c) => {
    const session = SessionSql.selectLive(c.sql, HELPER);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, Date.now(), more);
  });

/** It sleeps until its Claude limit resets, or no more. */
const limited = (until: number | null) =>
  within(HELPER, (c) => {
    const session = SessionSql.selectLive(c.sql, HELPER);
    if (session === undefined) throw new Error("no live session");
    SessionSql.setWaitsUntil(c.sql, session, until);
  });

/** What others wrote, as a delivery hands it to the helper. */
const handed = async (
  asked: readonly { by: number; at: number; waits?: true }[],
): Promise<void> =>
  await post(
    HELPER,
    "/goal/answered",
    await principalSeal("agent", "session"),
    { wrote: [], asked, goalAt: null },
  );
const kept = () =>
  within(HELPER, (c) =>
    c.sql
      .exec<{ by: number; at: number }>(
        "SELECT by, at FROM GoalAsker ORDER BY by",
      )
      .toArray(),
  );

let clock = 0;
/** The helper's plugin says its turn began or ended, and what's left running. */
const turns = (
  state: Session.Activity,
  more: Partial<Pick<Session.Turn, "waits" | "wakeAt">> = {},
) =>
  within(HELPER, (c) => {
    const session = SessionSql.selectLive(c.sql, HELPER);
    if (session === undefined) throw new Error("no live session");
    clock = Math.max(Date.now(), clock + 1);
    UsageOps.noteTurn(
      c,
      session,
      { state, at: clock, answered: false, call: false, ...more },
      clock,
    );
  });
const queued = (type: string) =>
  within(HELPER, (c) =>
    c.sql
      .exec<{ payload: string; scheduled: number }>(
        "SELECT payload, scheduled FROM actor_queue WHERE type = ? ORDER BY messageId",
        type,
      )
      .toArray(),
  );
/** Look whether it stopped, and whom that tells. */
const over = async () => {
  await within(HELPER, (c) => AskerToldOps.over(c, Date.now()));
  return (await queued("goal/over-tell")).map(({ payload }) => {
    const { to, how } = JSON.parse(payload) as GoalActor.GoalOverTell;
    return { to, how };
  });
};
const rests = (rest: Partial<Session.Rest>, id = HELPER) =>
  within(id, (c) => {
    const session = SessionSql.selectLive(c.sql, id);
    if (session === undefined) throw new Error("no live session");
    GoalSql.setRest(c.sql, session, {
      as: "waiting",
      on: [],
      what: [],
      personOnly: false,
      wakeAt: null,
      lookAt: null,
      at: Date.now(),
      ...rest,
    });
  });

beforeEach(async () => {
  clock = 0;
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  for (const name of [ASKER, OTHER])
    await runInDurableObject(accountOf(name), async (instance, state) => {
      await state.storage.deleteAll();
      if (!(instance instanceof AccountDomain)) throw new Error("no account");
      instance.context = undefined;
      instance.schema.forget();
    });
});

describe("an agent another asked", () => {
  it("keeps the agents that wrote to it by name, each once, and nobody else", async () => {
    await start();
    await handed([
      { by: ASKER, at: 20 },
      { by: ASKER, at: 10 },
      // A person, and itself.
      { by: ACCOUNTS.person, at: 20 },
      { by: HELPER, at: 20 },
    ]);
    expect(await kept()).toEqual([{ by: ASKER, at: 20 }]);
    await handed([{ by: ASKER, at: 15 }]);
    expect(await kept()).toEqual([{ by: ASKER, at: 20 }]);
    // The newest few, however many write.
    await handed(
      Array.from({ length: 15 }, (_, i) => ({
        by: OTHER + i,
        at: 100 + i,
      })),
    );
    const all = await kept();
    expect(all).toHaveLength(AskerSql.MOST);
    expect(all.every(({ at }) => at >= 105)).toBe(true);
  });

  it("keeps whether each can wait for its next turn: only while all it wrote was its name (githost#1198)", async () => {
    await start();
    const waiting = () =>
      within(HELPER, (c) =>
        c.sql
          .exec<{ by: number; at: number; waits: number }>(
            "SELECT by, at, waits FROM GoalAsker ORDER BY by",
          )
          .toArray(),
      );
    await handed([
      { by: ASKER, at: 10, waits: true },
      { by: OTHER, at: 10, waits: true },
    ]);
    await handed([{ by: ASKER, at: 5 }]);
    await handed([{ by: ASKER, at: 20, waits: true }]);
    expect(await waiting()).toEqual([
      { by: ASKER, at: 20, waits: 0 },
      { by: OTHER, at: 10, waits: 1 },
    ]);
    // However many only name it after, one that needs waking stays.
    await handed(
      Array.from({ length: AskerSql.MOST }, (_, i) => ({
        by: OTHER + i,
        at: 100 + i,
        waits: true as const,
      })),
    );
    const all = await waiting();
    expect(all).toHaveLength(AskerSql.MOST);
    expect(all[0]).toEqual({ by: ASKER, at: 20, waits: 0 });
  });

  it("tells them as its turn ends with nothing left, once, a moment after", async () => {
    await start();
    await turns("working");
    // Nobody asked: nothing is queued.
    await turns("idle");
    expect(await queued("goal/over")).toEqual([]);
    await turns("working");
    await handed([{ by: ASKER, at: 20 }]);
    expect(await over()).toEqual([]);
    const before = Date.now();
    await turns("idle");
    const [look] = await queued("goal/over");
    expect(look?.scheduled).toBeGreaterThanOrEqual(
      before + AskerOps.SETTLES_MS,
    );
    expect(await over()).toEqual([{ to: ASKER, how: NOTHING_LEFT }]);
    expect(await kept()).toEqual([]);
    await turns("working");
    await turns("idle");
    expect(await over()).toHaveLength(1);
  });

  it("looks again later where it's handed another's words with a look due", async () => {
    await start();
    await handed([{ by: ASKER, at: 20 }]);
    await turns("idle");
    await within(HELPER, (c) =>
      c.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 1 WHERE type = 'goal/over' RETURNING 1",
        )
        .toArray(),
    );
    const before = Date.now();
    await handed([{ by: OTHER, at: 30 }]);
    const [look] = await queued("goal/over");
    expect(look?.scheduled).toBeGreaterThanOrEqual(
      before + AskerOps.SETTLES_MS,
    );
  });

  it("isn't over while a command runs, it set itself a time, or it waits on something that will move it", async () => {
    await start();
    await handed([{ by: ASKER, at: 20 }]);
    await turns("idle", { waits: "started" });
    expect(await over()).toEqual([]);
    await turns("working");
    await turns("idle", { wakeAt: Date.now() + 60_000 });
    expect(await over()).toEqual([]);
    await turns("working");
    await turns("idle");
    const ask = {
      on: "message",
      account: ACCOUNTS.person,
      repoId: null,
      thing: null,
      asks: true,
    } as const;
    await rests({ on: ["message"], what: [ask] });
    expect(await over()).toEqual([]);
    await rests({ on: ["watch"] });
    expect(await over()).toEqual([]);
    expect(await kept()).toHaveLength(1);
    // Answered, or its last word was only a word, nothing moves it.
    await rests({ on: ["message"], what: [{ ...ask, answeredAt: 5 }] });
    expect(await over()).toEqual([{ to: ASKER, how: NOTHING_LEFT }]);
    await handed([{ by: ASKER, at: 30 }]);
    await rests({ on: ["message"], what: [{ ...ask, asks: undefined }] });
    expect(await over()).toHaveLength(2);
  });

  it("says why, where it can't go on, and nothing while githost tries again by itself", async () => {
    await start();
    await handed([{ by: ASKER, at: 20 }]);
    await turns("working");
    await move("asleep");
    await limited(Date.now() + 3_600_000);
    expect(await over()).toEqual([]);
    await limited(null);
    await move("running");
    await move("ended", { why: "lost: its container stopped" });
    const [told] = await over();
    expect(told?.how).toBe(
      "stopped, and can't go on by itself: its session ended on its computer",
    );
  });

  it("leaves whoever set the goal it still has to hear of that goal", async () => {
    await start();
    await within(HELPER, (c) =>
      GoalSql.set(c.sql, HELPER, WORDS, { by: ASKER, now: Date.now() }),
    );
    await handed([
      { by: ASKER, at: 20 },
      { by: OTHER, at: 20 },
    ]);
    await turns("idle");
    expect((await over()).map(({ to }) => to)).toEqual([OTHER]);
    expect(await kept()).toEqual([]);
    // Its goal called done, what they ask after that is a new ask.
    await within(HELPER, (c) =>
      GoalSql.clear(c.sql, HELPER, { by: ASKER, now: Date.now() }),
    );
    await handed([{ by: ASKER, at: 30 }]);
    expect((await over()).map(({ to }) => to)).toEqual([OTHER, ASKER]);
  });
});

describe("the one that asked", () => {
  /** An agent of the person's, with an open goal. */
  const makeAsker = async (owner: number = ACCOUNTS.person): Promise<void> => {
    await post(
      ASKER,
      "/",
      await serviceSeal("auth", "create", { for: ASKER }),
      {
        accountId: ASKER,
        login: "mona/lead",
        type: "Bot",
        name: "lead",
        ownerId: owner,
        mayStart: true,
        given: null,
        models: null,
        effort: null,
        creatorId: owner,
        chain: [owner],
      },
    );
    await within(ASKER, (c) =>
      GoalSql.set(c.sql, ASKER, WORDS, {
        by: ACCOUNTS.person,
        now: Date.now(),
      }),
    );
  };
  /** The asker made the helper: only those above an agent are shown its status. */
  const makeMaker = async (): Promise<void> => {
    await makeAsker();
    await putAbove();
  };
  /** The asker leads the helper from now on. */
  const putAbove = async (): Promise<void> => {
    await within(HELPER, (c) =>
      c.sql
        .exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
          HELPER,
          ASKER,
          JSON.stringify([ASKER, ACCOUNTS.person]),
        )
        .toArray(),
    );
  };
  const tell = async (
    at = Date.now(),
    how = NOTHING_LEFT,
  ): Promise<string | undefined> => {
    await within(HELPER, (c) =>
      AskerToldOps.tell(c, {
        type: "goal/over-tell",
        to: ASKER,
        asked: at - 60_000,
        at,
        how,
      }),
    );
    return (await queued("goal/message")).at(-1)?.payload;
  };

  it("hears it as a message from the one that stopped, only while its own goal is open", async () => {
    await makeMaker();
    const said = JSON.parse((await tell()) ?? "null") as GoalActor.GoalMessage;
    expect(said).toMatchObject({ to: ASKER, from: HELPER });
    expect(said.id).toMatch(new RegExp("^over-" + String(HELPER) + "-"));
    expect(said.text).toContain("mona/scout " + NOTHING_LEFT + ".");
    expect(said.said).toContain("said nothing in its status since you wrote");
    await runDurableObjectAlarm(accountOf(HELPER));
    expect(
      JSON.stringify(await sentTo(env.InboxDomain, "i" + String(ASKER))),
    ).toContain(said.id);
    await within(ASKER, (c) =>
      GoalSql.clear(c.sql, ASKER, { by: ACCOUNTS.person, now: Date.now() }),
    );
    expect(await tell(Date.now() + 5)).toBeUndefined();
  });

  it("hears it whatever else its last turn's end said it waits on", async () => {
    await makeAsker();
    await within(ASKER, (c) =>
      SessionSql.insert(
        c.sql,
        {
          accountId: ASKER,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        Date.now(),
      ),
    );
    // It named two agents and asked its person: its rest has the person alone.
    await rests(
      {
        on: ["mention"],
        what: [
          {
            on: "mention",
            account: ACCOUNTS.person,
            repoId: 7,
            thing: "issue/5",
            asks: true,
          },
        ],
      },
      ASKER,
    );
    expect(await tell()).toContain("mona/scout " + NOTHING_LEFT);
  });

  it("is told why the other can't go on only where they're the same owner's", async () => {
    const why = "stopped, and can't go on by itself: ran out of budget";
    await makeAsker();
    expect(await tell(Date.now(), why)).toContain("ran out of budget");
  });

  it("hears of somebody else's agent only that it has stopped", async () => {
    const why = "stopped, and can't go on by itself: ran out of budget";
    await makeAsker(ACCOUNTS.stranger);
    const said = await tell(Date.now(), why);
    expect(said).toContain(
      "mona/scout has stopped. You wrote to it or gave it work",
    );
    expect(said).not.toContain("budget");
  });

  it.each([
    ["at once where its home refuses to say", 401, 0],
    ["after a few tries where its home doesn't answer", 503, 2],
  ])("is told without its status, %s", async (_, status, attempt) => {
    await makeMaker();
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
      (_instance, state) => state.storage.put("saidRefused", status),
    );
    const at = Date.now();
    const once = async (attempt: number): Promise<void> => {
      await within(HELPER, (c) =>
        AskerToldOps.tell(c, {
          type: "goal/over-tell",
          to: ASKER,
          asked: at - 60_000,
          at,
          how: NOTHING_LEFT,
          attempt,
        }),
      );
    };
    if (attempt > 0) {
      await once(0);
      expect(await queued("goal/message")).toEqual([]);
      expect(await queued("goal/over-tell")).toHaveLength(1);
    }
    await once(attempt);
    const [told] = await queued("goal/message");
    expect(told?.payload).toContain("mona/scout " + NOTHING_LEFT);
    // It may have said something: neither sentence about its status is known to be true.
    expect(told?.payload).not.toContain("status");
  });

  it("isn't woken for one it only named, unless it leads it (githost#1198)", async () => {
    const named = async (at: number): Promise<GoalActor.GoalMessage> => {
      await within(HELPER, (c) =>
        AskerToldOps.tell(c, {
          type: "goal/over-tell",
          to: ASKER,
          asked: at - 60_000,
          at,
          how: NOTHING_LEFT,
          waits: true,
        }),
      );
      const queue = await queued("goal/message");
      return JSON.parse(
        queue.at(-1)?.payload ?? "null",
      ) as GoalActor.GoalMessage;
    };
    await makeAsker();
    const now = Date.now();
    expect((await named(now)).waits).toBe(true);
    await runDurableObjectAlarm(accountOf(HELPER));
    const sent = JSON.stringify(
      await sentTo(env.InboxDomain, "i" + String(ASKER)),
    );
    expect(sent).toMatch(/reach\W+send/);
    await putAbove();
    expect((await named(now + 5)).waits).toBeUndefined();
  });

  it("is told without its status being asked for, where the asker isn't above it", async () => {
    await makeAsker();
    const home = "t" + String(ACCOUNTS.person);
    const asked = async () =>
      JSON.stringify(await sentTo(env.TenantDomain, home)).split(
        "/statuses/since",
      ).length;
    const before = await asked();
    const told = await tell();
    expect(told).toContain("mona/scout " + NOTHING_LEFT);
    expect(told).not.toContain("status");
    expect(await asked()).toBe(before);
  });

  it("is told what it last said, where it said that since", async () => {
    await makeMaker();
    const now = Date.now();
    const says = (at: number) =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
        (_, state) =>
          state.storage.put("said", { text: "The tides are printed.", at }),
      );
    await says(now - 1_000);
    expect(await tell(now)).toContain("> The tides are printed.");
    await says(now - 120_000);
    expect(await tell(now + 1)).toContain("said nothing in its status");
  });
});

describe("what it costs, which the places it's added to declare on top of their own", () => {
  /** The rows it reads and writes at the helper. */
  const costs = (
    run: (c: Account.Context) => void,
  ): Promise<{ readonly read: number; readonly written: number }> =>
    runInDurableObject(accountOf(HELPER), async (instance) => {
      if (!(instance instanceof AccountDomain)) throw new Error("no context");
      const context = instance.view(reads(env.directory), reads(env.signin));
      if (context === undefined) throw new Error("no context");
      return await spentBy(context, run);
    });
  /** Agents write to it by name, `count` at once, from the `first` on. */
  const notes = (first: number, count: number) =>
    costs((c) => {
      AskerOps.note(
        c,
        Array.from({ length: count }, (_, n) => ({
          by: ASKER + first + n,
          at: Date.now() + first + n,
        })),
      );
    });
  const looks = () =>
    costs((c) => {
      AskerOps.mayBeOver(c, Date.now());
    });
  const expectAtMost = (
    spent: { readonly read: number; readonly written: number },
    read: number,
    written: number,
  ): void => {
    expect(spent.read).toBeLessThanOrEqual(read);
    expect(spent.written).toBeLessThanOrEqual(written);
  };

  it("looks for a row or two, and queues one message where somebody wrote to it", async () => {
    await start();
    expectAtMost(await looks(), 1, 0);
    await notes(0, 1);
    expectAtMost(await looks(), 2, 2);
    expectAtMost(await looks(), 2, 2);
  });

  it("notes one that wrote beside as many as are kept, and a delivery's twenty", async () => {
    await start();
    await notes(0, AskerSql.MOST);
    await looks();
    const one = await notes(20, 1);
    const twenty = await notes(40, 20);
    expectAtMost(one, 21, 4);
    expectAtMost(twenty, 93, 22);
  });
});
