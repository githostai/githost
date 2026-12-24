// A codespace of a person's own: who may read it, at its person's object, and whether it opens as its
// person's access to its repository stands now.
import type { MachineUnpushed } from "@githost/lib/machine-unpushed";
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { lookOne } from "../../src/codespace/codespace-queue.ts";
import * as CodespaceOps from "../../src/codespace/codespace-ops.ts";
import * as CodespaceActor from "../../src/codespace/codespace-actor.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";

const REPO = 31;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["stranger", "admin", "org"] as const) {
    const made = await construct(other);
    if (made.status !== 201 && made.status !== 409)
      throw new Error(await made.text());
  }
}

function inPerson<R>(
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(stubOf("person"), async (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return await run(context);
  });
}

/** One of the person's, on REPO unless `repoId` says none; answers its name. */
async function made(
  displayName = "harbor",
  repoId: number | null = REPO,
  at = 1000,
): Promise<string> {
  const name = Codespace.nameOf(displayName);
  await inPerson((context) => {
    CodespaceSql.insert(
      context.sql,
      {
        id: "r" + name.slice(-15),
        number: Codespace.newNumber(),
        name,
        displayName,
        on:
          repoId === null
            ? null
            : {
                repoId,
                ownerId: ACCOUNTS.org,
                ref: "main",
                devcontainerPath: null,
                setupCommit: null,
                image: null,
                imageAsked: null,
              },
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: false,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      at,
    );
  });
  return name;
}

async function get(
  bearer: string | null,
  path: string,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    headers: bearer === null ? {} : { Authorization: "Bearer " + bearer },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** What the engine's claim for one of the person's codespaces gets at their object. */
async function machine(
  bearer: string | null,
  codespace: unknown,
  at: "person" | "stranger" | "org" = "person",
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(at).fetch("https://auth/codespaces/machine", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer === null ? {} : { Authorization: "Bearer " + bearer }),
    },
    body: JSON.stringify({ codespace }),
  });
  return { status: response.status, body: await response.json() };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

/** What REPO's own object answers the person: null, they can't read it. */
async function repoIs(
  view: { readonly visibility: string; readonly tenantId: number } | null,
  down = false,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(REPO)),
    async (_i, state) => {
      if (view === null) await state.storage.delete("repoView");
      else await state.storage.put("repoView", { repo: view });
      await state.storage.put("repoDown", down);
    },
  );
}

/** What the person may read of REPO now: its visibility, "nothing", or the failure's type. */
const asked = async (): Promise<string> =>
  await inPerson(async (context) => {
    try {
      const repo = await CodespaceOps.askRepo({ context, rid: "test" }, REPO);
      return repo?.visibility ?? "nothing";
    } catch (error) {
      return String(field(error, "type"));
    }
  });

/** A look as its machine came to rest: work in its own repository's clone, and more in another of theirs. */
const foundThere = (at: number): MachineUnpushed => {
  const clone = {
    path: "/workspaces/plan",
    repository: "acme/plan",
    own: true,
    branch: "secret-plan",
    commits: 2,
    behind: 0,
    files: 1,
    stashes: 0,
    unsure: false,
  };
  return {
    at,
    clones: [
      clone,
      { ...clone, repository: "mona/elsewhere", own: false, commits: 9 },
    ],
    more: 0,
    unread: 0,
    cut: false,
  };
};

describe("who is at work in a codespace", () => {
  it("is each agent whose live session is there, until it ends or moves", async () => {
    await world();
    const [harbor, plan] = [await made("harbor"), await made("plan")];
    const seen = await inPerson(({ sql }) => {
      const idOf = (name: string): string =>
        CodespaceSql.select(sql, name)?.id ?? "";
      const place = (agentId: number, name: string): void => {
        RunnerSql.place(sql, {
          accountId: ACCOUNTS.person,
          agentId,
          runnerId: idOf(name),
          since: 1,
          startedBy: null,
          letIn: null,
        });
      };
      const now = (): readonly (number | undefined)[] => [
        CodespaceSql.select(sql, harbor)?.agents,
        CodespaceSql.select(sql, plan)?.agents,
      ];
      const out = [now()];
      place(901, harbor);
      place(902, harbor);
      out.push(now());
      place(902, plan);
      out.push(now());
      RunnerSql.unplace(sql, ACCOUNTS.person, 901);
      out.push(now());
      return out;
    });
    expect(seen).toEqual([
      [0, 0],
      [2, 0],
      [1, 1],
      [0, 1],
    ]);
    // The list says the same.
    const list = await get(
      await principalSeal("person", "session"),
      "/codespaces",
    );
    const rows = field(list.body, "codespaces");
    const there = (Array.isArray(rows) ? rows : []).find(
      (c: unknown) => field(c, "name") === plan,
    ) as unknown;
    expect(field(there, "agents")).toBe(1);
  });
});

