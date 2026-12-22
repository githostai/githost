// A container start's codespace secrets at api (src/runner/secrets-ops.ts): the agent, its person and its
// repository come from auth alone, on the engine's claim for that container; each level's keys object is
// asked on api's own `codespaces-start` claim; the nearer level's name wins; a secret with a place carries
// no box. What each keys object answers is repo's (apps/repo/src/codespaces).
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const CLAIM = "Bearer v2.engine-claim.signature";
const OWNER = 9;
const AGENT = 2 ** 40 + 77;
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
        remoteControlBy: start.remoteControl === true ? 101 : null,
      },
    };
  };

/** What a held-back secret's stand-in looks like. */
const SHAPE = { prefix: "npm_", length: 40, alphabet: "base62" };

const secret = (name: string, box: string | null, place: unknown = null) => ({
  name,
  box,
  place,
  shape: place === null ? null : SHAPE,
  updatedAt: 1,
});

/** Each level's object: the repository's (r501), its org's (a1, acceptance), the person's (a101). */
function keys(s: Sent): Answer | undefined {
  if (s.path === "/codespaces/use")
    return {
      status: 200,
      body:
        s.name === "r501"
          ? { may: true, box: "b1.held", place: PLACE }
          : { may: false, message: "MINE isn't held back any more" },
    };
  if (s.path !== "/codespaces/start") return undefined;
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
  fakeWorld({ account: account(start), keys, repo: repo(start) });

const CODESPACE = "runner-c";

/** auth at the person of the codespace: where it is, and whether the organization's may go in. */
const codespaceWorld = (start: unknown, given = true, mayWrite = true) =>
  fakeWorld({
    account: (s) =>
      s.authorization !== CLAIM
        ? { status: 401, body: { type: "claims-invalid", message: "No" } }
        : s.path === "/codespaces/start-secrets"
          ? { status: 200, body: { start } }
          : s.path === "/codespaces/org-secrets"
            ? { status: 200, body: { given } }
            : undefined,
    keys,
    repo: repo({ repo: null, mayWrite }),
  });
const OWN = {
  auth: CLAIM,
  headers: { "x-githost-owner": "101", "x-githost-codespace": CODESPACE },
};
const namesOf = (body: unknown): unknown =>
  (Reflect.get(Object(body), "secrets") as { name: string }[]).map(
    (s) => s.name,
  );

describe("a person's own codespace's secrets", () => {
  it("are theirs, whichever agents they're for, with its repository's and organization's, which is kept first", async () => {
    const w = codespaceWorld({ personId: 101, repoId: 501 });
    const r = await call(w, "POST", PATH, OWN);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(namesOf(r.body)).toEqual([
      "MINE",
      "NPM_TOKEN",
      "ORG_ONLY",
      "SHARED",
    ]);
    const asked = w.sent.filter((s) => s.to === "keys");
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
    const r = await call(w, "POST", PATH, OWN);
    expect(namesOf(r.body)).toEqual(["MINE"]);
  });

  it("are only the person's where they may not write the repository, and none once their access to it ended", async () => {
    const reader = codespaceWorld({ personId: 101, repoId: 501 }, true, false);
    await call(reader, "POST", PATH, OWN);
    expect(
      reader.sent.filter((s) => s.to === "keys").map((s) => s.name),
    ).toEqual(["a101"]);
    const ended = codespaceWorld(null);
    const none = await call(ended, "POST", PATH, OWN);
    expect(none.body).toMatchObject({ secrets: [] });
    expect(ended.sent.filter((s) => s.to === "keys")).toEqual([]);
    // Ended while the levels were asked: auth keeps no organization's secret as given, so nothing is.
    const meanwhile = codespaceWorld({ personId: 101, repoId: 501 }, false);
    expect((await call(meanwhile, "POST", PATH, OWN)).body).toMatchObject({
      secrets: [],
    });
  });

  it("are used at the key door while they still apply to it", async () => {
    const w = codespaceWorld({ personId: 101, repoId: 501 });
    const use = (from: typeof w) =>
      call(from, "POST", PATH + "/use", {
        ...OWN,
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
    { given = true, mayWrite = true, known = true, held = keys } = {},
  ) =>
    fakeWorld({
      account: (s) =>
        s.authorization !== CLAIM
          ? undefined
          : s.path === "/codespaces/machine"
            ? {
                status: 200,
                body: { seal: "v2.seal.x", runner: CODESPACE, ownerId: 101 },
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
      repo: repo({ repo: null, mayWrite }),
    });
  const ask = (w: ReturnType<typeof there>, session: unknown = SESSION) =>
    call(w, "POST", PATH, { ...OWN, body: { session } });

  it("are what its own container would start with, and a held-back one is named", async () => {
    const w = there({});
    const r = await ask(w);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(namesOf(r.body)).toEqual(["MINE", "ORG_ONLY", "SHARED"]);
    expect(r.body).toMatchObject({
      left: [{ name: "NPM_TOKEN", why: "held-back" }],
    });
    // Asked as that agent, by the same query as its container's start.
    expect(
      w.sent.filter((s) => s.to === "keys").map((s) => [s.name, s.body]),
    ).toEqual(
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
    expect(w.subrequests()).toBe(9);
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
    expect(r.body).toMatchObject({
      left: [{ name: "NPM_TOKEN", why: "held-back" }],
    });
  });

  it("have only its person's where it may not write its repository, and never what Claude Code signs in with", async () => {
    const reader = there({}, { mayWrite: false });
    await ask(reader);
    expect(
      reader.sent.filter((s) => s.to === "keys").map((s) => s.name),
    ).toEqual(["a101"]);
    const claude = there(
      { repo: null },
      {
        held: () => ({
          status: 200,
          body: {
            secrets: [
              secret("CLAUDE_CODE_OAUTH_TOKEN", "b1.x"),
              secret("MINE", "b1.mine"),
            ],
          },
        }),
      },
    );
    expect(namesOf((await ask(claude)).body)).toEqual(["MINE"]);
  });

  it("are refused, and no keys object asked, for a session that isn't there or that auth gives none", async () => {
    for (const [w, status] of [
      [there(null), 409],
      [there({}, { known: false }), 404],
    ] as const) {
      expect((await ask(w)).status).toBe(status);
      expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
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
      more: false,
      remoteControl: false,
    });
    const asked = w.sent.filter((s) => s.to === "keys");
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
    // auth (1), the directory (1), R's Repo (1), and three keys objects.
    expect(w.subrequests()).toBe(6);
  });

  it("says its repository is private, for an organization's secrets for those", async () => {
    const w = world({ repo: "acceptance/pin", private: true });
    await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(w.sent.find((s) => s.name === "a1")?.body).toEqual({
      repoId: 501,
      private: true,
      agentId: AGENT,
    });
  });

  it("asks only the person's for a goal with no repository, and says Remote Control as auth read it", async () => {
    const w = world({ repo: null, remoteControl: true });
    const r = await call(w, "POST", PATH, { auth: CLAIM, headers: HEADERS });
    expect(r.status).toBe(200);
    expect(w.sent.filter((s) => s.to === "keys").map((s) => s.name)).toEqual([
      "a101",
    ]);
    expect(w.sent.find((s) => s.to === "keys")?.body).toEqual({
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
    const asked = w.sent.filter((s) => s.to === "keys");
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
    expect(w.sent.filter((s) => s.to === "keys").map((s) => s.name)).toEqual([
      "a101",
    ]);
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
    expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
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
    const asked = w.sent.filter((s) => s.to === "keys");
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
    expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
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
    const asked = () => w.sent.filter((s) => s.to === "keys");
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
      message: "MINE isn't held back any more",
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
