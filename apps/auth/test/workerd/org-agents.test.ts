// "Agents: write": a person's fine-grained token that manages one organization's agents. Every
// credential here is made by auth's own routes and goes through the real POST /verify, so what the
// seal says about it is what's tested. The organization's owners are its fake Tenant's (worker.ts).
import type { Given } from "@githost/lib/agent-roles";
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Account from "../../src/account/account.ts";
import type { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Credential from "../../src/credential/credential.ts";
import * as EndingOps from "../../src/credential/ending-ops.ts";
import * as EndingSql from "../../src/credential/ending-sql.ts";
import * as NoticeSql from "../../src/notice/notice-sql.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makePast } from "./past-sessions.ts";
import {
  construct,
  ownsRepos,
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  setMembers,
} from "./replay.ts";

/** A token's limits: what write takes, in repositories 7 and 8. */
const LIMITS = {
  permissions: {
    contents: "write",
    issues: "write",
    pull_requests: "write",
    workflows: "write",
  },
  repositories: [7, 8],
};

const GIVEN: Given = { role: "write", repos: [7] };

const FULL = {
  name: "minted",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  expires: { kind: "default" },
};

const FINE = {
  ...FULL,
  ...LIMITS,
  name: "enroll",
  full: false,
  expires: { kind: "never" },
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

function text(value: unknown, ...path: string[]): string {
  const at = field(value, ...path);
  if (typeof at !== "string") throw new Error("no " + path.join("."));
  return at;
}

const stubOfId = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

async function call(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stubOfId(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw === "" ? null : JSON.parse(raw),
  };
}

const verify = (id: number, credential: string): Promise<Answer> =>
  call(id, credential, "POST", "/verify", {
    aud: ["api", "auth", "repo"],
    rid: "test",
    meter: null,
  });

/** The seal a front acts on for `credential`. */
async function sealFor(id: number, credential: string): Promise<string> {
  const { status, body } = await verify(id, credential);
  expect(status).toBe(200);
  return text(body, "seal");
}

/** A session `as` signed in to with an identity provider: its text. */
async function sessionOf(as: "person" | "stranger"): Promise<string> {
  const id = ACCOUNTS[as];
  const opened = await call(
    id,
    await serviceSeal("auth", "sign-in", { for: id }),
    "POST",
    "/sessions/oidc",
    {},
  );
  expect(opened.status).toBe(201);
  return text(opened.body, "session");
}

const signedIn = async (as: "person" | "stranger"): Promise<string> =>
  await sealFor(ACCOUNTS[as], await sessionOf(as));

/** The person's full token, made as they make one: its text and its id. */
async function fullToken(): Promise<{ token: string; tokenId: string }> {
  const made = await call(
    ACCOUNTS.person,
    await sessionOf("person"),
    "POST",
    "/tokens/full",
    { name: "full", expires: { kind: "default" } },
  );
  expect(made.status).toBe(201);
  return {
    token: text(made.body, "token"),
    tokenId: text(made.body, "view", "tokenId"),
  };
}

/** A token `as` makes signed in: its text, its id and its seal. */
async function makeToken(
  as: "person" | "stranger",
  change: Readonly<Record<string, unknown>> = {},
): Promise<{ token: string; tokenId: string; seal: string }> {
  const made = await call(ACCOUNTS[as], await signedIn(as), "POST", "/tokens", {
    ...FINE,
    agentsOrg: ACCOUNTS.org,
    ...change,
  });
  expect(made.status).toBe(201);
  const token = text(made.body, "token");
  return {
    token,
    tokenId: text(made.body, "view", "tokenId"),
    seal: await sealFor(ACCOUNTS[as], token),
  };
}

const agentBody = (name: string, given: Given | null = GIVEN) => ({
  name,
  displayName: null,
  budget: null,
  given,
});

/** An agent of the organization, made on `seal`. */
async function makeAgent(
  seal: string,
  name: string,
  given: Given | null = GIVEN,
): Promise<{ id: number; token: string }> {
  const made = await call(
    ACCOUNTS.org,
    seal,
    "POST",
    "/agents",
    agentBody(name, given),
  );
  expect(made.status).toBe(201);
  const id = field(made.body, "agent", "accountId");
  if (typeof id !== "number") throw new Error("no agent");
  return { id, token: text(made.body, "token", "token") };
}

/** The organization's Tenant says these agents hold a role past any token asked of. */
const holdBeyond = (ids: readonly number[]): Promise<void> =>
  runInDurableObject(
    env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
    (_instance, state) => state.storage.put("beyond", ids),
  );

const live = async (id: number, token: string): Promise<boolean> =>
  (await verify(id, token)).status === 200;

/** The agents recorded under a person's token `tokenId`, read on `seal`: the person's own, signed in, by default. */
async function recorded(
  tokenId: string,
  whose: "person" | "admin" = "person",
  seal?: string,
): Promise<unknown[]> {
  const page = await call(
    ACCOUNTS[whose],
    seal ?? (await signedIn("person")),
    "GET",
    "/tokens/" + tokenId + "/agents",
  );
  expect(page.status).toBe(200);
  const agents = field(page.body, "agents");
  return Array.isArray(agents)
    ? agents.map((a: unknown) => field(a, "agentId"))
    : [];
}

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  for (const account of ["org", "stranger"] as const)
    expect((await construct(account)).status).toBe(201);
  await ownsRepos("org", [7, 8, 9]);
  await holdBeyond([]);
});

describe("a person's token", () => {
  it("is made by the person themselves, on a full-access token, a browser it opened or an app they connected too, never a fine-grained token", async () => {
    const person = ACCOUNTS.person;
    const session = await signedIn("person");
    const { token: full } = await fullToken();
    const opened = await call(person, full, "POST", "/sessions", {});
    expect(opened.status).toBe(201);
    const fine = await makeToken("person");

    for (const [kind, seal] of [["a fine-grained token", fine.seal]] as const) {
      for (const body of [FULL, FINE])
        expect(
          (await call(person, seal, "POST", "/tokens", body)).status,
          kind,
        ).toBe(403);
      expect(
        (
          await call(
            person,
            seal,
            "POST",
            "/tokens/" + fine.tokenId + "/rotate",
          )
        ).status,
        kind,
      ).toBe(403);
    }
    for (const [kind, seal] of [
      ["a full token", await sealFor(person, full)],
      [
        "a session a token opened",
        await sealFor(person, text(opened.body, "session")),
      ],
      // Which is them (githost#583).
      ["an app they connected", await principalSeal("person", "session", true)],
    ] as const) {
      // A full one is made only on the text of their own session or token (POST /tokens/full).
      expect(
        (await call(person, seal, "POST", "/tokens", FULL)).status,
        kind,
      ).toBe(403);
      // Ending no later than the token it's made on.
      expect(
        (
          await call(person, seal, "POST", "/tokens", {
            ...FINE,
            expires: { kind: "default" },
          })
        ).status,
        kind,
      ).toBe(201);
    }
    // Signed in, they rotate it, and its limits carry over.
    const rotated = await call(
      person,
      session,
      "POST",
      "/tokens/" + fine.tokenId + "/rotate",
    );
    expect(rotated.status).toBe(201);
    expect(field(rotated.body, "view")).toMatchObject({
      agentsOrg: ACCOUNTS.org,
      expiresAt: null,
    });
  });

  it("may never end when it's fine-grained, and always ends when it's full", async () => {
    const session = await signedIn("person");
    const never = { expires: { kind: "never" } };
    const fine = await call(ACCOUNTS.person, session, "POST", "/tokens", {
      ...FINE,
      ...never,
    });
    expect(fine.status).toBe(201);
    expect(field(fine.body, "view", "expiresAt")).toBeNull();
    expect(
      (
        await call(
          ACCOUNTS.person,
          await sessionOf("person"),
          "POST",
          "/tokens/full",
          { name: "full", ...never },
        )
      ).status,
    ).toBe(422);
  });

  it("names an organization only when it's a person's fine-grained one", async () => {
    const session = await signedIn("person");
    const full = await call(ACCOUNTS.person, session, "POST", "/tokens", {
      ...FULL,
      agentsOrg: ACCOUNTS.org,
    });
    expect(full.status).toBe(422);
    expect((await construct("agent")).status).toBe(201);
    const agents = await call(ACCOUNTS.agent, session, "POST", "/tokens", {
      ...FINE,
      agentsOrg: ACCOUNTS.org,
    });
    expect(agents.status).toBe(422);
  });
});

