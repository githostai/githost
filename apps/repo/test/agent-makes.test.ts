// An agent that makes a repository has its role there at once, with the real Tenant behind the create: what
// docs/api/accounts.md promises. Each test
// creates or forks through RepoService, then asks the new repository itself on the agent's own seal,
// with nothing drained or waited for between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { reads } from "@githost/directory/d1";
import type { Principal } from "@githost/lib/claims";
import * as Acts from "../src/acts/acts.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { tenantPort } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as ReachAgentToldOps from "../src/tenant/reach/reach-agent-told-ops.ts";
import * as ReachOps from "../src/tenant/reach/reach-ops.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const PERSON = 4401;
const ORG = 4402;
const OTHER = 4403;
const AGENT = 2 ** 40 + 4401;
const CHILD = 2 ** 40 + 4402;
const ORG_AGENT = 2 ** 40 + 4403;
const NARROW = 2 ** 40 + 4404;
const LISTED = 2 ** 40 + 4405;
const LISTED_CHILD = 2 ** 40 + 4406;
const ORG_LEAD = 2 ** 40 + 4407;
const ORG_WORKER = 2 ** 40 + 4408;
const BOSS = 2 ** 40 + 4409;

function agent(
  id: number,
  owner: number,
  chain: readonly number[],
  grantVersion = 0,
): Principal {
  return {
    kind: "agent",
    id,
    login: "a" + String(id),
    owner,
    chain,
    token: null,
    session: null,
    credential: { kind: "signed-in" },
    grantVersion,
  };
}

const person: Principal = {
  kind: "user",
  id: PERSON,
  login: "maker",
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
};
const scout = agent(AGENT, PERSON, [PERSON]);

const sealOf = (who: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who });

/** auth's call to a Tenant, which must succeed. */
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
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const text = await res.text();
  if (res.status >= 300) throw new Error(path + ": " + text);
}

/** What an agent gives one below it, as mcp's set_access asks it: mcp's claim, acting on the agent's own seal. */
async function throughMcp(
  who: Principal,
  tenantId: number,
  repoId: number,
  to: Principal,
  role: Reach.Role,
): Promise<void> {
  const token = await testSeal({
    iss: "mcp",
    key: TEST_KEYS.mcpPrivate,
    sub: { kind: "service", purpose: "access", on: await sealOf(who) },
  });
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    `https://tenant.local/reach/access/${String(repoId)}/${String(to.id)}`,
    {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ role }),
    },
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(text);
}

/** A call to a Tenant on `who`'s own seal, which must succeed. */
async function asPerson(
  who: Principal,
  tenantId: number,
  method: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  const res = await env.TenantDomain.getByName("t" + String(tenantId)).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + (await sealOf(who)),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  if (res.status >= 300) throw new Error(path + ": " + text);
  return text === "" ? null : JSON.parse(text);
}

const asOwner = (tenantId: number, path: string, body: unknown) =>
  asPerson(person, tenantId, "PUT", path, body);

/** `id` becomes ORG's member: an owner invites, they accept. */
async function joinOrg(id: number): Promise<void> {
  const invited = await asPerson(person, ORG, "POST", "/reach/invitations", {
    kind: "org",
    repoId: null,
    inviteeId: id,
    role: "member",
  });
  await asPerson(
    { ...person, id, login: "other" },
    ORG,
    "POST",
    "/reach/invitations/" +
      String(Reflect.get(Object(invited), "inviteId")) +
      "/accept",
    null,
  );
}

/** What auth's Account stream says of whether an agent may act, at `version`. */
const standing = (
  accountId: number,
  seq: number,
  version: number,
  state: "live" | "ended",
): Ingest.StreamEvent => ({
  type: "account/standing",
  seq,
  at: 0,
  accountId,
  version,
  state,
  stopped: null,
  given: null,
});

/**
 * An agent as auth's Account stream delivers it at its construction, then given `role` on all of its owner's
 * repositories, as its owner gives it; null: given nothing.
 */
async function addAgent(
  id: number,
  ownerId: number,
  role: Reach.Role | null,
  above: readonly number[] = [],
): Promise<void> {
  const events: Ingest.StreamEvent[] = [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: id,
      login: "a" + String(id),
      kind: "Bot",
      ownerId,
      name: "",
    },
    standing(id, 2, 0, "live"),
    {
      type: "account/chain",
      seq: 3,
      at: 0,
      accountId: id,
      chain: [...above, PERSON],
    },
  ];
  await fromAuth(ownerId, "/replication/deliver", "replication", {
    stream: { kind: "account", id },
    events,
  });
  if (role !== null)
    await asOwner(ownerId, `/reach/agents/${String(id)}/all`, { role });
}

