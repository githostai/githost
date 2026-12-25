// The people, agents and repositories a test of saved keys works with, in the Workers runtime: real Tenants, which
// hear of agents as auth's Account stream tells them. Every key here is made up.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { expect } from "vitest";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "../src/keys/keys.ts";
import { handleRepoService } from "../src/service.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 4701;
const ORG = 4702;
const WRITER = 4703;
let nextAgent = 2 ** 40 + 4701;

const VALUE = "made-up-" + "k".repeat(32);
const HOST = "api.example.com";
const BEARER: KeyPlace.Header = { header: "authorization", how: "bearer" };
const WHERE: KeyPlace.Place = {
  hosts: [HOST],
  headers: [BEARER],
  calls: [{ name: "deploy", method: "PUT", path: "/sites/*" }],
};
const person = (
  id: number,
  credential: Principal["credential"] = { kind: "signed-in" },
): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential,
  grantVersion: null,
});

interface Agent {
  readonly id: number;
  readonly ownerId: number;
  readonly chain: readonly number[];
}

const sealOf = (who: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who });

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

async function call<T>(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const answered: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: answered as T };
}

const tenantOf = (id: number) =>
  env.TenantDomain.getByName("t" + String(id)) as never;
const repoOf = (id: number) =>
  env.RepoDomain.getByName("r" + String(id)) as never;
const keysOf = (id: number) =>
  env.KeysDomain.getByName("r" + String(id)) as never;

async function ok<T>(answer: Promise<Answered<T>>): Promise<T> {
  const { status, body } = await answer;
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body;
}

/** auth's call to a Tenant. */
async function fromAuth(
  tenantId: number,
  path: string,
  purpose: string,
  body: unknown,
): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  await ok(call(tenantOf(tenantId), token, "POST", path, body));
}

/** The next events of an account's stream, at its home. */
const seqs = new Map<number, number>();
async function tell(
  id: number,
  homeId: number,
  ...events: readonly Record<string, unknown>[]
): Promise<void> {
  const from = seqs.get(id) ?? 0;
  seqs.set(id, from + events.length);
  await fromAuth(homeId, "/replication/deliver", "replication", {
    stream: { kind: "account", id },
    events: events.map((e, i) => ({
      ...e,
      accountId: id,
      seq: from + i + 1,
      at: 0,
    })),
  });
}

const versions = new Map<number, number>();
/** What auth tells the agent's home of whether it may act: "ended" once it's revoked or retired. */
async function stands(
  agent: Agent,
  state: "live" | "ended",
  stopped: Reach.AgentStop | null = null,
): Promise<void> {
  const version = (versions.get(agent.id) ?? -1) + 1;
  versions.set(agent.id, version);
  await tell(agent.id, agent.ownerId, {
    type: "account/standing",
    version,
    state,
    stopped,
    given: null,
  });
}

async function asOwner(
  tenantId: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  return ok(
    call(tenantOf(tenantId), await sealOf(person(OWNER)), method, path, body),
  );
}

/** An agent of `ownerId`, made by `maker` (the owner person by default), with a role on `repoId`. */
async function makeAgent(
  repoId: number,
  given: {
    ownerId?: number;
    maker?: Agent;
    /** The person who made it, in the directory (its `maker_id`): who its asks reach first. */
    madeBy?: number;
    state?: "live" | "ended";
    role?: "write" | null;
  } = {},
): Promise<Agent> {
  const id = nextAgent++;
  const ownerId = given.ownerId ?? OWNER;
  const chain =
    given.maker === undefined
      ? [OWNER]
      : [given.maker.id, ...given.maker.chain];
  const agent: Agent = { id, ownerId, chain };
  await tell(
    id,
    ownerId,
    {
      type: "account/created",
      login: "a" + String(id),
      kind: "Bot",
      ownerId,
      name: "",
    },
    { type: "account/chain", chain },
  );
  await stands(agent, given.state ?? "live");
  await addAccount(env.directory, { id, login: "a" + String(id) });
  await env.directory
    .prepare(
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      ownerId,
      "a" + String(id),
      "a" + String(id),
      given.madeBy ?? given.maker?.id ?? null,
    )
    .run();
  const tenantId = tenantsOf.get(repoId) ?? OWNER;
  if (given.role === null) return agent;
  if (tenantId !== ownerId) {
    // Another owner's agent is invited, and its person accepts.
    const invited = await asOwner(tenantId, "POST", "/reach/invitations", {
      kind: "repo",
      repoId,
      inviteeId: id,
      role: "write",
    });
    const inviteId = String(Reflect.get(Object(invited), "inviteId"));
    await asOwner(
      tenantId,
      "POST",
      "/reach/invitations/" + inviteId + "/accept",
    );
  } else
    await asOwner(
      tenantId,
      "PUT",
      "/reach/access/" + String(repoId) + "/" + String(id),
      {
        role: "write",
        homeId: ownerId,
      },
    );
  return agent;
}

