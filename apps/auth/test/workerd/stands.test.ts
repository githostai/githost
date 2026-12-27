// A start a person asked for waits for their computer however long that takes, and once it's back the computer's
// queue asks whether it's still wanted (githost#1156): what auth answers, and who hears.
import type * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as GoalSql from "../../src/goal/goal-sql.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as ModStartQueue from "../../src/session/mod-start-queue.ts";
import * as SessionClient from "../../src/session/session-client.ts";
import type * as Session from "../../src/session/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import * as Money from "./money.ts";
import {
  makeWorld,
  principalSeal,
  sentTo,
  SITE,
  serviceSeal,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const OWNER = ACCOUNTS.person;
const REPO = SITE;
const JOB = "j1";

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  for (const stub of [
    env.InboxDomain.getByName("i" + String(OWNER)),
    env.RunnerQueueDomain.getByName("rr1"),
    env.RepoDomain.getByName("r" + String(REPO)),
  ])
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAll();
    });
  await Money.inAccount(AGENT, (context) => {
    Money.given(context, 20_000_000);
  });
});

async function asOwner(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.status).toBeLessThan(300);
  return response.status === 204 ? null : await response.json();
}

const newest = async (): Promise<Session.View> =>
  (await asOwner("GET", "/session")) as Session.View;

/** mona starts it by hand on `goal`, and its job goes to the computer's queue. */
async function pressed(goal: Session.Goal | null): Promise<Session.View> {
  await asOwner("POST", "/session", {
    runner: null,
    goal,
    message: "Tonight, please.",
    fresh: false,
    resume: true,
  });
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
  return await newest();
}

/** `by` assigns it the issue. */
async function assigned(
  by: Inbound.AssignStartMessage["by"],
): Promise<Session.View> {
  await ModStartQueue.assignStartOne(env, {
    kind: "assign-start",
    key: "a" + String(REPO) + ".12",
    agentId: AGENT,
    repo: { repoId: REPO, tenantId: OWNER, name: "mona/site" },
    issue: 7,
    pull: false,
    by,
    byOwner: null,
    at: Date.now(),
  });
  await runDurableObjectAlarm(env.AccountDomain.getByName("a" + String(AGENT)));
  return await newest();
}

const MONA = { id: OWNER, kind: "user", login: "mona" } as const;

async function toQueue(path: string): Promise<unknown[]> {
  return (await sentTo(env.RunnerQueueDomain, "rr1"))
    .filter((s) => s.method === "POST" && s.path === path)
    .map((s) => s.body);
}

/** The issue as its repository has it, each time it's asked. */
async function issueIs(
  issue: { stands: boolean; open: boolean; closedAt: number | null },
  status = 200,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(REPO)),
    async (_instance, state) => {
      const answer = { status, body: issue };
      await state.storage.put("answers:GET /issues/7/still-assigned", [
        answer,
        answer,
      ]);
    },
  );
}
const OPEN = { stands: true, open: true, closedAt: null };

/** The computer is back, and its queue asks: what it's answered. */
async function asked(session: string): Promise<unknown> {
  await SessionClient.runnerStands(
    {
      AccountDomain: env.AccountDomain,
      token: await serviceSeal("auth", "runner-queue/moved", { for: AGENT }),
    },
    { accountId: AGENT },
    {
      kind: "runner/stands",
      agentId: AGENT,
      runner: "r1",
      name: "laptop",
      job: JOB,
      session,
    },
  );
  return (await toQueue("/jobs/" + JOB + "/stands")).at(-1);
}

async function told(): Promise<string[]> {
  return (await sentTo(env.InboxDomain, "i" + String(OWNER)))
    .filter((s) => s.path === "/deliver")
    .map(
      (s) =>
        (s.body as { readonly subject: { readonly title: string } }).subject
          .title,
    );
}

