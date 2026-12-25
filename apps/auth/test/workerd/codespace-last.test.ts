// What only a codespace has, saved for its person before it's deleted for its age (githost#925): when its machine is
// asked, what it may do meanwhile, what its person hears, who may open what was sent, and when that goes. The
// repositories, the organization and the runner's queue are fakes (worker.ts).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { MachineState } from "@githost/lib/machine-state";
import { reads } from "@githost/directory/d1";
import type * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as CodespaceActOps from "../../src/codespace/codespace-act-ops.ts";
import * as CodespaceActor from "../../src/codespace/codespace-actor.ts";
import * as CodespaceLastSql from "../../src/codespace/codespace-last-sql.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  stubOf,
} from "./replay.ts";

const SITE = 501;
const NAME = "harbor-" + "a".repeat(16);
const ID = "r-harbor";
const DAY = 86_400_000;
const WEEK_MINUTES = 7 * 24 * 60;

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

const read = () => inPerson((c) => CodespaceSql.selectById(c.sql, ID));
const last = () => inPerson((c) => CodespaceLastSql.selectOf(c.sql, ID));
const downloads = () =>
  inPerson((c) => CodespaceLastSql.downloadsOf(c.sql, ID));

/** Everything due at the person's object is done, and what that makes due. */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await runInDurableObject(stubOf("person"), async (_i, state) => {
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("person"));
  }
}

/** `ms` go by: every time kept of the codespace, of its save and of what's queued is that much earlier. */
async function pass(ms: number): Promise<void> {
  await inPerson((c) => {
    c.sql.exec(
      "UPDATE Codespace SET stateAt = stateAt - ?1, upAt = upAt - ?1, createdAt = createdAt - ?1, expiresAt = expiresAt - ?1, " +
        "warnAt = warnAt - ?1",
      ms,
    );
    // The trigger set it from times that all moved alike, so what had begun stays so.
    c.sql.exec(
      "UPDATE Codespace SET lastAt = NULL WHERE id IN (SELECT codespaceId FROM CodespaceLast)",
    );
    c.sql.exec(
      "UPDATE CodespaceLast SET dueAt = dueAt - ?1, askedUntil = askedUntil - ?1, closingUntil = closingUntil - ?1, " +
        "doneAt = doneAt - ?1, failedAt = failedAt - ?1",
      ms,
    );
    c.sql.exec("UPDATE CodespaceDownload SET goesAt = goesAt - ?1", ms);
    c.sql.exec(
      "UPDATE actor_queue SET scheduled = scheduled - ?1 WHERE type IN ('codespace/last', 'codespace/expire')",
      ms,
    );
  });
  await settle();
}

/** Its queue says how its machine is. */
async function says(state: MachineState): Promise<void> {
  await inPerson((c) => {
    CodespaceActOps.told(c, {
      type: "runner/codespace",
      runner: ID,
      state,
      at: Date.now(),
      why: null,
      limited: false,
      signedIn: null,
      setup: null,
      standing: { on: false, choice: 0 },
    } as Codespace.Told);
  });
  await settle();
}