const tenantsOf = new Map<number, number>();
const namesOf = new Map<number, string>();
const nameOf = (repoId: number): string => namesOf.get(repoId) ?? "";
let names = 0;
async function makeRepo(
  ownerId = OWNER,
  visibility = "private",
): Promise<number> {
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "create",
      on: await sealOf(person(OWNER)),
    },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: ownerId },
        name: "keys-" + String(names),
        visibility,
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  const repoId = Number(Reflect.get(Object(made), "repoId"));
  tenantsOf.set(repoId, ownerId);
  namesOf.set(repoId, "keys-" + String(names++));
  return repoId;
}

const asPerson = async <T>(
  repoId: number,
  method: string,
  path: string,
  body?: unknown,
  who = person(OWNER),
) => call<T>(repoOf(repoId), await sealOf(who), method, path, body);

const save = (
  repoId: number,
  part: Record<string, unknown> = {},
): Promise<Keys.View> =>
  ok(
    asPerson<Keys.View>(repoId, "POST", "/keys", {
      name: "SITE_TOKEN",
      value: VALUE,
      where: WHERE,
      ...part,
    }),
  );

const give = (
  repoId: number,
  key: Keys.View,
  agent: Agent,
  until: number | null = null,
) =>
  asPerson<Keys.View>(
    repoId,
    "PUT",
    "/keys/" + String(key.number) + "/users/" + String(agent.id),
    {
      ownerId: agent.ownerId,
      until,
    },
  );

/** One of a container's requests that would carry `key`. */
const useOf = (key: Keys.View, part: Partial<Keys.Use> = {}): Keys.Use => ({
  key: key.id,
  host: HOST,
  method: "PUT",
  path: "/sites/maps",
  headers: [BEARER],
  ...part,
});

/** The engine's question for several of them at once. */
async function ask(
  repoId: number,
  agent: Agent,
  uses: readonly Keys.Use[],
): Promise<Answered<Keys.UseAnswer>> {
  const token = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });
  return call(keysOf(repoId), token, "POST", "/use", { uses });
}

/** Its question for one. */
async function use(
  key: Keys.View,
  agent: Agent,
  part: Partial<Keys.Use> = {},
): Promise<Keys.UseVerdict> {
  const repoId = Number(key.id.slice(1).split(".")[0]);
  const { answers } = await ok(ask(repoId, agent, [useOf(key, part)]));
  const [answer] = answers;
  if (answer === undefined || answers.length !== 1)
    throw new Error("one answer for one use");
  return answer;
}

/** Who Repo says is acting, for a call made to the keys object itself. */
const actorFor = (id: number): Audit.Actor => ({
  by: { kind: "user", id, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "p" + String(id),
});

/** Repo's queue, run until nothing more is due; what waits for later (as a purge for the keys' log), now. */
async function settleRepo(repoId: number): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await runInDurableObject(
      repoOf(repoId),
      (_held: unknown, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      },
    );
    if (!(await runDurableObjectAlarm(repoOf(repoId)))) return;
  }
}

/** The keys object's alarm, run until it sets no other: its audit log's copies, sent. */
async function sendKeys(repoId: number): Promise<void> {
  for (let i = 0; i < 20; i++)
    if (!(await runDurableObjectAlarm(keysOf(repoId)))) return;
}

/** What `accountId` saved and gave in `tenantId`'s repositories, as `reader` reads it. */
const keysBy = async (
  tenantId: number,
  accountId: number,
  after: string | null = null,
  reader: Principal = person(OWNER),
) =>
  call<Reach.KeysBy>(
    tenantOf(tenantId),
    await sealOf(reader),
    "GET",
    "/reach/keys-by/" +
      String(accountId) +
      (after === null ? "" : "?after=" + after),
  );

/** What a Tenant keeps of a repository's keys' log, oldest first. */
const copiesAt = (
  tenantId: number,
  repoId: number,
): Promise<readonly Audit.Entry[]> =>
  runInDurableObject(
    tenantOf(tenantId),
    (_held: unknown, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE origin = ? ORDER BY origin_seq",
          "k" + String(repoId),
        )
        .toArray()
        .map((r) => JSON.parse(r.entry) as Audit.Entry),
  );

