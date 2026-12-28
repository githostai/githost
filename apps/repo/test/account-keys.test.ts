// The keys a person or an organization keeps for their agents (githost/githost#757), end to end in the Workers runtime:
// saved and given at their own Tenant, asked about by the engine before each request, and refused at the next one
// however an agent stops having it. Every key here is made up.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Route } from "@githost/lib/route-table";
import * as KeysClient from "../src/keys/keys-client.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import * as Keys from "../src/keys/keys.ts";
import { KEYS_ROUTES } from "../src/keys/keys-routes.ts";
import { OBJECT_ROWS } from "../src/routes.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import type * as AccountKeys from "../src/tenant/account-keys/account-keys.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { addAccount } from "./directory.ts";
import {
  actorFor,
  asOwner,
  asPerson,
  BEARER,
  call,
  fromAuth,
  HOST,
  makeAgent,
  makeRepo,
  ok,
  openInbox,
  ORG,
  OWNER,
  person,
  readyFor,
  waitsFor,
  save as saveInRepo,
  give as giveInRepo,
  sealOf,
  sendKeys,
  setUp,
  stands,
  tell,
  tenantOf,
  transfer,
  VALUE,
  versions,
  WHERE,
  WRITER,
  type Agent,
  type Answered,
} from "./keys-world.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

beforeAll(setUp);

const keysAt = (accountId: number) =>
  env.KeysDomain.getByName("a" + String(accountId)) as never;

/** A call to `account`'s own Tenant, by the person who owns it unless said. */
const at = async <T>(
  account: number,
  method: string,
  path: string,
  body?: unknown,
  who: Principal = person(OWNER),
): Promise<Answered<T>> =>
  call<T>(
    tenantOf(account),
    await sealOf(who),
    method,
    "/account-keys" + path,
    body,
  );

/** An agent on its own token. */
const asAgent = (agent: Agent): Principal => ({
  ...person(agent.id, {
    kind: "token",
    id: "at-" + String(agent.id),
    expiresAt: null,
  }),
  kind: "agent",
  owner: agent.ownerId,
  chain: agent.chain,
  grantVersion: versions.get(agent.id) ?? 0,
});

let saved = 0;
const save = (
  account: number,
  part: {
    readonly name?: string;
    readonly agents?: readonly Agent[];
    readonly repoIds?: readonly number[];
    readonly reposUntil?: number;
  } = {},
): Promise<Answered<AccountKeys.View>> =>
  at(account, "POST", "", {
    name: part.name ?? "SAVED_" + String(saved++),
    value: VALUE,
    where: WHERE,
    agents: (part.agents ?? []).map((a) => ({
      agentId: a.id,
      ownerId: a.ownerId,
    })),
    repoIds: part.repoIds ?? [],
    ...(part.reposUntil === undefined ? {} : { reposUntil: part.reposUntil }),
  });

type Key = Pick<AccountKeys.View, "id" | "number" | "name">;

const usersPath = (key: Key, agent: Agent): string =>
  "/" + String(key.number) + "/agents/" + String(agent.id);
const reposPath = (key: Key, repoId: number): string =>
  "/" + String(key.number) + "/repositories/" + String(repoId);

const engineFor = (agent: Agent): Promise<string> =>
  testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });

/** The engine's question for one request of the agent's, working in `repoId`. */
async function use(
  account: number,
  key: Key,
  agent: Agent,
  repoId: number | null = null,
): Promise<Keys.UseVerdict> {
  const { answers } = await ok(
    call<Keys.UseAnswer>(
      keysAt(account),
      await engineFor(agent),
      "POST",
      "/use",
      {
        uses: [
          {
            key: key.id,
            host: HOST,
            method: "PUT",
            path: "/sites/maps",
            headers: [BEARER],
          },
        ],
        repoId,
        homeId: agent.ownerId,
      },
    ),
  );
  const [answer] = answers;
  if (answer === undefined) throw new Error("one answer for one use");
  return answer;
}

/** What the engine is told of as the agent starts, by name. */
const held = async (
  account: number,
  agent: Agent,
  repoId: number | null = null,
  among: readonly number[] = [],
): Promise<Keys.HeldAnswer> =>
  ok(
    call<Keys.HeldAnswer>(
      keysAt(account),
      await engineFor(agent),
      "GET",
      "/held?homeId=" +
        String(agent.ownerId) +
        (repoId === null ? "" : "&repoId=" + String(repoId)) +
        (among.length === 0 ? "" : "&among=" + among.join(",")),
    ),
  );

/** The object's alarm, run until it sets no other: the log's copies and the agents' homes, told. */
async function sendAll(account: number): Promise<void> {
  for (let i = 0; i < 2_000; i++)
    if (!(await runDurableObjectAlarm(keysAt(account)))) return;
  throw new Error("the keys object's alarm never rests");
}

/** When every ask still to be told is next tried, set by hand; `at` in SQL, of its row. */
const triedNext = (account: number, at: string): Promise<unknown> =>
  runInDurableObject(keysAt(account), (_: unknown, state: DurableObjectState) =>
    state.storage.sql.exec("UPDATE keys_asks_over SET tell_at = " + at),
  );

/** One alarm of the object's, as if every wait had passed: the fewest tries first, as they'd come due. */
async function tellAgain(account: number): Promise<void> {
  await triedNext(account, "tell_tries");
  await runDurableObjectAlarm(keysAt(account));
}

const yes = { may: true };
const no = { may: false };