async function at(
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + bearer,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

async function runnerSeal(): Promise<string> {
  const { text } = await at(
    await serviceSeal("engine", "codespace-machine", { for: ACCOUNTS.person }),
    "POST",
    "/codespaces/machine",
    { codespace: ID },
  );
  return String(Reflect.get(Object(JSON.parse(text)), "seal"));
}

const asks = async (): Promise<readonly unknown[]> =>
  (await sentTo(env.RunnerQueueDomain, "r" + ID))
    .filter((s) => s.method === "PUT" && s.path === "/codespace/keep")
    .map((s) => s.body);

const starts = async (): Promise<number> =>
  (await sentTo(env.RunnerQueueDomain, "r" + ID)).filter(
    (s) =>
      s.path === "/codespace" && Reflect.get(Object(s.body), "start") === true,
  ).length;

const dropped = async (): Promise<readonly string[]> =>
  (await sentTo(env.RunnerQueueDomain, "r" + ID))
    .filter((s) => s.method === "DELETE" && s.path.startsWith("/left"))
    .map((s) => s.path);

const AGENTS = {
  name: "left-0x2.zip",
  bytes: 900,
  files: 2,
  commits: 3,
  missing: 0,
  path: "agents/scout/r501",
  agent: "mona/scout",
  repository: "mona/r501",
};
const LOOSE = {
  name: "left-1files.zip",
  bytes: 50,
  files: 1,
  commits: 0,
  missing: 0,
};

async function answer(
  sent: readonly unknown[],
  failed?: string,
  bearer?: string,
): Promise<number> {
  const id = (await last())?.id ?? "none";
  const { status } = await at(
    bearer ?? (await runnerSeal()),
    "POST",
    "/codespaces/keep/" + id,
    { downloads: sent, ...(failed === undefined ? {} : { failed }) },
  );
  return status;
}

const notices = (): Promise<readonly string[]> =>
  inPerson((c) =>
    c.sql
      .exec<{ title: string }>("SELECT title FROM Notice ORDER BY rowid")
      .toArray()
      .map((n) => n.title),
  );

async function idOf(name: string): Promise<number> {
  return (await downloads()).find((d) => d.name === name)?.id ?? 999;
}

async function ask(
  as: FixtureAccount,
  method: "GET" | "DELETE",
  name: string,
  token: "session" | "full" | "fine-grained" = "session",
) {
  return await at(
    await principalSeal(as, token),
    method,
    "/codespaces/downloads/" + String(await idOf(name)),
  );
}

async function readable(yes: boolean): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(SITE)),
    async (_instance, state) => {
      await state.storage.delete("repoDown");
      if (yes) await state.storage.put("repoView", { repo: { repoId: SITE } });
      else await state.storage.delete("repoView");
    },
  );
}

/** Whose the repository is; nobody's: it's deleted. */
async function repositoryOf(owner: FixtureAccount | null): Promise<void> {
  const db = env.directory;
  await (
    owner === null
      ? db.prepare("DELETE FROM repos WHERE id = ? RETURNING id").bind(SITE)
      : db
          .prepare("UPDATE repos SET owner_id = ? WHERE id = ? RETURNING id")
          .bind(ACCOUNTS[owner], SITE)
  ).all();
}

/** Kept a week, up until a moment ago, and asleep now. */
beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  for (const account of ["agent", "stranger", "org", "admin"] as const)
    expect([201, 409]).toContain((await construct(account)).status);
  await setMembers("org", ["admin"], ["person"]);
  await repositoryOf("person");
  await readable(true);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName("r" + ID),
    async (_i, state) => {
      await state.storage.deleteAll();
    },
  );
  await inPerson((c) => {
    CodespaceSql.insert(
      c.sql,
      {
        id: ID,
        number: Codespace.newNumber(),
        name: NAME,
        displayName: "harbor",
        on: null,
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: WEEK_MINUTES,
        standingBy: false,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      Date.now() - DAY,
    );
  });
  await says("Starting");
  await says("Available");
  await says("Shutdown");
});

