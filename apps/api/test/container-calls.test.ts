// The engine's calls for an agent's container (src/runner/runner-protocol.ts): its claim and the owner it names reach
// auth's container routes at that owner, and nothing it isn't for; and its call to Claude is signed with the owner's
// Codespaces secret, or refused saying why.
import * as Credential from "@githost/auth/credential";
import { beforeEach, describe, expect, it } from "vitest";
import {
  engineClaim,
  fakeWorld,
  runnerSeal,
  type Answer,
  type Sent,
} from "./fakes.ts";
import { call } from "./http.ts";

const OWNER = 9;
/** The engine's claims, for the container and for a person's codespace, and the seal auth answers it with: made for each test, as they last a minute. */
let CLAIM = "";
let MACHINE = "";
let SEAL = "";
beforeEach(async () => {
  CLAIM = "Bearer " + (await engineClaim("container", 77));
  MACHINE = "Bearer " + (await engineClaim("codespace-machine", OWNER));
  SEAL = await runnerSeal("rn-1", OWNER);
});

/** What auth says of the agent a container runs, when a test gives it one: its goal's repository among it. */
let startOf: object | undefined;

/** auth at an owner: one container's claim, taken. */
function account(s: Sent): Answer | undefined {
  if (s.path === "/usage/claude")
    return s.authorization === CLAIM
      ? { status: 200, body: { reports: 1, budget: null } }
      : { status: 401, body: { type: "claims-invalid", message: "No" } };
  const path = s.path.split("?")[0];
  if (
    path !== "/runner/container" &&
    path !== "/claude/spend" &&
    path !== "/runner/start-secrets"
  )
    return undefined;
  if (s.authorization !== CLAIM)
    return { status: 401, body: { type: "claims-invalid", message: "No" } };
  if (path === "/runner/start-secrets")
    return startOf === undefined
      ? { status: 404, body: { message: "None" } }
      : { status: 200, body: startOf };
  return path === "/claude/spend"
    ? {
        status: 200,
        body: {
          may: true,
          ownerId: OWNER,
          ownerType: "User",
          agentId: 77,
          noKey: "None for mona",
        },
      }
    : { status: 200, body: { seal: SEAL, runner: "rn-1", ownerId: OWNER } };
}

/** The owner's keys object: its codespace secret, when a test gives it one. */
let runtime: { name: string; box: string; place: unknown } | null = null;
/** One it keeps that isn't for this agent. */
let notChosen: string | undefined;
/** One it keeps for other hosts. */
let elsewhere: string | undefined;

const world = () =>
  fakeWorld({
    account,
    keys: (s) =>
      s.path === "/codespaces/claude/runtime"
        ? { status: 200, body: { runtime, notChosen, elsewhere } }
        : undefined,
    runnerQueue: (s) =>
      s.path === "/report"
        ? { status: 200, body: { stop: [], unknown: [] } }
        : s.path === "/ended" || s.path === "/unsaved"
          ? { status: 204, body: null }
          : undefined,
  });

