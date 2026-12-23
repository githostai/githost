// An agent that makes a repository is its admin at once, with the real Tenant behind the create: what
// docs/api/accounts.md promises ("creates in its owner's account, the agent its admin"). Each test
// creates or forks through RepoService, then asks the new repository itself on the agent's own seal,
// with nothing drained or waited for between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as Acts from "../src/acts/acts.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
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
      chain: [PERSON],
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
    "is its admin at once, in its owner's account: %s",
    async (visibility) => {
      const made = await make(scout, "/repos", {
        owner: { id: PERSON },
        name: "made-" + visibility,
        visibility,
      });
      expect(made.status).toBe(201);
      expect(await roleOn(made.repoId, scout)).toBe("admin");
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

  it("is its admin when another agent started it; the agent above it has only its own role there", async () => {
    const child = agent(CHILD, PERSON, [AGENT, PERSON]);
    const made = await make(child, "/repos", {
      owner: { id: PERSON },
      name: "by-a-child",
      visibility: "private",
    });
    expect(made.status).toBe(201);
    expect(await roleOn(made.repoId, child)).toBe("admin");
    expect(await roleOn(made.repoId, scout)).toBe("write");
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

  it("is the admin of a private repository's fork", async () => {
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
    expect(await roleOn(fork.repoId, scout)).toBe("admin");
  });

  it("is refused, and the name left free, unless it writes in all of its owner's repositories", async () => {
    const create = (grantVersion = 0) =>
      make(agent(NARROW, PERSON, [PERSON], grantVersion), "/repos", {
        owner: { id: PERSON },
        name: "narrow",
        visibility: "private",
      });
    // Told in words who to ask.
    expect(await create()).toMatchObject({
      status: 403,
      type: "forbidden",
      message:
        "An agent makes repositories for maker once it works in all of its repositories, at write or more, and this one doesn't. maker can give it that",
    });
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
    const ways = [
      (who: Principal, ownerId: number, name: string) =>
        make(who, "/repos", {
          owner: { id: ownerId },
          name,
          visibility: "private",
        }),
      (who: Principal, ownerId: number, name: string) =>
        make(who, "/repos", {
          owner: { id: ownerId },
          name,
          visibility: "private",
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
    for (const who of [person, scout]) {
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
      { repoId: own.repoId, role: "admin" },
    ]);
    await fromAuth(PERSON, "/replication/deliver", "replication", {
      stream: { kind: "account", id: LISTED },
      events: [standing(LISTED, 4, 1, "ended"), standing(LISTED, 5, 2, "live")],
    });
    // The admin role making it gave it is gone (#105): what's left is its role on all of them.
    expect(await rolesOf(LISTED)).toEqual([]);
    expect(await roleOn(own.repoId, agent(LISTED, PERSON, [PERSON], 2))).toBe(
      "write",
    );
    expect(await rolesOf(LISTED_CHILD)).toEqual([
      { repoId: made.repoId, role: "admin" },
    ]);
    expect(await roleOn(made.repoId, child)).toBe("admin");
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
