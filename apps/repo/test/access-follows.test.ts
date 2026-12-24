// What an agent's rows do after they're given (reach/access-set-ops.ts): whether it may act changing, a repository or "all of" taken away, and branch and path limits set on the
// agent above, a person or an agent leaving the organization, and an agent moved to another maker. Each goes through the Tenant's own routes and auth's stream, the queue run between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import type { Given } from "@githost/lib/agent-roles";
import { segment } from "@githost/lib/creator-path";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const PERSON = 7101;
const ORG = 7104;
/** The organization's agent a person made, one that agent made, and so on down. */
const MAKER = 2 ** 40 + 7001;
const CHILD = 2 ** 40 + 7002;
const THIRD = 2 ** 40 + 7003;
const FOURTH = 2 ** 40 + 7004;
/** Another agent of the same person's. */
const TWIN = 2 ** 40 + 7006;
/** One that agent made. */
const TWINS_CHILD = 2 ** 40 + 7007;
/** A plain member, and the organization's agent they made. */
const PLAIN = 7105;
const THEIR_AGENT = 2 ** 40 + 7005;
const CHAINS = new Map<number, readonly number[]>([
  [MAKER, [PERSON]],
  [CHILD, [MAKER, PERSON]],
  [THIRD, [CHILD, MAKER, PERSON]],
  [FOURTH, [THIRD, CHILD, MAKER, PERSON]],
  [THEIR_AGENT, [PLAIN]],
  [TWIN, [PERSON]],
  [TWINS_CHILD, [TWIN, PERSON]],
]);
const [R1, R2, R3] = [7501, 7502, 7503] as const;

/** What one is given as it's made, by auth's word: `role` on `repos`. */
const givenOn = (
  repos: readonly number[] | "all",
  role: Reach.Role = "write",
): Given => ({ role, repos });

const service = (iss: "auth" | "repo", purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
/** The member themselves, signed in. */
const member = (): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: 7102,
      login: "hubot",
      owner: null,
      chain: [],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    },
  });
const owner = (): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id: PERSON,
    login: "mona",
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

const stub = () => env.TenantDomain.getByName("t" + String(ORG));

async function ok(
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
  at = stub(),
): Promise<unknown> {
  const res = await at.fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

const deliver = async (
  stream: Ingest.StreamRef,
  events: readonly Ingest.StreamEvent[],
): Promise<unknown> =>
  ok(
    await service(stream.kind === "repo" ? "repo" : "auth", "replication"),
    "POST",
    "/replication/deliver",
    { stream, events },
  );

/** Each agent's next place in its stream, and its standing's version: auth raises it with every change. */
const at = new Map<number, number>();
/** The version its standing was last sent at, which its seals carry. */
const versions = new Map<number, number>();

const standing = (
  id: number,
  seq: number,
  state: "live" | "ended" | "unreadable",
  given: Given | null = null,
  stopped: Reach.AgentStop | null = null,
): object => ({
  type: "account/standing",
  seq,
  at: 0,
  accountId: id,
  version: seq,
  state,
  stopped,
  given,
});
/** Events of an agent's stream as they are, whatever the type says of them. */
const send = async (
  id: number,
  ...events: readonly object[]
): Promise<unknown> =>
  ok(await service("auth", "replication"), "POST", "/replication/deliver", {
    stream: { kind: "account", id },
    events,
  });
async function stands(
  id: number,
  state: "live" | "ended",
  given: Given | null = null,
  stopped: Reach.AgentStop | null = null,
): Promise<void> {
  const seq = (at.get(id) ?? 0) + 1;
  at.set(id, seq);
  versions.set(id, seq);
  await send(id, standing(id, seq, state, given, stopped));
}

/** An agent of the organization's, as auth's stream makes one, and what that queues run. */
async function made(id: number, given: Given | null): Promise<void> {
  at.set(id, 1);
  await deliver({ kind: "account", id }, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: id,
      login: "octo-org/a" + String(id),
      kind: "Bot",
      ownerId: ORG,
      name: "an agent",
    },
  ]);
  await stands(id, "live", given);
  at.set(id, 3);
  await deliver({ kind: "account", id }, [
    {
      type: "account/chain",
      seq: 3,
      at: 0,
      accountId: id,
      chain: [...(CHAINS.get(id) ?? [])],
    },
  ]);
  await drain();
}

const rows = (query: string): Promise<unknown[]> =>
  runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) =>
    state.storage.sql.exec(query).toArray(),
  );

/** The queue run until no work on agents' rows is left. */
async function drain(): Promise<void> {
  for (let i = 0; i < 40; i++) if ((await turn()) === 0) return;
  throw new Error("the queue never emptied");
}

/** The queue run once, whatever its messages wait for: how much work on agents' rows is left. */
function turn(): Promise<number> {
  return runInDurableObject(
    stub(),
    async (instance: TenantDomain, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
      return state.storage.sql
        .exec(
          "SELECT 1 FROM actor_queue WHERE type IN ('reach/withdrawn', 'reach/made-copy', 'reach/limited', 'reach/moved', 'reach/retired')",
        )
        .toArray().length;
    },
  );
}

interface Answer {
  readonly role: Reach.Role | null;
  readonly refs: readonly { readonly patterns: readonly string[] }[];
  readonly ended: boolean;
}

/** What can() is told for one of an agent's requests. */
const answered = async (
  id: number,
  repoId: number,
  chain = CHAINS.get(id) ?? [],
): Promise<Answer> =>
  (await ok(
    await service("repo", "authorize"),
    "GET",
    `/reach/role?repoId=${String(repoId)}&accountId=${String(id)}&chain=${chain.join(",")}&homeId=${String(ORG)}`,
  )) as Answer;
const role = async (id: number, repoId: number): Promise<Reach.Role | null> =>
  (await answered(id, repoId)).role;

const give = async (
  id: number,
  repoId: number,
  to: Reach.Role,
  refs: readonly string[] | null = null,
): Promise<unknown> =>
  ok(await owner(), "PUT", `/reach/access/${String(repoId)}/${String(id)}`, {
    role: to,
    refs,
    paths: null,
  });
const takeOff = async (id: number, repoId: number): Promise<unknown> =>
  ok(await owner(), "DELETE", `/reach/access/${String(repoId)}/${String(id)}`);
const all = async (
  method: "PUT" | "DELETE",
  id: number,
  to?: Reach.Role,
): Promise<unknown> =>
  ok(
    await owner(),
    method,
    `/reach/agents/${String(id)}/all`,
    to === undefined ? null : { role: to },
  );

beforeEach(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: PERSON, login: "mona" });
  const construct = { tenantId: ORG, kind: "Organization", firstOwner: PERSON };
  await ok(await service("auth", "delete"), "DELETE", "/");
  await ok(await service("auth", "construct"), "POST", "/", construct);
  await deliver({ kind: "account", id: ORG }, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: ORG,
      login: "octo-org",
      kind: "Organization",
      ownerId: null,
      name: "octo-org",
    },
  ]);
  for (const repoId of [R1, R2, R3])
    await deliver({ kind: "repo", id: repoId }, [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId,
        name: "r" + String(repoId),
        ownerId: ORG,
        visibility: "private",
      },
    ]);
});

/** What an agent has been given here: its rows. */
const own = async (id: number): Promise<unknown> => ({
  access: await rows(
    "SELECT repo_id AS repoId, role FROM access WHERE account_id = " +
      String(id) +
      " ORDER BY repo_id",
  ),
  all: await rows(
    "SELECT role FROM agent_all WHERE account_id = " + String(id),
  ),
});

