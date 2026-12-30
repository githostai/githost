// An agent's goal at its own object: set with no session and by whom, followed by its live session and
// the next start, claimed by the agent and called by whoever set it or someone above them; a call
// overruled only from above; a goal called done not taken up again; and each act's rows.
import { goalMessageId } from "@githost/lib/inbound";
import * as ChainSince from "@githost/lib/chain-since";
import { reads } from "@githost/directory/d1";
import type { Principal } from "@githost/lib/claims";
import { AskedFor } from "@githost/repo/tenant";
import * as RunnerQueueParse from "@githost/repo/runner-queue-parse";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Goal from "../../src/goal/goal.ts";
import * as GoalIssueOps from "../../src/goal/goal-issue-ops.ts";
import * as GoalOps from "../../src/goal/goal-ops.ts";
import * as GoalSql from "../../src/goal/goal-sql.ts";
import * as GoalToldOps from "../../src/goal/goal-told-ops.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Who } from "../fixtures/fixture.ts";
import {
  SITE,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const { MAX_TOLD } = AskedFor;
/** mona/notes, where a goal's issue is. */
const NOTES = 4343;
/** An agent of the person's, above AGENT in its chain where a test puts it there. */
const LEAD = 2 ** 40 + 77;
type As = Who | "lead";

/** A caller's seal: one of the world's, or the lead's. */
async function sealOf(as: As): Promise<string> {
  if (as !== "lead") return await principalSeal(as, "session");
  const sub: Principal = {
    kind: "agent",
    id: LEAD,
    login: "mona/lead",
    owner: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    grantVersion: 0,
    token: null,
    credential: { kind: "session" },
    session: null,
  };
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub,
    aud: ["repo", "auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}
const WORDS: Goal.Words = {
  sentence: "Keep main green",
  body: "Every red is yours until it's green.",
  issue: null,
};

async function call(
  as: As,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await sealOf(as)),
      "Content-Type": "application/json",
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

async function inAgent<T>(run: (c: Account.Context) => T): Promise<T> {
  return await runInDurableObject(stubOf("agent"), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("no context");
    const context = instance.view(reads(env.directory), reads(env.signin));
    if (context === undefined) throw new Error("no context");
    return run(context);
  });
}

const set = (goal: Goal.Words | null = WORDS, as: As = "person") =>
  call(as, "PUT", "/goal", { goal });
const claim = (evidence: readonly Goal.Evidence[] = []) =>
  call("agent", "POST", "/goal/claim", { evidence });
const judge = (verdict: Goal.Verdict, as: As = "person", more: object = {}) =>
  call(as, "POST", "/goal/calls", { verdict, reason: "Because.", ...more });

const start = async (goal: unknown): Promise<void> => {
  const answer = await call("person", "POST", "/session", {
    runner: null,
    goal,
    message: null,
    fresh: false,
    resume: false,
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(202);
  await runDurableObjectAlarm(stubOf("agent"));
};
const turn = (nudged: Goal.TurnBody["nudged"], as: As = "agent") =>
  call(as, "POST", "/goal/turn", { nudged });
const rest = (more: object, as: As = "agent") =>
  call(as, "POST", "/goal/rest", { version: 1, as: "idle", ...more });
const goalState = () => inAgent((c) => GoalSql.select(c.sql, AGENT)?.state);
const lastRest = () =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    return session === undefined ? null : GoalSql.selectRest(c.sql, session);
  });
const moveTo = (state: "running" | "asleep") =>
  inAgent((c) => {
    const session = SessionSql.selectLive(c.sql, AGENT);
    if (session === undefined) throw new Error("no live session");
    SessionSql.move(c.sql, session, state, Date.now(), {});
  });
const live = () => inAgent((c) => SessionSql.selectLive(c.sql, AGENT));

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("rr1"),
    async (_i, state) => {
      await state.storage.deleteAll();
    },
  );
});