describe("a codespace nobody uses", () => {
  it("is asked for its files three days before it's deleted, once, and nothing before", async () => {
    await pass(3.9 * DAY);
    expect(await asks()).toEqual([]);
    await pass(0.2 * DAY);
    expect(await asks()).toMatchObject([{ downloads: "harbor" }]);
    // Not a use of it: it's asleep, and goes when it was to.
    const c = await read();
    expect(c).toMatchObject({ state: "Shutdown", saving: true });
    await says("Starting");
    await says("Available");
    expect(await read()).toMatchObject({
      state: "Shutdown",
      expiresAt: c?.expiresAt,
    });
    expect(await answer([AGENTS, LOOSE])).toBe(204);
    await says("Shutdown");
    expect(await read()).toMatchObject({
      state: "Shutdown",
      saving: false,
      expiresAt: c?.expiresAt,
    });
    await pass(DAY);
    expect(await asks()).toHaveLength(1);
  });

  it("tells its person whose work it is and until when, and not again as it goes", async () => {
    await pass(4.1 * DAY);
    // As it was sent, whatever's in no repository came first.
    await answer([{ ...LOOSE, missing: 2 }, AGENTS]);
    expect(await notices()).toEqual([
      "Your codespace harbor is deleted in about 3 days, as nobody has used it for a while. Open it to keep it as it is. " +
        "Work in it was never pushed, so githost saved it for you to download, for 30 days: " +
        "mona/scout left 3 commits and 2 files in mona/r501; you left 1 file in no repository. " +
        "2 files or folders couldn't be read, and aren't in them.",
    ]);
    await pass(3 * DAY);
    expect(await read()).toBeUndefined();
    expect(await notices()).toHaveLength(1);
    // They outlast it.
    expect((await ask("person", "GET", AGENTS.name)).text).toBe(
      "zip of /left/" + AGENTS.name,
    );
    expect(await dropped()).toEqual([]);
    await pass(28 * DAY);
    expect(await downloads()).toEqual([]);
    expect(await dropped()).toEqual(["/left"]);
  });

  it("names a repository githost doesn't know by its folder, and not by where its machine keeps that", async () => {
    await pass(4.1 * DAY);
    const path = "/work/.githost-runner/agents/mona/scout/notes";
    await answer([{ ...AGENTS, repository: null, path }]);
    expect((await notices())[0]).toContain(
      "mona/scout left 3 commits and 2 files in its folder notes.",
    );
  });

  it("says where a clone's commits couldn't be read, there and in its list", async () => {
    await pass(4.1 * DAY);
    await answer([{ ...AGENTS, commits: 0, filesOnly: true }]);
    expect((await notices())[0]).toContain(
      "mona/scout left 2 files in mona/r501, whose commits couldn't be read, so all its files are saved without them.",
    );
    expect((await downloads())[0]).toMatchObject({ filesOnly: true });
  });

  it("with nothing in it only it has, is deleted with the notice there always was, and no word of work", async () => {
    await pass(4.1 * DAY);
    await answer([]);
    expect(await notices()).toEqual([]);
    await pass(1.5 * DAY);
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).not.toContain("never pushed");
    await pass(2 * DAY);
    expect(await read()).toBeUndefined();
  });

  it("says which agents never began there, whether or not there's work to download", async () => {
    const waiting =
      " An agent there hasn't begun, as you never signed in to Claude there. What the agent was asked stays on its page.";
    const place = (agentId: number) =>
      inPerson((c) =>
        RunnerSql.place(c.sql, {
          accountId: c.entity.accountId,
          agentId,
          runnerId: ID,
          since: Date.now(),
          startedBy: null,
          letIn: null,
        }),
      );
    await place(9001);
    const read = await inPerson((c) => {
      const unknown = CodespaceSql.selectById(c.sql, ID);
      CodespaceSql.setSignedIn(c.sql, ID, false);
      return { unknown, no: CodespaceSql.selectById(c.sql, ID) };
    });
    if (read.unknown === undefined || read.no === undefined)
      throw new Error("no codespace");
    // Its machine hadn't said whether anybody is signed in: nothing is claimed.
    expect(Codespace.unbegunWords(read.unknown)).toBe("");
    expect(Codespace.unbegunWords({ ...read.no, agents: 2 })).toBe(
      " 2 agents there haven't begun, as you never signed in to Claude there. What they were asked stays on their pages.",
    );
    await pass(4.1 * DAY);
    await answer([]);
    await pass(1.5 * DAY);
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).toContain(waiting);
  });

  it("says it beside the work there is to download, and not once somebody had signed in", async () => {
    await inPerson((c) => {
      RunnerSql.place(c.sql, {
        accountId: c.entity.accountId,
        agentId: 9001,
        runnerId: ID,
        since: Date.now(),
        startedBy: null,
        letIn: null,
      });
      CodespaceSql.setSignedIn(c.sql, ID, false);
    });
    await pass(4.1 * DAY);
    await answer([LOOSE]);
    expect((await notices())[0]).toMatch(
      /in no repository\. An agent there hasn't begun/,
    );
    const after = await inPerson((c) => {
      CodespaceSql.setSignedIn(c.sql, ID, true);
      CodespaceSql.setSignedIn(c.sql, ID, false);
      return CodespaceSql.selectById(c.sql, ID);
    });
    if (after === undefined) throw new Error("no codespace");
    expect(Codespace.unbegunWords(after)).toBe("");
  });

  it("gives nothing and opens to nobody while its files are saved", async () => {
    await pass(4.1 * DAY);
    const seal = await runnerSeal();
    expect((await at(seal, "POST", "/codespaces/credential")).status).toBe(409);
    const secrets = await at(
      await serviceSeal("engine", "codespace-machine", {
        for: ACCOUNTS.person,
      }),
      "POST",
      "/codespaces/start-secrets",
      { codespace: ID },
    );
    expect(secrets).toEqual({ status: 200, text: '{"start":null}' });
    // Nothing its setup names runs.
    await inPerson((c) => {
      c.sql.exec(
        "UPDATE Codespace SET repoId = ?, repoOwnerId = ?, ref = 'main'",
        SITE,
        ACCOUNTS.person,
      );
    });
    const opened = await at(seal, "POST", "/codespaces/opened");
    expect(opened.text).toContain("only to save a copy of its files");
    expect(opened.text).toContain('"devcontainer":null');
  });

  it("started meanwhile, comes up once it's down again, and keeps no downloads", async () => {
    await pass(4.1 * DAY);
    const pressed = await at(
      await principalSeal("person", "session"),
      "POST",
      "/codespaces/start",
      { names: [NAME] },
    );
    expect(pressed.status).toBe(200);
    await settle();
    expect(await starts()).toBe(0);
    expect((await read())?.state).toBe("Queued");
    await answer([AGENTS]);
    expect(await downloads()).toEqual([]);
    expect(await notices()).toEqual([]);
    await says("Shutdown");
    expect(await starts()).toBe(1);
    expect(await last()).toBeUndefined();
    await says("Starting");
    expect(await read()).toMatchObject({ state: "Starting", saving: false });
  });

  it("used after they were saved, drops the downloads, and is saved again next time", async () => {
    await pass(4.1 * DAY);
    await answer([AGENTS]);
    await says("Shutdown");
    await pass(DAY);
    await says("Starting");
    expect(await downloads()).toEqual([]);
    expect(await dropped()).toEqual(["/left"]);
    await says("Available");
    await says("Shutdown");
    await pass(4.1 * DAY);
    expect(await asks()).toHaveLength(2);
  });

  it("has nothing to save when access came back after its disk went, and is saved like any other once it's used again", async () => {
    await inPerson((c) => {
      c.sql.exec(
        "UPDATE Codespace SET upAt = ?1, backAt = ?2",
        Date.now() - 35 * DAY,
        Date.now(),
      );
      expect(CodespaceSql.cameBackLate(c.sql, ID)).toBe(true);
      // Due to be saved, whatever its times made of that.
      c.sql.exec("UPDATE Codespace SET lastAt = 1");
      CodespaceActor.queueExpiry(c.sql);
    });
    await settle();
    expect(await asks()).toEqual([]);
    await says("Starting");
    await says("Available");
    await says("Shutdown");
    await pass(4.1 * DAY);
    expect(await asks()).toMatchObject([{ downloads: "harbor" }]);
  });

  it("isn't deleted while they can't be saved: asked again after longer each time, its person told once, and 30 days at most", async () => {
    await pass(4.1 * DAY);
    await answer([LOOSE], "a clone's upload was cut off");
    await says("Shutdown");
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).toContain("It goes on trying for 30 days");
    await pass(0.5 * DAY);
    expect(await asks()).toHaveLength(1);
    await pass(0.6 * DAY);
    expect(await asks()).toHaveLength(2);
    // This time nothing answers at all, and the next is two days after it.
    await pass(1.1 * DAY);
    await pass(1.5 * DAY);
    expect(await asks()).toHaveLength(2);
    await pass(0.7 * DAY);
    expect(await asks()).toHaveLength(3);
    await pass(2 * DAY);
    expect(await read()).toBeDefined();
    expect(await notices()).toHaveLength(1);
    await pass(30 * DAY);
    expect(await read()).toBeUndefined();
    expect((await notices())[1]).toContain("tried for 30 days");
    expect(await downloads()).toMatchObject([{ name: LOOSE.name }]);
  });

  it("saved whole after a try that wasn't, lists only what the whole one sent", async () => {
    await pass(4.1 * DAY);
    await answer([LOOSE, { ...AGENTS, name: "left-0x1.zip" }], "cut off");
    await says("Shutdown");
    await pass(1.1 * DAY);
    await answer([AGENTS, LOOSE]);
    expect((await downloads()).map((d) => d.name).toSorted()).toEqual([
      AGENTS.name,
      LOOSE.name,
    ]);
  });

  it("whose tries sent files and never said so, leaves none behind", async () => {
    await pass(4.1 * DAY);
    await pass(35 * DAY);
    expect(await read()).toBeUndefined();
    expect(await downloads()).toEqual([]);
    expect(await dropped()).toEqual(["/left"]);
  });

  it("deleted by its person, takes its downloads with it", async () => {
    await pass(4.1 * DAY);
    await answer([AGENTS]);
    await at(
      await principalSeal("person", "session"),
      "POST",
      "/codespaces/delete",
      { names: [NAME] },
    );
    await settle();
    expect(await downloads()).toEqual([]);
    expect(await dropped()).toEqual(["/left"]);
  });

  it("is answered by its own runner alone, and by nothing that isn't a download", async () => {
    await pass(4.1 * DAY);
    for (const as of ["person", "stranger", "agent"] as const)
      expect(
        await answer([AGENTS], undefined, await principalSeal(as, "session")),
      ).toBe(403);
    for (const bad of [
      { ...AGENTS, name: "../other.zip" },
      { ...AGENTS, files: -1 },
      { ...AGENTS, repository: 7 },
      "left-0.zip",
    ])
      expect(await answer([bad])).toBe(422);
    expect(await downloads()).toEqual([]);
    expect((await last())?.doneAt).toBeNull();
  });
});

