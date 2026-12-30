// What an agent's page reads of its Account in one call (GET /page): for each kind of caller, every
// part is exactly what its own route answers them, or the status it refuses them with, and one part
// refused leaves the others. Who the caller is to the agent is asked of the organization's Tenant once.
import type { Given } from "@githost/lib/agent-roles";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type * as Agents from "../../src/agents/agents.ts";
import type * as Page from "../../src/page/page.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  namesRepo,
  principalSeal,
  sentTo,
  setMembers,
} from "./replay.ts";

/** What its organization's person gives each. */
const GIVEN: Given = { role: "write", repos: "all" };

/** Each part, and the route whose answer it is. */
const PARTS = {
  account: "/",
  tree: "/tree",
  starts: "/starts",
  goal: "/goal",
  sessions: "/session/list?limit=10",
  budget: "/budget?limit=1",
  machines: "/machine-choices",
  apps: "/session/apps",
  tokens: "/tokens",
} as const satisfies Record<Exclude<keyof Page.View, "may">, string>;

interface Agent {
  readonly id: number;
  readonly token: string;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Response> {
  return await env.AccountDomain.getByName(
    Account.objectName({ accountId: id }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

/** The organization's repository, whose issue the goals here are on. */
const SECRET = "octo-org/secret";

/** The organization's person makes an agent of it. */
async function ofOrg(name: string): Promise<Agent> {
  const response = await send(
    ACCOUNTS.org,
    await principalSeal("person", "session"),
    "POST",
    "/agents",
    { name, displayName: null, budget: null, given: GIVEN },
  );
  expect(response.status).toBe(201);
  const made = await response.json<Agents.Created>();
  return { id: made.agent.accountId, token: made.token.token };
}

async function sealOf(agent: Agent): Promise<string> {
  const response = await send(agent.id, agent.token, "POST", "/verify", {
    aud: ["repo", "auth"],
    rid: "t",
    meter: null,
  });
  return (await response.json<{ readonly seal: string }>()).seal;
}

async function pageOf(
  id: number,
  seal: string,
  query = "?sessions=10&ledger=1&tokens=1",
): Promise<Page.View> {
  const response = await send(id, seal, "GET", "/page" + query);
  expect(response.status).toBe(200);
  return response.json<Page.View>();
}

/** The same parts, each from its own route. */
async function apart(
  id: number,
  seal: string,
): Promise<Record<string, unknown>> {
  const parts: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(PARTS)) {
    const response = await send(id, seal, "GET", path);
    const body = await response.json();
    parts[name] = response.ok ? { value: body } : { refused: response.status };
  }
  return parts;
}

const refusedOf = (page: Omit<Page.View, "may">): string[] =>
  Object.entries(page).flatMap(([name, part]: [string, unknown]) =>
    typeof part === "object" && part !== null && "refused" in part
      ? [name]
      : [],
  );

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
  await namesRepo("org", 903, "secret");
});

describe("GET /page", () => {
  it("answers each part as its own route does, to everyone who may ask", async () => {
    const agent = await ofOrg("worker");
    const sibling = await ofOrg("sibling");
    // Whether someone is an administrator is asked of their own account.
    expect((await construct("stranger")).status).toBe(201);
    const callers: readonly (readonly [string, string, readonly string[]])[] = [
      [
        "its organization's owner",
        await principalSeal("person", "session"),
        [],
      ],
      // Its machine is a person's to open, and so is what it has listening.
      // Which of its computers' transcripts go where is a person's: the one whose computer it is.
      ["itself", await sealOf(agent), ["machines", "apps"]],
      // Its organization's: the goal's sentence, as its status on the organization's Agents tab.
      [
        "an agent beside it",
        await sealOf(sibling),
        ["starts", "sessions", "budget", "machines", "apps", "tokens"],
      ],
      [
        "an administrator",
        await principalSeal("admin", "session"),
        ["goal", "sessions", "budget", "machines", "apps"],
      ],
      [
        "a stranger",
        await principalSeal("stranger", "session"),
        ["starts", "goal", "sessions", "budget", "machines", "apps", "tokens"],
      ],
    ];
    for (const [who, seal, refused] of callers) {
      const { may: _may, ...page } = await pageOf(agent.id, seal);
      expect(page, who).toEqual(await apart(agent.id, seal));
      expect(refusedOf(page), who).toEqual(refused);
    }
  });

  it("gives the goal's sentence to anyone in the agent's organization, and its brief only to those who answer for it", async () => {
    const agent = await ofOrg("worker");
    const sibling = await ofOrg("sibling");
    expect((await construct("stranger")).status).toBe(201);
    const owner = await principalSeal("person", "session");
    const set = await send(agent.id, owner, "PUT", "/goal", {
      goal: {
        sentence: "Ship the agents page",
        body: "The brief.",
        issue: { repository: SECRET, number: 3 },
      },
    });
    expect(set.status, await set.text()).toBeLessThan(300);
    const goalOf = async (seal: string): Promise<unknown> => {
      const response = await send(agent.id, seal, "GET", "/goal");
      return response.ok ? await response.json() : response.status;
    };
    expect(await goalOf(owner)).toMatchObject({
      goal: {
        sentence: "Ship the agents page",
        body: "The brief.",
        issue: { number: 3 },
      },
    });
    // One of its organization's agents: the sentence alone; nothing about a repository it may not read.
    const beside = await sealOf(sibling);
    expect(await goalOf(beside)).toMatchObject({
      goal: {
        sentence: "Ship the agents page",
        body: null,
        issue: null,
        claim: null,
      },
      lastCall: null,
      met: null,
      mayCall: false,
    });
    expect((await pageOf(agent.id, beside)).goal).toMatchObject({
      value: { goal: { sentence: "Ship the agents page", body: null } },
    });
    // Met, its words go on only to those who read it whole: a colleague isn't told what was met.
    const met = await send(agent.id, owner, "POST", "/goal/calls", {
      verdict: "done",
      reason: "It's up.",
    });
    expect(met.status, await met.text()).toBe(201);
    expect(await goalOf(owner)).toMatchObject({
      goal: null,
      lastCall: { verdict: "done" },
      met: { sentence: "Ship the agents page", issue: { number: 3 } },
      asked: { sentence: "Ship the agents page", ended: "done" },
    });
    // An administrator may clear it, and may not read it: clearing one already met doesn't say its words.
    const admin = await principalSeal("admin", "session");
    expect(await goalOf(admin)).toBe(404);
    const cleared = await send(agent.id, admin, "PUT", "/goal", { goal: null });
    expect(cleared.status).toBeLessThan(300);
    expect(await cleared.json()).toMatchObject({ goal: null, met: null });
    const nothing = { goal: null, lastCall: null, met: null, rest: null };
    expect(await goalOf(beside)).toMatchObject(nothing);
    expect((await pageOf(agent.id, beside)).goal).toMatchObject({
      value: nothing,
    });
    // Anyone else, and the agent beside it once its person has left the organization: nothing.
    expect(await goalOf(await principalSeal("stranger", "session"))).toBe(404);
    await setMembers("org", [], []);
    expect(await goalOf(beside)).toBe(404);
  });

  it("says what somebody asked of it to them while they answer for it, and not once they're a colleague (githost#1130)", async () => {
    const agent = await ofOrg("worker");
    // A site administrator may set any agent's goal, and owns its organization for now, which lets them read it whole.
    await setMembers("org", ["person", "admin"], ["person", "admin"]);
    const asker = await principalSeal("admin", "session");
    const done = { verdict: "done", reason: "It's up." };
    for (const sentence of ["Draw the agents page", "Ship the agents page"]) {
      const goal = { sentence, body: "", issue: null };
      const set = await send(agent.id, asker, "PUT", "/goal", { goal });
      expect(set.status, await set.text()).toBeLessThan(300);
      const met = await send(agent.id, asker, "POST", "/goal/calls", done);
      expect(met.status, await met.text()).toBe(201);
    }
    const read = async (): Promise<unknown> =>
      await (await send(agent.id, asker, "GET", "/goal")).json();
    expect(await read()).toMatchObject({
      asked: { sentence: "Ship the agents page", ended: "done" },
      askedBefore: [{ sentence: "Draw the agents page", ended: "done" }],
    });
    await setMembers("org", ["person"], ["person", "admin"]);
    expect(await read()).toMatchObject({
      lastCall: null,
      asked: null,
      askedBefore: [],
    });
  });

  it("gives a colleague no issue's reference in the sentence: none for an issue alone, the words after it otherwise", async () => {
    const agent = await ofOrg("worker");
    const sibling = await ofOrg("sibling");
    const owner = await principalSeal("person", "session");
    const beside = await sealOf(sibling);
    const issue = { repository: SECRET, number: 3 };
    const sentenceFor = async (sentence: string): Promise<unknown> => {
      const set = await send(agent.id, owner, "PUT", "/goal", {
        goal: { sentence, body: "", issue },
      });
      expect(set.status, await set.text()).toBeLessThan(300);
      const read = await send(agent.id, beside, "GET", "/goal");
      expect(read.status).toBe(200);
      const { goal } = await read.json<{ goal: { sentence: unknown } }>();
      return goal.sentence;
    };
    // Set as the issue alone, as assigning it does (a session's goal of {repo, number} says its key).
    expect(await sentenceFor(SECRET + "#3")).toBeNull();
    expect(await sentenceFor("Octo-Org/Secret#3 — ")).toBeNull();
    expect(await sentenceFor(SECRET + "#3: fix the build")).toBe(
      "fix the build",
    );
    // Another issue's number, a mention further in, and the owner's own words: as written.
    expect(await sentenceFor("octo-org/secret#34 first")).toBe(
      "octo-org/secret#34 first",
    );
    expect(await sentenceFor("Fix octo-org/secret#3 today")).toBe(
      "Fix octo-org/secret#3 today",
    );
    expect(await sentenceFor("Fix the build")).toBe("Fix the build");
    // Whoever reads the issue reads the sentence as set.
    const whole = await send(agent.id, owner, "GET", "/goal");
    expect(await whole.json()).toMatchObject({
      goal: { sentence: "Fix the build", issue },
    });
    expect((await pageOf(agent.id, beside)).goal).toMatchObject({
      value: { goal: { sentence: "Fix the build", issue: null } },
    });
  });

  it("asks the organization who the caller is once, not once a part", async () => {
    const agent = await ofOrg("worker");
    const asks = async () =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org))).filter(
        (s) => s.path === "/reach/members/which",
      ).length;
    const seal = await principalSeal("person", "session");
    const before = await asks();
    await pageOf(agent.id, seal);
    const once = await asks();
    // Who they are, and whether who made the agent is still there.
    expect(once - before).toBe(2);
    await apart(agent.id, seal);
    expect((await asks()) - once).toBeGreaterThan(2);
  });

  it("asks again at the next read: someone who left reads nothing more", async () => {
    const agent = await ofOrg("worker");
    const seal = await principalSeal("person", "session");
    expect(refusedOf(await pageOf(agent.id, seal))).toEqual([]);
    await setMembers("org", [], []);
    expect(refusedOf(await pageOf(agent.id, seal))).toEqual([
      "starts",
      "goal",
      "sessions",
      "budget",
      "machines",
      "apps",
      "tokens",
    ]);
  });

  it("leaves the tokens out unless asked, and is refused whole for a person's account or a page past its limit", async () => {
    expect((await construct("agent")).status).toBe(201);
    const seal = await principalSeal("person", "session");
    expect((await pageOf(ACCOUNTS.agent, seal, "")).tokens).toBeNull();
    expect((await send(ACCOUNTS.person, seal, "GET", "/page")).status).toBe(
      404,
    );
    expect(
      (await send(ACCOUNTS.agent, seal, "GET", "/page?sessions=100000")).status,
    ).toBe(422);
  });

  it("says what each caller may do to the agent, by each act's own check", async () => {
    const agent = await ofOrg("worker");
    const sibling = await ofOrg("sibling");
    expect((await construct("stranger")).status).toBe(201);
    const all = {
      goal: true,
      bio: true,
      start: true,
      wake: true,
      stop: true,
      fund: true,
      give: false,
      revoke: true,
      restore: true,
      startAsAdmin: false,
      revokeAsAdmin: false,
      restoreAsAdmin: false,
      retire: true,
      adopt: true,
      manages: true,
      startSwitch: true,
    };
    const none = {
      goal: false,
      bio: false,
      start: false,
      wake: false,
      stop: false,
      fund: false,
      give: false,
      revoke: false,
      restore: false,
      startAsAdmin: false,
      revokeAsAdmin: false,
      restoreAsAdmin: false,
      retire: false,
      adopt: false,
      manages: false,
      startSwitch: false,
    };
    const callers: readonly (readonly [string, string, Page.May])[] = [
      [
        "its organization's owner",
        await principalSeal("person", "session"),
        all,
      ],
      // It says what it's for, and does none of the rest to itself.
      ["itself", await sealOf(agent), { ...none, bio: true }],
      ["an agent beside it", await sealOf(sibling), none],
      // An administrator stops and revokes any agent, and what it may do stays its owner's to choose.
      [
        "an administrator",
        await principalSeal("admin", "session"),
        // Revoking and restoring it are an administrator's, so its page asks them why (githost#766).
        {
          ...all,
          startAsAdmin: true,
          revokeAsAdmin: true,
          restoreAsAdmin: true,
          adopt: false,
          manages: false,
          startSwitch: false,
        },
      ],
      ["a stranger", await principalSeal("stranger", "session"), none],
    ];
    for (const [who, seal, may] of callers)
      expect((await pageOf(agent.id, seal)).may, who).toEqual(may);
    // As the act itself answers: refused where it says no, done where it says yes.
    const stop = async (seal: string) =>
      (await send(agent.id, seal, "PUT", "/stop", { why: "a test" })).status;
    expect(await stop(await sealOf(sibling))).toBe(404);
    expect(await stop(await principalSeal("person", "session"))).toBeLessThan(
      300,
    );
    // Revoked by an administrator, only an administrator may restore it: its owner no longer.
    const admin = await principalSeal("admin", "session");
    expect(
      (await send(agent.id, admin, "POST", "/revoke", null)).status,
    ).toBeLessThan(300);
    const owner = await principalSeal("person", "session");
    expect((await pageOf(agent.id, owner)).may.restore).toBe(false);
    expect((await pageOf(agent.id, admin)).may.restore).toBe(true);
  });

  it("has what was used besides model calls beside the budget, and the budget alone where that can't be asked", async () => {
    const agent = await ofOrg("worker");
    const owner = await principalSeal("person", "session");
    const home = env.TenantDomain.getByName("t" + String(ACCOUNTS.org));
    const says = (time: unknown): Promise<void> =>
      runInDurableObject(home, (_, state) => state.storage.put("time", time));
    const timeOf = async () => {
      const { budget } = await pageOf(agent.id, owner);
      if (!("value" in budget)) throw new Error("the budget was refused");
      expect(budget.value.state).toMatchObject({ spent: 0 });
      return budget.value.time;
    };
    const used = {
      machineMs: 9 * 3_600_000,
      ciSeconds: 2520,
      own: { machineMs: 3_600_000, ciSeconds: 60 },
    };
    // Counting began before the agent was made: it's all counted.
    await says({ ...used, countedSince: 1 });
    expect(await timeOf()).toEqual({ ...used, since: null });
    // It began after: what came before is missing, and the page can say so.
    const later = Date.now() + 60_000;
    await says({ ...used, countedSince: later });
    expect(await timeOf()).toEqual({ ...used, since: later });
    // What the agents below it spent comes with it, for the days the page asks about.
    const below = { microUsd: 58_000_000, since: null };
    await says({ ...used, countedSince: null, below });
    const res = await send(
      agent.id,
      owner,
      "GET",
      "/page?spent_since=1766448000000",
    );
    expect(await res.json()).toMatchObject({ budget: { value: { below } } });
    expect(
      await runInDurableObject(home, (_, state) =>
        state.storage.get("timeAsked"),
      ),
    ).toBe("?over=budget&spent_since=1766448000000");
    // Not known isn't none.
    await says("away");
    expect(await timeOf()).toBeUndefined();
  });
});