describe("making an organization's agent on agents: write", () => {
  it("makes one given no more than the token gives, its maker its person, and records it under the token", async () => {
    const { seal, tokenId } = await makeToken("person");
    const { id, token } = await makeAgent(seal, "deployer");
    expect(await live(id, token)).toBe(true);
    const tree = await runInDurableObject(stubOfId(id), (_instance, state) =>
      AgentsSql.selectTree(state.storage.sql, id),
    );
    expect(tree?.creatorId).toBe(ACCOUNTS.person);
    expect(await recorded(tokenId)).toEqual([id]);
  });

  it("refuses a role, or a repository, past what the token gives, and makes one given nothing", async () => {
    const { seal } = await makeToken("person");
    const reader = await makeToken("person", {
      permissions: { contents: "write", issues: "write" },
    });
    for (const [as, given] of [
      [seal, { ...GIVEN, role: "maintain" }],
      [seal, { ...GIVEN, repos: [7, 9] }],
      [seal, { ...GIVEN, repos: "all" }],
      [reader.seal, { ...GIVEN, role: "triage" }],
    ] as const) {
      const refused = await call(
        ACCOUNTS.org,
        as,
        "POST",
        "/agents",
        agentBody("wide", given),
      );
      expect(
        [refused.status, field(refused.body, "message")],
        JSON.stringify(given),
      ).toEqual([
        422,
        expect.stringContaining("given: past what this token gives"),
      ]);
    }
    await makeAgent(seal, "fits", { role: "write", repos: [7, 8] });
    await makeAgent(reader.seal, "reads", { role: "read", repos: [8] });
    await makeAgent(seal, "bare", null);
  });

  it("is refused without the permission, for another organization, and for the person's own agents", async () => {
    const plain = await makeToken("person", { agentsOrg: null });
    const elsewhere = await makeToken("person", {
      agentsOrg: ACCOUNTS.stranger,
    });
    // A token naming the person themselves still makes none of their own agents.
    const own = await makeToken("person", { agentsOrg: ACCOUNTS.person });
    const org = await makeToken("person");
    for (const [owner, seal] of [
      [ACCOUNTS.org, plain.seal],
      [ACCOUNTS.org, elsewhere.seal],
      [ACCOUNTS.org, own.seal],
      [ACCOUNTS.person, own.seal],
      [ACCOUNTS.person, org.seal],
    ] as const)
      expect(
        (await call(owner, seal, "POST", "/agents", agentBody("no"))).status,
      ).toBe(403);
  });

  it("works only while its person owns the organization, asked each time", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "deployer");
    await setMembers("org", ["stranger"], ["person"]);
    expect(
      (await call(ACCOUNTS.org, seal, "POST", "/agents", agentBody("late")))
        .status,
    ).toBe(403);
    expect((await call(id, seal, "POST", "/tokens/replace")).status).toBe(403);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(403);
    // A member who never owned it makes one that does nothing.
    await setMembers("org", ["person"], ["stranger"]);
    const member = await makeToken("stranger");
    expect(
      (
        await call(
          ACCOUNTS.org,
          member.seal,
          "POST",
          "/agents",
          agentBody("no"),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(id, member.seal, "POST", "/tokens/replace")).status,
    ).toBe(403);
  });

  it("doesn't finish a half-made agent whose first attempt gave it otherwise", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "half");
    // As an attempt that stopped before its list row was marked made, which asked for more.
    await runInDurableObject(stubOfId(ACCOUNTS.org), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE OwnedAgent SET made = 0 WHERE accountId = ? RETURNING accountId",
          id,
        )
        .one();
    });
    await runInDurableObject(stubOfId(ACCOUNTS.org), (_instance, state) => {
      AgentsSql.setAsking(state.storage.sql, id, "something else");
    });
    expect(
      (await call(ACCOUNTS.org, seal, "POST", "/agents", agentBody("half")))
        .status,
    ).toBe(422);
  });
});

describe("a token with an end", () => {
  const DAY = 24 * 60 * 60_000;
  /** When a token an answer carries ends. */
  const endOf = (answer: Answer, ...path: string[]): unknown =>
    field(answer.body, ...path, "view", "expiresAt");

  it("makes agents that go on after it, and manages them, with tokens that end when it does", async () => {
    const at = Date.now() + 30 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const made = await call(
      ACCOUNTS.org,
      seal,
      "POST",
      "/agents",
      agentBody("worker"),
    );
    expect(made.status).toBe(201);
    expect(endOf(made, "token")).toBe(at);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const set = await call(id, seal, "PUT", "/starts", { mayStart: false });
    expect(set.status).toBe(200);
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(201);
    expect(endOf(replaced, "token")).toBe(at);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    // The agent's own log: its replacement token made and ended, and the revoke itself, each by the
    // person who did it.
    const entries = await runInDurableObject(stubOfId(id), (_instance, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 50).map((r) => r.entry),
    );
    const revoke = entries.findLast((e) => e.what === "agent");
    // Made by the person, and what it may start; that changed by them; then revoked.
    expect(
      entries
        .filter((e) => e.what === "agent" || e.what === "may-start")
        .map((e) => [
          e.what,
          e.by?.id,
          e.on.kind,
          e.before === null,
          e.what === "may-start"
            ? e.after?.["mayStart"]
            : (e.after?.["creator"] ?? null),
        ]),
    ).toEqual([
      ["agent", ACCOUNTS.person, "agent", true, ACCOUNTS.person],
      ["may-start", ACCOUNTS.person, "agent", true, true],
      ["may-start", ACCOUNTS.person, "agent", false, false],
      ["agent", ACCOUNTS.person, "agent", false, null],
    ]);
    expect([
      revoke?.by?.id,
      revoke?.before?.["revokedAt"],
      typeof revoke?.after?.["revokedAt"],
    ]).toEqual([ACCOUNTS.person, null, "number"]);
    const replacement = entries.findLast(
      (e) =>
        e.what === "token" && e.before === null && e.after?.["full"] === true,
    );
    const tokenId = replacement?.after?.["token"];
    expect(
      entries
        .filter((e) => e.what === "token" && e.before?.["token"] === tokenId)
        .map((e) => [e.by?.id, e.act === revoke?.act]),
    ).toEqual([[ACCOUNTS.person, true]]);
  });

  it("gives an agent that can't outlast it by any token of its own", async () => {
    const at = Date.now() + 30 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const { id, token } = await makeAgent(seal, "worker");
    const own = await sealFor(id, token);
    const mint = (expires: unknown) =>
      call(id, own, "POST", "/tokens", { ...FINE, expires });
    expect(endOf(await mint({ kind: "default" }))).toBe(at);
    expect(endOf(await mint({ kind: "at", at: at - DAY }))).toBe(at - DAY);
    for (const longer of [{ kind: "never" }, { kind: "at", at: at + 1 }]) {
      const refused = await mint(longer);
      expect(refused.status).toBe(422);
      expect(text(refused.body, "message")).toContain(
        new Date(at).toISOString(),
      );
    }
    // In one's agents, too.
    const child = await call(
      ACCOUNTS.org,
      own,
      "POST",
      "/agents",
      agentBody("child"),
    );
    expect(child.status).toBe(201);
    expect(endOf(child, "token")).toBe(at);
    // A web session it opens is as strong as the token, and its tokens and agents end no later.
    const opened = await call(id, token, "POST", "/sessions", {});
    const session = await sealFor(id, text(opened.body, "session"));
    const minted = await call(id, session, "POST", "/tokens", {
      ...FINE,
      expires: { kind: "default" },
    });
    expect(minted.status).toBe(201);
    expect(endOf(minted)).toBe(at);
    const other = await call(
      ACCOUNTS.org,
      session,
      "POST",
      "/agents",
      agentBody("other"),
    );
    expect(other.status).toBe(201);
    expect(endOf(other, "token")).toBe(at);
    // Its own rotation, last: the token goes on with the same end.
    const verified = await runInDurableObject(
      stubOfId(id),
      (_instance, state) =>
        state.storage.sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE name = 'first'",
          )
          .one().tokenId,
    );
    const rotated = await call(
      id,
      own,
      "POST",
      "/tokens/" + verified + "/rotate",
    );
    expect(rotated.status).toBe(201);
    expect(endOf(rotated)).toBe(at);
  });

  it("bounds a person's full-access token too, and nothing given signed in", async () => {
    const { token, tokenId } = await fullToken();
    const listed = await call(
      ACCOUNTS.person,
      await signedIn("person"),
      "GET",
      "/tokens",
    );
    const tokens = field(listed.body, "tokens");
    const end = Array.isArray(tokens)
      ? field(
          tokens.find((t: unknown) => field(t, "tokenId") === tokenId),
          "expiresAt",
        )
      : undefined;
    expect(typeof end).toBe("number");
    const full = await sealFor(ACCOUNTS.person, token);
    const { id } = await makeAgent(full, "worker");
    const first = await runInDurableObject(stubOfId(id), (_instance, state) =>
      state.storage.sql
        .exec<{ expiresAt: number | null }>("SELECT expiresAt FROM Token")
        .one(),
    );
    expect(first.expiresAt).toBe(end);
    // Restored on it, the new token ends with it; restored signed in, never.
    expect((await call(id, full, "POST", "/revoke")).status).toBe(200);
    expect(endOf(await call(id, full, "POST", "/restore"), "token")).toBe(end);
    const session = await signedIn("person");
    expect((await call(id, session, "POST", "/revoke")).status).toBe(200);
    expect(
      endOf(await call(id, session, "POST", "/restore"), "token"),
    ).toBeNull();
  });

  it("opens no web session that outlasts it", async () => {
    const at = Date.now() + 60_000;
    const made = await call(
      ACCOUNTS.person,
      await sessionOf("person"),
      "POST",
      "/tokens/full",
      { name: "brief", expires: { kind: "at", at } },
    );
    const opened = await call(
      ACCOUNTS.person,
      text(made.body, "token"),
      "POST",
      "/sessions",
      {},
    );
    expect(field(opened.body, "expiresAt")).toBe(at);
  });
});

