// GitHub's Codespaces REST over a person's own codespaces (src/rest/codespaces-ops.ts, @githost/rest/own-codespaces):
// made, read, started, stopped and deleted at their own Account, in GitHub's shape, and refused an agent.
import { describe, expect, it } from "vitest";
import { REPO_VIEW, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const NAME = "harbor-abcdefgh23456789";

/** One of mona's own, as her Account answers it. */
const VAL = {
  id: "r-harbor",
  number: 4242,
  name: NAME,
  displayName: "harbor",
  size: "standard-2",
  idleMinutes: 30,
  retentionMinutes: 43_200,
  on: {
    repoId: 501,
    ownerId: 1,
    ref: "main",
    devcontainerPath: null,
    setupCommit: null,
  },
  createdAt: 1000,
  lastUsedAt: 5000,
  expiresAt: null,
  state: "Queued",
  stateAt: 2000,
  stateWhy: null,
  branch: "main",
  git: { ref: "main", ahead: 1, behind: 0, uncommitted: true, at: 4000 },
  save: null,
};

/** Its tunnel tokens, as its Account mints them for its person. */
const TUNNEL = {
  connect: "ght1.connect.sig",
  ports: "ght1.ports.sig",
  expiresAt: 9000,
};

/** The Account's two pages of mona's own: VAL, then another, last used earlier. */
function listed(later: boolean) {
  const none = { count: 0, more: false };
  return {
    codespaces: later
      ? [
          {
            ...VAL,
            id: "r-quay",
            number: 17,
            name: "quay-abcdefgh23456789",
            lastUsedAt: 3000,
          },
        ]
      : [VAL],
    next: later ? null : "5000.4242",
    all: { count: 2, more: false },
    waiting: none,
    up: none,
  };
}

/** The Account's answers to codespace calls: what it makes is `made`. */
function world(
  made: object = VAL,
  acted: { done: true } | { done: false; why: string } = { done: true },
  directoryDown?: (sent: readonly Sent[]) => boolean,
) {
  const account = (s: Sent): Answer | undefined => {
    if (s.method === "GET" && s.path.startsWith("/codespaces?")) {
      const later = new URLSearchParams(
        s.path.slice("/codespaces?".length),
      ).has("after");
      return { status: 200, body: listed(later) };
    }
    if (s.method === "POST" && s.path === "/codespaces")
      return { status: 200, body: [made] };
    if (s.method === "PATCH" && s.path === "/codespaces/" + NAME)
      return { status: 200, body: { ...VAL, ...Object(s.body) } };
    if (s.method === "GET" && s.path === "/codespaces/" + NAME)
      return { status: 200, body: VAL };
    if (s.method === "GET" && s.path === "/codespaces/" + NAME + "?internal=1")
      return { status: 200, body: { ...VAL, tunnel: TUNNEL } };
    if (s.method === "GET" && s.path.startsWith("/codespaces/"))
      return { status: 404, body: { message: "Not Found" } };
    if (
      s.method === "POST" &&
      /^\/codespaces\/(start|stop|delete)$/.test(s.path)
    )
      return {
        status: 200,
        body: [{ name: NAME, ...acted }],
      };
    return undefined;
  };
  const repo = (s: Sent): Answer | undefined =>
    s.method === "GET" && s.path === "/"
      ? { status: 200, body: REPO_VIEW }
      : undefined;
  return fakeWorld({ account, repo, directoryDown });
}

const codespaceCalls = (w: ReturnType<typeof fakeWorld>) =>
  w.sent.filter((s) => s.to === "account" && s.path.startsWith("/codespaces"));

describe("a person's own codespaces through GitHub's Codespaces API", () => {
  it("makes one on a repository by id, as its person's Account makes it, in GitHub's shape", async () => {
    const w = world();
    const answer = await call(w, "POST", "/api/v3/user/codespaces", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        repository_id: 501,
        machine: "standard-2",
        display_name: "harbor",
        idle_timeout_minutes: 30,
        location: "WestUs2",
      },
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    expect(answer.body).toMatchObject({
      id: 4242,
      name: NAME,
      display_name: "harbor",
      owner: { login: "mona" },
      billable_owner: { login: "mona" },
      repository: { id: 501, full_name: "acceptance/pin" },
      machine: { name: "standard-2" },
      state: "Queued",
      git_status: {
        ahead: 1,
        behind: 0,
        has_unpushed_changes: true,
        has_uncommitted_changes: true,
        ref: "main",
      },
      retention_period_minutes: 43_200,
    });
    const [made] = codespaceCalls(w);
    expect(made?.body).toEqual({
      displayName: "harbor",
      numbered: false,
      count: 1,
      repoId: 501,
      ref: null,
      devcontainerPath: null,
      setup: "if-yours",
      size: "standard-2",
      idleMinutes: 30,
      retentionMinutes: 43_200,
      standingBy: false,
      key: null,
    });
  });

  it("makes none when its person can't be named, rather than one they aren't told of (githost#858)", async () => {
    // The names are the one batch: the repository is found by a query of its own.
    const w = world(
      VAL,
      { done: true },
      (sent) => sent.at(-1)?.method === "BATCH",
    );
    const answer = await call(w, "POST", "/api/v3/user/codespaces", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { repository_id: 501 },
    });
    expect(answer.status).toBe(500);
    expect(w.sent.filter((s) => s.method === "BATCH")).toHaveLength(1);
    expect(codespaceCalls(w)).toEqual([]);
  });

  it("makes one on a repository by its path, and leaves whether its setup runs to the Account", async () => {
    const w = world();
    const answer = await call(
      w,
      "POST",
      "/api/v3/repos/acceptance/pin/codespaces",
      { auth: "Bearer " + w.accounts.admin.token, body: { ref: "main" } },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const [made] = codespaceCalls(w);
    expect(made?.body).toMatchObject({
      displayName: "pin",
      ref: "main",
      setup: "if-yours",
      size: "standard-1",
    });
  });

  it("says a setup was skipped, and how to run it, in the notice gh prints", async () => {
    const notice = async (on: object): Promise<unknown> => {
      const w = world({ ...VAL, on: { ...VAL.on, ...on } });
      const { status, body } = await call(
        w,
        "POST",
        "/api/v3/user/codespaces",
        {
          auth: "Bearer " + w.accounts.admin.token,
          body: { repository_id: 501 },
        },
      );
      expect(status).toBe(201);
      expect(body).toHaveProperty("idle_timeout_notice");
      return Reflect.get(Object(body), "idle_timeout_notice");
    };
    const devcontainerPath = ".devcontainer/devcontainer.json";
    const said = await notice({ devcontainerPath });
    expect(said).toContain("The setup in " + devcontainerPath + " wasn't run");
    expect(said).toContain(
      "/codespaces/new?repo=acceptance%2Fpin&ref=main with",
    );
    // It ran, or there was none to run.
    expect(
      await notice({ devcontainerPath, setupCommit: "a".repeat(40) }),
    ).toBeNull();
    expect(await notice({})).toBeNull();
  });

  it("refuses what GitHub's create can't say, before asking anyone", async () => {
    const w = world();
    for (const body of [
      {},
      { repository_id: "501" },
      { repository_id: 501, machine: "huge" },
      { repository_id: 501, idle_timeout_minutes: 1 },
      { repository_id: 501, retention_period_minutes: 50_000 },
    ]) {
      const answer = await call(w, "POST", "/api/v3/user/codespaces", {
        auth: "Bearer " + w.accounts.admin.token,
        body,
      });
      expect(answer.status, JSON.stringify(body)).toBe(422);
    }
    expect(codespaceCalls(w)).toEqual([]);
    // Signed out, it's 401 first, whatever the body says, as on GitHub.
    for (const path of [
      "/api/v3/user/codespaces",
      "/api/v3/repos/acceptance/pin/codespaces",
    ])
      expect((await call(w, "POST", path, { body: {} })).status, path).toBe(
        401,
      );
  });

  it("makes none for an agent: it has no codespaces of its own", async () => {
    const w = world();
    const answer = await call(w, "POST", "/api/v3/user/codespaces", {
      auth: "Bearer " + w.accounts.agent.token,
      body: { repository_id: 501 },
    });
    expect(answer.status).toBe(404);
    expect(codespaceCalls(w)).toEqual([]);
  });

  it("reads, starts, stops and deletes one of its person's own by name, at their own Account", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.admin.token;
    const one = await call(w, "GET", "/api/v3/user/codespaces/" + NAME, {
      auth,
    });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      name: NAME,
      repository: { full_name: "acceptance/pin" },
      web_url: expect.stringContaining("/codespaces/" + NAME) as unknown,
    });
    for (const act of ["start", "stop"]) {
      const acted = await call(
        w,
        "POST",
        "/api/v3/user/codespaces/" + NAME + "/" + act,
        { auth },
      );
      expect(acted.status, act).toBe(200);
      expect(acted.body).toMatchObject({ name: NAME });
    }
    const gone = await call(w, "DELETE", "/api/v3/user/codespaces/" + NAME, {
      auth,
    });
    expect(gone.status).toBe(202);
    expect(codespaceCalls(w).map((s) => s.method + " " + s.path)).toEqual([
      "GET /codespaces/" + NAME,
      "POST /codespaces/start",
      "GET /codespaces/" + NAME,
      "POST /codespaces/stop",
      "GET /codespaces/" + NAME,
      "POST /codespaces/delete",
    ]);
    // Each at the caller's own Account.
    expect(new Set(codespaceCalls(w).map((s) => s.name))).toEqual(
      new Set(["a101"]),
    );
  });

  it("renames one of its person's own and changes its size, as gh codespace edit asks, at their own Account", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.admin.token;
    const path = "/api/v3/user/codespaces/" + NAME;
    const edit = (body: object) => call(w, "PATCH", path, { auth, body });
    const both = await edit({ display_name: "quay", machine: "standard-1" });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body).toMatchObject({
      name: NAME,
      display_name: "quay",
      machine: { name: "standard-1" },
      repository: { full_name: "acceptance/pin" },
    });
    // What isn't given isn't sent, so it stays as it is.
    expect((await edit({ display_name: "pier" })).body).toMatchObject({
      display_name: "pier",
      machine: { name: "standard-2" },
    });
    expect(
      codespaceCalls(w).map((s) => [s.name, s.method + " " + s.path, s.body]),
    ).toEqual([
      [
        "a101",
        "PATCH /codespaces/" + NAME,
        { displayName: "quay", size: "standard-1", evenIfDue: false },
      ],
      [
        "a101",
        "PATCH /codespaces/" + NAME,
        { displayName: "pier", evenIfDue: false },
      ],
    ]);
  });

  it("refuses an edit that names no machine type, an agent's machine, and an agent, before asking anyone", async () => {
    const w = world();
    const path = "/api/v3/user/codespaces/" + NAME;
    const auth = "Bearer " + w.accounts.admin.token;
    const huge = { auth, body: { machine: "huge" } };
    expect((await call(w, "PATCH", path, huge)).status).toBe(422);
    const named = { auth, body: { display_name: "quay" } };
    expect(
      (await call(w, "PATCH", "/api/v3/user/codespaces/mona-scout-2t", named))
        .status,
    ).toBe(422);
    const agent = {
      auth: "Bearer " + w.accounts.agent.token,
      body: { display_name: "quay" },
    };
    expect((await call(w, "PATCH", path, agent)).status).toBe(404);
    expect(codespaceCalls(w)).toEqual([]);
  });

  it("answers machines_url with the machine types for one of its person's own, and 404 for any other", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.admin.token;
    const one = await call(w, "GET", "/api/v3/user/codespaces/" + NAME, {
      auth,
    });
    const url: unknown = Reflect.get(Object(one.body), "machines_url");
    const machines = await call(w, "GET", new URL(String(url)).pathname, {
      auth,
    });
    expect(machines.status).toBe(200);
    const sizes = expect.arrayContaining([
      expect.objectContaining({ name: "standard-1" }),
      expect.objectContaining({ name: "standard-2" }),
    ]) as unknown;
    expect(machines.body).toMatchObject({ machines: sizes });
    const other = "/api/v3/user/codespaces/pier-abcdefgh23456789/machines";
    expect((await call(w, "GET", other, { auth })).status).toBe(404);
  });

  it("gives gh its connection on ?internal=true, never kept, and never to a fine-grained token", async () => {
    const w = world();
    const read = (token: string) =>
      call(w, "GET", "/api/v3/user/codespaces/" + NAME + "?internal=true", {
        auth: "Bearer " + token,
      });
    const one = await read(w.accounts.admin.token);
    expect(one.status).toBe(200);
    expect(one.headers.get("cache-control")).toBe("no-store");
    expect(Reflect.get(Object(one.body), "connection")).toEqual({
      tunnelProperties: {
        connectAccessToken: TUNNEL.connect,
        managePortsAccessToken: TUNNEL.ports,
        serviceUri: expect.stringMatching(/\/$/) as unknown,
        tunnelId: NAME,
        clusterId: expect.any(String) as unknown,
        domain: expect.any(String) as unknown,
      },
    });
    const narrow = await read(w.accounts.adminNarrow.token);
    expect(narrow.status).toBe(200);
    expect("connection" in Object(narrow.body)).toBe(false);
    expect(codespaceCalls(w).map((s) => s.path)).toEqual([
      "/codespaces/" + NAME + "?internal=1",
      "/codespaces/" + NAME,
    ]);
  });

  it("lists its person's own first, last used first, then their agents' machines, by one cursor", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.admin.token;
    const first = await call(w, "GET", "/api/v3/user/codespaces?per_page=1", {
      auth,
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      codespaces: [
        {
          name: NAME,
          owner: { login: "mona" },
          repository: { full_name: "acceptance/pin" },
        },
      ],
    });
    const next = /<([^>]+)>; rel="next"/.exec(
      first.headers.get("link") ?? "",
    )?.[1];
    expect(next).toBeDefined();
    const second = await call(
      w,
      "GET",
      new URL(next ?? "").pathname + new URL(next ?? "").search,
      { auth },
    );
    expect(second.body).toMatchObject({
      codespaces: [{ name: "quay-abcdefgh23456789" }],
    });
    // With room left, the page goes on to their agents' machines: that's all there is, and it's counted so.
    const roomy = new URL(next ?? "");
    roomy.searchParams.set("per_page", "5");
    const rest = await call(w, "GET", roomy.pathname + roomy.search, { auth });
    expect(rest.body).toMatchObject({
      total_count: 1,
      codespaces: [{ name: "quay-abcdefgh23456789" }],
    });
    expect(rest.headers.get("link") ?? "").not.toContain('rel="next"');
    const after = /<([^>]+)>; rel="next"/.exec(
      second.headers.get("link") ?? "",
    )?.[1];
    expect(after).toBeDefined();
    // Past their own, their agents' machines, from their owners' listings.
    const third = await call(
      w,
      "GET",
      new URL(after ?? "").pathname + new URL(after ?? "").search,
      { auth },
    );
    expect(third.status).toBe(200);
    const asked = codespaceCalls(w).map((s) => s.method + " " + s.path);
    expect(asked).toEqual([
      "GET /codespaces?limit=1",
      "GET /codespaces?limit=1&after=5000.4242",
      "GET /codespaces?limit=5&after=5000.4242",
    ]);
    expect(new Set(codespaceCalls(w).map((s) => s.name))).toEqual(
      new Set(["a101"]),
    );
    expect(w.sent.some((s) => s.to === "tenant")).toBe(true);
  });

  it("lists one repository's by its path, and none for an agent, which isn't asked", async () => {
    const w = world();
    const repo = await call(
      w,
      "GET",
      "/api/v3/repos/acceptance/pin/codespaces",
      {
        auth: "Bearer " + w.accounts.admin.token,
      },
    );
    expect(repo.status).toBe(200);
    expect(codespaceCalls(w).map((s) => s.path)).toEqual([
      "/codespaces?limit=30&repo=501",
    ]);
    const agent = await call(w, "GET", "/api/v3/user/codespaces", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(agent.body).toEqual({ total_count: 0, codespaces: [] });
    expect(codespaceCalls(w)).toHaveLength(1);
  });

  it("starts none whose person's access to its repository has ended, and says so", async () => {
    const w = world(VAL, { done: false, why: "access-ended" });
    const refused = await call(
      w,
      "POST",
      "/api/v3/user/codespaces/" + NAME + "/start",
      { auth: "Bearer " + w.accounts.admin.token },
    );
    expect(refused).toMatchObject({
      status: 403,
      body: {
        message:
          "Your access to this codespace's repository has ended, so it can't be started",
      },
    });
  });

  it("answers a start past a limit for the month 402, as GitHub does, with the limit; a make is 403", async () => {
    const message = "mona has used 1100 minutes of machine time and CI";
    const over = {
      type: "over-limit",
      message,
      planLimit: {
        code: "ci_minutes_limit",
        account: "mona",
        plan: "free",
        setBy: "plan",
        used: 1100,
        included: 1000,
        refusedAt: 1100,
        until: Date.UTC(2027, 0, 1),
        page: "https://githost.test/settings/billing",
      },
    };
    const over403 = fakeWorld({
      repo: () => ({ status: 200, body: { ...REPO_VIEW, inside: true } }),
      account: (s: Sent) =>
        s.method === "POST" && /^\/codespaces(\/start)?$/.test(s.path)
          ? { status: 403, body: over }
          : s.method === "GET" && s.path === "/codespaces/" + NAME
            ? { status: 200, body: VAL }
            : undefined,
    });
    const auth = "Bearer " + over403.accounts.admin.token;
    const body = {
      message,
      code: "ci_minutes_limit",
      hint: over.planLimit.page,
      plan_limit: { set_by: "plan", lifts_at: "2027-01-01T00:00:00.000Z" },
    };
    expect(
      await call(
        over403,
        "POST",
        "/api/v3/user/codespaces/" + NAME + "/start",
        { auth },
      ),
    ).toMatchObject({ status: 402, body });
    expect(
      await call(over403, "POST", "/api/v3/user/codespaces", {
        auth,
        body: { repository_id: 501, machine: "standard-2" },
      }),
    ).toMatchObject({ status: 403, body });
  });

  it("starts none that's locked since its token was revoked, and says where it's started", async () => {
    const w = world(VAL, { done: false, why: "locked" });
    const refused = await call(
      w,
      "POST",
      "/api/v3/user/codespaces/" + NAME + "/start",
      { auth: "Bearer " + w.accounts.admin.token },
    );
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("/codespaces/" + NAME);
  });

  it("answers 404 for one that isn't the caller's, and 422 for deleting an agent's machine", async () => {
    const w = world(VAL, { done: false, why: "not-found" });
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (
        await call(w, "GET", "/api/v3/user/codespaces/other-abcdefgh23456789", {
          auth,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(w, "POST", "/api/v3/user/codespaces/" + NAME + "/stop", {
          auth,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(w, "DELETE", "/api/v3/user/codespaces/" + NAME, { auth }))
        .status,
    ).toBe(404);
    expect(
      (
        await call(w, "DELETE", "/api/v3/user/codespaces/mona-scout-1ab", {
          auth,
        })
      ).status,
    ).toBe(422);
  });

  it("names a repository only as its caller reads it, and a fine-grained token sees none on one it doesn't", async () => {
    const ELSEWHERE = "quay-abcdefgh23456789";
    const elsewhere = {
      ...VAL,
      id: "r-quay",
      number: 17,
      name: ELSEWHERE,
      on: { ...VAL.on, repoId: 777 },
    };
    const none = { count: 0, more: false };
    const w = fakeWorld({
      account: (s: Sent): Answer | undefined =>
        s.method === "GET" && s.path.startsWith("/codespaces?")
          ? {
              status: 200,
              body: {
                codespaces: [VAL, elsewhere],
                next: null,
                all: { count: 2, more: false },
                waiting: none,
                up: none,
              },
            }
          : s.method === "GET" && s.path === "/codespaces/" + ELSEWHERE
            ? { status: 200, body: elsewhere }
            : undefined,
    });
    // Signed in or on a full-access token: all of their own, 777's repository null, as they don't read it.
    for (const who of ["admin", "adminToken"] as const) {
      const all = await call(w, "GET", "/api/v3/user/codespaces", {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(all.status, who).toBe(200);
      expect(all.body, who).toMatchObject({
        codespaces: [
          { name: NAME, repository: { full_name: "acceptance/pin" } },
          { name: ELSEWHERE, repository: null },
        ],
      });
      const one = await call(w, "GET", "/api/v3/user/codespaces/" + ELSEWHERE, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(one.body, who).toMatchObject({
        name: ELSEWHERE,
        repository: null,
      });
    }
    // A fine-grained token: only the one on a repository it reads, and 404 for the other.
    const narrow = await call(w, "GET", "/api/v3/user/codespaces", {
      auth: "Bearer " + w.accounts.adminNarrow.token,
    });
    expect(narrow.status).toBe(200);
    expect(narrow.body).toMatchObject({ codespaces: [{ name: NAME }] });
    expect(Reflect.get(Object(narrow.body), "codespaces")).toHaveLength(1);
    const hidden = await call(
      w,
      "GET",
      "/api/v3/user/codespaces/" + ELSEWHERE,
      {
        auth: "Bearer " + w.accounts.adminNarrow.token,
      },
    );
    expect(hidden.status).toBe(404);
  });

  it("is nobody's but its person's: not a site administrator's who owns its repository's organization, nor an agent's, by any path", async () => {
    // hubot's (102), on acceptance/pin; mona (101) is a site administrator and acceptance's owner.
    const none = { count: 0, more: false };
    const page = (codespaces: readonly unknown[]) => ({
      status: 200,
      body: { codespaces, next: null, all: none, waiting: none, up: none },
    });
    const w = fakeWorld({
      account: (s: Sent): Answer | undefined => {
        const theirs = s.name === "a102";
        if (s.method === "GET" && s.path.startsWith("/codespaces?"))
          return page(theirs ? [VAL] : []);
        if (s.method === "GET" && s.path.startsWith("/codespaces/"))
          return theirs
            ? { status: 200, body: VAL }
            : { status: 404, body: { message: "Not Found" } };
        if (
          s.method === "POST" &&
          /^\/codespaces\/(start|stop|delete)$/.test(s.path)
        )
          return {
            status: 200,
            body: [
              theirs
                ? { name: NAME, done: true }
                : { name: NAME, done: false, why: "not-found" },
            ],
          };
        return undefined;
      },
    });
    for (const who of [
      "admin",
      "adminToken",
      "adminNarrow",
      "agent",
    ] as const) {
      const auth = "Bearer " + w.accounts[who].token;
      for (const path of [
        "/api/v3/user/codespaces/" + NAME,
        "/api/v3/user/codespaces/" + NAME + "?internal=true",
      ])
        expect(
          (await call(w, "GET", path, { auth })).status,
          who + " " + path,
        ).toBe(404);
      for (const path of [
        "/api/v3/user/codespaces",
        "/api/v3/repos/acceptance/pin/codespaces",
      ]) {
        const listed = await call(w, "GET", path, { auth });
        expect(JSON.stringify(listed.body), who + " " + path).not.toContain(
          NAME,
        );
      }
      for (const act of ["start", "stop"])
        expect([403, 404], who + " " + act).toContain(
          (
            await call(
              w,
              "POST",
              "/api/v3/user/codespaces/" + NAME + "/" + act,
              {
                auth,
              },
            )
          ).status,
        );
      expect([403, 404], who + " delete").toContain(
        (await call(w, "DELETE", "/api/v3/user/codespaces/" + NAME, { auth }))
          .status,
      );
    }
    // Each asked its own Account, never hubot's.
    expect(codespaceCalls(w).filter((s) => s.name === "a102")).toEqual([]);
  });

  it("is made only signed in or on a full-access token, never a fine-grained one, by either path", async () => {
    for (const path of [
      "/api/v3/user/codespaces",
      "/api/v3/repos/acceptance/pin/codespaces",
    ]) {
      for (const who of ["narrow", "wide", "codespace"] as const) {
        const w = world();
        const refused = await call(w, "POST", path, {
          auth: "Bearer " + w.accounts[who].token,
          body: { repository_id: 501, ref: "main" },
        });
        expect(refused.status, path + " " + who).toBe(403);
        expect(codespaceCalls(w), path + " " + who).toEqual([]);
      }
      const w = world();
      const made = await call(w, "POST", path, {
        auth: "Bearer " + w.accounts.adminToken.token,
        body: { repository_id: 501, ref: "main" },
      });
      expect(made.status, path + " " + JSON.stringify(made.body)).toBe(201);
    }
  });
});
