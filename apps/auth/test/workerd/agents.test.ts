// Making an owned agent, beyond its fixtures: where its id comes from, that it's whole when made
// (its row, its grant at version 0, its name in the directory, a first token that verifies), that a held construction is
// finished by a retry, and how the owner's list pages.
import { AGENT_IDS } from "@githost/directory/read";
import mayStartMigration from "../../migrations/agents/0021-may-start.sql";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Account from "../../src/account/account.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  send,
  sentTo,
  serviceSeal,
  setMembers,
  storeRunner,
  stubOf,
} from "./replay.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";

async function asPerson(
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json<unknown>() };
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const create = (name: string, grant: unknown = null) =>
  asPerson("POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    grant,
  });

describe("making an agent", () => {
  it("chooses no place for it, with a computer or without: a start finds that out", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    const placed = async (owner: "person" | "org", name: string) => {
      const made = await stubOf(owner).fetch("https://auth/agents", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
        body: JSON.stringify({
          name,
          displayName: null,
          budget: null,
          grant: null,
        }),
      });
      const body = await made.json<unknown>();
      expect(made.status, JSON.stringify(body)).toBe(201);
      return await runInDurableObject(
        stubOf(owner),
        (_i, state) =>
          PlaceSql.selectUp(
            state.storage.sql,
            Number(field(body, "agent", "accountId")),
          )[0] ?? null,
      );
    };
    expect(await placed("person", "before")).toBeNull();
    await storeRunner("person", false);
    await storeRunner("org", false);
    expect(await placed("person", "after")).toBeNull();
    expect(await placed("org", "ours")).toBeNull();
  });

  it("makes it with no token where the caller asks for none, and answers none", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const made = await asPerson("POST", "/agents", {
      name: "lead",
      displayName: null,
      budget: 20_000_000,
      grant: null,
      firstToken: false,
    });
    expect(made.status).toBe(201);
    expect(field(made.body, "agent")).toBeDefined();
    expect(field(made.body, "chain")).toBeDefined();
    expect(made.body).not.toHaveProperty("token");
    const id = Number(field(made.body, "agent", "accountId"));
    const tokens = await runInDurableObject(
      env.AccountDomain.get(
        env.AccountDomain.idFromName(Account.objectName({ accountId: id })),
      ),
      (_i, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM Token")
          .one().n,
    );
    expect(tokens).toBe(0);
    // Left out, it's made with one, as before.
    expect(field((await create("other")).body, "token", "token")).toEqual(
      expect.any(String),
    );
  });

  it("numbers it from the owner's block and makes it whole: row, grant, a first token that verifies", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const grant = {
      scopes: { contents: "read" },
      repos: [7],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    const made = await create("builder", grant);
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no id");
    expect(id).toBeGreaterThanOrEqual(AGENT_IDS);
    expect(field(made.body, "agent", "login")).toBe("mona/builder");

    const agent = env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    );
    const view = await runInDurableObject(agent, (_instance, state) =>
      AgentsSql.selectGrant(state.storage.sql, id),
    );
    expect(view).toEqual({ version: 0, grant });

    // The directory's display index names it, under its owner.
    const named = await env.directory
      .prepare("SELECT owner_id, name, retired_at FROM agents WHERE id = ?")
      .bind(id)
      .all();
    expect(named.results).toEqual([
      { owner_id: ACCOUNTS.person, name: "builder", retired_at: null },
    ]);

    const token = field(made.body, "token", "token");
    if (typeof token !== "string") throw new Error("no token");
    const verified = await agent.fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    expect(verified.status).toBe(200);
    // Beside its seal, what its grant lets it do.
    expect(field(await verified.json(), "grantScopes")).toEqual(grant.scopes);
  });

  it("holds a name in any case, and the next agent takes the next id", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const first = await create("builder");
    const second = await create("tester");
    expect(field(second.body, "agent", "accountId")).toBe(
      Number(field(first.body, "agent", "accountId")) + 1,
    );
    const again = await create("BUILDER");
    expect(again.status).toBe(422);
    expect(field(again.body, "type")).toBe("already_exists");
  });

  it("refuses a reserved name by saying it's reserved (githost#11)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const name of ["Settings", "repos"]) {
      const refused = await create(name);
      expect(refused.status).toBe(422);
      expect(field(refused.body, "message")).toBe(
        `invalid login: "${name}" is reserved`,
      );
    }
    const shape = await create("-x");
    expect(shape.status).toBe(422);
    expect(field(shape.body, "message")).toMatch(/^name: letters/);
  });

  it("is made through a front as the person it acts on, and by no one else", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const through = async (bearer: string): Promise<number> => {
      const response = await stubOf("person").fetch("https://auth/agents", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + bearer,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "fronted",
          displayName: null,
          budget: null,
          grant: null,
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    const on = async (as: "person" | "stranger"): Promise<string> =>
      await serviceSeal("mcp", "agents", {
        on: await principalSeal(as, "session"),
      });
    expect(await through(await on("stranger"))).toBe(403);
    // A front speaking for the person, rather than on their seal, is no one's.
    expect(
      await through(
        await serviceSeal("api", "agents", { for: ACCOUNTS.person }),
      ),
    ).toBe(403);
    expect(await through(await on("person"))).toBe(201);
  });

  it("finishes a construction a retry finds held", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    // A crash after the name was held and before the agent was made leaves the row at made 0.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AgentsSql.setBlock(
        state.storage.sql,
        AGENT_IDS + 5_000_000,
        AGENT_IDS + 5_000_010,
      );
      AgentsSql.insertOwned(state.storage.sql, {
        accountId: AGENT_IDS + 5_000_000,
        name: "builder",
        displayName: "builder",
        creatorId: ACCOUNTS.person,
        createdAt: 0,
        placeholder: false,
      });
    });
    const made = await create("builder");
    expect(made.status).toBe(201);
    expect(field(made.body, "agent", "accountId")).toBe(AGENT_IDS + 5_000_000);
  });

  it("refuses to finish one an earlier attempt made with another grant, and hands out no token", async () => {
    const grant = {
      scopes: { contents: "read" },
      repos: [7, 8],
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    for (const [first, asked, same] of [
      // The first had no grant: finished as asked, it would be unlimited and said to be read-only.
      [null, grant, null],
      [grant, null, { ...grant, repos: [8, 7] }],
      [{ ...grant, refs: ["main"] }, grant, { ...grant, refs: ["main"] }],
      [grant, { ...grant, repos: [7] }, grant],
    ]) {
      await makeWorld(AGENTS_FIXTURES.create);
      const made = await create("reader", first);
      expect(made.status).toBe(201);
      const id = Number(field(made.body, "agent", "accountId"));
      // As an attempt that stopped after the agent was constructed leaves the owner's list.
      await runInDurableObject(stubOf("person"), (_instance, state) => {
        state.storage.sql
          .exec(
            "UPDATE OwnedAgent SET made = 0 WHERE accountId = ? RETURNING accountId",
            id,
          )
          .one();
      });
      const tokens = (): Promise<number> =>
        runInDurableObject(
          env.AccountDomain.getByName(Account.objectName({ accountId: id })),
          (_instance, state) =>
            state.storage.sql
              .exec<{ n: number }>("SELECT count(*) AS n FROM Token")
              .one().n,
        );
      const before = await tokens();
      const refused = await create("reader", asked);
      expect(refused.status).toBe(422);
      expect(field(refused.body, "message")).toContain("different grant");
      expect(await tokens()).toBe(before);
      // Asking for what it has finishes it.
      const finished = await create("reader", same);
      expect(finished.status).toBe(201);
      expect(field(finished.body, "agent", "accountId")).toBe(id);
    }
  }, 15_000);

  it("lists the owner's agents a page at a time, by name", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const name of ["b", "a", "c"]) await create(name);
    const first = await asPerson("GET", "/agents?limit=2", null);
    const names = (page: unknown): unknown =>
      Array.isArray(field(page, "agents")) ? field(page, "agents") : [];
    expect(names(first.body)).toMatchObject([
      { key: { name: "a" } },
      { key: { name: "b" } },
    ]);
    expect(field(first.body, "total")).toBe(4);
    const next = field(first.body, "next");
    expect(next).toBe("b");
    const second = await asPerson("GET", "/agents?limit=2&after=b", null);
    expect(names(second.body)).toMatchObject([
      { key: { name: "c" } },
      { key: { name: "scout" } },
    ]);
    expect(field(second.body, "next")).toBe(null);
  });

  it("reads one row more for each agent more on a page, by name or as a tree", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const name of ["a", "b", "c", "d", "e"]) await create(name);
    /** The rows its owner's Account reads to answer a page of `limit`. */
    const reads = async (query: string, limit: number): Promise<number> => {
      const cursors: ReturnType<SqlStorage["exec"]>[] = [];
      let restore = (): void => {};
      await runInDurableObject(stubOf("person"), (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const sql = instance.context?.sql ?? state.storage.sql;
        const exec = sql.exec.bind(sql);
        const keep = (value: unknown): void => {
          Object.defineProperty(sql, "exec", { configurable: true, value });
        };
        restore = () => {
          keep(exec);
        };
        keep((text: string, ...bindings: unknown[]) => {
          const cursor = exec(text, ...bindings);
          cursors.push(cursor);
          return cursor;
        });
      });
      const page = await asPerson(
        "GET",
        "/agents?" + query + "limit=" + String(limit),
        null,
      );
      restore();
      expect([field(page.body, "agents")].flat()).toHaveLength(limit);
      return cursors.reduce((sum, c) => sum + c.rowsRead, 0);
    };
    for (const query of ["", "tree=1&"]) {
      // The first is asked of an object that may have just woken.
      await reads(query, 2);
      expect((await reads(query, 4)) - (await reads(query, 2))).toBe(2);
    }
  }, 15_000);

  it("seals the agent with its chain, and shows its tree's grant to a site administrator", async () => {
    await makeWorld(AGENTS_FIXTURES.treeNear);
    const token = await rawToken("agent", "personal", "agent");
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const seal = field(await verified.json<unknown>(), "seal");
    if (typeof seal !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + seal },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ chain: [ACCOUNTS.person] });

    const tree = await stubOf("agent").fetch("https://auth/tree", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("admin", "session")),
      },
    });
    expect(field(await tree.json<unknown>(), "grant", "version")).toBe(0);
  });
});

