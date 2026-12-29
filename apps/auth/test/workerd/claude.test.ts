// The container an account's agents run in once it keeps a Claude credential: a start's pick becoming the agent's own
// container; and the engine's claim, which opens that one agent's runner and no other's, and may call Claude while
// the agent stands.
import { reads } from "@githost/directory/d1";
import { DEFAULT_RUNS_ON, FALLBACK_MODEL } from "@githost/lib/agent-model";
import { importIssuerKeys, getAuthClaims } from "@githost/lib/claims";
import { devcontainerStart, type Stranger } from "@githost/lib/devcontainer";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as Money from "./money.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as SessionOps from "../../src/session/session-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const) {
    const made = await construct(other);
    if (made.status !== 201) throw new Error(await made.text());
  }
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");

/** A start on a text goal cloning `repos`, where mona/site has a devcontainer.json: the job it queued. */
async function startCloning(
  repos: string[] | undefined,
  /** What the agent's home says of the one repository it works in, and whether it may read mona/site, and whose files those are to it. */
  home: {
    readonly only: number | null;
    readonly hidden?: boolean;
    readonly stranger?: Stranger;
    /** Chosen for its person's codespace, which brings its own machine. */
    readonly inCodespace?: boolean;
    /** What the file says, or that there's none; left out, one that names a base. */
    readonly file?: string | null;
    /** Going on with a conversation it had. */
    readonly resumed?: boolean;
    /** The image the start names. */
    readonly image?: "web";
  } = {
    only: null,
  },
  goal: { readonly text: string } | null = { text: "Say who you are" },
): Promise<{
  sent: unknown;
  made: Awaited<ReturnType<typeof devcontainerStart>>;
}> {
  await world();
  const SITE = 902;
  await env.directory
    .prepare(
      "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
        "VALUES (?, ?, 'site', 'site', 0, 'ready', 0)",
    )
    .bind(SITE, ACCOUNTS.person)
    .run();
  const made = await devcontainerStart(
    ".devcontainer/devcontainer.json",
    "c".repeat(40),
    home.file ??
      '{"image": "mcr.microsoft.com/devcontainers/typescript-node:22"}',
  );
  await runInDurableObject(
    env.RepoDomain.getByName("r" + String(SITE)),
    async (_instance, state) =>
      state.storage.put({
        devcontainer: home.file === null ? null : made,
        stranger: home.stranger ?? null,
        hidden: home.hidden === true,
      }),
  );
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
    async (_instance, state) =>
      state.storage.put("writes", { only: home.only }),
  );
  await keeps(ACCOUNTS.person);
  const started = await call(
    "agent",
    await seal("person"),
    "POST",
    "/session",
    {
      goal,
      message: goal === null ? "What does this code do?" : null,
      runner: null,
      fresh: false,
      resume: false,
      ...(repos === undefined ? {} : { repos }),
      ...(home.image === undefined ? {} : { image: home.image }),
    },
  );
  expect(started.status).toBe(202);
  if (home.inCodespace === true)
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      state.storage.sql.exec("UPDATE Session SET place = 'codespace'");
      state.storage.sql.exec(
        "UPDATE SessionPrepare SET job = json_remove(job, '$.container')",
      );
    });
  if (home.resumed === true)
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE SessionPrepare SET job = json_set(job, '$.spec.kind', 'resume')",
      );
    });
  await runDurableObjectAlarm(stubOf("agent"));
  const runnerId = String(field(started.body, "runner"));
  return {
    sent: (await sentTo(env.RunnerQueueDomain, "r" + runnerId)).at(-1),
    made,
  };
}

/** The engine's claim for one agent's container. */
const container = (agentId: number = ACCOUNTS.agent): Promise<string> =>
  serviceSeal("engine", "container", { for: agentId });

async function call(
  account: Named,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
    text,
  };
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

/** Its owner chooses githost for the agent, on its page. */
async function chooseGithost(): Promise<void> {
  const chosen = await call(
    "person",
    await seal("person"),
    "PUT",
    "/places/" + String(ACCOUNTS.agent),
    { place: "githost", runner: null },
  );
  expect(chosen.status).toBe(200);
}

const spend = async (bearer: string, account: Named = "person") =>
  await call(account, bearer, "POST", "/claude/spend");

