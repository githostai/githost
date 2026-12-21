// The people and agents a restore puts back (src/admin/admin-restored-accounts.ts), by the name a
// backup exports each under.
import { describe, expect, it } from "vitest";
import {
  MADE_ACCOUNT_ID,
  claimAt,
  fakeWorld,
  instanceExportSeal,
} from "./fakes.ts";
import { call } from "./http.ts";

/** What the route says with a person: how they get in. */
const SIGN_IN_LINK =
  'A person makes their own tokens once signed in. Give them a one-time sign-in link, from a session you signed in to: POST /api/admin/signin/links {"login":"octocat"}';

const PATH = "/api/admin/accounts/";

/** The new route, asked with a body as the old one took it: its name (or login) in the path, the rest as it was. */
function put(
  w: ReturnType<typeof fakeWorld>,
  init: { auth?: string; body: Readonly<Record<string, unknown>> },
) {
  const { name, login, kind: _kind, owner: _owner, ...rest } = init.body;
  return call(w, "PUT", PATH + encodeURIComponent(String(name ?? login)), {
    ...(init.auth === undefined ? {} : { auth: init.auth }),
    body: rest,
  });
}

describe("PUT /api/admin/accounts/:name", () => {
  it("refuses to say when an account was made for anyone but an instance restore", async () => {
    const w = fakeWorld();
    for (const body of [
      { name: "octocat", kind: "user", createdAt: 1_700_000_000_000 },
      { name: "acme/bot", kind: "agent", owner: "acme", createdAt: 1 },
    ]) {
      const r = await put(w, {
        auth: "Bearer " + w.accounts.admin.token,
        body,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(403);
    }
  });

  it("makes a person as a restore asks: no token, a site administrator's flag, their bio", async () => {
    const w = fakeWorld();
    const r = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "octocat",
        kind: "user",
        admin: true,
        fullName: "The Octocat",
        bio: "Restored",
        token: false,
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "octocat",
        kind: "user",
        admin: true,
        id: MADE_ACCOUNT_ID,
        type: "User",
        owner: null,
        token: null,
        message: SIGN_IN_LINK,
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["auth", "POST", "/service/accounts"],
      ["account", "PUT", "/site-admin"],
    ]);
    expect(w.sent[2]?.body).toEqual({
      login: "octocat",
      type: "User",
      name: "The Octocat",
      bio: "Restored",
    });
    expect(w.sent[3]?.name).toBe("a" + String(MADE_ACCOUNT_ID));
    expect(w.sent[3]?.body).toEqual({ siteAdmin: true });
  });

  it("makes a site administrator for one signed in, and no one at all on a token", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.adminToken.token;
    const refused = await put(w, {
      auth,
      body: { name: "octocat", admin: true },
    });
    expect([refused.status, refused.body]).toMatchObject([
      403,
      { type: "sign-in-required" },
    ]);
    expect(w.sent.map((s) => s.path)).not.toContain("/service/accounts");
    const person = await put(w, { auth, body: { name: "octocat" } });
    expect(person.status).toBe(201);
  });

  it("makes a person in one request without their token, which only they make, and points to their sign-in link", async () => {
    for (const asked of [{}, { token: true }]) {
      const w = fakeWorld();
      const r = await put(w, {
        auth: "Bearer " + w.accounts.admin.token,
        body: { login: "octocat", kind: "user", ...asked },
      });
      expect([r.status, r.body]).toEqual([
        201,
        {
          name: "octocat",
          kind: "user",
          admin: false,
          id: MADE_ACCOUNT_ID,
          type: "User",
          owner: null,
          token: null,
          message: SIGN_IN_LINK,
        },
      ]);
      expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
        ["auth", "POST", "/service/credentials/verify"],
        ["auth", "GET", "/service/site-admin"],
        ["auth", "POST", "/service/accounts"],
      ]);
    }
  });

  it("rebuilds an agent at its owner with S(api, admin) on the caller's seal, its creator and its grant to come", async () => {
    const w = fakeWorld();
    const r = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/builder",
        kind: "agent",
        owner: "mona",
        fullName: "Builder",
        token: false,
        restore: { creator: "mona", grant: "pending", may_start: true },
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "mona/builder",
        kind: "agent",
        admin: false,
        id: 2 ** 40 + 77,
        type: "Bot",
        owner: "mona",
        token: null,
        restore: { creator: "ok", grant: "pending" },
      },
    ]);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["account", "POST", "/agents/restore"],
    ]);
    const made = w.sent[3];
    if (made === undefined) throw new Error("no call");
    expect(made.name).toBe("a101");
    expect(made.body).toEqual({
      name: "builder",
      displayName: "Builder",
      creator: "mona",
      grant: "pending",
      token: false,
      stopped: null,
      mayStart: true,
      createdAt: null,
    });
    // On the caller's own seal, so auth sees whether it's the instance's restore (#188).
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "on",
    });
  });

  it("makes an agent stopped as the backup says, its time in milliseconds, and refuses a stop that isn't one (#197)", async () => {
    const w = fakeWorld();
    const stopped = {
      by: "mona",
      at: "2026-12-01T10:00:00.000Z",
      rank: "person",
      why: "spending too fast",
    };
    const r = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/held",
        owner: "mona",
        token: false,
        restore: { creator: "mona", grant: null, stopped, may_start: true },
      },
    });
    expect(r.status).toBe(201);
    expect(w.sent.at(-1)?.body).toMatchObject({
      name: "held",
      stopped: { ...stopped, at: Date.parse(stopped.at) },
    });
    const sent = w.sent.length;
    for (const bad of [
      { ...stopped, at: "yesterday" },
      { ...stopped, rank: "admin" },
      { ...stopped, by: 7 },
      "stopped",
    ]) {
      const refused = await put(w, {
        auth: "Bearer " + w.accounts.admin.token,
        body: {
          name: "mona/held2",
          owner: "mona",
          token: false,
          restore: {
            creator: "mona",
            grant: null,
            stopped: bad,
            may_start: true,
          },
        },
      });
      expect(refused.status, JSON.stringify(bad)).toBe(400);
    }
    // Refused before the owner is asked: nothing is made.
    expect(
      w.sent.slice(sent).filter((s) => s.path === "/agents/restore"),
    ).toEqual([]);
  });

  it("passes on when an agent's access ended, from the instance's restore alone: a time, null as never, absent as absent, and refuses one that isn't a time (#188)", async () => {
    const w = fakeWorld({
      engine: (s) =>
        s.path.startsWith("/restore/running")
          ? { status: 200, body: { running: true } }
          : undefined,
    });
    const seal = await instanceExportSeal({
      purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10",
      forId: 101,
    });
    const restoreWith = (name: string, more: object, auth = "Bearer " + seal) =>
      put(w, {
        auth,
        body: {
          name: "mona/" + name,
          owner: "mona",
          token: false,
          restore: { creator: "mona", grant: null, may_start: true, ...more },
        },
      });
    const ended = "2026-12-01T10:00:00.000Z";
    expect((await restoreWith("ended", { endedAt: ended })).status).toBe(201);
    expect(w.sent.at(-1)?.body).toMatchObject({
      name: "ended",
      endedAt: Date.parse(ended),
    });
    expect((await restoreWith("never", { endedAt: null })).status).toBe(201);
    expect(w.sent.at(-1)?.body).toMatchObject({ name: "never", endedAt: null });
    expect((await restoreWith("unsaid", {})).status).toBe(201);
    expect(w.sent.at(-1)?.body).not.toHaveProperty("endedAt");
    const sent = w.sent.length;
    for (const bad of ["yesterday", 1_500, "1970-01-01T00:00:00.000Z", {}]) {
      const refused = await restoreWith("garbled", { endedAt: bad });
      expect(refused.status, JSON.stringify(bad)).toBe(400);
    }
    // A site administrator's own request doesn't carry an end: its home would skip reading an ending.
    const admin = await restoreWith(
      "theirs",
      { endedAt: null },
      "Bearer " + w.accounts.admin.token,
    );
    expect(admin.status).toBe(403);
    expect(
      w.sent.slice(sent).filter((s) => s.path === "/agents/restore"),
    ).toEqual([]);
  });

  it("refuses a restore whose may_start isn't true or false, before the owner is asked (#530)", async () => {
    const w = fakeWorld();
    for (const bad of ["false", 0, null, undefined]) {
      const refused = await put(w, {
        auth: "Bearer " + w.accounts.admin.token,
        body: {
          name: "mona/torn",
          owner: "mona",
          token: false,
          restore: { creator: "mona", grant: null, may_start: bad },
        },
      });
      expect(refused.status, String(bad)).toBe(400);
    }
    expect(w.sent.filter((s) => s.path === "/agents/restore")).toEqual([]);
  });

  it("makes an administrator and links an identity for the instance's restore while it runs, and nothing after", async () => {
    let running = true;
    const w = fakeWorld({
      engine: (s) =>
        s.path.startsWith("/restore/running")
          ? { status: 200, body: { running } }
          : undefined,
    });
    const auth =
      "Bearer " +
      (await instanceExportSeal({
        purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d11",
        forId: 101,
      }));
    const both = async () => [
      (await put(w, { auth, body: { name: "octocat", admin: true } })).status,
      (
        await call(w, "POST", "/api/admin/accounts/mona/identities", {
          auth,
          body: {
            provider: "github",
            issuer: "https://github.com",
            subject: "583231",
          },
        })
      ).status,
    ];
    expect(await both()).toEqual([201, 201]);
    running = false;
    const sent = w.sent.length;
    expect(await both()).toEqual([403, 403]);
    // The engine is asked each time, and nothing goes on to auth or an account.
    expect(w.sent.slice(sent).map((s) => s.path.split("?")[0])).toEqual([
      "/restore/running",
      "/restore/running",
    ]);
  });

  it("never gives the instance's restore an agent's token, though it asks for one", async () => {
    const w = fakeWorld({
      engine: (s) =>
        s.path.startsWith("/restore/running")
          ? { status: 200, body: { running: true } }
          : undefined,
    });
    const run = await instanceExportSeal({
      purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10",
      forId: 101,
    });
    for (const asked of [{ token: true }, {}]) {
      const r = await put(w, {
        auth: "Bearer " + run,
        body: { name: "mona/builder", owner: "mona", ...asked },
      });
      expect([r.status, r.body]).toMatchObject([201, { token: null }]);
      expect(w.sent.at(-1)?.body).toMatchObject({ token: false });
    }
    // The same request from the administrator themselves is answered one.
    const own = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { name: "mona/builder", owner: "mona", token: true },
    });
    expect(typeof (own.body as { token?: unknown }).token).toBe("string");
  });

  it("names a retired agent of an organization for a backup's history: a placeholder, with S(api, admin) and no token", async () => {
    const answer = {
      status: 201,
      body: {
        agent: {
          accountId: 2 ** 40 + 7,
          ownerId: 3,
          name: "left",
          login: "octo-org/left",
          revoked: false,
        },
        created: true,
      },
    };
    const w = fakeWorld({
      account: (s) => (s.path === "/agents/placeholders" ? answer : undefined),
    });
    const r = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "octo-org/left",
        kind: "agent",
        owner: "octo-org",
        placeholder: true,
      },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        name: "octo-org/left",
        kind: "agent",
        admin: false,
        id: 2 ** 40 + 7,
        type: "Bot",
        owner: "octo-org",
        token: null,
        placeholder: true,
      },
    ]);
    const made = w.sent.find((s) => s.path === "/agents/placeholders");
    if (made === undefined) throw new Error("no call");
    expect(made.body).toEqual({ name: "left", createdAt: null });
    // The ids it had are the instance's restore's to say, not an administrator's.
    const ids = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "octo-org/left",
        placeholder: true,
        formerIds: [2 ** 40 + 3],
      },
    });
    expect(ids.status).toBe(403);
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    expect(w.sent.some((s) => s.path === "/agents/restore")).toBe(false);
    // Nobody but a site administrator: refused before the organization is asked.
    const other = fakeWorld();
    const refused = await put(other, {
      auth: "Bearer " + other.accounts.person.token,
      body: {
        name: "octo-org/left",
        kind: "agent",
        owner: "octo-org",
        placeholder: true,
      },
    });
    expect(refused.status).toBe(403);
    expect(other.sent.some((s) => s.path === "/agents/placeholders")).toBe(
      false,
    );
    // A person's too (githost#596).
    const persons = await put(w, {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/left",
        kind: "agent",
        owner: "mona",
        placeholder: true,
      },
    });
    expect(persons.status).toBe(201);
  });

  it('reads a backup\'s grant as main did: only null or absent is none, "empty" is empty, anything else is to come', async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const [restore, grant] of [
      [{ creator: null, grant: null, may_start: true }, null],
      [{ grant: "empty", may_start: true }, "empty"],
      [{ grant: { permissions: {} }, may_start: true }, "pending"],
      [{ grant: false, may_start: true }, "pending"],
    ] as const) {
      await put(w, {
        auth,
        body: { name: "mona/x", owner: "mona", restore },
      });
      expect(w.sent.at(-1)?.body, JSON.stringify(restore)).toMatchObject({
        grant,
        creator: null,
        token: true,
      });
    }
  });

  it("is for site administrators only: 403 for a person or an agent, 401 for none", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent"] as const) {
      const r = await put(w, {
        auth: "Bearer " + w.accounts[who].token,
        body: { name: "octocat", kind: "user" },
      });
      expect(r.status, who).toBe(403);
    }
    const none = await put(w, {
      body: { name: "octocat", kind: "user" },
    });
    expect(none.status).toBe(401);
    expect(
      w.sent.some(
        (s) => s.path === "/service/accounts" || s.path === "/agents/restore",
      ),
    ).toBe(false);
  });

  it("answers 400 for a name or a body that isn't one, 422 for no such owner, 409 for a name taken", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const [name, body] of [
      ["octocat", []],
      ["x".repeat(101), {}],
      ["-dash", {}],
      ["mona/-x", {}],
      ["octocat", { bio: "x".repeat(161) }],
    ] as const) {
      const r = await call(w, "PUT", PATH + encodeURIComponent(name), {
        auth,
        body,
      });
      expect(r.status, name + " " + JSON.stringify(body)).toBe(400);
    }
    expect((await put(w, { auth, body: { name: "nobody/x" } })).status).toBe(
      422,
    );
    expect((await put(w, { auth, body: { name: "mona/taken" } })).status).toBe(
      409,
    );
    expect((await put(w, { auth, body: { name: "taken" } })).status).toBe(409);
  });

  it("answers 405 for another method", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PATH + "octocat", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {},
    });
    expect(r.status).toBe(405);
  });
});

