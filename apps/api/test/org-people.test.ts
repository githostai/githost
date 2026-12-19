// An org's people and teams at main's paths (rest/org-people-ops.ts), as scripts/backup.ts's
// accounts half reads and restores them (program tests/parity/backup.ts B-26..B-30). The fake
// world's org is `acceptance` (1): hubot (102) is its member, mona (101) the site administrator
// outside it, and its one team is `core` (7), with mona on it.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import {
  MADE_ACCOUNT_ID,
  claimAt,
  fakeWorld,
  type FakeWorld,
} from "./fakes.ts";
import { call } from "./http.ts";

const ORG = "/api/orgs/acceptance";

/** The route's declared bound. */
function bound(method: string, path: string): number {
  const r = API_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

const tenantCalls = (w: FakeWorld): string[] =>
  w.sent.filter((s) => s.to === "tenant").map((s) => s.method + " " + s.path);

describe("an org's people and teams at main's paths", () => {
  it("lists members, teams and a team's members to a site administrator outside the org, on S(api, admin), within each bound", async () => {
    const reads = [
      [
        ORG + "/members?limit=500",
        "/api/orgs/:org/members",
        [{ login: "mona", role: "owner" }],
      ],
      [
        ORG + "/teams",
        "/api/orgs/:org/teams",
        [{ slug: "core", name: "Core", members: 1 }],
      ],
      [
        ORG + "/teams/core/members",
        "/api/orgs/:org/teams/:slug/members",
        [{ login: "mona", role: "member" }],
      ],
    ] as const;
    for (const [path, route, body] of reads) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect([path, r.status, r.body]).toEqual([path, 200, body]);
      expect(w.subrequests()).toBeLessThanOrEqual(bound("GET", route));
      // Her own seal is refused (404 outside); auth says she's an administrator; the read goes on
      // api's admin claim.
      expect(w.sent.some((s) => s.path === "/service/site-admin")).toBe(true);
      const last = w.sent.filter((s) => s.to === "tenant").at(-1);
      if (last === undefined) throw new Error("no Tenant call");
      expect(await claimAt(last, "repo")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
    }
  });

  it("lists them to a member on their own seal, without asking auth", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", ORG + "/teams", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(w.sent.some((s) => s.path === "/service/site-admin")).toBe(false);
    expect(tenantCalls(w)).toEqual([
      "POST /reach/members/which",
      "GET /reach/teams?after=0&limit=100",
    ]);
  });

  it("answers 404 to anyone outside who isn't an administrator, and for no such organization or team", async () => {
    const w = fakeWorld();
    expect((await call(w, "GET", ORG + "/members")).status).toBe(404);
    expect(
      (
        await call(w, "GET", ORG + "/teams", {
          auth: "Bearer " + w.accounts.agent.token,
        })
      ).status,
    ).toBe(404);
    const admin = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/orgs/mona/members", { auth: admin })).status,
    ).toBe(404);
    expect(
      (await call(w, "GET", ORG + "/teams/nope/members", { auth: admin }))
        .status,
    ).toBe(404);
  });

  it("makes a team and adds its member for an administrator (B-29, B-30), refusing a member 403", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const made = await call(w, "POST", ORG + "/teams", {
      auth,
      body: { name: "Core Team" },
    });
    expect([made.status, made.body]).toEqual([
      201,
      { slug: "core-team", name: "Core Team" },
    ]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("POST", "/api/orgs/:org/teams"),
    );
    const before = w.subrequests();
    const added = await call(w, "PUT", ORG + "/teams/core/members/Mona", {
      auth,
    });
    expect([added.status, added.body]).toEqual([
      200,
      { slug: "core", login: "mona", role: "member" },
    ]);
    expect(w.subrequests() - before).toBeLessThanOrEqual(
      bound("PUT", "/api/orgs/:org/teams/:slug/members/:login"),
    );
    // A backup's restore gives a maintainer back as one; another role is 400, before the Tenant's write.
    const kept = await call(w, "PUT", ORG + "/teams/core/members/Mona", {
      auth,
      body: { role: "maintainer" },
    });
    expect([kept.status, kept.body]).toEqual([
      200,
      { slug: "core", login: "mona", role: "maintainer" },
    ]);
    expect(
      w.sent.filter((s) => s.to === "tenant" && s.method === "PUT").at(-1)
        ?.body,
    ).toEqual({ role: "maintainer" });
    expect(
      (
        await call(w, "PUT", ORG + "/teams/core/members/Mona", {
          auth,
          body: { role: "owner" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(w, "PUT", ORG + "/teams/core/members/acceptance-agents", {
          auth,
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(w, "PUT", ORG + "/teams/nope/members/mona", { auth })).status,
    ).toBe(404);
    for (const body of [{}, { name: "" }, { name: "x", slug: "Not A Slug" }])
      expect(
        (await call(w, "POST", ORG + "/teams", { auth, body })).status,
      ).toBe(400);
    const member = "Bearer " + w.accounts.person.token;
    expect(
      (
        await call(w, "POST", ORG + "/teams", {
          auth: member,
          body: { name: "x" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(w, "PUT", ORG + "/teams/core/members/mona", { auth: member }))
        .status,
    ).toBe(403);
  });
});

describe("an administrator's restored member (PUT /api/admin/orgs/:org/members/:login, B-26)", () => {
  const PATH = "/api/admin/orgs/acceptance/members/Acceptance-Agents";

  it("adds the member with their role, with no invitation, on the Tenant's restore route", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "owner" },
    });
    expect([r.status, r.body]).toEqual([
      200,
      { login: "acceptance-agents", role: "owner", restore: true },
    ]);
    expect(tenantCalls(w)).toEqual(["PUT /reach/members/2/restore"]);
    const put = w.sent.at(-1);
    if (put === undefined) throw new Error("no call");
    expect(put.name).toBe("t1");
    expect(await claimAt(put, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PUT", "/api/admin/orgs/:org/members/:login"),
    );
  });

  it("refuses a role (400), no such org or person (404), and everyone but an administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "PUT", PATH, { auth, body: { role: "admin" } })).status,
    ).toBe(400);
    for (const path of [
      "/api/admin/orgs/mona/members/acceptance-agents",
      "/api/admin/orgs/acceptance/members/nobody",
      "/api/admin/orgs/acceptance/members/acceptance",
    ])
      expect(
        (await call(w, "PUT", path, { auth, body: { role: "member" } })).status,
      ).toBe(404);
    expect(
      (await call(w, "PUT", PATH, { body: { role: "member" } })).status,
    ).toBe(401);
    for (const who of ["person", "agent"] as const)
      expect(
        (
          await call(w, "PUT", PATH, {
            auth: "Bearer " + w.accounts[who].token,
            body: { role: "member" },
          })
        ).status,
      ).toBe(403);
    expect(tenantCalls(w)).toEqual([]);
  });
});

describe("a team's grant on an org's repository (B-13)", () => {
  const GRANT = "/api/repos/acceptance%2Fpin/teams/core";

  it("grants it for a site administrator outside the org, on S(api, admin), within its bound", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", GRANT, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "push" },
    });
    expect([r.status, r.body]).toEqual([200, { slug: "core", role: "write" }]);
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("PUT", "/api/repos/:repo/teams/:slug"),
    );
    const put = w.sent.find(
      (s) => s.method === "PUT" && s.path === "/reach/teams/7/grants/501",
    );
    if (put === undefined) throw new Error("no grant");
    expect(put.body).toEqual({ role: "write", refs: null, paths: null });
    expect(await claimAt(put, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a member 403, anyone outside 404, a team or repository that isn't one 404, a role 400", async () => {
    const w = fakeWorld();
    const admin = "Bearer " + w.accounts.admin.token;
    const put = async (path: string, auth: string, role: unknown) =>
      (await call(w, "PUT", path, { auth, body: { role } })).status;
    expect(await put(GRANT, "Bearer " + w.accounts.person.token, "read")).toBe(
      403,
    );
    expect(await put(GRANT, "Bearer " + w.accounts.agent.token, "read")).toBe(
      404,
    );
    expect(
      await put("/api/repos/acceptance%2Fpin/teams/none", admin, "read"),
    ).toBe(404);
    expect(
      await put("/api/repos/acceptance%2Fnone/teams/core", admin, "read"),
    ).toBe(404);
    expect(await put(GRANT, admin, "owner")).toBe(400);
    const limited = await call(w, "PUT", GRANT, {
      auth: admin,
      body: { role: "write", refs: ["main"] },
    });
    expect(limited.status).toBe(422);
    expect(
      w.sent.some((s) => s.method === "PUT" && s.path.includes("/grants/")),
    ).toBe(false);
    expect((await call(w, "GET", GRANT, { auth: admin })).status).toBe(405);
  });
});