describe("the engine's call for a container", () => {
  it("is the runner's, on its claim, at the owner it names", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/runner/report", {
      auth: CLAIM,
      headers: { "x-githost-owner": String(OWNER) },
      body: {},
    });
    expect(r.status).toBe(200);
    expect(w.sent.map((s) => [s.to, s.name, s.path, s.authorization])).toEqual([
      ["account", "a9", "/runner/container", CLAIM],
      ["runner-queue", "rrn-1", "/report", "Bearer " + SEAL],
    ]);
  });

  it("is refused when the owner keeps none, in auth's words, and is no route for anyone else", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const r = await call(w, "POST", "/api/runner/claude", {
      auth: CLAIM,
      headers,
    });
    expect(r.body).toEqual({
      may: false,
      why: "no-key",
      message: "None for mona",
    });
    // auth's spend, then the owner's keys object.
    expect(w.subrequests()).toBe(2);
    // A runner's own credential, or a claim naming no owner, gets no such route.
    const person = "Bearer " + w.accounts.person.token;
    for (const sent of [
      { auth: person, headers },
      { auth: CLAIM },
      { auth: CLAIM, headers: { "x-githost-owner": "9e3" } },
    ])
      expect((await call(w, "POST", "/api/runner/claude", sent)).status).toBe(
        404,
      );
  });

  it("reaches no owner's keys but those of the owner it was asked for", async () => {
    const w = fakeWorld({
      account: (s) => {
        const a = account(s);
        return s.path.startsWith("/claude/spend") && a?.status === 200
          ? { status: 200, body: { ...(a.body as object), ownerId: OWNER + 1 } }
          : a;
      },
      keys: () => ({ status: 200, body: { runtime } }),
    });
    const r = await call(w, "POST", "/api/runner/claude", {
      auth: CLAIM,
      headers: { "x-githost-owner": String(OWNER) },
    });
    expect(r.status).toBe(404);
    expect(w.sent.filter((s) => s.to === "keys")).toEqual([]);
  });

  it("says to auth which ask is a start, with no body, and which call is a message", async () => {
    for (const [body, path, passed] of [
      [{ start: true }, "/claude/spend?start=1", null],
      [undefined, "/claude/spend", null],
      [
        { call: "c1", model: "m", effort: "high" },
        "/claude/spend",
        { call: "c1", model: "m", effort: "high" },
      ],
    ] as const) {
      const w = world();
      await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
        ...(body === undefined ? {} : { body }),
      });
      const sent = w.sent.find((s) => s.to === "account");
      expect([sent?.path, sent?.body ?? null]).toEqual([path, passed]);
    }
  });

  it("is answered the owner's own codespace secret, read at the owner's keys object", async () => {
    const place = { hosts: ["api.anthropic.com"], headers: [], calls: null };
    runtime = { name: "CLAUDE_CODE_OAUTH_TOKEN", box: "b1.secret", place };
    try {
      const w = world();
      const r = await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
      });
      expect(r.body).toEqual({
        may: true,
        ownerId: OWNER,
        box: "b1.secret",
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        place,
      });
      expect(
        w.sent
          .filter((s) => s.to === "keys")
          .map((s) => [s.name, s.path, s.body]),
      ).toEqual([
        ["a9", "/codespaces/claude/runtime", { agentId: 77, at: "anywhere" }],
      ]);
    } finally {
      runtime = null;
    }
  });

  it("is refused a secret its person hasn't chosen the agent for, naming it", async () => {
    notChosen = "ANTHROPIC_API_KEY";
    try {
      const w = world();
      const r = await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
      });
      expect(r.body).toMatchObject({ may: false, why: "no-key" });
      expect(JSON.stringify(r.body)).toContain("ANTHROPIC_API_KEY");
    } finally {
      notChosen = undefined;
    }
  });

  it("is answered an organization's for the repository the agent's goal is in now, and refused in any other", async () => {
    const KEY = "ANTHROPIC_API_KEY";
    const place = { hosts: ["api.anthropic.com"], headers: [], calls: null };
    /** The organization acceptance (1), whose key is for repository 501 alone. */
    const asked = async (o: {
      readonly goal: string | null;
      readonly writes?: readonly number[];
      readonly several?: boolean;
      readonly body?: object;
    }) => {
      startOf = {
        agentId: 77,
        ownerId: 1,
        chain: [101],
        repo: null,
        worksFor: o.goal,
      };
      const w = fakeWorld({
        account: (s) => {
          const said = account(s);
          return s.path.startsWith("/claude/spend")
            ? {
                status: 200,
                body: {
                  ...Object(said?.body),
                  ownerId: 1,
                  ownerType: "Organization",
                },
              }
            : said;
        },
        keys: (s) => {
          const at: unknown = Reflect.get(Object(s.body), "at");
          const repo: unknown = Reflect.get(Object(at), "repo");
          return {
            status: 200,
            body:
              at === "unsaid"
                ? { runtime: null, byRepo: KEY }
                : at === "anywhere" || Reflect.get(Object(repo), "id") === 501
                  ? { runtime: { name: KEY, box: "b1.org", place } }
                  : { runtime: null, notHere: KEY },
          };
        },
        tenant: (s) =>
          s.path.startsWith("/views/writes")
            ? {
                status: 200,
                body: {
                  among: [],
                  first: o.writes ?? [],
                  several: o.several ?? false,
                },
              }
            : undefined,
        repo: (s) =>
          s.path === "/codespaces/may-write"
            ? { status: 200, body: { may: true, private: false } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": "1" },
        ...(o.body === undefined ? {} : { body: o.body }),
      });
      expect(w.subrequests()).toBeLessThanOrEqual(14);
      return { body: r.body, calls: w.subrequests() };
    };
    try {
      const may = { may: true, name: KEY, box: "b1.org" };
      expect((await asked({ goal: "acceptance/pin" })).body).toMatchObject(may);
      // No goal in one: the only repository it may write in.
      const only = await asked({ goal: null, writes: [501] });
      expect(only.body).toMatchObject(may);
      // Several, or none: nothing says where it works, and what to do is said.
      for (const o of [
        { goal: null, writes: [501, 502], several: true },
        { goal: null },
      ]) {
        const { body } = await asked(o);
        expect(body).toMatchObject({ may: false, why: "no-key" });
        expect(JSON.stringify(body)).toContain(
          "this agent has no goal in a repository",
        );
      }
      // A container's start may be only to save an agent's work, and calls no Claude.
      const start = await asked({ goal: null, body: { start: true } });
      expect(start.body).toMatchObject(may);
      expect(start.calls).toBe(2);
    } finally {
      startOf = undefined;
    }
  });

  it("is refused a secret kept for other hosts, saying so", async () => {
    elsewhere = "ANTHROPIC_API_KEY";
    try {
      const r = await call(world(), "POST", "/api/runner/claude", {
        auth: CLAIM,
        headers: { "x-githost-owner": String(OWNER) },
      });
      expect(r.body).toMatchObject({ may: false, why: "no-key" });
      expect(JSON.stringify(r.body)).toContain(
        "ANTHROPIC_API_KEY is limited to hosts or calls",
      );
    } finally {
      elsewhere = undefined;
    }
  });

  it("takes what a container's call to Claude used to its agent, on its claim alone", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const used = {
      call: "c1",
      at: 5,
      usage: { model: "claude-opus-5-5", input: 1, output: 2 },
    };
    const path = "/api/runner/claude/used";
    const r = await call(w, "POST", path, {
      auth: CLAIM,
      headers,
      body: { agent: 77, ...used },
    });
    expect(r.status).toBe(200);
    expect(w.sent.map((s) => [s.to, s.name, s.path, s.authorization])).toEqual([
      ["account", "a77", "/usage/claude", CLAIM],
    ]);
    expect(w.sent.at(-1)?.body).toEqual(used);
    const n = w.sent.length;
    for (const sent of [
      { auth: "Bearer " + w.accounts.person.token, headers, body: used },
      { auth: CLAIM, body: { agent: 77, ...used } },
    ])
      expect((await call(w, "POST", path, sent)).status).toBe(404);
    expect(
      (await call(w, "POST", path, { auth: CLAIM, headers, body: used }))
        .status,
    ).toBe(400);
    expect(w.sent.slice(n)).toEqual([]);
  });

  it("says a container ended on its claim alone, and nobody's report says so", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const body = { cut: "it stopped" };
    const path = "/api/runner/ended";
    const r = await call(w, "POST", path, { auth: CLAIM, headers, body });
    expect(r.status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({ path: "/ended", body });
    await call(w, "POST", path, {
      auth: CLAIM,
      headers,
      body: { ...body, crash: { saved_at: 7 } },
    });
    expect(w.sent.at(-1)).toMatchObject({
      body: { ...body, crash: { savedAt: 7 } },
    });
    const n = w.sent.length;
    for (const auth of [
      "Bearer " + w.accounts.person.token,
      "Bearer " + Credential.mint("n", OWNER),
    ])
      expect(
        (await call(w, "POST", path, { auth, headers, body })).status,
      ).toBe(404);
    expect(w.sent.slice(n)).toEqual([]);
    await call(w, "POST", "/api/runner/report", { auth: CLAIM, headers, body });
    expect(JSON.stringify(w.sent.at(-1)?.body)).not.toContain("it stopped");
  });

  it("says a codespace's disk can't be saved, on the engine's claim alone", async () => {
    const w = world();
    const headers = { "x-githost-owner": String(OWNER) };
    const path = "/api/runner/unsaved";
    const say = (auth: string, body: unknown) =>
      call(w, "POST", path, { auth, headers, body });
    const unsaved = { since: 5, saved_at: 3, stopping: true, kept_up: false };
    expect((await say(CLAIM, { at: 9, unsaved })).status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({
      path: "/unsaved",
      body: {
        at: 9,
        unsaved: { since: 5, savedAt: 3, stopping: true, keptUp: false },
      },
    });
    expect((await say(CLAIM, { at: 10, unsaved: null })).status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({ body: { at: 10, unsaved: null } });
    expect((await say(CLAIM, { at: 11, unsaved: {} })).status).toBe(400);
    const computer = "Bearer " + Credential.mint("n", OWNER);
    expect((await say(computer, { at: 9, unsaved })).status).toBe(404);
  });

  it("tells a container's agent when the month's limit stops it, on the engine's claim alone", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/session/limited"
          ? { status: 204, body: null }
          : account(s),
      runnerQueue: (s) =>
        s.method === "GET"
          ? { status: 200, body: { runner: { agentId: 77 } } }
          : undefined,
    });
    const path = "/api/runner/limited";
    const headers = { "x-githost-owner": String(OWNER) };
    const body = { ends_at: 600_000 };
    const r = await call(w, "POST", path, { auth: CLAIM, headers, body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({
      name: "a77",
      path: "/session/limited",
      authorization: "Bearer " + SEAL,
      body: { endsAt: 600_000 },
    });
    const n = w.sent.length;
    const computer = "Bearer " + Credential.mint("n", OWNER);
    expect(
      (await call(w, "POST", path, { auth: computer, headers, body })).status,
    ).toBe(404);
    expect(w.sent.slice(n)).toEqual([]);
  });

  it("is refused and charged like any bad credential", async () => {
    const w = world();
    for (const path of ["/api/runner/claude", "/api/runner/report"]) {
      const r = await call(w, "POST", path, {
        auth: "Bearer v2.forged.signature",
        headers: { "x-githost-owner": String(OWNER) },
        body: {},
      });
      expect(r.status).toBe(401);
      expect(r.body).toEqual({ error: "bad runner credential" });
    }
    expect(w.verify.keys).toHaveLength(2);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("is a person's own codespace's when it names one, and ends with the month's time alone", async () => {
    const limitedAt = 600_000;
    const w = fakeWorld({
      account: (s) =>
        s.path !== "/codespaces/machine"
          ? undefined
          : s.authorization === MACHINE
            ? {
                status: 200,
                body: { seal: SEAL, runner: "rn-c", ownerId: OWNER },
              }
            : {
                status: 401,
                body: { type: "bad_credentials", message: "No" },
              },
      runnerQueue: (s) =>
        s.method === "GET"
          ? {
              status: 200,
              body: {
                runner: {
                  runnerId: "rn-c",
                  name: "harbor",
                  kind: "codespace",
                  agentId: null,
                  ownerId: OWNER,
                  ownerType: "User",
                  capacity: 3,
                  seenAt: 5,
                  leftAt: null,
                  leftHow: null,
                },
                sessions: [],
                openJobs: 0,
                askedAt: 5,
                online: false,
                limitedAt,
                workflowRepos: [],
              },
            }
          : undefined,
    });
    const headers = {
      "x-githost-owner": String(OWNER),
      "x-githost-codespace": "rn-c",
    };
    const r = await call(w, "GET", "/api/runner", { auth: MACHINE, headers });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      kind: "codespace",
      ends: { limited_at: limitedAt },
    });
    expect(
      w.sent
        .filter((s) => s.to === "account")
        .map((s) => [s.name, s.path, s.body]),
    ).toEqual([["a9", "/codespaces/machine", { codespace: "rn-c" }]]);
    // Its page says when its time runs out: no agent is told as if it were theirs.
    const n = w.sent.length;
    const limited = await call(w, "POST", "/api/runner/limited", {
      auth: MACHINE,
      headers,
      body: { ends_at: limitedAt },
    });
    expect(limited.status).toBe(200);
    expect(
      w.sent.slice(n).filter((s) => s.path.startsWith("/session")),
    ).toEqual([]);
    const forged = await call(w, "GET", "/api/runner", {
      auth: "Bearer v2.forged.signature",
      headers,
    });
    expect(forged.status).toBe(401);
    expect(w.verify.keys).toHaveLength(1);
  });

  it("gets its terminal's credential, or why there's none, and never takes not knowing for a no", async () => {
    const headers = {
      "x-githost-owner": String(OWNER),
      "x-githost-codespace": "rn-c",
    };
    const asks = async (answer: { status: number; body: unknown }) => {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/codespaces/machine"
            ? {
                status: 200,
                body: { seal: SEAL, runner: "rn-c", ownerId: OWNER },
              }
            : s.path === "/codespaces/credential" &&
                s.authorization === "Bearer " + SEAL &&
                s.name === "a" + String(OWNER)
              ? answer
              : undefined,
      });
      const r = await call(w, "POST", "/api/runner/credential", {
        auth: MACHINE,
        headers,
        body: {},
      });
      return { status: r.status, body: r.body };
    };
    expect(
      await asks({
        status: 200,
        body: { token: "ghm_x", expiresAt: 3_600_999, login: "mona" },
      }),
    ).toEqual({
      status: 200,
      body: { token: "ghm_x", expires_at: 3600, login: "mona" },
    });
    for (const none of [
      { token: null, why: "no-access" },
      { token: null, why: "not-allowed", by: null },
    ])
      expect(await asks({ status: 200, body: none })).toEqual({
        status: 200,
        body: none,
      });
    expect(
      (await asks({ status: 404, body: { type: "not-found", message: "No" } }))
        .status,
    ).toBe(404);
    expect(
      (await asks({ status: 503, body: { type: "down", message: "Down" } }))
        .status,
    ).toBe(503);
  });
});