describe("a person's key", () => {
  it("is saved and given in one write, says who has it as stored, and is theirs alone to use", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const other = await makeAgent(repoId);
    const { status, body: key } = await save(OWNER, { agents: [agent] });
    expect(status).toBe(201);
    expect(key.id).toBe("a" + String(OWNER) + "." + String(key.number));
    expect(key.users).toMatchObject([
      { agentId: agent.id, stopped: false, instead: [], mayPassOn: true },
    ]);
    expect(JSON.stringify(key)).not.toContain(VALUE);
    expect(await use(OWNER, key, agent)).toMatchObject(yes);
    expect(await use(OWNER, key, other)).toMatchObject(no);
    expect((await held(OWNER, agent)).keys.map((k) => k.name)).toContain(
      key.name,
    );
    expect((await held(OWNER, other)).keys).toEqual([]);
  });

  it("is found by its name too, in any case, and changed by it as it stands now", async () => {
    const agent = await makeAgent(await makeRepo());
    const name = "BY_NAME_" + String(saved++);
    const { body: key } = await save(OWNER, { name });
    const path = "/" + name.toLowerCase();
    const seen = await ok(at<AccountKeys.View>(OWNER, "GET", path));
    expect(seen.number).toBe(key.number);
    for (const about of ["Once", "Twice"])
      expect(
        await ok(at<AccountKeys.View>(OWNER, "PUT", path, { about })),
      ).toMatchObject({ about });
    // By its number it's the one that was seen, so the caller says which.
    const number = "/" + String(key.number);
    expect((await at(OWNER, "PUT", number, { about: "No" })).status).toBe(422);
    const stale = { about: "No", version: 1 };
    expect((await at(OWNER, "PUT", path, stale)).status).toBe(409);
    await ok(
      at(OWNER, "PUT", path + "/agents/" + String(agent.id), {
        ownerId: OWNER,
      }),
    );
    expect(await use(OWNER, key, agent)).toMatchObject(yes);
    await ok(at(OWNER, "DELETE", path + "/agents/" + String(agent.id)));
    expect(await use(OWNER, key, agent)).toMatchObject(no);
    await ok(at(OWNER, "GET", path + "/uses"));
    await ok(at(OWNER, "DELETE", path));
    expect((await at(OWNER, "GET", path)).status).toBe(404);
  });

  it("is among the keys its agent has, for its owner to take away", async () => {
    const agent = await makeAgent(await makeRepo(ORG), { ownerId: ORG });
    const { body: key } = await save(ORG, { agents: [agent] });
    await sendAll(ORG);
    const usesOf = async () =>
      ok(
        call<Reach.AgentKeyUses>(
          tenantOf(ORG),
          await sealOf(person(OWNER)),
          "GET",
          "/reach/agent-keys/" + String(agent.id) + "/uses",
        ),
      );
    expect(await usesOf()).toMatchObject({
      accounts: [
        {
          accountId: ORG,
          mayTakeAway: true,
          keys: [{ number: key.number, name: key.name, lastUsedAt: null }],
        },
      ],
      moreAccounts: false,
      repos: [],
      next: null,
    });
    await ok(at(ORG, "DELETE", usersPath(key, agent)));
    expect((await usesOf()).accounts).toEqual([]);
    // Four accounts are asked, and a fifth is said rather than left out.
    const noted = (others: readonly number[]) =>
      runInDurableObject(
        tenantOf(ORG),
        (_: unknown, state: DurableObjectState) => {
          for (const id of others)
            state.storage.sql.exec(
              "INSERT INTO agent_key_accounts (agent_id, account_id) VALUES (?, ?)",
              agent.id,
              id,
            );
        },
      );
    await noted([910_001, 910_002, 910_003]);
    expect((await usesOf()).moreAccounts).toBe(false);
    await noted([910_004]);
    expect((await usesOf()).moreAccounts).toBe(true);
  });

  it("given to a repository, is said of an agent that may write there, to those who may read its page", async () => {
    const [here, there] = [await makeRepo(ORG), await makeRepo(ORG)];
    const agent = await makeAgent(here, { ownerId: ORG });
    const elsewhere = await makeAgent(there, { ownerId: ORG });
    const { body: key } = await save(ORG, { repoIds: [here] });
    const throughOf = async (of: Agent, as = person(OWNER), after = "") =>
      call<Reach.AgentKeyUses>(
        tenantOf(ORG),
        await sealOf(as),
        "GET",
        "/reach/agent-keys/" + String(of.id) + "/uses" + after,
      );
    const { through } = await ok(throughOf(agent));
    expect(through?.keys).toMatchObject([
      { number: key.number, name: key.name, at: [{ until: null }] },
    ]);
    // By the name a person would write, in one repository alone.
    expect(through?.keys[0]?.at.map((r) => r.fullName)).toEqual([
      expect.stringMatching(/^[^/]+\/[^/]+$/),
    ]);
    expect(through).toMatchObject({ more: false, mayTakeAway: true });
    // It writes in another repository, which was given nothing.
    expect((await ok(throughOf(elsewhere))).through?.keys).toEqual([]);
    // Once, on the first page; and nobody else is told.
    expect(
      (await ok(throughOf(agent, person(OWNER), "?after=1"))).through,
    ).toBe(null);
    expect((await throughOf(agent, person(WRITER))).status).toBe(404);
    // Given to it by name as well, it has it everywhere: said once.
    await ok(at(ORG, "PUT", usersPath(key, agent), { ownerId: ORG }));
    await sendAll(ORG);
    // Where the organization's keys can't say what they gave repositories, as during a deploy, the rest still comes.
    const old = vi
      .spyOn(KeysClient, "givenRepos")
      .mockRejectedValue(
        new HttpError({ status: 404, type: "not-found", message: "No route" }),
      );
    onTestFinished(() => {
      old.mockRestore();
    });
    const partly = await ok(throughOf(agent));
    old.mockRestore();
    expect(partly.through).toBe(null);
    expect(partly.accounts[0]?.keys).toMatchObject([{ number: key.number }]);
    const both = await ok(throughOf(agent));
    expect(both.accounts[0]?.keys).toMatchObject([{ number: key.number }]);
    expect(both.through?.keys).toEqual([]);
    await ok(at(ORG, "DELETE", usersPath(key, agent)));
    expect((await ok(throughOf(agent))).through?.keys).toHaveLength(1);
    // Taken away from the repository, it's the agent's no more.
    await ok(at(ORG, "DELETE", reposPath(key, here)));
    expect((await ok(throughOf(agent))).through?.keys).toEqual([]);
  });

  it("saved for nobody says so", async () => {
    const { body: key } = await save(OWNER);
    expect(key).toMatchObject({ users: [], repositories: [] });
    const { keys } = await ok(at<AccountKeys.Answer>(OWNER, "GET", ""));
    expect(keys.find((k) => k.number === key.number)).toMatchObject({
      userCount: 0,
      users: [],
    });
  });

  it("isn't saved at all when one of its agents can't have it, and every one that can't is named", async () => {
    const repoId = await makeRepo();
    const good = await makeAgent(repoId);
    const cut = await makeAgent(repoId, { state: "ended" });
    const unknown: Agent = { id: 2 ** 41, ownerId: OWNER, chain: [OWNER] };
    const name = "REFUSED_" + String(saved++);
    const { status, body } = await save(OWNER, {
      name,
      agents: [good, cut, unknown],
    });
    expect(status).toBe(422);
    const errors: unknown = Reflect.get(Object(body), "errors");
    expect(errors).toMatchObject([
      { field: "agents." + String(cut.id) },
      { field: "agents." + String(unknown.id) },
    ]);
    const { keys } = await ok(at<AccountKeys.Answer>(OWNER, "GET", ""));
    expect(keys.map((k) => k.name)).not.toContain(name);
  });

  it("is taken back at the next request: from an agent, with the key, or as the agent is stopped", async () => {
    const repoId = await makeRepo();
    const [a, b, c] = [
      await makeAgent(repoId),
      await makeAgent(repoId),
      await makeAgent(repoId),
    ];
    const { body: key } = await save(OWNER, { agents: [a, b, c] });
    for (const agent of [a, b, c])
      expect(await use(OWNER, key, agent)).toMatchObject(yes);
    await ok(at(OWNER, "DELETE", usersPath(key, a)));
    expect(await use(OWNER, key, a)).toMatchObject(no);
    await stands(b, "ended");
    expect(await use(OWNER, key, b)).toMatchObject(no);
    expect(await use(OWNER, key, c)).toMatchObject(yes);
    await ok(at(OWNER, "DELETE", "/" + String(key.number)));
    expect(await use(OWNER, key, c)).toMatchObject(no);
  });

  it("is taken from everyone at once, passed on or not, stays saved, and can be given again", async () => {
    const repoId = await makeRepo(ORG);
    const lead = await makeAgent(repoId, { ownerId: ORG });
    const helper = await makeAgent(repoId, { ownerId: ORG, maker: lead });
    const writer = await makeAgent(repoId, { ownerId: ORG });
    const { body: key } = await save(ORG, {
      agents: [lead],
      repoIds: [repoId],
    });
    const { body: other } = await save(ORG, { agents: [lead] });
    // Its home hears of it first, and that's where it looks for a key to pass on.
    await sendAll(ORG);
    await ok(
      at(
        ORG,
        "PUT",
        "/passed/" + key.name + "/agents/" + String(helper.id),
        { ownerId: ORG },
        asAgent(lead),
      ),
    );
    const everyone = { uses: [{ number: key.number, user: "everyone" }] };
    for (const agent of [lead, helper])
      expect(await use(ORG, key, agent)).toMatchObject(yes);
    expect(await use(ORG, key, writer, repoId)).toMatchObject(yes);
    // Only an owner, themself: an agent that has the key can't.
    const refused = await at(ORG, "POST", "/take", everyone, asAgent(lead));
    expect(refused.status).toBeGreaterThanOrEqual(403);
    expect(await use(ORG, key, lead)).toMatchObject(yes);
    // Alone, so one request can't take a hundred keys from a hundred agents each.
    const two = {
      uses: [...everyone.uses, { number: other.number, user: lead.id }],
    };
    expect((await at(ORG, "POST", "/take", two)).status).toBe(422);
    await ok(at(ORG, "POST", "/take", everyone));
    for (const agent of [lead, helper, writer])
      expect(await use(ORG, key, agent, repoId)).toMatchObject(no);
    expect(await use(ORG, other, lead)).toMatchObject(yes);
    expect(
      await ok(at<AccountKeys.View>(ORG, "GET", "/" + String(key.number))),
    ).toMatchObject({
      users: [],
      repositories: [],
      // Everyone who lost it, for somebody who asks who had it: the one it was passed on to as well.
      taken: {
        by: OWNER,
        all: { agents: [lead.id, helper.id], repositories: [repoId] },
      },
    });
    // Once more is no refusal.
    await ok(at(ORG, "POST", "/take", everyone));
    await ok(at(ORG, "PUT", usersPath(key, writer), { ownerId: ORG }));
    expect(await use(ORG, key, writer)).toMatchObject(yes);
  });

  // Only one person is above an agent, and only they open its machine: so nobody else there ever has their key.
  it("stops once somebody else adopts the agent, and comes back with its person", async () => {
    const agent = await makeAgent(await makeRepo(ORG), { ownerId: ORG });
    const { body: key } = await save(OWNER, { agents: [agent] });
    expect(await use(OWNER, key, agent)).toMatchObject(yes);
    await tell(agent.id, ORG, { type: "account/chain", chain: [WRITER] });
    expect(await use(OWNER, key, agent)).toMatchObject(no);
    expect((await held(OWNER, agent)).keys).toEqual([]);
    await tell(agent.id, ORG, { type: "account/chain", chain: [OWNER] });
    expect(await use(OWNER, key, agent)).toMatchObject(yes);
  });

  it("leaves nothing at the home of an agent that isn't theirs, stopped or not, and says only that", async () => {
    const agent = await makeAgent(await makeRepo(ORG), { ownerId: ORG });
    const tried = () =>
      at(
        WRITER,
        "POST",
        "",
        {
          name: "STRANGERS_" + String(saved++),
          value: VALUE,
          where: WHERE,
          agents: [{ agentId: agent.id, ownerId: ORG }],
          repoIds: [],
        },
        person(WRITER),
      );
    const notTheirs = { status: 422, body: { type: "agent-not-theirs" } };
    expect(await tried()).toMatchObject(notTheirs);
    await stands(agent, "live", { at: Date.now(), by: "p" + String(OWNER) });
    expect(await tried()).toMatchObject(notTheirs);
    const noted = await runInDurableObject(
      tenantOf(ORG),
      (_: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT account_id FROM agent_key_accounts WHERE agent_id = ?",
            agent.id,
          )
          .toArray(),
    );
    expect(noted).toEqual([]);
  });

  it("is never given to a repository, nor to workflows or a mirror", async () => {
    const repoId = await makeRepo();
    const { body: key } = await save(OWNER);
    expect(await save(OWNER, { repoIds: [repoId] })).toMatchObject({
      status: 422,
      body: { type: "agents-only" },
    });
    expect(await at(OWNER, "PUT", reposPath(key, repoId), {})).toMatchObject({
      status: 422,
    });
    const repo = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", for: OWNER },
    });
    for (const [method, path] of [
      ["PUT", "/keys/" + String(key.number) + "/workflows"],
      ["PUT", "/keys/" + String(key.number) + "/mirror"],
      ["PUT", "/owner"],
      ["PUT", "/jobs/41"],
    ] as const)
      expect(
        (await call(keysAt(OWNER), repo, method, path, {})).status,
        path,
      ).toBe(404);
  });
});