describe("how many agents work in a codespace", () => {
  it("is its runner's last word and any placed since; not known until it has said", async () => {
    await world();
    const harbor = await made("harbor");
    const seen = await inPerson(({ sql }) => {
      const id = CodespaceSql.select(sql, harbor)?.id ?? "";
      // Its runner, as it's made with it.
      RunnerSql.insert(sql, {
        accountId: ACCOUNTS.person,
        id,
        name: harbor,
        kind: "codespace",
        capacity: 4,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: 1,
      });
      const working = (): number | null | undefined =>
        CodespaceSql.select(sql, harbor)?.working;
      const place = (agentId: number, since: number): void => {
        RunnerSql.place(sql, {
          accountId: ACCOUNTS.person,
          agentId,
          runnerId: id,
          since,
          startedBy: null,
          letIn: null,
        });
      };
      const says = (taken: number, at: number): void => {
        RunnerSql.said(
          sql,
          { accountId: ACCOUNTS.person, id },
          {
            claudeSignedIn: true,
            conditions: [],
            cannotStart: null,
            capacity: 4,
            taken,
            at,
          },
        );
      };
      place(901, 1);
      place(902, 1);
      const out = [working()];
      // One is asleep there.
      says(1, 10);
      out.push(working());
      place(903, 11);
      out.push(working());
      says(0, 12);
      out.push(working());
      return out;
    });
    expect(seen).toEqual([null, 1, 2, 0]);
  });
});