describe("the warning before agents' tokens run out", () => {
  const DAY = 24 * 60 * 60_000;

  const inAccount = async <T>(
    id: number,
    use: (context: Account.Context) => T | Promise<T>,
  ): Promise<T> =>
    await runInDurableObject(stubOfId(id), async (instance: AccountDomain) => {
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("no account");
      return await use(context);
    });

  /** The agent wakes at `now`, as its queue would wake it. */
  const wake = async (id: number, now: number): Promise<void> => {
    await inAccount(id, async (context) => {
      const held = EndingSql.selectWake(context.sql, id);
      await EndingOps.wake(context, held?.generation ?? 0, now);
    });
  };

  const wakeDue = async (id: number): Promise<number | undefined> =>
    await inAccount(id, ({ sql }) => EndingSql.selectWake(sql, id)?.dueAt);

  /** The person's notices once the group's is written. */
  const told = async (
    at: number,
    warning: "week" | "day",
  ): Promise<readonly string[]> =>
    await inAccount(ACCOUNTS.person, (context) => {
      const before = NoticeSql.selectNotices(context.sql, null, 50).length;
      EndingOps.tell(context, at, warning, Date.now(), false);
      const after = NoticeSql.selectNotices(context.sql, null, 50);
      return after.slice(0, after.length - before).map((n) => n.title);
    });

  it("comes a week before and the day before, once for all whose tokens end together", async () => {
    const at = Date.now() + 8 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const a = await makeAgent(seal, "one");
    const b = await makeAgent(seal, "two");
    const kid = await makeAgent(await sealFor(a.id, a.token), "kid");
    const ids = [a.id, b.id, kid.id];
    for (const id of ids) {
      expect(await wakeDue(id)).toBe(at - 7 * DAY);
      // Told twice, it's counted once.
      await wake(id, at - 7 * DAY);
    }
    const [week, ...more] = await told(at, "week");
    expect(more).toEqual([]);
    expect(week).toMatch(
      /^The tokens of 3 agents end on \w+ \d+, \d{4}\. They pause then, with their work where it is\.$/,
    );
    expect(await told(at, "week")).toEqual([]);
    for (const id of ids) {
      expect(await wakeDue(id)).toBe(at - DAY);
      await wake(id, at - DAY);
    }
    expect(await told(at, "day")).toHaveLength(1);
  });

  it("counts no agent with a token that lasts longer, and none that's revoked", async () => {
    const at = Date.now() + 8 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const stays = await makeAgent(seal, "stays");
    const carried = await makeAgent(seal, "carried");
    const gone = await makeAgent(seal, "gone");
    const session = await signedIn("person");
    expect(
      (await call(carried.id, session, "POST", "/tokens/replace")).status,
    ).toBe(201);
    expect((await call(gone.id, session, "POST", "/revoke")).status).toBe(200);
    for (const { id } of [stays, carried, gone]) await wake(id, at - 7 * DAY);
    expect(await told(at, "week")).toEqual([
      expect.stringMatching(/^The token of \S+\/stays ends on /),
    ]);
  });

  it("says nothing of an agent whose token never ends", async () => {
    const { id } = await makeAgent(await signedIn("person"), "endless");
    expect(await wakeDue(id)).toBeUndefined();
  });
});