/** RepoService's `path` on `who`'s create claim, with the Worker's own ports: the real Tenant. */
async function make(
  who: Principal,
  path: "/repos" | "/forks",
  body: unknown,
): Promise<{
  status: number;
  type: unknown;
  message: unknown;
  repoId: number;
}> {
  const claim = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await sealOf(who) },
  });
  const res = await handleRepoService(
    new Request("https://repo" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + claim,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
  );
  const answer = Object(await res.json()) as object;
  return {
    status: res.status,
    type: Reflect.get(answer, "type"),
    message: Reflect.get(answer, "message"),
    repoId: Number(Reflect.get(answer, "repoId")),
  };
}

/** The role `who` holds, as the repository answers it; its status when it refuses. */
async function roleOn(repoId: number, who: Principal): Promise<unknown> {
  const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
    "https://repo/",
    { headers: { Authorization: "Bearer " + (await sealOf(who)) } },
  );
  const body = Object(await res.json()) as object;
  return res.status === 200 ? Reflect.get(body, "permission") : res.status;
}

describe("an agent that makes a repository", () => {
  beforeAll(async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: PERSON, login: "maker" });
    await addAccount(env.directory, { id: ORG, login: "works" });
    await fromAuth(PERSON, "/", "construct", {
      tenantId: PERSON,
      kind: "User",
      firstOwner: null,
    });
    await fromAuth(ORG, "/", "construct", {
      tenantId: ORG,
      kind: "Organization",
      firstOwner: PERSON,
    });
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: PERSON },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: PERSON,
          login: "maker",
          kind: "User",
          ownerId: null,
          name: "",
        },
      ],
    });
    await fromAuth(ORG, "/replication/deliver", "replication", {
      stream: { kind: "account", id: ORG },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: ORG,
          login: "works",
          kind: "Organization",
          ownerId: null,
          name: "",
        },
      ],
    });
    await addAgent(AGENT, PERSON, "write");
    await addAgent(CHILD, PERSON, "write");
    await addAgent(NARROW, PERSON, null);
    await addAgent(ORG_AGENT, ORG, "admin");
  });

  it.each(["private", "public"])(
    "writes there at once, in its owner's account: %s",
    async (visibility) => {
      const made = await make(scout, "/repos", {
        owner: { id: PERSON },
        name: "made-" + visibility,
        visibility,
      });
      expect(made.status).toBe(201);
      expect(await roleOn(made.repoId, scout)).toBe("write");
      expect(await roleOn(made.repoId, person)).toBe("admin");
      // Another of the owner's agents has its own role there, as on all of them, and one with none has none.
      expect(await roleOn(made.repoId, agent(CHILD, PERSON, [PERSON]))).toBe(
        "write",
      );
      expect(await roleOn(made.repoId, agent(NARROW, PERSON, [PERSON]))).toBe(
        visibility === "public" ? "read" : 404,
      );
    },
  );

  it("writes there when another agent started it; the agent above it has only its own role there", async () => {
    const child = agent(CHILD, PERSON, [AGENT, PERSON]);
    const made = await make(child, "/repos", {
      owner: { id: PERSON },
      name: "by-a-child",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, child)).toBe("write");
    expect(await roleOn(made.repoId, scout)).toBe("write");
  });

  it("has the higher role it has on all of its person's repositories", async () => {
    await addAgent(BOSS, PERSON, "maintain");
    const boss = agent(BOSS, PERSON, [PERSON]);
    const made = await make(boss, "/repos", {
      owner: { id: PERSON },
      name: "by-a-maintainer",
      visibility: "private",
    });
    expect(await roleOn(made.repoId, boss)).toBe("maintain");
  });

  it.each(["private", "public"])(
    "is its admin in its organization: %s",
    async (visibility) => {
      const bot = agent(ORG_AGENT, ORG, [PERSON]);
      const made = await make(bot, "/repos", {
        owner: { id: ORG },
        name: "org-" + visibility,
        visibility,
      });
      expect(made.status).toBe(201);
      expect(await roleOn(made.repoId, bot)).toBe("admin");
    },
  );

  it("creates no more in its organization once its creator is no longer an owner", async () => {
    const bot = agent(ORG_AGENT, ORG, [OTHER]);
    const create = (name: string) =>
      make(bot, "/repos", {
        owner: { id: ORG },
        name,
        visibility: "private",
      });
    const setRole = (role: "owner" | "member") =>
      asOwner(ORG, "/reach/members/" + String(OTHER), { role });
    // OTHER joins as people do, by accepting an owner's invitation.
    await joinOrg(OTHER);
    await setRole("owner");
    const made = await create("while-an-owner");
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, bot)).toBe("admin");
    await setRole("member");
    expect(await create("after")).toMatchObject({
      status: 403,
      type: "forbidden",
    });
    // Nothing was made: the name is the owner's to take.
    const owner = await make(person, "/repos", {
      owner: { id: ORG },
      name: "after",
      visibility: "private",
    });
    expect(owner.status).toBe(201);
  });

  it("is refused in words that name no account it can't name by login", async () => {
    // A creator this organization has never held a row for: known to it only by id.
    const stranger = 4409;
    const refused = await make(agent(ORG_AGENT, ORG, [stranger]), "/repos", {
      owner: { id: ORG },
      name: "by-a-stranger",
      visibility: "private",
    });
    expect(refused).toMatchObject({ status: 403, type: "forbidden" });
    expect(refused.message).toBe(
      "This agent can do only what each account that started it can, and one of them can't create repositories under works: ask an owner of works to make it",
    );
    expect(String(refused.message)).not.toContain(String(stranger));
  });

  it("writes in a private repository's fork", async () => {
    const parent = await make(scout, "/repos", {
      owner: { id: PERSON },
      name: "private-parent",
      visibility: "private",
    });
    const fork = await make(scout, "/forks", {
      parent: { id: parent.repoId },
      owner: { id: PERSON },
      name: "private-fork",
    });
    expect(fork.status).toBe(202);
    expect(await roleOn(fork.repoId, scout)).toBe("write");
  });

  it("given nothing, makes private ones alone, and has nothing else for it; refused, the name is left free", async () => {
    const other = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "not-its",
      visibility: "private",
    });
    const narrow = agent(NARROW, PERSON, [PERSON]);
    const own = await make(narrow, "/repos", {
      owner: { id: PERSON },
      name: "narrow-own",
      visibility: "private",
    });
    expect(own.status).toBe(201);
    expect(await roleOn(own.repoId, narrow)).toBe("write");
    expect(await roleOn(other.repoId, narrow)).toBe(404);
    const create = (grantVersion = 0) =>
      make(agent(NARROW, PERSON, [PERSON], grantVersion), "/repos", {
        owner: { id: PERSON },
        name: "narrow",
        visibility: "public",
      });
    // Told in words what it may do instead, or whom to ask.
    expect(await create()).toMatchObject({
      status: 403,
      type: "forbidden",
      message:
        "This agent makes only private repositories for maker, since it doesn't work in all of maker's repositories: make it private, or ask maker to make it",
    });
    expect(
      await make(narrow, "/forks", {
        parent: { id: own.repoId },
        owner: { id: PERSON },
        name: "narrow",
      }),
    ).toMatchObject({
      status: 403,
      message:
        "This agent can't fork into maker's account, since it doesn't work in all of maker's repositories: make a private repository and push the commits there, or ask maker to fork it",
    });
    // Nor in an organization of its person's: it isn't the organization's.
    expect(
      await make(narrow, "/repos", {
        owner: { id: ORG },
        name: "narrow",
        visibility: "private",
      }),
    ).toMatchObject({ status: 403 });
    await asOwner(PERSON, `/reach/agents/${String(NARROW)}/all`, {
      role: "triage",
    });
    expect(await create()).toMatchObject({ status: 403, type: "forbidden" });
    // A seal from before something was taken from it.
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: NARROW },
      events: [standing(NARROW, 4, 1, "live")],
    });
    expect(await create(0)).toMatchObject({ status: 401, type: "grant-stale" });
    // Nothing holds the name: its owner takes it.
    const theirs = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "narrow",
      visibility: "private",
    });
    expect(theirs.status).toBe(201);
  });

  it("leaves a renamed repository's old address leading to it when it's refused, whoever asks; made, it ends it", async () => {
    const moved = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "moved-to",
      visibility: "private",
    });
    expect(moved.status).toBe(201);
    const leads = async (ownerId: number): Promise<unknown> =>
      (
        await env.directory
          .prepare(
            "SELECT repo_id AS repoId FROM repo_redirects WHERE owner_id = ? AND name_lc = 'moved-from'",
          )
          .bind(ownerId)
          .first<{ repoId: number }>()
      )?.repoId;
    for (const ownerId of [PERSON, ORG])
      await env.directory
        .prepare(
          "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (?, 'moved-from', ?, 1)",
        )
        .bind(ownerId, moved.repoId)
        .run();
    const stranger: Principal = { ...person, id: 4410, login: "stranger" };
    const roleless = agent(2 ** 40 + 4411, PERSON, [PERSON]);
    await addAgent(roleless.id, PERSON, null);
    for (const [who, ownerId] of [
      [stranger, PERSON],
      [stranger, ORG],
      [roleless, PERSON],
    ] as const) {
      const refused = await make(who, "/repos", {
        owner: { id: ownerId },
        name: "Moved-From",
        visibility: "public",
      });
      expect(refused.status).toBe(403);
      expect(await leads(ownerId)).toBe(moved.repoId);
    }
    const taken = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "moved-from",
      visibility: "private",
    });
    expect(taken.status).toBe(201);
    expect(await leads(PERSON)).toBeUndefined();
  });

  it("refuses whoever may not create there in the same words, whether the name is free, taken or deleted", async () => {
    const starter = await make(person, "/repos", {
      owner: { id: PERSON },
      name: "starter",
      visibility: "public",
    });
    const stub = env.RepoDomain.getByName("r" + String(starter.repoId));
    await runInDurableObject(stub, (_i: RepoDomain, state) => {
      state.storage.transactionSync(() => {
        RefsSql.apply(
          state.storage.sql,
          [
            {
              name: "refs/heads/main",
              old: ZERO_OID,
              new: "a".repeat(40),
              forced: false,
            },
          ],
          { act: Acts.nobody, reason: "push", session: null },
          Date.now(),
          false,
        );
      });
    });
    const edited = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: {
        Authorization: "Bearer " + (await sealOf(person)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ settings: { isTemplate: true } }),
    });
    expect(edited.status).toBe(200);
    for (const ownerId of [PERSON, ORG])
      for (const name of ["said-taken", "said-deleted"]) {
        const held = await make(person, "/repos", {
          owner: { id: ownerId },
          name,
          visibility: "private",
        });
        expect(held.status).toBe(201);
        if (name === "said-deleted")
          await env.directory
            .prepare("UPDATE repos SET state = 'deleted' WHERE id = ?")
            .bind(held.repoId)
            .run();
      }
    const outsider: Principal = { ...person, id: 4412, login: "outsider" };
    const roleless = agent(2 ** 40 + 4413, PERSON, [PERSON]);
    await addAgent(roleless.id, PERSON, null);
    // A person's agent may make a private one there whatever it was given (githost#883), and is told then what
    // holds the name: a public one is what this one may not make.
    const kindFor = (who: Principal): string =>
      who === roleless ? "public" : "private";
    const ways = [
      (who: Principal, ownerId: number, name: string) =>
        make(who, "/repos", {
          owner: { id: ownerId },
          name,
          visibility: kindFor(who),
        }),
      (who: Principal, ownerId: number, name: string) =>
        make(who, "/repos", {
          owner: { id: ownerId },
          name,
          visibility: kindFor(who),
          template: {
            id: starter.repoId,
            name: "maker/starter",
            everyBranch: false,
          },
        }),
      (who: Principal, ownerId: number, name: string) =>
        make(who, "/forks", {
          parent: { id: starter.repoId },
          owner: { id: ownerId },
          name,
        }),
    ];
    for (const [who, ownerId] of [
      [outsider, PERSON],
      [outsider, ORG],
      [roleless, PERSON],
    ] as const)
      for (const way of ways) {
        const free = await way(who, ownerId, "said-free");
        expect(free).toMatchObject({ status: 403, type: "forbidden" });
        expect(await way(who, ownerId, "said-taken")).toEqual(free);
        expect(await way(who, ownerId, "said-deleted")).toEqual(free);
      }
    // Whoever may create there is told what holds the name.
    const mayMake = { owner: { id: PERSON }, visibility: "private" };
    for (const who of [person, scout, roleless]) {
      expect(
        await make(who, "/repos", { ...mayMake, name: "said-taken" }),
      ).toMatchObject({ status: 422 });
      expect(
        await make(who, "/repos", { ...mayMake, name: "said-deleted" }),
      ).toMatchObject({ status: 409, type: "restorable" });
    }
  });

  it("holds nothing of what it made once it's revoked, though it's restored; what an agent below it made stays that one's", async () => {
    await addAgent(LISTED, PERSON, "write");
    await addAgent(LISTED_CHILD, PERSON, "write");
    const listed = agent(LISTED, PERSON, [PERSON]);
    const child = agent(LISTED_CHILD, PERSON, [LISTED, PERSON]);
    const own = await make(listed, "/repos", {
      owner: { id: PERSON },
      name: "listed-own",
      visibility: "private",
    });
    const made = await make(child, "/repos", {
      owner: { id: PERSON },
      name: "listed-child",
      visibility: "private",
    });
    expect([own.status, made.status]).toEqual([201, 201]);
    const rolesOf = (id: number) =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(PERSON)),
        (_i: TenantDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ repoId: number; role: string }>(
              "SELECT repo_id AS repoId, role FROM access WHERE account_id = ? ORDER BY repo_id",
              id,
            )
            .toArray(),
      );
    expect(await rolesOf(LISTED)).toEqual([
      { repoId: own.repoId, role: "write" },
    ]);
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: LISTED },
      events: [standing(LISTED, 4, 1, "ended"), standing(LISTED, 5, 2, "live")],
    });
    // The role making it gave it is gone (#105): what's left is its role on all of them.
    expect(await rolesOf(LISTED)).toEqual([]);
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 2))).toBe(
      "write",
    );
    expect(await rolesOf(LISTED_CHILD)).toEqual([
      { repoId: made.repoId, role: "write" },
    ]);
    expect(await roleOn(made.repoId, child)).toBe("write");
  });

  it("in its organization, has its role on all of them on what it makes, and so has the agent above it", async () => {
    // pd-tryall's case: an organization's agent another agent started, both writing.
    await addAgent(ORG_LEAD, ORG, "write");
    await addAgent(ORG_WORKER, ORG, "write");
    const lead = agent(ORG_LEAD, ORG, [PERSON]);
    const worker = agent(ORG_WORKER, ORG, [ORG_LEAD, PERSON]);
    const made = await make(worker, "/repos", {
      owner: { id: ORG },
      name: "worker-scratch",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, worker)).toBe("write");
    expect(await roleOn(made.repoId, lead)).toBe("write");
  });
});