describe("whose a codespace is", () => {
  it("is its person's to read, on a session or a full token", async () => {
    await world();
    const name = await made();
    for (const token of ["session", "full"] as const) {
      const one = await get(
        await principalSeal("person", token),
        "/codespaces/" + name,
      );
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({ name, displayName: "harbor" });
    }
    // And in an app they connected, which is them (githost#583).
    const chat = await get(
      await principalSeal("person", "session", true),
      "/codespaces/" + name,
    );
    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({ name, displayName: "harbor" });
  });

  it("answers everyone else the same whether it exists or not", async () => {
    await world();
    const name = await made();
    const none = Codespace.nameOf("harbor");
    const seals: Record<string, string> = {
      "someone else": await principalSeal("stranger", "full"),
      "a site administrator": await principalSeal("admin", "session"),
      "their own agent": await principalSeal("agent", "session"),
    };
    for (const [who, bearer] of Object.entries(seals)) {
      for (const path of [
        "/codespaces/" + name,
        // gh's read before it connects, which mints its tunnel tokens.
        "/codespaces/" + name + "?internal=1",
        "/codespaces",
      ]) {
        const refused = await get(bearer, path);
        expect(refused.status, who + " " + path).toBe(404);
      }
      expect(await get(bearer, "/codespaces/" + name), who).toEqual(
        await get(bearer, "/codespaces/" + none),
      );
    }
    // No service claim reads it either, whatever it's for and whoever it acts for.
    for (const purpose of ["session", "codespace", "admin"])
      expect(
        (
          await get(
            await serviceSeal("auth", purpose, { for: ACCOUNTS.person }),
            "/codespaces/" + name,
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
    expect(
      (await get(null, "/codespaces/" + name)).status,
    ).toBeGreaterThanOrEqual(400);
    // Nor a token of theirs that's limited to some repositories.
    expect(
      (
        await get(
          await principalSeal("person", "fine-grained"),
          "/codespaces/" + name,
        )
      ).status,
    ).toBe(403);
  });

  it("is kept for as long as it's set to once asleep, and never as long as its disk is", async () => {
    await world();
    const name = await made();
    const day = 24 * 60 * 60_000;
    const expires = await inPerson((context) => {
      const { sql } = context;
      const read = () => CodespaceSql.select(sql, name)?.expiresAt;
      const one = CodespaceSql.select(sql, name);
      if (one === undefined) throw new Error("no such codespace");
      const tell = (state: "Shutdown" | "Available", at: number): boolean =>
        CodespaceSql.setState(sql, one.id, {
          state,
          at,
          why: null,
          stoppedBy: null,
          limited: false,
        });
      const seen: unknown[] = [read()];
      tell("Shutdown", 5000);
      seen.push(read());
      CodespaceSql.setSettings(sql, one.id, {
        ...one,
        retentionMinutes: Codespace.RETENTION_MINUTES.max,
      });
      seen.push(read());
      // An older word than the one kept changes nothing.
      seen.push(tell("Available", 4000), read());
      tell("Available", 6000);
      seen.push(read());
      tell("Shutdown", 7000);
      seen.push(read());
      return seen;
    });
    expect(expires).toEqual([
      null,
      5000 + 60 * 60_000,
      // Never up since it was made, its disk lasts from then.
      1000 + 29.5 * day,
      false,
      // Heard late that it was up after, it lasts from that.
      4000 + 29.5 * day,
      null,
      7000 + 29.5 * day,
    ]);
  });

  it("is never kept past what its saved disk lasts, from when it was last up, whatever fails since", async () => {
    await world();
    const name = await made();
    const day = 24 * 60 * 60_000;
    const seen = await inPerson((context) => {
      const { sql } = context;
      const one = CodespaceSql.select(sql, name);
      if (one === undefined) throw new Error("no such codespace");
      CodespaceSql.setSettings(sql, one.id, {
        ...one,
        retentionMinutes: Codespace.RETENTION_MINUTES.max,
      });
      const tell = (
        state: Codespace.Val["state"],
        at: number,
      ): number | null | undefined => {
        CodespaceSql.setState(sql, one.id, {
          state,
          at,
          why: null,
          stoppedBy: null,
          limited: false,
        });
        return CodespaceSql.select(sql, name)?.expiresAt;
      };
      const up = 10 * day;
      tell("Available", up - day);
      const out = [tell("Shutdown", up)];
      // Twenty days on, a start that fails, then one stopped while it waits.
      tell("Queued", up + 20 * day);
      out.push(tell("Failed", up + 20 * day + 1));
      tell("Queued", up + 21 * day);
      out.push(tell("ShuttingDown", up + 21 * day + 1));
      out.push(tell("Shutdown", up + 21 * day + 2));
      // It had come up for an agent meanwhile, and that's heard late.
      out.push(tell("Available", up + 20 * day + 5));
      return out;
    });
    const up = 10 * day;
    expect(seen).toEqual([
      up + 29.5 * day,
      up + 29.5 * day,
      null,
      up + 29.5 * day,
      up + 49.5 * day + 5,
    ]);
  });

  it("made before the disk was counted from when it was last up, is kept from when it last came up", async () => {
    const day = 24 * 60 * 60_000;
    const now = Date.now();
    const seen = await runInDurableObject(
      env.AccountDomain.getByName("codespace-before-0003"),
      (_i, state) => {
        const { sql } = state.storage;
        const run = (version: number): void => {
          const m = CodespaceSql.migrations.find((x) => x.version === version);
          if (m === undefined || !("sql" in m)) throw new Error("no migration");
          sql.exec(m.sql);
        };
        run(1);
        run(2);
        sql.exec(
          "INSERT INTO Codespace (id, number, name, displayName, size, idleMinutes, retentionMinutes, " +
            "createdAt, lastUsedAt, state, stateAt) VALUES ('r1', ?, 'harbor-0123456789abcdef', 'harbor', " +
            "'standard-2', 30, 43200, ?, ?, 'Shutdown', ?)",
          Codespace.FIRST_NUMBER,
          now - 3 * day,
          now - day,
          now - day,
        );
        // What the made-with triggers name of the credential aspect's Token and the connector aspect's
        // ConnectorGrant, whose own migrations run first.
        sql.exec(
          "CREATE TABLE Token (tokenId TEXT, kind TEXT, revokedAt INTEGER, madeWithId TEXT)",
        );
        // And what the count of agents there reads.
        sql.exec(
          "CREATE TABLE Account (accountId INTEGER); " +
            "CREATE TABLE RunnerPlacement (accountId INTEGER, runnerId TEXT, since INTEGER); " +
            "CREATE TABLE Runner (accountId INTEGER, id TEXT, taken INTEGER, saidAt INTEGER)",
        );
        sql.exec(
          "CREATE TABLE ConnectorGrant (id TEXT, revokedAt INTEGER, madeWithId TEXT)",
        );
        // 0003, and whatever came after it.
        for (const m of CodespaceSql.migrations)
          if (m.version >= 3) run(m.version);
        CodespaceSql.setState(sql, "r1", {
          state: "Shutdown",
          at: now,
          why: null,
          stoppedBy: null,
          limited: false,
        });
        return {
          expiresAt: CodespaceSql.selectById(sql, "r1")?.expiresAt,
          gone: CodespaceSql.listExpired(sql, now + day, 10).length,
        };
      },
    );
    expect(seen).toEqual({ expiresAt: now - day + Codespace.KEPT_MS, gone: 0 });
  });

  it("is kept some days when it fails or somebody else stops it, however short it's set to", async () => {
    await world();
    const name = await made();
    const seen = await inPerson((context) => {
      const { sql } = context;
      const one = CodespaceSql.select(sql, name);
      if (one === undefined) throw new Error("no such codespace");
      CodespaceSql.setSettings(sql, one.id, { ...one, retentionMinutes: 0 });
      const kept = (
        state: "Shutdown" | "Failed",
        at: number,
        stoppedBy: number | null,
      ): unknown => {
        CodespaceSql.setState(sql, one.id, {
          state,
          at,
          why: null,
          stoppedBy,
          limited: false,
        });
        const after = CodespaceSql.select(sql, name)?.expiresAt ?? 0;
        // Saving the same settings again moves nothing.
        CodespaceSql.setSettings(sql, one.id, { ...one, retentionMinutes: 0 });
        expect(CodespaceSql.select(sql, name)?.expiresAt).toBe(after);
        CodespaceSql.setState(sql, one.id, {
          state: "Available",
          at: at + 1,
          why: null,
          stoppedBy: null,
          limited: false,
        });
        return after - at;
      };
      return [
        kept("Shutdown", 5000, null),
        kept("Failed", 6000, null),
        kept("Shutdown", 7000, ACCOUNTS.org),
        kept("Shutdown", 8000, null),
      ];
    });
    expect(seen).toEqual([
      0,
      Codespace.KEPT_LEAST_MS,
      Codespace.KEPT_LEAST_MS,
      0,
    ]);
  });

  it("is last used when it came up, not when it stopped", async () => {
    await world();
    const name = await made();
    const seen = await inPerson((context) => {
      const { sql } = context;
      const id = CodespaceSql.select(sql, name)?.id ?? "";
      return (
        [
          ["Starting", 2000],
          ["Available", 3000],
          ["Available", 4000],
          ["ShuttingDown", 5000],
          ["Shutdown", 6000],
          ["Failed", 7000],
          ["Available", 8000],
        ] as const
      ).map(([state, at]) => {
        CodespaceSql.setState(sql, id, {
          state,
          at,
          why: null,
          stoppedBy: null,
          limited: false,
        });
        return CodespaceSql.select(sql, name)?.lastUsedAt;
      });
    });
    expect(seen).toEqual([1000, 3000, 3000, 3000, 3000, 3000, 8000]);
  });

  it("keeps whether its person lets agents work there, through sleep and failure, and an old word undoes nothing", async () => {
    await world();
    const name = await made();
    const seen = await inPerson(({ sql }) => {
      const id = CodespaceSql.select(sql, name)?.id ?? "";
      const now = (): readonly [boolean, number] => {
        const c = CodespaceSql.select(sql, name);
        return [c?.standingBy ?? false, c?.choice ?? -1];
      };
      const out: unknown[] = [now()];
      const tell = (standingBy: boolean, choice: number): void => {
        CodespaceSql.setStandingBy(sql, id, { standingBy, choice });
        out.push(now());
      };
      tell(true, 1);
      tell(true, 3);
      // Told late, and told twice.
      tell(false, 2);
      tell(false, 3);
      for (const state of ["Shutdown", "Failed", "Available"] as const)
        CodespaceSql.setState(sql, id, {
          state,
          at: 9000,
          why: null,
          stoppedBy: null,
          limited: false,
        });
      out.push(now());
      return out;
    });
    expect(seen).toEqual([
      [false, 0],
      [true, 1],
      [true, 3],
      [true, 3],
      [true, 3],
      [true, 3],
    ]);
  });

  it("counts as waiting for a sign-in only those its person lets agents work in", async () => {
    await world();
    const names = [await made("a"), await made("b"), await made("c")];
    await inPerson(({ sql }) => {
      for (const [i, name] of names.entries()) {
        const id = CodespaceSql.select(sql, name)?.id ?? "";
        CodespaceSql.setSignedIn(sql, id, i === 2);
        CodespaceSql.setStandingBy(sql, id, {
          standingBy: i > 0,
          choice: 1,
        });
      }
    });
    const page = await get(
      await principalSeal("person", "session"),
      "/codespaces?waiting=1",
    );
    expect(page.body).toMatchObject({
      waiting: { count: 1, more: false },
      codespaces: [{ name: names[1], standingBy: true, signedIn: false }],
    });
  });

  it("lists them last used first, a page at a time, with counts of all", async () => {
    await world();
    const names: string[] = [];
    for (const [i, repoId] of [REPO, null, REPO].entries())
      names.unshift(await made("c" + String(i), repoId, 1000 + i));
    const bearer = await principalSeal("person", "session");
    const first = (await get(bearer, "/codespaces?limit=2")).body;
    const listed = (page: unknown): unknown[] => {
      const rows = field(page, "codespaces");
      return Array.isArray(rows) ? rows.map((r) => field(r, "name")) : [];
    };
    expect(listed(first)).toEqual(names.slice(0, 2));
    expect(field(first, "all")).toEqual({ count: 3, more: false });
    expect(field(first, "up")).toEqual({ count: 3, more: false });
    expect(field(first, "waiting")).toEqual({ count: 0, more: false });
    const second = await get(
      bearer,
      "/codespaces?limit=2&after=" + String(field(first, "next")),
    );
    expect(listed(second.body)).toEqual(names.slice(2));
    expect(field(second.body, "next")).toBeNull();
    const ofRepo = await get(bearer, "/codespaces?repo=" + String(REPO));
    expect(listed(ofRepo.body)).toEqual([names[0], names[2]]);
    for (const wrong of ["after=x", "waiting=1&repo=" + String(REPO)])
      expect((await get(bearer, "/codespaces?" + wrong)).status, wrong).toBe(
        422,
      );
  });
});

describe("what a codespace's person may do in its repository", () => {
  it("is asked of the repository, as them, each time", async () => {
    await world();
    const before = (await sentTo(env.RepoDomain, "r" + String(REPO))).length;
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.org });
    expect(await asked()).toBe("private");
    await repoIs(null);
    expect(await asked()).toBe("nothing");
    const sent = (await sentTo(env.RepoDomain, "r" + String(REPO))).slice(
      before,
    );
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "GET /",
      "GET /",
    ]);
  });

  it("isn't taken for a yes when the repository can't be asked", async () => {
    await world();
    await repoIs({ visibility: "public", tenantId: ACCOUNTS.org }, true);
    expect(await asked()).toBe("unavailable");
  });

  it("is nothing once their account is revoked", async () => {
    await world();
    await repoIs({ visibility: "public", tenantId: ACCOUNTS.org });
    await inPerson((context) => {
      context.sql.exec("UPDATE Account SET revokedAt = 5");
    });
    expect(await asked()).toBe("not-found");
  });

  it("changes nothing about who reads the codespace", async () => {
    await world();
    const name = await made();
    await repoIs(null);
    const one = await get(
      await principalSeal("person", "session"),
      "/codespaces/" + name,
    );
    expect(one.status).toBe(200);
  });
});