describe("who may save, give and see them", () => {
  it("is the person, or an owner, themself on a full credential: no agent, token of narrower leave or anyone else", async () => {
    const repoId = await makeRepo(ORG);
    const agent = await makeAgent(repoId, { ownerId: ORG });
    const theirs = await makeAgent(await makeRepo());
    for (const account of [OWNER, ORG]) {
      const { body: key } = await save(account);
      const n = "/" + String(key.number);
      const tries: readonly (readonly [string, string, unknown?])[] = [
        ["GET", ""],
        ["GET", n],
        ["GET", n + "/uses"],
        ["POST", "", { name: "X", value: VALUE, where: WHERE }],
        ["PUT", n, { version: 1, about: "Mine now" }],
        ["DELETE", n],
        ["PUT", usersPath(key, agent), { ownerId: ORG }],
        ["DELETE", usersPath(key, agent)],
      ];
      for (const who of [person(WRITER), asAgent(agent), asAgent(theirs)])
        for (const [method, path, body] of tries) {
          const { status } = await at(account, method, path, body, who);
          expect([403, 404], method + " " + path).toContain(status);
        }
      expect((await at(account, "GET", n)).status).toBe(200);
    }
  });
});

describe("an organization's key", () => {
  it("given to a repository, is for any agent that may write there, only while it works there", async () => {
    const [here, there] = [await makeRepo(ORG), await makeRepo(ORG)];
    const agent = await makeAgent(here, { ownerId: ORG });
    const visitor = await makeAgent(here);
    const { body: key } = await save(ORG, { repoIds: [here] });
    expect(key.repositories).toMatchObject([
      { repoId: here, ours: true, agents: 2 },
    ]);
    for (const a of [agent, visitor]) {
      expect(await use(ORG, key, a, here)).toMatchObject(yes);
      expect(await use(ORG, key, a, there)).toMatchObject(no);
      expect(await use(ORG, key, a)).toMatchObject(no);
      expect((await held(ORG, a, here)).keys.map((k) => k.name)).toContain(
        key.name,
      );
    }
    // With no one repository, it's told the name of what a goal there would bring.
    expect(await held(ORG, agent, null, [there, here])).toMatchObject({
      keys: [],
      left: [{ name: key.name, repoId: here }],
    });
  });

  it("given to a repository as it's saved, until a time, ends there then", async () => {
    const here = await makeRepo(ORG);
    const agent = await makeAgent(here, { ownerId: ORG });
    const reposUntil = Date.now() + 2_000;
    const { body: key } = await save(ORG, { repoIds: [here], reposUntil });
    expect(key.repositories).toMatchObject([
      { repoId: here, until: reposUntil },
    ]);
    expect(await use(ORG, key, agent, here)).toMatchObject(yes);
    await vi.waitUntil(() => Date.now() > reposUntil, 5_000);
    expect(await use(ORG, key, agent, here)).toMatchObject(no);
    // Left out, there's no end, and a time that's past is refused.
    const { body: open } = await save(ORG, { repoIds: [here] });
    expect(open.repositories).toMatchObject([{ repoId: here, until: null }]);
    expect(
      await save(ORG, { repoIds: [here], reposUntil: Date.now() - 1 }),
    ).toMatchObject({ status: 422 });
  });

  it("answers each repository by itself, asked at the same moment for one agent", async () => {
    const [here, there] = [await makeRepo(ORG), await makeRepo(ORG)];
    // It may write in the first alone; the key is given to both.
    const agent = await makeAgent(here, { ownerId: ORG });
    const { body: key } = await save(ORG, { repoIds: [here, there] });
    const asked = Array.from({ length: 6 }, (_, i) =>
      i % 2 === 0 ? here : there,
    );
    const answers = await Promise.all(
      asked.map((repoId) => use(ORG, key, agent, repoId)),
    );
    expect(answers.map((a) => a.may)).toEqual(asked.map((id) => id === here));
  });

  it("stops at once where the agent may only read, the repository is taken off the key, or it leaves the organization", async () => {
    const [a, b, c] = [
      await makeRepo(ORG),
      await makeRepo(ORG),
      await makeRepo(ORG),
    ];
    const agent = await makeAgent(a, { ownerId: ORG });
    const role = (repoId: number, name: string) =>
      asOwner(
        ORG,
        "PUT",
        "/reach/access/" + String(repoId) + "/" + String(agent.id),
        { role: name, homeId: ORG },
      );
    await role(b, "write");
    await role(c, "write");
    const { body: key } = await save(ORG, { repoIds: [a, b, c] });
    for (const repoId of [a, b, c])
      expect(await use(ORG, key, agent, repoId)).toMatchObject(yes);
    await role(a, "read");
    expect(await use(ORG, key, agent, a)).toMatchObject(no);
    await ok(at(ORG, "DELETE", reposPath(key, b)));
    expect(await use(ORG, key, agent, b)).toMatchObject(no);
    await transfer(c, ORG, OWNER, OWNER);
    expect(await use(ORG, key, agent, c)).toMatchObject(no);
    const view = await ok(
      at<AccountKeys.View>(ORG, "GET", "/" + String(key.number)),
    );
    expect(view.repositories).toMatchObject([
      { repoId: a, ours: true, agents: 0 },
      { repoId: c, ours: false },
    ]);
  });

  it("is given by name only to its own agents, and to its own repositories", async () => {
    const mine = await makeRepo();
    const outside = await makeAgent(mine);
    expect(await save(ORG, { agents: [outside] })).toMatchObject({
      status: 422,
      body: { type: "agent-not-theirs" },
    });
    expect(await save(ORG, { repoIds: [mine] })).toMatchObject({
      status: 422,
      body: { type: "not-its-repository" },
    });
    // Given by name, an agent has it wherever it works.
    const own = await makeAgent(await makeRepo(ORG), { ownerId: ORG });
    const { body: key } = await save(ORG, { agents: [own] });
    expect(await use(ORG, key, own)).toMatchObject(yes);
    expect(await use(ORG, key, own, mine)).toMatchObject(yes);
  });

  it("stands by either way of having it once the other is taken", async () => {
    const repoId = await makeRepo(ORG);
    const agent = await makeAgent(repoId, { ownerId: ORG });
    const { body: key } = await save(ORG, {
      agents: [agent],
      repoIds: [repoId],
    });
    await ok(at(ORG, "DELETE", usersPath(key, agent)));
    expect(await use(ORG, key, agent, repoId)).toMatchObject(yes);
    expect(await use(ORG, key, agent)).toMatchObject(no);
    await ok(at(ORG, "DELETE", reposPath(key, repoId)));
    expect(await use(ORG, key, agent, repoId)).toMatchObject(no);
  });

  it("is nobody's while the organization is deleted", async () => {
    const repoId = await makeRepo(ORG);
    const own = await makeAgent(repoId, { ownerId: ORG });
    const visitor = await makeAgent(repoId);
    const { body: key } = await save(ORG, {
      agents: [own],
      repoIds: [repoId],
    });
    const all = async (): Promise<readonly boolean[]> => [
      (await use(ORG, key, own)).may,
      (await use(ORG, key, own, repoId)).may,
      (await use(ORG, key, visitor, repoId)).may,
    ];
    expect(await all()).toEqual([true, true, true]);
    const mark = (deletion: unknown) =>
      tell(ORG, ORG, { type: "account/deletion", deletion });
    await mark({ at: 1_000, by: OWNER, until: 2_000 });
    expect(await all()).toEqual([false, false, false]);
    // auth stops its own agents with it, and says they're live again once it's restored: not ended (githost#362).
    await stands(own, "live", { at: 1_000, by: "p" + String(OWNER) });
    await mark(null);
    expect(await all()).toEqual([false, false, true]);
    await stands(own, "live");
    expect(await all()).toEqual([true, true, true]);
    const { body: after } = await at<AccountKeys.View>(
      ORG,
      "GET",
      "/" + String(key.number),
    );
    expect(after.users).toMatchObject([{ agentId: own.id, stopped: false }]);
    expect(after.repositories).toMatchObject([{ repoId, ours: true }]);
    // One revoked by itself lost what it was given, whatever becomes of it after.
    await stands(own, "ended");
    await stands(own, "live");
    expect(await all()).toEqual([false, true, true]);
  });
});

describe("where each use was", () => {
  it("is on the key's page and in its record: by agent, and the repository it was working in", async () => {
    const [here, there] = [await makeRepo(ORG), await makeRepo(ORG)];
    const agent = await makeAgent(here, { ownerId: ORG });
    const { body: key } = await save(ORG, { agents: [agent] });
    await use(ORG, key, agent, here);
    await use(ORG, key, agent, there);
    await use(ORG, key, agent, there);
    const n = "/" + String(key.number);
    const view = await ok(at<AccountKeys.View>(ORG, "GET", n));
    expect(view.lastUse).toMatchObject({ agentId: agent.id });
    expect(
      view.users[0]?.usedIn.map((u) => u.repoId).toSorted((x, y) => x - y),
    ).toEqual([here, there]);
    const { uses } = await ok(at<Keys.UsedAnswer>(ORG, "GET", n + "/uses"));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ sent: 3 });
    expect([...(uses[0]?.in ?? [])].toSorted((x, y) => x - y)).toEqual([
      here,
      there,
    ]);
  });
});

