// main's account-making routes at main's paths, as scripts/backup.ts's restore calls them
// (src/rest/legacy-accounts-ops.ts; program tests/parity/backup.ts B-25).
import { describe, expect, it } from "vitest";
import {
  MADE_ACCOUNT_ID,
  claimAt,
  fakeWorld,
  instanceExportSeal,
} from "./fakes.ts";
import { call } from "./http.ts";

/** What POST /api/principals says with a person: how they get in. */
const SIGN_IN_LINK =
  'A person makes their own tokens once signed in. Give them a one-time sign-in link, from a session you signed in to: POST /api/admin/signin/links {"login":"octocat"}';

describe("POST /api/principals", () => {
  it("makes a person as a restore asks: no token, a site administrator's flag, their bio", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/principals", {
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

  it("makes a person in one request without their token, which only they make, and points to their sign-in link", async () => {
    for (const asked of [{}, { token: true }]) {
      const w = fakeWorld();
      const r = await call(w, "POST", "/api/principals", {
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

  it("rebuilds an agent at its owner with S(api, admin), its creator and its grant to come", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/builder",
        kind: "agent",
        owner: "mona",
        fullName: "Builder",
        token: false,
        restore: { creator: "mona", grant: "pending" },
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
    });
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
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
      const r = await call(w, "POST", "/api/principals", {
        auth: "Bearer " + run,
        body: { name: "mona/builder", owner: "mona", ...asked },
      });
      expect([r.status, r.body]).toMatchObject([201, { token: null }]);
      expect(w.sent.at(-1)?.body).toMatchObject({ token: false });
    }
    // The same request from the administrator themselves is answered one.
    const own = await call(w, "POST", "/api/principals", {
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
    const r = await call(w, "POST", "/api/principals", {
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
    expect(await claimAt(made, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    expect(w.sent.some((s) => s.path === "/agents/restore")).toBe(false);
    // Nobody but a site administrator: refused before the organization is asked.
    const other = fakeWorld();
    const refused = await call(other, "POST", "/api/principals", {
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
    // A person's agents have no placeholders.
    const persons = await call(fakeWorld(), "POST", "/api/principals", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        name: "mona/left",
        kind: "agent",
        owner: "mona",
        placeholder: true,
      },
    });
    expect(persons.status).toBe(422);
  });

  it('reads a backup\'s grant as main did: only null or absent is none, "empty" is empty, anything else is to come', async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const [restore, grant] of [
      [{ creator: null, grant: null }, null],
      [{ grant: "empty" }, "empty"],
      [{ grant: { permissions: {} } }, "pending"],
      [{ grant: false }, "pending"],
    ] as const) {
      await call(w, "POST", "/api/principals", {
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
      const r = await call(w, "POST", "/api/principals", {
        auth: "Bearer " + w.accounts[who].token,
        body: { name: "octocat", kind: "user" },
      });
      expect(r.status, who).toBe(403);
    }
    const none = await call(w, "POST", "/api/principals", {
      body: { name: "octocat", kind: "user" },
    });
    expect(none.status).toBe(401);
    expect(
      w.sent.some(
        (s) => s.path === "/service/accounts" || s.path === "/agents/restore",
      ),
    ).toBe(false);
  });

  it("answers 400 for a kind, a name or a body that isn't one, 422 for no such owner, 409 for a name taken", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      { name: "x", kind: "robot" },
      { name: "x".repeat(101), kind: "user" },
      { name: "-dash", kind: "user" },
      { name: "scout", owner: "mona" },
      { name: "hubot/scout", owner: "mona" },
      { name: "mona/-x", owner: "mona" },
      { name: "octocat", kind: "user", bio: "x".repeat(161) },
    ]) {
      const r = await call(w, "POST", "/api/principals", { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    for (const owner of ["nobody", "acceptance-agents/w"]) {
      const r = await call(w, "POST", "/api/principals", {
        auth,
        body: { name: owner + "/x", owner },
      });
      expect(r.status, owner).toBe(owner === "nobody" ? 422 : 400);
    }
    expect(
      (
        await call(w, "POST", "/api/principals", {
          auth,
          body: { name: "mona/taken", owner: "mona" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(w, "POST", "/api/principals", {
          auth,
          body: { name: "taken", kind: "user" },
        })
      ).status,
    ).toBe(409);
  });
});