describe("a codespace's machine, on the engine's claim", () => {
  const PURPOSE = "codespace-machine";
  const idOf = async (name: string): Promise<string> =>
    await inPerson((context) => {
      const one = CodespaceSql.select(context.sql, name);
      if (one === undefined) throw new Error("no such codespace");
      return one.id;
    });

  it("is its runner's seal, for its person's own codespace alone", async () => {
    await world();
    const id = await idOf(await made());
    const claim = await serviceSeal("engine", PURPOSE, {
      for: ACCOUNTS.person,
    });
    const taken = await machine(claim, id);
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.person });
    expect(typeof field(taken.body, "seal")).toBe("string");
    const refused = {
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    };
    // One that isn't theirs, one claimed for somebody else, and theirs asked for at another account.
    expect(await machine(claim, "r-none")).toMatchObject(refused);
    for (const other of ["stranger", "agent", "org"] as const)
      expect(
        await machine(
          await serviceSeal("engine", PURPOSE, { for: ACCOUNTS[other] }),
          id,
        ),
        other,
      ).toMatchObject(refused);
    for (const at of ["stranger", "org"] as const) {
      expect(await machine(claim, id, at), at).toMatchObject(refused);
      expect(
        await machine(
          await serviceSeal("engine", PURPOSE, { for: ACCOUNTS[at] }),
          id,
          at,
        ),
        at,
      ).toMatchObject(refused);
    }
    expect((await machine(claim, 7)).status).toBe(422);
  });

  it("is on no other claim, nor its person's own word", async () => {
    await world();
    const id = await idOf(await made());
    for (const bearer of [
      await serviceSeal("engine", "container", { for: ACCOUNTS.person }),
      await serviceSeal("repo", PURPOSE, { for: ACCOUNTS.person }),
      await serviceSeal("engine", PURPOSE, { anonymous: true }),
      await principalSeal("person", "session"),
      await principalSeal("admin", "session"),
      null,
    ]) {
      const refused = await machine(bearer, id);
      expect([401, 403]).toContain(refused.status);
      expect(field(refused.body, "seal")).toBeUndefined();
    }
  });

  it("opens nothing of an agent's: not Claude, its secrets, its person's sign-in, nor its container", async () => {
    await world();
    await made();
    for (const forId of [ACCOUNTS.person, ACCOUNTS.agent]) {
      const claim = await serviceSeal("engine", PURPOSE, { for: forId });
      for (const [method, path] of [
        ["POST", "/claude/spend"],
        ["POST", "/runner/start-secrets"],
        ["POST", "/claude-login/standing"],
        ["GET", "/claude-login"],
        ["POST", "/runner/container"],
      ] as const) {
        const refused = await stubOf("person").fetch("https://auth" + path, {
          method,
          headers: { Authorization: "Bearer " + claim },
        });
        await refused.text();
        expect([401, 403], method + " " + path).toContain(refused.status);
      }
    }
  });

  it("is nothing once the codespace is deleted, or its person's account closed", async () => {
    await world();
    const [gone, kept] = [await idOf(await made()), await idOf(await made())];
    const claim = await serviceSeal("engine", PURPOSE, {
      for: ACCOUNTS.person,
    });
    await inPerson((context) => CodespaceSql.remove(context.sql, gone));
    expect((await machine(claim, gone)).status).toBe(401);
    expect((await machine(claim, kept)).status).toBe(200);
    await inPerson((context) => {
      context.sql.exec("UPDATE Account SET revokedAt = 1");
    });
    expect((await machine(claim, kept)).status).toBe(401);
  });
});