describe("what an organization's agent is given as it's made", () => {
  it("is what its maker's person named, at that role", async () => {
    await made(MAKER, givenOn([R1, R2], "triage"));
    expect(await role(MAKER, R1)).toBe("triage");
    expect(await role(MAKER, R3)).toBe(null);
    await made(TWIN, givenOn("all", "read"));
    expect(await role(TWIN, R3)).toBe("read");
    await made(THIRD, null);
    expect(await own(THIRD)).toEqual({ access: [], all: [] });
  });

  it("is given once: what's taken or lowered since stays so, whatever its Account says again", async () => {
    const given = givenOn([R1, R2, R3]);
    await made(MAKER, given);
    await takeOff(MAKER, R1);
    await give(MAKER, R2, "read");
    await drain();
    const before = await own(MAKER);
    await stands(MAKER, "live", given);
    await drain();
    expect(await own(MAKER)).toEqual(before);
    expect(await role(MAKER, R1)).toBe(null);
    expect(await role(MAKER, R2)).toBe("read");
    // Until someone gives it a role there.
    await give(MAKER, R1, "write");
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("stands while it's revoked, when it's refused, and is there again once it's restored", async () => {
    await made(MAKER, givenOn([R1, R2]));
    await give(MAKER, R3, "write");
    await takeOff(MAKER, R2);
    expect((await answered(MAKER, R1)).ended).toBe(false);
    await stands(MAKER, "ended");
    // Told of its end twice, as a retired agent that's then revoked is.
    await stands(MAKER, "ended");
    expect((await answered(MAKER, R1)).ended).toBe(true);
    await stands(MAKER, "live");
    await drain();
    expect((await answered(MAKER, R1)).ended).toBe(false);
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe(null);
    expect(await role(MAKER, R3)).toBe("write");
  });
});

describe("whether an agent may act, heard before its turn", () => {
  /** The event a stream is stuck at, and the one that takes its place. */
  const stuck = (seq: number): object => ({
    type: "account/newer",
    seq,
    at: 0,
  });
  const unstuck = (id: number, seq: number): object => ({
    type: "account/profile",
    seq,
    at: 0,
    accountId: id,
    name: "an agent",
  });
  const stop: Reach.AgentStop = { at: 1, by: "mona" };
  /** "live", "stopped" or "ended", or the refusal's code. */
  const says = async (id: number): Promise<string> => {
    const res = await stub().fetch(
      "https://tenant.local/reach/standings/" + String(id),
      {
        headers: {
          Authorization: "Bearer " + (await service("repo", "authorize")),
        },
      },
    );
    const body: {
      readonly ended?: boolean;
      readonly stopped?: Reach.AgentStop | null;
      readonly type?: string;
    } = await res.json();
    if (res.status !== 200) return String(body.type);
    return body.ended === true
      ? "ended"
      : body.stopped === null
        ? "live"
        : "stopped";
  };
  const early = async (id: number, ...events: readonly object[]) => {
    expect(await send(id, stuck(4), ...events)).toMatchObject({ acked: 3 });
    await drain();
  };

  it("takes away at once, and its turn says the same", async () => {
    for (const [id, state, stopped, expected] of [
      [MAKER, "ended", null, "ended"],
      [TWIN, "live", stop, "stopped"],
    ] as const) {
      await made(id, givenOn([R1]));
      const before = await own(id);
      const next = standing(id, 5, state, null, stopped);
      await early(id, next);
      expect(await says(id)).toBe(expected);
      expect(await own(id)).toEqual(before);
      await send(id, unstuck(id, 4), next);
      expect(await says(id)).toBe(expected);
    }
  });

  it("gives nothing back until its turn", async () => {
    await made(MAKER, givenOn([R1]));
    await stands(MAKER, "ended");
    const live = standing(MAKER, 6, "live");
    expect(await send(MAKER, stuck(5), live)).toMatchObject({ acked: 4 });
    expect(await says(MAKER)).toBe("ended");
    await send(MAKER, unstuck(MAKER, 5), live);
    expect(await says(MAKER)).toBe("live");
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("off its shape, refuses the agent until one says otherwise", async () => {
    await made(MAKER, givenOn([R1]));
    await stands(MAKER, "live");
    await send(MAKER, standing(MAKER, 5, "unreadable"));
    expect(await says(MAKER)).not.toBe("live");
    await send(MAKER, standing(MAKER, 6, "live"));
    expect(await says(MAKER)).toBe("live");
  });

  it("isn't undone by an older one whose turn comes after it", async () => {
    await made(MAKER, givenOn([R1]));
    const older = standing(MAKER, 5, "live");
    const newest = standing(MAKER, 6, "ended");
    await early(MAKER, older, newest);
    expect(await says(MAKER)).toBe("ended");
    await send(MAKER, unstuck(MAKER, 4), older);
    expect(await says(MAKER)).toBe("ended");
    await send(MAKER, newest);
    expect(await says(MAKER)).toBe("ended");
  });

  it("gives one stuck before its chain what it's given as it's made, once its chain is known", async () => {
    for (const [id, chain] of [
      [MAKER, [PERSON]],
      [CHILD, [MAKER, PERSON]],
    ] as const) {
      await send(
        id,
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login: "octo-org/a" + String(id),
          kind: "Bot",
          ownerId: ORG,
          name: "an agent",
        },
        standing(id, 2, "live", givenOn("all")),
      );
      await send(id, stuck(3), standing(id, 4, "live"));
      await send(id, {
        type: "account/chain",
        seq: 3,
        at: 0,
        accountId: id,
        chain: [...chain],
      });
      await drain();
      expect(await role(id, R3)).toBe("write");
    }
  });
});

describe("an organization's agent whose account is recovered", () => {
  /** Its stream from the start, as it says what it is now: `version` is past the one held. */
  const startOver = async (
    id: number,
    version: number,
    epoch = 1_000,
  ): Promise<void> => {
    await ok(
      await service("auth", "replication"),
      "POST",
      "/replication/deliver",
      {
        stream: { kind: "account", id, epoch },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 0,
            accountId: id,
            login: "octo-org/a" + String(id),
            kind: "Bot",
            ownerId: ORG,
            name: "an agent",
          },
          {
            type: "account/chain",
            seq: 2,
            at: 0,
            accountId: id,
            chain: [...(CHAINS.get(id) ?? [])],
          },
          {
            ...standing(id, 3, "live"),
            version,
          },
        ],
      },
    );
  };
  const reached = (id: number): Promise<unknown[]> =>
    rows(
      "SELECT repo_id AS repoId, role FROM access WHERE account_id = " +
        String(id) +
        " ORDER BY repo_id",
    );

  it("has its rows as they were, and acts again where an end heard before its turn had cut it off", async () => {
    await made(MAKER, givenOn([R1, R2]));
    const before = await reached(MAKER);
    // Its stream stuck at 4, with an end at 5.
    await send(
      MAKER,
      { type: "account/newer", seq: 4, at: 0 },
      standing(MAKER, 5, "ended"),
    );
    expect((await answered(MAKER, R1)).ended).toBe(true);
    await startOver(MAKER, 6);
    await drain();
    expect(await reached(MAKER)).toEqual(before);
    expect((await answered(MAKER, R1)).ended).toBe(false);
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R3)).toBe(null);
  });

  it("from before it retired, keeps what a person gives it again", async () => {
    await made(MAKER, givenOn("all"));
    // More than the few that go as the news of its retirement arrives.
    const many = Array.from({ length: 9 }, (_, i) => 7600 + i);
    for (const repoId of many)
      await put(
        `INSERT INTO access (repo_id, account_id, role) VALUES (${String(repoId)}, ${String(MAKER)}, 'write')`,
      );
    await send(
      MAKER,
      { type: "account/retired", seq: 4, at: 5, accountId: MAKER },
      standing(MAKER, 5, "ended"),
    );
    expect(
      await rows("SELECT 1 FROM actor_queue WHERE type = 'reach/retired'"),
    ).toHaveLength(1);
    await startOver(MAKER, 6);
    await give(MAKER, R1, "write");
    const before = await reached(MAKER);
    expect(before).toContainEqual({ repoId: R1, role: "write" });
    await drain();
    expect(await reached(MAKER)).toEqual(before);
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("retired and then gone from here, leaves none of its rows", async () => {
    await made(MAKER, givenOn("all"));
    const many = Array.from({ length: 9 }, (_, i) => 7600 + i);
    for (const repoId of many)
      await put(
        `INSERT INTO access (repo_id, account_id, role) VALUES (${String(repoId)}, ${String(MAKER)}, 'write')`,
      );
    await send(
      MAKER,
      { type: "account/retired", seq: 4, at: 5, accountId: MAKER },
      standing(MAKER, 5, "ended"),
    );
    expect(await reached(MAKER)).not.toEqual([]);
    await put(`DELETE FROM accounts WHERE account_id = ${String(MAKER)}`);
    await drain();
    expect(await reached(MAKER)).toEqual([]);
  });
});

describe("an organization's agent acting for the organization", () => {
  /** The agent itself, asking its own organization. */
  const itself = (): Promise<string> =>
    testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: MAKER,
        login: "octo-org/a" + String(MAKER),
        owner: ORG,
        chain: [PERSON],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        // What `made` leaves it on: its standing came second in its stream.
        grantVersion: 2,
      },
    });
  const asks = async (
    method: string,
    path: string,
    body: unknown = null,
  ): Promise<{ readonly status: number; readonly said: unknown }> => {
    const res = await stub().fetch("https://tenant.local" + path, {
      method,
      headers: {
        Authorization: "Bearer " + (await itself()),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      said: text === "" ? null : (JSON.parse(text) as unknown),
    };
  };
  it("administers it only with all of: admin, and reads it with all of: read", async () => {
    await made(MAKER, givenOn([R1], "admin"));
    const { teamId: id } = (await ok(await owner(), "POST", "/reach/teams", {
      slug: "core",
      name: "Core",
    })) as { readonly teamId: number };
    const joins = async (): Promise<number> =>
      (
        await asks(
          "PUT",
          `/reach/teams/${String(id)}/members/${String(PERSON)}`,
          { role: "member" },
        )
      ).status;
    const standing = async (): Promise<unknown> =>
      (await asks("GET", "/projects/standing")).said;
    const inside = async (): Promise<number> =>
      (await asks("GET", `/reach/teams/${String(id)}/members`)).status;

    // One repository, though it administers that one and its person owns the organization.
    // It isn't inside, so it reads none of the organization's teams, and runs none.
    expect(await inside()).toBe(403);
    expect(await joins()).toBe(403);
    expect(await standing()).toMatchObject({ standing: "member" });
    // Every repository, only to read or to write: it's inside, and administers nothing.
    for (const role of ["read", "write"] as const) {
      await all("PUT", MAKER, role);
      expect(await inside()).toBe(200);
      expect(await joins()).toBe(403);
      expect(await standing()).toMatchObject({ standing: "member" });
    }
    await all("PUT", MAKER, "admin");
    expect(await joins()).toBeLessThan(300);
    expect(await standing()).toMatchObject({ standing: "owner" });
  });

  it("has on its own lists only the repositories it has a role on, and reads a public one by name", async () => {
    await made(MAKER, givenOn([R1]));
    await deliver({ kind: "repo", id: R2 }, [
      {
        type: "repo/visibility",
        seq: 2,
        at: 0,
        repoId: R2,
        visibility: "public",
      },
    ]);
    const lists = async (query = ""): Promise<readonly number[]> => {
      const { said } = await asks("GET", "/directory/repos?limit=100" + query);
      return (
        said as { readonly repos: readonly { readonly repoId: number }[] }
      ).repos
        .map((r) => r.repoId)
        .toSorted((a, b) => a - b);
    };
    expect(await lists()).toEqual([R1]);
    expect(await lists("&ownerId=" + String(ORG))).toEqual([R1, R2]);
    await give(MAKER, R2, "read");
    expect(await lists()).toEqual([R1, R2]);
  });
});