describe("carrying an agent on", () => {
  const DAY = 24 * 60 * 60_000;
  const carry = (id: number, seal: string, expiresAt: number) =>
    call(id, seal, "PUT", "/tokens/end", { expiresAt });
  /** Its tokens ran out: their end is put in the past, as time would. */
  const runOut = async (id: number, at: number): Promise<void> => {
    await runInDurableObject(stubOfId(id), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec(
          "UPDATE Token SET expiresAt = ? WHERE expiresAt IS NOT NULL",
          at,
        );
      });
    });
  };

  it("brings back the token it has once it ran out, for its owner signed in", async () => {
    const { seal } = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token } = await makeAgent(seal, "worker");
    await runOut(id, Date.now() - DAY);
    expect(await live(id, token)).toBe(false);
    const until = Date.now() + 90 * DAY;
    const done = await carry(id, await signedIn("person"), until);
    expect(done).toMatchObject({ status: 200, body: { expiresAt: until } });
    expect(await live(id, token)).toBe(true);
  });

  /** The person's list, as their page reads it. */
  const listed = async (): Promise<unknown> =>
    field(
      (
        await call(
          ACCOUNTS.person,
          await signedIn("person"),
          "GET",
          "/tokens/ending",
        )
      ).body,
      "agents",
    );
  /** The agent wakes at `now`, and tells its person what its tokens' end calls for. */
  const wakes = async (id: number, now: number): Promise<void> => {
    await runInDurableObject(
      stubOfId(id),
      async (instance: AccountDomain): Promise<void> => {
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("no account");
        const held = EndingSql.selectWake(context.sql, id);
        await EndingOps.wake(context, held?.generation ?? 0, now);
      },
    );
  };
  const press = async (by: string, agents: readonly number[], until: number) =>
    (
      await call(ACCOUNTS.person, by, "PUT", "/tokens/ending", {
        agents,
        expiresAt: until,
      })
    ).status;

  it("takes one press for the whole list, past one that can't answer, and no fine-grained token's", async () => {
    const at = Date.now() + 2 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const ids: number[] = [];
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])
      ids.push((await makeAgent(seal, name)).id);
    for (const id of ids) await wakes(id, Date.now());
    expect(await listed()).toHaveLength(ids.length);
    const session = await signedIn("person");
    // Revoked since: nothing to carry on, so it leaves the list.
    const gone = ids.at(-1) ?? 0;
    expect((await call(gone, session, "POST", "/revoke")).status).toBe(200);
    // The first can't answer for now: its tokens' table is out of reach. It's asked again later, after
    // the rest, which take more than one step.
    const broken = ids[0] ?? 0;
    const rename = async (from: string, to: string): Promise<void> => {
      await runInDurableObject(stubOfId(broken), (_instance, state) => {
        state.storage.sql.exec("ALTER TABLE " + from + " RENAME TO " + to);
      });
    };
    await rename("Token", "TokenAway");
    expect(await press(seal, ids, at + 90 * DAY)).toBe(403);
    expect(await press(session, ids, at + 90 * DAY)).toBe(202);
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(stubOfId(ACCOUNTS.person));
    expect(await listed()).toMatchObject([
      { agentId: broken, until: at + 90 * DAY, refused: null },
    ]);
    await rename("TokenAway", "Token");
    await runInDurableObject(
      stubOfId(ACCOUNTS.person),
      async (instance: AccountDomain): Promise<void> => {
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("no account");
        await EndingOps.carryStep(context, 0);
      },
    );
    expect(await listed()).toEqual([]);
  });

  it("forgets an agent that's given a token that lasts longer", async () => {
    const at = Date.now() + 2 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const { id } = await makeAgent(seal, "worker");
    await wakes(id, Date.now());
    expect(await listed()).toMatchObject([{ agentId: id, madeWith: null }]);
    const session = await signedIn("person");
    expect((await call(id, session, "POST", "/tokens/replace")).status).toBe(
      201,
    );
    await wakes(id, Date.now());
    expect(await listed()).toEqual([]);
  });

  it("marks what a token revoked since made, and what those agents made, and puts it first", async () => {
    const at = Date.now() + 2 * DAY;
    const ends = { expires: { kind: "at", at } };
    const kept = await makeToken("person", ends);
    const stolen = await makeToken("person", ends);
    const mine = await makeAgent(kept.seal, "a-mine");
    const theirs = await makeAgent(stolen.seal, "theirs");
    const child = await makeAgent(
      await sealFor(theirs.id, theirs.token),
      "theirs-too",
    );
    for (const { id } of [mine, theirs, child]) await wakes(id, Date.now());
    const revoked = await call(
      ACCOUNTS.person,
      await signedIn("person"),
      "DELETE",
      "/tokens/" + stolen.tokenId,
    );
    expect(revoked.status).toBe(204);
    expect(await listed()).toMatchObject([
      // Among the marked, by login.
      { agentId: child.id, madeWith: "revoked" },
      { agentId: theirs.id, madeWith: "revoked" },
      { agentId: mine.id, madeWith: null },
    ]);
  });

  it("leaves an agent told of before its givers were kept unchecked, until it says them", async () => {
    const at = Date.now() + 2 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const { id } = await makeAgent(seal, "older");
    await wakes(id, Date.now());
    // As a row written before 0015-ending-givers.
    await runInDurableObject(stubOfId(ACCOUNTS.person), (_instance, state) => {
      state.storage.sql.exec("UPDATE EndingAgent SET givers = NULL");
    });
    expect(await listed()).toMatchObject([
      { agentId: id, givenWith: "unknown" },
    ]);
    // Its next warning says them: none here.
    await wakes(id, at - DAY);
    expect(await listed()).toMatchObject([{ agentId: id, givenWith: null }]);
  });

  it("marks what another owner's token gave, once they revoke it, and what those agents made", async () => {
    const at = Date.now() + 2 * DAY;
    const ends = { expires: { kind: "at", at } };
    await setMembers("org", ["person", "stranger"], []);
    const own = await makeToken("person", ends);
    const theirs = await makeToken("stranger", ends);
    const mine = await makeAgent(own.seal, "a-mine");
    const given = await makeAgent(own.seal, "given");
    const replaced = await call(
      given.id,
      theirs.seal,
      "POST",
      "/tokens/replace",
    );
    expect(replaced.status).toBe(201);
    const child = await makeAgent(
      await sealFor(given.id, text(replaced.body, "token", "token")),
      "given-too",
    );
    for (const { id } of [mine, given, child]) await wakes(id, Date.now());
    const fine = { madeWith: null, givenWith: null };
    const like = (row: Readonly<Record<string, unknown>>): unknown =>
      expect.objectContaining(row);
    /** The list as it's read, and in order: those to look at first, then the rest. */
    const first = async (): Promise<readonly number[][]> => {
      const read: unknown = await listed();
      if (!Array.isArray(read)) throw new Error("no list");
      const agents: readonly unknown[] = read;
      const ids = (rows: readonly unknown[]): number[] =>
        rows.map((a) => Number(field(a, "agentId"))).toSorted((x, y) => x - y);
      const marked = agents.filter((a) => field(a, "givenWith") !== null);
      const rest = agents.filter((a) => field(a, "givenWith") === null);
      expect(agents.slice(0, marked.length)).toEqual(marked);
      return [ids(marked), ids(rest)];
    };
    expect(await listed()).toEqual(
      expect.arrayContaining(
        [mine, given, child].map(({ id }) => like({ agentId: id, ...fine })),
      ),
    );
    // Revoked after the agents told their person: the list asks as it's read.
    const revoked = await call(
      ACCOUNTS.stranger,
      await signedIn("stranger"),
      "DELETE",
      "/tokens/" + theirs.tokenId,
    );
    expect(revoked.status).toBe(204);
    const both = [given.id, child.id].toSorted((x, y) => x - y);
    expect(await first()).toEqual([both, [mine.id]]);
    expect(await listed()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: given.id,
          madeWith: null,
          givenWith: "revoked",
        }),
        expect.objectContaining({
          agentId: child.id,
          madeWith: null,
          givenWith: "revoked",
        }),
      ]),
    );
    // An owner whose Account can't say leaves them to be looked at, never fine.
    await runInDurableObject(
      stubOfId(ACCOUNTS.stranger),
      (_instance, state) => {
        state.storage.sql.exec("ALTER TABLE TokenAgent RENAME TO Away");
      },
    );
    expect(await first()).toEqual([both, [mine.id]]);
    expect(await listed()).toEqual(
      expect.arrayContaining(
        [given, child].map(({ id }) =>
          like({ agentId: id, givenWith: "unknown" }),
        ),
      ),
    );
  });

  it("is refused to a fine-grained token, the agent and a stranger, and taken from the person's full token and a browser it opened", async () => {
    const full = await fullToken();
    const limited = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token } = await makeAgent(limited.seal, "worker");
    const opened = await call(
      ACCOUNTS.person,
      full.token,
      "POST",
      "/sessions",
      {},
    );
    expect(opened.status).toBe(201);
    for (const seal of [
      limited.seal,
      await sealFor(id, token),
      await signedIn("stranger"),
    ])
      expect((await carry(id, seal, Date.now() + 90 * DAY)).status).toBe(403);
    for (const seal of [
      await sealFor(ACCOUNTS.person, full.token),
      await sealFor(ACCOUNTS.person, text(opened.body, "session")),
    ])
      expect((await carry(id, seal, Date.now() + 90 * DAY)).status).toBe(200);
  });

  it("never brings back a token that was replaced or revoked, and goes no further than a year", async () => {
    const { seal } = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token: first } = await makeAgent(seal, "worker");
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    const token = text(replaced.body, "token", "token");
    await runOut(id, Date.now() - DAY);
    const session = await signedIn("person");
    expect((await carry(id, session, Date.now() + 400 * DAY)).status).toBe(422);
    expect((await carry(id, session, Date.now() + 90 * DAY)).status).toBe(200);
    expect(await live(id, token)).toBe(true);
    expect(await live(id, first)).toBe(false);
    expect((await call(id, session, "POST", "/revoke")).status).toBe(200);
    expect((await carry(id, session, Date.now() + 99 * DAY)).status).toBe(409);
  });
});