/** Agents given nothing, one tree each unless said, and what's theirs of what they make (githost#883). */
describe("a repository that's an agent's own", () => {
  let next = 2 ** 40 + 4500;
  /** An agent given `role` on all of them, below `above` (nearest first). */
  const begin = async (
    above: readonly Principal[] = [],
    role: Reach.Role | null = null,
  ): Promise<Principal> => {
    const id = next++;
    const ids = above.map((a) => a.id);
    await addAgent(id, PERSON, role, ids);
    return agent(id, PERSON, [...ids, PERSON]);
  };
  const create = (who: Principal, name: string) =>
    make(who, "/repos", {
      owner: { id: PERSON },
      name,
      visibility: "private",
    });
  /** The repository's own answer to a delete by `who`; `own`: only as its maker, as MCP's tool asks. */
  const remove = async (
    who: Principal,
    repoId: number,
    own = false,
  ): Promise<{ status: number; message: unknown }> => {
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/" + (own ? "own" : ""),
      {
        method: "DELETE",
        headers: { Authorization: "Bearer " + (await sealOf(who)) },
      },
    );
    const text = await res.text();
    return {
      status: res.status,
      message:
        text === ""
          ? undefined
          : Reflect.get(Object(JSON.parse(text)), "message"),
    };
  };
  const inTenant = <T>(
    run: (sql: DurableObjectState["storage"]["sql"]) => T,
  ): Promise<T> =>
    runInDurableObject(
      env.TenantDomain.getByName("t" + String(PERSON)),
      (_i: TenantDomain, state: DurableObjectState) => run(state.storage.sql),
    );
  const made = (repoId: number) =>
    inTenant((sql) => ReachSql.selectMade(sql, repoId));
  const give = (repoId: number, id: number, role: Reach.Role) =>
    asOwner(PERSON, `/reach/access/${String(repoId)}/${String(id)}`, { role });

  it("is its maker's to describe, and nothing more, until a person gives anybody a role", async () => {
    const top = await begin();
    const below = await begin([top]);
    const { repoId } = await create(top, "own-described");
    await asPerson(
      top,
      PERSON,
      "PUT",
      `/reach/access/${String(repoId)}/${String(below.id)}`,
      { role: "write" },
    );
    const edit = async (who: Principal, body: Repo.Edit): Promise<number> => {
      const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
        "https://repo/",
        {
          method: "PATCH",
          headers: {
            Authorization: "Bearer " + (await sealOf(who)),
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      await res.text();
      return res.status;
    };
    const says: Repo.Edit = {
      description: "scratch",
      homepage: "https://example.com",
      topics: ["trial"],
    };
    expect(await edit(top, says)).toBe(200);
    expect(await edit(below, says)).toBe(403);
    // Its name, who can see it, its default branch and its settings stay an administrator's, with a description or alone.
    const more: readonly Repo.Edit[] = [
      { name: "own-renamed" },
      { visibility: "public" },
      { defaultBranch: "main" },
      { settings: { archived: true } },
      { settings: { hasWiki: false } },
    ];
    for (const other of more) {
      expect(await edit(top, other)).toBe(403);
      expect(await edit(top, { ...says, ...other })).toBe(403);
    }
    expect(await edit(top, {})).toBe(403);
    await give(repoId, below.id, "read");
    expect(await edit(top, says)).toBe(403);
  });

  it("is its maker's to delete, and nobody else's of its tree", async () => {
    const top = await begin();
    const below = await begin([top]);
    const its = await create(top, "own-delete");
    expect(await made(its.repoId)).toEqual({
      agentId: top.id,
      own: true,
      mayDelete: true,
    });
    // Its maker lets one below it write there: that says nothing of whose it is.
    await asPerson(
      top,
      PERSON,
      "PUT",
      `/reach/access/${String(its.repoId)}/${String(below.id)}`,
      { role: "write" },
    );
    expect(await made(its.repoId)).toMatchObject({ own: true });
    expect(await roleOn(its.repoId, below)).toBe("write");
    expect(await remove(below, its.repoId)).toMatchObject({ status: 403 });
    const others = await remove(below, its.repoId, true);
    expect(others.status).toBe(403);
    expect(String(others.message)).toContain(
      "only a repository it made itself",
    );
    expect(await remove(await begin(), its.repoId, true)).toMatchObject({
      status: 404,
    });
    expect(await remove(top, its.repoId, true)).toMatchObject({ status: 204 });
    expect(await roleOn(its.repoId, top)).toBe(404);
  });

  /** Whom an approval by `who` counts as there. */
  const reviewsAs = async (repoId: number, who: Principal): Promise<number> => {
    const answer = await tenantPort(env).role(PERSON, {
      repoId,
      accountId: who.id,
      homeId: who.owner,
      chain: who.chain,
    });
    return answer.countsAs?.accountId ?? who.id;
  };

  it("stays its maker's when it gives a role through mcp, which counts as the maker's own tree giving it", async () => {
    const top = await begin();
    const below = await begin([top]);
    const its = await create(top, "own-through-mcp");
    for (const role of ["write", "read"] as const)
      await throughMcp(top, PERSON, its.repoId, below, role);
    expect(await roleOn(its.repoId, below)).toBe("read");
    expect(await made(its.repoId)).toMatchObject({
      own: true,
      mayDelete: true,
    });
    // Its approval counts as its maker's: what a review keeps of whom its reviewer counted as.
    expect(await reviewsAs(its.repoId, below)).toBe(top.id);
    expect(await remove(top, its.repoId, true)).toMatchObject({ status: 204 });
  });

  it("counts one below as itself in a review once a person gives it a role through mcp", async () => {
    const top = await begin();
    const below = await begin([top]);
    const its = await create(top, "own-person-mcp");
    await throughMcp(person, PERSON, its.repoId, below, "write");
    expect(await made(its.repoId)).toMatchObject({ own: false });
    expect(await reviewsAs(its.repoId, below)).toBe(below.id);
    const givers = await inTenant((sql) =>
      sql
        .exec(
          "SELECT giver_root AS giver FROM access WHERE repo_id = ? AND account_id = ?",
          its.repoId,
          below.id,
        )
        .toArray(),
    );
    expect(givers).toEqual([{ giver: null }]);
  });

  it("tells its person nothing of a role one of their agents gives or takes below it, which the audit log keeps", async () => {
    const top = await begin();
    const below = await begin([top]);
    // Another of the person's, in no tree with them.
    const beside = await begin();
    const its = await create(top, "own-handed");
    const access = `/reach/access/${String(its.repoId)}/${String(below.id)}`;
    const said = vi.spyOn(ReachAgentToldOps, "tell").mockResolvedValue();
    try {
      const linesOf = (from: Reach.Role | null, by: number) =>
        runInDurableObject(
          env.TenantDomain.getByName("t" + String(PERSON)),
          (instance: TenantDomain) => {
            const context = instance.initContext(reads(env.directory));
            if (context === undefined) throw new Error("not constructed");
            return ReachAgentToldOps.deliveriesOf(context, {
              type: "told/agent-role",
              repoId: its.repoId,
              accountId: below.id,
              from,
              to: from === null ? "write" : null,
              by,
              at: 1,
            }).map((l) => l.to);
          },
        );
      for (const from of [null, "write"] as const) {
        expect(await linesOf(from, top.id)).toEqual([below.id]);
        expect(await linesOf(from, beside.id)).toEqual([below.id]);
        // From anybody else, they hear it.
        expect(await linesOf(from, OTHER)).toEqual([below.id, PERSON]);
      }
    } finally {
      said.mockRestore();
    }
    await asPerson(top, PERSON, "PUT", access, { role: "write" });
    await asPerson(top, PERSON, "DELETE", access, null);
    const kept = await inTenant((sql) =>
      sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'role' " +
            "AND json_extract(entry, '$.who.id') = ? AND json_extract(entry, '$.on.id') = ? ORDER BY seq",
          below.id,
          its.repoId,
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.entry)),
    );
    const by = { kind: "agent", id: top.id };
    expect(kept).toMatchObject([
      { by, before: null, after: { role: "write" } },
      { by, before: { role: "write" }, after: null },
    ]);
  });

  it("says which agent made it, on itself and in its People list, for good; nothing for a person's", async () => {
    const top = await begin();
    const its = await create(top, "own-said");
    const persons = await create(person, "own-persons");
    const madeByOf = async (repoId: number): Promise<unknown> => {
      const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
        "https://repo/",
        { headers: { Authorization: "Bearer " + (await sealOf(person)) } },
      );
      const { repo }: { repo: { madeBy: unknown } } = await res.json();
      return repo.madeBy;
    };
    expect(await madeByOf(its.repoId)).toBe(top.id);
    expect(await madeByOf(persons.repoId)).toBeNull();
    const listed = JSON.stringify(
      await asPerson(
        person,
        PERSON,
        "GET",
        `/reach/people?repoId=${String(its.repoId)}`,
        null,
      ),
    );
    expect(listed).toContain('"madeIt":true');
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: top.id },
      events: [standing(top.id, 4, 1, "ended")],
    });
    expect(await madeByOf(its.repoId)).toBe(top.id);
  });

  it("isn't its own once a person gives anybody a role there, nor when that's taken away", async () => {
    const top = await begin();
    const friend = await begin();
    const its = await create(top, "own-given");
    await give(its.repoId, friend.id, "read");
    const since = { agentId: top.id, own: false, mayDelete: false };
    expect(await made(its.repoId)).toEqual(since);
    await asPerson(
      person,
      PERSON,
      "DELETE",
      `/reach/access/${String(its.repoId)}/${String(friend.id)}`,
      null,
    );
    expect(await made(its.repoId)).toEqual(since);
    expect(await roleOn(its.repoId, top)).toBe("write");
    expect(await remove(top, its.repoId)).toMatchObject({ status: 403 });
    expect(await remove(top, its.repoId, true)).toMatchObject({ status: 403 });
  });

  it("stays the agent's own once its maker is retired, and nobody of its tree deletes it", async () => {
    const top = await begin();
    const below = await begin([top]);
    const its = await create(top, "own-retired");
    await asPerson(
      top,
      PERSON,
      "PUT",
      `/reach/access/${String(its.repoId)}/${String(below.id)}`,
      { role: "write" },
    );
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: top.id },
      events: [standing(top.id, 4, 1, "ended"), standing(top.id, 5, 2, "live")],
    });
    // Its helper can't call a private repository's workflows from it (ci-calls.test.ts), nor delete it.
    expect(await made(its.repoId)).toEqual({
      agentId: top.id,
      own: true,
      mayDelete: false,
    });
    expect(await remove(below, its.repoId)).toMatchObject({ status: 403 });
    // Restored, and working in all of them: it still isn't its to delete.
    await asOwner(PERSON, `/reach/agents/${String(top.id)}/all`, {
      role: "write",
    });
    const back = { ...top, grantVersion: 2 };
    expect(await roleOn(its.repoId, back)).toBe("write");
    expect(await remove(back, its.repoId)).toMatchObject({ status: 403 });
  });

  it("is its agent's own from when its place is held, before it's listed: nothing is lent to it, and nobody deletes it", async () => {
    // What lends its workflows asks this (ci-calls.test.ts), and a template's can call them as soon as they're there.
    const top = await begin();
    const row = {
      repoId: 9_200_000,
      agentId: top.id,
      rootId: top.id,
      at: Date.now(),
      own: true,
    };
    await inTenant((sql) => ReachSql.putMadeRepo(sql, row, true));
    expect(await made(row.repoId)).toEqual({
      agentId: top.id,
      own: true,
      mayDelete: false,
    });
    await inTenant((sql) => ReachSql.putMadeRepo(sql, row, false));
    expect(await made(row.repoId)).toMatchObject({ mayDelete: true });
  });

  it("gives its maker nothing when the maker was retired between its place being held and its being listed", async () => {
    const top = await begin();
    const { repoId } = await create(person, "own-late");
    await inTenant((sql) =>
      ReachSql.putMadeRepo(
        sql,
        { repoId, agentId: top.id, rootId: top.id, at: Date.now(), own: true },
        true,
      ),
    );
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: top.id },
      events: [standing(top.id, 4, 1, "ended"), standing(top.id, 5, 2, "live")],
    });
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(PERSON)),
      (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("not constructed");
        ReachOps.made(context, repoId, [top.id, PERSON], null, Date.now());
      },
    );
    expect(await made(repoId)).toEqual({
      agentId: top.id,
      own: true,
      mayDelete: false,
    });
    expect(await roleOn(repoId, { ...top, grantVersion: 2 })).toBe(404);
  });

  it("costs the same rows however many its tree, and everybody else, made before", async () => {
    const top = await begin();
    const tenant = env.TenantDomain.getByName("t" + String(PERSON));
    const cost = (name: string, status: number) =>
      ownRowsOf(tenant, async () => {
        expect((await create(top, name)).status).toBe(status);
      });
    const put = (
      from: number,
      n: number,
      deleted: boolean,
      rootId: number,
      at = 1,
    ) =>
      inTenant((sql) => {
        for (let repoId = from; repoId < from + n; repoId++) {
          ReachSql.putMadeRepo(
            sql,
            { repoId, agentId: top.id, rootId, at, own: true },
            false,
          );
          if (deleted) ReachSql.setMadeDeleted(sql, repoId);
        }
      });
    await cost("own-rows-first", 201);
    const few = await cost("own-rows-few", 201);
    await put(9_300_000, 600, true, top.id);
    await put(9_310_000, 600, false, 1);
    const many = await cost("own-rows-many", 201);
    await put(9_320_000, 17, false, top.id, Date.now());
    // And ten places that ran out, for it to clear.
    await inTenant((sql) => {
      for (let i = 0; i < 10; i++)
        ReachSql.putMadeRepo(
          sql,
          { repoId: 9_330_000 + i, agentId: 1, rootId: 1, at: 1, own: true },
          true,
        );
    });
    const refused = await cost("own-rows-refused", 422);
    console.log(
      "a create by an agent:",
      JSON.stringify({ few, many, refused }),
    );
    // One more of its own to count, each time.
    expect(many.read - few.read).toBeLessThanOrEqual(4);
    expect(many.written).toBe(few.written);
    // At its costliest, both counts full, within what the route declares.
    const rows = declared(TENANT_ROUTES, "POST", "/usage/reserve");
    expect(refused.read).toBeLessThanOrEqual(rows.read);
    expect(refused.written).toBeLessThanOrEqual(rows.written);
  });

  it("isn't its maker's to delete again once its person restored it", async () => {
    const top = await begin();
    const its = await create(top, "own-restored");
    expect(await remove(top, its.repoId)).toMatchObject({ status: 204 });
    expect(await made(its.repoId)).toMatchObject({ mayDelete: false });
  });

  it("is never one it administers and didn't make", async () => {
    const boss = await begin([], "admin");
    const theirs = await create(person, "own-theirs");
    expect(await roleOn(theirs.repoId, boss)).toBe("admin");
    expect(await remove(boss, theirs.repoId, true)).toMatchObject({
      status: 403,
    });
    expect(await roleOn(theirs.repoId, boss)).toBe("admin");
  });

  it("is one of 20 its tree has at once, of several made together the last place goes to one", async () => {
    const top = await begin();
    const below = await begin([top]);
    // 19 of its tree's, made before today.
    const first = await create(top, "own-many");
    await inTenant((sql) => {
      for (let i = 1; i < 19; i++)
        ReachSql.putMadeRepo(
          sql,
          {
            repoId: 9_000_000 + i,
            agentId: top.id,
            rootId: top.id,
            at: 1,
            own: true,
          },
          false,
        );
    });
    const tried = await Promise.all([
      create(top, "own-a"),
      create(below, "own-b"),
      create(top, "own-c"),
      create(below, "own-d"),
    ]);
    expect(tried.filter((t) => t.status === 201)).toHaveLength(1);
    for (const t of tried)
      if (t.status !== 201) {
        expect(t).toMatchObject({
          status: 422,
          type: "too_many_repositories",
        });
        expect(String(t.message)).toContain(
          "have made 20 repositories that are still their own, as many as they may have at once",
        );
      }
    expect((await create(top, "own-e")).message).toContain("maker/own-many");
    // One of them a person took on leaves room, and so does one that's deleted.
    await give(first.repoId, below.id, "write");
    expect((await create(top, "own-e")).status).toBe(201);
    expect((await create(top, "own-f")).status).toBe(422);
    const another = await begin();
    expect((await create(another, "own-f")).status).toBe(201);
  });

  it("is one of 20 its tree makes in a day, those it deleted included, and not one that never came to be", async () => {
    const top = await begin();
    const now = Date.now();
    await inTenant((sql) => {
      for (let i = 0; i < 20; i++) {
        const repoId = 9_100_000 + i;
        const at = i === 0 ? now - 21 * 3600_000 : now - 1000;
        ReachSql.putMadeRepo(
          sql,
          { repoId, agentId: top.id, rootId: top.id, at, own: true },
          false,
        );
        ReachSql.setMadeDeleted(sql, repoId);
      }
    });
    expect(await create(top, "own-today")).toMatchObject({
      status: 422,
      type: "too_many_repositories",
      message:
        "This agent and those below it have made 20 repositories in the last day, as many as they may, deleted ones included. The next can be made in about 3 hours",
    });
    await inTenant((sql) =>
      sql.exec(
        "UPDATE agent_made_repos SET pending = 1, at = ? WHERE root_id = ?",
        now - 25 * 3600_000,
        top.id,
      ),
    );
    expect((await create(top, "own-today")).status).toBe(201);
    const left = await inTenant((sql) =>
      sql
        .exec("SELECT 1 FROM agent_made_repos WHERE root_id = ?", top.id)
        .toArray(),
    );
    // Ten of the twenty went, and the new one came.
    expect(left).toHaveLength(11);
  });

  it("takes no name an old address still leads from, and isn't told where", async () => {
    const top = await begin();
    const moved = await create(person, "own-moved-to");
    await env.directory
      .prepare(
        "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (?, 'own-moved-from', ?, 1)",
      )
      .bind(PERSON, moved.repoId)
      .run();
    expect(await create(top, "own-moved-from")).toMatchObject({
      status: 403,
      message:
        "A repository that was renamed or moved had this name, and its old address still leads to it: choose another name, or ask maker to make this one",
    });
    const leads = await env.directory
      .prepare("SELECT repo_id FROM repo_redirects WHERE owner_id = ?")
      .bind(PERSON)
      .all();
    expect(leads.results).toHaveLength(1);
    // One that works in all of them could have changed where it leads anyway.
    const boss = await begin([], "write");
    expect((await create(boss, "own-moved-from")).status).toBe(201);
  });

  it("takes no refusal of an owner's object for an answer that no agent made it", async () => {
    const answering = (status: number, type: string) =>
      tenantPort({
        ...env,
        TenantDomain: new Proxy(env.TenantDomain, {
          get: () => () => ({
            fetch: () =>
              Promise.resolve(Response.json({ type, message: "" }, { status })),
          }),
        }),
      });
    for (const [status, type] of [
      [404, "not-found"],
      [403, "forbidden"],
    ] as const)
      await expect(
        answering(status, type).madeBy(PERSON, 1),
      ).rejects.toMatchObject({ status });
  });
});