async function pick(): Promise<unknown> {
  const answer = await call(
    "person",
    await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
    "POST",
    "/runners/pick",
    { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  );
  expect(answer.status).toBe(200);
  return answer.body;
}

describe("an instance whose operator hasn't turned containers on", () => {
  /** Run `f` with AGENT_CONTAINERS set to `to` at the person's object, and put it back. */
  async function with_(to: string, f: () => Promise<void>): Promise<void> {
    const set = (v: string) =>
      runInDurableObject(stubOf("person"), (instance) => {
        Reflect.set(
          Reflect.get(instance, "env") as object,
          "AGENT_CONTAINERS",
          v,
        );
      });
    await set(to);
    try {
      await f();
    } finally {
      await set("on");
    }
  }

  it("picks no container, and lets none call Claude, whatever the account keeps", async () => {
    await world();
    // Its container picked while its owner has no computer (the rule: githost only then), then a
    // computer added, which the pick takes once containers are off.
    await keeps(ACCOUNTS.person);
    const bearer = await container();
    expect(await pick()).toMatchObject({
      container: { name: "githost container" },
    });
    expect(field((await spend(bearer)).body, "may")).toBe(true);
    await storeRunner("person", false);
    for (const off of ["", "off", "true"])
      await with_(off, async () => {
        expect(await pick()).toMatchObject({ id: "r1", container: null });
        expect((await spend(bearer)).body).toMatchObject({
          may: false,
          why: "off",
        });
      });
    expect(field((await spend(bearer)).body, "may")).toBe(true);
  });
});

describe("what the start form asks", () => {
  it("says what an agent could run on: its secret, one that isn't for it, or none", async () => {
    await world();
    const keys = env.KeysDomain.getByName("a" + String(ACCOUNTS.person));
    const answers = (value: object, down = false) =>
      runInDurableObject(keys, async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", down);
      });
    const ask = async (as: Named = "person", agent: number = ACCOUNTS.agent) =>
      await call(
        "person",
        await seal(as),
        "GET",
        "/claude?agent=" + String(agent),
      );
    const credential = async () => field((await ask()).body, "credential");

    await answers({ kept: false });
    expect(await credential()).toEqual({ state: "none" });
    await answers({ kept: false, elsewhere: "ANTHROPIC_API_KEY" });
    expect(await credential()).toEqual({
      state: "none",
      elsewhere: "ANTHROPIC_API_KEY",
    });
    await answers({ kept: true });
    expect(await credential()).toEqual({ state: "kept" });
    const notFor = { kept: false, notChosen: "CLAUDE_CODE_OAUTH_TOKEN" };
    await answers(notFor);
    expect(await credential()).toEqual({
      state: "not-chosen",
      secret: "CLAUDE_CODE_OAUTH_TOKEN",
    });

    // One not made yet is asked about too, by a page that would make it: only a secret for every agent is for it.
    const next = async () =>
      field(
        (await call("person", await seal("person"), "GET", "/claude?agent=new"))
          .body,
        "credential",
      );
    expect(await next()).toEqual({
      state: "not-chosen",
      secret: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    // Kept as which, since one is a Claude plan's and the other is billed.
    await answers({ kept: true, name: "ANTHROPIC_API_KEY" });
    expect(await next()).toEqual({
      state: "kept",
      secret: "ANTHROPIC_API_KEY",
    });

    // The keys object not answering isn't "there's none", and nobody else is told.
    await answers({ kept: true }, true);
    expect((await ask()).status).toBe(503);
    await answers({ kept: true });
    expect((await ask("stranger")).status).toBe(403);
    expect((await ask("person", ACCOUNTS.stranger)).status).toBe(404);
  });
});

describe("a start's pick", () => {
  // Where nobody chose and it never ran, a computer of its owner's comes first, credential or not: githost's
  // container only while they have none.
  it("is the agent's own container once there's a credential and no computer, and the computer once there is one", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    const first = await pick();
    expect(first).toMatchObject({
      picked: true,
      capacity: 1,
      container: { ownerType: "User", name: "githost container" },
    });
    expect(field(first, "id")).toMatch(/^[0-9a-f]{16}$/);
    expect(field(field(first, "container"), "runnerId")).toBe(
      field(first, "id"),
    );
    // The same one each time.
    expect(field(await pick(), "id")).toBe(field(first, "id"));

    await storeRunner("person", false);
    expect(await pick()).toMatchObject({ id: "r1", container: null });
    // The container is no computer of the person's: it isn't listed, and can't be removed.
    const listed = await call(
      "person",
      await seal("person"),
      "GET",
      "/runners",
    );
    expect(field(listed.body, "runners")).toMatchObject([{ id: "r1" }]);
    for (const [method, path, body] of [["DELETE", "", null]] as const)
      expect(
        (
          await call(
            "person",
            await seal("person"),
            method,
            "/runners/" + String(field(first, "id")) + path,
            body,
          )
        ).status,
      ).toBe(422);

    await keeps(ACCOUNTS.person, { kept: false });
    expect(await pick()).toMatchObject({ id: "r1", container: null });
  });

  it("sends the start to that container's queue, saying whose it is", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    // Its calls to Claude are counted at the engine's door: that's its spend.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT id AS session FROM Session WHERE accountId = ? AND metered = 1",
            ACCOUNTS.agent,
          )
          .toArray(),
      ).toEqual([{ session: field(started.body, "id") }]);
    });
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      {
        body: {
          agentId: ACCOUNTS.agent,
          ownerId: ACCOUNTS.person,
          container: {
            runnerId,
            ownerType: "User",
            name: "githost container",
          },
        },
      },
    ]);
  });

  it("passes a size on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      runner: null,
      fresh: false,
      resume: false,
      size: "standard-4",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-size");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      size: "basic",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("standard-4");

    // With a computer, it starts there unless someone chooses githost.
    await keeps(ACCOUNTS.person);
    await chooseGithost();
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, size: "standard-4" } } },
    ]);
  });

  it("reads the goal repository's devcontainer.json into the container's start: its config on the job, its size at least", async () => {
    await world();
    const SITE = 902;
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
          "VALUES (?, ?, 'site', 'site', 0, 'ready', 0)",
      )
      .bind(SITE, ACCOUNTS.person)
      .run();
    const made = await devcontainerStart(
      ".devcontainer/devcontainer.json",
      "c".repeat(40),
      '{"postCreateCommand": "make", "hostRequirements": {"cpus": 2}}',
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(SITE)),
      async (_instance, state) => state.storage.put("devcontainer", made),
    );
    await keeps(ACCOUNTS.person);
    const body = {
      goal: { repo: "mona/site", number: 1 },
      message: null,
      runner: null,
      fresh: false,
      resume: false,
    };
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      {
        body: {
          spec: { devcontainer: made.devcontainer },
          container: { runnerId, sizeAtLeast: "standard-3" },
        },
      },
    ]);
    // What the codespaces API and the lists say its machine is (#945).
    expect(
      await runInDurableObject(stubOf("agent"), (_instance, state) =>
        state.storage.sql
          .exec("SELECT machineSize FROM SessionState")
          .toArray(),
      ),
    ).toEqual([{ machineSize: "standard-3" }]);
    // Read as the agent that starts may, with its owner and its chain as auth's tree has them.
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(SITE)),
      async (_instance, state) =>
        expect(await state.storage.get("devcontainerFor")).toEqual({
          owner: String(ACCOUNTS.person),
          chain: expect.any(String) as string,
        }),
    );
  });

  it("reads the one repository a start clones when its goal names none", async () => {
    const { sent, made } = await startCloning(["mona/site"]);
    expect(sent).toMatchObject({
      body: { spec: { devcontainer: made.devcontainer } },
    });
  });

  it("says which clone a session begins in, and whose its settings are, where it clones one repository (#942)", async () => {
    const begins = async (repos: string[], stranger?: Stranger) =>
      field(
        field(
          field(
            (
              await startCloning(repos, {
                only: null,
                ...(stranger === undefined ? {} : { stranger }),
              })
            ).sent,
            "body",
          ),
          "spec",
        ),
        "begins_in",
      );
    const url = expect.stringMatching(/\/mona\/site\.git$/) as string;
    expect(await begins(["mona/site"])).toEqual({ url });
    expect(await begins(["mona/site"], "fork")).toEqual({
      url,
      stranger: "fork",
    });
    expect(await begins(["mona/site", "mona/other"])).toBeUndefined();
  });

  it.each([undefined, "agent"] as const)(
    "says it in its person's codespace too, and sends nothing of the setup there (#1034), for %s",
    async (stranger) => {
      const { sent } = await startCloning(["mona/site"], {
        only: null,
        inCodespace: true,
        ...(stranger === undefined ? {} : { stranger }),
      });
      const { spec, container } = (
        sent as { body: { spec: object; container?: unknown } }
      ).body;
      expect(spec).toMatchObject({
        begins_in: {
          url: expect.stringMatching(/\/mona\/site\.git$/) as string,
          ...(stranger === undefined ? {} : { stranger }),
        },
      });
      expect(spec).not.toHaveProperty("devcontainer");
      expect(container).toBeUndefined();
      await runInDurableObject(
        env.RepoDomain.getByName("r902"),
        async (_instance, state) =>
          expect(await state.storage.get("devcontainerFor")).toMatchObject({
            codespace: true,
          }),
      );
      expect(
        await runInDurableObject(stubOf("agent"), (_instance, state) =>
          state.storage.sql
            .exec("SELECT machineRepoId FROM SessionState")
            .toArray(),
        ),
      ).toEqual([{ machineRepoId: null }]);
    },
  );

  it.each([
    ["only a message", null],
    ["a goal in words", { text: "Say who you are" }],
  ])(
    "clones the one repository its agent works in, with its setup, for a start on %s (githost#938)",
    async (_, goal) => {
      const { sent, made } = await startCloning(undefined, { only: 902 }, goal);
      expect(sent).toMatchObject({
        body: {
          spec: {
            repos: [
              { url: expect.stringMatching(/\/mona\/site\.git$/) as string },
            ],
            devcontainer: made.devcontainer,
          },
        },
      });
    },
  );

  it.each([
    ["its home names no one repository", undefined, { only: null }],
    ["it may not read it now", undefined, { only: 902, hidden: true }],
    ["the repository is gone", undefined, { only: 999_902 }],
    ["the start asked for none", [], { only: 902 }],
  ])("clones nothing where %s", async (_, repos, home) => {
    const { sent } = await startCloning(repos, home, null);
    expect(sent).toMatchObject({ body: { spec: { kind: "start" } } });
    const { spec } = (sent as { body: { spec: { repos?: unknown[] } } }).body;
    expect(spec.repos ?? []).toEqual([]);
    expect(spec).not.toHaveProperty("devcontainer");
  });

  /** A start on mona/site, whose wiki (repository 903) holds `stored`: the job it queued, and how long that took. */
  async function startBesideWiki(
    stored: Readonly<Record<string, unknown>> | null,
    repos?: string[],
  ): Promise<{ sent: unknown; ms: number }> {
    await world();
    const named: [number, string][] = [[902, "site"]];
    if (stored !== null) named.push([903, "site.wiki"]);
    for (const [id, name] of named)
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
            "VALUES (?, ?, ?, ?, 0, 'ready', 0)",
        )
        .bind(id, ACCOUNTS.person, name, name)
        .run();
    if (stored === null)
      await env.directory.prepare("DELETE FROM repos WHERE id = 903").run();
    // What an earlier test stored there is still there.
    await runInDurableObject(
      env.RepoDomain.getByName("r903"),
      async (_instance, state) => {
        await state.storage.deleteAll();
        await state.storage.put({ ...stored });
      },
    );
    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: { repo: "mona/site", number: 1 },
        message: null,
        runner: null,
        fresh: false,
        resume: false,
        ...(repos === undefined ? {} : { repos }),
      },
    );
    expect(started.status).toBe(202);
    const began = Date.now();
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    return {
      sent: (await sentTo(env.RunnerQueueDomain, "r" + runnerId)).at(-1),
      ms: Date.now() - began,
    };
  }

  const wikiOf = (sent: unknown): unknown =>
    (sent as { body: { spec: { wiki?: unknown } } }).body.spec.wiki;

  it("tells a start of its repository's wiki, read as the agent may, and its size", async () => {
    const { sent } = await startBesideWiki({ wiki: { bytes: 4200 } });
    expect(sent).toMatchObject({
      body: {
        spec: {
          wiki: {
            url: expect.stringMatching(/\/mona\/site\.wiki\.git$/) as string,
            bytes: 4200,
          },
        },
      },
    });
    // The code's own list is as it was: one repository.
    expect(sent).toMatchObject({ body: { spec: { repos: [{}] } } });
    await runInDurableObject(
      env.RepoDomain.getByName("r903"),
      async (_instance, state) =>
        expect(await state.storage.get("wikiFor")).toEqual({
          owner: String(ACCOUNTS.person),
          chain: expect.any(String) as string,
        }),
    );
  });

  it.each([
    ["there's no wiki", null],
    ["it has no pages", {}],
    ["the agent can't read it", { hidden: true, wiki: { bytes: 1 } }],
    ["it can't be read now", { wikiDown: true, wiki: { bytes: 1 } }],
  ])("starts and says nothing of a wiki where %s", async (_, stored) => {
    const { sent } = await startBesideWiki(stored);
    expect(sent).toMatchObject({ body: { spec: { kind: "start" } } });
    expect(wikiOf(sent)).toBeUndefined();
  });

  it("says nothing of a wiki whose code the start doesn't clone", async () => {
    const { sent } = await startBesideWiki({ wiki: { bytes: 1 } }, [
      "mona/other",
    ]);
    expect(sent).toMatchObject({ body: { spec: { kind: "start" } } });
    expect(wikiOf(sent)).toBeUndefined();
  });

  it("goes on without a wiki that doesn't answer", async () => {
    const { sent, ms } = await startBesideWiki({
      wikiSilent: true,
      wiki: { bytes: 1 },
    });
    expect(sent).toMatchObject({ body: { spec: { kind: "start" } } });
    expect(wikiOf(sent)).toBeUndefined();
    expect(ms).toBeLessThan(15_000);
  });

  it("reads none when a start clones several and its goal names none", async () => {
    const { sent } = await startCloning(["mona/site", "mona/other"]);
    expect(sent).toMatchObject({ body: { spec: { kind: "start" } } });
    expect(sent).not.toMatchObject({ body: { spec: { devcontainer: {} } } });
  });

  it.each([
    ["the base its file names", {}, { base: "devcontainers/typescript-node" }],
    [
      "that a Dockerfile is no base",
      { file: '{"build": {"dockerfile": "Dockerfile"}}' },
      { base: null },
    ],
    ["that no file is no base", { file: null }, { base: null }],
    [
      "the image the start names, and nothing of its file's",
      { image: "web" as const },
      { image: "web" },
    ],
  ])("tells the container's queue %s", async (_, home, says) => {
    const { sent } = await startCloning(["mona/site"], { only: null, ...home });
    const { image, base } = (
      sent as { body: { container: { image?: unknown; base?: unknown } } }
    ).body.container;
    expect({ image, base }).toEqual({
      image: undefined,
      base: undefined,
      ...says,
    });
  });

  it("leaves the base as it is for a conversation that goes on in a repository its start doesn't name", async () => {
    const of = async (resumed: boolean): Promise<unknown> => {
      const { sent } = await startCloning(undefined, { only: null, resumed });
      return sent;
    };
    expect(await of(false)).toMatchObject({
      body: { spec: { kind: "start" }, container: { base: null } },
    });
    const resumed = await of(true);
    expect(resumed).toMatchObject({ body: { spec: { kind: "resume" } } });
    expect(resumed).not.toHaveProperty("body.container.base");
  });

  it("passes an image on to the container's queue, and refuses one for a computer", async () => {
    await world();
    const body = {
      goal: null,
      message: null,
      runner: null,
      fresh: false,
      resume: false,
      image: "web",
    };
    await storeRunner("person", false);
    const onComputer = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(onComputer.status).toBe(422);
    expect(field(onComputer.body, "type")).toBe("no-image");

    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      image: "safari",
    });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain("web");

    // With a computer, it starts there unless someone chooses githost.
    await keeps(ACCOUNTS.person);
    await chooseGithost();
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    // Its job is queued from the agent's own queue (session/prepare).
    await runDurableObjectAlarm(stubOf("agent"));
    const runnerId = String(field(started.body, "runner"));
    expect(await sentTo(env.RunnerQueueDomain, "r" + runnerId)).toMatchObject([
      { body: { container: { runnerId, image: "web" } } },
    ]);
  });

  it("runs an agent under Remote Control only at the word of the person whose login it is, until a person turns it off", async () => {
    await world();
    await storeRunner("person", false);
    // The administrator may start agents on the person's laptop, as the person would allow.
    await runInDurableObject(stubOf("person"), (_i, state) => {
      RunnerSql.changeAllowed(
        state.storage.sql,
        { accountId: ACCOUNTS.person, id: "r1" },
        {
          allowedId: ACCOUNTS.admin,
          change: "added",
          changedBy: ACCOUNTS.person,
          at: Date.now(),
        },
      );
    });
    const body = {
      goal: null,
      message: null,
      runner: null,
      fresh: false,
      resume: false,
      remoteControl: true,
    };
    // The agent answers to its owner, so the login is theirs. The administrator
    // may start it, on its runner's list, but the login isn't theirs to put on it.
    const byOwner = await call(
      "agent",
      await seal("admin"),
      "POST",
      "/session",
      body,
    );
    expect(byOwner.status).toBe(403);
    expect(field(byOwner.body, "type")).toBe(
      "remote-control-login-person-only",
    );
    const bad = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      remoteControl: "yes",
    });
    expect(bad.status).toBe(422);

    const jobs = async (): Promise<unknown[]> => {
      await runDurableObjectAlarm(stubOf("agent"));
      return (await sentTo(env.RunnerQueueDomain, "rr1")).map((s): unknown => {
        const spec: unknown = Reflect.get(
          Object(Reflect.get(Object(s), "body")),
          "spec",
        );
        return spec;
      });
    };
    const ends = async (): Promise<unknown> =>
      (
        await call(
          "agent",
          await runnerSeal("r1", "person"),
          "GET",
          "/session/ends",
        )
      ).body;
    const started = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      body,
    );
    expect(started.status).toBe(202);
    expect(await jobs()).toMatchObject([
      { kind: "start", agent: { login: "mona/scout", remote_control: true } },
    ]);
    // Who turned it on, for the Claude login store's check on every call.
    expect(await ends()).toMatchObject({
      remoteControl: true,
      remoteControlBy: ACCOUNTS.person,
    });
    // Its person is told the next start is given their login; nobody else is told it's anyone's, the agent included.
    const yours = async (who: "person" | "agent") =>
      field(
        (await call("agent", await seal(who), "GET", "/session/list")).body,
        "yourLogin",
      );
    expect(await yours("person")).toBe(true);
    expect(await yours("agent")).toBe(false);
    // A renew that says nothing keeps it, whoever asks.
    const kept = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: undefined,
    });
    expect(kept.status).toBe(202);
    expect((await jobs())[1]).toMatchObject({
      kind: "fresh",
      agent: { remote_control: true },
    });
    // Off spends nothing: another person who may start it turns it off.
    const off = await call("agent", await seal("admin"), "POST", "/session", {
      ...body,
      fresh: true,
      remoteControl: false,
    });
    expect(off.status).toBe(202);
    const ended = (await jobs())[2];
    expect(ended).toMatchObject({ kind: "fresh" });
    expect(
      Reflect.get(
        Object(Reflect.get(Object(ended), "agent")),
        "remote_control",
      ),
    ).toBe(undefined);
    expect(await ends()).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });

    // Taking the login back. Ending the session alone leaves Remote Control on for its next start.
    const on = await call("agent", await seal("person"), "POST", "/session", {
      ...body,
      fresh: true,
    });
    expect(on.status).toBe(202);
    const end = async (path: string) =>
      (await call("agent", await seal("person"), "DELETE", path)).status;
    expect(await end("/session")).toBe(204);
    expect(await ends()).toMatchObject({ remoteControlBy: ACCOUNTS.person });
    expect(await yours("person")).toBe(true);
    expect(await end("/session?remoteControl=off")).toBe(204);
    expect(await yours("person")).toBe(false);
    expect(await ends()).toMatchObject({
      remoteControl: false,
      remoteControlBy: null,
    });
  });

  it("says what to do when there's neither", async () => {
    await world();
    const waits = await call(
      "agent",
      await seal("person"),
      "POST",
      "/session",
      {
        goal: null,
        message: null,
        runner: null,
        fresh: false,
        resume: false,
      },
    );
    // The start waits for one of them (githost#870).
    expect(waits.status).toBe(202);
    expect(waits.body).toMatchObject({ id: null, type: "no-runner" });
    const why = String(field(waits.body, "why"));
    expect(why).toContain("needs a way to use Claude");
    for (const way of ["your own computer", "a codespace", "Anthropic API key"])
      expect(why).toContain(way);
  });
});