describe("replacing an agent's token", () => {
  it("ends the old tokens and the sessions they opened, and keeps the agent, what it may do and its children", async () => {
    const { seal, tokenId } = await makeToken("person");
    const { id, token } = await makeAgent(seal, "deployer");
    const opened = await call(id, token, "POST", "/sessions", {});
    expect(opened.status).toBe(201);
    const session = text(opened.body, "session");
    const second = await call(
      id,
      await sealFor(id, token),
      "POST",
      "/tokens",
      FINE,
    );
    expect(second.status).toBe(201);
    const version = async (): Promise<number | undefined> =>
      await runInDurableObject(
        stubOfId(id),
        (_instance, state) =>
          AgentsSql.selectStanding(state.storage.sql, id)?.version,
      );
    const before = (await version()) ?? 0;

    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(201);
    expect(field(replaced.body, "agent")).toMatchObject({
      accountId: id,
      name: "deployer",
      revoked: false,
    });
    expect(field(replaced.body, "token", "view")).toMatchObject({
      full: true,
      expiresAt: null,
    });
    expect(await live(id, token)).toBe(false);
    expect(await live(id, session)).toBe(false);
    expect(await live(id, text(second.body, "token"))).toBe(false);
    expect(await live(id, text(replaced.body, "token", "token"))).toBe(true);
    expect(await version()).toBe(before + 1);
    expect(await recorded(tokenId)).toEqual([id]);
  });

  it("is refused for an agent with a role past the token's, and to anyone but its owner", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const wide = await makeAgent(session, "wide", { ...GIVEN, repos: "all" });
    const wider = await makeAgent(session, "wider", { ...GIVEN, repos: [9] });
    // Their home says, by their roles there as they stand.
    await holdBeyond([wide.id, wider.id]);
    const within = await makeAgent(session, "within");
    for (const { id, token } of [wide, wider]) {
      const refused = await call(id, seal, "POST", "/tokens/replace");
      expect(refused).toMatchObject({
        status: 403,
        body: { type: "agent-out-of-reach" },
      });
      expect(await live(id, token)).toBe(true);
    }
    // The agent itself never does, nor another person.
    for (const other of [
      await sealFor(within.id, within.token),
      await signedIn("stranger"),
    ])
      expect(
        (await call(within.id, other, "POST", "/tokens/replace")).status,
      ).toBe(403);
    expect(await live(within.id, within.token)).toBe(true);
    // An owner signed in replaces any of them, with no token to record it under.
    expect(
      (await call(wide.id, session, "POST", "/tokens/replace")).status,
    ).toBe(201);
    // And so does an app they connected, which is them (githost#583).
    expect(
      (
        await call(
          wider.id,
          await principalSeal("person", "session", true),
          "POST",
          "/tokens/replace",
        )
      ).status,
    ).toBe(201);
  });

  it("says whether an agent may start agents only for one within the token", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const wide = await makeAgent(session, "wide");
    const within = await makeAgent(session, "within");
    await holdBeyond([wide.id]);
    const set = (id: number, by: string) =>
      call(id, by, "PUT", "/starts", { mayStart: false });
    expect(await set(wide.id, seal)).toMatchObject({
      status: 403,
      body: { type: "agent-out-of-reach" },
    });
    expect((await set(within.id, seal)).status).toBe(200);
    expect((await set(wide.id, session)).status).toBe(200);
  });

  it("takes an owner signed in once it, or an agent under it, has a saved key; a limited token is refused", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const keyed = await makeAgent(session, "keyed");
    const lead = await makeAgent(session, "lead");
    const neither = await makeAgent(session, "neither");
    const atHome = async (name: string, value: unknown): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
        async (_instance, state) => {
          await state.storage.put(name, value);
        },
      );
    };
    await atHome("keyed", { given: [keyed.id], above: [lead.id] });
    for (const { id, token } of [keyed, lead]) {
      expect(await call(id, seal, "POST", "/tokens/replace")).toMatchObject({
        status: 403,
        body: { type: "agent-has-keys" },
      });
      expect(await live(id, token)).toBe(true);
    }
    // Its home can't say: nothing is replaced.
    await atHome("down", true);
    expect(
      (await call(neither.id, seal, "POST", "/tokens/replace")).status,
    ).toBe(503);
    expect(await live(neither.id, neither.token)).toBe(true);
    expect(
      (await call(neither.id, seal, "POST", "/tokens/replace")).status,
    ).toBe(201);
    for (const { id } of [keyed, lead, neither])
      expect((await call(id, session, "POST", "/tokens/replace")).status).toBe(
        201,
      );
  });

  it("is listed with who made each token, and whether they made it with a token", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const made = async (
      id: number,
    ): Promise<{ madeBy: number | null; madeWith: string | null }[]> => {
      const answer = await call(id, session, "GET", "/tokens");
      expect(answer.status).toBe(200);
      const { tokens } = answer.body as Credential.TokenList;
      return tokens
        .filter((t) => t.revokedAt === null)
        .map(({ madeBy, madeWith }) => ({ madeBy, madeWith }));
    };
    const byToken = { madeBy: ACCOUNTS.person, madeWith: "token" };
    const signed = { madeBy: ACCOUNTS.person, madeWith: "signed-in" };
    // A new agent's first token, by what its creator presented.
    const one = await makeAgent(session, "one");
    const two = await makeAgent(seal, "two");
    expect(await made(one.id)).toEqual([signed]);
    expect(await made(two.id)).toEqual([byToken]);
    // Replaced, rotated, and restored.
    expect((await call(one.id, seal, "POST", "/tokens/replace")).status).toBe(
      201,
    );
    expect(await made(one.id)).toEqual([byToken]);
    expect((await call(two.id, session, "POST", "/revoke")).status).toBe(200);
    expect((await call(two.id, session, "POST", "/restore")).status).toBe(200);
    expect(await made(two.id)).toEqual([signed]);
    // One it made for itself, on the token it holds.
    const three = await makeAgent(session, "three");
    const own = await sealFor(three.id, three.token);
    const { tokens } = (await call(three.id, session, "GET", "/tokens"))
      .body as Credential.TokenList;
    expect(
      (
        await call(
          three.id,
          own,
          "POST",
          "/tokens/" + String(tokens[0]?.tokenId) + "/rotate",
        )
      ).status,
    ).toBe(201);
    expect(await made(three.id)).toEqual([
      { madeBy: three.id, madeWith: "token" },
    ]);
  });

  it("says in a token's claim when its own person made it signed in, and never otherwise", async () => {
    // The seal's payload: v2.<base64url JSON>.<signature>.
    const credentialIn = (seal: string): unknown => {
      const payload = seal.split(".")[1] ?? "";
      const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
      return (JSON.parse(json) as { sub: { credential: unknown } }).sub
        .credential;
    };
    const { seal } = await makeToken("person");
    expect(credentialIn(seal)).toMatchObject({ madeSignedIn: true });
    const full = await sealFor(ACCOUNTS.person, (await fullToken()).token);
    expect(credentialIn(full)).toMatchObject({ madeSignedIn: true });
    // One made with their token is theirs too, and says it wasn't made signed in.
    const byToken = await call(ACCOUNTS.person, full, "POST", "/tokens", {
      ...FINE,
      expires: { kind: "default" },
    });
    expect(byToken.status).toBe(201);
    expect(
      credentialIn(await sealFor(ACCOUNTS.person, text(byToken.body, "token"))),
    ).not.toHaveProperty("madeSignedIn");
    // An agent's, made by its person signed in: not its own person's.
    const agent = await makeAgent(await signedIn("person"), "keyless");
    expect(
      credentialIn(await sealFor(agent.id, agent.token)),
    ).not.toHaveProperty("madeSignedIn");
  });

  it("is made, changed and renewed for a person only by them: not by a site administrator", async () => {
    const theirs = await makeToken("person");
    const admins = [
      await principalSeal("admin", "session"),
      await sealFor(
        ACCOUNTS.admin,
        await rawToken("admin", "personal", "admin"),
      ),
    ];
    for (const admin of admins) {
      const asks = [
        ["POST", "/tokens", { ...FINE, agentsOrg: ACCOUNTS.org }],
        ["POST", "/tokens/" + theirs.tokenId + "/rotate", null],
        ["PATCH", "/tokens/" + theirs.tokenId, { name: "renamed" }],
      ] as const;
      for (const [method, path, body] of asks)
        expect(
          (await call(ACCOUNTS.person, admin, method, path, body)).status,
          method + " " + path,
        ).toBe(403);
    }
    // Ending one gives nobody anything, so an administrator still may.
    expect(
      (
        await call(
          ACCOUNTS.person,
          admins[0] ?? "",
          "DELETE",
          "/tokens/" + theirs.tokenId,
        )
      ).status,
    ).toBe(204);
  });

  it("is made and rotated on its owner's token though they administer the site too, and ended on any administrator's", async () => {
    const { id } = await makeAgent(await signedIn("person"), "kept");
    const promoted = await call(
      ACCOUNTS.person,
      await serviceSeal("auth", "claim", { for: ACCOUNTS.person }),
      "PUT",
      "/site-admin",
      { siteAdmin: true },
    );
    expect([promoted.status, field(promoted.body, "siteAdmin")]).toEqual([
      200,
      true,
    ]);
    const owner = await sealFor(ACCOUNTS.person, (await fullToken()).token);
    // No longer than the token it's made on.
    const ends = { ...FINE, expires: { kind: "default" } };
    const made = await call(id, owner, "POST", "/tokens", ends);
    expect(made.status).toBe(201);
    const rotated = await call(
      id,
      owner,
      "POST",
      "/tokens/" + text(made.body, "view", "tokenId") + "/rotate",
    );
    expect(rotated.status).toBe(201);
    // Nor does it change what their token that manages the organization's agents does: make one, and
    // replace its token.
    const { seal: manages } = await makeToken("person");
    const helper = await makeAgent(manages, "helper");
    expect(
      (await call(helper.id, manages, "POST", "/tokens/replace")).status,
    ).toBe(201);
    // Another administrator's full-access token is them: it makes none here, and ends this one.
    const admin = await sealFor(
      ACCOUNTS.admin,
      await rawToken("admin", "personal", "admin"),
    );
    expect((await call(id, admin, "POST", "/tokens", ends)).status).toBe(403);
    const token = text(rotated.body, "token");
    expect(await live(id, token)).toBe(true);
    const ended = await call(
      id,
      admin,
      "DELETE",
      "/tokens/" + text(rotated.body, "view", "tokenId"),
    );
    expect(ended.status).toBe(204);
    expect(await live(id, token)).toBe(false);
    // Restored on it, the agent comes back with no token, so it isn't one of those the token gave one.
    expect((await call(id, admin, "POST", "/revoke")).status).toBe(200);
    const restored = await call(id, admin, "POST", "/restore");
    expect([restored.status, field(restored.body, "token")]).toEqual([
      200,
      null,
    ]);
    expect(await recorded("t-personal", "admin", admin)).not.toContain(id);
  });

  it("never restores: a revoked or a retired agent is 409", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "deployer");
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(409);
    // The words docs/api/accounts.md promises for minting a revoked agent's token (githost#11).
    expect(field(replaced.body, "message")).toBe("agent revoked");
    expect((await call(id, seal, "POST", "/restore")).status).toBe(403);
    const session = await signedIn("person");
    const gone = await makeAgent(session, "gone");
    expect(
      (await call(gone.id, seal, "POST", "/retire", { reason: null })).status,
    ).toBe(403);
    expect(
      (await call(gone.id, session, "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    const retired = await call(gone.id, seal, "POST", "/tokens/replace");
    expect(retired.status).toBe(409);
    expect(field(retired.body, "message")).toBe("agent revoked");
  });
});

