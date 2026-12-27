// REST v3's runner registration through api (src/rest/runners-ops.ts): auth's runner routes at the
// owner on the caller's seal, then the runner's queue constructed, sized or revoked on the same
// seal; main's shapes back, the credential once.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "0123456789abcdef";
/** mona/scout, in the fake directory. */
const SCOUT = 2 ** 40 + 1025;
const VIEW = {
  id: ID,
  name: "box",
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: 102,
  lastUsedAt: null,
  online: false,
  revokedAt: null,
  revokedBy: null,
  claudeSignedIn: null,
  cannotStart: null,
  conditions: [],
};

const JOIN = "101-" + "ab".repeat(16);
const JOIN_VIEW = {
  id: JOIN,
  state: "ready",
  expiresAt: 900_000,
  computer: {
    name: "laptop",
    system: "macOS 26.1",
    ip: "192.0.2.1",
    place: "Lisbon, PT",
    // auth gives a token none; REST shows none whatever it's given.
    words: ["apple", "river", "stone"],
    answeredAt: 1000,
  },
  runnerId: null,
  others: 0,
};

/** auth's runner routes at an owner, answering VIEW. */
function account(s: Sent): Answer | undefined {
  if (s.path === "/joins" && s.method === "POST")
    return {
      status: 201,
      body: { id: JOIN, code: "ABCD-EFGH-JKLM", expiresAt: 900_000 },
    };
  if (s.path === "/joins/" + JOIN && s.method === "GET")
    return { status: 200, body: JOIN_VIEW };
  if (s.path === "/joins/" + JOIN + "/add")
    return {
      status: 200,
      body: { ...JOIN_VIEW, state: "adding", runnerId: ID },
    };
  if (s.path === "/joins/" + JOIN + "/refuse")
    return { status: 204, body: null };
  if (s.path === "/runners" && s.method === "POST")
    return { status: 201, body: { runner: VIEW, token: "ghn_secret" } };
  if (s.path === "/runners" && s.method === "GET")
    return {
      status: 200,
      body: {
        runners: [VIEW, { ...VIEW, id: "f".repeat(16), revokedAt: 5 }],
        removed: [
          { ...VIEW, id: "e".repeat(16), revokedAt: 6000, revokedBy: "self" },
        ],
      },
    };
  if (s.path === "/runners/" + ID && s.method === "GET")
    return { status: 200, body: VIEW };
  if (s.path === "/runners/" + ID && s.method === "PATCH")
    return {
      status: 200,
      body: { ...VIEW, name: "studio", callsItself: VIEW.name },
    };
  if (s.path === "/runners/" + ID && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path.startsWith("/runners/" + ID + "/allowed"))
    return {
      status: 200,
      body: {
        createdBy: 101,
        allowed:
          s.method === "PUT"
            ? [{ allowedId: SCOUT, addedBy: 101, addedAt: 1000 }]
            : [],
      },
    };
  return undefined;
}

function queue(s: Sent): Answer | undefined {
  if (s.path === "/" && s.method === "POST") return { status: 201, body: {} };
  if (s.path === "/" && s.method === "GET")
    return {
      status: 200,
      body: {
        runner: {
          runnerId: ID,
          ownerId: 102,
          seenAt: 1000,
          diskFree: 9,
          runnerVersion: "0.1.0",
          runnerInstalledVersion: null,
          claudeCodeVersion: "2.1.350",
        },
        sessions: [],
        folders: [],
        jobs: [],
        openJobs: 0,
        limitedAt: null,
        jobsPrunedBefore: null,
        workflowRepos: [],
      },
    };
  if (s.path === "/revoke") return { status: 200, body: {} };
  return undefined;
}

const world = () => fakeWorld({ account, runnerQueue: queue });
const outside = (w: ReturnType<typeof world>) =>
  w.sent
    .filter((s) => s.to === "account" || s.to === "runner-queue")
    .filter((s) => s.path !== "/rate/charge")
    .map((s) => [s.to, s.method, s.path]);

