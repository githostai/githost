// A container start's codespace secrets at api (src/runner/secrets-ops.ts): the agent, its person and its
// repository come from auth alone, on the engine's claim for that container; each level's keys object is
// asked on api's own `codespaces-start` claim; the nearer level's name wins; a secret with a place carries
// no box. What each keys object answers is repo's (apps/repo/src/codespaces).
import { beforeEach, describe, expect, it } from "vitest";
import {
  claimAt,
  engineClaim,
  fakeWorld,
  runnerSeal,
  type Answer,
  type Sent,
} from "./fakes.ts";
import { call } from "./http.ts";

const OWNER = 9;
const AGENT = 2 ** 40 + 77;
/** The engine's claims, for the agent's container and for a person's codespace, and the seal auth answers the second with: made for each test, as each lasts a minute. */
let CLAIM = "";
let MACHINE = "";
let SEAL = "";
beforeEach(async () => {
  CLAIM = "Bearer " + (await engineClaim("container", AGENT));
  MACHINE = "Bearer " + (await engineClaim("codespace-machine", 101));
  SEAL = await runnerSeal("runner-c", 101);
});
const PATH = "/api/runner/secrets";
const HEADERS = { "x-githost-owner": String(OWNER) };
const PLACE = {
  hosts: ["registry.npmjs.org"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: null,
};

interface Start {
  readonly repo: string | null;
  readonly remoteControl?: boolean;
  /** Whether R's Repo says the agent may write it (default yes). */
  readonly mayWrite?: boolean;
  /** Whether that Repo is private (default not). */
  readonly private?: boolean;
}

/** auth at the owner: the agent's start, as POST /runner/start-secrets answers it, on the claim alone. */
const account =
  (start: Start) =>
  (s: Sent): Answer | undefined => {
    if (s.path !== "/runner/start-secrets") return undefined;
    if (s.authorization !== CLAIM)
      return { status: 401, body: { type: "claims-invalid", message: "No" } };
    return {
      status: 200,
      body: {
        agentId: AGENT,
        ownerId: OWNER,
        personId: 101,
        chain: [101],
        repo: start.repo,
        remoteControl: start.remoteControl ?? false,
        zone: "Asia/Kathmandu",
        remoteControlBy: start.remoteControl === true ? 101 : null,
      },
    };
  };

/** What a held-back secret's stand-in looks like. */
const SHAPE = { prefix: "npm_", length: 40, alphabet: "base62" };

/** What a level is asked for a start or a use, apart from what's chosen beyond a goal's repository. */
const ofLevel = (s: Sent): boolean =>
  s.to === "keys" &&
  s.path.startsWith("/codespaces/") &&
  s.path !== "/codespaces/chosen";

/** No saved keys: neither its home nor a keys object has one for it. */
const noKeys = (s: Sent): Answer | undefined =>
  s.path === "/reach/agent-keys/" + String(AGENT)
    ? {
        status: 200,
        body: { repoIds: [], more: false, accountIds: [], below: false },
      }
    : s.path.startsWith("/held")
      ? { status: 200, body: { keys: [], more: false, left: [] } }
      : undefined;

/** The agent's home: nowhere it may write, unless a test says. */
const nowhere = (s: Sent): Answer | undefined =>
  s.path.startsWith("/views/writes")
    ? { status: 200, body: { among: [], first: [], several: false } }
    : noKeys(s);

const secret = (name: string, box: string | null, place: unknown = null) => ({
  name,
  box,
  place,
  shape: place === null ? null : SHAPE,
  updatedAt: 1,
});

/** Each level's object: the repository's (r501), its org's (a1, acceptance), the person's (a101). */
function keys(s: Sent): Answer | undefined {
  // Nothing chosen for the agent beyond its goal's repository.
  if (s.path === "/codespaces/chosen")
    return { status: 200, body: { secrets: [] } };
  if (s.path === "/codespaces/use")
    return {
      status: 200,
      body:
        s.name === "r501"
          ? { may: true, box: "b1.held", place: PLACE }
          : { may: false, message: "MINE isn't held back anymore" },
    };
  if (s.path !== "/codespaces/start") return noKeys(s);
  const by: Record<string, unknown[]> = {
    r501: [secret("SHARED", "b1.repo"), secret("NPM_TOKEN", null, PLACE)],
    a1: [secret("SHARED", "b1.org"), secret("ORG_ONLY", "b1.org-only")],
    a101: [
      secret("SHARED", "b1.user"),
      secret("ORG_ONLY", "b1.user-org"),
      secret("MINE", "b1.mine"),
    ],
  };
  const secrets = by[s.name];
  return secrets === undefined
    ? { status: 404, body: { message: "none" } }
    : { status: 200, body: { secrets } };
}

/** R's Repo: whether the agent may write it, as it stands (POST /codespaces/may-write). */
const repo =
  (start: Start) =>
  (s: Sent): Answer | undefined =>
    s.path === "/codespaces/may-write"
      ? {
          status: 200,
          body:
            start.mayWrite === false
              ? { may: false }
              : { may: true, private: start.private ?? false },
        }
      : undefined;

const world = (start: Start) =>
  fakeWorld({
    account: account(start),
    keys,
    tenant: nowhere,
    repo: repo(start),
  });

const CODESPACE = "runner-c";

/** auth at the person of the codespace: where it is, and whether the organization's may go in. */
const codespaceWorld = (start: unknown, given = true, mayWrite = true) =>
  fakeWorld({
    account: (s) =>
      s.authorization !== MACHINE
        ? { status: 401, body: { type: "claims-invalid", message: "No" } }
        : s.path === "/codespaces/start-secrets"
          ? { status: 200, body: { start } }
          : s.path === "/codespaces/org-secrets"
            ? { status: 200, body: { given } }
            : undefined,
    keys,
    repo: repo({ repo: null, mayWrite }),
  });
const own = () => ({
  auth: MACHINE,
  headers: { "x-githost-owner": "101", "x-githost-codespace": CODESPACE },
});
const namesOf = (body: unknown): unknown =>
  (Reflect.get(Object(body), "secrets") as { name: string }[]).map(
    (s) => s.name,
  );

describe("a person's own codespace's secrets", () => {
  it("are theirs, whichever agents they're for, with its repository's and organization's, which is kept first", async () => {
    const w = codespaceWorld({ personId: 101, repoId: 501 });
    const r = await call(w, "POST", PATH, own());
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(namesOf(r.body)).toEqual([
      "MINE",
      "NPM_TOKEN",
      "ORG_ONLY",
      "SHARED",
    ]);
    const asked = w.sent.filter(ofLevel);
    expect(asked.map((s) => [s.name, s.body])).toEqual(
      ["r501", "a1", "a101"].map((name) => [
        name,
        { repoId: 501, private: false, person: true },
      ]),
    );
    expect(
      w.sent.find((s) => s.path === "/codespaces/may-write")?.body,
    ).toEqual({ ownerId: null, chain: [] });
    expect(
      w.sent.find((s) => s.path === "/codespaces/org-secrets")?.body,
    ).toEqual({ codespace: CODESPACE, names: ["ORG_ONLY"] });
    expect(w.subrequests()).toBe(7);
  });

  it("never have what Claude Code signs in with, whatever level keeps it", async () => {
    const claude = [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ];
    const w = fakeWorld({
      account: () => ({
        status: 200,
        body: { start: { personId: 101, repoId: null } },
      }),
      keys: () => ({
        status: 200,
        body: {
          secrets: [
            ...claude.map((n) => secret(n, "b1.x")),
            secret("CLAUDE_CODE_OAUTH_TOKEN", null, PLACE),
            secret("MINE", "b1.mine"),
          ],
        },
      }),
    });
    const r = await call(w, "POST", PATH, own());
    expect(namesOf(r.body)).toEqual(["MINE"]);
  });

  it("are only the person's where they may not write the repository, and none once their access to it ended", async () => {
    const reader = codespaceWorld({ personId: 101, repoId: 501 }, true, false);
    await call(reader, "POST", PATH, own());
    expect(reader.sent.filter(ofLevel).map((s) => s.name)).toEqual(["a101"]);
    const ended = codespaceWorld(null);
    const none = await call(ended, "POST", PATH, own());
    expect(none.body).toMatchObject({ secrets: [] });
    expect(ended.sent.filter(ofLevel)).toEqual([]);
    // Ended while the levels were asked: auth keeps no organization's secret as given, so nothing is.
    const meanwhile = codespaceWorld({ personId: 101, repoId: 501 }, false);
    expect((await call(meanwhile, "POST", PATH, own())).body).toMatchObject({
      secrets: [],
    });
  });

  it("are used at the key door while they still apply to it", async () => {
    const w = codespaceWorld({ personId: 101, repoId: 501 });
    const use = (from: typeof w) =>
      call(from, "POST", PATH + "/use", {
        ...own(),
        body: { secret: "r501:NPM_TOKEN" },
      });
    expect((await use(w)).body).toMatchObject({ may: true, box: "b1.held" });
    expect(w.subrequests()).toBe(4);
    expect((await use(codespaceWorld(null))).body).toMatchObject({
      may: false,
    });
  });
});

describe("an agent's secrets in a person's own codespace", () => {
  const SESSION = "s-1";
  /** auth at the codespace's person, its queue, and whether the agent may write its goal's repository. */
  const there = (
    start: Partial<Record<string, unknown>> | null,
    {
      given = true,
      mayWrite = true,
      known = true,
      held = keys,
      home = nowhere,
    } = {},
  ) =>
    fakeWorld({
      account: (s) =>
        s.authorization !== MACHINE
          ? undefined
          : s.path === "/codespaces/machine"
            ? {
                status: 200,
                body: { seal: SEAL, runner: CODESPACE, ownerId: 101 },
              }
            : s.path === "/codespaces/agent-secrets"
              ? {
                  status: 200,
                  body: {
                    start:
                      start === null
                        ? null
                        : {
                            agentId: AGENT,
                            ownerId: 101,
                            personId: 101,
                            chain: [101],
                            repo: "acceptance/pin",
                            remoteControl: false,
                            zone: "Asia/Kathmandu",
                            remoteControlBy: null,
                            repoOwnerId: 1,
                            ...start,
                          },
                  },
                }
              : s.path === "/codespaces/org-secrets"
                ? { status: 200, body: { given } }
                : undefined,
      runnerQueue: () =>
        known
          ? { status: 200, body: { agentId: AGENT } }
          : { status: 404, body: { message: "none" } },
      keys: held,
      tenant: home,
      repo: repo({ repo: null, mayWrite }),
    });
  const ask = (w: ReturnType<typeof there>, session: unknown = SESSION) =>
    call(w, "POST", PATH, { ...own(), body: { session } });

  it("are what its own container would start with, a held-back one with its stand-in's id and no box", async () => {
    const w = there({});
    const r = await ask(w);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(namesOf(r.body)).toEqual([
      "MINE",
      "NPM_TOKEN",
      "ORG_ONLY",
      "SHARED",
    ]);
    expect(r.body).toMatchObject({ left: [] });
    expect(
      (r.body as { secrets: { name: string }[] }).secrets.find(
        (s) => s.name === "NPM_TOKEN",
      ),
    ).toMatchObject({ box: null, standIn: { secret: "r501:NPM_TOKEN" } });
    // Asked as that agent, by the same query as its container's start.
    expect(w.sent.filter(ofLevel).map((s) => [s.name, s.body])).toEqual(
      ["r501", "a1", "a101"].map((name) => [
        name,
        { repoId: 501, private: false, agentId: AGENT },
      ]),
    );
    const own = await call(world({ repo: "acceptance/pin" }), "POST", PATH, {
      auth: CLAIM,
      headers: HEADERS,
    });
    expect(namesOf(own.body)).toEqual([
      "MINE",
      "NPM_TOKEN",
      "ORG_ONLY",
      "SHARED",
    ]);
    expect(
      w.sent.find((s) => s.path === "/codespaces/agent-secrets")?.body,
    ).toEqual({ codespace: CODESPACE, agentId: AGENT, session: SESSION });
    expect(
      w.sent.find((s) => s.path === "/codespaces/org-secrets")?.body,
    ).toEqual({ codespace: CODESPACE, names: ["ORG_ONLY"] });
    // Its saved keys too: its home for where it was given one, and its repository's organization's.
    expect(w.subrequests()).toBe(12);
  });

  it("have none of a repository's or an organization's but the codespace's repository's owner's, and name them", async () => {
    for (const repoOwnerId of [2, null]) {
      const w = there({ repoOwnerId });
      const r = await ask(w);
      expect(namesOf(r.body)).toEqual(["MINE"]);
      expect(r.body).toMatchObject({
        left: [
          { name: "NPM_TOKEN", why: "other-owner" },
          { name: "ORG_ONLY", why: "other-owner" },
          { name: "SHARED", why: "other-owner" },
        ],
      });
      expect(w.sent.some((s) => s.path === "/codespaces/org-secrets")).toBe(
        false,
      );
    }
  });

  it("have those of a repository their person owns in any codespace of theirs", async () => {
    // acceptance/pin's owner (1) as the person, in a codespace on somebody else's repository.
    const w = there({ personId: 1, repoOwnerId: 2 });
    const r = await ask(w);
    expect(namesOf(r.body)).toContain("SHARED");
    expect(namesOf(r.body)).toContain("NPM_TOKEN");
    expect(r.body).toMatchObject({ left: [] });
  });

  it("have only its person's where it may not write its repository, and never what Claude Code signs in with", async () => {
    const reader = there({}, { mayWrite: false });
    await ask(reader);
    expect(reader.sent.filter(ofLevel).map((s) => s.name)).toEqual(["a101"]);
    const claude = there(
      { repo: null },
      {
        held: (s) =>
          s.path !== "/codespaces/start"
            ? keys(s)
            : {
                status: 200,
                body: {
                  secrets: [
                    secret("CLAUDE_CODE_OAUTH_TOKEN", "b1.x"),
                    secret("MINE", "b1.mine"),
                  ],
                },
              },
      },
    );
    expect(namesOf((await ask(claude)).body)).toEqual(["MINE"]);
  });

  it("name with no goal what one there would bring: a held-back one too, and not another owner's (githost#755)", async () => {
    const home = (s: Sent): Answer | undefined =>
      s.path.startsWith("/views/writes")
        ? { status: 200, body: { among: [], first: [501], several: true } }
        : noKeys(s);
    const r = await ask(there({ repo: null }, { home }));
    expect(r.body).toMatchObject({
      left: ["SHARED", "NPM_TOKEN", "ORG_ONLY"].map((name) => ({
        name,
        why: "goal",
        repo: "acceptance/pin",
      })),
    });
    const other = await ask(there({ repo: null, repoOwnerId: 2 }, { home }));
    expect(other.body).toMatchObject({ left: [] });
  });

  it("asks each use of a held-back one about that session, never the codespace's person", async () => {
    const use = (w: ReturnType<typeof world>, body: object) =>
      call(w, "POST", PATH + "/use", {
        ...own(),
        body: { secret: "r501:NPM_TOKEN", session: SESSION, ...body },
      });
    const w = there({});
    const r = await use(w, {});
    expect(r.body).toEqual({ may: true, box: "b1.held", place: PLACE });
    expect(w.sent.filter(ofLevel).map((s) => [s.name, s.body])).toEqual([
      [
        "r501",
        { repoId: 501, private: false, agentId: AGENT, name: "NPM_TOKEN" },
      ],
    ]);
    expect(
      w.sent.find((s) => s.path === "/codespaces/agent-secrets")?.body,
    ).toEqual({ codespace: CODESPACE, agentId: AGENT, session: SESSION });
    expect(w.sent.some((s) => s.path === "/codespaces/start-secrets")).toBe(
      false,
    );

    // Not once auth gives the session none, nor of another owner's repository, nor what Claude signs in with.
    for (const [refused, body] of [
      [there(null), {}],
      [there({ repoOwnerId: 2 }), {}],
      [there({}), { secret: "a101:CLAUDE_CODE_OAUTH_TOKEN" }],
    ] as const) {
      expect((await use(refused, body)).body).toMatchObject({ may: false });
      expect(refused.sent.filter(ofLevel)).toEqual([]);
    }
    expect((await use(there({}), { session: 7 })).status).toBe(400);
    const container = await call(
      world({ repo: "acceptance/pin" }),
      "POST",
      PATH + "/use",
      {
        auth: CLAIM,
        headers: HEADERS,
        body: { secret: "r501:NPM_TOKEN", session: SESSION },
      },
    );
    expect(container.status).toBe(400);
  });

  it("are refused, and no keys object asked, for a session that isn't there or that auth gives none", async () => {
    for (const [w, status] of [
      [there(null), 409],
      [there({}, { known: false }), 404],
    ] as const) {
      expect((await ask(w)).status).toBe(status);
      expect(w.sent.filter(ofLevel)).toEqual([]);
    }
    expect((await ask(there({}), 7)).status).toBe(400);
  });
});

describe("a container start's codespace secrets", () => {
  it("are each level's, the repository's over the org's over the person's, a name once, on api's own claim", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toEqual({
      secrets: [
        {
          name: "MINE",
          level: "user",
          scope: "a101",
          box: "b1.mine",
          standIn: null,
        },
        {
          name: "NPM_TOKEN",
          level: "repository",
          scope: "r501",
          box: null,
          standIn: {
            secret: "r501:NPM_TOKEN",
            where: PLACE,
            shape: SHAPE,
          },
        },
        {
          name: "ORG_ONLY",
          level: "organization",
          scope: "a1",
          box: "b1.org-only",
          standIn: null,
        },
        {
          name: "SHARED",
          level: "repository",
          scope: "r501",
          box: "b1.repo",
          standIn: null,
        },
      ],
      keys: [],
      repoId: 501,
      left: [],
      more: false,
      remoteControl: false,
      zone: "Asia/Kathmandu",
    });
    const asked = w.sent.filter(ofLevel);
    expect(asked.map((s) => [s.name, s.method, s.path, s.body])).toEqual(
      ["r501", "a1", "a101"].map((name) => [
        name,
        "POST",
        "/codespaces/start",
        { repoId: 501, private: false, agentId: AGENT },
      ]),
    );
    for (const s of asked) {
      expect(s.authorization).not.toBe(CLAIM);
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "codespaces-start",
        acting: "for",
      });
    }
    const may = w.sent.filter((s) => s.path === "/codespaces/may-write");
    expect(may.map((s) => s.body)).toEqual([{ ownerId: OWNER, chain: [101] }]);
    expect(await claimAt(may[0]!, "repo")).toEqual({
      iss: "api",
      purpose: "codespaces-start",
      acting: "for",
    });
    // auth (1), the directory (1), R's Repo (1), its home for what's chosen (1) and for its saved keys (1), three
    // keys objects, and its organization's for those.
    expect(w.subrequests()).toBe(9);
  });

  it("says its repository is private, for an organization's secrets for those", async () => {
    const w = world({ repo: "acceptance/pin", private: true });
    await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(w.sent.find((s) => ofLevel(s) && s.name === "a1")?.body).toEqual({
      repoId: 501,
      private: true,
      agentId: AGENT,
    });
  });

  it("asks only the person's for a goal with no repository, and says Remote Control as auth read it", async () => {
    const w = world({ repo: null, remoteControl: true });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    expect(w.sent.filter(ofLevel).map((s) => s.name)).toEqual(["a101"]);
    expect(w.sent.find(ofLevel)?.body).toEqual({
      repoId: null,
      private: false,
      agentId: AGENT,
    });
    expect(r.body).toMatchObject({ remoteControl: true });
  });

  it("gives a goal at a repository the agent may not write neither its secrets nor its org's", async () => {
    const w = world({ repo: "acceptance/pin", mayWrite: false });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    const asked = w.sent.filter(ofLevel);
    expect(asked.map((s) => s.name)).toEqual(["a101"]);
    expect(asked[0]?.body).toEqual({
      repoId: null,
      private: false,
      agentId: AGENT,
    });
    expect(r.body).toMatchObject({
      secrets: [
        { name: "MINE", level: "user" },
        { name: "ORG_ONLY", level: "user" },
        { name: "SHARED", level: "user" },
      ],
    });
  });

  it("asks no organization for a person's repository, nor any level for one that isn't there", async () => {
    const w = world({ repo: "nobody/nothing" });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    expect(w.sent.filter(ofLevel).map((s) => s.name)).toEqual(["a101"]);
  });

  it("is refused before any keys object for anyone but the engine's claim at an owner", async () => {
    const w = world({ repo: "acceptance/pin" });
    const person = "Bearer " + w.accounts.person.token;
    for (const sent of [
      { auth: person, headers: HEADERS },
      { auth: CLAIM },
      { auth: CLAIM, headers: { "x-githost-owner": "9e3" } },
    ])
      expect((await call(w, "POST", PATH, sent)).status).toBe(404);
    // A claim auth doesn't take: refused, and its address charged, but never a keys object asked.
    const forged = await call(w, "POST", PATH, {
      auth: "Bearer v2.forged.signature",
      headers: HEADERS,
    });
    expect(forged.status).toBe(401);
    expect(w.sent.filter(ofLevel)).toEqual([]);
  });
});