describe("revoking on agents: write", () => {
  it("stops an agent in reach and the agents it made, and none out of reach", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const { id, token } = await makeAgent(seal, "lead");
    const child = await makeAgent(session, "child", null);
    // `lead` made `child`, as its Account records it.
    const added = await call(
      id,
      await serviceSeal("auth", "tree", { for: id }),
      "POST",
      "/tree/children",
      { childId: child.id, tokenId: null },
    );
    expect(added.status).toBe(204);
    await runInDurableObject(stubOfId(child.id), (_instance, state) => {
      AgentsSql.rechain(
        state.storage.sql,
        child.id,
        ACCOUNTS.person,
        {
          creatorId: id,
          chain: [id, ACCOUNTS.person],
        },
        Date.now(),
      );
    });
    const outside = await makeAgent(session, "outside");
    // Neither the child nor this one is within the token.
    await holdBeyond([child.id, outside.id]);

    expect((await call(outside.id, seal, "POST", "/revoke")).status).toBe(403);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    expect(await live(id, token)).toBe(false);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stubOfId(id));
    // The token couldn't reach the child alone; the cascade takes it.
    expect(await live(child.id, child.token)).toBe(false);
    expect(await live(outside.id, outside.token)).toBe(true);
  });

  it("of the token leaves the agents it made working, and still lists them", async () => {
    const { seal, tokenId, token } = await makeToken("person");
    const made = await makeAgent(seal, "deployer");
    const session = await signedIn("person");
    expect(
      (await call(ACCOUNTS.person, session, "DELETE", "/tokens/" + tokenId))
        .status,
    ).toBe(204);
    expect(await live(ACCOUNTS.person, token)).toBe(false);
    expect(await live(made.id, made.token)).toBe(true);
    expect(await recorded(tokenId)).toEqual([made.id]);
  });
});