describe("what was saved of a codespace", () => {
  beforeEach(async () => {
    await pass(4.1 * DAY);
    expect(await answer([AGENTS, LOOSE])).toBe(204);
  });

  it("is its person's alone, by a full credential", async () => {
    const list = await at(
      await principalSeal("person", "session"),
      "GET",
      "/codespaces/downloads",
    );
    expect(JSON.parse(list.text)).toMatchObject([
      { name: AGENTS.name, repoId: SITE },
      { name: LOOSE.name, repoId: null },
    ]);
    for (const name of [AGENTS.name, LOOSE.name]) {
      expect((await ask("person", "GET", name)).status).toBe(200);
      expect((await ask("person", "GET", name, "full")).status).toBe(200);
      // One who can read the repository, its organization's owner, and the agent whose work it is.
      for (const as of ["stranger", "admin", "agent"] as const)
        for (const method of ["GET", "DELETE"] as const)
          expect([403, 404], as).toContain(
            (await ask(as, method, name)).status,
          );
      expect([403, 404]).toContain(
        (await ask("person", "GET", name, "fine-grained")).status,
      );
    }
    for (const as of ["stranger", "admin", "agent"] as const)
      expect([403, 404]).toContain(
        (
          await at(
            await principalSeal(as, "session"),
            "GET",
            "/codespaces/downloads",
          )
        ).status,
      );
    expect(await downloads()).toHaveLength(2);
  });

  it("takes that they may read its repository now", async () => {
    await readable(false);
    expect((await ask("person", "GET", AGENTS.name)).status).toBe(404);
    expect((await ask("person", "DELETE", AGENTS.name)).status).toBe(404);
    // In no repository, it's nobody else's.
    expect((await ask("person", "GET", LOOSE.name)).status).toBe(200);
  });

  it("whose repository is deleted, is theirs where it was their own", async () => {
    await readable(false);
    await repositoryOf(null);
    expect((await ask("person", "GET", AGENTS.name)).status).toBe(200);
  });

  it("whose organization's repository is deleted, is theirs while they're in it", async () => {
    await inPerson((c) => {
      c.sql.exec(
        "UPDATE CodespaceDownload SET repoOwnerId = ? WHERE repoId IS NOT NULL",
        ACCOUNTS.org,
      );
    });
    await readable(false);
    await repositoryOf(null);
    expect((await ask("person", "GET", AGENTS.name)).status).toBe(200);
    await setMembers("org", ["admin"], []);
    expect((await ask("person", "GET", AGENTS.name)).status).toBe(404);
  });

  it("isn't opened where the repository can't be asked", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(SITE)),
      async (_i, state) => {
        await state.storage.put("repoDown", true);
      },
    );
    expect(
      (await ask("person", "GET", AGENTS.name)).status,
    ).toBeGreaterThanOrEqual(500);
  });

  it("goes for good when its person deletes it, and stays while its bytes do", async () => {
    const queue = env.RunnerQueueDomain.getByName("r" + ID);
    await runInDurableObject(queue, async (_i, state) => {
      await state.storage.put("leftDown", true);
    });
    expect((await ask("person", "DELETE", AGENTS.name)).status).toBe(503);
    expect(await downloads()).toHaveLength(2);
    await runInDurableObject(queue, async (_i, state) => {
      await state.storage.delete("leftDown");
    });
    expect((await ask("person", "DELETE", AGENTS.name)).status).toBe(204);
    expect(await downloads()).toMatchObject([{ name: LOOSE.name }]);
    expect((await dropped()).at(-1)).toBe("/left/" + AGENTS.name);
  });

  describe("of a repository that isn't found by its name", () => {
    const odd = async (repository: string): Promise<void> => {
      await inPerson((c) => {
        c.sql.exec("DELETE FROM CodespaceDownload");
        c.sql.exec(
          "UPDATE CodespaceLast SET doneAt = NULL, askedUntil = ?",
          Date.now() + DAY,
        );
      });
      expect(await answer([{ ...AGENTS, repository }, LOOSE])).toBe(204);
      // None stops the rest.
      expect((await ask("person", "GET", LOOSE.name)).status).toBe(200);
    };

    it("is theirs where the owner it names is them, under an old login too", async () => {
      await odd("mona/gone");
      expect((await ask("person", "GET", AGENTS.name)).status).toBe(200);
      await env.directory
        .prepare(
          "INSERT INTO owner_redirects (login_lc, account_id, at) VALUES ('mona-before', ?, 0) RETURNING login_lc",
        )
        .bind(ACCOUNTS.person)
        .all();
      await odd("mona-before/gone");
      expect((await ask("person", "GET", AGENTS.name)).status).toBe(200);
    });

    it("is theirs while they're in the organization it names", async () => {
      const org = await env.directory
        .prepare("SELECT login FROM accounts WHERE id = ?")
        .bind(ACCOUNTS.org)
        .first<{ login: string }>();
      await odd(String(org?.login) + "/gone");
      expect((await ask("person", "GET", AGENTS.name)).status).toBe(200);
      await setMembers("org", ["admin"], []);
      expect((await ask("person", "GET", AGENTS.name)).status).toBe(404);
    });

    it("is nobody's where it names nobody, or nothing that reads as one", async () => {
      for (const address of ["nobody-here/gone", "", "a/b/c"]) {
        await odd(address);
        expect((await ask("person", "GET", AGENTS.name)).status, address).toBe(
          404,
        );
      }
    });
  });
});