describe("a held-back secret's use at the key door", () => {
  const USE = "/api/runner/secrets/use";

  it("asks the one level the stand-in names, by the start's own rule: 4 calls", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body).toEqual({ may: true, box: "b1.held", place: PLACE });
    const asked = w.sent.filter(ofLevel);
    expect(asked.map((s) => [s.name, s.path, s.body])).toEqual([
      [
        "r501",
        "/codespaces/use",
        { repoId: 501, private: false, agentId: AGENT, name: "NPM_TOKEN" },
      ],
    ]);
    // auth (1), the directory (1), R's Repo (1), the one keys object.
    expect(w.subrequests()).toBe(4);
  });

  it("refuses a level the start no longer reads, without asking it", async () => {
    const w = world({ repo: "acceptance/pin", mayWrite: false });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ may: false });
    expect(w.sent.filter(ofLevel)).toEqual([]);
  });

  it("judges a shadowed level by that level's own rule, and refuses anyone else's unasked", async () => {
    // The start put the repository's NPM_TOKEN in the machine. An id the machine writes itself gets only what
    // already applies to this agent: the person's same-named secret is asked of the person's level, as a start
    // asks it (the agent's own id, so a deselected agent is refused there)...
    const w = world({ repo: "acceptance/pin" });
    const use = (secret: string) =>
      call(w, "POST", USE, {
        auth: CLAIM,
        headers: HEADERS,
        body: { secret },
      });
    await use("a101:NPM_TOKEN");
    const asked = () => w.sent.filter(ofLevel);
    expect(asked().map((s) => [s.name, s.path, s.body])).toEqual([
      [
        "a101",
        "/codespaces/use",
        { repoId: 501, private: false, agentId: AGENT, name: "NPM_TOKEN" },
      ],
    ]);
    // ...and another repository's, another person's or another organization's is never asked for at all.
    for (const secret of ["r502:NPM_TOKEN", "a102:NPM_TOKEN", "a2:NPM_TOKEN"])
      expect((await use(secret)).body).toMatchObject({ may: false });
    expect(asked()).toHaveLength(1);
  });

  it("passes a level's refusal on, in its words, and refuses an id of no known form", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "a101:MINE" },
    });
    expect(r.body).toEqual({
      may: false,
      message: "MINE isn't held back anymore",
    });
    const bad = await call(w, "POST", USE, {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r12.7" },
    });
    expect(bad.body).toMatchObject({ may: false });
  });

  it("answers only the engine's claim for that container", async () => {
    const w = world({ repo: "acceptance/pin" });
    const r = await call(w, "POST", USE, {
      auth: "Bearer someone-else",
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(r.status).not.toBe(200);
  });
});