describe("a role given by hand to an organization's agent", () => {
  it("holds on any repository, at any role, beside what it was given as it was made", async () => {
    await made(MAKER, givenOn([R1, R2]));
    await give(MAKER, R3, "read");
    await give(MAKER, R1, "admin");
    await stands(MAKER, "live");
    await drain();
    expect(await role(MAKER, R1)).toBe("admin");
    expect(await role(MAKER, R2)).toBe("write");
    expect(await role(MAKER, R3)).toBe("read");
  });

  it("on every repository, is what it has where no row of its own says otherwise", async () => {
    await made(MAKER, givenOn([R1]));
    await all("PUT", MAKER, "read");
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R3)).toBe("read");
  });

  it("holds below what its maker has, and keeps its branch limit", async () => {
    // Made by an owner of the organization, with a role on every repository: its own row decides.
    await made(MAKER, givenOn("all"));
    await give(MAKER, R1, "triage");
    expect(await answered(MAKER, R1)).toMatchObject({
      role: "triage",
      refs: [],
    });
    await give(MAKER, R1, "write", ["refs/heads/agent/*"]);
    expect(await answered(MAKER, R1)).toMatchObject({
      role: "write",
      refs: [{ patterns: ["refs/heads/agent/*"] }],
    });
  });

  it("never reaches a stranger's agent: it's invited", async () => {
    const [STRANGER, THEIRS] = [7109, 2 ** 40 + 7031];
    const home = env.TenantDomain.getByName("t" + String(STRANGER));
    await ok(await service("auth", "delete"), "DELETE", "/", null, home);
    await ok(
      await service("auth", "construct"),
      "POST",
      "/",
      { tenantId: STRANGER, kind: "User", firstOwner: null },
      home,
    );
    await put(
      `INSERT INTO agent_homes (account_id, home_id) VALUES (${String(THEIRS)}, ${String(STRANGER)})`,
    );
    await expect(give(THEIRS, R3, "read")).rejects.toThrow(/422 .*invite-them/);
  });
});