describe("the engine's claim for a container", () => {
  it("stops calling Claude once its container is removed", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Runner SET revokedAt = 1");
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
  });

  it("opens its own agent's runner, and no other", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    // Before its first start there is no runner to speak for.
    const early = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(early.status).toBe(401);

    const id = field(await pick(), "id");
    const answer = await call(
      "person",
      await container(),
      "POST",
      "/runner/container",
    );
    expect(answer.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.person });
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: {
          Authorization: "Bearer " + String(field(answer.body, "seal")),
        },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(opened?.claims).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });

    for (const [account, bearer] of [
      ["person", await container(ACCOUNTS.agent + 1)],
      ["org", await container()],
      ["stranger", await container()],
    ] as const) {
      const other = await call(account, bearer, "POST", "/runner/container");
      expect(other.status).toBe(401);
      expect((await spend(bearer, account)).body).toMatchObject({ may: false });
    }
    // Only the engine states it, and only for this.
    for (const bearer of [
      await serviceSeal("repo", "container", { for: ACCOUNTS.agent }),
      await serviceSeal("engine", "members", { for: ACCOUNTS.agent }),
      await seal("person"),
      await seal("agent"),
    ])
      for (const path of ["/runner/container", "/claude/spend"])
        expect((await call("person", bearer, "POST", path)).status).toBe(403);
  });

  it("may spend while the agent stands, asked each time", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const may = await spend(await container());
    expect(may.body).toMatchObject({
      may: true,
      ownerId: ACCOUNTS.person,
      agentId: ACCOUNTS.agent,
    });
    // Whether its owner keeps a credential is the keys object's to say, which api asks next: this is what the agent
    // hears when there's none.
    expect(String(field(may.body, "noKey"))).toMatch(/mona.*ANTHROPIC_API_KEY/);

    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE OwnedAgent SET revokedAt = 1 WHERE accountId = ?",
        ACCOUNTS.agent,
      );
      expect(
        AgentsSql.selectOwned(state.storage.sql, ACCOUNTS.agent)?.revokedAt,
      ).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      may: false,
      why: "agent",
    });
    // Its runner still answers for it, so the engine hears it's revoked and ends the container.
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(200);
  });

  it("starts a revoked agent's container only once it's retired too, and lets it call Claude for nothing", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const asks = async (path: string, body: unknown = null): Promise<unknown> =>
      (await call("person", await container(), "POST", path, body)).body;
    const starts = (): Promise<unknown> => asks("/claude/spend?start=1");
    // A token count, or the list of models: it costs nothing, and goes with the person's credential.
    const counts = (): Promise<unknown> => asks("/claude/spend");
    const messages = (): Promise<unknown> =>
      asks("/claude/spend", { call: "c1", model: "claude-opus-5-5" });
    const records = {
      owner: ["person", "UPDATE OwnedAgent SET revokedAt = ?"],
      agent: ["agent", "UPDATE Account SET revokedAt = ?"],
    } as const;
    const set = (of: keyof typeof records, at: number | null) =>
      runInDurableObject(stubOf(records[of][0]), (_i, state) => {
        state.storage.sql.exec(records[of][1], at);
      });
    const refused = { may: false, why: "agent" };
    for (const ask of [starts, counts, messages])
      expect(await ask()).toMatchObject({ may: true });
    // Its owner's record of the revoke, or its own: whichever hears first.
    for (const of of ["owner", "agent"] as const) {
      await set(of, 1);
      expect(await starts(), of).toMatchObject(refused);
      expect(await counts(), of).toMatchObject(refused);
      expect(await messages(), of).toMatchObject({ may: false });
      await set(of, null);
    }
    await set("owner", 1);
    await set("agent", 1);
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 2");
    });
    // To make downloads of what it left (githost#846).
    expect(await starts()).toMatchObject({ may: true });
    expect(await counts()).toMatchObject(refused);
    expect(await messages()).toMatchObject(refused);
  });

  it("stops when the agent's budget is spent, its own or the one above it spends from", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.given(context, 1_000_000);
      Money.spent(context, 500_000);
    });
    expect((await spend(await container())).body).toMatchObject({ may: true });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spent(context, 500_000);
    });
    const own = await spend(await container());
    expect(own.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(own.body, "message"))).toMatch(/budget is spent/);
    // None of its own, and the one above it that it spends from is spent.
    const HOLDER = 1_099_511_730_001;
    await Money.holder(HOLDER, 5_000_000);
    await Money.inAccount(HOLDER, (context) => {
      Money.spent(context, 5_000_000);
    });
    await Money.inAccount(ACCOUNTS.agent, (context) => {
      Money.spendsFrom(context, HOLDER);
    });
    const above = await spend(await container());
    expect(above.body).toMatchObject({ may: false, why: "budget" });
    expect(String(field(above.body, "message"))).toMatch(/budget is spent/);
    // Stopped, it's being let finish and keep its work, as the engine starts its container for that.
    const stop = await call("agent", await seal("person"), "PUT", "/stop");
    expect(stop.status).toBe(200);
    expect((await spend(await container())).body).toMatchObject({ may: true });
  });

  it("stops with the agent's own stop, at its next call, though its container may start to save its work", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const ask = { call: "c1", model: "claude-opus-5-5", maxTokens: 1000 };
    const calls = async (): Promise<unknown> =>
      (await call("person", await container(), "POST", "/claude/spend", ask))
        .body;
    const starts = async (): Promise<unknown> =>
      (await spend(await container())).body;
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const done = await call("agent", await seal("person"), method, "/stop");
      expect(done.status, done.text).toBeLessThan(300);
    };
    expect(await calls()).toMatchObject({ may: true });
    await stop("PUT");
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent was stopped/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
    await stop("DELETE");
    expect(await calls()).toMatchObject({ may: true });
    // A retired agent's session is being closed, its work saved by githostd: nothing more is asked.
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
    });
    expect(await calls()).toMatchObject({
      may: false,
      why: "ended",
      message: expect.stringMatching(/^This agent has retired/) as string,
    });
    expect(await starts()).toMatchObject({ may: true });
  });

  it("holds each call to the model and effort its session's starter may start agents on", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    const asks = async (body: object | undefined): Promise<unknown> =>
      (await call("person", await container(), "POST", "/claude/spend", body))
        .body;
    const opus = { call: "c1", model: "claude-opus-5-5", effort: "max" };
    // With no session of its own here, nothing limits it.
    expect(await asks(opus)).toMatchObject({ may: true });
    // Nor does a session that keeps no limit: one started before limits were kept, or by a person.
    const session = (
      id: string,
      limit?: { models: string[]; effort: string },
      chosen: { model: string; effort: string } | null = {
        model: "claude-sonnet-5-5",
        effort: "high",
      },
      from: "default" | "creator" | "role" = "default",
    ) =>
      runInDurableObject(stubOf("agent"), (_i, state) => {
        state.storage.sql.exec(
          "UPDATE Session SET state = 'ended', endedAt = since",
        );
        SessionSql.insert(
          state.storage.sql,
          {
            accountId: ACCOUNTS.agent,
            id,
            runner: "r1",
            runnerOwnerId: ACCOUNTS.person,
            startedBy: ACCOUNTS.person,
            goal: null,
            message: null,
            renews: null,
            resumes: null,
            place: "githost",
            metered: true,
            ...(chosen === null ? {} : { chosen }),
            ...(limit === undefined ? {} : { limit }),
          },
          Date.now(),
        );
        if (chosen === null)
          SessionSql.fillRunsOn(
            state.storage.sql,
            { accountId: ACCOUNTS.agent, id },
            DEFAULT_RUNS_ON,
            from,
          );
      });
    // The other models its harness may turn to, as its job tells the runner.
    const small = (): Promise<unknown> =>
      runInDurableObject(stubOf("agent"), (instance) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account that has woken");
        const context = instance.view(reads(env.directory), reads(env.signin));
        if (context === undefined)
          throw new Error("not an Account that has woken");
        return SessionOps.otherModelsOf(
          context,
          SessionSql.selectLive(context.sql, ACCOUNTS.agent),
        );
      });
    await session("s-unlimited");
    expect(await asks(opus)).toMatchObject({ may: true });
    expect(await small()).toEqual({});
    // On githost's default that nobody chose, it's given the model to go on with where Claude refuses that
    // one: not where its role names it, somebody chose it, or its limit leaves that model out.
    const falls = { fallback_model: FALLBACK_MODEL };
    const byDefault = async (
      id: string,
      from: "default" | "creator" | "role",
      limit?: { models: string[]; effort: string },
    ): Promise<unknown> => {
      await session(id, limit, null, from);
      return await small();
    };
    expect(await byDefault("s-unchosen", "default")).toEqual(falls);
    expect(await byDefault("s-makers", "creator")).toEqual(falls);
    expect(await byDefault("s-roles", "role")).toEqual({});
    expect(
      await byDefault("s-only-default", "default", {
        models: [DEFAULT_RUNS_ON.model, "claude-haiku-5-5"],
        effort: "high",
      }),
    ).toEqual({});
    await session("s-chosen", undefined, DEFAULT_RUNS_ON);
    expect(await small()).toEqual({});
    // Started by an agent whose grant names two models, up to high effort.
    // Held to models without Claude Code's small one, its small calls go to its own model.
    await session("s-opus-only", {
      models: ["claude-sonnet-5-5"],
      effort: "high",
    });
    expect(await small()).toEqual({ small_model: "claude-sonnet-5-5" });
    await session("s-limited", {
      models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
      effort: "high",
    });
    expect(await small()).toEqual({});
    const refused = (said: RegExp): object => ({
      may: false,
      why: "model",
      message: expect.stringMatching(said) as string,
    });
    expect(await asks(opus)).toMatchObject(
      refused(
        /^This session may not call Claude on this.*model: .*claude-opus-5-5.*effort: max/,
      ),
    );
    expect(
      await asks({ call: "c2", model: "claude-sonnet-5-5", effort: "high" }),
    ).toMatchObject({ may: true });
    // Claude Code's own smaller calls (titles, summaries) on a model it may use go too.
    expect(
      await asks({ call: "c3", model: "claude-haiku-5-5", effort: null }),
    ).toMatchObject({ may: true });
    expect(
      await asks({ call: "c4", model: "claude-sonnet-5-5", effort: "max" }),
    ).toMatchObject(refused(/effort: max \(yours: up to high\)/));
    // An effort githost doesn't know is past any limit; naming none is Claude's default, and goes.
    expect(
      await asks({ call: "c5", model: "claude-sonnet-5-5", effort: "turbo" }),
    ).toMatchObject(refused(/effort: turbo/));
    expect(
      await asks({ call: "c6", model: "claude-sonnet-5-5" }),
    ).toMatchObject({ may: true });
    // A token count or a container's start names no model, and is asked as before.
    expect(await asks(undefined)).toMatchObject({ may: true });
  });

  it("stops with a retired owner", async () => {
    await world();
    await keeps(ACCOUNTS.person);
    await pick();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      state.storage.sql.exec("UPDATE Account SET retiredAt = 1");
      expect(AccountSql.select(state.storage.sql)?.retiredAt).toBe(1);
    });
    expect((await spend(await container())).body).toMatchObject({
      why: "owner",
    });
    expect(
      (await call("person", await container(), "POST", "/runner/container"))
        .status,
    ).toBe(401);
  });
});