describe("passing a key on", () => {
  const passPath = (name: string, to: Agent): string =>
    "/passed/" + name + "/agents/" + String(to.id);
  const pass = (from: Agent, name: string, to: Agent, body: object = {}) =>
    at(
      from.ownerId,
      "PUT",
      passPath(name, to),
      { ownerId: to.ownerId, ...body },
      asAgent(from),
    );

  async function family() {
    const repoId = await makeRepo();
    const lead = await makeAgent(repoId);
    const helper = await makeAgent(repoId, { maker: lead });
    const below = await makeAgent(repoId, { maker: helper });
    const beside = await makeAgent(repoId);
    const { body: key } = await save(OWNER, { agents: [lead] });
    await sendAll(OWNER);
    return { repoId, lead, helper, below, beside, key };
  }

  it("goes to agents below only, and what's taken from one is taken from all it reached", async () => {
    const { lead, helper, below, beside, key } = await family();
    await ok(pass(lead, key.name, helper));
    await sendAll(OWNER);
    await ok(pass(helper, key.name, below));
    for (const a of [lead, helper, below])
      expect(await use(OWNER, key, a)).toMatchObject(yes);
    expect((await pass(lead, key.name, beside)).status).toBe(422);
    expect((await pass(helper, key.name, lead)).status).toBe(422);
    // It never had the key, so it learns of none.
    expect((await pass(beside, key.name, helper)).status).toBe(404);
    const view = await ok(
      at<AccountKeys.View>(OWNER, "GET", "/" + String(key.number)),
    );
    expect(view.users.map((u) => [u.agentId, u.fromId])).toEqual([
      [lead.id, null],
      [helper.id, lead.id],
      [below.id, helper.id],
    ]);
    await ok(at(OWNER, "DELETE", usersPath(key, lead)));
    for (const a of [lead, helper, below])
      expect(await use(OWNER, key, a)).toMatchObject(no);
  });

  it("lasts no longer than the passer's own use, now or once that's shortened", async () => {
    const { lead, helper, key } = await family();
    const soon = Date.now() + 3_600_000;
    const givenUntil = (until: number | null) =>
      ok(
        at(OWNER, "PUT", usersPath(key, lead), {
          ownerId: lead.ownerId,
          until,
        }),
      );
    const helpers = async (): Promise<number | null | undefined> =>
      (
        await ok(at<AccountKeys.View>(OWNER, "GET", "/" + String(key.number)))
      ).users.find((u) => u.agentId === helper.id)?.until;
    await ok(pass(lead, key.name, helper));
    expect(await helpers()).toBe(null);
    await givenUntil(soon);
    expect(await helpers()).toBe(soon);
    expect(
      (await pass(lead, key.name, helper, { until: soon + 1 })).status,
    ).toBe(422);
  });

  it("isn't passed back to an agent it came through, once one is moved above it", async () => {
    const { lead, helper, below, key } = await family();
    await ok(pass(lead, key.name, helper));
    await sendAll(OWNER);
    await ok(pass(helper, key.name, below));
    await sendAll(OWNER);
    // The last of the three is moved above the other two.
    const top = [below.id, OWNER];
    await tell(below.id, OWNER, { type: "account/chain", chain: [OWNER] });
    await tell(lead.id, OWNER, { type: "account/chain", chain: top });
    await tell(helper.id, OWNER, {
      type: "account/chain",
      chain: [lead.id, ...top],
    });
    for (const to of [lead, helper])
      expect(
        await pass({ ...below, chain: [OWNER] }, key.name, to),
      ).toMatchObject({ status: 422, body: { type: "came-from-it" } });
  });

  it("goes on once the passer has retired, and not where its person said it may not", async () => {
    const { lead, helper, beside, key } = await family();
    await ok(pass(lead, key.name, helper));
    // As auth retires one: its agents move up to whoever made it.
    await tell(lead.id, OWNER, { type: "account/retired" });
    await stands(lead, "ended");
    await tell(helper.id, OWNER, { type: "account/chain", chain: lead.chain });
    const after = await use(OWNER, key, helper);
    const child = await makeAgent(await makeRepo(), { maker: beside });
    // Said as the key is saved (githost#388), or as it's given later.
    const theirs = await at<AccountKeys.View>(OWNER, "POST", "", {
      name: "THEIRS_" + String(saved++),
      value: VALUE,
      where: WHERE,
      agents: [{ agentId: beside.id, ownerId: OWNER, mayPassOn: false }],
      repoIds: [],
    });
    expect(theirs.body.users).toMatchObject([{ mayPassOn: false }]);
    await sendAll(OWNER);
    expect(await pass(beside, theirs.body.name, child)).toMatchObject({
      status: 403,
      body: { type: "not-yours-to-pass" },
    });
    await ok(
      at(OWNER, "PUT", usersPath(key, beside), {
        ownerId: OWNER,
        mayPassOn: false,
      }),
    );
    await sendAll(OWNER);
    expect(await pass(beside, key.name, child)).toMatchObject({
      status: 403,
      body: { type: "not-yours-to-pass" },
    });
    expect(after).toMatchObject(yes);
  });

  it("is taken back by the one that passed it, and by no other agent", async () => {
    const { lead, helper, beside, key } = await family();
    await ok(pass(lead, key.name, helper));
    const back = (from: Agent) =>
      at(OWNER, "DELETE", passPath(key.name, helper), undefined, asAgent(from));
    expect((await back(beside)).status).toBe(404);
    expect(await use(OWNER, key, helper)).toMatchObject(yes);
    await ok(back(lead));
    expect(await use(OWNER, key, helper)).toMatchObject(no);
  });
});