describe("POST /api/admin/accounts/:login/settings", () => {
  const limits = {
    caps: { agents: 2_000 },
    jobs: 40,
    sessions: null,
    machineMicros: null,
    ownMachineMicros: null,
  };
  const issueTypes = { last: 3, types: [] };
  const running = () =>
    fakeWorld({
      engine: (s) =>
        s.path.startsWith("/restore/running")
          ? { status: 200, body: { running: true } }
          : undefined,
    });
  const restore = () =>
    instanceExportSeal({
      purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10",
      forId: 101,
    });

  it("puts back an account's caps at its Account, and the rest at its Tenant, for the restore", async () => {
    const w = running();
    const r = await call(w, "POST", PATH + "acceptance/settings", {
      auth: "Bearer " + (await restore()),
      body: { limits, issueTypes },
    });
    expect(r.status).toBe(204);
    const sent = w.sent.filter((s) => s.to === "account" || s.to === "tenant");
    expect(sent.map((s) => [s.to, s.method, s.path, s.body])).toEqual([
      [
        "account",
        "PUT",
        "/caps",
        { caps: limits.caps, reason: "Restored from a backup" },
      ],
      [
        "tenant",
        "POST",
        "/settings/backup",
        {
          issueTypes,
          limits: {
            jobs: 40,
            sessions: null,
            machineMicros: null,
            ownMachineMicros: null,
          },
        },
      ],
    ]);
    const tenant = sent[1];
    if (tenant === undefined) throw new Error("no call to the Tenant");
    expect(await claimAt(tenant, "repo")).toEqual({
      iss: "api",
      purpose: "instance-restore",
      acting: "for",
    });
  });

  it("asks the Account nothing when no cap was set, and refuses an agent's", async () => {
    const w = running();
    const auth = "Bearer " + (await restore());
    const body = { limits: { ...limits, caps: {} }, issueTypes: null };
    expect(
      (await call(w, "POST", PATH + "mona/settings", { auth, body })).status,
    ).toBe(204);
    expect(w.sent.some((s) => s.path === "/caps")).toBe(false);
    expect(
      (await call(w, "POST", PATH + "mona%2Fscout/settings", { auth, body }))
        .status,
    ).toBe(422);
  });

  it("is the restore's alone, as the statuses' is: an administrator's own token is refused", async () => {
    const w = running();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const [path, body] of [
      ["mona/settings", { limits, issueTypes: null }],
      ["mona/statuses", { statuses: [] }],
      ["mona/audit", { top: 0, entries: [], names: [], named: {} }],
    ] as const) {
      const r = await call(w, "POST", PATH + path, { auth, body });
      expect([path, r.status]).toEqual([path, 403]);
    }
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });
});