describe("what the owner of its repository is told of it", () => {
  const listOf = (id: number) => env.TenantDomain.getByName("t" + String(id));
  /** What each Tenant heard about codespaces since the last time this was asked, once the queue has run. */
  const heardSoFar = new Map<number, number>();
  async function heard(id: number): Promise<readonly unknown[]> {
    // One a run, and a run queues the next.
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stubOf("person"));
    const all = (await sentTo(env.TenantDomain, "t" + String(id))).filter((s) =>
      s.path.startsWith("/codespaces/list/"),
    );
    const since = all.slice(heardSoFar.get(id) ?? 0);
    heardSoFar.set(id, all.length);
    return since.map((s) => [s.method, s.path, s.body]);
  }
  const tenantIs = async (
    id: number,
    is: Readonly<Record<string, unknown>>,
  ): Promise<void> => {
    await runInDurableObject(listOf(id), async (_i, state) => {
      await state.storage.put({ ...is });
    });
  };
  const look = async (codespaceId: string): Promise<void> => {
    await lookOne(env, {
      kind: "codespace-look",
      accountId: ACCOUNTS.person,
      codespaceId,
    });
  };
  /** One of the person's, its id and its path on a Tenant's list. */
  async function one(): Promise<{ id: string; path: string }> {
    const id = "r" + (await made()).slice(-15);
    return {
      id,
      path: "/codespaces/list/" + String(ACCOUNTS.person) + "/" + id,
    };
  }
  const read = (id: string) =>
    inPerson((context) => CodespaceSql.selectById(context.sql, id));
  /** What a request that wrote does as it ends: looks for what's still to tell, and arms the alarm. */
  const lookAgain = async (): Promise<void> => {
    await inPerson(({ sql }) => CodespaceActor.queueTell(sql, Date.now()));
    await get(await principalSeal("person", "session"), "/codespaces");
  };

  it("is what they may know and no more, again as it changes, and once it's deleted", async () => {
    heardSoFar.clear();
    await world();
    const { id, path } = await one();
    // The object looks as a request that may write ends, or a message does (queueTell): here the
    // test's own writes stand in for one.
    await lookAgain();
    const first = await heard(ACCOUNTS.org);
    expect(first).toEqual([
      [
        "PUT",
        path,
        {
          seq: 0,
          repoId: REPO,
          size: "standard-1",
          state: "Queued",
          stateAt: 1000,
          madeAt: 1000,
          usedAt: 1000,
          git: null,
          secrets: [],
          accessEndedAt: null,
        },
      ],
    ]);
    expect(await heard(ACCOUNTS.org)).toEqual([]);

    await inPerson(({ sql }) => {
      CodespaceSql.setUnpushed(sql, id, foundThere(5000));
      CodespaceSql.addOrgSecrets(sql, id, ["NPM_TOKEN", "AWS_KEY"]);
      CodespaceSql.addOrgSecrets(sql, id, ["AWS_KEY"]);
    });
    await lookAgain();
    const second = await heard(ACCOUNTS.org);
    // Two changes, told once, as it stands.
    expect(second).toEqual([
      [
        "PUT",
        path,
        expect.objectContaining({
          git: { ahead: 2, uncommitted: true, at: 5000 },
          secrets: ["AWS_KEY", "NPM_TOKEN"],
        }),
      ],
    ]);
    // A look that finds the same work says nothing new.
    await inPerson(({ sql }) => {
      CodespaceSql.setUnpushed(sql, id, foundThere(6000));
    });
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toEqual([]);
    expect(JSON.stringify([first, second])).not.toMatch(
      /harbor|secret-plan|elsewhere/,
    );
    // Up again: nobody knows, and the owner no longer hears what it was.
    await inPerson(({ sql }) => {
      CodespaceSql.setUnpushed(sql, id, null);
      // Its person still sees the branch it was on, as `gh codespace list` shows it.
      expect(CodespaceSql.selectById(sql, id)).toMatchObject({
        git: null,
        branch: "secret-plan",
      });
    });
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toEqual([
      ["PUT", path, expect.objectContaining({ git: null })],
    ]);
    // Its own found clean, but not everything looked at: that isn't clean.
    await inPerson(({ sql }) => {
      const found = foundThere(7000);
      const clones = found.clones.map((c) =>
        c.own ? { ...c, commits: 0, files: 0 } : c,
      );
      CodespaceSql.setUnpushed(sql, id, { ...found, clones, unread: 1 });
      expect(CodespaceSql.selectById(sql, id)?.git).toBeNull();
      // Only stashes: still work.
      CodespaceSql.setUnpushed(sql, id, {
        ...found,
        clones: clones.map((c) => (c.own ? { ...c, stashes: 1 } : c)),
        unread: 1,
      });
      expect(CodespaceSql.selectById(sql, id)?.git).toMatchObject({
        ahead: 0,
        uncommitted: true,
      });
      CodespaceSql.setUnpushed(sql, id, null);
    });
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toEqual([
      ["PUT", path, expect.objectContaining({ git: null })],
    ]);

    await inPerson(({ sql }) => {
      CodespaceSql.remove(sql, id);
    });
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toEqual([["DELETE", path, null]]);
    expect(
      await inPerson(({ sql }) => CodespaceSql.selectUntold(sql, 9)),
    ).toEqual([]);
  });

  it("moves with the repository, and leaves the last owner's secrets behind", async () => {
    heardSoFar.clear();
    await world();
    const { id, path } = await one();
    await inPerson(({ sql }) => {
      CodespaceSql.addOrgSecrets(sql, id, ["NPM_TOKEN"]);
    });
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toHaveLength(1);
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.stranger });
    await look(id);
    expect(await heard(ACCOUNTS.org)).toEqual([["DELETE", path, null]]);
    expect(await heard(ACCOUNTS.stranger)).toEqual([
      ["PUT", path, expect.objectContaining({ secrets: [] })],
    ]);
    // On a repository of their own there's nobody else to tell.
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.person });
    await look(id);
    expect(await heard(ACCOUNTS.stranger)).toEqual([["DELETE", path, null]]);
    expect(await heard(ACCOUNTS.person)).toEqual([]);
  });

  it("is told again to one that couldn't be reached, which holds up nobody else", async () => {
    heardSoFar.clear();
    await world();
    await tenantIs(ACCOUNTS.org, { toldDown: true });
    const [first, second] = [await one(), await one()];
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.stranger });
    await look(second.id);
    await lookAgain();
    expect(await heard(ACCOUNTS.stranger)).toEqual([
      ["PUT", second.path, expect.objectContaining({ repoId: REPO })],
    ]);
    const waits = () =>
      inPerson(({ sql }) =>
        sql
          .exec<{ payload: string; later: number; attempts: number }>(
            "SELECT payload, scheduled > ? AS later, attempts FROM actor_queue WHERE type = 'codespace/tell'",
            Date.now(),
          )
          .toArray(),
      );
    // One round waits a minute, and what the person does meanwhile begins no other.
    const next = {
      payload: '{"type":"codespace/tell"}',
      later: 1,
      attempts: 0,
    };
    expect(await waits()).toEqual([next]);
    await lookAgain();
    expect(await waits()).toEqual([next]);
    await heard(ACCOUNTS.org);
    await tenantIs(ACCOUNTS.org, { toldDown: false });
    await inPerson(({ sql }) => {
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'codespace/tell'",
      );
    });
    expect(
      (await heard(ACCOUNTS.org)).map((s) => (s as unknown[])[1]),
    ).toContain(first.path);
    expect(
      await inPerson(({ sql }) => CodespaceSql.selectUntold(sql, 9)),
    ).toEqual([]);
  });

  it("asks the rule again when told to, and never takes silence for a yes", async () => {
    heardSoFar.clear();
    await world();
    const { id, path } = await one();
    const ended = async () => (await read(id))?.accessEndedAt ?? null;
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.org });
    await tenantIs(ACCOUNTS.org, { mayUse: true });
    await look(id);
    expect(await ended()).toBeNull();
    await tenantIs(ACCOUNTS.org, { mayUse: false });
    await look(id);
    const at = await ended();
    expect(at).toBeGreaterThan(0);
    // Its owners hear since when, as for any change: the list says when it goes.
    await lookAgain();
    expect(await heard(ACCOUNTS.org)).toContainEqual([
      "PUT",
      path,
      expect.objectContaining({ accessEndedAt: at }),
    ]);
    // Neither being told again nor a Tenant that can't be asked moves it, or gives anything back.
    await look(id);
    expect(await ended()).toBe(at);
    await tenantIs(ACCOUNTS.org, { useDown: true });
    await expect(look(id)).rejects.toMatchObject({ status: 503 });
    expect(await ended()).toBe(at);
    await tenantIs(ACCOUNTS.org, { useDown: false, mayUse: true });
    await look(id);
    expect(await ended()).toBeNull();
    // Unreadable to them: ended, with nothing asked of the owner.
    await repoIs(null);
    await look(id);
    expect(await ended()).toBeGreaterThan(0);
    // It's still theirs, and one that's gone is nothing to look at.
    expect(await read(id)).toBeDefined();
    await look("r-none");
  });

  it("is looked at for auth's own claim alone, for its person", async () => {
    await world();
    const { id } = await one();
    const post = async (seal: string): Promise<number> =>
      (
        await stubOf("person").fetch(
          "https://auth/codespaces/" + id + "/look",
          { method: "POST", headers: { Authorization: "Bearer " + seal } },
        )
      ).status;
    for (const seal of [
      await principalSeal("person", "session"),
      await principalSeal("admin", "session"),
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
      await serviceSeal("auth", "codespace-look", { for: ACCOUNTS.org }),
    ])
      expect(await post(seal)).toBeGreaterThanOrEqual(400);
    await repoIs({ visibility: "private", tenantId: ACCOUNTS.org });
    expect(
      await post(
        await serviceSeal("auth", "codespace-look", { for: ACCOUNTS.person }),
      ),
    ).toBe(204);
  });
});