describe("the acceptance interface's agents", () => {
  const { acceptanceAgent } = SERVICE_FIXTURES;

  it("makes the holder and the acceptance org on first use, then agents the holder owns, each once", async () => {
    await makeWorld(acceptanceAgent);
    const made = await send(acceptanceAgent);
    expect(made.status).toBe(201);
    const id = field(made.body, "accountId");
    const token = field(made.body, "token");
    if (typeof id !== "number" || typeof token !== "string")
      throw new Error("no agent");
    expect(id).toBeGreaterThanOrEqual(AGENT_IDS);

    // The holder is a person in the directory; the org's Tenant, for the battery's repositories, was
    // made with the holder as its first owner, so the holder never caps its agents' roles.
    const holder = await env.directory
      .prepare("SELECT id, type FROM accounts WHERE login_lc = ?")
      .bind("acceptance-agents")
      .first<{ id: number; type: string }>();
    if (holder === null) throw new Error("no holder");
    expect(holder.type).toBe("User");
    const tenant = (await sentTo(env.TenantDomain, "t1")).find(
      (s) => s.path === "/",
    );
    expect(field(tenant?.body, "firstOwner")).toBe(holder.id);
    expect(field(tenant?.body, "ownerless")).toBeUndefined();

    // Its token verifies, as `acceptance-agents/<name>`.
    const verified = await env.AccountDomain.getByName(
      Account.objectName({ accountId: id }),
    ).fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    const principal = field(await verified.json<unknown>(), "principal");
    expect(field(principal, "login")).toBe("acceptance-agents/_writer.1");
    expect(field(principal, "ownerId")).toBe(holder.id);

    const named = await env.directory
      .prepare("SELECT owner_id, name FROM agents WHERE id = ?")
      .bind(id)
      .all();
    expect(named.results).toEqual([{ owner_id: holder.id, name: "_writer.1" }]);

    const again = await send(acceptanceAgent);
    expect(again.status).toBe(409);
    const second = await send({ ...acceptanceAgent, body: { name: "reader" } });
    expect(field(second.body, "accountId")).toBe(id + 1);
  });

  it("are made at their holder only, whoever auth's claim is for", async () => {
    await makeWorld(acceptanceAgent);
    expect((await construct("person")).status).toBe(201);
    const refused = await stubOf("person").fetch(
      "https://auth/acceptance/agents",
      {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "acceptance", {
              for: ACCOUNTS.person,
            })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "planted" }),
      },
    );
    await refused.body?.cancel();
    expect(refused.status).toBe(403);
  });

  it("refuses anyone but api's acceptance claim", async () => {
    await makeWorld(acceptanceAgent);
    const asWeb = await send({
      ...acceptanceAgent,
      caller: { ...acceptanceAgent.caller, iss: "web" },
    });
    expect(asWeb.status).toBe(403);
  });
});