describe("a repository's people", () => {
  /** A member, someone outside who writes here, someone outside who only reads, and the writer's agent. */
  const [MEMBER, WRITER, READER] = [7102, 7120, 7121];
  const THEIRS = 2 ** 40 + 7032;
  const seenBy = async (id: number, login: string) => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id,
        login,
        owner: null,
        chain: [],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: null,
      },
    });
    const { people, trimmed } = (await ok(
      seal,
      "GET",
      `/reach/people?repoId=${String(R1)}&affiliation=all&limit=100`,
    )) as Reach.PeopleAnswer;
    const { groups } = (await ok(
      seal,
      "GET",
      `/reach/people/by-role?repoId=${String(R1)}`,
    )) as Reach.PeopleByRoleAnswer;
    const said = (of: readonly Reach.Person[]) =>
      Object.fromEntries(
        of
          .filter((p) => p.maker !== undefined || p.person !== undefined)
          .map((p) => [p.accountId, [p.maker, p.person]]),
      );
    const byRole = said(groups.flatMap((g) => g.people));
    expect(byRole).toEqual(said(people));
    return {
      trimmed,
      agents: people.map((p) => p.accountId).filter((x) => x >= 2 ** 40),
      said: byRole,
      limited: people.find((p) => p.accountId === THEIRS)?.limitedBy,
    };
  };

  beforeEach(async () => {
    await addAccount(env.directory, { id: MEMBER, login: "hubot" });
    await addAccount(env.directory, { id: WRITER, login: "wren" });
    await addAccount(env.directory, { id: READER, login: "rhea" });
    await put(
      `INSERT INTO agent_homes (account_id, home_id) VALUES (${String(THEIRS)}, ${String(WRITER)})`,
    );
    await put(
      `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
    );
    await made(MAKER, givenOn("all"));
    await made(CHILD, givenOn([R1]));
    for (const [id, to, made] of [
      [WRITER, "write", null],
      [READER, "read", null],
      [THEIRS, "admin", path(WRITER, THEIRS)],
    ] as const)
      await put(
        `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(R1)}, ${String(id)}, '${to}', ${made === null ? "NULL" : `'${made}'`}, 1)`,
      );
  });

  it("say who made each agent and the person it acts for, the owner's agents and another's", async () => {
    for (const [id, login] of [
      [PERSON, "mona"],
      [MEMBER, "hubot"],
      [WRITER, "wren"],
    ] as const)
      expect(await seenBy(id, login), login).toMatchObject({
        trimmed: false,
        said: {
          [MAKER]: [PERSON, PERSON],
          [CHILD]: [MAKER, PERSON],
          [THEIRS]: [WRITER, WRITER],
        },
        // The same person it's held to.
        limited: { accountId: WRITER, role: "write" },
      });
  });

  it("say neither to someone outside who only reads it", async () => {
    const seen = await seenBy(READER, "rhea");
    expect(seen).toMatchObject({ trimmed: true, said: {}, limited: null });
    expect(seen.agents).toContain(THEIRS);
  });
});

describe("a role an administrator raises", () => {
  it("is worth what the person at the top of the agent's chain has, and ends with theirs", async () => {
    await addAccount(env.directory, { id: PLAIN, login: "hubot" });
    await ok(await owner(), "PUT", "/reach/base", { base: null });
    await put(
      `INSERT INTO members (account_id, role) VALUES (${String(PLAIN)}, 'member')`,
    );
    await give(PLAIN, R1, "read");
    await made(THEIR_AGENT, givenOn("all"));
    await give(THEIR_AGENT, R1, "write");
    expect(
      await rows(
        `SELECT role FROM access WHERE account_id = ${String(THEIR_AGENT)} AND repo_id = ${String(R1)}`,
      ),
    ).toEqual([{ role: "write" }]);
    expect(await role(THEIR_AGENT, R1)).toBe("read");
    await takeOff(PLAIN, R1);
    expect(await role(THEIR_AGENT, R1)).toBe(null);
  });

  it("above the agent that made it, comes down with that agent's", async () => {
    await made(MAKER, givenOn("all"));
    await made(CHILD, givenOn("all"));
    await give(MAKER, R1, "triage");
    await drain();
    await give(CHILD, R1, "write");
    expect(await role(CHILD, R1)).toBe("write");
    await give(MAKER, R1, "read");
    // From the next request, and once the rows below have been gone through.
    expect(await role(CHILD, R1)).toBe("read");
    await drain();
    expect(await role(CHILD, R1)).toBe("read");
    expect(await role(MAKER, R1)).toBe("read");
  });
});

describe("all of, taken away", () => {
  it("and given again to an agent below, reaches the repositories it had rows on", async () => {
    await made(MAKER, givenOn("all"));
    await made(CHILD, givenOn("all"));
    await give(CHILD, R1, "read");
    await all("DELETE", MAKER);
    await drain();
    expect(await role(CHILD, R1)).toBe(null);
    await all("PUT", CHILD, "write");
    expect(await role(CHILD, R1)).toBe("write");
    expect(await role(CHILD, R2)).toBe("write");
  });

  it("leaves the agent's own collaborator rows, before its cascade has run and after", async () => {
    await made(MAKER, givenOn("all"));
    await give(MAKER, R1, "write");
    await all("DELETE", MAKER);
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe(null);
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await rows("SELECT 1 FROM withdrawals")).toEqual([]);
  });
});

describe("a role on every repository, seen and taken away (#906)", () => {
  const login = (id: number): string => "octo-org/a" + String(id);
  const asAgent = (
    id: number,
    repos: readonly number[] | "all" | null = null,
  ): Promise<string> =>
    testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id,
        login: login(id),
        owner: ORG,
        chain: [...(CHAINS.get(id) ?? [])],
        token:
          repos === null
            ? null
            : {
                id: "t906",
                scopes: { administration: "write" },
                repos,
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: versions.get(id) ?? 0,
      },
    });
  const losing = async (seal: string, id: number): Promise<unknown> =>
    ok(seal, "GET", `/reach/agents/${String(id)}/all/losing`);

  beforeEach(async () => {
    await made(MAKER, givenOn("all", "admin"));
    await made(CHILD, null);
    await made(THIRD, null);
    await made(FOURTH, null);
  });

  it("leaves those below on the repositories the agent has a role of its own on, before the cascade and after", async () => {
    await give(MAKER, R1, "write");
    await give(CHILD, R1, "write");
    await give(CHILD, R2, "write");
    await all("PUT", THIRD, "write");
    expect(await losing(await owner(), MAKER)).toMatchObject({
      role: "admin",
      known: true,
      next: null,
      agents: [
        { accountId: CHILD, login: login(CHILD), role: null, repositories: 1 },
        { accountId: THIRD, login: login(THIRD), role: "write" },
      ],
      by: {
        loses: [{ name: "r" + String(R2), agents: 1 }],
        more: 0,
        keeps: ["r" + String(R1)],
        keepsMore: false,
      },
    });
    await all("DELETE", MAKER);
    for (const when of ["at once", "after"]) {
      expect(await role(MAKER, R1), when).toBe("write");
      expect(await role(MAKER, R2), when).toBe(null);
      expect(await role(CHILD, R1), when).toBe("write");
      expect(await role(CHILD, R2), when).toBe(null);
      expect(await role(THIRD, R1), when).toBe(null);
      if (when === "at once") await drain();
    }
    expect(await losing(await owner(), MAKER)).toMatchObject({
      role: null,
      agents: [],
    });
  });

  it("leaves a deleted repository out of what those below lose, though their rows wait for its restore", async () => {
    await give(CHILD, R2, "write");
    await deliver({ kind: "repo", id: R2 }, [
      { type: "repo/deleted", seq: 2, at: 0, repoId: R2 },
    ]);
    expect(await losing(await owner(), MAKER)).toMatchObject({
      role: "admin",
      agents: [],
      by: { loses: [], more: 0, keeps: [] },
    });
  });

  it("lowered, lowers nobody where the agent has a role of its own", async () => {
    await give(MAKER, R1, "write");
    await give(CHILD, R1, "write");
    await give(CHILD, R2, "write");
    await all("PUT", MAKER, "read");
    for (const when of ["at once", "after"]) {
      expect(await role(CHILD, R1), when).toBe("write");
      expect(await role(CHILD, R2), when).toBe("read");
      if (when === "at once") await drain();
    }
  });

  it("given a role of its own after the mark, spares nobody what the mark took", async () => {
    await give(CHILD, R1, "write");
    await all("DELETE", MAKER);
    await give(MAKER, R1, "write");
    expect(await role(CHILD, R1)).toBe(null);
    await drain();
    expect(await role(CHILD, R1)).toBe(null);
  });

  it("is taken by the owner or an agent above, and by nobody else", async () => {
    await all("PUT", CHILD, "write");
    const path = `/reach/agents/${String(CHILD)}/all`;
    await made(TWIN, givenOn("all", "write"));
    for (const [who, seal] of [
      ["itself", await asAgent(CHILD)],
      ["one below", await asAgent(THIRD)],
      ["one beside", await asAgent(TWIN)],
      ["one above, kept to a repository", await asAgent(MAKER, [R1])],
      ["a stranger", await member()],
    ] as const) {
      await expect(ok(seal, "DELETE", path), who).rejects.toThrow(/40[34]/);
      await expect(losing(seal, CHILD), who).rejects.toThrow(/40[34]/);
    }
    expect(await role(CHILD, R1)).toBe("write");
    // An agent above could be told of a repository it can't read: it hears how many, and no names.
    expect(await losing(await asAgent(MAKER), CHILD)).toMatchObject({
      role: "write",
      by: null,
    });
    await ok(await asAgent(MAKER), "DELETE", path);
    expect(await role(CHILD, R1)).toBe(null);
  });

  it("lists who has one, highest first, with who made it, a page at a time", async () => {
    await all("PUT", CHILD, "write");
    await all("PUT", THIRD, "write");
    await all("PUT", FOURTH, "read");
    const read = async (query: string): Promise<Reach.EverywhereAnswer> =>
      (await ok(
        await owner(),
        "GET",
        "/reach/everywhere?" + query,
      )) as Reach.EverywhereAnswer;
    const whole = await read("limit=100");
    expect(
      whole.agents.map((a) => [a.accountId, a.role, a.maker?.accountId]),
    ).toEqual([
      [MAKER, "admin", PERSON],
      [CHILD, "write", MAKER],
      [THIRD, "write", CHILD],
      [FOURTH, "read", THIRD],
    ]);
    expect(whole).toMatchObject({ total: 4, next: null });
    const first = await read("limit=2");
    const rest = await read(
      "limit=2&after=" + encodeURIComponent(first.next ?? ""),
    );
    expect([...first.agents, ...rest.agents]).toEqual(whole.agents);
    expect(rest.next).toBe(null);
    // One that's revoked keeps its role, and can do nothing with it until it's restored.
    const revokedAt = (at: string) =>
      rows(
        `UPDATE accounts SET revoked_at = ${at} WHERE account_id = ${String(CHILD)}`,
      );
    await revokedAt("5");
    const working = await read("limit=100&working=1");
    expect(working.agents.map((a) => a.accountId)).toEqual([
      MAKER,
      THIRD,
      FOURTH,
    ]);
    expect(working.total).toBe(3);
    expect((await read("limit=100")).total).toBe(4);
    await revokedAt("NULL");
    // Gone from it at once, with those below.
    await all("DELETE", CHILD);
    expect((await read("limit=100")).total).toBe(1);
    await expect(
      ok(await member(), "GET", "/reach/everywhere?limit=3"),
    ).rejects.toThrow(/40[34]/);
  });
});

describe("branch limits set on the agent above", () => {
  const AGENT = ["refs/heads/agent/*"];
  const limitsOf = (id: number, repoId: number): Promise<unknown[]> =>
    rows(
      `SELECT role, refs FROM access WHERE account_id = ${String(id)} AND repo_id = ${String(repoId)}`,
    );

  it("reach those below, so the agent above retiring doesn't lift them", async () => {
    await made(MAKER, givenOn([R1, R2]));
    await made(CHILD, givenOn([R1, R2]));
    await give(MAKER, R1, "write", AGENT);
    // From the next request, off the maker's own row.
    expect((await answered(CHILD, R1)).refs).toMatchObject([
      { patterns: AGENT },
    ]);
    await drain();
    expect(await limitsOf(CHILD, R1)).toEqual([
      { role: "write", refs: JSON.stringify(AGENT) },
    ]);
    expect(await limitsOf(CHILD, R2)).toEqual([{ role: "write", refs: null }]);
    expect((await answered(CHILD, R1, [PERSON])).refs).toMatchObject([
      { patterns: AGENT },
    ]);
  });

  it("reach one below whose path wasn't known, and wait for the agent's own", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: Date.now() },
          () => {
            state.storage.sql.exec("UPDATE access SET creator_path = NULL");
          },
        );
        state.storage.sql.exec("UPDATE accounts SET chain = NULL");
      },
    );
    await give(MAKER, R1, "write", AGENT);
    // Neither this Tenant nor the directory knows their makers: the limits wait.
    await turn();
    expect(await limitsOf(CHILD, R1)).toEqual([{ role: "write", refs: null }]);
    // Each one's next request says who they are.
    await answered(CHILD, R1);
    await answered(MAKER, R1);
    await drain();
    expect(await limitsOf(CHILD, R1)).toEqual([
      { role: "write", refs: JSON.stringify(AGENT) },
    ]);
  });

  it("leave one below with other limits of its own only reading", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    await give(CHILD, R1, "write", ["refs/heads/docs/*"]);
    await give(MAKER, R1, "write", AGENT);
    await drain();
    expect(await role(CHILD, R1)).toBe("read");
  });

  it("reach one below through all of, as a row of its own there", async () => {
    await made(MAKER, givenOn("all"));
    await made(CHILD, givenOn("all"));
    await give(MAKER, R1, "write", AGENT);
    await drain();
    expect(await limitsOf(CHILD, R1)).toEqual([
      { role: "write", refs: JSON.stringify(AGENT) },
    ]);
    expect(await role(CHILD, R2)).toBe("write");
  });
});

/** Rows put in by hand, as the conversion wrote them: in an act, with no one told. */
const put = (query: string, on = stub()): Promise<void> =>
  runInDurableObject(on, (_: TenantDomain, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, admin: false, now: 1 },
      () => {
        state.storage.sql.exec(query);
      },
    );
  });

/** A path, the owner first (creator-path.ts). */
const path = (...ids: readonly number[]): string => ids.map(segment).join("");

describe("a role an agent hands one below it", () => {
  const AGENT = ["refs/heads/agent/*"];
  /** The agent `id` sets one's role itself, as MCP's set_access does: its status, and the row then. */
  const hands = async (
    id: number,
    to: number,
    change: object,
    repoId: number = R1,
  ): Promise<readonly unknown[]> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id,
        login: "octo-org/a" + String(id),
        owner: ORG,
        chain: [...(CHAINS.get(id) ?? [])],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: versions.get(id) ?? 0,
      },
    });
    const res = await stub().fetch(
      `https://tenant.local/reach/access/${String(repoId)}/${String(to)}`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(change),
      },
    );
    await res.text();
    const row = await rows(
      `SELECT role, refs FROM access WHERE account_id = ${String(to)} AND repo_id = ${String(repoId)}`,
    );
    return [res.status, row[0] ?? null];
  };

  it("is at most its own here, never admin, and never to one beside it", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R2]));
    await made(TWIN, givenOn([R2]));
    expect(await hands(MAKER, CHILD, { role: "maintain" })).toEqual([
      403,
      null,
    ]);
    expect(await hands(MAKER, CHILD, { role: "admin" })).toEqual([403, null]);
    expect(await hands(MAKER, CHILD, { role: "write" }, R3)).toEqual([
      expect.any(Number),
      null,
    ]);
    expect(await hands(MAKER, TWIN, { role: "read" })).toEqual([403, null]);
    expect(await hands(MAKER, CHILD, { role: "write" })).toEqual([
      200,
      { role: "write", refs: null },
    ]);
  });

  it("lowers one, and neither raises it nor gives back one taken away", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    expect(await hands(MAKER, CHILD, { role: "read" })).toMatchObject([
      200,
      { role: "read" },
    ]);
    expect(await hands(MAKER, CHILD, { role: "write" })).toMatchObject([
      403,
      { role: "read" },
    ]);
    await takeOff(CHILD, R1);
    expect(await hands(MAKER, CHILD, { role: "read" })).toEqual([403, null]);
  });

  it("doesn't raise one it holds through all of the owner's repositories", async () => {
    await made(MAKER, givenOn("all"));
    await made(CHILD, givenOn("all", "read"));
    expect(await hands(MAKER, CHILD, { role: "write" })).toEqual([403, null]);
    expect(await hands(MAKER, CHILD, { role: "read" })).toMatchObject([
      200,
      { role: "read" },
    ]);
  });

  it("keeps the branches an administrator kept it to, and never lifts or widens them", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    await give(CHILD, R1, "write", AGENT);
    const kept = JSON.stringify(AGENT);
    for (const role of ["write", "triage"] as const)
      expect(await hands(MAKER, CHILD, { role })).toEqual([
        200,
        { role, refs: kept },
      ]);
    for (const refs of [null, [...AGENT, "refs/heads/main"]])
      expect(await hands(MAKER, CHILD, { role: "triage", refs })).toEqual([
        403,
        { role: "triage", refs: kept },
      ]);
  });

  it("where it's kept to some branches itself, keeps a narrower limit, and gives its own where there's none", async () => {
    const both = [...AGENT, "refs/heads/docs/*"];
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    await give(CHILD, R1, "write", AGENT);
    await give(MAKER, R1, "write", both);
    expect(await hands(MAKER, CHILD, { role: "write" })).toEqual([
      200,
      { role: "write", refs: JSON.stringify(AGENT) },
    ]);
    await made(THIRD, givenOn([R2]));
    expect(await hands(MAKER, THIRD, { role: "write" })).toEqual([
      200,
      { role: "write", refs: JSON.stringify(both) },
    ]);
  });
});