describe("what a page says of a nearer key", () => {
  it("names a repository's key of the same name the agent uses instead, until that's taken away", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const { body: key } = await save(OWNER, { agents: [agent] });
    const nearer = await saveInRepo(repoId, { name: key.name });
    await ok(giveInRepo(repoId, nearer, agent));
    await sendKeys(repoId);
    await sendAll(OWNER);
    const instead = async () =>
      (await ok(at<AccountKeys.View>(OWNER, "GET", "/" + String(key.number))))
        .users[0]?.instead;
    expect(await instead()).toEqual([
      { scope: "r" + String(repoId), number: nearer.number },
    ]);
    await ok(
      call(
        env.RepoDomain.getByName("r" + String(repoId)) as never,
        await sealOf(person(OWNER)),
        "DELETE",
        "/keys/" + String(nearer.number),
      ),
    );
    await sendKeys(repoId);
    expect(await instead()).toEqual([]);
  });

  it("names the one its last start chose, its repository's organization's say, and only while the agent has this one", async () => {
    const agent = await makeAgent(await makeRepo());
    const other = await makeAgent(await makeRepo());
    const { body: key } = await save(OWNER, { agents: [agent] });
    const chose = async (of: Agent, nearer: string | null) => {
      const token = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "key", for: of.id },
      });
      const keys = [{ number: key.number, nearer }];
      await ok(call(keysAt(OWNER), token, "PUT", "/nearer", { keys }));
    };
    const seen = async () =>
      (
        await ok(at<AccountKeys.View>(OWNER, "GET", "/" + String(key.number)))
      ).users.map((user) => user.instead);
    const hears = async () =>
      (await held(OWNER, agent)).keys.map((k) => k.nearer);
    expect(await hears()).toEqual([null]);
    const theirs = "a" + String(ORG) + ".7";
    await chose(agent, theirs);
    await chose(other, theirs);
    expect(await seen()).toEqual([[{ scope: "a" + String(ORG), number: 7 }]]);
    expect(await hears()).toEqual([theirs]);
    await chose(agent, null);
    expect(await seen()).toEqual([[]]);
    // Taken away and given again, it says nothing until the agent starts.
    await chose(agent, theirs);
    const user = usersPath(key, agent);
    await ok(at(OWNER, "DELETE", user));
    await ok(at(OWNER, "PUT", user, { ownerId: agent.ownerId }));
    expect(await seen()).toEqual([[]]);
  });

  it("tells an agent's account of a key given to it, once, and of one taken back and given again", async () => {
    const sent: unknown[] = [];
    const queue = vi
      .spyOn(env.SessionMovedQueue, "sendBatch")
      .mockImplementation(async (batch) => {
        sent.push(...[...batch].map((message) => message.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    try {
      const agent = await makeAgent(await makeRepo());
      const { body: key } = await save(OWNER, { agents: [agent] });
      const heard = async (): Promise<unknown[]> => {
        await sendAll(OWNER);
        for (let i = 0; i < 20; i++)
          if (!(await runDurableObjectAlarm(tenantOf(OWNER)))) break;
        return sent.splice(0).filter((m) => JSON.stringify(m).includes(key.id));
      };
      const given = {
        kind: "key/given",
        agentId: agent.id,
        key: key.id,
        name: key.name,
        asked: false,
      };
      expect(await heard()).toEqual([given]);
      // The same leave written again is no news.
      const give = () =>
        ok(at(OWNER, "PUT", usersPath(key, agent), { ownerId: agent.ownerId }));
      await give();
      expect(await heard()).toEqual([]);
      await ok(at(OWNER, "DELETE", usersPath(key, agent)));
      expect(await heard()).toEqual([]);
      await give();
      expect(await heard()).toEqual([given]);
    } finally {
      queue.mockRestore();
    }
  });

  it("says when an agent is stopped", async () => {
    const agent = await makeAgent(await makeRepo());
    const { body: key } = await save(OWNER, { agents: [agent] });
    await stands(agent, "ended");
    const view = await ok(
      at<AccountKeys.View>(OWNER, "GET", "/" + String(key.number)),
    );
    expect(view.users[0]?.stopped).toBe(true);
  });
});

describe("an agent asks whoever it belongs to for a key", () => {
  const ASK = { where: WHERE, why: "Ships the maps site" };
  const askFor = (
    agent: Agent,
    name: string,
    more: object = {},
  ): Promise<Answered<Keys.AskMade>> =>
    at(
      agent.ownerId,
      "POST",
      "/asks",
      { name, ...ASK, ...more },
      asAgent(agent),
    );
  /** What `agent`'s account is told, from now on. */
  const accountsHear = (agent: Agent): unknown[] => {
    const heard: unknown[] = [];
    const its = (body: unknown): boolean =>
      Reflect.get(Object(body), "agentId") === agent.id;
    const one = vi
      .spyOn(env.SessionMovedQueue, "send")
      .mockImplementation(async (body) => {
        if (its(body)) heard.push(body);
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    const many = vi
      .spyOn(env.SessionMovedQueue, "sendBatch")
      .mockImplementation(async (batch) => {
        heard.push(...[...batch].map((message) => message.body).filter(its));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    onTestFinished(() => {
      one.mockRestore();
      many.mockRestore();
    });
    return heard;
  };
  const settle = async (account: number): Promise<void> => {
    await sendAll(account);
    for (let i = 0; i < 20; i++)
      if (!(await runDurableObjectAlarm(tenantOf(account)))) break;
  };

  it("reaches its person, who saves the key and gives it in one answer; asked for again, it has it", async () => {
    await openInbox(OWNER);
    const agent = await makeAgent(await makeRepo());
    const heard = accountsHear(agent);
    const { status, body: asked } = await askFor(agent, "SHIP_ONE", {
      repoId: 12,
    });
    expect(status).toBe(201);
    expect(asked).toMatchObject({
      agentId: agent.id,
      name: "SHIP_ONE",
      workRepoId: 12,
      reached: ["p" + String(OWNER)],
    });
    expect(asked.page).toMatch(
      new RegExp(
        "^https?://[^/]+/settings/keys/asks/" + String(asked.id) + "$",
      ),
    );
    expect(await readyFor(OWNER, 0)).toEqual(["key"]);
    expect(await waitsFor(OWNER, agent.id)).toEqual([
      {
        ask: "a" + String(OWNER) + "." + String(asked.id),
        account: OWNER,
      },
    ]);
    // Again while it's open: the same people, and nobody is told twice.
    expect((await askFor(agent, "SHIP_ONE")).body).toMatchObject({
      id: asked.id,
      page: asked.page,
      reached: asked.reached,
    });
    // Had it reached nobody, or only a saver it doesn't answer to, whoever may give it by now is looked for.
    for (const told of [[], [{ id: WRITER, login: "p2", chain: false }]]) {
      await runInDurableObject(keysAt(OWNER), (_held: unknown, state) => {
        state.storage.sql
          .exec(
            "UPDATE keys_asks SET told = ? WHERE id = ?",
            JSON.stringify(told),
            asked.id,
          )
          .toArray();
      });
      expect((await askFor(agent, "SHIP_ONE")).body).toMatchObject({
        id: asked.id,
        reached: asked.reached,
      });
    }
    const path = "/asks/" + String(asked.id);
    const { asks } = await ok(at<Keys.AsksAnswer>(OWNER, "GET", "/asks"));
    expect(asks.map((a) => a.id)).toContain(asked.id);
    expect(await ok(at(OWNER, "GET", path))).toMatchObject({
      over: null,
      key: null,
    });
    const key = await ok(
      at<AccountKeys.View>(OWNER, "PUT", path, { value: VALUE, where: WHERE }),
    );
    expect(await use(OWNER, key, agent)).toMatchObject(yes);
    await settle(OWNER);
    // Its own account hears it has the key, and that it asked.
    expect(heard).toEqual([
      {
        kind: "key/given",
        agentId: agent.id,
        key: key.id,
        name: "SHIP_ONE",
        asked: true,
      },
    ]);
    expect(await readyFor(OWNER, 0)).toEqual([]);
    expect(await waitsFor(OWNER, agent.id)).toEqual([]);
    expect(await ok(at(OWNER, "GET", path))).toMatchObject({
      ask: { id: asked.id },
      over: { by: OWNER, given: true },
      key: { users: [{ agentId: agent.id, stopped: false, there: null }] },
    });
    expect(await askFor(agent, "SHIP_ONE")).toMatchObject({
      status: 409,
      body: { type: "has-it" },
    });
  });

  it("may be answered with a key its agent may not pass on, saved for it or saved already", async () => {
    await openInbox(OWNER);
    const agent = await makeAgent(await makeRepo());
    await ok(save(OWNER, { name: "SHIP_ALONE_TWO" }));
    for (const [name, saves] of [
      ["SHIP_ALONE_ONE", { value: VALUE, where: WHERE }],
      ["SHIP_ALONE_TWO", {}],
    ] as const) {
      const { body: asked } = await askFor(agent, name);
      const key = await ok(
        at<AccountKeys.View>(OWNER, "PUT", "/asks/" + String(asked.id), {
          ...saves,
          mayPassOn: false,
        }),
      );
      expect(key.users).toMatchObject([
        { agentId: agent.id, mayPassOn: false },
      ]);
    }
  });

  it("ends however the key comes: saved for it on the keys page, or given there", async () => {
    await openInbox(OWNER);
    const agent = await makeAgent(await makeRepo());
    const heard = accountsHear(agent);
    const [one, two] = [
      (await askFor(agent, "SHIP_TWO")).body,
      (await askFor(agent, "SHIP_THREE")).body,
    ];
    await ok(save(OWNER, { name: "SHIP_TWO", agents: [agent] }));
    const later = await ok(save(OWNER, { name: "SHIP_THREE" }));
    await ok(
      at(OWNER, "PUT", usersPath(later, agent), { ownerId: agent.ownerId }),
    );
    await settle(OWNER);
    for (const asked of [one, two])
      expect(
        await ok(at(OWNER, "GET", "/asks/" + String(asked.id))),
      ).toMatchObject({ over: { by: OWNER, given: true } });
    expect(await readyFor(OWNER, 0)).toEqual([]);
    expect(heard).toMatchObject([
      { name: "SHIP_TWO", asked: true },
      { name: "SHIP_THREE", asked: true },
    ]);
  });

  it("of an organization's, reaches the owners above it, or the organization's where none is, and hears a no with why", async () => {
    await openInbox(OWNER);
    await openInbox(WRITER);
    // Made by somebody who owns nothing there.
    const agent = await makeAgent(await makeRepo(ORG), {
      ownerId: ORG,
      madeBy: WRITER,
    });
    const heard = accountsHear(agent);
    const { body: asked } = await askFor(agent, "SHIP_FOUR");
    expect(asked.reached).toEqual(["p" + String(OWNER)]);
    expect(asked.page).toContain("/orgs/org/settings/keys/asks/");
    expect(await readyFor(WRITER, 0)).toEqual([]);
    const path = "/asks/" + String(asked.id);
    await ok(at(ORG, "DELETE", path, { because: "Use the staging one" }));
    await settle(ORG);
    expect(heard).toEqual([
      {
        kind: "key/declined",
        agentId: agent.id,
        ask: "a" + String(ORG) + "." + String(asked.id),
        name: "SHIP_FOUR",
        by: "p" + String(OWNER),
        because: "Use the staging one",
      },
    ]);
    expect(await readyFor(OWNER, 0)).toEqual([]);
  });

  it("is an agent's own to make, at its own home, and an owner's alone to see and answer", async () => {
    const agent = await makeAgent(await makeRepo());
    const theirs = await makeAgent(await makeRepo(ORG), { ownerId: ORG });
    const body = { name: "SHIP_FIVE", ...ASK };
    for (const who of [person(OWNER), asAgent(theirs)])
      expect((await at(OWNER, "POST", "/asks", body, who)).status).toBe(403);
    const { body: asked } = await askFor(agent, "SHIP_FIVE");
    const path = "/asks/" + String(asked.id);
    for (const who of [asAgent(agent), person(WRITER)])
      for (const [method, to, sent] of [
        ["GET", "/asks"],
        ["GET", path],
        ["PUT", path, { value: VALUE, where: WHERE }],
        ["DELETE", path],
      ] as const)
        expect(
          [403, 404],
          method + " " + to + " by " + String(who.id),
        ).toContain((await at(OWNER, method, to, sent, who)).status);
    expect(await ok(at(OWNER, "GET", path))).toMatchObject({ over: null });
  });

  it("is told again until those who wait have heard", async () => {
    const agent = await makeAgent(await makeRepo());
    const { body: asked } = await askFor(agent, "SHIP_SIX");
    const queue = vi
      .spyOn(env.SessionMovedQueue, "send")
      .mockRejectedValueOnce(new Error("queue unavailable"))
      .mockResolvedValue({
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      });
    onTestFinished(() => queue.mockRestore());
    await ok(at(OWNER, "DELETE", "/asks/" + String(asked.id)));
    await tellAgain(OWNER);
    // The alarm may go off for something else meanwhile: it isn't tried before its time.
    await triedNext(OWNER, String(Date.now() + 3_600_000));
    for (let i = 0; i < 3; i++) await runDurableObjectAlarm(keysAt(OWNER));
    expect(queue.mock.calls).toHaveLength(1);
    await tellAgain(OWNER);
    await settle(OWNER);
    expect(queue.mock.calls.map(([sent]) => sent)).toMatchObject([
      { kind: "key/declined", name: "SHIP_SIX", because: null },
      { kind: "key/declined", name: "SHIP_SIX", because: null },
    ]);
  });

  it("is told to the agent once, and holds up no other ask, while a person can't hear", async () => {
    await openInbox(OWNER);
    const agent = await makeAgent(await makeRepo());
    const heard = accountsHear(agent);
    // What other tests left open stays.
    const before = await readyFor(OWNER, 0);
    const [one, two] = [
      (await askFor(agent, "SHIP_SEVEN")).body,
      (await askFor(agent, "SHIP_EIGHT")).body,
    ];
    const inbox = vi
      .spyOn(InboxClient, "deliver")
      .mockRejectedValue(new Error("inbox unavailable"));
    onTestFinished(() => inbox.mockRestore());
    for (const { id } of [one, two])
      await ok(at(OWNER, "DELETE", "/asks/" + String(id)));
    for (let i = 0; i < 4; i++) await tellAgain(OWNER);
    expect(heard).toMatchObject([
      { name: "SHIP_SEVEN" },
      { name: "SHIP_EIGHT" },
    ]);
    inbox.mockRestore();
    for (let i = 0; i < 2; i++) await tellAgain(OWNER);
    await settle(OWNER);
    expect(await readyFor(OWNER, 0)).toEqual(before);
    expect(heard).toHaveLength(2);
  });
});

describe("an ask by an agent that's gone (githost#873)", () => {
  const settle = async (account: number): Promise<void> => {
    for (let i = 0; i < 20; i++)
      if (!(await runDurableObjectAlarm(tenantOf(account)))) break;
    await sendAll(account);
  };
  const ASK = { where: WHERE, why: "To ship it" };
  const askAt = async (agent: Agent, name: string): Promise<number> =>
    (
      await ok(
        at<Keys.AskMade>(
          agent.ownerId,
          "POST",
          "/asks",
          { name, ...ASK },
          asAgent(agent),
        ),
      )
    ).id;
  const askIn = async (repoId: number, agent: Agent, name: string) =>
    (
      await ok(
        asPerson<Keys.AskMade>(
          repoId,
          "POST",
          "/keys/asks",
          { name, ...ASK },
          asAgent(agent),
        ),
      )
    ).id;
  const over = async (id: number, account = OWNER) =>
    (await ok(at<Keys.AskAnswer>(account, "GET", "/asks/" + String(id)))).over;
  /** What an agent's account is sent, from now on. */
  const said = () => {
    const queue = vi.spyOn(env.SessionMovedQueue, "send").mockResolvedValue({
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    });
    onTestFinished(() => queue.mockRestore());
    return queue.mock.calls;
  };

  it("ends wherever it asked, more than a page of them, with everybody's line, and no word to the agent", async () => {
    await openInbox(OWNER);
    const [here, there] = [await makeRepo(), await makeRepo(ORG)];
    const agent = await makeAgent(here);
    const other = await makeAgent(here);
    await asOwner(ORG, "POST", "/reach/invitations", {
      kind: "repo",
      repoId: there,
      inviteeId: agent.id,
      role: "write",
    }).then((invited) =>
      asOwner(
        ORG,
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    const before = await readyFor(OWNER, 0);
    const mine = [];
    for (const name of ["GONE_ONE", "GONE_TWO", "GONE_THREE"]) {
      mine.push(await askAt(agent, name));
      await askIn(here, agent, name);
    }
    await askIn(there, agent, "GONE_FOUR");
    const kept = await askAt(other, "KEPT_ONE");
    expect(await waitsFor(OWNER, agent.id)).toHaveLength(7);
    // However long it has waited.
    await runInDurableObject(tenantOf(OWNER), (_held: unknown, state) => {
      state.storage.sql.exec("UPDATE key_asked SET at = 1");
    });
    const heard = said();
    await stands(agent, "ended");
    await settle(OWNER);
    for (const repoId of [here, there]) await sendKeys(repoId);
    expect(await waitsFor(OWNER, agent.id)).toEqual([]);
    for (const id of mine)
      expect(await over(id)).toMatchObject({
        by: agent.id,
        given: false,
        because: null,
      });
    for (const repoId of [here, there]) {
      const { asks } = await ok(
        asPerson<Keys.AsksAnswer>(repoId, "GET", "/keys/asks"),
      );
      expect(asks).toEqual([]);
      expect(await readyFor(OWNER, repoId)).toEqual([]);
    }
    expect(await over(kept)).toBeNull();
    expect(await readyFor(OWNER, 0)).toEqual([...before, "key"]);
    expect(heard).toEqual([]);
    await ok(at(OWNER, "DELETE", "/asks/" + String(kept)));
    await settle(OWNER);
  });

  it("ends its questions to people too, more than a page of them, and its own alone where another agent waits for the same answer (githost#886)", async () => {
    const agent = await makeAgent(await makeRepo());
    const other = await makeAgent(await makeRepo());
    // Issues 1 to 7 of a repository here; both asked on the last.
    await runInDurableObject(tenantOf(OWNER), (_held: unknown, state) => {
      for (const [asker, number] of [
        ...[1, 2, 3, 4, 5, 6, 7].map((n) => [agent.id, n] as const),
        [other.id, 7] as const,
      ])
        state.storage.sql.exec(
          "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) VALUES (?, 7, ?, ?, ?, 1)",
          asker,
          number,
          OWNER,
          Date.now(),
        );
    });
    const told = vi.spyOn(InboxClient, "judged").mockResolvedValue(undefined);
    onTestFinished(() => told.mockRestore());
    const open = () =>
      runInDurableObject(tenantOf(OWNER), (_held: unknown, state) =>
        state.storage.sql
          .exec(
            "SELECT asker_id AS asker, number FROM mention_asked WHERE repo_id = 7 AND asks = 1 ORDER BY number",
          )
          .toArray(),
      );
    said();
    await stands(agent, "live", { at: 1, by: "p1" });
    await settle(OWNER);
    expect(await open()).toHaveLength(8);
    await stands(agent, "ended");
    await settle(OWNER);
    expect(await open()).toEqual([{ asker: other.id, number: 7 }]);
    expect(
      told.mock.calls
        .map(([, ref, body]) => [
          ref.accountId,
          body.from,
          body.number,
          body.gone,
        ])
        .toSorted((x, y) => Number(x[2]) - Number(y[2])),
    ).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => [OWNER, agent.id, n, true]));
  });

  it("closes a question its person won't answer: its agent hears that's no yes, and only that one ends, or all of them there (githost#886)", async () => {
    const repoId = await makeRepo();
    const [one, two] = [await makeAgent(repoId), await makeAgent(repoId)];
    await settle(OWNER);
    const asked = Date.now() - 1000;
    const inTenant = <T>(f: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(tenantOf(OWNER), (_held: unknown, state) =>
        f(state.storage.sql),
      );
    await inTenant((sql) => {
      for (const [asker, number] of [
        [one.id, 1],
        [two.id, 1],
        [one.id, 2],
      ])
        sql.exec(
          "INSERT INTO mention_asked (asker_id, repo_id, number, account_id, at, asks) VALUES (?, ?, ?, ?, ?, 1)",
          asker,
          repoId,
          number,
          OWNER,
          asked,
        );
      sql.exec(
        "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, asks) " +
          "VALUES ('close-1', ?, 'sent', ?, ?, ?, 'agent', ?, 'user', 'Feet?', 1)",
        one.id,
        OWNER,
        asked,
        one.id,
        OWNER,
      );
    });
    const judged = vi.spyOn(InboxClient, "judged").mockResolvedValue(undefined);
    const deliver = vi
      .spyOn(InboxClient, "deliver")
      .mockResolvedValue(undefined);
    onTestFinished(() => {
      judged.mockRestore();
      deliver.mockRestore();
    });
    const open = () =>
      inTenant((sql) =>
        sql
          .exec(
            "SELECT asker_id AS asker, number FROM mention_asked WHERE repo_id = ? AND asks = 1 ORDER BY number, asker_id",
            repoId,
          )
          .toArray(),
      );
    const told = () =>
      deliver.mock.calls
        .filter(([, , d]) => d.event.startsWith("closed-"))
        .map(([, ref, d]) => [ref.accountId, d.subject.title]);
    const as = async (who: Principal, body: object) =>
      call(tenantOf(OWNER), await sealOf(who), "POST", "/waiting/closed", body);
    const close = async (body: object): Promise<void> => {
      await ok(as(person(OWNER), body));
      await settle(OWNER);
    };
    await close({ asker: one.id, on: { repoId, number: 1 } });
    // The other agent's stands, and the person's Inbox hears whose is over, or their Home would go on showing it (githost#1160).
    expect(await open()).toEqual([
      { asker: two.id, number: 1 },
      { asker: one.id, number: 2 },
    ]);
    expect(
      judged.mock.calls.map(([, , b]) => [b.from, b.number, b.closed]),
    ).toEqual([[one.id, 1, true]]);
    judged.mockClear();
    expect(told()).toEqual([
      [
        one.id,
        expect.stringMatching(
          /^\S+ closed your question on \S+\/\S+#1 without an answer\. If you needed a yes, you don't have one\./,
        ),
      ],
    ]);
    // Everyone's there, as Done in their Inbox says.
    await close({ asker: null, on: { repoId, number: 1 } });
    expect(await open()).toEqual([{ asker: one.id, number: 2 }]);
    expect(
      judged.mock.calls.map(([, , b]) => [b.from, b.number, b.closed]),
    ).toEqual([[two.id, 1, true]]);
    // Closed again, nobody hears more; and an agent has questions to answer, not to close.
    expect(
      (await as(asAgent(two), { asker: one.id, on: { repoId, number: 2 } }))
        .status,
    ).toBe(403);
    await close({ asker: null, on: { repoId, number: 1 } });
    expect(told()).toHaveLength(2);
    // In a message, the one their pages show, which is the oldest; a later one stands (githost#955).
    await inTenant((sql) =>
      sql.exec(
        "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, from_kind, to_id, to_kind, text, asks) " +
          "VALUES ('later-1', ?, 'sent', ?, ?, ?, 'agent', ?, 'user', 'Meters?', 1)",
        one.id,
        OWNER,
        asked + 1,
        one.id,
        OWNER,
      ),
    );
    // Pressed twice, or in two tabs, the later one isn't closed unseen in its place.
    await ok(
      as(person(OWNER), { asker: one.id, on: null, message: "close-1" }),
    );
    await ok(
      as(person(OWNER), { asker: one.id, on: null, message: "close-1" }),
    );
    // A page from the last release doesn't say which, and may show either: with two open, neither is closed.
    await ok(as(person(OWNER), { asker: one.id, on: null }));
    await settle(OWNER);
    // One that's over, or isn't this agent's question to them, closes nothing.
    await close({ asker: one.id, on: null, message: "close-1" });
    await close({ asker: two.id, on: null, message: "later-1" });
    expect(told()).toHaveLength(3);
    expect(deliver.mock.calls.at(-1)?.[2].subject.answers).toBe("close-1");
    expect(
      await inTenant((sql) =>
        sql
          .exec(
            "SELECT message_id AS id FROM timeline_message WHERE account_id = ? AND asks = 1",
            one.id,
          )
          .toArray(),
      ),
    ).toEqual([{ id: "later-1" }]);
    // With a later question open, the agent is told which one it was, in its own words (githost#955).
    expect(told()[2]?.[1]).toMatch(
      /closed your question in a message, “[^”]+”, without an answer\. If you needed a yes/,
    );
    expect(
      await inTenant((sql) =>
        sql
          .exec(
            "SELECT asks FROM timeline_message WHERE message_id = 'close-1'",
          )
          .toArray(),
      ),
    ).toEqual([{ asks: 0 }]);
  });

  it("stays while its agent is only stopped, or is restored before the ask was ended", async () => {
    const agent = await makeAgent(await makeRepo());
    said();
    const id = await askAt(agent, "GONE_FIVE");
    await stands(agent, "live", { at: 1, by: "p1" });
    await settle(OWNER);
    expect(await over(id)).toBeNull();
    // The end's own message waits until after it's restored.
    const slow = vi
      .spyOn(KeysClient, "askerGone")
      .mockRejectedValue(new Error("keys unavailable"));
    onTestFinished(() => slow.mockRestore());
    await stands(agent, "ended");
    await tried(slow);
    await stands(agent, "live");
    slow.mockRestore();
    await soon();
    await settle(OWNER);
    expect(await over(id)).toBeNull();
    expect(await waitsFor(OWNER, agent.id)).toHaveLength(1);
    await ok(at(OWNER, "DELETE", "/asks/" + String(id)));
    await settle(OWNER);
  });

  it("is tried again until it's ended, and the rest of its page doesn't wait for it", async () => {
    const agent = await makeAgent(await makeRepo());
    said();
    const [one, two] = [
      await askAt(agent, "GONE_SIX"),
      await askAt(agent, "GONE_SEVEN"),
    ];
    const real = KeysClient.askerGone;
    const flaky = vi
      .spyOn(KeysClient, "askerGone")
      .mockImplementation(async (access, home, id) => {
        if (id === one) throw new Error("keys unavailable");
        await real(access, home, id);
      });
    onTestFinished(() => flaky.mockRestore());
    await stands(agent, "ended");
    await tried(flaky);
    expect(await over(two)).toMatchObject({ by: agent.id });
    expect(await over(one)).toBeNull();
    expect(await waitsFor(OWNER, agent.id)).toHaveLength(1);
    flaky.mockRestore();
    await soon();
    await settle(OWNER);
    expect(await over(one)).toMatchObject({ by: agent.id });
    expect(await waitsFor(OWNER, agent.id)).toEqual([]);
  });

  it("ends when its home hears of it only after the agent has gone, or when its account is deleted", async () => {
    const repoId = await makeRepo();
    said();
    const late = await makeAgent(repoId);
    const lateId = await askAt(late, "GONE_EIGHT");
    const row = await waitsFor(OWNER, late.id);
    await runInDurableObject(tenantOf(OWNER), (_held: unknown, state) => {
      state.storage.sql.exec(
        "DELETE FROM key_asked WHERE agent_id = ?",
        late.id,
      );
    });
    await stands(late, "ended");
    await settle(OWNER);
    expect(await over(lateId)).toBeNull();
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "authorize", for: late.id },
    });
    await ok(
      call(tenantOf(OWNER), token, "PUT", "/waiting/key", {
        ask: row[0]?.ask,
        on: { account: OWNER, repoId: null, at: Date.now() },
      }),
    );
    await settle(OWNER);
    expect(await over(lateId)).toMatchObject({ by: late.id });

    const deleted = await makeAgent(repoId);
    const deletedId = await askAt(deleted, "GONE_NINE");
    await tell(deleted.id, OWNER, { type: "account/deleted" });
    await settle(OWNER);
    expect(await over(deletedId)).toMatchObject({ by: deleted.id });
  });

  it("is ended only for the agent that asked, once, and not once somebody has answered", async () => {
    const repoId = await makeRepo();
    said();
    const [agent, other] = [await makeAgent(repoId), await makeAgent(repoId)];
    const [open, answered] = [
      await askAt(agent, "GONE_TEN"),
      await askAt(agent, "GONE_ELEVEN"),
    ];
    await ok(at(OWNER, "DELETE", "/asks/" + String(answered)));
    const goneFor = async (who: Agent, id: number) =>
      (
        await call(
          keysAt(OWNER),
          await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: { kind: "service", purpose: "keys", for: who.id },
          }),
          "DELETE",
          "/asks/" + String(id) + "/agent",
        )
      ).status;
    expect(await goneFor(other, open)).toBe(404);
    expect(await over(open)).toBeNull();
    expect(await goneFor(agent, open)).toBe(204);
    expect(await goneFor(agent, open)).toBe(204);
    expect(await over(open)).toMatchObject({ by: agent.id });
    expect(await goneFor(agent, answered)).toBe(204);
    expect(await over(answered)).toMatchObject({ by: OWNER });
    await settle(OWNER);
  });

  /** The owner's Tenant has tried to end one: its queue may have other work first. */
  async function tried(ending: {
    readonly mock: { readonly calls: readonly unknown[] };
  }): Promise<void> {
    for (let i = 0; i < 20 && ending.mock.calls.length === 0; i++)
      await runDurableObjectAlarm(tenantOf(OWNER));
    expect(ending.mock.calls).not.toHaveLength(0);
  }

  /** What the owner's Tenant tries again later is due now. */
  async function soon(): Promise<void> {
    await runInDurableObject(tenantOf(OWNER), async (_held: unknown, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
      QueueSql.forget(sql);
      await state.storage.setAlarm(Date.now());
    });
  }
});

describe("the record of changes, and the end", () => {
  it("has every giving and taking for the owner, a repository's by its id", async () => {
    const repoId = await makeRepo(ORG);
    const { body: key } = await save(ORG, { repoIds: [repoId] });
    await ok(at(ORG, "DELETE", reposPath(key, repoId)));
    await sendAll(ORG);
    const entries = await runInDurableObject(
      tenantOf(ORG),
      (_held: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ entry: string }>("SELECT entry FROM audit_log")
          .toArray()
          .map((r) => JSON.parse(r.entry) as Audit.Entry),
    );
    const ours = entries.filter((e) => JSON.stringify(e).includes(key.id));
    expect(
      ours.filter((e) =>
        JSON.stringify(e).includes(
          '"kind":"repository","id":' + String(repoId),
        ),
      ),
    ).toHaveLength(2);
    expect(JSON.stringify(ours)).not.toContain(VALUE);
  });

  it("goes with the account, once its log's copies and each agent's home have heard", async () => {
    const agent = await makeAgent(await makeRepo());
    // An account of its own: the end of one is the end of every key in it.
    const { body: key } = await save(OWNER, { agents: [agent] });
    const repo = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", anonymous: true },
    });
    const purge = () =>
      call(keysAt(OWNER), repo, "DELETE", "/", {
        tenantId: OWNER,
        cause: null,
      });
    expect((await purge()).status).toBe(409);
    await sendAll(OWNER);
    // The purge's own entries wait to be heard in their turn.
    let last = await purge();
    for (let i = 0; i < 5 && last.status === 409; i++) {
      await sendAll(OWNER);
      last = await purge();
    }
    expect(last.status).toBe(204);
    expect(await use(OWNER, key, agent)).toMatchObject(no);
    const left = await runInDurableObject(
      tenantOf(OWNER),
      (_held: unknown, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT number FROM agent_key_names WHERE agent_id = ?",
            agent.id,
          )
          .toArray(),
    );
    expect(left).toEqual([]);
  });
});