describe("an org's audit log (GET /api/v3/orgs/:org/audit-log)", () => {
  const LOG = "/api/v3/orgs/acceptance/audit-log";

  it("gives a site administrator the entries in GitHub's keys, filtered and Link-paged by `before`, within its bound", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", LOG + "?why=repository-made&per_page=1", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      expect.objectContaining({
        "@timestamp": 1_700_000_000_000,
        _document_id: "9",
        action: "role",
        why: "repository-made",
        actor: "mona",
        actor_id: 101,
        org: "acceptance",
        repo: "acceptance/pin",
        repo_id: 501,
        user: "mona",
        origin: "r501",
      }),
    ]);
    expect(r.headers.get("link")).toContain("before=9");
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/v3/orgs/:org/audit-log"),
    );
    expect(tenantCalls(w).at(-1)).toBe(
      "GET /audit?limit=1&why=repository-made",
    );
    const last = w.sent.filter((s) => s.to === "tenant").at(-1);
    if (last === undefined) throw new Error("no Tenant call");
    expect(await claimAt(last, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a member and anyone outside 403 in GitHub's words, signed out 401, an org that isn't there 404, and a filter that isn't a word 400", async () => {
    const w = fakeWorld();
    for (const who of [w.accounts.person, w.accounts.agent]) {
      const r = await call(w, "GET", LOG, { auth: "Bearer " + who.token });
      expect(r.status).toBe(403);
      expect(r.body).toEqual(
        expect.objectContaining({
          message: "Must have admin rights to Repository.",
        }),
      );
    }
    expect((await call(w, "GET", LOG)).status).toBe(401);
    expect(
      (
        await call(w, "GET", "/api/v3/orgs/no-such-org/audit-log", {
          auth: "Bearer " + w.accounts.agent.token,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(w, "GET", LOG + "?what=Role%20x", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(400);
    expect(tenantCalls(w).some((p) => p.startsWith("GET /audit"))).toBe(false);
  });
});

describe("an organization backed up and restored (/api/admin/orgs, admin/admin-orgs.ts)", () => {
  const AT = "/api/admin/orgs/acceptance";
  const AS_ADMIN = { iss: "api", purpose: "admin", acting: "for" } as const;

  it("lists members, teams and a team's members with their roles, on S(api, admin)", async () => {
    for (const [path, body] of [
      [
        AT + "/members",
        [{ id: 101, login: "mona", role: "owner", retired: false }],
      ],
      [AT + "/teams", [{ id: 7, slug: "core", name: "Core", members: 1 }]],
      [
        AT + "/teams/core/members",
        [{ id: 101, login: "mona", role: "member", retired: false }],
      ],
    ] as const) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect([path, r.status, r.body]).toEqual([path, 200, body]);
      for (const s of w.sent.filter((x) => x.to === "tenant"))
        expect(await claimAt(s, "repo")).toEqual(AS_ADMIN);
    }
  });

  it("answers every member, marking a retired agent and one the directory can't name, so no page is cut short", async () => {
    const gone = 2 ** 40 + 1026;
    const members = [
      { accountId: 101, role: "owner", state: "active" },
      { accountId: 999, role: "member", state: "active" },
      { accountId: gone, role: "member", state: "active" },
    ] as const;
    const w = fakeWorld({
      tenant: (s) =>
        s.path.startsWith("/reach/members?")
          ? {
              status: 200,
              body: { members, next: "more", cursor: null, total: 4 },
            }
          : undefined,
    });
    const r = await call(w, "GET", AT + "/members?limit=3", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.body).toEqual([
      { id: 101, login: "mona", role: "owner", retired: false },
      { id: 999, login: null, role: "member", retired: false },
      { id: gone, login: "mona/gone", role: "member", retired: true },
    ]);
    expect(r.headers.get("link")).toContain("after=" + String(gone));
    expect(w.subrequests()).toBeLessThanOrEqual(
      bound("GET", "/api/admin/orgs/:org/members"),
    );
  });

  it("pages by id, which a rename, a retired agent or a deleted team can't lose; 400 for a name", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const path of ["/members", "/teams", "/teams/core/members"]) {
      // An id nothing has any more is still a place in the list.
      const r = await call(w, "GET", AT + path + "?after=999999&limit=5", {
        auth,
      });
      expect([path, r.status]).toEqual([path, 200]);
      expect(w.sent.filter((s) => s.to === "tenant").at(-1)?.path).toContain(
        "after=999999&limit=5",
      );
      expect(
        (await call(w, "GET", AT + path + "?after=mona", { auth })).status,
        path,
      ).toBe(400);
    }
  });

  it("makes an organization with no owner, its bio and its base role, read unless given", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "POST", "/api/admin/orgs", {
      auth,
      body: { login: "octo-labs", fullName: "Octo Labs", bio: "Back" },
    });
    expect([r.status, r.body]).toEqual([
      201,
      {
        login: "octo-labs",
        id: MADE_ACCOUNT_ID,
        type: "Organization",
        baseRole: "read",
      },
    ]);
    expect(w.sent.find((s) => s.path === "/service/accounts")?.body).toEqual({
      login: "octo-labs",
      type: "Organization",
      name: "Octo Labs",
      bio: "Back",
      ownerless: true,
    });
    const base = w.sent.at(-1);
    if (base === undefined) throw new Error("no call");
    expect([base.name, base.path, base.body]).toEqual([
      "t" + String(MADE_ACCOUNT_ID),
      "/reach/restore/base",
      { base: "read", why: "restored" },
    ]);
    expect(await claimAt(base, "repo")).toEqual(AS_ADMIN);
    const none = await call(w, "POST", "/api/admin/orgs", {
      auth,
      body: { login: "quiet", baseRole: "none" },
    });
    expect(none.body).toMatchObject({ baseRole: "none" });
    expect(w.sent.at(-1)?.body).toEqual({
      base: null,
      why: "restored",
    });
    for (const [body, status] of [
      [{}, 400],
      [{ login: "not a login" }, 400],
      [{ login: "x", baseRole: "owner" }, 400],
      [{ login: "x", owners: ["mona"] }, 422],
    ] as const)
      expect(
        (await call(w, "POST", "/api/admin/orgs", { auth, body })).status,
        JSON.stringify(body),
      ).toBe(status);
  });

  it("puts back a team under its slug, a maintainer, and the team's role on a repository", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const put = async (path: string, body: unknown) => {
      const r = await call(w, "PUT", AT + path, { auth, body });
      return [r.status, r.body];
    };
    const made = await call(w, "POST", AT + "/teams", {
      auth,
      body: { name: "The Core Team", slug: "kept" },
    });
    expect([made.status, made.body]).toEqual([
      201,
      { slug: "kept", name: "The Core Team" },
    ]);
    expect(
      (await call(w, "POST", AT + "/teams", { auth, body: { name: "x" } }))
        .status,
    ).toBe(400);
    expect(
      await put("/teams/core/members/Mona", { role: "maintainer" }),
    ).toEqual([200, { slug: "core", login: "mona", role: "maintainer" }]);
    expect(await put("/teams/core/repos/pin", { role: "write" })).toEqual([
      200,
      { slug: "core", role: "write" },
    ]);
    const grant = w.sent.at(-1);
    if (grant === undefined) throw new Error("no call");
    expect([grant.path, grant.body]).toEqual([
      "/reach/teams/7/grants/501",
      { role: "write", refs: null, paths: null },
    ]);
    expect(await claimAt(grant, "repo")).toEqual(AS_ADMIN);
    for (const [path, body, status] of [
      ["/teams/core/members/mona", { role: "owner" }, 400],
      ["/teams/core/members/acceptance-agents", {}, 422],
      ["/teams/none/members/mona", {}, 404],
      ["/teams/none/repos/pin", { role: "read" }, 404],
      ["/teams/core/repos/none", { role: "read" }, 404],
      ["/teams/core/repos/pin", { role: "owner" }, 400],
      ["/teams/core/repos/pin", { role: "read", refs: ["main"] }, 422],
    ] as const)
      expect([path, (await put(path, body))[0]]).toEqual([path, status]);
  });

  it("is a site administrator's alone: 401 signed out, 403 for a member and an agent, before the Tenant", async () => {
    const w = fakeWorld();
    for (const [method, path, body] of [
      ["POST", "/api/admin/orgs", { login: "x" }],
      ["GET", AT + "/members", undefined],
      ["GET", AT + "/teams", undefined],
      ["POST", AT + "/teams", { name: "x", slug: "x" }],
      ["GET", AT + "/teams/core/members", undefined],
      ["PUT", AT + "/teams/core/members/mona", {}],
      ["PUT", AT + "/teams/core/repos/pin", { role: "read" }],
    ] as const) {
      expect((await call(w, method, path, { body })).status, path).toBe(401);
      for (const who of ["person", "agent"] as const)
        expect(
          (
            await call(w, method, path, {
              auth: "Bearer " + w.accounts[who].token,
              body,
            })
          ).status,
          who + " " + path,
        ).toBe(403);
    }
    expect(tenantCalls(w)).toEqual([]);
    expect(w.sent.some((s) => s.path === "/service/accounts")).toBe(false);
  });
});