describe("leaving the organization", () => {
  /** A member, the agent they made, the one that made, and another of theirs. */
  const MEMBER = 7102;
  const [THEIRS, BELOW, OTHER] = [
    2 ** 40 + 7011,
    2 ** 40 + 7012,
    2 ** 40 + 7013,
  ];
  const chains = new Map([
    [THEIRS, [MEMBER]],
    [BELOW, [THEIRS, MEMBER]],
    [OTHER, [MEMBER]],
  ]);
  const pathOf = (id: number): string =>
    path(...[id, ...(chains.get(id) ?? [])].reverse());
  const held = async (id: number, repoId: number): Promise<Reach.Role | null> =>
    (
      (await ok(
        await service("repo", "authorize"),
        "GET",
        `/reach/role?repoId=${String(repoId)}&accountId=${String(id)}&chain=${(chains.get(id) ?? []).join(",")}`,
      )) as Answer
    ).role;

  beforeEach(async () => {
    await addAccount(env.directory, { id: MEMBER, login: "hubot" });
    await made(MAKER, givenOn([R1]));
    await put(
      `INSERT INTO members (account_id, role) VALUES ${[MEMBER, ...chains.keys()].map((id) => `(${String(id)}, 'member')`).join(", ")}`,
    );
    // The member holds the repository themselves, so it isn't their own role ending that this shows.
    for (const repoId of [R1, R2])
      await put(
        `INSERT INTO access (repo_id, account_id, role, given_at) VALUES (${String(repoId)}, ${String(MEMBER)}, 'write', 1)`,
      );
    for (const id of chains.keys()) {
      await put(
        `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(R1)}, ${String(id)}, 'write', '${pathOf(id)}', 1)`,
      );
      await put(
        `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(id)}, 'write', '${pathOf(id)}', 1)`,
      );
    }
    for (const id of chains.keys())
      for (const repoId of [R1, R2])
        expect(await held(id, repoId)).toBe("write");
  });
  const leaves = async (id: number, keep = false): Promise<unknown> =>
    ok(
      await owner(),
      "DELETE",
      `/reach/members/${String(id)}${keep ? "?keep=1" : ""}`,
    );
  const leaving = async (id: number): Promise<unknown> =>
    ok(await owner(), "GET", `/reach/members/${String(id)}/leaving`);
  const invited = (
    id: number,
    at: number,
    repoId: number = R3,
  ): Promise<void> =>
    put(
      `INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) VALUES (${String(id)}, 'repo', ${String(repoId)}, ${String(MEMBER)}, 'write', ${String(PERSON)}, ${String(at)}, ${String(Date.now() + 10 ** 9)})`,
    );

  it("leaves them off a repository's people while their rows are still going", async () => {
    const listed = async (): Promise<readonly number[]> =>
      (
        (await ok(
          await owner(),
          "GET",
          `/reach/people?repoId=${String(R2)}&affiliation=direct&limit=100`,
        )) as { people: readonly Reach.Person[] }
      ).people.map((p) => p.accountId);
    expect(await listed()).toContain(MEMBER);
    // Their leaving as its act leaves it: membership gone, the mark set, their rows not yet taken.
    await put(
      `INSERT INTO withdrawals (repo_id, path, at, role, excepts) VALUES (0, '${path(MEMBER)}', ${String(Date.now())}, NULL, 1)`,
    );
    await put(`DELETE FROM members WHERE account_id = ${String(MEMBER)}`);
    expect(await listed()).not.toContain(MEMBER);
    // Nor does an agent of theirs made meanwhile get a copy of what they're losing.
    const LATE = 2 ** 40 + 7020;
    await ok(
      await service("repo", "made-copy"),
      "POST",
      `/reach/agents/${String(LATE)}/like`,
      {
        makerId: MEMBER,
        path: path(ORG, MEMBER, LATE),
        repos: null,
        cap: 5,
        after: 0,
      },
    );
    expect(
      await rows(
        `SELECT repo_id FROM access WHERE account_id = ${String(LATE)}`,
      ),
    ).toEqual([]);
  });

  it("takes a row given just before, however far a burst of marks ran the clock ahead", async () => {
    // A mark stamped ahead of the clock, and finished: a row given after it is stamped past it.
    const ahead = Date.now() + 60_000;
    await put(
      `INSERT INTO withdrawals (repo_id, path, at, role, excepts) VALUES (0, '${path(PERSON, 2 ** 40 + 7999)}', ${String(ahead)}, NULL, 0)`,
    );
    await put(`UPDATE mark_clock SET last = ${String(ahead)}`);
    await ok(
      await owner(),
      "PUT",
      `/reach/access/${String(R3)}/${String(MEMBER)}`,
      {
        role: "write",
        refs: null,
        paths: null,
      },
    );
    await put("DELETE FROM withdrawals");
    expect(await held(MEMBER, R3)).toBe("write");
    await leaves(MEMBER);
    expect(await held(MEMBER, R3)).toBe(null);
  });

  it("takes everything they and their agents were given here, from the next request, and nothing of the organization's own", async () => {
    await leaves(MEMBER);
    for (const when of ["at once", "after"]) {
      for (const id of [MEMBER, ...chains.keys()])
        for (const repoId of [R1, R2])
          expect(await held(id, repoId), when).toBe(null);
      const { people } = (await ok(
        await owner(),
        "GET",
        `/reach/people?repoId=${String(R2)}&affiliation=direct&limit=100`,
      )) as { people: readonly Reach.Person[] };
      expect(
        people.map((p) => p.accountId),
        when,
      ).not.toContain(MEMBER);
      if (when === "at once") await drain();
    }
    expect(await role(MAKER, R1)).toBe("write");
    expect(
      await rows(
        "SELECT account_id AS id FROM access ORDER BY account_id, repo_id",
      ),
    ).toEqual([{ id: MAKER }]);
    expect(await rows("SELECT 1 FROM agent_all")).toEqual([]);
    expect(await rows("SELECT 1 FROM withdrawals")).toEqual([]);
    // Given again, it's theirs again, while the person above has their own back.
    await put(
      `INSERT INTO access (repo_id, account_id, role, given_at) VALUES (${String(R1)}, ${String(MEMBER)}, 'write', ${String(Date.now())})`,
    );
    await put(
      `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(R1)}, ${String(BELOW)}, 'write', '${pathOf(BELOW)}', ${String(Date.now())})`,
    );
    expect(await held(BELOW, R1)).toBe("write");
  });

  it("takes an agent's own, and what's below it, where only it leaves", async () => {
    await leaves(THEIRS);
    for (const when of ["at once", "after"]) {
      for (const repoId of [R1, R2]) {
        expect(await held(THEIRS, repoId), when).toBe(null);
        expect(await held(BELOW, repoId), when).toBe(null);
        expect(await held(OTHER, repoId), when).toBe("write");
      }
      if (when === "at once") await drain();
    }
    expect(await rows("SELECT account_id AS id FROM agent_all")).toEqual([
      { id: OTHER },
    ]);
    expect(await rows("SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("takes the organization's own agent's, and what's below it, where an owner takes it off", async () => {
    const [OWN, FIRST, SECOND] = [
      2 ** 40 + 7021,
      2 ** 40 + 7022,
      2 ** 40 + 7023,
    ];
    const at = [path(ORG, OWN), path(ORG, OWN, FIRST)];
    const line = new Map([
      [OWN, at[0]],
      [FIRST, at[1]],
      [SECOND, (at[1] ?? "") + segment(SECOND)],
    ]);
    await put(
      `INSERT INTO members (account_id, role) VALUES (${String(OWN)}, 'member')`,
    );
    for (const [id, p] of line)
      for (const repoId of [R1, R2])
        await put(
          `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(repoId)}, ${String(id)}, 'write', '${String(p)}', 1)`,
        );
    // One below holds an "all of" row too: it's still one agent.
    await put(
      `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(SECOND)}, 'write', '${String(line.get(SECOND))}', 1)`,
    );
    const nothing = { count: 0, more: false, names: [] };
    expect(await leaving(OWN)).toEqual({
      agents: 2,
      more: false,
      repositories: nothing,
    });
    expect(await leaving(MEMBER)).toMatchObject({
      agents: 3,
      more: false,
      repositories: { count: 2, more: false },
    });
    await leaves(OWN);
    await drain();
    for (const id of line.keys())
      expect(
        await rows(`SELECT 1 FROM access WHERE account_id = ${String(id)}`),
      ).toEqual([]);
    expect(await leaving(OWN)).toEqual({
      agents: 0,
      more: false,
      repositories: nothing,
    });
    // Nobody else's went.
    expect(await held(THEIRS, R1)).toBe("write");
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("gives back what an owner gives them again, while what they had is still going", async () => {
    await leaves(MEMBER);
    // Before any page of the old rows has gone.
    // An owner asks again, and they accept: a person comes back to a repository by invitation.
    await invited(504, Date.now(), R1);
    await ok(await member(), "POST", "/reach/invitations/504/accept");
    for (const when of ["at once", "after"]) {
      expect(await held(MEMBER, R1), when).toBe("write");
      expect(await held(MEMBER, R2), when).toBe(null);
      if (when === "at once") await drain();
    }
  });

  it("goes a page at a time, all of it refused from the act on", async () => {
    const many = Array.from({ length: 120 }, (_, i) => 8000 + i);
    for (const repoId of many)
      await put(
        `INSERT INTO access (repo_id, account_id, role, given_at) VALUES (${String(repoId)}, ${String(MEMBER)}, 'write', 1)`,
      );
    await leaves(MEMBER);
    expect(await held(MEMBER, R1)).toBe(null);
    const left = `SELECT 1 FROM access WHERE account_id = ${String(MEMBER)}`;
    expect((await rows(left)).length).toBe(122);
    await drain();
    expect(await rows(left)).toEqual([]);
    expect(await rows("SELECT 1 FROM withdrawals")).toEqual([]);
  });

  it("takes their open invitations to repositories, and leaves one made since", async () => {
    await invited(501, 1);
    await leaves(MEMBER);
    await drain();
    expect(await rows("SELECT invite_id FROM invitations")).toEqual([]);
    await invited(502, Date.now() + 1000);
    await drain();
    expect((await rows("SELECT 1 FROM invitations")).length).toBe(1);
  });

  it("kept as an outside collaborator, keeps their own and loses their agents'", async () => {
    await invited(503, 1);
    await leaves(MEMBER, true);
    for (const when of ["at once", "after"]) {
      for (const repoId of [R1, R2]) {
        expect(await held(MEMBER, repoId), when).toBe("write");
        expect(await held(THEIRS, repoId), when).toBe(null);
      }
      if (when === "at once") await drain();
    }
    expect((await rows("SELECT 1 FROM invitations")).length).toBe(1);
    expect(
      await rows(`SELECT 1 FROM members WHERE account_id = ${String(MEMBER)}`),
    ).toEqual([]);
  });
});

describe("an agent that answers to another now", () => {
  /** Another of the organization's agents, which takes CHILD over. */
  const TAKER = 2 ** 40 + 7005;
  const moves = async (id: number, chain: readonly number[]): Promise<void> => {
    const seq = (at.get(id) ?? 0) + 1;
    at.set(id, seq);
    await deliver({ kind: "account", id }, [
      { type: "account/chain", seq, at: 0, accountId: id, chain: [...chain] },
    ]);
  };
  beforeEach(async () => {
    CHAINS.set(TAKER, [PERSON]);
    await made(MAKER, givenOn("all"));
    await made(TAKER, givenOn("all"));
    await made(CHILD, givenOn("all"));
    await give(CHILD, R1, "write");
  });
  const now = (repoId: number): Promise<Reach.Role | null> =>
    answered(CHILD, repoId, [TAKER, PERSON]).then((a) => a.role);

  it("loses what's withdrawn from its new maker, and not from its old one", async () => {
    await moves(CHILD, [TAKER, PERSON]);
    await takeOff(MAKER, R1);
    await takeOff(MAKER, R2);
    await drain();
    expect(await now(R1)).toBe("write");
    expect(await now(R2)).toBe("write");
    await takeOff(TAKER, R1);
    await takeOff(TAKER, R2);
    expect(await now(R1)).toBe(null);
    await drain();
    expect(await now(R1)).toBe(null);
    expect(await now(R2)).toBe(null);
    expect(await now(R3)).toBe("write");
  });

  it("escapes nothing withdrawn or limited above it that hadn't reached it", async () => {
    const AGENT = ["refs/heads/agent/*"];
    await takeOff(MAKER, R1);
    await takeOff(MAKER, R2);
    await give(MAKER, R3, "write", AGENT);
    await moves(CHILD, [TAKER, PERSON]);
    for (const when of ["at once", "after"]) {
      expect(await now(R1), when).toBe(null);
      expect(await now(R2), when).toBe(null);
      expect(
        (await answered(CHILD, R3, [TAKER, PERSON])).refs,
        when,
      ).toMatchObject([{ patterns: AGENT }]);
      if (when === "at once") await drain();
    }
  });

  it("escapes nothing withdrawn above it where its rows carried no path yet", async () => {
    await takeOff(MAKER, R1);
    await takeOff(MAKER, R2);
    await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) => {
        for (const table of ["access", "agent_all"])
          state.storage.sql.exec(
            `UPDATE ${table} SET creator_path = NULL WHERE account_id = ?`,
            CHILD,
          );
      },
    );
    await moves(CHILD, [TAKER, PERSON]);
    for (const when of ["at once", "after"]) {
      expect(await now(R1), when).toBe(null);
      expect(await now(R2), when).toBe(null);
      expect(await now(R3), when).toBe("write");
      if (when === "at once") await drain();
    }
  });

  it("escapes nothing as the agent above it retires", async () => {
    await all("DELETE", MAKER);
    await moves(CHILD, [PERSON]);
    for (const when of ["at once", "after"]) {
      expect((await answered(CHILD, R1, [PERSON])).role, when).toBe(null);
      expect((await answered(CHILD, R2, [PERSON])).role, when).toBe(null);
      if (when === "at once") await drain();
    }
  });

  it("is told at another owner's Tenant, where all it has is all of", async () => {
    // Its home is a person's, and the place it has is here.
    const home = env.TenantDomain.getByName("t" + String(PERSON));
    const theirs = [2 ** 40 + 7021, 2 ** 40 + 7022, 2 ** 40 + 7023] as const;
    const [FROM, TO, IT] = theirs;
    const held = async (repoId: number): Promise<Reach.Role | null> =>
      (
        (await ok(
          await service("repo", "authorize"),
          "GET",
          `/reach/role?repoId=${String(repoId)}&accountId=${String(IT)}&chain=${[TO, PERSON].join(",")}`,
        )) as Answer
      ).role;
    await ok(await service("auth", "delete"), "DELETE", "/", null, home);
    await ok(
      await service("auth", "construct"),
      "POST",
      "/",
      { tenantId: PERSON, kind: "User", firstOwner: null },
      home,
    );
    await put(
      `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(IT)}, 'mona/it', 'Bot', '', ${String(PERSON)}, '${JSON.stringify([FROM, PERSON])}')`,
      home,
    );
    await put(
      `INSERT INTO sources (account_id, source_id, role) VALUES (${String(IT)}, ${String(ORG)}, NULL)`,
      home,
    );
    await put(
      `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(TO)}, 'write', '${path(PERSON, TO)}', 1), (${String(IT)}, 'write', '${path(PERSON, FROM, IT)}', 1)`,
    );
    await ok(
      await service("auth", "replication"),
      "POST",
      "/replication/deliver",
      {
        stream: { kind: "account", id: IT },
        events: [
          {
            type: "account/chain",
            seq: 1,
            at: 0,
            accountId: IT,
            chain: [TO, PERSON],
          },
        ],
      },
      home,
    );
    await runInDurableObject(
      home,
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    expect(
      await rows(
        `SELECT creator_path AS path FROM agent_all WHERE account_id = ${String(IT)}`,
      ),
    ).toEqual([{ path: path(PERSON, TO, IT) }]);
    expect(await held(R1)).toBe("write");
    await takeOff(TO, R1);
    expect(await held(R1)).toBe(null);
    await drain();
    expect(await held(R1)).toBe(null);
    expect(await held(R2)).toBe("write");
  });
});

describe("an agent of another owner's, by its request here", () => {
  it("that names other makers than its rows do, takes the directory's", async () => {
    const [FROM, TO, IT, SAME] = [31, 32, 33, 34].map(
      (n) => 2 ** 40 + 7000 + n,
    ) as [number, number, number, number];
    for (const [id, maker] of [
      [FROM, PERSON],
      [TO, PERSON],
      [IT, TO],
      [SAME, FROM],
    ] as const)
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?1, ?2, 'a' || ?1, 'a' || ?1, ?3)",
        )
        .bind(id, PERSON, maker)
        .run();
    for (const id of [IT, SAME])
      await put(
        `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(id)}, 'write', '${path(PERSON, FROM, id)}', 1)`,
      );
    // Both name TO: one moved to it, one's word is older than its last move.
    const authorize = await service("repo", "authorize");
    for (const id of [IT, SAME])
      await expect(
        ok(
          authorize,
          "GET",
          `/reach/role?repoId=${String(R1)}&accountId=${String(id)}&chain=${[TO, PERSON].join(",")}&homeId=${String(PERSON)}`,
        ),
      ).rejects.toThrow("no-grant");
    await drain();
    expect(
      await rows(
        "SELECT creator_path AS path FROM agent_all ORDER BY account_id",
      ),
    ).toEqual([
      { path: path(PERSON, TO, IT) },
      { path: path(PERSON, FROM, SAME) },
    ]);
  });
});

describe("a deleted repository's role, for whoever deleted it", () => {
  it("is what they'd hold were it live, as it stands now, and nobody's by its listing", async () => {
    const wide = givenOn([R1, R2]);
    await made(MAKER, wide);
    await made(CHILD, wide);
    await made(TWIN, givenOn([R2]));
    await give(MAKER, R1, "admin");
    await deliver({ kind: "repo", id: R1 }, [
      { type: "repo/deleted", seq: 2, at: 0, repoId: R1 },
    ]);
    const deleted = async (id: number): Promise<Reach.Role | null> =>
      (
        (await ok(
          await service("repo", "authorize"),
          "GET",
          `/reach/role?repoId=${String(R1)}&accountId=${String(id)}&chain=${(CHAINS.get(id) ?? []).join(",")}&deletedOwner=${String(ORG)}` +
            (id === PERSON ? "" : `&homeId=${String(ORG)}`),
        )) as Answer
      ).role;
    expect(await role(MAKER, R1)).toBe(null);
    expect(await deleted(MAKER)).toBe("admin");
    expect(await deleted(CHILD)).toBe("write");
    expect(await deleted(TWIN)).toBe(null);
    // An organization's owner has every role there, by the owner its row names.
    expect(await deleted(PERSON)).toBe("admin");
    // Everything taken from the agent meanwhile takes this too.
    await put(
      `INSERT INTO withdrawals (repo_id, path, role, excepts, at) SELECT 0, creator_path, NULL, 1, given_at FROM access WHERE repo_id = ${String(R1)} AND account_id = ${String(MAKER)}`,
    );
    expect(await deleted(MAKER)).toBe(null);
  });
});

describe("a key given to an agent an agent made", () => {
  it("is its to use where its own row stands, though its maker has none there", async () => {
    await made(MAKER, givenOn([R1, R2]));
    await made(CHILD, givenOn([R1, R2]));
    await takeOff(MAKER, R2);
    await drain();
    await give(CHILD, R2, "write");
    expect(await role(MAKER, R2)).toBe(null);
    expect(
      await ok(
        await service("repo", "authorize"),
        "GET",
        `/reach/key-standing?repoId=${String(R2)}&accountId=${String(CHILD)}&homeId=${String(ORG)}`,
      ),
    ).toMatchObject({ may: true });
  });

  it("isn't its to use while its organization is deleted, and is again once that's restored", async () => {
    await made(MAKER, givenOn([R1]));
    await made(CHILD, givenOn([R1]));
    const ask = async (path: string): Promise<unknown> =>
      await ok(
        await service("repo", "authorize"),
        "GET",
        `/reach/${path}?repoId=${String(R1)}&accountId=${String(CHILD)}&homeId=${String(ORG)}`,
      );
    const mark = async (
      seq: number,
      deletion: { at: number; by: number; until: number } | null,
    ): Promise<void> => {
      await deliver({ kind: "account", id: ORG }, [
        { type: "account/deletion", seq, at: 0, accountId: ORG, deletion },
      ]);
    };
    expect(await ask("key-standing")).toMatchObject({ may: true });
    await mark(2, { at: 1_000, by: PERSON, until: 2_000 });
    // The agent itself hasn't been stopped yet: the mark alone is enough.
    expect(await ask("key-standing")).toEqual({
      may: false,
      why: "repository",
    });
    // And at its home, which another owner's repository asks.
    expect(await ask("key-grant")).toEqual({ may: false, why: "agent" });
    await mark(3, null);
    expect(await ask("key-standing")).toMatchObject({ may: true });
    expect(await ask("key-grant")).toMatchObject({ may: true });
  });

  it("isn't an outside agent's to use while the organization is deleted: nothing stops that agent itself", async () => {
    const IT = 2 ** 40 + 7031;
    const home = env.TenantDomain.getByName("t" + String(PERSON));
    await ok(await service("auth", "delete"), "DELETE", "/", null, home);
    await ok(
      await service("auth", "construct"),
      "POST",
      "/",
      { tenantId: PERSON, kind: "User", firstOwner: null },
      home,
    );
    await ok(
      await service("auth", "replication"),
      "POST",
      "/replication/deliver",
      {
        stream: { kind: "account", id: IT },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 0,
            accountId: IT,
            login: "mona/it",
            kind: "Bot",
            ownerId: PERSON,
            name: "an agent",
          },
          standing(IT, 2, "live"),
          {
            type: "account/chain",
            seq: 3,
            at: 0,
            accountId: IT,
            chain: [PERSON],
          },
        ],
      },
      home,
    );
    await put(
      `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(IT)}, 'write', '${path(PERSON, IT)}', 1)`,
    );
    const ask = async (): Promise<unknown> =>
      await ok(
        await service("repo", "authorize"),
        "GET",
        `/reach/key-standing?repoId=${String(R1)}&accountId=${String(IT)}&homeId=${String(PERSON)}`,
      );
    const mark = async (
      seq: number,
      deletion: { at: number; by: number; until: number } | null,
    ): Promise<void> => {
      await deliver({ kind: "account", id: ORG }, [
        { type: "account/deletion", seq, at: 0, accountId: ORG, deletion },
      ]);
    };
    expect(await ask()).toMatchObject({ may: true });
    await mark(2, { at: 1_000, by: PERSON, until: 2_000 });
    expect(await ask()).toEqual({ may: false, why: "repository" });
    await mark(3, null);
    expect(await ask()).toMatchObject({ may: true });
  });
});