describe("what a codespace says of itself", () => {
  it("is kept as a computer's is: how many it runs at once, from its own config file, and its conditions", async () => {
    await world();
    const id = "rcs-said";
    await inPerson((context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.person,
        id,
        name: "harbor",
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: 1000,
      });
    });
    const said = async (capacity: number, at: number): Promise<number> => {
      const response = await stubOf("person").fetch(
        "https://auth/runner/said",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization:
              "Bearer " +
              (await serviceSeal("auth", "runner-queue/moved", {
                for: ACCOUNTS.person,
              })),
          },
          body: JSON.stringify({
            kind: "runner/said",
            ownerId: ACCOUNTS.person,
            runner: id,
            claudeSignedIn: null,
            cannotStart: null,
            conditions: ["Low on disk"],
            capacity,
            taken: 0,
            at,
          }),
        },
      );
      await response.text();
      return response.status;
    };
    const kept = async () =>
      await inPerson((context) =>
        RunnerSql.select(context.sql, { accountId: ACCOUNTS.person, id }),
      );
    expect(await said(6, 20)).toBe(204);
    expect(await kept()).toMatchObject({
      capacity: 6,
      conditions: ["Low on disk"],
    });
    // An older word, late: it changes nothing.
    expect(await said(3, 10)).toBe(204);
    expect((await kept())?.capacity).toBe(6);
  });
});