describe("an agent's secrets beyond its goal's repository (githost#755)", () => {
  /** Two repositories of the fake directory's: acceptance/pin (its organization is a1) and one more. */
  const PIN = 501;
  const OTHER = 502;
  interface There {
    readonly repo?: string | null;
    readonly chosen?: readonly {
      name: string;
      byName: boolean;
      repoIds: readonly number[];
      more?: boolean;
    }[];
    /** Where its home says it may write, and which repositories say so themselves. */
    readonly home?: readonly number[];
    readonly several?: boolean;
    readonly yes?: readonly number[];
  }
  const started = (t: There) =>
    fakeWorld({
      account: account({ repo: t.repo ?? null }),
      keys: (s) => {
        if (s.path === "/codespaces/chosen")
          return {
            status: 200,
            body: {
              secrets: (t.chosen ?? []).map((c) => ({ more: false, ...c })),
            },
          };
        if (s.path === "/codespaces/start" && s.name === "a101") {
          const { repoId, alsoIn = [] } = s.body as {
            repoId: number | null;
            alsoIn?: number[];
          };
          const where = [repoId, ...alsoIn];
          return {
            status: 200,
            body: {
              secrets: (t.chosen ?? [])
                .filter((c) => c.repoIds.some((id) => where.includes(id)))
                .map((c) => secret(c.name, "b1." + c.name)),
            },
          };
        }
        return keys(s) ?? { status: 200, body: { secrets: [] } };
      },
      tenant: (s) => {
        if (!s.path.startsWith("/views/writes")) return noKeys(s);
        const among = new URL(
          "https://t" + decodeURIComponent(s.path),
        ).searchParams
          .get("among")
          ?.split(",")
          .map(Number);
        const home = t.home ?? [];
        return {
          status: 200,
          body: {
            among: home.filter((id) => among?.includes(id) === true),
            first: home.slice(0, 5),
            several: t.several ?? false,
          },
        };
      },
      repo: (s) =>
        s.path === "/codespaces/may-write"
          ? {
              status: 200,
              body: (t.yes ?? t.home ?? []).includes(
                Number(s.name.replace(/\D/g, "")),
              )
                ? { may: true, private: false }
                : { may: false },
            }
          : undefined,
    });
  const ask = async (t: There) => {
    const w = started(t);
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return {
      w,
      names: namesOf(r.body),
      left: Reflect.get(Object(r.body), "left") as unknown,
    };
  };
  const MINE = { name: "MINE", byName: true, repoIds: [OTHER] };

  it("has the one its person chose for it, with no goal and with one elsewhere", async () => {
    const none = await ask({ chosen: [MINE], home: [PIN, OTHER] });
    expect(none.names).toEqual(["MINE"]);
    const elsewhere = await ask({
      repo: "acceptance/pin",
      chosen: [MINE],
      home: [PIN, OTHER],
    });
    expect(elsewhere.names).toContain("MINE");
    expect(elsewhere.names).toContain("SHARED");
    // With a goal, the others' secrets aren't listed.
    expect(elsewhere.left).toEqual([]);
  });

  it("asks only its person's level about the other repositories, at a start and at each use", async () => {
    const t = { repo: "acceptance/pin", chosen: [MINE], home: [PIN, OTHER] };
    const { w } = await ask(t);
    for (const scope of ["r501", "a1"])
      await call(w, "POST", PATH + "/use", {
        auth: CLAIM,
        headers: HEADERS,
        body: { secret: scope + ":NPM_TOKEN" },
      });
    const asked = w.sent.filter(ofLevel);
    expect(asked.map((s) => [s.name, s.path])).toEqual([
      ["r501", "/codespaces/start"],
      ["a1", "/codespaces/start"],
      ["a101", "/codespaces/start"],
      ["r501", "/codespaces/use"],
      ["a1", "/codespaces/use"],
    ]);
    // An organization's secret chosen for the other repository isn't for work in this one.
    expect(
      asked.filter((s) => "alsoIn" in Object(s.body)).map((s) => s.name),
    ).toEqual(["a101"]);
  });

  it("isn't given one on its home's word, but on the repository's", async () => {
    const r = await ask({ chosen: [MINE], home: [OTHER], yes: [] });
    expect(r.names).toEqual([]);
    expect(r.left).toEqual([{ name: "MINE", why: "no-write" }]);
  });

  it("has its one repository's and organization's with no goal, and none of several's, named with where", async () => {
    const one = await ask({ home: [PIN] });
    expect(one.names).toEqual(["NPM_TOKEN", "ORG_ONLY", "SHARED"]);
    expect(one.left).toEqual([]);
    for (const t of [{ home: [PIN], several: true }]) {
      const r = await ask(t);
      expect(r.names).toEqual([]);
      expect(r.left).toEqual(
        ["SHARED", "NPM_TOKEN", "ORG_ONLY"].map((name) => ({
          name,
          why: "goal",
          repo: "acceptance/pin",
        })),
      );
    }
  });

  it("hears of one chosen for it by name that it can't have, and of nothing its person chose for all", async () => {
    const r = await ask({
      chosen: [
        { name: "NOWHERE", byName: true, repoIds: [] },
        { name: "ALL", byName: false, repoIds: [777] },
        { name: "MANY", byName: true, repoIds: [777], more: true },
      ],
    });
    expect(r.names).toEqual([]);
    expect(r.left).toEqual([
      { name: "NOWHERE", why: "no-repository" },
      { name: "MANY", why: "not-asked" },
    ]);
  });

  it("asks at most eight repositories, those that settle the most first, and names what's left", async () => {
    const home = Array.from({ length: 12 }, (_, i) => 700 + i);
    const r = await ask({
      repo: "acceptance/pin",
      chosen: [
        ...home.map((id) => ({
          name: "S" + String(id),
          byName: true,
          repoIds: [id],
        })),
        { name: "TWO", byName: true, repoIds: [711] },
      ],
      home,
      yes: [PIN, ...home],
    });
    const asked = r.w.sent.filter((s) => s.path === "/codespaces/may-write");
    // The goal's repository, and eight.
    expect(asked).toHaveLength(9);
    expect(r.names).toContain("S711");
    expect(r.names).toContain("TWO");
    expect(r.left).toEqual(
      [707, 708, 709, 710].map((id) => ({
        name: "S" + String(id),
        why: "not-asked",
      })),
    );
  });

  it("uses a held-back one at the key door by the same rule", async () => {
    const use = async (t: There) => {
      const w = started(t);
      const r = await call(w, "POST", PATH + "/use", {
        auth: CLAIM,
        headers: HEADERS,
        body: { secret: "a101:MINE" },
      });
      return { r, w };
    };
    const { w } = await use({ chosen: [MINE], home: [OTHER] });
    expect(
      w.sent.find((s) => s.path === "/codespaces/use")?.body,
    ).toMatchObject({ name: "MINE", alsoIn: [OTHER], agentId: AGENT });
    expect(w.sent.find((s) => s.path === "/codespaces/chosen")?.body).toEqual({
      agentId: AGENT,
      repoId: null,
      name: "MINE",
    });
    // A goal's repository's own needs nothing more than before.
    const own = started({ repo: "acceptance/pin", home: [PIN] });
    await call(own, "POST", PATH + "/use", {
      auth: CLAIM,
      headers: HEADERS,
      body: { secret: "r501:NPM_TOKEN" },
    });
    expect(own.subrequests()).toBe(4);
  });
});