it("a program's start gives its person's own new lead its role, and nobody else anything", async () => {
  const start = async (
    person: number,
    repoId: number,
    id: number,
    by = person,
  ): Promise<number> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "program", for: person },
    });
    const res = await stub().fetch(
      `https://tenant.local/reach/access/${String(repoId)}/${String(id)}`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          role: "admin",
          cause: {
            act: "press-1",
            by: { kind: "user", id: by, owner: null, chain: [] },
            admin: true,
            through: null,
          },
        }),
      },
    );
    await res.body?.cancel();
    return res.status;
  };
  await made(MAKER, givenOn([R1]));
  // Without the role it was made with, as before the organization has heard of it.
  await takeOff(MAKER, R1);
  expect(await role(MAKER, R1)).toBeNull();
  // Neither a member who doesn't own the organization, nor somebody with no part in it.
  expect(await start(PLAIN, R1, MAKER)).toBe(404);
  expect(await start(9999, R1, MAKER)).toBe(404);
  // A press by somebody else, and a person rather than a lead.
  expect(await start(PERSON, R1, MAKER, PLAIN)).toBeGreaterThanOrEqual(400);
  expect(await start(PERSON, R1, PLAIN)).toBe(403);
  await rows("DELETE FROM actor_queue WHERE type LIKE 'told/%'");
  expect(await start(PERSON, R1, MAKER)).toBe(200);
  // The lead isn't told: its first session is, and the news would wake it before that.
  expect(
    await rows(
      "SELECT type FROM actor_queue WHERE type LIKE 'told/%role' ORDER BY type",
    ),
  ).toEqual([{ type: "told/role" }]);
  // Write, whatever was asked, and the entry follows the press, never as an administrator's.
  expect(await role(MAKER, R1)).toBe("write");
  const entries = (
    (await rows("SELECT entry FROM audit_log ORDER BY seq DESC LIMIT 20")) as {
      entry: string;
    }[]
  ).map((r): unknown => JSON.parse(r.entry));
  const given = entries.filter(
    (e) => Reflect.get(Object(e), "act") === "press-1",
  );
  // Its role, and the block that taking it off had left.
  const whats = given.map((e): unknown => Reflect.get(Object(e), "what"));
  expect(new Set(whats)).toEqual(new Set(["role", "shut-out"]));
  for (const e of given)
    expect(e).toMatchObject({
      by: { id: PERSON },
      admin: false,
      from: { why: "program-started" },
    });
});