describe("an agent's goal", () => {
  it("is kept with no session, and its next start goes on with it", async () => {
    expect((await call("person", "GET", "/goal")).body).toEqual({
      goal: null,
      lastCall: null,
      met: null,
      asked: null,
      askedBefore: [],
      mayCall: false,
      rest: null,
    });
    expect(await set()).toMatchObject({
      status: 200,
      body: {
        goal: {
          ...WORDS,
          state: "working",
          setBy: ACCOUNTS.person,
          version: 1,
          claim: null,
          // Set, with nothing working on it yet.
          started: false,
        },
        mayCall: true,
      },
    });
    // The agent reads it, and can't set or call it.
    expect((await call("agent", "GET", "/goal")).body).toMatchObject({
      goal: WORDS,
      mayCall: false,
    });
    expect((await set(WORDS, "agent")).status).toBe(404);
    expect((await judge("done", "agent")).status).toBe(404);
    await start(null);
    expect((await live())?.goal).toEqual({ text: WORDS.sentence });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: { started: true },
    });
  });

  it("tells an issue's repository that the issue is its goal, who set it, and when it ends, and no more (githost#1131)", async () => {
    const queued = () =>
      inAgent(
        (c) =>
          c.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'goal/issue'")
            .toArray().length,
      );
    /** What notes hears once what's queued has run. */
    const told = async (now?: number): Promise<unknown[]> => {
      const heard = async () =>
        (await sentTo(env.RepoDomain, "r" + String(NOTES)))
          .filter((s) => s.path === "/goals")
          .map((s) => s.body);
      const before = (await heard()).length;
      await runInDurableObject(stubOf("agent"), async (instance) => {
        if (!(instance instanceof AccountDomain)) throw new Error("no context");
        const context = instance.view(reads(env.directory), reads(env.signin));
        if (context === undefined) throw new Error("no context");
        context.sql.exec("DELETE FROM actor_queue WHERE type = 'goal/issue'");
        await GoalIssueOps.tell(context, now);
      });
      return (await heard()).slice(before);
    };
    const on = (number: number, repository = "mona/notes"): Goal.Words => ({
      ...WORDS,
      issue: { repository, number },
    });
    const says = (goal: object | null) => ({
      ownerId: ACCOUNTS.person,
      chain: [ACCOUNTS.person],
      goal,
      at: expect.any(Number) as number,
    });
    const byPerson = (number: number) =>
      says({ number, setBy: ACCOUNTS.person, setByPerson: null });

    await env.directory
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'notes', 'notes', 1, 'ready', 1) ON CONFLICT DO NOTHING",
      )
      .bind(NOTES, ACCOUNTS.person)
      .run();
    // Words alone are nobody's issue.
    await set();
    expect(await queued()).toBe(0);
    await set(on(7));
    expect(await queued()).toBe(1);
    expect(await told()).toEqual([byPerson(7)]);
    // It says it's done, and is told not yet: the goal stands, and its repository has heard.
    await claim();
    await judge("not_yet");
    await claim();
    expect(await queued()).toBe(0);
    expect(await told()).toEqual([]);
    // Called done, it ends there. Taken up again, it's told again.
    await judge("done");
    expect(await told()).toEqual([says(null)]);
    // Another issue in the same repository takes its place, in one telling.
    await set(on(7));
    expect(await told()).toEqual([byPerson(7)]);
    await set(on(8));
    expect(await told()).toEqual([byPerson(8)]);
    // Moved to a repository that isn't there: it ends here, and nothing says why.
    await inAgent((c) => {
      GoalSql.set(c.sql, AGENT, on(1, "mona/gone"), {
        by: ACCOUNTS.person,
        now: Date.now(),
      });
      GoalIssueOps.changed(c);
    });
    expect(await queued()).toBe(1);
    expect(await told()).toEqual([says(null)]);
    // Set by an agent above it: the person above that one is named too.
    await inAgent((c) => {
      GoalSql.set(c.sql, AGENT, on(9), { by: LEAD, now: Date.now() });
      GoalIssueOps.changed(c);
    });
    expect(await told()).toEqual([
      says({ number: 9, setBy: LEAD, setByPerson: ACCOUNTS.person }),
    ]);
    // Refused there, as while the roles of an agent just made are still being copied: it's told again, further and
    // further apart, for longer than that may take, and no more once it's kept.
    const refuse = async (refuses: boolean) => {
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(NOTES)),
        async (_, state) => {
          await state.storage.put("refuseGoals", refuses);
        },
      );
    };
    const next = () =>
      inAgent(
        (c) =>
          c.sql
            .exec<{ scheduled: number }>(
              "SELECT scheduled FROM actor_queue WHERE type = 'goal/issue'",
            )
            .toArray()[0]?.scheduled,
      );
    /** Told each time it's due until it waits for no more: how long it went on. */
    const untilQuiet = async (): Promise<{ times: number; ms: number }> => {
      const began = Date.now();
      let times = 0;
      for (let at = await next(); at !== undefined; at = await next()) {
        // Before it's due, it only waits on.
        if (at > began) expect(await told(at - 1)).toEqual([]);
        expect(await next()).toBe(at);
        expect(await told(at)).toHaveLength(1);
        times += 1;
        if (times > 20) throw new Error("told without end");
        if ((await next()) === undefined) return { times, ms: at - began };
      }
      return { times, ms: 0 };
    };
    await refuse(true);
    await set(on(10));
    const refused = await untilQuiet();
    expect(refused.times).toBe(6);
    expect(refused.ms).toBeGreaterThan(31 * 60_000);
    await set(on(11));
    expect(await told()).toEqual([byPerson(11)]);
    await refuse(false);
    const again = await next();
    expect(await told(again)).toEqual([byPerson(11)]);
    expect(await queued()).toBe(0);
    // Its storage goes back to when its goal was another issue, and what it had told goes back with it: they agree,
    // though notes has heard since that this goal ended. Asked to tell again, it does.
    const back = await inAgent((c) => GoalSql.selectIssueTold(c.sql, AGENT));
    const was = await inAgent(
      (c) =>
        c.sql
          .exec("SELECT * FROM Goal WHERE accountId = ?", AGENT)
          .toArray()[0],
    );
    await set(on(12));
    expect(await told()).toEqual([byPerson(12)]);
    await inAgent((c) => {
      const columns = Object.keys(was ?? {});
      c.sql.exec(
        `INSERT OR REPLACE INTO Goal (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ...Object.values(was ?? {}),
      );
      GoalSql.setIssueTold(c.sql, AGENT, back);
      GoalIssueOps.changed(c);
    });
    expect(await queued()).toBe(0);
    await inAgent((c) => {
      GoalIssueOps.askTellAgain(c);
    });
    expect(await queued()).toBe(1);
    expect(await told()).toEqual([byPerson(11)]);
    expect(await queued()).toBe(0);
    // Retired with its goal standing: nothing written there is for it any more.
    await inAgent((c) => {
      c.sql.exec("UPDATE Account SET retiredAt = 5");
      GoalOps.retired(c, Date.now());
    });
    expect(await queued()).toBe(1);
    expect(await told()).toEqual([says(null)]);
  });

  it("says when the agent read it, once for each time it's set", async () => {
    const heard = async (as: As = "person") =>
      (
        (await call(as, "GET", "/goal")).body as {
          goal: { heard: { at: number | null } | null; setAt: number };
        }
      ).goal;
    const handed = (goalAt: number | null) =>
      call("agent", "POST", "/goal/answered", { wrote: [], goalAt });
    await set();
    expect((await heard()).heard).toEqual({ at: null });
    // Set before it began, it was in what it began on: read at its first turn, with no line to take.
    await start(null);
    expect((await heard()).heard).toEqual({ at: null });
    await inAgent((c) =>
      c.sql
        .exec(
          "UPDATE Session SET activity = 'working', activitySince = startedAt + 1, activityAt = startedAt + 1",
        )
        .toArray(),
    );
    const begun = (await heard()).heard?.at;
    expect(begun).toBeGreaterThan(0);
    // Kept as its turn ends, so its session's end doesn't take it away.
    await turn(null);
    expect(await inAgent((c) => GoalSql.select(c.sql, AGENT)?.heardAt)).toBe(
      begun,
    );
    // Set anew while it runs: read when a delivery tells it of this one, and not of one before.
    await set({ ...WORDS, sentence: "Harbors have names" });
    const { setAt } = await heard();
    expect((await handed(setAt - 1)).status).toBe(204);
    expect((await handed(null)).status).toBe(204);
    expect((await heard()).heard).toEqual({ at: null });
    expect((await handed(setAt)).status).toBe(204);
    const first = (await heard()).heard?.at;
    expect(first).toBeGreaterThanOrEqual(setAt);
    expect((await handed(setAt + 5)).status).toBe(204);
    expect((await heard()).heard?.at).toBe(first);
    // Only the agent says so.
    expect(
      (
        await call("person", "POST", "/goal/answered", {
          wrote: [],
          goalAt: setAt,
        })
      ).status,
    ).not.toBe(204);
    // Set again, it isn't read again until it is; calling it done is reading it.
    await set({ ...WORDS, sentence: "Harbors have maps" });
    expect((await heard()).heard).toEqual({ at: null });
    await claim();
    expect((await heard()).heard?.at).toBeGreaterThan(0);
    // Told Not yet, it hasn't read that until a delivery tells it: one from before doesn't count.
    await judge("not_yet");
    const told = await inAgent((c) => {
      const goal = GoalSql.select(c.sql, AGENT);
      return goal === undefined ? 0 : Goal.asOf(goal);
    });
    expect(told).toBeGreaterThan(setAt);
    expect((await heard()).heard).toEqual({ at: null });
    await handed(told - 1);
    await turn(null);
    expect((await heard()).heard).toEqual({ at: null });
    await handed(told);
    expect((await heard()).heard?.at).toBeGreaterThanOrEqual(told);
    // One set before githost kept this: nobody can say.
    await inAgent((c) =>
      c.sql.exec("UPDATE Goal SET heardAt = NULL").toArray(),
    );
    expect((await heard()).heard).toBeNull();
    await handed(Date.now());
    expect((await heard()).heard).toBeNull();
  });

  it("gives its brief to a full credential alone, and its words to a token that reads what they may be about", async () => {
    await start(null);
    await set();
    await judge("not_yet");
    const get = async (as: string, path: string) => {
      const response = await stubOf("agent").fetch("https://auth" + path, {
        headers: { Authorization: "Bearer " + as },
      });
      return { status: response.status, body: await response.json() };
    };
    // The agent itself reads it on any credential of its own: it was said to the agent.
    const own = await principalSeal("agent", "fine-grained");
    for (const path of ["/goal", "/goal/history"]) {
      const read = await get(own, path);
      expect(read.status, path).toBe(200);
      expect(JSON.stringify(read.body), path).toContain(WORDS.body);
    }
    // Last: a stopped agent's own tokens are refused.
    await call("person", "PUT", "/stop", { why: "The door is loose" });
    const both = { issues: "read", pull_requests: "read" } as const;
    for (const [token, reads] of [
      [{ scopes: both, repos: "all" }, true],
      [{ scopes: { issues: "read" }, repos: "all" }, false],
      [{ scopes: { metadata: "read" }, repos: "all" }, false],
      [{ scopes: both, repos: [SITE] }, false],
    ] as const) {
      const as = await principalSeal("person", token);
      const at = JSON.stringify(token);
      const goal = await get(as, "/goal");
      expect(goal, at).toMatchObject({
        status: 200,
        body: {
          goal: {
            sentence: reads ? WORDS.sentence : null,
            body: null,
            state: "working",
            version: 1,
          },
          lastCall: reads ? { reason: "Because." } : null,
          mayCall: true,
          ...(reads ? {} : { withheld: true }),
        },
      });
      const history = await get(as, "/goal/history");
      expect(history.status, at).toBe(reads ? 200 : 403);
      const others = [
        await get(as, "/session/list"),
        await get(as, "/usage/goals"),
        await get(as, "/tree"),
      ];
      for (const { status } of others) expect(status, at).toBe(200);
      const said = JSON.stringify([goal, history, ...others]);
      // Nobody's brief but by a full credential.
      expect(said.includes(WORDS.body), at).toBe(false);
      for (const words of [WORDS.sentence, "Because.", "The door is loose"])
        expect(said.includes(words), at + words).toBe(reads);
      expect(others[2]?.body, at).toMatchObject({
        stopped: { reason: "stopped", by: "mona" },
      });
    }
    const whole = await principalSeal("person", "full");
    for (const path of ["/goal", "/goal/history"])
      expect(JSON.stringify(await get(whole, path)), path).toContain(
        WORDS.body,
      );
  });

  it("is what a start names, and a live session's follows it", async () => {
    await start({ repo: "mona/site", number: 7 });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: {
        sentence: "mona/site#7",
        issue: { repository: "mona/site", number: 7 },
        version: 1,
      },
    });
    await set({
      ...WORDS,
      issue: { repository: "mona/site", number: 8 },
    });
    expect(await live()).toMatchObject({
      goal: { repo: "mona/site", number: 8, text: WORDS.sentence },
      message: WORDS.body,
      goalVersion: 1,
    });
    // The session's own route sets the same goal.
    await call("person", "PUT", "/session/goal", {
      goal: { text: "Cut the rows" },
      message: null,
    });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: { sentence: "Cut the rows", issue: null, version: 3 },
    });
  });

  it("is never on an issue the agent can't open, however it's given, and nothing changes (githost#1002)", async () => {
    const site = (how: "closed" | "down", on: boolean) =>
      runInDurableObject(
        env.RepoDomain.getByName("r" + String(SITE)),
        async (_i, state) => {
          await state.storage.put(how, on);
        },
      );
    const opens = async (repo: string, as: "person" | "stranger" = "person") =>
      await call(as, "GET", "/goal/opens?repo=" + encodeURIComponent(repo));
    await start(null);
    await set();
    const now = async () => (await call("person", "GET", "/goal")).body;
    const before = await now();
    const refused = (repo: string) => ({
      status: 422,
      body: {
        type: "goal-unread",
        message:
          "mona/scout can't open " +
          repo +
          ": it has no access there, or there's no such repository. Nothing was changed: give it access first",
      },
    });
    await site("closed", true);
    // One it has no role in, and one that isn't there, are told apart to nobody.
    for (const repo of ["mona/site", "mona/none"]) {
      const issue = { repository: repo, number: 7 };
      expect(
        await call("person", "PUT", "/goal", { goal: { ...WORDS, issue } }),
      ).toMatchObject(refused(repo));
      expect(
        await call("person", "PUT", "/session/goal", {
          goal: { repo, number: 7 },
          message: null,
        }),
      ).toMatchObject(refused(repo));
      expect(await opens(repo)).toMatchObject({
        status: 200,
        body: { opens: false },
      });
    }
    expect(await now()).toEqual(before);
    expect((await opens("mona/site", "stranger")).status).toBe(404);
    expect((await opens("mona")).status).toBe(422);
    // Its live session ends, and a start on one is refused, leaving none.
    await inAgent((c) => {
      c.sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = since WHERE endedAt IS NULL",
      );
    });
    expect(
      await call("person", "POST", "/session", {
        runner: null,
        goal: { repo: "mona/site", number: 7 },
        message: null,
        fresh: false,
        resume: true,
      }),
    ).toMatchObject(refused("mona/site"));
    expect(await live()).toBeUndefined();
    // One that doesn't answer keeps nobody from giving a goal.
    await site("closed", false);
    await site("down", true);
    expect(
      (
        await call("person", "PUT", "/goal", {
          goal: { ...WORDS, issue: { repository: "mona/site", number: 7 } },
        })
      ).status,
    ).toBe(200);
    expect(await opens("mona/site")).toMatchObject({ body: { opens: true } });
  });

  it("is on the issue its words begin with, where the agent can open it (githost#1132)", async () => {
    const on = async (sentence: string) => {
      const set = await call("person", "PUT", "/goal", {
        goal: { sentence, body: "" },
      });
      expect(set.status, sentence).toBe(200);
      const { goal } = (await call("person", "GET", "/goal")).body as {
        goal: { sentence: string; issue: unknown };
      };
      expect(goal.sentence).toBe(sentence);
      return goal.issue;
    };
    const seven = { repository: "mona/site", number: 7 };
    expect(await on("mona/site#7")).toEqual(seven);
    expect(await on("mona/site#7: only the phone")).toEqual(seven);
    expect(await on("Keep main green, as mona/site#7 says")).toBeNull();
    expect(await on("mona/site#7th")).toBeNull();
    expect(await on("mona/site#0")).toBeNull();
    // One it can't open, isn't there, or doesn't answer, is only words: nothing is refused, or told.
    expect(await on("mona/none#7")).toBeNull();
    for (const how of ["closed", "down"]) {
      const site = (is: boolean) =>
        runInDurableObject(
          env.RepoDomain.getByName("r" + String(SITE)),
          async (_i, state) => {
            await state.storage.put(how, is);
          },
        );
      await site(true);
      expect(await on("mona/site#7"), how).toBeNull();
      await site(false);
    }
  });

  it("says so when only its brief changes", async () => {
    await start(null);
    await set();
    await set({ ...WORDS, body: "Now with a bisect." });
    const lines = await inAgent((c) =>
      c.sql
        .exec<{ payload: string }>("SELECT payload FROM actor_queue")
        .toArray()
        .flatMap((r) =>
          r.payload.includes("Keep main green") ? [r.payload] : [],
        ),
    );
    expect(lines.at(-1)).toContain("changed: read it again");
  });

  it("is claimed by the agent alone, and whoever set it hears what shows it", async () => {
    expect((await claim()).status).toBe(409);
    await set();
    const evidence = [
      { kind: "pull_request", ref: "mona/site#12" },
      { kind: "commit", ref: "mona/site@6e998f1" },
    ] as const;
    expect((await call("person", "POST", "/goal/claim", {})).status).toBe(403);
    expect((await claim(evidence)).body).toMatchObject({
      goal: { state: "says_done", claim: { evidence } },
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const heard = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    ).filter((s) => JSON.stringify(s.body).includes("goal-message:"));
    expect(heard).toHaveLength(1);
    expect(heard[0]?.body).toMatchObject({
      reason: "message",
      subject: { type: "Message" },
      actor: { accountId: AGENT, kind: "Bot" },
    });
    expect(JSON.stringify(heard[0]?.body)).toContain("mona/site#12");
  });

  it("called not yet stays, with why; called done is gone, and no start takes it up again", async () => {
    await start(null);
    await set();
    await claim([{ kind: "comment", ref: "mona/site#12" }]);
    expect(await judge("not_yet")).toMatchObject({
      status: 201,
      body: {
        goal: { state: "working", claim: null },
        lastCall: {
          verdict: "not_yet",
          reason: "Because.",
          evidence: [{ ref: "mona/site#12" }],
          overrules: null,
        },
      },
    });
    expect((await live())?.goal).toEqual({ text: WORDS.sentence });
    await claim();
    expect((await judge("done")).body).toMatchObject({
      goal: null,
      lastCall: { verdict: "done" },
      met: null,
    });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: null,
      met: { sentence: WORDS.sentence, issue: WORDS.issue },
    });
    expect((await live())?.goal).toBeNull();
    expect((await claim()).status).toBe(409);
    await call("person", "DELETE", "/session");
    await inAgent((c) => {
      c.sql
        .exec(
          "UPDATE Session SET state = 'ended', endedAt = since RETURNING id",
        )
        .toArray();
    });
    await start(null);
    expect((await live())?.goal).toBeNull();
    const { body } = await call("person", "GET", "/goal/history?limit=2");
    expect(body).toMatchObject({
      acts: [
        { seq: 5, kind: "call", verdict: "done" },
        { seq: 4, kind: "claim", by: AGENT },
      ],
      next: 4,
    });
    expect(
      (await call("person", "GET", "/goal/history?before=4")).body,
    ).toMatchObject({
      acts: [{ kind: "call" }, { kind: "claim" }, { kind: "set", goal: WORDS }],
      next: null,
    });
  });

  it("says what the reader last asked of it themself, where that isn't its goal now, and to nobody else (githost#1130)", async () => {
    const asked = async (as: As = "person"): Promise<unknown> =>
      Reflect.get(Object((await call(as, "GET", "/goal")).body), "asked");
    await start(null);
    expect(await asked()).toBeNull();
    await inAgent((c) => {
      c.sql
        .exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
          AGENT,
          LEAD,
          JSON.stringify([LEAD, ACCOUNTS.person]),
        )
        .toArray();
    });
    // Theirs still: the goal itself says it.
    await set();
    await claim();
    expect(await asked()).toBeNull();
    // Given another by somebody else, before anybody answered.
    const other = { sentence: "Count the boats", body: "", issue: null };
    expect((await set(other, "lead")).status).toBeLessThan(300);
    expect(await asked()).toMatchObject({
      sentence: WORDS.sentence,
      version: 1,
      claimedAt: expect.any(Number) as number,
      call: null,
      ended: "replaced",
    });
    expect(await asked("lead")).toBeNull();
    // Taken away, and done: each as it ended, whatever came after.
    await set();
    await set(null, "lead");
    expect(await asked()).toMatchObject({
      version: 3,
      ended: "taken-away",
      byYou: false,
    });
    await set();
    await set(null);
    expect(await asked()).toMatchObject({
      version: 4,
      ended: "taken-away",
      byYou: true,
    });
    await set();
    await claim();
    await judge("done");
    expect(await asked()).toMatchObject({
      version: 5,
      ended: "done",
      call: { verdict: "done", by: ACCOUNTS.person, reason: "Because." },
    });
    await set(other, "lead");
    expect(await asked()).toMatchObject({ version: 5, ended: "done" });
    // Those before it too, the newest three; and all of them while its goal now is theirs.
    const before = async (as: As = "person"): Promise<unknown> =>
      Reflect.get(Object((await call(as, "GET", "/goal")).body), "askedBefore");
    expect(await before()).toMatchObject([
      { version: 4, ended: "taken-away", byYou: true },
      { version: 3, ended: "taken-away", byYou: false },
      { version: 1, ended: "replaced" },
    ]);
    expect(await before("lead")).toMatchObject([
      { sentence: other.sentence, version: 2, ended: "replaced" },
    ]);
    expect(JSON.stringify(await before())).not.toContain(other.sentence);
    await set();
    expect(await before()).toMatchObject([
      { version: 5, ended: "done" },
      { version: 4 },
      { version: 3 },
    ]);
    await set(other, "lead");
    expect(JSON.stringify(await asked())).not.toContain(WORDS.body);
    // Whoever asked, on a token that doesn't read the words: not even that they did.
    const both = { issues: "read", pull_requests: "read" } as const;
    for (const [scopes, reads] of [
      [both, true],
      [{ issues: "read" }, false],
    ] as const) {
      const seal = await principalSeal("person", { scopes, repos: "all" });
      const read = await stubOf("agent").fetch("https://auth/goal", {
        headers: { Authorization: "Bearer " + seal },
      });
      expect(await read.json()).toMatchObject({
        asked: reads ? { version: 7, ended: "replaced" } : null,
        askedBefore: reads
          ? [{ version: 5 }, { version: 4 }, { version: 3 }]
          : [],
      });
    }
  });

  it("needs no words with a person's done, and does with a not yet or an agent's (githost#1142)", async () => {
    await start(null);
    await set();
    await claim();
    const none = { reason: " " };
    expect((await judge("not_yet", "person", none)).status).toBe(422);
    expect((await judge("done", "person", none)).body).toMatchObject({
      goal: null,
      lastCall: { verdict: "done", reason: "" },
    });
  });

  it("called done or cleared, lets a sleeping agent sleep: it reads so at its next turn, and a new goal or not yet still wakes it (githost#819)", async () => {
    await start(null);
    /** The line it's told a change by, and whether its session was woken for it. */
    const after = async (change: () => Promise<{ status: number }>) => {
      // What was said before this change goes first.
      await runDurableObjectAlarm(stubOf("agent"));
      await moveTo("asleep");
      const before = (await sentTo(env.InboxDomain, "i" + String(AGENT)))
        .length;
      const jobs = (await sentTo(env.RunnerQueueDomain, "rr1")).length;
      expect((await change()).status).toBeLessThan(300);
      await runDurableObjectAlarm(stubOf("agent"));
      const told = (await sentTo(env.InboxDomain, "i" + String(AGENT)))
        .slice(before)
        .filter((s) => JSON.stringify(s.body).includes('"event":"goal:'))
        .map((s) => s.body);
      const woken = (await sentTo(env.RunnerQueueDomain, "rr1"))
        .slice(jobs)
        .some((s) => JSON.stringify(s.body).includes('"kind":"wake"'));
      await moveTo("running");
      return { told, woken };
    };
    expect(await after(async () => await set())).toMatchObject({
      told: [{ reason: "goal" }],
      woken: true,
    });
    expect(await after(async () => await judge("not_yet"))).toMatchObject({
      told: [{ reason: "goal" }],
      woken: true,
    });
    expect(await after(async () => await judge("done"))).toMatchObject({
      told: [
        {
          reason: "state_change",
          subject: { title: "Goal called done: Because." },
          actor: { accountId: ACCOUNTS.person },
        },
      ],
      woken: false,
    });
    await set();
    expect(await after(async () => await set(null))).toMatchObject({
      told: [{ reason: "state_change", subject: { title: "Goal cleared" } }],
      woken: false,
    });
    // By the session's own route too, but words with it are something to do.
    await set();
    const bySession = async (message: string | null) =>
      await call("person", "PUT", "/session/goal", { goal: null, message });
    expect(await after(async () => await bySession(null))).toMatchObject({
      told: [{ reason: "state_change" }],
      woken: false,
    });
    await set();
    expect(
      await after(async () => await bySession("Drop it, this instead.")),
    ).toMatchObject({ told: [{ reason: "goal" }], woken: true });
  });

  it("says where the rest is of words too long to be told whole (#831)", async () => {
    await start(null);
    const message = () =>
      inAgent((c) => SessionSql.selectLive(c.sql, AGENT)?.message);
    const login = await inAgent((c) => c.entity.login);
    const brief = async () => {
      const { body: who } = await call("agent", "GET", "/whoami");
      return (who as { session: { message: string } }).session.message;
    };
    const heard = () => sentTo(env.InboxDomain, "i" + String(AGENT));
    const body = "Every red is yours. ".repeat(600);
    await set({ ...WORDS, body });
    const told = await message();
    expect(told).toHaveLength(10_000);
    expect(told).toContain(
      "10000 of 12000 characters in. Read it whole before you begin: githost's `whoami` tool has it",
    );
    // The agent reads there what was cut, after whatever it was told before it.
    expect(await brief()).toBe(body);
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET message = 'Begin. ' || ?", told ?? "");
    });
    expect(await brief()).toBe("Begin. " + body);
    // Or before it (githost#913).
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET message = ? || ' Begin.'", told ?? "");
    });
    expect(await brief()).toBe(body + " Begin.");
    // Told something else since, it has that.
    await judge("not_yet");
    expect(await brief()).toBe("Not yet: Because.");
    const reason =
      "It holds." + "\nKeep the harbor's table as it is.".repeat(20);
    const from = (await heard()).length;
    expect((await judge("done", "person", { reason })).status).toBe(201);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(JSON.stringify((await heard()).slice(from))).toContain(
      "called done: It holds. (cut here: `gh api users/" +
        encodeURIComponent(login) +
        "/goal --jq .last_call.reason`",
    );
    expect(await call("agent", "GET", "/goal")).toMatchObject({
      body: { lastCall: { reason } },
    });
  });

  describe("called not yet, its agent hears that and why (#828)", () => {
    const endLive = () =>
      inAgent((c) => {
        c.sql
          .exec(
            "UPDATE Session SET state = 'ended', endedAt = since RETURNING id",
          )
          .toArray();
      });
    const WITH_BRIEF =
      "The goal's brief, from when it was set:\n\n" +
      WORDS.body +
      "\n\nSaid of the goal since:\n\nNot yet: Because.";

    it("its live session is told the reason, and not its brief again", async () => {
      await start(null);
      await set();
      for (const state of ["running", "asleep"] as const) {
        await moveTo(state);
        const before = (await live())?.goalVersion ?? 0;
        await claim();
        expect((await judge("not_yet")).status).toBe(201);
        expect(await live()).toMatchObject({
          goal: { text: WORDS.sentence },
          message: "Not yet: Because.",
          goalSetBy: ACCOUNTS.person,
          goalVersion: before + 1,
        });
      }
    });

    it("called with no session, or begun anew, it has the reason after the brief, from whoever called it", async () => {
      await set();
      await claim();
      await judge("not_yet");
      for (const _ of ["with none before", "anew after one that heard it"]) {
        await start(null);
        expect(await live()).toMatchObject({
          goal: { text: WORDS.sentence },
          message: WITH_BRIEF,
          goalSetBy: ACCOUNTS.person,
          goalVersion: 1,
        });
        await endLive();
      }
    });

    it("a conversation that goes on is told once: only where it hadn't heard", async () => {
      await set();
      await start(null);
      await judge("not_yet");
      const resumed = async (turnAfter: number): Promise<unknown> => {
        await inAgent((c) => {
          c.sql
            .exec(
              "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since, nativeId = 'n1', activity = 'idle', " +
                "activityAt = ?1, activitySince = ?1 WHERE endedAt IS NULL RETURNING id",
              (GoalSql.select(c.sql, AGENT)?.lastCall?.at ?? 0) + turnAfter,
            )
            .toArray();
        });
        const answer = await call("person", "POST", "/session", {
          runner: null,
          goal: null,
          message: null,
          fresh: false,
          resume: true,
        });
        expect(answer.status, JSON.stringify(answer.body)).toBe(202);
        const now = await live();
        expect(now?.resumes).not.toBeNull();
        return [now?.message, now?.goalVersion];
      };
      expect(await resumed(-1)).toEqual(["Not yet: Because.", 1]);
      expect(await resumed(1)).toEqual([null, 0]);
    });

    it("moved to another computer after it answered that, it has the brief, and no old Not yet", async () => {
      const moved = async (): Promise<unknown> => {
        await inAgent((c) => {
          c.sql
            .exec(
              "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since, nativeId = 'n1', " +
                "runner = 'elsewhere' WHERE endedAt IS NULL RETURNING id",
            )
            .toArray();
        });
        const answer = await call("person", "POST", "/session", {
          runner: null,
          goal: null,
          message: null,
          fresh: false,
          resume: true,
        });
        expect(answer.status, JSON.stringify(answer.body)).toBe(202);
        const now = await live();
        expect(now?.resumes).toBeNull();
        return [now?.message, now?.goalVersion];
      };
      await start(null);
      await set();
      await judge("not_yet");
      expect(await live()).toMatchObject({ message: "Not yet: Because." });
      await claim();
      expect(await moved()).toEqual([WORDS.body, 0]);
      // While it stands, it's said once, after the brief.
      await judge("not_yet");
      expect(await moved()).toEqual([WITH_BRIEF, 1]);
    });

    it("a start after it says it's done, or is given another goal, says no old Not yet", async () => {
      await set();
      await judge("not_yet");
      await claim();
      await start(null);
      expect(await live()).toMatchObject({
        message: WORDS.body,
        goalVersion: 0,
      });
      await endLive();
      await judge("not_yet");
      await set({ ...WORDS, sentence: "Cut the rows" });
      await start(null);
      expect(await live()).toMatchObject({
        message: WORDS.body,
        goalVersion: 0,
      });
    });
  });

  describe("set before a start, its brief is told as it starts (#831)", () => {
    const BRIEF = "The goal's brief, from when it was set:\n\n";
    const NOW = "\n\nSaid now, with this start:\n\n";
    const begin = async (over: object = {}, as: As = "person") => {
      const answer = await call(as, "POST", "/session", {
        runner: null,
        goal: null,
        message: null,
        fresh: false,
        resume: false,
        ...over,
      });
      expect(answer.status, JSON.stringify(answer.body)).toBe(202);
      return told();
    };
    /** What the session holds, and what the job for its runner says. */
    const told = () =>
      inAgent((c) => {
        const s = SessionSql.selectLive(c.sql, AGENT);
        if (s === undefined) throw new Error("no session");
        return {
          message: s.message,
          job: (
            JSON.parse(SessionSql.selectPrepare(c.sql, s)?.job ?? "{}") as {
              spec?: { message?: string };
            }
          ).spec?.message,
          by: s.goalSetBy,
          version: s.goalVersion,
        };
      });
    const ended = (more = "") =>
      inAgent((c) => {
        c.sql
          .exec(
            "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since, nativeId = 'n1'" +
              more +
              " WHERE endedAt IS NULL RETURNING id",
          )
          .toArray();
      });

    it("its first conversation has it, with what whoever starts it says last, being the newest (#913)", async () => {
      await set();
      const alone = { message: WORDS.body, job: WORDS.body, version: 0 };
      expect(await begin()).toMatchObject(alone);
      // Stopped, it's a new conversation again.
      await ended();
      expect(await begin()).toMatchObject(alone);
      await ended();
      const both = BRIEF + WORDS.body + NOW + "Begin with the web.";
      expect(await begin({ message: "Begin with the web." })).toMatchObject({
        message: both,
        job: both,
      });
      await ended();
      expect(await begin({ message: WORDS.body })).toMatchObject(alone);
      // Named by the goal it already has, that isn't set anew, and its brief stands.
      await ended();
      expect(await begin({ goal: { text: WORDS.sentence } })).toMatchObject(
        alone,
      );
    });

    it("written by somebody else, it's told as theirs, before what whoever starts it says", async () => {
      await set();
      await inAgent((c) => {
        c.sql.exec("UPDATE Goal SET setBy = ?", LEAD);
      });
      expect(await begin({ message: "Begin with the web." })).toMatchObject({
        job:
          "The goal's brief, from when it was set, in the words of whoever set it:\n\n" +
          WORDS.body +
          NOW +
          "Begin with the web.",
        version: 0,
      });
      // With nothing said, it's its writer's alone.
      await ended();
      expect(await begin()).toMatchObject({
        job: undefined,
        message: WORDS.body,
        by: LEAD,
        version: 1,
      });
    });

    it("a conversation that goes on has it only where it was set since", async () => {
      await set();
      await begin();
      const at =
        ", activity = 'idle', activityAt = since + 1, activitySince = since + 1";
      await ended(at);
      expect(await begin({ resume: true })).toMatchObject({ message: null });
      await ended(at);
      await inAgent((c) => {
        c.sql.exec("UPDATE Session SET activityAt = 1, activitySince = 1");
      });
      const body = "Cut them by half.";
      await set({ ...WORDS, sentence: "Cut the rows", body });
      expect(await begin({ resume: true })).toMatchObject({
        message: body,
        job: body,
      });
    });

    it("taken over by somebody else, it tells their brief, and none from before them", async () => {
      await set();
      await inAgent((c) => {
        c.sql.exec(
          "INSERT OR REPLACE INTO ChainSince (accountId, since) VALUES (?, ?)",
          AGENT,
          ChainSince.encode(
            new Map([
              [ACCOUNTS.person, (GoalSql.select(c.sql, AGENT)?.setAt ?? 0) + 1],
            ]),
          ),
        );
      });
      expect(await begin()).toMatchObject({ message: null, job: undefined });
      await ended();
      const body = "Mine now: only the web.";
      await set({ ...WORDS, body });
      expect(await begin()).toMatchObject({ message: body, job: body });
      // Nor is the brief lost where that person has said Not yet since.
      await inAgent((c) => {
        c.sql.exec("UPDATE Session SET startedAt = 1");
      });
      await ended();
      expect((await judge("not_yet")).status).toBe(201);
      expect(await begin({ resume: true })).toMatchObject({
        message:
          BRIEF + body + "\n\nSaid of the goal since:\n\nNot yet: Because.",
      });
    });

    it("as long as its words may be, the runner's queue takes the job", async () => {
      /** The job as repo's queue reads it, which refuses one it can't take. */
      const taken = () =>
        inAgent((c) => {
          const s = SessionSql.selectLive(c.sql, AGENT);
          if (s === undefined) throw new Error("no session");
          const job = SessionSql.selectPrepare(c.sql, s)?.job;
          if (job === undefined) throw new Error("no job");
          return RunnerQueueParse.parseEnqueue(
            JSON.parse(job) as Parameters<
              typeof RunnerQueueParse.parseEnqueue
            >[0],
          ).spec;
        });
      const most = "w".repeat(10_000);
      await set({ ...WORDS, body: most });
      await begin();
      expect(await taken()).toMatchObject({ message: most });
      await ended();
      const said = "s".repeat(10_000);
      const both = BRIEF + most + NOW + said;
      await begin({ message: said });
      expect(await taken()).toMatchObject({ message: both });
      // Started on another machine, it's told as much of the conversation it left.
      await ended(", runner = 'gone'");
      await inAgent((c) => {
        c.sql.exec("UPDATE Goal SET setAt = 1");
      });
      await begin({ resume: true });
      expect(await taken()).toMatchObject({ stopped_on: { message: both } });
    });

    it("with no brief, nothing is added", async () => {
      await set({ ...WORDS, body: "" });
      expect(await begin()).toMatchObject({ message: null, job: undefined });
    });
  });

  describe("a merge by whoever set it is their Done (githost#1038)", () => {
    const PULL: Goal.Evidence = { kind: "pull_request", ref: "mona/site#12" };
    /** Merged by `by`, `after` ms from now. */
    const merge = async (more: Partial<Goal.PullBody> = {}) => {
      const response = await stubOf("agent").fetch("https://auth/goal/pull", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "inbox/wake", { for: AGENT })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          what: "merged",
          by: ACCOUNTS.person,
          repoId: SITE,
          repo: "mona/site",
          number: 12,
          at: Date.now() + 1,
          ...more,
        }),
      });
      await response.text();
      return response.status;
    };
    const now = async () =>
      (await call("person", "GET", "/goal")).body as Goal.Read;
    const DONE = {
      goal: null,
      lastCall: {
        verdict: "done",
        by: ACCOUNTS.person,
        reason: "Merged mona/site#12.",
        evidence: [PULL],
        pull: { what: "merged", repo: "mona/site", number: 12 },
      },
    };
    /** What the person was told that the agent says of its goal. */
    const askedOf = async () => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
      ).filter((s) => JSON.stringify(s.body).includes("goal-message:")).length;
    };

    it("where the agent had said it was done, and they can still say not yet", async () => {
      await start(null);
      await set();
      await claim([PULL]);
      expect(await merge()).toBe(204);
      expect(await now()).toMatchObject(DONE);
      // Told again, nothing changes.
      expect(await merge()).toBe(204);
      expect((await now()).lastCall).toMatchObject({ seq: 3 });
      expect((await judge("not_yet")).status).toBe(201);
      expect(await now()).toMatchObject({ goal: { state: "working" } });
    });

    it("where they merged it before the agent said so: it's done at once, and they aren't asked", async () => {
      await set();
      expect(await merge()).toBe(204);
      expect(await goalState()).toBe("working");
      const answer = await claim([
        { ...PULL, ref: env.PUBLIC_ORIGIN + "/mona/site/pull/12" },
      ]);
      expect(answer.body).toMatchObject({
        goal: null,
        lastCall: { by: ACCOUNTS.person, pull: DONE.lastCall.pull },
      });
      expect(await askedOf()).toBe(0);
    });

    it("lets a sleeping agent sleep", async () => {
      await start(null);
      await set();
      await claim([PULL]);
      await runDurableObjectAlarm(stubOf("agent"));
      await moveTo("asleep");
      const jobs = (await sentTo(env.RunnerQueueDomain, "rr1")).length;
      const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).length;
      await merge();
      await runDurableObjectAlarm(stubOf("agent"));
      expect(
        (await sentTo(env.InboxDomain, "i" + String(AGENT)))
          .slice(told)
          .map((s) => s.body),
      ).toMatchObject([{ reason: "state_change" }]);
      expect(await sentTo(env.RunnerQueueDomain, "rr1")).toHaveLength(jobs);
      expect((await live())?.state).toBe("asleep");
    });

    it("and nothing else is: somebody else's, one of two things given, another one, or one from before the goal", async () => {
      const stands = async () => expect(await goalState()).toBe("says_done");
      await set();
      await claim([PULL]);
      await merge({ by: ACCOUNTS.stranger });
      await stands();
      await set();
      await claim([PULL, { kind: "comment", ref: "mona/site#13" }]);
      await merge();
      await stands();
      await set();
      await claim([{ ...PULL, ref: "mona/site#13" }]);
      await merge();
      await stands();
      await set();
      await claim([
        { ...PULL, ref: "https://elsewhere.test/mona/site/pull/12" },
      ]);
      await merge();
      await stands();
      await set();
      await merge({ at: Date.now() - 60_000 });
      await claim([PULL]);
      await stands();
      expect(await askedOf()).toBe(5);
    });

    it("nor one from before they said not yet", async () => {
      await set();
      await merge();
      await inAgent((c) =>
        c.sql.exec("UPDATE Goal SET setAt = setAt - 1000").toArray(),
      );
      await claim([{ kind: "comment", ref: "mona/site#12" }]);
      await new Promise((r) => setTimeout(r, 5));
      await judge("not_yet");
      await claim([PULL]);
      expect(await goalState()).toBe("says_done");
    });

    it("nor that of somebody who set it and has handed the agent on since", async () => {
      await set();
      await claim([PULL]);
      await inAgent((c) =>
        c.sql.exec("UPDATE Goal SET setBy = ?", ACCOUNTS.stranger).toArray(),
      );
      await merge({ by: ACCOUNTS.stranger });
      expect(await goalState()).toBe("says_done");
    });

    it("reads what they were told of the goal, and leaves what the agent wrote on its issue to be read", async () => {
      await set();
      await inAgent((c) =>
        c.sql
          .exec(
            "UPDATE Goal SET issue = ?",
            JSON.stringify({ repository: "mona/done-here", number: 7 }),
          )
          .toArray(),
      );
      // Auto-merge, turned on before the agent said it was done.
      const at = Date.now() + 1;
      await new Promise((r) => setTimeout(r, 5));
      await claim([PULL]);
      const said = Date.now();
      await merge({ at });
      expect(await goalState()).toBe("done");
      // Its queue may already be at it by itself.
      const judged = await vi.waitFor(async () => {
        await runDurableObjectAlarm(stubOf("agent"));
        const sent = (
          await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
        )
          .filter((s) => s.path.endsWith("/subjects/judged"))
          .map((s) => s.body as { readonly at: number });
        expect(sent).toHaveLength(1);
        return sent;
      });
      expect(judged).toMatchObject([
        { repoId: null, number: null, from: AGENT, done: false },
      ]);
      expect(judged[0]?.at).toBeGreaterThanOrEqual(said);
    });

    it("nor an agent's, whose lead still judges it", async () => {
      await inAgent((c) => {
        c.sql
          .exec(
            "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
              "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
            AGENT,
            LEAD,
            JSON.stringify([LEAD, ACCOUNTS.person]),
          )
          .toArray();
      });
      expect((await set(WORDS, "lead")).status).toBe(200);
      await claim([PULL]);
      await merge({ by: LEAD });
      expect(await goalState()).toBe("says_done");
    });

    it("and changes they ask for there are their Not yet, which the review itself tells the agent", async () => {
      await start(null);
      await set();
      const changes = (more: Partial<Goal.PullBody> = {}) =>
        merge({ what: "changes", ...more });
      // Before it says it's done, there's nothing to send back.
      await changes();
      expect((await now()).lastCall).toBeNull();
      await claim([PULL]);
      await runDurableObjectAlarm(stubOf("agent"));
      const told = (await sentTo(env.InboxDomain, "i" + String(AGENT))).length;
      for (const other of [
        { by: ACCOUNTS.stranger },
        { number: 13 },
        { at: Date.now() - 60_000 },
      ]) {
        await changes({ at: Date.now() + 5, ...other });
        expect(await goalState()).toBe("says_done");
      }
      await changes({ at: Date.now() + 5 });
      expect(await now()).toMatchObject({
        goal: { state: "working", claim: null },
        lastCall: {
          verdict: "not_yet",
          by: ACCOUNTS.person,
          reason: "Asked for changes on mona/site#12.",
          pull: { what: "changes", repo: "mona/site", number: 12 },
        },
      });
      await runDurableObjectAlarm(stubOf("agent"));
      expect(await sentTo(env.InboxDomain, "i" + String(AGENT))).toHaveLength(
        told,
      );
      expect((await live())?.goal).toEqual({ text: WORDS.sentence });
      // Said done again, a merge since is their Done.
      await claim([PULL]);
      const merged = Date.now() + 10;
      await merge({ at: merged });
      expect(await now()).toMatchObject(DONE);
      // Changes asked for after that take it back, and the agent hears that it has its goal again.
      await changes({ at: merged + 1 });
      expect(await now()).toMatchObject({
        goal: { state: "working" },
        lastCall: {
          verdict: "not_yet",
          overrules: expect.any(Number) as unknown,
        },
      });
      expect((await live())?.goal).toEqual({ text: WORDS.sentence });
    });

    it("counts what they did last, whichever githost hears of first, and never on a goal set since", async () => {
      const said = async () => {
        await set();
        await claim([PULL]);
        return Date.now() + 5;
      };
      let at = await said();
      await merge({ at: at + 1 });
      await merge({ what: "changes", at });
      expect(await goalState()).toBe("done");
      at = await said();
      await merge({ what: "changes", at: at + 1 });
      await merge({ at });
      expect(await goalState()).toBe("working");
      // Late, it still counts where nothing they did came after it.
      at = await said();
      await merge({ what: "changes", at });
      await merge({ at: at + 1 });
      expect(await goalState()).toBe("working");
      await claim([PULL]);
      expect(await goalState()).toBe("done");
      // Merged, then sent back before the agent says it's done: they're asked.
      await set();
      at = Date.now() + 1;
      await merge({ at });
      await merge({ what: "changes", at: at + 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await claim([PULL]);
      expect(await goalState()).toBe("says_done");
      // Pressed by hand since, that stands.
      expect((await judge("not_yet")).status).toBe(201);
      await merge({ at: at + 2 });
      await claim([PULL]);
      expect(await goalState()).toBe("says_done");
      await judge("done");
      const kept = (await inAgent((c) =>
        c.sql.exec("SELECT pulls FROM Goal").one(),
      )) as { readonly pulls: string };
      await set({ ...WORDS, sentence: "Harbors have names" });
      // As a release that doesn't know the list leaves it.
      await inAgent((c) =>
        c.sql
          .exec("UPDATE Goal SET pulls = ?, setAt = setAt + 60000", kept.pulls)
          .toArray(),
      );
      await claim([PULL]);
      expect(await goalState()).toBe("says_done");
      await set({ ...WORDS, sentence: "Harbors have names" });
      await merge({ what: "changes", at });
      expect(await goalState()).toBe("working");
      expect((await now()).lastCall?.verdict).toBe("done");
    });

    it("ends the agent's wait for a review of it, whoever merged it", async () => {
      await start(null);
      await set();
      const wait = {
        on: "review",
        account: ACCOUNTS.person,
        repoId: SITE,
        thing: "pull/12",
      };
      await rest({ as: "waiting", on: ["review"], what: [wait] });
      await merge({ number: 13 });
      expect((await lastRest())?.what).toEqual([wait]);
      // By auto-merge turned on a while ago, the wait still ends now.
      const before = Date.now();
      await merge({ by: ACCOUNTS.stranger, at: before - 60_000 });
      const [ended] = (await lastRest())?.what ?? [];
      expect(ended).toMatchObject({
        ...wait,
        account: ACCOUNTS.stranger,
        merged: true,
      });
      expect(ended?.answeredAt).toBeGreaterThanOrEqual(before);
    });

    it("merged only because its commits came with another's merge, answers nothing, and ends that wait", async () => {
      await start(null);
      await set();
      await rest({
        as: "waiting",
        on: ["review"],
        what: [
          {
            on: "review",
            account: ACCOUNTS.person,
            repoId: SITE,
            thing: "pull/12",
          },
        ],
      });
      await claim([PULL]);
      await merge({ what: "landed", at: Date.now() + 5 });
      expect(await goalState()).toBe("says_done");
      expect((await lastRest())?.what[0]?.answeredAt).toEqual(
        expect.any(Number),
      );
    });
  });

  it("cleared, says no call made on a goal set before it", async () => {
    await set();
    await judge("done");
    await set();
    expect((await set(null)).body).toMatchObject({ goal: null });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      goal: null,
      lastCall: null,
    });
  });

  it("refuses a call or a claim on a goal that has changed since", async () => {
    await set();
    await set({ ...WORDS, sentence: "Keep main greener" });
    expect((await judge("done", "person", { version: 1 })).status).toBe(409);
    expect((await judge("done", "person", { version: 2 })).status).toBe(201);
    expect((await judge("not_yet", "person", { reason: " " })).status).toBe(
      422,
    );
  });

  it("is called by whoever set it or above, and a call is overruled only from above", async () => {
    await inAgent((c) =>
      c.sql
        .exec(
          "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
            "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
          AGENT,
          LEAD,
          JSON.stringify([LEAD, ACCOUNTS.person]),
        )
        .toArray(),
    );
    await set(WORDS, "lead");
    expect((await judge("done", "lead")).status).toBe(201);
    // Above the lead: the goal is back, and the lead hears it was overruled.
    expect((await judge("not_yet")).body).toMatchObject({
      goal: { ...WORDS, state: "working" },
      lastCall: { overrules: 2, by: ACCOUNTS.person },
    });
    expect((await judge("done", "lead")).status).toBe(403);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(
      (await sentTo(env.InboxDomain, "i" + String(LEAD))).filter((s) =>
        JSON.stringify(s.body).includes("overruled, not yet"),
      ),
    ).toHaveLength(1);
    // Claimed anew, it's the lead's to call again; a goal the person set isn't.
    await claim();
    expect((await judge("done", "lead")).status).toBe(201);
    await set();
    expect((await judge("done", "lead")).status).toBe(403);
  });

  it("called done or not yet, tells the Inbox of whoever called it which issue, by when and which", async () => {
    const issue = { repository: "mona/done-here", number: 7 };
    await env.directory
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'done-here', 'done-here', 1, 'ready', 1) ON CONFLICT DO NOTHING",
      )
      .bind(90_793, ACCOUNTS.person)
      .run();
    const told = async () => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (
        await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
      ).filter((s) => s.path.endsWith("/subjects/judged"));
    };
    await set({ ...WORDS, issue });
    const on = { repoId: 90_793, number: 7, from: AGENT };
    expect((await judge("not_yet")).status).toBe(201);
    expect((await told()).map((s) => s.body)).toMatchObject([
      { ...on, done: false },
    ]);
    expect((await judge("done")).status).toBe(201);
    expect((await told()).map((s) => s.body)).toMatchObject([
      { ...on, done: false },
      { ...on, done: true },
    ]);
    // One with no issue asked nothing on one, but they were told of it (githost#895).
    await set();
    await claim();
    await judge("done");
    const last = (await told()).slice(2).map((s) => s.body);
    expect(last).toMatchObject([
      { repoId: null, number: null, from: AGENT, done: true },
    ]);
    // What they were told has an id the Inbox finds by when they called it.
    const { at } = last[0] as { readonly at: number };
    const ids = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((s) => /goal-\d+-\d+/.exec(JSON.stringify(s.body))?.[0])
      .filter((id) => id !== undefined);
    expect(ids).toHaveLength(1);
    expect(String(ids[0]) >= goalMessageId(AGENT, 0)).toBe(true);
    expect(String(ids[0]) <= goalMessageId(AGENT, at)).toBe(true);
  });

  it("retired while it says its goal is done, what its person was told of it is read (githost#730)", async () => {
    const judged = async () => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((s) => s.path.endsWith("/subjects/judged"))
        .map((s) => s.body);
    };
    await set({ ...WORDS, issue: { repository: "mona/done-here", number: 7 } });
    await claim();
    expect(await judged()).toEqual([]);
    expect((await call("person", "POST", "/retire", {})).status).toBe(202);
    // Not the issue's words: those are still theirs to read.
    expect(await judged()).toMatchObject([
      { repoId: null, number: null, from: AGENT, done: false },
    ]);
  });

  it("retired with a goal it's still working on, nothing of the goal's is read", async () => {
    await set();
    expect((await call("person", "POST", "/retire", {})).status).toBe(202);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))).filter(
        (s) => s.path.endsWith("/subjects/judged"),
      ),
    ).toEqual([]);
  });

  it("ranks who may call by the chain: a setter gone from it holds nobody back", () => {
    const [a, b, gone] = [2 ** 40 + 1, 2 ** 40 + 2, 2 ** 40 + 3];
    const chain = [a, b, 11];
    expect(GoalOps.standsOver(chain, a, b)).toBe(false);
    expect(GoalOps.standsOver(chain, b, a)).toBe(true);
    expect(GoalOps.standsOver(chain, a, gone)).toBe(true);
    expect(GoalOps.standsOver(chain, gone, a)).toBe(false);
    expect(GoalOps.standsOver(chain, b, 11)).toBe(false);
    expect(GoalOps.standsOver(chain, 11, b)).toBe(true);
  });

  it("goes idle when the agent rests on nothing, and whoever set it hears once", async () => {
    await start(null);
    await set();
    const heard = async (): Promise<number> => {
      await runDurableObjectAlarm(stubOf("agent"));
      const sent = await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person));
      return sent.filter((s) =>
        /goal (is )?still open/.test(JSON.stringify(s.body)),
      ).length;
    };
    expect((await rest({}, "person")).status).toBe(403);
    expect((await turn(null, "person")).status).toBe(403);
    expect((await turn(null)).body).toEqual({
      goal: {
        sentence: WORDS.sentence,
        issue: null,
        version: 1,
        state: "working",
        setBy: ACCOUNTS.person,
      },
      moved: false,
      remoteControlLive: false,
      stepAsked: false,
      asked: [],
    });
    // Waiting on something, or said of a goal since changed: still working, and nobody hears.
    expect((await rest({ as: "waiting", on: ["check"] })).status).toBe(204);
    expect((await rest({ version: 9 })).status).toBe(204);
    expect(await goalState()).toBe("working");
    expect(await lastRest()).toMatchObject({ as: "waiting", on: ["check"] });
    await rest({});
    await rest({});
    expect(await goalState()).toBe("idle");
    expect(await heard()).toBe(1);
    // A turn that answers a message isn't work taken up again, nor is waiting on an answer: still
    // idle, and nobody hears of it twice.
    expect((await turn({ usedTool: true })).body).toMatchObject({
      goal: { state: "idle" },
    });
    await rest({ as: "waiting", on: ["message", "mention"] });
    expect(await goalState()).toBe("idle");
    await rest({});
    expect(await heard()).toBe(1);
    // Waiting on work of its own says it was: the next stop with nothing pending is a new one.
    for (const on of ["review", "check", "merge", "watch", "agent"]) {
      await rest({ as: "waiting", on: ["message", on] });
      expect(await goalState(), on).toBe("working");
      if (on !== "agent")
        await inAgent((c) =>
          GoalSql.setState(c.sql, AGENT, "idle", Date.now()),
        );
    }
    await turn({ usedTool: false });
    await rest({ as: "stalled" });
    expect(await heard()).toBe(2);
    expect(
      await inAgent((c) =>
        c.sql.exec("SELECT nudges, nudgesWorked FROM GoalRest").one(),
      ),
    ).toEqual({ nudges: 2, nudgesWorked: 1 });
    expect((await rest({ on: ["Lunch!"] })).status).toBe(422);
    await set(null);
    expect((await turn(null)).body).toEqual({
      goal: null,
      moved: false,
      remoteControlLive: false,
      stepAsked: false,
      asked: [],
    });
  });

  it("is taken up again by one turn of ten minutes since it went idle, and by nothing shorter (githost#834)", async () => {
    await start(null);
    await set();
    await moveTo("running");
    const minute = 60_000;
    /** The goal idle for `idle` minutes, and the session's activity as it has been for `for`. */
    const been = (
      idle: number,
      activity: "working" | "idle",
      since: number,
    ): Promise<void> =>
      inAgent((c) => {
        const now = Date.now();
        GoalSql.setState(c.sql, AGENT, "idle", now - idle * minute);
        c.sql.exec(
          "UPDATE Session SET activity = ?, activitySince = ?, activityAt = ?",
          activity,
          now - since * minute,
          now,
        );
      });
    const ends = async (
      nudged: Goal.TurnBody["nudged"] = null,
    ): Promise<unknown> => {
      expect((await turn(nudged)).status).toBe(200);
      return await goalState();
    };
    await been(60, "working", 9);
    expect(await ends()).toBe("idle");
    // A long turn whose end was already answered with "go on": the same spell of work.
    await been(1, "working", 30);
    expect(await ends()).toBe("idle");
    // Between turns, time passes and nothing is worked on.
    await been(60, "idle", 30);
    expect(await ends()).toBe("idle");
    await been(60, "working", 30);
    expect(await ends({ usedTool: true })).toBe("idle");
    await been(60, "working", 11);
    expect((await turn(null)).body).toMatchObject({
      goal: { state: "working", version: 1, setBy: ACCOUNTS.person },
    });
    expect(await goalState()).toBe("working");
  });

  it("says when the agent hears it: at its start with no session, now running, waking from asleep (githost#583)", async () => {
    expect((await set()).body).toMatchObject({ hears: "at-start" });
    await start(null);
    await moveTo("running");
    expect((await set()).body).toMatchObject({ hears: "now" });
    await moveTo("asleep");
    expect((await set()).body).toMatchObject({ hears: "waking" });
  });

  /** The second look: what its Inbox was sent, and how often its machine was told to wake it. */
  const looks = async (): Promise<unknown[]> =>
    (await sentTo(env.InboxDomain, "i" + String(AGENT)))
      .map((s) => s.body)
      .filter((b) => JSON.stringify(b).includes('"event":"look:'));
  const wakes = async (): Promise<number> =>
    (await sentTo(env.RunnerQueueDomain, "rr1")).filter((s) =>
      JSON.stringify(s.body).includes('"kind":"wake"'),
    ).length;
  const looksQueued = () =>
    inAgent((c) =>
      c.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'goal/look'",
        )
        .toArray()
        .map((r) => r.scheduled),
    );
  /** The hour is up: the queue runs what was scheduled for it, then what that queued. */
  const pass = async (): Promise<void> => {
    await inAgent((c) =>
      c.sql
        .exec("UPDATE actor_queue SET scheduled = 0 WHERE type = 'goal/look'")
        .toArray(),
    );
    for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stubOf("agent"));
  };

  it("asks an agent nobody answered to look again at the hour, once, and wakes it if it's asleep", async () => {
    await start(null);
    await set();
    const at = Date.now() + 3_600_000;
    const waiting = { as: "waiting", on: ["message"], lookAt: at };
    for (const state of ["running", "asleep"] as const) {
      const before = [(await looks()).length, await wakes()] as const;
      await moveTo(state);
      const lookAt = at + (state === "asleep" ? 1 : 0);
      await rest({ ...waiting, lookAt });
      await rest({ ...waiting, lookAt });
      expect(await looksQueued()).toEqual([lookAt]);
      await pass();
      await pass();
      expect(await looksQueued()).toEqual([]);
      const said = (await looks()).slice(before[0]);
      expect(said, state).toHaveLength(1);
      expect(said[0]).toMatchObject({
        reason: "goal",
        subject: { title: "Goal: " + WORDS.sentence },
        state: { v: lookAt },
        // githost's own nudge: whoever set the goal didn't wake it.
        actor: null,
      });
      expect((await wakes()) - before[1], state).toBe(
        state === "asleep" ? 1 : 0,
      );
    }
  });

  it("says whom it rests waiting for to whoever reads its sessions, and to nobody else", async () => {
    await start(null);
    await set();
    const what = [
      { on: "mention", account: LEAD, repoId: 41, thing: "issue/12" },
    ];
    const resting = { as: "waiting", on: ["mention"], what };
    await rest(resting);
    const first = await lastRest();
    expect(first).toMatchObject(resting);
    await rest(resting);
    expect(await lastRest()).toEqual(first);
    // Another of the same kind is another rest.
    const other = [{ ...what[0], thing: "issue/13" }];
    await rest({ ...resting, what: other });
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      rest: { ...resting, what: other },
    });
    // A key it asked for, by its ask, as repo's waiting facts name it (githost#757).
    const key = [
      { on: "key", account: LEAD, repoId: null, thing: "key/a5.3", asks: true },
    ];
    expect((await rest({ as: "waiting", on: ["key"], what: key })).status).toBe(
      204,
    );
    expect(await lastRest()).toMatchObject({ on: ["key"], what: key });
    for (const bad of [
      [{ on: "mention" }],
      [{ ...what[0], account: -1 }],
      [{ ...what[0], thing: "issue/12 <b>" }],
      [{ ...what[0], thing: "issue/1.2" }],
      "hazel",
    ])
      expect((await rest({ ...resting, what: bad })).status).toBe(422);
    await set(null);
    expect((await call("person", "GET", "/goal")).body).toMatchObject({
      rest: null,
    });
  });

  it("with no goal, says whom it asked until it says it waits on nothing, and never a settled goal's rest (githost#653)", async () => {
    await start(null);
    const asked = {
      version: null,
      as: "waiting",
      on: ["message"],
      what: [
        {
          on: "message",
          account: ACCOUNTS.person,
          repoId: null,
          thing: null,
          asks: true,
        },
      ],
      personOnly: true,
    };
    const shown = async (): Promise<unknown> =>
      Reflect.get(
        Object((await call("person", "GET", "/goal")).body),
        "rest",
      ) as unknown;
    // Nothing waited on, and nothing said before: no row.
    await rest({ ...asked, on: [], what: [] });
    expect(await lastRest()).toBeNull();
    // Idle and stalled are said of a goal.
    expect((await rest({ version: null })).status).toBe(422);
    await rest({ ...asked, lookAt: Date.now() + 3_600_000 });
    expect(await shown()).toMatchObject({
      as: "waiting",
      on: ["message"],
      what: asked.what,
      personOnly: true,
      lookAt: null,
    });
    await rest({ ...asked, on: [], what: [], personOnly: false });
    expect(await shown()).toMatchObject({ on: [], what: [] });
    // With a goal, the goal's version is what a rest names: one naming none changes nothing.
    await set();
    await rest(asked);
    expect(await lastRest()).toMatchObject({ on: [] });
    const { goal } = (await turn(null)).body as { goal: { version: number } };
    await rest({ ...asked, version: goal.version });
    expect(await shown()).toMatchObject({ on: ["message"] });
    await inAgent((c) => {
      const live = SessionSql.selectLive(c.sql, AGENT);
      const was = live === undefined ? null : GoalSql.selectRest(c.sql, live);
      if (live === undefined || was === null) throw new Error("no rest");
      GoalSql.setRest(c.sql, live, { ...was, at: was.at - 1000 });
    });
    await set(null);
    expect(await shown()).toBeNull();
    // Still unanswered at its next turn's end, the same is said again and shows.
    await rest(asked);
    expect(await shown()).toMatchObject({ on: ["message"], what: asked.what });
  });

  it("keeps when it first asked while the same ask stands, whatever else its rest says beside it (githost#684)", async () => {
    await start(null);
    const what = [
      {
        on: "message",
        account: ACCOUNTS.person,
        repoId: null,
        thing: null,
        asks: true,
      },
    ];
    const asked = { version: null, as: "waiting", on: ["message"], what };
    await rest(asked);
    const first = await lastRest();
    if (first === null) throw new Error("no rest");
    await inAgent((c) => {
      const live = SessionSql.selectLive(c.sql, AGENT);
      if (live === undefined) throw new Error("no session");
      GoalSql.setRest(c.sql, live, { ...first, at: first.at - 420_000 });
    });
    // Its next turn's end says it waits on a check too: the ask is the same one, asked 7 minutes ago.
    await rest({ ...asked, on: ["message", "check"] });
    expect(await lastRest()).toMatchObject({
      on: ["message", "check"],
      at: first.at - 420_000,
    });
    // A goal set and taken back since: the same ask, said again, is said anew, so it isn't hidden as the
    // old goal's rest (restFor).
    await set();
    await set(null);
    await rest({ ...asked, on: ["message"] });
    expect((await lastRest())?.at).toBeGreaterThanOrEqual(first.at);
    // Another ask is asked now.
    const other = [{ ...what[0], on: "mention", thing: null }];
    await rest({ ...asked, on: ["mention"], what: other });
    const now = await lastRest();
    expect(now?.at).toBeGreaterThanOrEqual(first.at);
  });

  it("asks nothing of an agent that has rested on something else since, is idle, or has no goal", async () => {
    await start(null);
    await set();
    await moveTo("running");
    const at = Date.now() + 3_600_000;
    const waiting = { as: "waiting", on: ["message"], lookAt: at };
    const fire = () =>
      inAgent((c) => {
        const session = SessionSql.selectLive(c.sql, AGENT)?.id ?? "";
        GoalOps.lookAgain(c, { type: "goal/look", session, at });
      });
    // Answered, and now waiting on a review: the look is taken back, and one already due says nothing.
    await rest(waiting);
    await rest({ as: "waiting", on: ["review"] });
    expect(await looksQueued()).toEqual([]);
    await fire();
    // It says its goal is done, or the goal is taken back.
    await rest(waiting);
    await claim();
    await fire();
    await judge("not_yet");
    await set(null);
    await fire();
    // Idle, it has had its nudge: no look is queued.
    await set();
    const { goal } = (await turn(null)).body as { goal: { version: number } };
    await rest({ version: goal.version });
    expect(await goalState()).toBe("idle");
    await rest({ ...waiting, version: goal.version });
    expect(await looksQueued()).toEqual([]);
    // A watch it then sets is work of its own: worked on again, with a look when the watch's day ends.
    await rest({ ...waiting, on: ["message", "watch"], version: goal.version });
    expect(await goalState()).toBe("working");
    expect(await looksQueued()).toEqual([at]);
    await rest({ version: goal.version });
    await pass();
    expect(await looks()).toEqual([]);
  });

  it("only stops counting what an agent whose goal is idle left running, and asks and tells nobody (githost#1155)", async () => {
    await start(null);
    await set();
    await moveTo("running");
    const { goal } = (await turn(null)).body as { goal: { version: number } };
    const { version } = goal;
    await rest({ version });
    expect(await goalState()).toBe("idle");
    const at = Date.now() + 7_200_000;
    await rest({ version, as: "waiting", on: ["background"], lookAt: at });
    expect(await goalState()).toBe("idle");
    expect(await looksQueued()).toEqual([at]);
    const news = () =>
      inAgent(
        (c) =>
          c.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'goal/message'")
            .toArray().length,
      );
    const told = await news();
    await inAgent((c) => {
      const session = SessionSql.selectLive(c.sql, AGENT)?.id ?? "";
      GoalOps.lookAgain(c, { type: "goal/look", session, at });
    });
    expect(await lastRest()).toMatchObject({ as: "idle", on: [] });
    expect(await goalState()).toBe("idle");
    expect(await news()).toBe(told);
    await pass();
    expect(await looks()).toEqual([]);
  });

  it("tells whoever set the goal what it last said, where that's of this goal (githost#1157)", async () => {
    await start(null);
    await moveTo("running");
    let version = 0;
    const message = async (): Promise<string> => {
      const payloads = await inAgent((c) =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'goal/message'",
          )
          .toArray(),
      );
      const texts = payloads.map(({ payload }) => {
        const { text: told = "", said = "" } = JSON.parse(payload) as {
          text?: string;
          said?: string;
        };
        return told + said;
      });
      return texts.find((t) => t.includes(`Harbor ${String(version)} `)) ?? "";
    };
    const hears = async (as: "idle" | "stalled", said: object | null) => {
      version++;
      await set({ ...WORDS, sentence: `Harbor ${String(version)} has a map` });
      await rest({ version, as, said });
      expect(await goalState()).toBe("idle");
      return await message();
    };
    const text = "Waiting for the depths.\nOnly ada has them.";
    const later = Date.now() + 60_000;
    expect(await hears("idle", { text, at: later })).toBe(
      "mona/scout stopped with its goal still open, and nothing it's waiting on: Harbor 1 has a map\n\nIts last status, said just before:\n> Waiting for the depths.\n> Only ada has them.",
    );
    expect(await hears("stalled", { text, at: later })).toMatch(
      /Harbor 2 has a map\n\nIts last status/,
    );
    // Said of another goal, or nothing said.
    for (const said of [{ text, at: 1 }, { text: " ", at: later }, null])
      expect(await hears("idle", said)).toMatch(/has a map$/);
    const long = await hears("idle", { text: "a".repeat(3_000), at: later });
    expect(long).toHaveLength(long.indexOf("> ") + 2 + 1_000 + 1);
  });

  it("tells what it last said only to somebody who may read that as the message is sent (githost#1157)", async () => {
    const { person, admin, org } = ACCOUNTS;
    const reaches = async (to: number, ownerId: number): Promise<string> => {
      const id = `said-${String(to)}-${crypto.randomUUID()}`;
      await inAgent((c) =>
        GoalOps.tellMessage(
          { ...c, entity: { ...c.entity, ownerId } } as typeof c,
          {
            type: "goal/message",
            id,
            to,
            from: AGENT,
            at: Date.now(),
            text: "It stopped.",
            said: " Only ada has the depths.",
          },
        ),
      );
      const heard = await sentTo(env.InboxDomain, "i" + String(to));
      return JSON.stringify(heard.find((s) => JSON.stringify(s).includes(id)));
    };
    const members = (ids: number[]) =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(org)),
        (_, state) => state.storage.put("members", ids),
      );
    expect(await reaches(person, person)).toContain("Only ada");
    // Out of its chain, as whoever handed it on is.
    const out = await reaches(admin, person);
    expect(out).toContain("It stopped.");
    expect(out).not.toContain("Only ada");
    // An organization's agent, whose maker is a member, and then has left while still heading its chain.
    await members([person]);
    expect(await reaches(person, org)).toContain("Only ada");
    await members([]);
    const left = await reaches(person, org);
    expect(left).toContain("It stopped.");
    expect(left).not.toContain("Only ada");
  });

  it("tells whoever set the goal, and wakes nobody, where it slept on nothing but what it had left running (githost#984)", async () => {
    await start(null);
    await set();
    await moveTo("running");
    const at = Date.now() + 7_200_000;
    const fire = () =>
      inAgent((c) => {
        const session = SessionSql.selectLive(c.sql, AGENT)?.id ?? "";
        GoalOps.lookAgain(c, { type: "goal/look", session, at });
      });
    // Awake, a server still running: it's asked to look at its goal, which stays worked on.
    await rest({ as: "waiting", on: ["background"], lookAt: at });
    expect(await looksQueued()).toEqual([at]);
    await fire();
    expect(await goalState()).toBe("working");

    // Asleep with a word to another agent unanswered too, it's woken as before.
    await moveTo("asleep");
    await rest({ as: "waiting", on: ["message", "background"], lookAt: at });
    await fire();
    expect(await goalState()).toBe("working");
    await rest({ as: "waiting", on: ["background"], lookAt: at });
    await fire();
    expect(await goalState()).toBe("idle");
    const news = await inAgent((c) =>
      c.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'goal/message'",
        )
        .toArray()
        .map((m) => m.payload),
    );
    expect(news).toHaveLength(1);
    expect(news[0]).toContain(
      "is asleep with its goal still open. It was waiting only for something it had left running",
    );
  });

  it.for<
    [
      string,
      {
        setBy?: "lead";
        as?: "stalled";
        minutes?: number;
        anew?: true;
        hears: boolean;
      },
    ]
  >([
    ["its person, who has just answered, hears nothing", { hears: false }],
    ["an agent that has just answered hears", { setBy: "lead", hears: true }],
    ["its person hears after longer work", { minutes: 11, hears: true }],
    ["its person hears that it stalled", { as: "stalled", hears: true }],
    [
      "its person hears of a goal set since they answered",
      { anew: true, hears: true },
    ],
  ])(
    "stopped on an answer to its question, with its goal open: %s (githost#1067)",
    async ([, { setBy, as = "idle", minutes = 0, anew, hears }]) => {
      await start(null);
      if (setBy === "lead")
        await inAgent((c) =>
          c.sql
            .exec(
              "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?1, ?2, ?3) " +
                "ON CONFLICT (accountId) DO UPDATE SET creatorId = ?2, chain = ?3 RETURNING accountId",
              AGENT,
              LEAD,
              JSON.stringify([LEAD, ACCOUNTS.person]),
            )
            .toArray(),
        );
      expect((await set(WORDS, setBy ?? "person")).status).toBe(200);
      await moveTo("running");
      const by = setBy === "lead" ? LEAD : ACCOUNTS.person;
      const asked = {
        on: "message",
        account: by,
        repoId: null,
        thing: null,
        asks: true,
      };
      const waiting = { as: "waiting", on: ["message"], what: [asked] };
      expect((await rest(waiting)).status).toBe(204);
      const wrote = [{ by, at: Date.now() + 1, on: null }];
      expect(
        (await call("agent", "POST", "/goal/answered", { wrote, goalAt: null }))
          .status,
      ).toBe(204);
      const answered = await lastRest();
      expect(answered?.what[0]?.answeredAt).toBe(wrote[0]?.at);
      if (minutes > 0)
        await inAgent((c) => {
          const session = SessionSql.selectLive(c.sql, AGENT);
          if (session === undefined || answered === null)
            throw new Error("no rest");
          const ago = Date.now() - minutes * 60_000;
          c.sql.exec("UPDATE Goal SET stateAt = ?", ago - 1).toArray();
          GoalSql.setRest(c.sql, session, {
            ...answered,
            what: answered.what.map((w) => ({ ...w, answeredAt: ago })),
          });
        });
      if (anew === true) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await set({ ...WORDS, sentence: "Harbors have maps" });
      }
      const version = await inAgent(
        (c) => GoalSql.select(c.sql, AGENT)?.version,
      );
      expect((await rest({ version, as })).status).toBe(204);
      expect(await goalState()).toBe("idle");
      const told = await inAgent((c) =>
        c.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'goal/message' AND payload LIKE '% goal %still open%'",
          )
          .toArray(),
      );
      expect(told).toHaveLength(hears ? 1 : 0);
    },
  );

  describe("its home keeps every goal it was given, to search (githost#1127)", () => {
    const HOME = "t" + String(ACCOUNTS.person);
    const asAdmin = async (method: "GET" | "POST") => {
      const response = await stubOf("agent").fetch("https://auth/goal/told", {
        method,
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("api", "admin", { for: ACCOUNTS.admin })),
        },
      });
      return { status: response.status, body: await response.json() };
    };
    /** The pages its home was told, in order. */
    const pages = async () =>
      (await sentTo(env.TenantDomain, HOME))
        .filter((s) => s.path === "/agents/goals")
        .map((s) => s.body as AskedFor.ToldAgain);
    const drain = async (): Promise<void> => {
      for (let i = 0; i < 10; i++) {
        await runInDurableObject(stubOf("agent"), (_i, state) => {
          state.storage.sql
            .exec(
              "UPDATE actor_queue SET scheduled = 0 WHERE type = 'goal/tell-again' RETURNING messageId",
            )
            .toArray();
        });
        await runDurableObjectAlarm(stubOf("agent"));
        const { body } = await asAdmin("GET");
        if ((body as Goal.Telling).telling === false) return;
      }
      throw new Error("still telling");
    };
    const named = (sentence: string): Goal.Words => ({ ...WORDS, sentence });

    it("hears a goal's own words whole as it's set, beside the line a list shows, and never its brief", async () => {
      const long = `Pack the van. ${"Then the boxes. ".repeat(30)}And the insurance.`;
      await set(named(long));
      await runDurableObjectAlarm(stubOf("agent"));
      const events = (await sentTo(env.TenantDomain, HOME))
        .filter((s) => s.path === "/replication/deliver")
        .flatMap((s) => (s.body as { events: { type: string }[] }).events)
        .filter((e) => e.type === "account/goal");
      const told = Object(events.at(-1)) as object;
      expect(Reflect.get(told, "words")).toBe(long);
      expect(String(Reflect.get(told, "sentence")).length).toBeLessThanOrEqual(
        280,
      );
      expect(JSON.stringify(events)).not.toContain(WORDS.body);
    });

    it("hears when it read a Not yet, for whoever sent it back, and nothing as it reads one given with no session under way (githost#1142)", async () => {
      const facts = async () =>
        (await sentTo(env.TenantDomain, HOME))
          .filter((s) => s.path === "/replication/deliver")
          .flatMap((s) => (s.body as { events: { type: string }[] }).events)
          .filter((e) => e.type === "account/goal")
          .map((e) => {
            const call: unknown = Reflect.get(e, "lastCall");
            return call === null
              ? null
              : (Reflect.get(Object(call) as object, "read") as unknown);
          });
      const reads = async () => {
        const at = await inAgent((c) => {
          const goal = GoalSql.select(c.sql, AGENT);
          return goal === undefined ? 0 : Goal.asOf(goal);
        });
        await call("agent", "POST", "/goal/answered", {
          wrote: [],
          goalAt: at,
        });
        await runDurableObjectAlarm(stubOf("agent"));
        return at;
      };
      await set(named("Find the boat"));
      await reads();
      expect(await facts()).toEqual([null]);
      await claim();
      await judge("not_yet");
      await runDurableObjectAlarm(stubOf("agent"));
      expect((await facts()).at(-1)).toEqual({ at: null });
      const sent = await facts();
      const at = await reads();
      const read = await facts();
      expect(read.length).toBe(sent.length + 1);
      expect(
        Number(Reflect.get(Object(read.at(-1)) as object, "at")),
      ).toBeGreaterThanOrEqual(at);
      // Handed over again, it was read already.
      await reads();
      expect((await facts()).length).toBe(read.length);
      // Another goal: what was said of the one before is still told, dated before this one was set, and not that it was read.
      await set(named("Paint the boat"));
      await runDurableObjectAlarm(stubOf("agent"));
      const last = (await sentTo(env.TenantDomain, HOME))
        .filter((r) => r.path === "/replication/deliver")
        .flatMap((r) => (r.body as { events: { type: string }[] }).events)
        .filter((e) => e.type === "account/goal")
        .at(-1);
      const of = (from: unknown, key: string): unknown =>
        Reflect.get(Object(from) as object, key);
      const said = of(last, "lastCall");
      expect(of(said, "verdict")).toBe("not_yet");
      expect(Number(of(said, "at"))).toBeLessThan(Number(of(last, "setAt")));
      expect(of(said, "read")).toBeUndefined();
    });

    it("hears of a goal given to a session under way that it's unread, and once it's read; one that began with it, never (githost#1130)", async () => {
      const unread = async () => {
        await runDurableObjectAlarm(stubOf("agent"));
        return (await sentTo(env.TenantDomain, HOME))
          .filter((s) => s.path === "/replication/deliver")
          .flatMap((s) => (s.body as { events: { type: string }[] }).events)
          .filter((e) => e.type === "account/goal")
          .map((e): unknown => Reflect.get(e, "unreadIn"));
      };
      const at = () => inAgent((c) => GoalSql.select(c.sql, AGENT)?.setAt ?? 0);
      // It began with this one, and has yet to say a word.
      await set(named("Count the boats"));
      await start(null);
      expect((await unread()).filter((s) => s !== undefined)).toEqual([]);
      const live = await inAgent(
        (c) => SessionSql.selectLive(c.sql, AGENT)?.id ?? "",
      );
      await inAgent((c) =>
        c.sql.exec("UPDATE Session SET startedAt = startedAt - 1000").toArray(),
      );
      const before = (await unread()).length;
      await set(named("Paint the boat"));
      expect((await unread()).slice(before)).toEqual([live]);
      const handed = async () =>
        call("agent", "POST", "/goal/answered", {
          wrote: [],
          goalAt: await at(),
        });
      expect((await handed()).status).toBe(204);
      expect((await unread()).slice(before)).toEqual([live, undefined]);
      // Read, it isn't told again.
      await handed();
      expect((await unread()).slice(before)).toEqual([live, undefined]);
    });

    // How each itself stood: that another took its place is for its home to see, which has them all.
    it("asked to by an administrator, its account tells each again with what came of it, a page at a time", async () => {
      await set(named("Finished"));
      await claim();
      await judge("done");
      await set(named("Replaced after it said it was done"));
      await claim();
      await set(named("Taken away"));
      await set(null);
      await set(named("Sent back"));
      await claim();
      await judge("not_yet");
      expect((await asAdmin("GET")).body).toEqual({ telling: false });
      expect(await asAdmin("POST")).toEqual({
        status: 202,
        body: { telling: true },
      });
      await drain();
      const [page, ...more] = await pages();
      expect(more).toEqual([]);
      expect(page).toMatchObject({ accountId: AGENT, after: 0 });
      expect(
        page?.goals.map((g) => [
          g.words,
          g.state,
          g.claim !== null,
          g.called?.verdict ?? null,
        ]),
      ).toEqual([
        ["Sent back", "working", false, "not_yet"],
        ["Taken away", "cleared", false, null],
        ["Replaced after it said it was done", "says_done", true, null],
        ["Finished", "done", false, "done"],
      ]);
      expect(JSON.stringify(page)).not.toContain(WORDS.body);
    });

    // One set before its account told repositories so (githost#1131).
    it("asked to, it tells the repository of the issue it has as a goal too, where that never heard", async () => {
      const queued = () =>
        inAgent(
          (c) =>
            c.sql
              .exec("SELECT 1 FROM actor_queue WHERE type = 'goal/issue'")
              .toArray().length,
        );
      await set({ ...WORDS, issue: { repository: "mona/notes", number: 7 } });
      await inAgent((c) => {
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'goal/issue'");
        c.sql.exec("DELETE FROM GoalIssueTold");
      });
      expect(await queued()).toBe(0);
      expect((await asAdmin("POST")).status).toBe(202);
      expect(await queued()).toBe(1);
    });

    it("a retired agent's account tells its too", async () => {
      await set(named("The insurance"));
      expect((await call("person", "POST", "/retire", {})).status).toBe(202);
      expect((await asAdmin("POST")).status).toBe(202);
      await drain();
      expect(
        (await pages()).flatMap((p) => p.goals.map((g) => g.words)),
      ).toEqual(["The insurance"]);
    });

    it("the pages meet with no goal between them left out or told twice", async () => {
      const many = MAX_TOLD * 2 + 5;
      await inAgent((c) => {
        for (let n = 1; n <= many; n++)
          GoalSql.set(c.sql, AGENT, named(`Job ${String(n)}`), {
            by: ACCOUNTS.person,
            now: n * 10,
          });
      });
      await asAdmin("POST");
      await drain();
      const told = await pages();
      expect(told.map((p) => p.goals.length)).toEqual([MAX_TOLD, MAX_TOLD, 5]);
      expect(told.flatMap((p) => p.goals.map((g) => g.setAt))).toEqual(
        Array.from({ length: many }, (_, i) => (many - i) * 10),
      );
      expect(told.at(-1)?.after).toBe(0);
      for (const [i, page] of told.entries()) {
        if (i > 0) expect(page.until).toBe(told[i - 1]?.after);
        for (const g of page.goals) {
          expect(g.setAt).toBeGreaterThan(page.after);
          expect(g.setAt).toBeLessThanOrEqual(page.until);
        }
      }
    });

    it("of two goals given at one moment it tells the later, also where a page ends between them or a clock stepped back", async () => {
      await inAgent((c) => {
        const give = (sentence: string, now: number) =>
          GoalSql.set(c.sql, AGENT, named(sentence), {
            by: ACCOUNTS.person,
            now,
          });
        give("Oldest", 5);
        give("Before the clock was put right", 5_000);
        give("First at 10", 10);
        give("Second at 10", 10);
        for (let n = 2; n <= MAX_TOLD; n++) give(`Job ${String(n)}`, n * 10);
        give("First at 9,000", 9_000);
        give("Second at 9,000", 9_000);
      });
      await asAdmin("POST");
      await drain();
      const told = await pages();
      const goals = told.flatMap((p) => p.goals);
      expect(goals).toHaveLength(MAX_TOLD + 2);
      expect(goals[0]?.words).toBe("Second at 9,000");
      expect(goals.slice(-2).map((g) => g.words)).toEqual([
        "Second at 10",
        "Oldest",
      ]);
      // As its home takes them: each inside its page's stretch, and no moment twice.
      for (const page of told)
        for (const g of page.goals)
          expect(g.setAt > page.after && g.setAt <= page.until).toBe(true);
      expect(new Set(goals.map((g) => g.setAt)).size).toBe(goals.length);
    });

    it("a page overtaken by an answer is told again, as things stand then", async () => {
      await set(named("Shine the bell"));
      await claim();
      const heard: string[] = [];
      await runInDurableObject(stubOf("agent"), async (instance) => {
        if (!(instance instanceof AccountDomain)) throw new Error("no context");
        const context = instance.view(reads(env.directory), reads(env.signin));
        if (context === undefined) throw new Error("no context");
        const home = context.env.TenantDomain;
        // While the page is on its way, the goal is called done.
        const slow = new Proxy(home, {
          get: (target, name) =>
            name === "getByName"
              ? () => ({
                  fetch: () => {
                    const goal = GoalSql.select(context.sql, AGENT);
                    if (goal === undefined) throw new Error("no goal");
                    context.storage.transactionSync(() => {
                      GoalSql.call(
                        context.sql,
                        AGENT,
                        goal,
                        {
                          verdict: "done",
                          reason: "Shiny.",
                          evidence: [],
                          overrules: null,
                        },
                        { by: ACCOUNTS.person, now: Date.now() },
                      );
                    });
                    heard.push("the page");
                    return Promise.resolve(new Response(null, { status: 204 }));
                  },
                })
              : (Reflect.get(target, name) as unknown),
        });
        await GoalToldOps.tellAgain(
          { ...context, env: { ...context.env, TenantDomain: slow } },
          { type: "goal/tell-again", before: null, until: null },
        );
      });
      expect(heard).toEqual(["the page"]);
      expect((await asAdmin("GET")).body).toEqual({ telling: true });
      await drain();
      const again = await pages();
      expect(again).toHaveLength(1);
      expect(again[0]?.goals).toMatchObject([
        {
          words: "Shine the bell",
          state: "done",
          called: { reason: "Shiny." },
        },
      ]);
    });

    it("an account that isn't an agent has none to tell, and nobody but githost's own API asks", async () => {
      const person = await stubOf("person").fetch("https://auth/goal/told", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("api", "admin", { for: ACCOUNTS.admin })),
        },
      });
      expect(person.status).toBe(422);
      await person.text();
      for (const as of ["person", "agent"] as const)
        expect((await call(as, "POST", "/goal/told")).status).toBe(403);
    });

    it("its history starts at the goal a search found, with what ended it, and says whether that's the newest", async () => {
      await inAgent((c) => {
        const at = (now: number) => ({ by: ACCOUNTS.person, now });
        GoalSql.set(c.sql, AGENT, named("First"), at(10));
        GoalSql.set(c.sql, AGENT, named("Second"), at(20));
        GoalSql.clear(c.sql, AGENT, at(25));
        GoalSql.set(c.sql, AGENT, named("Third"), at(30));
      });
      const from = async (setAt: number) => {
        const { status, body } = await call(
          "person",
          "GET",
          `/goal/history?set_at=${String(setAt)}`,
        );
        expect(status).toBe(200);
        const { acts, newest } = body as Goal.History;
        return [acts.map((a) => a.at), newest];
      };
      expect(await from(30)).toEqual([[30, 25, 20, 10], true]);
      expect(await from(20)).toEqual([[25, 20, 10], false]);
      expect(await from(10)).toEqual([[10], false]);
      expect(
        (await call("person", "GET", "/goal/history?set_at=10&before=3"))
          .status,
      ).toBe(422);
    });
  });

  it("writes two rows for each act", async () => {
    const rows = await inAgent((c) => {
      const spent: number[] = [0];
      const sql = new Proxy(c.sql, {
        get: (target, name) =>
          name === "exec"
            ? (query: string, ...binds: unknown[]) => {
                const cursor = target.exec(query, ...binds);
                const all = cursor.toArray();
                spent[spent.length - 1] =
                  (spent.at(-1) ?? 0) + cursor.rowsWritten;
                return { toArray: () => all, one: () => all[0] };
              }
            : (Reflect.get(target, name) as unknown),
      });
      const act = { by: ACCOUNTS.person, now: 1 };
      c.storage.transactionSync(() => {
        GoalSql.set(sql, AGENT, WORDS, act);
        spent.length = 0;
        spent.push(0);
        GoalSql.set(sql, AGENT, WORDS, act);
        spent.push(0);
        const goal = GoalSql.claim(sql, AGENT, [], 2);
        spent.push(0);
        GoalSql.call(
          sql,
          AGENT,
          goal,
          { verdict: "done", reason: "r", evidence: [], overrules: null },
          act,
        );
      });
      return spent;
    });
    expect(rows).toEqual([2, 2, 2]);
  });

  it("keeps each act's whole request within its rows", async () => {
    // Every statement the object runs while one request is answered, as Cloudflare bills them.
    let cursors: { rowsRead: number; rowsWritten: number }[] = [];
    await runInDurableObject(stubOf("agent"), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const sql = instance.context?.sql ?? state.storage.sql;
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    const rowsOf = async (act: () => Promise<{ status: number }>) => {
      cursors = [];
      const { status } = await act();
      expect(status).toBeLessThan(300);
      return [
        cursors.reduce((n, c) => n + c.rowsRead, 0),
        cursors.reduce((n, c) => n + c.rowsWritten, 0),
      ] as const;
    };
    await set();
    const spent = {
      set: await rowsOf(() => set({ ...WORDS, sentence: "Keep it green" })),
      claim: await rowsOf(() => claim()),
      call: await rowsOf(() => judge("not_yet")),
    };
    await start(null);
    await moveTo("running");
    await turn(null);
    const waiting = { version: 2, as: "waiting", on: ["review"] };
    const asked = { ...waiting, on: ["message"], lookAt: Date.now() + 1e6 };
    const turns = {
      plain: await rowsOf(() => turn(null)),
      rest: await rowsOf(() => rest(waiting)),
      again: await rowsOf(() => rest(waiting)),
      look: await rowsOf(() => rest(asked)),
      relook: await rowsOf(() => rest({ ...asked, lookAt: asked.lookAt + 1 })),
      idle: await rowsOf(() => rest({ version: 2, as: "idle" })),
      takenUp: await rowsOf(async () => {
        await inAgent((c) => {
          GoalSql.setState(c.sql, AGENT, "idle", 1);
          c.sql.exec(
            "UPDATE Session SET activity = 'working', activitySince = 1, activityAt = 1",
          );
        });
        cursors = [];
        return await turn(null);
      }),
    };
    // The look itself, asleep: its line and its wake queued, within goal/look's own declaration.
    await set();
    const { goal } = (await turn(null)).body as { goal: { version: number } };
    const lookAt = Date.now() + 1e6;
    await rest({ ...asked, version: goal.version, lookAt });
    await moveTo("asleep");
    const session = (await live())?.id ?? "";
    const looked = await rowsOf(async () => {
      await inAgent((c) => {
        GoalOps.lookAgain(c, { type: "goal/look", session, at: lookAt });
      });
      return { status: 204 };
    });
    expect(looked).toEqual([6, 4]);
    // A plain turn reads the goal, the live session (whether its Remote Control link is live, #412) and
    // whether a step it was refused is asked about (#1004), and writes nothing: what it reads is the floor the
    // rest are counted from.
    const floor = turns.plain[0];
    const past = Object.fromEntries(
      Object.entries({ ...spent, ...turns }).map(([act, [read, written]]) => [
        act,
        [read - floor, written],
      ]),
    );
    // An act's own rows are two, and telling its home is one more, its event: the agent's compact
    // state is read from its sessions, not written (session-state/0001). A set and a call are audited
    // too (10), and a claim queues the word to whoever set the goal (2). Each answers with the goal, which says
    // whether the agent ever ran: its newest session, one read once it has any (githost#583). Each that tells its home reads the goal and
    // what its issue's repository was told of it (2), and writes only where that's news (githost#1131).
    expect(past).toEqual({
      set: [27, 13],
      claim: [15, 5],
      // And the word to the Inbox of the person who called it, queued (githost#895).
      call: [28, 15],
      plain: [0, 0],
      rest: [0, 1],
      again: [0, 0],
      // When to look again, queued, and the one before it taken back; and the rest it had, read so that its
      // home hears only when whom it asks changes (githost#653).
      look: [3, 3],
      relook: [5, 4],
      // Its state, its rest (the one before it read, as above, and once more for whether its person had just answered, #1067),
      // the look taken back, its home told, and the word to whoever set the goal.
      idle: [19, 8],
      // Its state, its home told, and once that it read the Not yet its session began with, which its home hears too,
      // so that whoever sent it back does (githost#1142).
      takenUp: [26, 4],
    });
  });

  it("tells a window whose session was replaced or ended that it was, and counts nothing for it (githost/githost#818)", async () => {
    await set();
    await start(null);
    const session = await inAgent((c) => {
      const live = SessionSql.selectLive(c.sql, AGENT);
      if (live === undefined) throw new Error("no session");
      return live.id;
    });
    const asWindow = async (live: unknown) =>
      await call("agent", "POST", "/goal/turn", {
        nudged: { usedTool: true },
        live,
      });
    const nudges = () =>
      inAgent(
        (c) =>
          c.sql
            .exec<{ n: number }>(
              "SELECT coalesce(sum(nudges), 0) AS n FROM GoalRest",
            )
            .one().n,
      );
    const left = {
      goal: null,
      moved: true,
      remoteControlLive: false,
      stepAsked: false,
      asked: [],
    };
    // A runner's session has no generation: a window is told it isn't the live one.
    expect((await asWindow(1)).body).toEqual(left);
    const live = await inAgent((c) => {
      MachineSql.upsertSessionMachine(
        c.sql,
        AGENT,
        {
          session,
          machineId: "m-1",
          name: "laptop",
          called: null,
          transcripts: "machine",
          askedId: ACCOUNTS.person,
        },
        false,
      );
      return MachineSql.makeLive(c.sql, AGENT, session, Date.now());
    });
    expect((await asWindow(live - 1)).body).toEqual(left);
    expect(await nudges()).toBe(0);
    expect((await asWindow(live)).body).toMatchObject({
      goal: { state: "working" },
      moved: false,
    });
    expect(await nudges()).toBe(1);
    // Ended from githost, with nothing in its place: nothing is live, so it isn't this window.
    await inAgent((c) =>
      c.sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = ? WHERE accountId = ? AND id = ?",
        Date.now(),
        AGENT,
        session,
      ),
    );
    expect((await asWindow(live)).body).toEqual(left);
    // An older plugin says no generation, and hears its goal as before.
    expect((await turn(null)).body).toMatchObject({ moved: false });
    expect((await asWindow("9")).status).toBe(422);
  });
});
