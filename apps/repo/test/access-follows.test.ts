// What an agent's rows do after they're given (reach/access-set-ops.ts): an organization's agent's grant
// sent again or replaced, a repository or "all of" taken away, and branch and path limits set on the
// agent above, a person or an agent leaving the organization, and an agent moved to another maker. Each goes through the Tenant's own routes and auth's stream, the queue run between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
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

type Scope = "write" | "read";
const grantOf = (
  repos: readonly number[] | "all",
  contents: Scope = "write",
): Reach.AgentGrant => ({
  scopes: { contents },
  repos,
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
});
/** What auth tells the home of a revoked agent. */
const NOTHING: Reach.AgentGrant = { ...grantOf([]), scopes: {} };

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

/** Each agent's next place in its stream, and its grant's version: auth raises it with every change. */
const at = new Map<number, number>();

async function granted(
  id: number,
  grant: Reach.AgentGrant | null,
  stopped: Reach.AgentStop | null = null,
): Promise<void> {
  const seq = (at.get(id) ?? 0) + 1;
  at.set(id, seq);
  await deliver({ kind: "account", id }, [
    {
      type: "account/grant",
      seq,
      at: 0,
      accountId: id,
      version: seq,
      grant,
      stopped,
    },
  ]);
}

/** An agent of the organization's, as auth's stream makes one, and what that queues run. */
async function made(id: number, grant: Reach.AgentGrant | null): Promise<void> {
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
  await granted(id, grant);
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

describe("an organization's agent's grant, sent again", () => {
  it("gives back no repository taken from it, nor the role someone lowered", async () => {
    await made(MAKER, grantOf([R1, R2, R3]));
    expect(await role(MAKER, R1)).toBe("write");
    await takeOff(MAKER, R1);
    await give(MAKER, R2, "read");
    await drain();
    await granted(MAKER, grantOf([R1, R2, R3]));
    await drain();
    expect(await role(MAKER, R1)).toBe(null);
    expect(await role(MAKER, R2)).toBe("read");
    expect(await role(MAKER, R3)).toBe("write");
    // Until someone gives it a role there.
    await give(MAKER, R1, "write");
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("gives back no repository taken from the agent above it", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await made(CHILD, grantOf([R1, R2]));
    expect(await role(CHILD, R1)).toBe("write");
    await takeOff(MAKER, R1);
    await drain();
    await give(MAKER, R1, "write");
    await granted(CHILD, grantOf([R1, R2]));
    await drain();
    expect(await role(CHILD, R1)).toBe(null);
    expect(await role(CHILD, R2)).toBe("write");
  });

  it("gives back no all of taken from it", async () => {
    await made(MAKER, grantOf("all"));
    expect(await role(MAKER, R1)).toBe("write");
    await all("DELETE", MAKER);
    await drain();
    await granted(MAKER, grantOf("all"));
    expect(await role(MAKER, R1)).toBe(null);
  });

  it("leaves its rows while it's revoked, and gives none back that was taken before", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await takeOff(MAKER, R1);
    await granted(MAKER, NOTHING);
    await granted(MAKER, grantOf([R1, R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe(null);
    expect(await role(MAKER, R2)).toBe("write");
  });
});

describe("an organization's agent's grant, replaced", () => {
  it("gives what it newly names, and a higher role where the row follows it", async () => {
    await made(MAKER, grantOf([R1, R2], "read"));
    await granted(MAKER, grantOf([R1, R2, R3]));
    await drain();
    for (const repoId of [R1, R2, R3])
      expect(await role(MAKER, repoId)).toBe("write");
  });

  it("raised where it has every one, gives no more than the agent above has on each", async () => {
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "read");
    await made(CHILD, grantOf("all", "read"));
    expect(await role(CHILD, R1)).toBe("read");
    await granted(CHILD, grantOf("all"));
    await drain();
    expect(await role(CHILD, R1)).toBe("read");
    expect(await role(CHILD, R2)).toBe("write");
  });

  it("raised where the limits above it differ, leaves it and those below only reading", async () => {
    const full: Reach.AgentGrant = {
      ...grantOf("all"),
      scopes: { administration: "write", contents: "write" },
    };
    await made(MAKER, full);
    await made(CHILD, full);
    await made(THIRD, grantOf("all"));
    await made(FOURTH, grantOf("all"));
    expect(await role(FOURTH, R1)).toBe("write");
    // Before those limits have reached the agents below.
    await give(MAKER, R1, "admin", ["refs/heads/a/*"]);
    await give(CHILD, R1, "admin", ["refs/heads/b/*"]);
    await granted(THIRD, full);
    for (const id of [THIRD, FOURTH]) expect(await role(id, R1)).toBe("read");
    await drain();
    for (const id of [THIRD, FOURTH]) expect(await role(id, R1)).toBe("read");
    expect(await role(THIRD, R2)).toBe("admin");
    expect(await role(FOURTH, R2)).toBe("write");
  });

  it("narrowed while it's stopped, takes the rest away", async () => {
    await made(MAKER, grantOf([R1, R2]));
    const stop = { at: 1, by: "mona" };
    await granted(MAKER, grantOf([R1, R2]), stop);
    await granted(MAKER, grantOf([R2], "read"), stop);
    await granted(MAKER, grantOf([R2], "read"));
    await drain();
    expect(
      await rows("SELECT repo_id AS repoId, role FROM access ORDER BY repo_id"),
    ).toEqual([{ repoId: R2, role: "read" }]);
  });

  it("narrowed while it's revoked, takes the rest away", async () => {
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "write");
    await give(MAKER, R2, "write");
    await granted(MAKER, NOTHING);
    await granted(MAKER, grantOf([R2]));
    await drain();
    expect(await rows("SELECT 1 FROM agent_all")).toEqual([]);
    expect(
      await rows("SELECT repo_id AS repoId, role FROM access ORDER BY repo_id"),
    ).toEqual([{ repoId: R2, role: "write" }]);
  });

  it("naming some where it had every one, keeps its role on those and loses the rest", async () => {
    await made(MAKER, grantOf("all"));
    await takeOff(MAKER, R2);
    await granted(MAKER, grantOf([R1, R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe(null);
    expect(await role(MAKER, R3)).toBe(null);
  });

  it("lowered while a withdrawal from its maker still runs, gives the repository no life", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await made(CHILD, grantOf([R1, R2]));
    await takeOff(MAKER, R1);
    // The cascade hasn't run: the mark alone refuses it.
    await granted(CHILD, grantOf([R1, R2], "read"));
    expect(await role(CHILD, R1)).toBe(null);
    await drain();
    expect(await role(CHILD, R1)).toBe(null);
    expect(await role(CHILD, R2)).toBe("read");
  });
});

describe("an organization's agent's grant, heard before its turn", () => {
  type Turn = Reach.AgentGrant | null | "unreadable";
  const send = async (
    id: number,
    ...events: readonly object[]
  ): Promise<unknown> =>
    ok(await service("auth", "replication"), "POST", "/replication/deliver", {
      stream: { kind: "account", id },
      events,
    });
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
  const turn = (id: number, seq: number, grant: Turn): object => ({
    type: "account/grant",
    seq,
    at: 0,
    accountId: id,
    version: seq,
    grant: grant === "unreadable" ? { scopes: 7 } : grant,
    stopped: null,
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
  /** The role it's answered on each repository, or the refusal. */
  const answers = async (id: number): Promise<readonly unknown[]> =>
    Promise.all(
      [R1, R2, R3].map((repoId) =>
        role(id, repoId).catch((error: unknown) =>
          String(error).includes('"code":"grant_pending"')
            ? "denied"
            : Promise.reject(error),
        ),
      ),
    );
  /** The most a grant allows on each repository: 0 nothing, 1 read, 3 write. */
  const levels = (
    grant: Turn | undefined,
    base: Reach.Role | null,
  ): readonly number[] =>
    [R1, R2, R3].map((repoId) =>
      grant === undefined || grant === "unreadable"
        ? 0
        : grant === null
          ? base === null
            ? 0
            : 1
          : grant.repos !== "all" && !grant.repos.includes(repoId)
            ? 0
            : Object.values(grant.scopes).includes("write")
              ? 3
              : 1,
    );
  /** The same for what it may do here now: a grant heard early by its list, one in its turn by its roles. */
  const caps = async (
    id: number,
    base: Reach.Role | null,
  ): Promise<readonly number[]> => {
    const res = await stub().fetch(
      "https://tenant.local/reach/grants/" + String(id),
      {
        headers: {
          Authorization: "Bearer " + (await service("repo", "authorize")),
        },
      },
    );
    const body: { readonly grant?: Reach.ServedGrant | null } =
      await res.json();
    const grant = res.status === 200 ? body.grant : undefined;
    if (grant === undefined || grant === null) return levels(grant, base);
    const { repos } = grant;
    if (repos !== "roles") return levels({ ...grant, repos }, base);
    // Not held early: its roles say where it works.
    const most = levels({ ...grant, repos: "all" }, base);
    const held = await answers(id);
    return most.map((level, i) =>
      Math.min(level, { read: 1, write: 3 }[String(held[i])] ?? 0),
    );
  };
  const within = (
    held: readonly number[],
    ...most: readonly (readonly number[])[]
  ): void => {
    for (const each of most)
      for (const [i, level] of held.entries())
        expect(level).toBeLessThanOrEqual(each[i] ?? 0);
  };
  const inTurn = (id: number): Promise<unknown[]> =>
    rows(
      "SELECT in_turn AS grant FROM agent_grants WHERE in_turn IS NOT NULL AND account_id = " +
        String(id),
    );

  const cases: readonly {
    readonly name: string;
    /** Its grants in order, the first one held. */
    readonly grants: readonly Turn[];
    /** The roles it ends with on each repository. */
    readonly ends: readonly (Reach.Role | "denied" | null)[];
    /** What members have on every repository: read, unless it says. */
    readonly base?: Reach.Role | null;
    /** What a person does before any of it, and while the newest is ahead. */
    readonly first?: (id: number) => Promise<unknown>;
    readonly meanwhile?: (id: number) => Promise<unknown>;
  }[] = [
    {
      name: "naming others than the one held",
      grants: [grantOf([R1]), grantOf([R2])],
      ends: [null, "write", null],
    },
    {
      name: "the first that names any",
      grants: [null, grantOf([R1, R2])],
      ends: ["write", "write", null],
    },
    {
      name: "cleared, where members read",
      grants: [grantOf([R1]), null],
      ends: ["read", "read", "read"],
    },
    {
      name: "cleared, where members have nothing",
      grants: [grantOf([R1]), null],
      ends: [null, null, null],
      base: null,
    },
    {
      name: "cleared, then set again",
      grants: [grantOf([R1, R2]), null, grantOf([R1])],
      ends: ["write", null, null],
    },
    {
      name: "the first, where members have nothing",
      grants: [null, grantOf([R1])],
      ends: ["write", null, null],
      base: null,
    },
    {
      name: "widened again past one that narrowed it",
      grants: [grantOf([R1, R2]), grantOf([R2]), grantOf([R1, R2, R3])],
      ends: ["write", "write", "write"],
    },
    {
      name: "taking away what one between gives",
      grants: [grantOf([R1]), grantOf([R1, R3]), grantOf([R1], "read")],
      ends: ["read", null, null],
    },
    {
      name: "past one that can't be read",
      grants: [grantOf([R1, R2]), "unreadable", grantOf([R2, R3])],
      ends: [null, "write", null],
    },
    {
      name: "that can't be read itself",
      grants: [grantOf([R1, R2]), grantOf([R2, R3]), "unreadable"],
      ends: ["denied", "denied", "denied"],
    },
    {
      name: "restored after an end, with one more",
      grants: [grantOf([R1]), NOTHING, grantOf([R1, R2])],
      ends: ["write", null, null],
    },
    {
      name: "raised on every one",
      grants: [grantOf("all", "read"), grantOf([R1]), grantOf("all")],
      ends: ["write", "write", "write"],
    },
    {
      name: "with one taken away before",
      grants: [grantOf([R1, R2]), grantOf([R1, R2, R3])],
      ends: ["write", null, "write"],
      first: (id) => takeOff(id, R2),
    },
    {
      name: "with one taken away meanwhile",
      grants: [grantOf([R1, R2]), grantOf([R1, R2, R3])],
      ends: ["write", null, "write"],
      meanwhile: (id) => takeOff(id, R2),
    },
    {
      name: "dropping and naming again one with a role given by hand",
      grants: [grantOf([R1, R3]), grantOf([R1]), grantOf([R1, R3])],
      ends: ["write", null, "write"],
      first: (id) => give(id, R3, "read"),
    },
    {
      name: "keeping a role given beyond its list",
      grants: [grantOf([R1]), grantOf([R1, R2]), grantOf([R2])],
      ends: [null, "write", "write"],
      first: (id) => give(id, R3, "write"),
    },
    {
      name: "restored after an end, keeping a role given beyond its list",
      grants: [grantOf([R1]), NOTHING, grantOf([R1, R2])],
      ends: ["write", null, "write"],
      first: (id) => give(id, R3, "write"),
    },
    {
      name: "keeping a role given by hand",
      grants: [grantOf([R1, R3]), grantOf([R1, R2, R3])],
      ends: ["write", "write", "read"],
      first: (id) => give(id, R3, "read"),
    },
  ];
  it.each(cases)(
    "$name, only caps it until its turn, then gives what it would have in order",
    async ({ grants, ends, base = "read", first, meanwhile }) => {
      await ok(await owner(), "PUT", "/reach/base", { base });
      const [held, ...later] = grants;
      if (held === undefined || held === "unreadable") throw new Error("none");
      for (const id of [MAKER, TWIN]) {
        await made(id, held);
        await first?.(id);
      }
      await drain();
      await meanwhile?.(MAKER);
      for (const [i, grant] of later.entries()) {
        await send(MAKER, turn(MAKER, 4 + i, grant));
        await drain();
      }
      // The same, with its stream stuck at 4: each newer one is heard as it's made.
      const turns = later.map((grant, i) => turn(TWIN, 5 + i, grant));
      const before = await own(TWIN);
      for (const [i, grant] of later.entries()) {
        expect(
          await send(TWIN, stuck(4), ...turns.slice(0, i + 1)),
        ).toMatchObject({ acked: 3 });
        await drain();
        // No more than the newest allows, nor than it had; its rows stand, and what came in turn is kept.
        within(await caps(TWIN, base), levels(held, base), levels(grant, base));
        expect(await own(TWIN)).toEqual(before);
        expect(await inTurn(TWIN)).toEqual([{ grant: JSON.stringify(held) }]);
      }
      await meanwhile?.(TWIN);
      await send(TWIN, unstuck(TWIN, 4));
      const newest = later.at(-1) ?? null;
      for (const [i, event] of turns.entries()) {
        // As auth sends them: the newest with each.
        await ok(
          await service("auth", "replication"),
          "POST",
          "/replication/deliver",
          {
            stream: { kind: "account", id: TWIN },
            events: [event],
            ...(i < turns.length - 1 ? { ahead: turns.at(-1) } : {}),
          },
        );
        await drain();
        // Until the newest's own turn, its list caps it. Then its roles decide, one given beyond too (`ends`).
        if (i < turns.length - 1)
          within(await caps(TWIN, base), levels(newest, base));
      }
      const twin = await own(TWIN);
      expect(twin).toEqual(await own(MAKER));
      expect(await answers(TWIN)).toEqual(ends);
      expect(await answers(MAKER)).toEqual(ends);
      expect(await caps(TWIN, base)).toEqual(await caps(MAKER, base));
      // Heard again, nothing changes.
      await send(TWIN, ...turns);
      expect(await own(TWIN)).toEqual(twin);
      if (newest !== "unreadable") expect(await inTurn(TWIN)).toEqual([]);
    },
  );

  it.each([
    { name: "a person", maker: PERSON },
    { name: "an agent", maker: MAKER },
  ])(
    "gives one $name made, stuck before its chain, what it would have been given in order",
    async ({ maker }) => {
      if (maker === MAKER) await made(MAKER, grantOf("all"));
      for (const id of [CHILD, TWIN]) {
        const later = [turn(id, 4, grantOf([R2])), turn(id, 5, grantOf("all"))];
        const chain = {
          type: "account/chain",
          seq: 3,
          at: 0,
          accountId: id,
          chain: maker === MAKER ? [MAKER, PERSON] : [PERSON],
        };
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
          turn(id, 2, grantOf([R1])),
        );
        if (id === TWIN) await send(id, stuck(3), ...later.slice(0, 1));
        await send(id, chain);
        await drain();
        for (const event of later) {
          await send(id, event);
          await drain();
        }
      }
      expect(await own(TWIN)).toEqual(await own(CHILD));
      expect(await role(TWIN, R3)).toBe("write");
    },
  );

  it("takes from one below it, in its turn, what it would have in order", async () => {
    for (const id of [MAKER, CHILD, TWIN, TWINS_CHILD])
      await made(id, grantOf([R1, R2]));
    const next = (id: number): object => turn(id, 5, grantOf([R2]));
    await send(MAKER, unstuck(MAKER, 4), next(MAKER));
    await drain();
    await send(TWIN, stuck(4), next(TWIN));
    await drain();
    within(await caps(TWIN, "read"), [0, 3, 0]);
    await send(TWIN, unstuck(TWIN, 4), next(TWIN));
    await drain();
    expect(await own(TWIN)).toEqual(await own(MAKER));
    expect(await own(TWINS_CHILD)).toEqual(await own(CHILD));
    expect(await role(TWINS_CHILD, R1)).toBe(null);
    expect(await role(TWINS_CHILD, R2)).toBe("write");
  });

  it("gives it no more than read on what it makes while its first grant is ahead", async () => {
    const wide = { ...grantOf("all"), makesRepos: true };
    for (const id of [MAKER, TWIN]) {
      await made(id, null);
      if (id === TWIN) await send(id, stuck(4), turn(id, 5, wide));
      const repoId = id === TWIN ? 7512 : 7511;
      await deliver({ kind: "repo", id: repoId }, [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "made" + String(repoId),
          ownerId: ORG,
          visibility: "private",
        },
        {
          type: "repo/made",
          seq: 2,
          at: 0,
          repoId,
          makers: [id, PERSON],
          cause: null,
        },
      ]);
      await drain();
      expect(
        await rows("SELECT role FROM access WHERE repo_id = " + String(repoId)),
      ).toEqual([{ role: "read" }]);
      await send(id, unstuck(id, 4), turn(id, 5, wide));
      await drain();
    }
    expect(await role(TWIN, 7512)).toBe(await role(MAKER, 7511));
  });

  it("gives no more than the person at the top of its chain has by then", async () => {
    await addAccount(env.directory, { id: PLAIN, login: "hubot" });
    await ok(await owner(), "PUT", "/reach/base", { base: null });
    await put(
      `INSERT INTO members (account_id, role) VALUES (${String(PLAIN)}, 'member')`,
    );
    await give(PLAIN, R1, "write");
    await made(THEIR_AGENT, grantOf([R1, R2]));
    const next = turn(THEIR_AGENT, 5, grantOf([R1, R3]));
    await send(THEIR_AGENT, stuck(4), next);
    await give(PLAIN, R1, "read");
    expect(await role(THEIR_AGENT, R1)).toBe("read");
    await send(THEIR_AGENT, unstuck(THEIR_AGENT, 4), next);
    await drain();
    expect(await role(THEIR_AGENT, R1)).toBe("read");
    expect(await role(THEIR_AGENT, R3)).toBe(null);
  });
});

describe("an organization's agent whose account is recovered", () => {
  /** Its stream from the start, as it says what it is now: `version` is past the one held. */
  const startOver = async (
    id: number,
    version: number,
    grant: Reach.AgentGrant,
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
            type: "account/grant",
            seq: 3,
            at: 0,
            accountId: id,
            version,
            grant,
            stopped: null,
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

  it("has what a newer grant heard before its turn left standing, and no more than it's given now", async () => {
    await made(MAKER, grantOf([R1, R2]));
    // Its stream stuck at 4, with one that narrows it at 5.
    await ok(
      await service("auth", "replication"),
      "POST",
      "/replication/deliver",
      {
        stream: { kind: "account", id: MAKER },
        events: [
          { type: "account/newer", seq: 4, at: 0 },
          {
            type: "account/grant",
            seq: 5,
            at: 0,
            accountId: MAKER,
            version: 5,
            grant: grantOf([R3], "read"),
            stopped: null,
          },
        ],
      },
    );
    expect(
      await rows("SELECT 1 FROM agent_grants WHERE in_turn IS NOT NULL"),
    ).toHaveLength(1);
    await startOver(MAKER, 6, grantOf([R1, R2]));
    await drain();
    expect(await reached(MAKER)).toEqual([
      { repoId: R1, role: "write" },
      { repoId: R2, role: "write" },
    ]);
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R3)).toBe(null);
    expect(
      await rows("SELECT 1 FROM agent_grants WHERE in_turn IS NOT NULL"),
    ).toEqual([]);
  });

  it("has again what a narrower grant took from it since", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await granted(MAKER, grantOf([R2], "read"));
    await drain();
    expect(await role(MAKER, R1)).toBe(null);
    await startOver(MAKER, 5, grantOf([R1, R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe("write");
  });

  it("from before it retired, keeps what a person gives it again", async () => {
    await made(MAKER, grantOf("all"));
    // More than the few that go as the news of its retirement arrives.
    const many = Array.from({ length: 9 }, (_, i) => 7600 + i);
    for (const repoId of many)
      await put(
        `INSERT INTO access (repo_id, account_id, role) VALUES (${String(repoId)}, ${String(MAKER)}, 'write')`,
      );
    await deliver({ kind: "account", id: MAKER }, [
      { type: "account/retired", seq: 4, at: 5, accountId: MAKER },
    ]);
    expect(
      await rows("SELECT 1 FROM actor_queue WHERE type = 'reach/retired'"),
    ).toHaveLength(1);
    await startOver(MAKER, 5, grantOf("all"));
    await give(MAKER, R1, "write");
    const before = await reached(MAKER);
    expect(before).toContainEqual({ repoId: R1, role: "write" });
    await drain();
    expect(await reached(MAKER)).toEqual(before);
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("retired and then gone from here, leaves none of its rows", async () => {
    await made(MAKER, grantOf("all"));
    const many = Array.from({ length: 9 }, (_, i) => 7600 + i);
    for (const repoId of many)
      await put(
        `INSERT INTO access (repo_id, account_id, role) VALUES (${String(repoId)}, ${String(MAKER)}, 'write')`,
      );
    await deliver({ kind: "account", id: MAKER }, [
      { type: "account/retired", seq: 4, at: 5, accountId: MAKER },
    ]);
    expect(await reached(MAKER)).not.toEqual([]);
    await put(`DELETE FROM accounts WHERE account_id = ${String(MAKER)}`);
    await drain();
    expect(await reached(MAKER)).toEqual([]);
  });
});

describe("an organization's agent's grant, cleared or first set", () => {
  const base = async (to: Reach.Role | null): Promise<unknown> =>
    ok(await owner(), "PUT", "/reach/base", { base: to });

  it("cleared, leaves the base role where its rows followed the grant, and what was set by hand", async () => {
    await base("read");
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "triage");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("triage");
    expect(await role(MAKER, R2)).toBe("read");
  });

  it("cleared where it named repositories, the same", async () => {
    await base("read");
    await made(MAKER, grantOf([R1, R2]));
    await give(MAKER, R1, "triage");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("triage");
    expect(await role(MAKER, R2)).toBe("read");
  });

  it("cleared where the base role is none, leaves only what was set by hand", async () => {
    await base(null);
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "triage");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("triage");
    expect(await role(MAKER, R2)).toBe(null);
  });

  it("first set, gives what it names, from a base role of read and of none", async () => {
    for (const to of ["read", null] as const) {
      await base(to);
      const id = to === null ? CHILD + 1 : MAKER;
      CHAINS.set(id, [PERSON]);
      await made(id, null);
      expect(await role(id, R1)).toBe(to);
      await granted(id, grantOf([R1]));
      await drain();
      expect(await role(id, R1)).toBe("write");
      expect(await role(id, R2)).toBe(null);
    }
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
        // What `made` leaves it on: its grant came second in its stream.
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
  const administers: Reach.AgentGrant = {
    ...grantOf([R1]),
    scopes: {
      contents: "write",
      administration: "write",
      organization_projects: "write",
    },
  };

  it("administers it only with all of: admin, and reads it with all of: read", async () => {
    await made(MAKER, administers);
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

    // One repository, though its grant may administer that one and its person owns the organization.
    // It isn't inside, so the organization's teams aren't there for it.
    expect(await inside()).toBe(404);
    expect(await joins()).toBe(404);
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
    await made(MAKER, grantOf([R1]));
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
  it("holds beyond its grant's list, and is refused above what the grant's permissions give", async () => {
    const gives = async (repoId: number, to: Reach.Role): Promise<unknown> =>
      give(MAKER, repoId, to).then(
        () => "given",
        (error: unknown) => String(error),
      );
    await made(MAKER, grantOf([R1, R2]));
    // Beyond its list, which only says what its grant gave it: the role is what it has (githost#609).
    expect(await gives(R3, "read")).toBe("given");
    expect(await role(MAKER, R3)).toBe("read");
    expect(await gives(R1, "admin")).toMatch(
      /422 .*above-grant.*at most write/,
    );
    expect(await role(MAKER, R1)).toBe("write");
    // Named by its grant now, and lowered by hand: read is what it has, however often the grant is sent.
    await granted(MAKER, grantOf([R1, R2, R3]));
    expect(await gives(R3, "read")).toBe("given");
    await granted(MAKER, grantOf([R1, R2, R3]));
    expect(await role(MAKER, R3)).toBe("read");
    expect(await role(MAKER, R1)).toBe("write");
  });

  it("beyond the list, outlasts a grant sent again, heard twice, widened or narrowed", async () => {
    await made(MAKER, grantOf([R1]));
    await give(MAKER, R3, "write");
    const seq = (at.get(MAKER) ?? 0) + 1;
    await granted(MAKER, grantOf([R1]));
    await deliver({ kind: "account", id: MAKER }, [
      {
        type: "account/grant",
        seq,
        at: 0,
        accountId: MAKER,
        version: seq,
        grant: grantOf([R1]),
        stopped: null,
      },
    ]);
    await drain();
    expect(await role(MAKER, R3)).toBe("write");
    await granted(MAKER, grantOf([R1, R2]));
    await granted(MAKER, grantOf([R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe(null);
    expect(await role(MAKER, R2)).toBe("write");
    expect(await role(MAKER, R3)).toBe("write");
    // Its permissions still bound every role it has.
    await granted(MAKER, grantOf([R2], "read"));
    await drain();
    expect(await role(MAKER, R3)).toBe("read");
    // One the grant didn't give isn't raised with it.
    await granted(MAKER, grantOf([R2]));
    await drain();
    expect(await role(MAKER, R2)).toBe("write");
    expect(await role(MAKER, R3)).toBe("read");
  });

  it("beyond the list, is taken once its grant has named the repository and no longer does", async () => {
    await made(MAKER, grantOf([R1]));
    await give(MAKER, R3, "read");
    await granted(MAKER, grantOf([R1, R3]));
    await granted(MAKER, grantOf([R1]));
    await drain();
    expect(await role(MAKER, R3)).toBe(null);
  });

  it("beyond the list, is there again after a revoke and a restore, and one taken by hand isn't", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await give(MAKER, R3, "write");
    await takeOff(MAKER, R2);
    await granted(MAKER, NOTHING);
    // Told of its end twice, as a retired agent that's then revoked is.
    await granted(MAKER, NOTHING);
    await granted(MAKER, grantOf([R1, R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe(null);
    expect(await role(MAKER, R3)).toBe("write");
    // Narrowed while it's revoked: only what the list named goes.
    await granted(MAKER, NOTHING);
    await granted(MAKER, grantOf([R2]));
    await drain();
    expect(await role(MAKER, R1)).toBe(null);
    expect(await role(MAKER, R3)).toBe("write");
  });

  it("before the grant a backup's restore gives it last, stays", async () => {
    await made(MAKER, NOTHING);
    await give(MAKER, R1, "write");
    await give(MAKER, R3, "write");
    await granted(MAKER, grantOf([R1]));
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R3)).toBe("write");
  });

  it("on every repository, outlasts a grant that names some", async () => {
    await made(MAKER, grantOf([R1]));
    await all("PUT", MAKER, "read");
    await granted(MAKER, grantOf([R1]));
    await granted(MAKER, grantOf([R1, R2]));
    await drain();
    expect(await role(MAKER, R2)).toBe("write");
    expect(await role(MAKER, R3)).toBe("read");
  });

  it("holds below what its maker has, and keeps its branch limit", async () => {
    // Made by an owner of the organization, with every repository in its grant: its own row decides.
    await made(MAKER, grantOf("all"));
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

  it("says nothing of a stranger's agent's grant: it's invited", async () => {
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
      `INSERT INTO agent_grants (account_id, version, limits) VALUES (${String(THEIRS)}, 1, '${JSON.stringify(grantOf([R1]))}')`,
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
    await made(MAKER, grantOf("all"));
    await made(CHILD, grantOf([R1]));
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
    await made(THEIR_AGENT, grantOf("all"));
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
    await made(MAKER, grantOf("all"));
    await made(CHILD, grantOf("all"));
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
    await made(MAKER, grantOf("all"));
    await made(CHILD, grantOf("all"));
    await give(CHILD, R1, "read");
    await all("DELETE", MAKER);
    await drain();
    expect(await role(CHILD, R1)).toBe(null);
    await all("PUT", CHILD, "write");
    expect(await role(CHILD, R1)).toBe("write");
    expect(await role(CHILD, R2)).toBe("write");
  });

  it("leaves the agent's own collaborator rows, before its cascade has run and after", async () => {
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "write");
    await all("DELETE", MAKER);
    expect(await role(MAKER, R1)).toBe("write");
    expect(await role(MAKER, R2)).toBe(null);
    await drain();
    expect(await role(MAKER, R1)).toBe("write");
    expect(await rows("SELECT 1 FROM withdrawals")).toEqual([]);
  });
});

describe("branch limits set on the agent above", () => {
  const AGENT = ["refs/heads/agent/*"];
  const limitsOf = (id: number, repoId: number): Promise<unknown[]> =>
    rows(
      `SELECT role, refs FROM access WHERE account_id = ${String(id)} AND repo_id = ${String(repoId)}`,
    );

  it("reach those below, so the agent above retiring doesn't lift them", async () => {
    await made(MAKER, grantOf([R1, R2]));
    await made(CHILD, grantOf([R1, R2]));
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
    await made(MAKER, grantOf([R1]));
    await made(CHILD, grantOf([R1]));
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
    await made(MAKER, grantOf([R1]));
    await made(CHILD, grantOf([R1]));
    await give(CHILD, R1, "write", ["refs/heads/docs/*"]);
    await give(MAKER, R1, "write", AGENT);
    await drain();
    expect(await role(CHILD, R1)).toBe("read");
  });

  it("reach one below through all of, as a row of its own there", async () => {
    await made(MAKER, grantOf("all"));
    await made(CHILD, grantOf("all"));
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
    await made(MAKER, grantOf([R1]));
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
    await made(MAKER, grantOf("all"));
    await made(TAKER, grantOf("all"));
    await made(CHILD, grantOf("all"));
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
    const wide = grantOf([R1, R2]);
    await made(MAKER, {
      ...wide,
      scopes: { ...wide.scopes, administration: "write" },
    });
    await made(CHILD, wide);
    await made(TWIN, grantOf([R2]));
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
    await made(MAKER, grantOf([R1, R2]));
    await made(CHILD, grantOf([R1, R2]));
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
  await made(MAKER, grantOf([R1]));
  // Without the role its grant brought, as before the organization has heard of it.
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