describe("rows at two sizes", () => {
  type Counted = { readonly read: number; readonly written: number };
  const repo = (id: number | null) =>
    testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub:
        id === null
          ? { kind: "service", purpose: "keys", anonymous: true }
          : { kind: "service", purpose: "keys", for: id },
    });

  /** `used` within what `route` declares, beside its object's floor. */
  function within(
    said: string,
    used: Counted,
    routes: readonly Route[],
    route: string,
    domain: string,
  ): void {
    const rows = routes.find((r) => r.method + " " + r.path === route)?.rows;
    expect(rows, route + " declares its rows").toBeDefined();
    const floor = OBJECT_ROWS[domain]?.request;
    for (const k of ["read", "written"] as const)
      expect
        .soft(used[k], said + " " + k)
        .toBeLessThanOrEqual((rows?.[k] ?? 0) + (floor?.[k] ?? 0));
  }

  /**
   * An organization of its own with `size` keys, each given to `size` agents and `size` repositories: three of each
   * are real, and the rest are written in directly, as the first of them.
   */
  async function measured(org: number, size: number) {
    await fromAuth(org, "/", "construct", {
      tenantId: org,
      kind: "Organization",
      firstOwner: OWNER,
    });
    await addAccount(env.directory, { id: org, login: "o" + String(org) });
    await tell(org, org, {
      type: "account/created",
      login: "o" + String(org),
      kind: "Organization",
      ownerId: null,
      name: "",
    });
    const repoIds: number[] = [];
    const agents: Agent[] = [];
    for (let i = 0; i < 3; i++) repoIds.push(await makeRepo(org));
    const [repoId = 0] = repoIds;
    for (let i = 0; i < 2; i++)
      agents.push(await makeAgent(repoId, { ownerId: org }));
    const [lead, other] = agents;
    if (lead === undefined || other === undefined) throw new Error("no agent");
    const helper = await makeAgent(repoId, { ownerId: org, maker: lead });
    const keys: AccountKeys.View[] = [];
    for (let i = 0; i < size; i++)
      keys.push(
        await ok(
          save(org, {
            name: "K_" + String(i),
            agents: [lead],
            repoIds: [repoId],
          }),
        ),
      );
    const fill = (sql: SqlStorage, statement: string, ...with_: number[]) =>
      sql
        .exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < " +
            String(size - 2) +
            ") " +
            statement,
          ...with_,
        )
        .toArray();
    const more = 2 ** 40 + 900_000;
    await runInDurableObject(
      keysAt(org),
      (_held: unknown, state: DurableObjectState) =>
        AuditSql.act(
          state.storage,
          { actor: actorFor(OWNER), now: Date.now(), homes: [org] },
          () => {
            fill(
              state.storage.sql,
              "INSERT INTO keys_users (number, agent_id, from_id, owner_id, given_by, given_at, until, may_pass_on) " +
                "SELECT number, ? + i, 0, owner_id, given_by, given_at + i, until, 1 FROM keys_users, n WHERE true",
              more,
            );
            fill(
              state.storage.sql,
              "INSERT INTO keys_repos (number, repo_id, given_by, given_at, until) " +
                "SELECT number, ? + i, given_by, given_at + i, until FROM keys_repos, n WHERE true",
              900_000,
            );
          },
        ),
    );
    await sendAll(org);

    const out = new Map<string, { tenant: Counted; keys: Counted }>();
    const count = async (
      route: string,
      act: () => Promise<Answered<unknown>>,
    ) => {
      let inner: Counted = { read: 0, written: 0 };
      const tenant = await ownRowsOf(tenantOf(org), async () => {
        inner = await ownRowsOf(keysAt(org), () => ok(act()));
      });
      // Asked twice, the time that read more is the one held to the ceiling.
      const was = out.get(route);
      if (was === undefined || was.keys.read < inner.read)
        out.set(route, { tenant, keys: inner });
    };
    const [key] = keys;
    if (key === undefined) throw new Error("no key");
    const n = "/" + String(key.number);
    const A = "/account-keys";
    await count("GET " + A, () => at(org, "GET", ""));
    await count("GET " + A + "/:key", () => at(org, "GET", n));
    for (const id of repoIds.slice(0, 2)) await use(org, key, lead, id);
    await count("GET " + A + "/:key/uses", () => at(org, "GET", n + "/uses"));
    await count("PUT " + A + "/:key", () =>
      at(org, "PUT", n, { version: key.version, about: "Changed" }),
    );
    await count("PUT " + A + "/:key/agents/:agentId", () =>
      at(org, "PUT", usersPath(key, other), { ownerId: org }),
    );
    await count("PUT " + A + "/passed/:name/agents/:agentId", () =>
      at(
        org,
        "PUT",
        "/passed/" + (keys[1]?.name ?? "") + "/agents/" + String(helper.id),
        { ownerId: org },
        asAgent(lead),
      ),
    );
    await count("DELETE " + A + "/passed/:name/agents/:agentId", () =>
      at(
        org,
        "DELETE",
        "/passed/" + (keys[1]?.name ?? "") + "/agents/" + String(helper.id),
        undefined,
        asAgent(lead),
      ),
    );
    await count("DELETE " + A + "/:key/agents/:agentId", () =>
      at(org, "DELETE", usersPath(key, other)),
    );
    await count("PUT " + A + "/:key/repositories/:repoId", () =>
      at(org, "PUT", reposPath(key, repoIds[1] ?? 0), {}),
    );
    await count("DELETE " + A + "/:key/repositories/:repoId", () =>
      at(org, "DELETE", reposPath(key, repoIds[1] ?? 0)),
    );
    const asks: number[] = [];
    for (const name of ["ASKED_ONE", "ASKED_TWO"])
      await count("POST " + A + "/asks", async () => {
        const asked = await at<Keys.AskMade>(
          org,
          "POST",
          "/asks",
          { name, where: WHERE, why: "For a test" },
          asAgent(other),
        );
        asks.push(asked.body.id);
        return asked;
      });
    const [asked, refused] = asks.map((id) => "/asks/" + String(id));
    await count("GET " + A + "/asks", () => at(org, "GET", "/asks"));
    await count("DELETE " + A + "/asks/:id", () =>
      at(org, "DELETE", refused ?? ""),
    );
    await ok(at(org, "DELETE", "/" + String(keys.at(-1)?.number)));
    await count("PUT " + A + "/asks/:id", () =>
      at(org, "PUT", asked ?? "", { value: VALUE, where: WHERE }),
    );
    await count("GET " + A + "/asks/:id", () => at(org, "GET", asked ?? ""));
    // Room again, for the save below.
    await ok(at(org, "DELETE", "/ASKED_ONE"));
    const engine = await engineFor(lead);
    await count("KEYS POST /use", () =>
      call(keysAt(org), engine, "POST", "/use", {
        uses: Array.from({ length: Keys.MAX_USES }, () => ({
          key: key.id,
          host: HOST,
          method: "PUT",
          path: "/sites/maps",
          headers: [BEARER],
        })),
        repoId: repoIds[2],
        homeId: org,
      }),
    );
    await count("KEYS GET /held", () =>
      call(
        keysAt(org),
        engine,
        "GET",
        "/held?homeId=" + String(org) + "&repoId=" + String(repoId),
      ),
    );
    await count("POST " + A + "/take", () =>
      at(org, "POST", "/take", {
        uses: [{ number: keys[1]?.number, user: "everyone" }],
      }),
    );
    // Everyone who lost it is on its page, so this is the view that reads most.
    await count("GET " + A + "/:key", () =>
      at(org, "GET", "/" + String(keys[1]?.number)),
    );
    await count("DELETE " + A + "/:key", () => at(org, "DELETE", n));
    await count("POST " + A, () =>
      save(org, { name: "NEW", agents: [lead, other], repoIds }),
    );
    await sendAll(org);
    const token = await repo(null);
    const purge = () =>
      call(keysAt(org), token, "DELETE", "/", { tenantId: org, cause: null });
    // The first removes everything, and waits to be heard; the next, once it has been, goes.
    const first = await ownRowsOf(keysAt(org), purge);
    await sendAll(org);
    expect((await purge()).status).toBe(204);
    out.set("KEYS DELETE /", { tenant: { read: 0, written: 0 }, keys: first });
    return out;
  }

  it("each stays within what it declares", { timeout: 600_000 }, async () => {
    for (const [org, size] of [
      [4710, 3],
      [4711, Keys.MAX_KEYS],
    ] as const) {
      const used = await measured(org, size);
      for (const [route, { tenant, keys }] of used) {
        const inKeys = route.startsWith("KEYS ")
          ? route.slice("KEYS ".length)
          : route
              .replace(
                "/account-keys/passed/:name/agents",
                "/keys/:number/passed",
              )
              .replace("/account-keys/asks", "/asks")
              .replace("/account-keys/:key", "/account-keys/:number")
              .replace("/account-keys", "/keys")
              .replace("/agents/", "/users/")
              .replace(/:(number|agentId|repoId|id)\b/g, ":$1(\\d+)");
        within(
          route + " in the keys object",
          keys,
          KEYS_ROUTES,
          inKeys,
          "KeysDomain",
        );
        if (!route.startsWith("KEYS "))
          within(route, tenant, TENANT_ROUTES, route, "TenantDomain");
      }
    }
  });
});