describe("a token whose end has moved closer since its seal was made", () => {
  const NEAR = 5 * 60_000;
  /** `tokenId`'s end at `id`, which its person moves to `at`: a seal made before still says the old one. */
  const moveEnd = async (id: number, tokenId: string, at: number) => {
    const moved = await call(
      id,
      await signedIn("person"),
      "PATCH",
      "/tokens/" + tokenId,
      { expiresAt: at },
    );
    expect(moved.status).toBe(200);
  };
  const endIn = (answer: Answer, ...path: string[]): unknown =>
    field(answer.body, ...path, "view", "expiresAt");

  it("gives an agent none that outlasts it, however it's given", async () => {
    const person = ACCOUNTS.person;
    const { token, tokenId } = await fullToken();
    const session = await signedIn("person");
    const [old, gone] = [
      await makeAgent(session, "old"),
      await makeAgent(session, "gone"),
    ];
    const seal = await sealFor(person, token);
    const at = Date.now() + NEAR;
    await moveEnd(person, tokenId, at);

    const theirs = await call(
      ACCOUNTS.org,
      seal,
      "POST",
      "/agents",
      agentBody("theirs"),
    );
    expect(theirs.status).toBe(201);
    expect(endIn(theirs, "token")).toBe(at);
    const own = await call(
      person,
      seal,
      "POST",
      "/agents",
      agentBody("own", null),
    );
    expect(own.status).toBe(201);
    expect(endIn(own, "token")).toBe(at);

    const fine = await call(person, seal, "POST", "/tokens", {
      ...FINE,
      expires: { kind: "default" },
    });
    expect(fine.status).toBe(201);
    expect(endIn(fine)).toBe(at);

    const given = await call(old.id, seal, "POST", "/tokens", {
      ...FULL,
      name: "given",
    });
    expect(given.status).toBe(403);
    const replaced = await call(old.id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(201);
    expect(endIn(replaced, "token")).toBe(at);
    expect((await call(gone.id, session, "POST", "/revoke")).status).toBe(200);
    const restored = await call(gone.id, seal, "POST", "/restore");
    expect(restored.status).toBe(200);
    expect(endIn(restored, "token")).toBe(at);
  });

  it("is looked up a fixed few times as it makes a person's own agent, within the route's rows", async () => {
    const person = ACCOUNTS.person;
    const seal = await sealFor(person, (await fullToken()).token);
    // The first takes a block of ids.
    for (const name of ["first", "second"]) {
      const count = await countRowsAt("person");
      const made = await call(
        person,
        seal,
        "POST",
        "/agents",
        agentBody(name, null),
      );
      expect(made.status).toBe(201);
      const rows = count();
      const looked = rows.statements.filter(
        ({ query }) => query.startsWith("SELECT") && / FROM Token /.test(query),
      );
      expectWithinRoute("POST /agents", rows);
      expect(looked.length).toBeLessThanOrEqual(2);
    }
  });

  it("is listed by path in the statement that makes it, within the route's rows", async () => {
    const person = ACCOUNTS.person;
    const seal = await serviceSeal("api", "admin", { for: person });
    // The first takes a block of ids.
    for (const name of ["first", "second"]) {
      const count = await countRowsAt("person");
      const made = await call(person, seal, "POST", "/agents/by-admin", {
        name,
        displayName: name,
        token: true,
      });
      expect(made.status).toBe(201);
      const rows = count();
      expectWithinRoute("POST /agents/by-admin", rows);
      // Each index by path is a row written: a second statement for the path wrote three more (githost#1178).
      expect(
        rows.statements.filter(({ query }) =>
          /^UPDATE OwnedAgent SET .*path = /.test(query),
        ),
      ).toHaveLength(1);
    }
  });

  it("holds an agent's own token to its row, for an agent it makes", async () => {
    const person = ACCOUNTS.person;
    const made = await call(
      person,
      await signedIn("person"),
      "POST",
      "/agents",
      { ...agentBody("lead", null), mayStart: true },
    );
    expect(made.status).toBe(201);
    const id = Number(field(made.body, "agent", "accountId"));
    const seal = await sealFor(id, text(made.body, "token", "token"));
    const at = Date.now() + NEAR;
    await moveEnd(id, text(made.body, "token", "view", "tokenId"), at);

    const again = await call(id, seal, "POST", "/tokens", {
      ...FULL,
      name: "again",
    });
    // The change raised its version, so its own Account takes nothing on the old seal.
    expect(again.status).toBe(401);
    const child = await call(
      person,
      seal,
      "POST",
      "/agents",
      agentBody("worker", null),
    );
    expect(child.status).toBe(201);
    expect(endIn(child, "token")).toBe(at);
  });

  it("gives a new agent none once it's revoked, and the agent can be made again", async () => {
    const person = ACCOUNTS.person;
    const { token, tokenId } = await fullToken();
    const seal = await sealFor(person, token);
    const session = await signedIn("person");
    expect(
      (await call(person, session, "DELETE", "/tokens/" + tokenId)).status,
    ).toBe(204);
    for (const [owner, given] of [
      [ACCOUNTS.org, GIVEN],
      [person, null],
    ] as const) {
      const body = agentBody("late", given);
      expect((await call(owner, seal, "POST", "/agents", body)).status).toBe(
        401,
      );
      const made = await call(owner, session, "POST", "/agents", body);
      expect(made.status).toBe(201);
      expect(endIn(made, "token")).toBeNull();
    }
    expect(await recorded(tokenId)).toEqual([]);
  });
});

describe("the agents a token made or issued a token for", () => {
  it("are recorded for a full token, and for a session it opened, and paged by id", async () => {
    const person = ACCOUNTS.person;
    const session = await signedIn("person");
    const { token, tokenId } = await fullToken();
    const opened = await call(person, token, "POST", "/sessions", {});
    const byToken = await sealFor(person, token);
    const bySession = await sealFor(person, text(opened.body, "session"));

    const ids = [(await makeAgent(byToken, "one")).id];
    // A session the token opened is the token: what it makes is recorded for it too.
    const two = await call(
      ACCOUNTS.org,
      bySession,
      "POST",
      "/agents",
      agentBody("two"),
    );
    expect(two.status).toBe(201);
    ids.push(Number(field(two.body, "agent", "accountId")));
    // One made signed in, whose token this one later replaces; another it restores.
    const three = await makeAgent(session, "three");
    const four = await makeAgent(session, "four");
    const five = await makeAgent(session, "five");
    expect(
      (await call(three.id, byToken, "POST", "/tokens/replace")).status,
    ).toBe(201);
    expect((await call(four.id, byToken, "POST", "/revoke")).status).toBe(200);
    expect((await call(four.id, byToken, "POST", "/restore")).status).toBe(200);
    ids.push(three.id, four.id);
    // The person's own agent, made at their own Account.
    const mine = await call(
      person,
      byToken,
      "POST",
      "/agents",
      agentBody("mine", null),
    );
    expect(mine.status).toBe(201);
    ids.push(Number(field(mine.body, "agent", "accountId")));
    ids.sort((a, b) => a - b);

    const seen: unknown[] = [];
    let after = 0;
    for (;;) {
      const page = await call(
        person,
        byToken,
        "GET",
        "/tokens/" + tokenId + "/agents?limit=2&after=" + String(after),
      );
      expect(page.status).toBe(200);
      const agents = field(page.body, "agents");
      if (!Array.isArray(agents)) throw new Error("no page");
      expect(agents.length).toBeLessThanOrEqual(2);
      seen.push(...agents.map((a: unknown) => field(a, "agentId")));
      const next = field(page.body, "next");
      if (typeof next !== "number") break;
      after = next;
    }
    expect(seen).toEqual(ids);
    expect(seen).not.toContain(five.id);
  });

  it("aren't shown to a session of the account's, though it's the account itself", async () => {
    expect((await construct("agent")).status).toBe(201);
    const path = "/tokens/t-any/agents";
    const agent = ACCOUNTS.agent;
    const own = await principalSeal("agent", "full");
    const session = await principalSeal("agent", "session", false, "s1");
    expect((await call(agent, own, "GET", path)).status).toBe(200);
    expect((await call(agent, session, "GET", path)).status).toBe(403);
  });

  it("are shown to their person's full credential only, and recorded by auth only", async () => {
    const { seal, tokenId } = await makeToken("person");
    const path = "/tokens/" + tokenId + "/agents";
    const person = ACCOUNTS.person;
    const admin = await principalSeal("admin", "session");
    for (const other of [seal, await signedIn("stranger"), admin])
      expect((await call(person, other, "GET", path)).status).toBe(403);
    for (const limit of ["0", "101", "x"])
      expect(
        (
          await call(
            person,
            await signedIn("person"),
            "GET",
            path + "?limit=" + limit,
          )
        ).status,
      ).toBe(422);
    const body = { agentId: ACCOUNTS.agent };
    const other: FixtureAccount = "stranger";
    expect(
      (
        await call(
          person,
          await serviceSeal("auth", "tree", { for: ACCOUNTS[other] }),
          "POST",
          path,
          body,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(person, await signedIn("person"), "POST", path, body)).status,
    ).toBe(403);
  });
});

describe("an organization's agent's budget", () => {
  it("is its owners' to read and fund, in its chain or not, and nobody's who left", async () => {
    const maker = await signedIn("person");
    const { id } = await makeAgent(maker, "deployer");
    const other = await signedIn("stranger");
    const fund = async (seal: string) =>
      (await call(id, seal, "POST", "/budget/fund", { amount: 1000 })).status;
    const read = async (seal: string) =>
      (await call(id, seal, "GET", "/budget")).status;
    // Another of its owners, who made nothing here.
    await setMembers("org", ["person", "stranger"], []);
    expect([await fund(other), await read(other)]).toEqual([200, 200]);
    // A member who owns nothing and made nothing.
    await setMembers("org", ["person"], ["stranger"]);
    expect([await fund(other), await read(other)]).toEqual([403, 403]);
    // A fine-grained token of an owner's spends nobody's money.
    const { seal } = await makeToken("person");
    expect(await fund(seal)).toBe(403);
    // Its maker left.
    await setMembers("org", ["stranger"], []);
    expect([await fund(maker), await read(maker)]).toEqual([403, 403]);
  });
});

describe("setting what an organization's agent may start, and giving it repositories", () => {
  const turn = (id: number, seal: string, mayStart: boolean) =>
    call(id, seal, "PUT", "/starts", { mayStart });
  const give = (id: number, seal: string, given: Given = GIVEN) =>
    call(id, seal, "POST", "/repositories", given);

  it("is a token's that manages its agents, and never another's (#530)", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "lead");
    expect((await turn(id, seal, false)).body).toMatchObject({
      mayStart: false,
    });
    expect((await turn(id, seal, true)).body).toMatchObject({ mayStart: true });
    const plain = await makeToken("person", { agentsOrg: null });
    expect((await turn(id, plain.seal, false)).status).toBe(403);
  });

  it("records the agent under the token that gives it a repository", async () => {
    const owner = await signedIn("person");
    const { id } = await makeAgent(owner, "deployer");
    const fine = await makeToken("person");
    expect(await recorded(fine.tokenId)).toEqual([]);
    expect(await give(id, fine.seal)).toEqual({
      status: 200,
      body: { notGiven: [] },
    });
    expect(await recorded(fine.tokenId)).toEqual([id]);
    // The organization's own alone.
    await ownsRepos("person", [77]);
    expect((await give(id, owner, { ...GIVEN, repos: [77] })).status).toBe(422);
  });

  it("is refused to the agent, its sessions, other tokens and anyone who isn't an owner", async () => {
    const owner = await signedIn("person");
    const { id, token } = await makeAgent(owner, "deployer");
    const plain = await makeToken("person", { agentsOrg: null });
    for (const [who, seal, reads] of [
      ["the agent", await sealFor(id, token), 200],
      ["another fine-grained token", plain.seal, 403],
      ["a stranger", await signedIn("stranger"), 403],
    ] as const) {
      expect((await turn(id, seal, false)).status, who).toBe(403);
      expect((await give(id, seal)).status, who).toBe(403);
      expect((await call(id, seal, "GET", "/starts")).status, who).toBe(reads);
    }
    // An app the owner connected is them (githost#583).
    const app = await principalSeal("person", "session", true);
    expect((await turn(id, app, false)).status).toBe(200);
    expect((await give(id, app)).status).toBe(200);
    // It made the agent, and is a member still, but no owner.
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    expect((await turn(id, owner, true)).status).toBe(403);
    expect((await give(id, owner)).status).toBe(403);
  });

  it("changes a revoked agent before it's restored, and never a retired one", async () => {
    const owner = await signedIn("person");
    const { id } = await makeAgent(owner, "deployer");
    expect((await call(id, owner, "POST", "/revoke")).status).toBe(200);
    expect((await turn(id, owner, false)).status).toBe(200);
    expect(
      (await call(id, owner, "POST", "/retire", { reason: null })).status,
    ).toBeLessThan(300);
    for (const refused of [await turn(id, owner, true), await give(id, owner)])
      expect(refused).toMatchObject({ status: 409, body: { type: "retired" } });
  });
});

