// What an agent's rows do after they're given (reach/access-set-ops.ts): an organization's agent's grant
// sent again or replaced, a repository or "all of" taken away, and branch and path limits set on the
// agent above. Each goes through the Tenant's own routes and auth's stream, the queue run between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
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
const CHAINS = new Map<number, readonly number[]>([
  [MAKER, [PERSON]],
  [CHILD, [MAKER, PERSON]],
  [THIRD, [CHILD, MAKER, PERSON]],
  [FOURTH, [THIRD, CHILD, MAKER, PERSON]],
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
): Promise<unknown> {
  const res = await stub().fetch("https://tenant.local" + path, {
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
          "SELECT 1 FROM actor_queue WHERE type IN ('reach/withdrawn', 'reach/made-copy', 'reach/limited')",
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

describe("an organization's agent's grant, cleared or first set", () => {
  const base = async (to: Reach.Role | null): Promise<unknown> =>
    ok(await owner(), "PUT", "/reach/base", { base: to });

  it("cleared, leaves the base role where its rows followed the grant, and what was set by hand", async () => {
    await base("read");
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "maintain");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("maintain");
    expect(await role(MAKER, R2)).toBe("read");
  });

  it("cleared where it named repositories, the same", async () => {
    await base("read");
    await made(MAKER, grantOf([R1, R2]));
    await give(MAKER, R1, "maintain");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("maintain");
    expect(await role(MAKER, R2)).toBe("read");
  });

  it("cleared where the base role is none, leaves only what was set by hand", async () => {
    await base(null);
    await made(MAKER, grantOf("all"));
    await give(MAKER, R1, "maintain");
    await granted(MAKER, null);
    await drain();
    expect(await role(MAKER, R1)).toBe("maintain");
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