describe("an agent's saved keys at its start (githost#757)", () => {
  const SESSION = "s-1";
  const PIN = 501;
  interface Given {
    /** Its goal's repository; null: none. */
    readonly repo?: string | null;
    readonly repoIds?: readonly number[];
    readonly accountIds?: readonly number[];
    /** By key: the nearer its last start said. A key left out says nothing of it. */
    readonly nearer?: Record<string, string | null>;
    /** The names of the keys each object says it has. */
    readonly held?: Readonly<Record<string, readonly string[]>>;
    readonly left?: Readonly<
      Record<
        string,
        readonly { readonly name: string; readonly repoId: number }[]
      >
    >;
    readonly several?: boolean;
    readonly more?: boolean;
    /** In a person's own codespace, on a repository of this owner's. */
    readonly there?: number | null;
  }
  const started = (g: Given) =>
    fakeWorld({
      account: (s) => {
        const start = {
          agentId: AGENT,
          ownerId: OWNER,
          personId: 101,
          chain: [101],
          repo: g.repo ?? null,
          remoteControl: false,
          zone: "Asia/Kathmandu",
          remoteControlBy: null,
        };
        if (s.path === "/runner/start-secrets")
          return { status: 200, body: start };
        if (s.path === "/codespaces/machine")
          return {
            status: 200,
            body: { seal: SEAL, runner: CODESPACE, ownerId: 101 },
          };
        if (s.path === "/codespaces/agent-secrets")
          return {
            status: 200,
            body: { start: { ...start, repoOwnerId: g.there } },
          };
        return undefined;
      },
      runnerQueue: () => ({ status: 200, body: { agentId: AGENT } }),
      tenant: (s) =>
        s.path.startsWith("/views/writes")
          ? {
              status: 200,
              body: {
                among: [],
                first: g.several === true ? [PIN] : [],
                several: g.several === true,
              },
            }
          : s.path === "/reach/agent-keys/" + String(AGENT)
            ? {
                status: 200,
                body: {
                  repoIds: g.repoIds ?? [],
                  more: g.more ?? false,
                  accountIds: g.accountIds ?? [],
                  below: false,
                },
              }
            : undefined,
      repo: repo({ repo: null }),
      keys: (s) => {
        if (s.path.startsWith("/codespaces/"))
          return { status: 200, body: { secrets: [] } };
        if (s.path === "/use")
          return {
            status: 200,
            body: { answers: [{ may: false, message: "as judged there" }] },
          };
        return {
          status: 200,
          body: {
            keys: (g.held?.[s.name] ?? []).map((name, i) => ({
              key: s.name + "." + String(i + 1),
              name,
              shape: SHAPE,
              hosts: ["api.example.com"],
              nearer: g.nearer?.[s.name + "." + String(i + 1)],
            })),
            more: false,
            left: g.left?.[s.name] ?? [],
          },
        };
      },
    });
  const start = async (g: Given) => {
    const w = started(g);
    const r = await call(
      w,
      "POST",
      PATH,
      g.there === undefined
        ? { auth: CLAIM, headers: HEADERS }
        : { ...own(), body: { session: SESSION } },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { keys: got, ...rest } = r.body as {
      keys: { key: string; name: string }[];
      left: unknown;
      repoId: unknown;
    };
    return {
      w,
      keys: Object.fromEntries(got.map((k) => [k.name, k.key])),
      left: rest.left,
      repoId: rest.repoId,
    };
  };

  it("have each name once, the nearest's: its repository's, others', that organization's, its own, its person's", async () => {
    const r = await start({
      repo: "acceptance/pin",
      repoIds: [600, PIN],
      accountIds: [101, OWNER],
      held: {
        r501: ["A"],
        r600: ["A", "B"],
        a1: ["B", "C"],
        a9: ["C", "D"],
        a101: ["D", "E"],
      },
    });
    expect(r.keys).toEqual({
      A: "r501.1",
      B: "r600.2",
      C: "a1.2",
      D: "a9.2",
      E: "a101.2",
    });
    expect(r.repoId).toBe(PIN);
    expect(r.left).toEqual([]);
    const asked = r.w.sent.filter((s) => s.path.startsWith("/held"));
    expect(
      asked.find((s) => s.name === "a1")?.path,
      "an account is told where it works and whose it is",
    ).toBe("/held?repoId=501&homeId=9");
    for (const s of asked)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "key",
        acting: "for",
      });
  });

  it("tell an account which of its keys a nearer one replaced, only when that changed", async () => {
    const r = await start({
      repo: "acceptance/pin",
      accountIds: [101, OWNER],
      held: { a1: ["A", "B"], a9: ["C"], a101: ["A", "B", "C", "D"] },
      // As their last start said: A already, B nothing, C nothing, and D another that's gone.
      nearer: {
        "a9.1": null,
        "a101.1": "a1.1",
        "a101.2": null,
        "a101.4": "a1.9",
      },
    });
    expect(
      r.w.sent
        .filter((s) => s.path === "/nearer")
        .map((s) => [s.name, s.method, s.body]),
    ).toEqual([
      [
        "a101",
        "PUT",
        {
          keys: [
            { number: 2, nearer: "a1.2" },
            { number: 4, nearer: null },
          ],
        },
      ],
    ]);
  });

  it("with several repositories and no goal, name an organization's key for one of them, and where a goal brings it", async () => {
    const r = await start({
      several: true,
      accountIds: [101],
      held: { a101: ["MINE"] },
      left: {
        a1: [
          { name: "ORG_KEY", repoId: PIN },
          { name: "MINE", repoId: PIN },
        ],
      },
    });
    // The one it has under that name isn't said to be missing.
    expect(r.keys).toEqual({ MINE: "a101.1" });
    expect(r.repoId).toBe(null);
    expect(r.left).toEqual([
      { name: "ORG_KEY", why: "goal", repo: "acceptance/pin" },
    ]);
  });

  it("name what's past the most one start gets", async () => {
    const names = Array.from({ length: 34 }, (_, i) => "K" + String(i));
    const r = await start({ accountIds: [101], held: { a101: names } });
    expect(Object.keys(r.keys)).toHaveLength(32);
    expect(r.left).toEqual(
      ["K32", "K33"].map((name) => ({ name, why: "too-many" })),
    );
  });

  it("say so when a start doesn't look everywhere, and name a repository only where it may write", async () => {
    const other = [401, 402, 403, 404, 405, 406, 407, 408];
    const r = await start({
      several: true,
      repoIds: [...other, PIN],
      accountIds: [101],
      held: { a101: ["MINE"] },
    });
    expect(r.keys).toEqual({ MINE: "a101.1" });
    expect(r.left).toEqual([{ name: "acceptance/pin", why: "not-looked" }]);
    const far = await start({ repoIds: [...other, 409, 410], more: true });
    expect(far.left).toEqual([{ name: "", why: "not-looked" }]);
  });

  it("in a person's codespace are theirs and its repository's owner's, and others' are named", async () => {
    const given: Given = {
      repo: "acceptance/pin",
      repoIds: [PIN],
      accountIds: [101, OWNER],
      held: { r501: ["REPO"], a1: ["ORG"], a9: ["HOME"], a101: ["MINE"] },
    };
    const on = await start({ ...given, there: 1 });
    expect(Object.keys(on.keys).sort()).toEqual(["MINE", "ORG", "REPO"]);
    expect(on.left).toEqual([{ name: "HOME", why: "other-owner" }]);
    const off = await start({ ...given, there: 2 });
    expect(Object.keys(off.keys)).toEqual(["MINE"]);
    expect(off.left).toEqual(
      ["REPO", "ORG", "HOME"].map((name) => ({ name, why: "other-owner" })),
    );
  });

  it("are used there by the session's agent, asked about by who it is now and whose the key is", async () => {
    const use = async (g: Given, key: string) => {
      const w = started(g);
      const r = await call(w, "POST", "/api/runner/session-keys/use", {
        ...own(),
        body: {
          session: SESSION,
          repoId: PIN,
          // The question's own word on its home counts for nothing.
          use: { key, host: "api.example.com", homeId: 7 },
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      return { body: r.body, asked: w.sent.filter((s) => s.to === "keys"), w };
    };
    const on = await use({ there: 1 }, "a1.7");
    expect(on.body).toEqual({ may: false, message: "as judged there" });
    expect(on.asked.map((s) => [s.name, s.path, s.body])).toEqual([
      [
        "a1",
        "/use",
        {
          uses: [{ key: "a1.7", host: "api.example.com", homeId: 7 }],
          repoId: PIN,
          homeId: OWNER,
        },
      ],
    ]);
    expect(await claimAt(on.asked[0]!, "repo")).toEqual({
      iss: "api",
      purpose: "key",
      acting: "for",
    });
    expect((await use({ there: 1 }, "r501.7")).asked).toHaveLength(1);
    expect((await use({ there: 2 }, "a101.7")).asked).toHaveLength(1);
    // Another owner's, or no key's id, is asked of nobody.
    for (const key of ["a1.7", "r501.7", "a9.7", "a1:NAME", "a1.7@s-2"]) {
      const { body, asked } = await use({ there: 2 }, key);
      expect(body, key).toMatchObject({ may: false });
      expect(asked, key).toEqual([]);
    }
  });

  it("reach an agent at work by the rules of its next start: one key, where it's working", async () => {
    const ask = async (g: Given, body: Record<string, unknown>) => {
      const w = started(g);
      const r = await call(w, "POST", PATH + "/key", {
        ...(g.there === undefined ? { auth: CLAIM, headers: HEADERS } : own()),
        body: {
          repoId: PIN,
          instead: null,
          ...body,
          ...(g.there === undefined ? {} : { session: SESSION }),
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      const asked = w.sent.filter((s) => s.to === "keys");
      return { body: r.body, asked: asked.map((s) => [s.name, s.path]) };
    };
    const held = { a1: ["A", "B"], r501: ["C"], a9: ["D"] };
    const one = await ask({ held }, { key: "a1.2" });
    expect(one.body).toMatchObject({
      key: { key: "a1.2", name: "B", scope: "a1" },
      kept: false,
    });
    expect(one.asked).toEqual([["a1", "/held?repoId=501&homeId=9"]]);
    // Not the agent's, or no longer: nothing of it is said.
    expect((await ask({ held }, { key: "a1.3" })).body).toEqual({
      key: null,
      kept: false,
    });
    // The one it has under that name keeps it while it's the agent's still.
    expect(
      (await ask({ held }, { key: "a1.2", instead: "r501.1" })).body,
    ).toMatchObject({ kept: true });
    expect(
      (await ask({ held }, { key: "a1.2", instead: "a1.9" })).body,
    ).toMatchObject({ key: { key: "a1.2" }, kept: false });
    // In a person's codespace, only theirs and its repository's owner's, and others' objects aren't asked.
    expect((await ask({ held, there: 1 }, { key: "a1.2" })).body).toMatchObject(
      { key: { key: "a1.2" } },
    );
    const others = await ask({ held, there: 1 }, { key: "a9.1" });
    expect(others.body).toEqual({ key: null, kept: false });
    expect(others.asked).toEqual([]);
  });

  it("are a codespace's question only: an agent's own container asks on its own claim", async () => {
    const w = started({ there: 1 });
    const r = await call(w, "POST", "/api/runner/session-keys/use", {
      auth: CLAIM,
      headers: HEADERS,
      body: { session: SESSION, repoId: null, use: { key: "a1.7" } },
    });
    expect(r.status).toBe(404);
    expect(w.sent).toEqual([]);
  });
});