describe("an organization's agent on a member's own machine (requirements §7)", () => {
  const MACHINE = { id: "0b5e2a4c-6f1d", name: "Studio" };
  const begin = async (
    id: number,
    token: string,
    machine = MACHINE,
    nativeId = "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
  ): Promise<string> => {
    const r = await call(
      id,
      await sealFor(id, token),
      "POST",
      "/session/machine",
      {
        nativeId,
        machine,
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return text(r.body, "session");
  };
  const append = async (
    id: number,
    token: string,
    session: string,
    start: number,
  ): Promise<unknown> => {
    // As the plugin does: which yes stands is asked with no text, and named with the text.
    const now = await call(
      id,
      await sealFor(id, token),
      "PUT",
      "/transcripts/" + session,
      { start, length: 0 },
    );
    const yes = (now.body as { yes?: string }).yes ?? "";
    return (
      await call(
        id,
        await sealFor(id, token),
        "POST",
        "/transcripts/" + session + `?start=${String(start)}&yes=${yes}`,
        { a: 1 },
      )
    ).body;
  };
  const asked = async (as: "person" | "stranger"): Promise<unknown> =>
    field(
      (await call(ACCOUNTS[as], await signedIn(as), "GET", "/machines")).body,
      "machines",
    );
  const say = async (as: "person" | "stranger", answer: string) =>
    (
      await call(
        ACCOUNTS[as],
        await signedIn(as),
        "PUT",
        "/machines/" + MACHINE.id,
        { answer },
      )
    ).status;

  it("has its session opened by its maker and the organization's owners, and by neither once they left (githost#127)", async () => {
    const maker = await signedIn("person");
    const owner = await signedIn("stranger");
    const { id, token } = await makeAgent(maker, "deployer");
    const session = await begin(id, token);
    const open = async (seal: string) =>
      (await call(id, seal, "GET", "/session/" + session)).status;
    await setMembers("org", ["stranger"], ["person"]);
    expect([await open(maker), await open(owner)]).toEqual([200, 200]);
    // A comment the agent wrote may still link it for a maker who left (repo's acts-sessions.ts): it opens to nothing.
    await setMembers("org", ["stranger"], []);
    expect([await open(maker), await open(owner)]).toEqual([404, 200]);
    await setMembers("org", ["person"], []);
    expect(await open(owner)).toBe(404);
  });

  it("tells another owner whose computer its closed window is on, and only that person its name (githost#981)", async () => {
    const maker = await signedIn("person");
    const { id, token } = await makeAgent(maker, "lookout");
    await setMembers("org", ["person", "stranger"], []);
    const session = await begin(id, token);
    const away = await call(
      id,
      await sealFor(id, token),
      "POST",
      "/session/machine/end",
      { session, how: "away" },
    );
    expect(away.status).toBe(204);
    const windowTo = async (seal: string): Promise<unknown> =>
      field((await call(id, seal, "GET", "/session/list")).body, "window");
    const account = ACCOUNTS.person;
    expect(await windowTo(maker)).toEqual({ account, computer: MACHINE.name });
    expect(await windowTo(await signedIn("stranger"))).toEqual({
      account,
      computer: null,
    });
  });

  it("asks the member at the top of its chain, whose answer stops when they leave the organization", async () => {
    // Only an owner makes the organization's agent; its maker is a member by the time it connects.
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const session = await begin(made.id, made.token);
    expect(await asked("person")).toMatchObject([
      { machineId: MACHINE.id, answer: "unasked" },
    ]);
    // Not the organization's owner: it isn't their computer.
    expect(await asked("stranger")).toEqual([]);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      refused: "not-chosen",
    });
    expect(await say("person", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // They leave: nothing more goes up, though their own answer still stands.
    await setMembers("org", ["stranger"], ["stranger"]);
    expect(await append(made.id, made.token, session, 7)).toEqual({
      refused: "not-chosen",
    });
  });

  it("asks the member who made the token it's connected with, not the one who made the agent", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const theirs = await call(
      made.id,
      await signedIn("stranger"),
      "POST",
      "/tokens",
      { ...FINE, name: "laptop" },
    );
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const session = await begin(made.id, text(theirs.body, "token"));
    expect(await asked("stranger")).toMatchObject([
      { machineId: MACHINE.id, answer: "unasked" },
    ]);
    expect(await asked("person")).toEqual([]);

    // Resumed there on the token its maker made, it's the same run, still the same person's to answer.
    expect(await begin(made.id, made.token)).toBe(session);
    expect(await asked("person")).toEqual([]);
    expect(await say("stranger", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
  });

  it("lets the member asked read that session, and no other of the agent's, while they're a member", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const theirs = await call(
      made.id,
      await signedIn("stranger"),
      "POST",
      "/tokens",
      { ...FINE, name: "laptop" },
    );
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const token = text(theirs.body, "token");
    const session = await begin(made.id, token);
    expect(await say("stranger", "githost")).toBe(200);
    expect(await append(made.id, token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // The same agent on another computer, whose question is its maker's.
    const other = await begin(made.id, made.token, {
      id: "7c1d9e3b-2a4f",
      name: "Laptop",
    });
    const read = async (
      s: string,
      who: "person" | "stranger" = "stranger",
    ): Promise<number> =>
      (await call(made.id, await signedIn(who), "GET", "/transcripts/" + s))
        .status;
    expect(await read(session)).toBe(200);
    expect(await read(other)).toBe(404);
    // Its maker reads it from above, on somebody else's computer too, until they leave the organization.
    expect(await read(session, "person")).toBe(200);
    await setMembers("org", ["stranger"], ["stranger"]);
    expect(await read(session, "person")).toBe(404);
    await setMembers("org", ["stranger"], ["person", "stranger"]);

    // Past the sessions the agent keeps, it's as it was (githost#765).
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: made.id })),
      (_i, state) => {
        const { sql } = state.storage;
        for (const id of [session, other])
          SessionSql.move(sql, { accountId: made.id, id }, "ended", 1, {});
        makePast(sql, made.id);
        const kept = SessionSql.select(sql, {
          accountId: made.id,
          id: session,
        });
        expect(kept).toBeUndefined();
      },
    );
    expect(await read(session)).toBe(200);
    expect(await read(other)).toBe(404);

    // They leave the organization: theirs no longer.
    await setMembers("org", ["person"], ["person"]);
    expect(await read(session)).toBe(404);
  });

  it("keeps when a resumed conversation began, however many sessions ago that was (githost#765)", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const first = await begin(made.id, made.token);
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: made.id }),
    );
    await runInDurableObject(stub, (_i, state) => {
      const { sql } = state.storage;
      SessionSql.move(
        sql,
        { accountId: made.id, id: first },
        "ended",
        Date.now(),
        {},
      );
      makePast(sql, made.id);
      // Those newer than it are out of the way of what follows, by the clock.
      sql.exec("DELETE FROM Session WHERE id GLOB 'newer-*'");
    });
    await new Promise((r) => setTimeout(r, 5));
    // It changes hands, and its first person's conversation is resumed.
    const adopted = await call(
      made.id,
      await signedIn("stranger"),
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.stranger },
    );
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    // The first person's token ended with that, so the new one makes the agent another.
    const token = text(
      (await call(made.id, await signedIn("stranger"), "POST", "/tokens", FINE))
        .body,
      "token",
    );
    await new Promise((r) => setTimeout(r, 5));
    // As one on somebody else's computer: the person whose computer it is reads what ran there, whenever it began.
    const read = async (session: string): Promise<number> => {
      await runInDurableObject(stub, (_i, state) => {
        state.storage.sql.exec(
          "UPDATE SessionMachine SET askedId = ? WHERE session = ?",
          ACCOUNTS.person,
          session,
        );
      });
      const answer = await call(
        made.id,
        await signedIn("stranger"),
        "GET",
        "/transcripts/" + session,
      );
      return answer.status;
    };
    const resumed = await begin(made.id, token);
    expect(resumed).not.toBe(first);
    expect(await read(resumed)).toBe(404);
    // Another conversation there is theirs to read.
    const afresh = await begin(
      made.id,
      token,
      MACHINE,
      "0d9c8b7a-6f5e-4d3c-8b2a-190807060504",
    );
    expect(await read(afresh)).toBe(200);
  });

  it("takes the person's answer for one agent alone in place of the machine's, theirs alone to give", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    const other = await makeAgent(await signedIn("person"), "ranger");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const session = await begin(made.id, made.token);
    expect(await say("person", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    const choose = async (
      as: "person" | "stranger",
      answer: string | null,
    ): Promise<{ status: number; body: unknown }> =>
      await call(
        made.id,
        await signedIn(as),
        "PUT",
        "/machine-choices/" + MACHINE.id,
        { answer },
      );
    const chosen = await choose("person", "machine");
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect(chosen.body).toEqual({
      machineId: MACHINE.id,
      name: MACHINE.name,
      transcripts: "machine",
      pictures: false,
      subagents: false,
      choice: "machine",
      earlier: false,
    });
    expect(await append(made.id, made.token, session, 7)).toEqual({
      refused: "not-chosen",
    });
    // Another agent on the same machine still follows the machine's answer.
    const theirs = await begin(other.id, other.token);
    expect(await append(other.id, other.token, theirs, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // Someone not asked about it sees none of it, and can't choose.
    expect(
      (
        await call(
          made.id,
          await signedIn("stranger"),
          "GET",
          "/machine-choices",
        )
      ).body,
    ).toEqual({ machines: [] });
    expect((await choose("stranger", "githost")).status).toBe(404);
    expect(
      (await call(made.id, await signedIn("person"), "GET", "/machine-choices"))
        .body,
    ).toEqual({ machines: [chosen.body] });

    // Taken back, it follows the machine's answer again.
    const back = await choose("person", null);
    expect(back.body).toMatchObject({ transcripts: "githost", choice: null });
    expect(await append(made.id, made.token, session, 7)).toEqual({
      bytes: 14,
      final: false,
    });
    // Gone from the organization, their choice is no one's to give.
    await setMembers("org", ["stranger"], ["stranger"]);
    expect((await choose("person", "githost")).status).toBe(404);
  });

  it("asks afresh where the same conversation goes on from another machine", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const first = await begin(made.id, made.token);
    expect(await say("person", "githost")).toBe(200);
    const second = await begin(made.id, made.token, {
      id: "7c1d9e3b-2a4f",
      name: "Laptop",
    });
    expect(second).not.toBe(first);
    expect(await append(made.id, made.token, second, 0)).toEqual({
      refused: "not-chosen",
    });
  });
});