describe("a start that waits for its person's computer", () => {
  it("is one a person asked for: by hand, or by assigning an issue", async () => {
    await pressed({ text: "Keep the tide tables right" });
    expect(await toQueue("/jobs")).toMatchObject([
      { spec: { kind: "start", lasts: true } },
    ]);
  });

  it("an assignment by a person waits so", async () => {
    await assigned(MONA);
    expect(await toQueue("/jobs")).toMatchObject([
      { spec: { kind: "start", lasts: true } },
    ]);
  });

  it("is still wanted while nothing changed, and nobody is told anything", async () => {
    const { id } = await pressed({ text: "Keep the tide tables right" });
    expect(await asked(id)).toEqual({ stands: true });
    expect(await told()).toEqual([]);
  });

  it("isn't wanted once its goal's issue was closed, and whoever asked hears so once", async () => {
    const { id, startedAt } = await assigned(MONA);
    await issueIs({ stands: false, open: false, closedAt: startedAt + 1 });
    const no = {
      stands: false,
      why: "its issue was closed while it waited",
    };
    expect(await asked(id)).toEqual(no);
    // The queue asks again where it didn't hear: the same answer, under the same event, which an Inbox takes once.
    expect(await asked(id)).toEqual(no);
    const events = (await sentTo(env.InboxDomain, "i" + String(OWNER)))
      .filter((s) => s.path === "/deliver")
      .map((s) => (s.body as { readonly event: string }).event);
    expect(new Set(events).size).toBe(1);
    expect((await told())[0]).toMatch(
      / wasn't started on laptop: its issue was closed while it waited$/,
    );
  });

  it("is wanted on an issue that was closed already when they started it on it", async () => {
    const { id, startedAt } = await pressed({ repo: "mona/site", number: 7 });
    await issueIs({ stands: false, open: false, closedAt: startedAt - 1 });
    expect(await asked(id)).toEqual({ stands: true });
  });

  it("an assignment isn't once the issue is somebody else's, where a start by hand on it still is", async () => {
    const { id } = await assigned(MONA);
    await issueIs({ ...OPEN, stands: false });
    expect(await asked(id)).toEqual({
      stands: false,
      why: "its issue was given to somebody else while it waited",
    });
  });

  it("a start by hand on an issue assigned to nobody is still wanted while it's open", async () => {
    const { id } = await pressed({ repo: "mona/site", number: 7 });
    await issueIs({ ...OPEN, stands: false });
    expect(await asked(id)).toEqual({ stands: true });
  });

  it("isn't where its issue or its repository has gone, and is asked again where the repository can't be asked", async () => {
    const { id } = await pressed({ repo: "mona/site", number: 7 });
    await issueIs({ ...OPEN }, 503);
    await expect(asked(id)).rejects.toThrow();
    expect(await toQueue("/jobs/" + JOB + "/stands")).toEqual([]);
    await issueIs({ ...OPEN }, 404);
    expect(await asked(id)).toEqual({
      stands: false,
      why: "its issue isn't there any more",
    });
  });

  it("isn't once its goal was marked done or taken off", async () => {
    const { id } = await pressed({ text: "Keep the tide tables right" });
    const to = (state: "done" | "cleared"): Promise<unknown> =>
      Money.inAccount(AGENT, ({ sql }) =>
        sql
          .exec(
            "UPDATE Goal SET state = ?, stateAt = ? RETURNING accountId",
            state,
            Date.now() + 1_000,
          )
          .toArray(),
      );
    await to("done");
    expect(await asked(id)).toEqual({
      stands: false,
      why: "its goal was marked done while it waited",
    });
    await to("cleared");
    expect(await asked(id)).toEqual({
      stands: false,
      why: "its goal was taken off while it waited",
    });
  });

  it("goes by the goal it has now, not the one it was started on", async () => {
    const { id } = await assigned(MONA);
    await Money.inAccount(AGENT, ({ sql }) =>
      GoalSql.set(
        sql,
        AGENT,
        { sentence: "Answer the harbor master", body: "", issue: null },
        { by: OWNER, now: Date.now() },
      ),
    );
    expect(await asked(id)).toEqual({ stands: true });
  });

  it("isn't once whoever asked may not start it: it's somebody else's now", async () => {
    const { id } = await pressed(null);
    await Money.inAccount(AGENT, ({ sql }) =>
      sql
        .exec(
          "UPDATE Session SET startedBy = ? WHERE id = ? RETURNING id",
          ACCOUNTS.stranger,
          id,
        )
        .toArray(),
    );
    expect(await asked(id)).toEqual({
      stands: false,
      why: "whoever asked for it can't start it any more",
    });
  });

  it("ends one whose session is over here, and tells nobody", async () => {
    expect(await asked("gone")).toEqual({
      stands: false,
      why: "its session had ended already",
    });
    expect(await told()).toEqual([]);
  });

  it("costs the agent's Account no more rows than its route declares", async () => {
    const { id, startedAt } = await assigned(MONA);
    await issueIs({ stands: false, open: false, closedAt: startedAt + 1 });
    type Cursor = ReturnType<Account.Context["sql"]["exec"]>;
    const cursors: Cursor[] = [];
    await Money.inAccount(AGENT, ({ sql }) => {
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]): Cursor => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    await asked(id);
    const spent = {
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    };
    expect(spent.read).toBeGreaterThan(0);
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.path === "/session/stands",
    )?.rows;
    expect(spent.read).toBeLessThanOrEqual(declared?.read ?? 0);
    expect(spent.written).toBeLessThanOrEqual(declared?.written ?? 0);
  });
});