/** What the names of a Tenant's page of a repository's keys' log are, latest first. */
const listedAt = (
  tenantId: number,
  repoId: number,
): Promise<readonly Audit.Listed[]> =>
  runInDurableObject(
    tenantOf(tenantId),
    (_held: unknown, state: DurableObjectState) =>
      (
        AuditSql.selectPage(state.storage.sql, {
          before: undefined,
          by: undefined,
          what: undefined,
          why: undefined,
          key: undefined,
          secret: undefined,
          limit: AuditSql.MAX_PAGE,
        })?.entries ?? []
      ).filter((l) => l.origin === "k" + String(repoId)),
  );

/** A person's move, by `by` (an owner of the organization `to` when it's ORG). */
async function transfer(
  repoId: number,
  from: number,
  to: number,
  by = from,
): Promise<void> {
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "transfer",
      on: await sealOf(person(by)),
    },
  });
  await ok(
    call(repoOf(repoId), token, "POST", "/transfer", {
      from,
      to,
      toTenant: to,
      reason: "user",
    }),
  );
  await settleRepo(repoId);
}

/** What the engine would put in the agent's container as it starts. */
async function held(
  repoId: number,
  agent: Agent,
): Promise<readonly Keys.Held[]> {
  const token = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });
  return (
    await ok(call<Keys.HeldAnswer>(keysOf(repoId), token, "GET", "/held"))
  ).keys;
}

/** A repository with a key that an agent may use. */
async function ready(given: Parameters<typeof makeAgent>[1] = {}) {
  const repoId = await makeRepo();
  const agent = await makeAgent(repoId, given);
  const key = await save(repoId);
  await ok(give(repoId, key, agent));
  expect(await use(key, agent)).toMatchObject({ may: true });
  return { repoId, agent, key };
}

/** The people and the organization, each at its Tenant: run once, before a file's tests. */
async function setUp(): Promise<void> {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: "p" + String(OWNER) });
  await addAccount(env.directory, { id: WRITER, login: "p" + String(WRITER) });
  await addAccount(env.directory, { id: ORG, login: "org" });
  for (const id of [OWNER, WRITER])
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await tell(ORG, ORG, {
    type: "account/created",
    login: "org",
    kind: "Organization",
    ownerId: null,
    name: "",
  });
}

/** An account's Inbox, constructed as auth does. */
async function openInbox(accountId: number): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const stub = env.InboxDomain.getByName("i" + String(accountId));
  const made = await stub.fetch("https://inbox.local/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ accountId }),
  });
  // Made once: a test that opens it again finds it there.
  expect([201, 409]).toContain(made.status);
}

/** The kinds of ask that wait for `accountId` about `repoId` (0: about no repository), as /ready reads them. */
const readyFor = (
  accountId: number,
  repoId: number,
): Promise<readonly string[]> =>
  runInDurableObject(
    env.InboxDomain.getByName("i" + String(accountId)),
    (_i, state) =>
      state.storage.sql
        .exec<{ ask: string }>(
          "SELECT ask FROM slots WHERE ask IS NOT NULL AND key LIKE ?",
          String(repoId) + "|KeyAsk|%",
        )
        .toArray()
        .map((row) => row.ask),
  );

/** The asks for a key an agent's home says it waits on, and for whom, as the agent may read. */
const waitsFor = (
  ownerId: number,
  agentId: number,
): Promise<readonly { ask: string; account: number | null }[]> =>
  runInDurableObject(tenantOf(ownerId), (_t: unknown, state) =>
    state.storage.sql
      .exec<{ ask: string; account: number | null }>(
        "SELECT ask, account_id AS account FROM key_asked WHERE agent_id = ? ORDER BY ask",
        agentId,
      )
      .toArray(),
  );

export type { Agent, Answered };
export {
  BEARER,
  HOST,
  ORG,
  OWNER,
  VALUE,
  WHERE,
  WRITER,
  actorFor,
  asOwner,
  asPerson,
  ask,
  call,
  copiesAt,
  listedAt,
  fromAuth,
  give,
  held,
  keysBy,
  keysOf,
  makeAgent,
  makeRepo,
  nameOf,
  ok,
  openInbox,
  person,
  ready,
  readyFor,
  repoOf,
  save,
  sealOf,
  sendKeys,
  setUp,
  settleRepo,
  stands,
  tell,
  tenantOf,
  transfer,
  use,
  useOf,
  versions,
  waitsFor,
};