describe("an organization's credential that's for one repository", () => {
  const HERE = 911;
  const ELSEWHERE = 912;

  /** An agent of the organization's, whose key is for HERE alone, and how its owner starts it. */
  async function theirs() {
    await world();
    for (const [id, name] of [
      [HERE, "here"],
      [ELSEWHERE, "elsewhere"],
    ] as const)
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) " +
            "VALUES (?1, ?2, ?3, ?3, 0, 'ready', 0)",
        )
        .bind(id, ACCOUNTS.org, name)
        .run();
    const row = await env.directory
      .prepare("SELECT login FROM accounts WHERE id = ?")
      .bind(ACCOUNTS.org)
      .first<{ login: string }>();
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(ACCOUNTS.org)),
      async (_instance, state) => state.storage.put("keptIn", HERE),
    );
    const may = { status: 200, body: { may: true, private: false } };
    for (const id of [HERE, ELSEWHERE])
      await runInDurableObject(
        env.RepoDomain.getByName("r" + String(id)),
        async (_instance, state) =>
          state.storage.put(
            "answers:POST /codespaces/may-write",
            Array.from({ length: 9 }, () => may),
          ),
      );
    const made = await call("org", await seal("person"), "POST", "/agents", {
      name: "tide",
      displayName: null,
      budget: null,
      given: { role: "write", repos: [HERE] },
    });
    expect(made.status, made.text).toBe(201);
    const id = Number(field(field(made.body, "agent"), "accountId"));
    const start = async (
      repo: string | null | undefined,
      writes: { first: number[]; several: boolean },
      runner: string | null = "githost",
    ) => {
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
        async (_instance, state) => state.storage.put("writes", writes),
      );
      const response = await env.AccountDomain.getByName(
        "a" + String(id),
      ).fetch("https://auth/session", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await seal("person")) },
        body: JSON.stringify({
          goal:
            repo === undefined
              ? null
              : repo === null
                ? { text: "Say who you are" }
                : { repo: `${String(row?.login)}/${repo}`, number: 1 },
          message: null,
          runner,
          fresh: false,
          resume: false,
        }),
      });
      const text = await response.text();
      return { body: JSON.parse(text) as unknown, text };
    };
    return { start, id, login: String(row?.login) };
  }
  const none = { first: [], several: false };

  it("starts an agent whose goal is there, and says which repository to choose for one whose goal isn't", async () => {
    const { start, login } = await theirs();
    const refused = await start("elsewhere", none);
    expect(field(refused.body, "id"), refused.text).toBe(null);
    expect(refused.text).toContain(
      `ANTHROPIC_API_KEY isn't for ${login}/elsewhere`,
    );
    const begun = await start("here", none);
    expect(field(begun.body, "id"), begun.text).toEqual(expect.any(String));
  });

  it("goes on being for an agent whose goal there was called done, in that turn and for a question after it", async () => {
    const { start, id } = await theirs();
    const both = { first: [HERE, ELSEWHERE], several: true };
    const goals = async (path: string, method: string, body: object) => {
      const response = await env.AccountDomain.getByName(
        "a" + String(id),
      ).fetch("https://auth" + path, {
        method,
        headers: { Authorization: "Bearer " + (await seal("person")) },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      expect([200, 201], text).toContain(response.status);
    };
    const done = () =>
      goals("/goal/calls", "POST", { verdict: "done", reason: "It's all in." });
    /** What auth says of it as each of its calls to Claude is decided. */
    const says = async () =>
      (await call("org", await container(id), "POST", "/runner/start-secrets"))
        .body;

    const begun = await start("here", both);
    expect(field(begun.body, "id"), begun.text).toEqual(expect.any(String));
    const at = field(await says(), "worksFor");
    expect(at).toMatch(/\/here$/);
    await done();
    expect(await says()).toMatchObject({ repo: null, worksFor: at });

    // Its session over, a start with no goal still finds it at work there.
    await runInDurableObject(
      env.AccountDomain.getByName("a" + String(id)),
      (_instance, state) =>
        state.storage.sql.exec(
          "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since",
        ),
    );
    const asked = await start(undefined, both);
    expect(field(asked.body, "id"), asked.text).toEqual(expect.any(String));
    // Given another goal, it works by that one.
    await goals("/goal", "PUT", {
      goal: { sentence: "Say who you are", body: "", issue: null },
    });
    expect(await says()).toMatchObject({ worksFor: null });
  });

  it("starts one with no goal in a repository where that's the only one it may write in", async () => {
    const { start } = await theirs();
    const several = await start(null, {
      first: [HERE, ELSEWHERE],
      several: true,
    });
    expect(field(several.body, "id"), several.text).toBe(null);
    expect(several.text).toContain("this agent has no goal in a repository");
    const only = await start(null, { first: [HERE], several: false });
    expect(field(only.body, "id"), only.text).toEqual(expect.any(String));
  });

  it("is said to be for some repositories, before a start finds out which", async () => {
    await theirs();
    const here = await call(
      "org",
      await seal("person"),
      "GET",
      "/claude?agent=new",
    );
    expect(field(here.body, "credential")).toEqual({
      state: "kept",
      secret: "ANTHROPIC_API_KEY",
      byRepo: true,
    });
  });
});