describe("the invitations and makers a restore puts back (#197)", () => {
  const running = () =>
    fakeWorld({
      engine: (s) =>
        s.path.startsWith("/restore/running")
          ? { status: 200, body: { running: true } }
          : undefined,
    });
  const asRestore = async () =>
    "Bearer " +
    (await instanceExportSeal({
      purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10",
      forId: 101,
    }));
  const one = (login: string, by: string) => ({
    login,
    role: "write",
    refs: null,
    paths: ["docs/"],
    by,
    createdAt: 1,
    expiresAt: 2,
  });
  const REPO = "/api/admin/repos/acceptance%2Fpin/";

  it("names each side by this instance's ids, and says whom it couldn't", async () => {
    const w = running();
    const r = await call(w, "POST", REPO + "invitations", {
      auth: await asRestore(),
      body: {
        invitations: [
          one("Mona/Scout", "mona"),
          one("nobody", "mona"),
          one("mona", "gone"),
          // An organization is nobody to invite.
          one("acceptance", "mona"),
        ],
      },
    });
    expect([r.status, r.body]).toEqual([
      200,
      {
        restored: 1,
        unresolved: [
          { login: "nobody", missing: "nobody" },
          { login: "mona", missing: "gone" },
          { login: "acceptance", missing: "acceptance" },
        ],
      },
    ]);
    const sent = w.sent.filter((s) => s.to === "tenant");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/reach/waiting"],
    ]);
    expect(sent[0]?.body).toMatchObject({
      invitations: [{ invitedBy: 101, role: "write", paths: ["docs/"] }],
    });
    const [tenant] = sent;
    if (tenant === undefined) throw new Error("no call to the Tenant");
    expect(await claimAt(tenant, "repo")).toEqual({
      iss: "api",
      purpose: "instance-restore",
      acting: "for",
    });
  });

  it("takes as a maker only an agent of the repository's own owner", async () => {
    const w = running();
    const r = await call(w, "POST", REPO + "makers", {
      auth: await asRestore(),
      // mona's agent, and the repository is acceptance's.
      body: { agents: ["mona/scout", "acceptance/nobody"] },
    });
    expect([r.status, r.body]).toEqual([
      200,
      { unresolved: ["mona/scout", "acceptance/nobody"] },
    ]);
  });

  it("sets what a restored agent's home keeps of it, its end and the repositories that gave it keys, the restore's alone (#188)", async () => {
    const w = running();
    const path = "/api/admin/accounts/mona%2Fscout/home";
    const ended = "2026-12-01T10:00:00.000Z";
    const r = await call(w, "PUT", path, {
      auth: await asRestore(),
      body: { endedAt: ended, keyRepos: ["acceptance/pin"] },
    });
    expect(r.status).toBe(204);
    const sent = w.sent.filter((s) => s.to === "tenant");
    expect(sent.map((s) => [s.method, s.name])).toEqual([["PUT", "t101"]]);
    expect(sent[0]?.path).toMatch(/^\/reach\/grants\/\d+\/backup$/);
    expect(sent[0]?.body).toMatchObject({
      endedAt: Date.parse(ended),
      keyRepos: [expect.any(Number)],
    });
    const [tenant] = sent;
    if (tenant === undefined) throw new Error("no call to the Tenant");
    expect(await claimAt(tenant, "repo")).toEqual({
      iss: "api",
      purpose: "instance-restore",
      acting: "for",
    });
    // Never ended there: none here. Absent: the end there stays as it is.
    for (const [body, told] of [
      [
        { endedAt: null, keyRepos: [] },
        { endedAt: null, keyRepos: [] },
      ],
      [{ keyRepos: [] }, { keyRepos: [] }],
    ] as const) {
      expect(
        (await call(w, "PUT", path, { auth: await asRestore(), body })).status,
      ).toBe(204);
      expect(w.sent.at(-1)?.body).toEqual(told);
    }
    // An earlier end gives back what was given since: a site administrator's token doesn't move it.
    const before = w.sent.length;
    const admin = await call(w, "PUT", path, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { endedAt: null, keyRepos: [] },
    });
    expect(admin.status).toBe(403);
    for (const body of [
      { endedAt: "yesterday", keyRepos: [] },
      { endedAt: 1_500, keyRepos: [] },
      {},
      { keyRepos: ["pin"] },
    ])
      expect(
        (await call(w, "PUT", path, { auth: await asRestore(), body })).status,
        JSON.stringify(body),
      ).toBe(422);
    expect(
      (
        await call(w, "PUT", "/api/admin/accounts/mona/home", {
          auth: await asRestore(),
          body: { keyRepos: [] },
        })
      ).status,
    ).toBe(422);
    expect(w.sent.slice(before).filter((s) => s.to === "tenant")).toEqual([]);
  });

  it("is the restore's alone, and takes nothing malformed", async () => {
    const w = running();
    const paths = [
      "/api/admin/orgs/acceptance/invitations",
      REPO + "invitations",
      REPO + "makers",
    ];
    for (const path of paths)
      expect(
        (
          await call(w, "POST", path, {
            auth: "Bearer " + w.accounts.admin.token,
            body: { invitations: [], agents: [] },
          })
        ).status,
      ).toBe(403);
    for (const path of paths)
      for (const body of [
        {},
        { invitations: [{ login: "mona" }], agents: [1] },
      ])
        expect(
          (await call(w, "POST", path, { auth: await asRestore(), body }))
            .status,
        ).toBe(422);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });
});