describe("REST v3 runners", () => {
  it("calls one something else, and says what it calls itself", async () => {
    const w = world();
    const r = await call(w, "PATCH", "/api/v3/user/runners/" + ID, {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "studio" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: "studio", calls_itself: VIEW.name });
    expect(
      w.sent.find((s) => s.to === "account" && s.method === "PATCH"),
    ).toMatchObject({ path: "/runners/" + ID, body: { name: "studio" } });
  });

  it("shows none whose queue says another owner's, or that was removed", async () => {
    for (const [what, there] of [
      ["another's", { queued: { ownerId: 101 }, kept: {} }],
      ["removed", { queued: {}, kept: { revokedAt: 5 } }],
    ] as const) {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/runners/" + ID && s.method === "GET"
            ? { status: 200, body: { ...VIEW, ...there.kept } }
            : account(s),
        runnerQueue: (s) => {
          const a = queue(s);
          if (s.path !== "/" || s.method !== "GET") return a;
          const body = a?.body as { runner: object };
          return {
            status: 200,
            body: { ...body, runner: { ...body.runner, ...there.queued } },
          };
        },
      });
      const r = await call(w, "GET", "/api/v3/user/runners/" + ID, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect([r.status, JSON.stringify(r.body).includes("box")], what).toEqual([
        404,
        false,
      ]);
    }
  });

  it("adds none on a token: a computer is added with a code", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/v3/user/runners", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "box", capacity: 4 },
    });
    expect(r.status).toBe(405);
    expect(outside(w)).toEqual([]);
  });

  it("lists the live runners, shows one with its queue's view, and removes it on both, with no way to size it", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", "/api/v3/user/runners", { auth });
    expect(list.body).toMatchObject({
      total_count: 1,
      runners: [{ id: ID, removed_at: null, removed_by: null }],
      removed: [
        {
          id: "e".repeat(16),
          removed_at: "1970-01-01T00:00:06Z",
          removed_by: "self",
        },
      ],
    });
    const one = await call(w, "GET", "/api/v3/user/runners/" + ID, { auth });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      id: ID,
      disk_free: 9,
      runner_version: "0.1.0",
      runner_installed_version: null,
      claude_code_version: "2.1.350",
      jobs: [],
    });
    // Its queue left them out, as it does for anyone but who added it: the answer has no word of them.
    expect(one.body).not.toHaveProperty("agent_folders");
    const n = w.sent.length;
    // How many it runs at once is set on the computer: only its name is changed here.
    const sized = await call(w, "PATCH", "/api/v3/user/runners/" + ID, {
      auth,
      body: { capacity: 2 },
    });
    expect(sized.status).toBe(422);
    const gone = await call(w, "DELETE", "/api/v3/user/runners/" + ID, {
      auth,
    });
    expect(gone.status).toBe(204);
    expect(
      w.sent
        .slice(n)
        .filter((s) => s.to === "account" || s.to === "runner-queue")
        .filter((s) => s.path !== "/rate/charge")
        .map((s) => [s.to, s.method, s.path]),
    ).toEqual([
      ["account", "DELETE", "/runners/" + ID],
      ["runner-queue", "POST", "/revoke"],
    ]);
  });

  it("says what its agents' folders hold where its queue does", async () => {
    const holds = { folders: [], more: 2 };
    const w = fakeWorld({
      account,
      runnerQueue: (s) => {
        const a = queue(s);
        return s.path === "/" && s.method === "GET" && a !== undefined
          ? { ...a, body: { ...Object(a.body), agentFolders: holds } }
          : a;
      },
    });
    const one = await call(w, "GET", "/api/v3/user/runners/" + ID, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(one.body).toMatchObject({ agent_folders: holds });
  });

  it("says who may start agents on a computer, and adds and removes a person or an agent by login", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const base = "/api/v3/user/runners/" + ID + "/allowed";
    const list = await call(w, "GET", base, { auth });
    expect(list.body).toEqual({ registered_by: "mona", allowed: [] });
    for (const path of [base + "/mona/scout", base + "/mona%2Fscout"]) {
      const added = await call(w, "PUT", path, { auth });
      expect(added.status, path).toBe(200);
      expect(added.body).toEqual({
        registered_by: "mona",
        allowed: [
          {
            login: "mona/scout",
            added_by: "mona",
            added_at: "1970-01-01T00:00:01Z",
          },
        ],
      });
    }
    const n = w.sent.length;
    expect(
      (await call(w, "DELETE", base + "/mona/scout", { auth })).status,
    ).toBe(200);
    expect(
      w.sent
        .slice(n)
        .filter((s) => s.to === "account" && s.path !== "/rate/charge"),
    ).toMatchObject([
      {
        method: "DELETE",
        path: "/runners/" + ID + "/allowed/" + String(SCOUT),
      },
    ]);
    expect((await call(w, "PUT", base + "/nobody/here", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "POST", base + "/mona", { auth })).status).toBe(405);
  });

  it("offers a computer for a repository's workflows and takes it off, on the page's checks and in its order", async () => {
    /** mona/diary: the repository decides who administers it (its fake here says yes). */
    const DIARY = { id: 700, owner_id: 101, name: "diary" };
    const offered: { repoId: number; fullName: string }[] = [];
    let addedBy = 102;
    let refused: string | null = null;
    const w = fakeWorld({
      repos: [DIARY],
      account: (s) =>
        s.path === "/runners/" + ID + "/allowed"
          ? { status: 200, body: { createdBy: addedBy, allowed: [] } }
          : account(s),
      runnerQueue: (s) => {
        if (s.path === "/workflows" && s.method === "GET")
          return {
            status: 200,
            body: {
              name: "studio",
              os: "macos",
              arch: "arm64",
              refused,
              repos: offered.map((r) => ({
                ...r,
                // Named from the directory, which has mona and not the caller.
                offeredBy: 101,
                offeredAt: 2000,
              })),
            },
          };
        if (s.path === "/workflows/repos/700" && s.method === "PUT") {
          offered.push({ repoId: 700, fullName: "mona/diary" });
          return {
            status: 200,
            body: {
              repoId: 700,
              fullName: "mona/diary",
              offeredBy: 102,
              offeredAt: 2000,
            },
          };
        }
        if (s.path === "/workflows/repos/700" && s.method === "DELETE") {
          offered.length = 0;
          return { status: 204, body: null };
        }
        return queue(s);
      },
      repo: (s) =>
        s.path === "/ci/computers/" + ID
          ? s.method === "PUT"
            ? { status: 200, body: {} }
            : { status: 204, body: null }
          : undefined,
    });
    const auth = "Bearer " + w.accounts.person.token;
    const base = "/api/v3/user/runners/" + ID + "/workflows";
    const writes = (from: number) =>
      w.sent
        .slice(from)
        .filter(
          (s) =>
            (s.to === "repo" || s.to === "runner-queue") && s.method !== "GET",
        )
        .map((s) => [s.to, s.method, s.path]);

    let n = w.sent.length;
    const put = await call(w, "PUT", base + "/mona/diary", { auth });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({
      id: 700,
      full_name: "mona/diary",
      offered_by: "hubot",
      offered_at: "1970-01-01T00:00:02Z",
    });
    // The repository's list first, so a change half done leaves the computer refusing.
    expect(writes(n)).toEqual([
      ["repo", "PUT", "/ci/computers/" + ID],
      ["runner-queue", "PUT", "/workflows/repos/700"],
    ]);
    const list = await call(w, "GET", base, { auth });
    expect(list.body).toEqual({
      name: "studio",
      os: "macos",
      arch: "arm64",
      refused: null,
      repositories: [
        {
          id: 700,
          full_name: "mona/diary",
          offered_by: "mona",
          offered_at: "1970-01-01T00:00:02Z",
        },
      ],
    });

    n = w.sent.length;
    expect(
      (await call(w, "DELETE", base + "/mona/diary", { auth })).status,
    ).toBe(204);
    // The computer's side first: it takes no more at once.
    expect(writes(n)).toEqual([
      ["runner-queue", "DELETE", "/workflows/repos/700"],
      ["repo", "DELETE", "/ci/computers/" + ID],
    ]);

    // Offered under that name before too, by one renamed since: the repository it names now is taken off.
    offered.push(
      { repoId: 650, fullName: "mona/diary" },
      { repoId: 700, fullName: "mona/diary" },
    );
    n = w.sent.length;
    expect(
      (await call(w, "DELETE", base + "/mona/diary", { auth })).status,
    ).toBe(204);
    expect(writes(n)[0]).toEqual([
      "runner-queue",
      "DELETE",
      "/workflows/repos/700",
    ]);

    // A repository nobody can see, and one that isn't there, answer alike, before anything is written.
    n = w.sent.length;
    expect(
      (await call(w, "PUT", base + "/mona/nowhere", { auth })).status,
    ).toBe(404);
    expect(writes(n)).toEqual([]);
    // A computer that takes no workflow jobs says why.
    refused = "Windows takes none yet";
    const no = await call(w, "PUT", base + "/mona/diary", { auth });
    expect(no.status).toBe(422);
    expect(JSON.stringify(no.body)).toContain("Windows takes none yet");
    refused = null;
    // Only whoever added the computer offers it: jobs run there as them.
    addedBy = 101;
    n = w.sent.length;
    expect((await call(w, "PUT", base + "/mona/diary", { auth })).status).toBe(
      403,
    );
    expect(writes(n)).toEqual([]);
    expect((await call(w, "POST", base + "/mona/diary", { auth })).status).toBe(
      405,
    ); // A fine-grained token learns no repository's name from it.
    const narrowed = await call(w, "GET", base, {
      auth: "Bearer " + w.accounts.narrow.token,
    });
    expect(narrowed.status).toBe(403);
  });

  it("makes a code, shows a join without its words, and says yes with the words from the computer", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const base = "/api/v3/user/runners/joins";
    const made = await call(w, "POST", base, { auth });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      id: JOIN,
      code: "ABCD-EFGH-JKLM",
      expires_at: "1970-01-01T00:15:00Z",
    });
    const seen = await call(w, "GET", base + "/" + JOIN, { auth });
    expect(seen.body).toEqual({
      id: JOIN,
      state: "ready",
      expires_at: "1970-01-01T00:15:00Z",
      computer: {
        name: "laptop",
        system: "macOS 26.1",
        ip: "192.0.2.1",
        place: "Lisbon, PT",
        answered_at: "1970-01-01T00:00:01Z",
      },
      runner_id: null,
    });
    for (const words of ["apple river stone", ["apple", "river", "stone"]]) {
      const n = w.sent.length;
      const yes = await call(w, "POST", base + "/" + JOIN + "/add", {
        auth,
        body: { words },
      });
      expect(yes.body).toMatchObject({ state: "adding", runner_id: ID });
      expect(
        w.sent
          .slice(n)
          .filter((s) => s.to === "account" && s.path !== "/rate/charge")
          .map((s) => s.body),
      ).toEqual([{ words: "apple river stone", others: [] }]);
    }
    for (const body of [{}, { words: "" }, { words: [1, 2, 3] }])
      expect(
        (await call(w, "POST", base + "/" + JOIN + "/add", { auth, body }))
          .status,
      ).toBe(422);
    expect(
      (await call(w, "POST", base + "/" + JOIN + "/refuse", { auth })).status,
    ).toBe(204);
    const org = await call(w, "POST", "/api/v3/orgs/acceptance/runners/joins", {
      auth,
    });
    expect(org.status).toBe(201);
    const n = w.sent.length;
    for (const path of [base + "/nope", base + "/" + JOIN + "/other"])
      expect((await call(w, "GET", path, { auth })).status, path).toBe(404);
    expect((await call(w, "DELETE", base, { auth })).status).toBe(405);
    expect(
      w.sent
        .slice(n)
        .filter((s) => s.to === "account" && s.path !== "/rate/charge"),
    ).toEqual([]);
  });

  it("refuses the anonymous, a malformed id and a missing org before auth", async () => {
    const w = world();
    expect((await call(w, "GET", "/api/v3/user/runners")).status).toBe(401);
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "GET", "/api/v3/user/runners/nope", { auth })).status,
    ).toBe(404);
    expect(
      (await call(w, "GET", "/api/v3/orgs/nobody/runners", { auth })).status,
    ).toBe(404);
    expect(outside(w)).toEqual([]);
    const org = await call(w, "GET", "/api/v3/orgs/acceptance/runners", {
      auth,
    });
    expect(org.status).toBe(200);
    expect(w.sent.find((s) => s.path === "/runners")?.name).toContain("1");
  });
});