describe("the engine letting go of a Claude sign-in", () => {
  const BOOT = "11111111-1111-4111-8111-111111111111";
  const gone = async (agent: object | null, body: object) => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/claude-login/standing" && s.authorization === CLAIM
          ? { status: 200, body: { may: false, agent } }
          : undefined,
      keys: () => ({ status: 204, body: null }),
    });
    const r = await call(w, "DELETE", "/api/runner/claude-login/lease", {
      auth: CLAIM,
      headers: { "x-githost-owner": String(OWNER) },
      body: { boot: BOOT, ...body },
    });
    return {
      status: r.status,
      calls: w.subrequests(),
      keys: w.sent
        .filter((s) => s.to === "keys")
        .map((s) => [s.name, s.path, s.body]),
    };
  };

  it("frees it for the person whose it is, though the agent answers to another by now (githost#847)", async () => {
    // Taken over: the agent answers to 6, and what's in its machine is 5's.
    expect(await gone({ agentId: 77, personId: 6 }, { personId: 5 })).toEqual({
      status: 204,
      calls: 2,
      keys: [
        ["a5", "/codespaces/claude/login/release", { agentId: 77, boot: BOOT }],
      ],
    });
    // No agent of that owner's: nobody's is let go.
    expect((await gone(null, { personId: 5 })).keys).toEqual([]);
    expect((await gone(null, { personId: "5" })).status).toBe(400);
  });
});