describe("agents/0021-may-start, over the grants that were there", () => {
  // Each shape a stored grant had, and the switch it leaves: on where the grant named agents: write or
  // nothing limited a person's agent; off for a grant without it, and an organization's agent with none.
  // `agents` leaves the grant and a person's choice of one.
  const READS = {
    scopes: { contents: "read" },
    repos: "all",
    refs: null,
    paths: null,
    expiresAt: null,
    makesRepos: false,
  };
  const LEADS = { ...READS, scopes: { contents: "read", agents: "write" } };
  const cases: readonly (readonly [
    string,
    typeof READS | null,
    readonly number[],
    boolean,
  ])[] = [
    ["a grant with agents: write", LEADS, [ACCOUNTS.person], true],
    ["a grant without it", READS, [ACCOUNTS.person], false],
    ["a person's agent with no grant", null, [ACCOUNTS.person], true],
    ["one made by another of the person's", null, [42, ACCOUNTS.person], true],
    [
      "an organization's agent with no grant",
      null,
      [ACCOUNTS.person, 7],
      false,
    ],
    // No tree row: as isOrgAgent has it, an organization's.
    ["one with no tree row and no grant", null, [], false],
  ];

  it("keeps what each could do, as its switch, and takes agents out of grants and choices", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    for (const [what, limits, chain, on] of cases) {
      const after = await runInDurableObject(
        env.AccountDomain.getByName(
          Account.objectName({ accountId: ACCOUNTS.agent }),
        ),
        (_instance, state) => {
          const sql = state.storage.sql;
          // As it stood before the migration.
          sql.exec("ALTER TABLE AgentGrant DROP COLUMN mayStart");
          sql.exec(
            "UPDATE AgentGrant SET limits = ?, chosen = ? WHERE accountId = ?",
            limits === null ? null : JSON.stringify(limits),
            JSON.stringify({ by: ACCOUNTS.person, at: 1, grant: LEADS }),
            ACCOUNTS.agent,
          );
          sql.exec("DELETE FROM AgentTree WHERE accountId = ?", ACCOUNTS.agent);
          if (chain.length > 0)
            sql.exec(
              "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?)",
              ACCOUNTS.agent,
              chain[0],
              JSON.stringify(chain),
            );
          sql.exec(mayStartMigration);
          return {
            on: AgentsSql.selectMayStart(sql, ACCOUNTS.agent),
            row: sql
              .exec<{ limits: string | null; chosen: string }>(
                "SELECT limits, chosen FROM AgentGrant WHERE accountId = ?",
                ACCOUNTS.agent,
              )
              .one(),
          };
        },
      );
      expect(after.on, what).toBe(on);
      expect(after.row.limits?.includes("agents") ?? false, what).toBe(false);
      expect(after.row.chosen.includes("agents"), what).toBe(false);
      expect(JSON.parse(after.row.chosen), what).toMatchObject({
        grant: { scopes: { contents: "read" } },
      });
    }
  });
});
