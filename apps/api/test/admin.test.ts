// An administrator's sign-in links (src/admin): the caller authenticated once at auth, then auth's
// `/service/signin/links` routes with S(api, admin) acting for the caller, where auth decides who's
// a site administrator. api refuses on sight what can't be one's own full credential.
import type { Meter } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import {
  CHECKED,
  claimAt,
  fakeWorld,
  field,
  newToken,
  RECLAIM_STATE,
} from "./fakes.ts";
import { agentAccount } from "./agent-fakes.ts";
import { API_ROUTES } from "../src/routes.ts";
import { call } from "./http.ts";

const LINKS = "/api/admin/signin/links";

describe("POST /api/admin/signin/links", () => {
  it("verifies the caller, then asks auth for the link acting for them: 201 {login, url, expiresAt}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot", hours: 2 },
    });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      login: "hubot",
      url: "http://localhost:7800/signin/link?code=c0de",
      expiresAt: "2026-12-15T00:00:00.000Z",
    });
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/service/credentials/verify"],
      ["POST", "/service/signin/links"],
    ]);
    const link = w.sent[1];
    if (link === undefined) throw new Error("no call");
    expect(link.body).toEqual({ login: "hubot", hours: 2 });
    expect(await claimAt(link, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "on",
    });
    // The address's verify bucket was charged before auth's verify: the credential hadn't verified yet.
    expect(w.verify.keys).toEqual(["verify:anon:203.0.113.7"]);
    expect(w.anon.keys).toEqual([]);
  });

  it("asks for a day's link when hours isn't given", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(201);
    expect(w.sent[1]?.body).toEqual({ login: "hubot", hours: 24 });
  });

  it("a second request with the same credential uses the cached seal: no verify and no limiter, the account charged", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    await call(w, "POST", LINKS, { auth, body: { login: "hubot" } });
    const before = w.sent.length;
    const r = await call(w, "POST", LINKS, { auth, body: { login: "hubot" } });
    expect(r.status).toBe(201);
    expect(w.sent.slice(before).map((s) => s.path)).toEqual([
      "/rate/charge",
      "/service/signin/links",
    ]);
    expect(w.credentials.keys).toHaveLength(0);
  });

  it("answers auth's 403 for a person who isn't a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.person.token,
      body: { login: "hubot" },
    });
    expect([r.status, r.body]).toEqual([
      403,
      { message: "Must be a site administrator" },
    ]);
  });

  // An administrator's connected chat is that administrator (githost#583): auth decides, as for them.
  it("refuses an agent with 403 before asking auth's administrators' route", async () => {
    const w = fakeWorld();
    for (const who of ["agent"] as const) {
      const r = await call(w, "POST", LINKS, {
        auth: "Bearer " + w.accounts[who].token,
        body: { login: "hubot" },
      });
      expect(r.status, who).toBe(403);
    }
    expect(w.sent.every((s) => s.path === "/service/credentials/verify")).toBe(
      true,
    );
  });

  it("answers 401 for no credential and for one auth refuses", async () => {
    const w = fakeWorld();
    const none = await call(w, "POST", LINKS, { body: { login: "hubot" } });
    expect(none.status).toBe(401);
    expect(w.sent).toHaveLength(0);
    const bad = await call(w, "POST", LINKS, {
      auth: "Bearer " + newToken("p", 999),
      body: { login: "hubot" },
    });
    expect(bad.status).toBe(401);
    expect(w.sent.map((s) => s.path)).toEqual(["/service/credentials/verify"]);
  });

  it("sheds a caller whose address is over its limit before asking auth: 429", async () => {
    const w = fakeWorld({ verifyAllow: 0 });
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect(w.sent).toHaveLength(0);
  });

  it("verifies a fresh credential from an address anonymous requests have drained", async () => {
    // git's anonymous probes share the limiter: they've spent the address's anonymous bucket.
    const w = fakeWorld({ anonAllow: 1 });
    await w.anon.limit({ key: "anon:203.0.113.7" });
    expect((await w.anon.limit({ key: "anon:203.0.113.7" })).success).toBe(
      false,
    );
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(r.status).toBe(201);
    expect(w.sent.map((s) => s.path)[0]).toBe("/service/credentials/verify");
  });

  it("checks a fleet's new credentials apart from anonymous calls, and names the refusal when they're too many", async () => {
    // Forty agents of one owner behind one address, each new to this isolate: AnonLimiter's 60 a
    // minute doesn't bound them (sh-sysdog's break-it); VerifyLimiter does, at its own limit.
    const w = fakeWorld({ anonAllow: 0, verifyAllow: 1 });
    const first = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "hubot" },
    });
    expect(first.status).toBe(201);
    const again = await call(w, "GET", "/api/v3/user", {
      auth: "Bearer " + w.accounts.agent.token,
    });
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("60");
    expect(String(field(again.body, "message"))).toMatch(
      /^Too many new credentials were checked from this address/,
    );
  });

  it("answers 400 for a bad body or hours, without asking for a link", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      [],
      { login: 7 },
      { login: "hubot", hours: 0 },
      { login: "hubot", hours: 1.5 },
      { login: "hubot", hours: 169 },
    ]) {
      const r = await call(w, "POST", LINKS, { auth, body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(w.sent.some((s) => s.path === "/service/signin/links")).toBe(false);
  });

  it("passes auth's 404 for a login no person signs in as", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", LINKS, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { login: "nobody" },
    });
    expect(r.status).toBe(404);
  });
});

describe("DELETE /api/admin/signin/links/<login>", () => {
  it("revokes the link at auth acting for the caller: 204", async () => {
    const w = fakeWorld();
    const r = await call(w, "DELETE", LINKS + "/hubot", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect([r.status, r.body]).toEqual([204, null]);
    const del = w.sent[1];
    if (del === undefined) throw new Error("no call");
    expect([del.method, del.path]).toEqual([
      "DELETE",
      "/service/signin/links/hubot",
    ]);
    expect(await claimAt(del, "auth")).toMatchObject({ acting: "for" });
  });

  it("passes auth's 404 when the person has no link", async () => {
    const w = fakeWorld();
    const r = await call(w, "DELETE", LINKS + "/nobody", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(404);
  });

  it("answers 405 for other methods and 404 for other paths", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LINKS, { auth })).status).toBe(405);
    expect((await call(w, "POST", LINKS + "/hubot", { auth })).status).toBe(
      405,
    );
    expect((await call(w, "DELETE", LINKS + "/a/b", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "GET", "/api/admin/other", { auth })).status).toBe(
      404,
    );
    expect(w.sent).toHaveLength(0);
  });
});

/** One entry of GET /api/admin/export/accounts, as the fake directory makes it. */
const row = (name: string, id: number, type: string) => ({
  name,
  id,
  type,
  revoked: false,
  createdAt: 1,
});

describe("an administrator's instance lists (GET /api/admin/repos, /export/accounts)", () => {
  it("answers a site administrator from the directory's primary, after auth says they are one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const repos = await call(w, "GET", "/api/admin/repos", { auth });
    expect(repos.status).toBe(200);
    expect(repos.body).toEqual([
      {
        name: "acceptance/pin",
        full_name: "acceptance/pin",
        id: 501,
        createdAt: 1,
        deletedAt: null,
      },
    ]);
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/service/credentials/verify"],
      ["GET", "/service/site-admin"],
      [expect.any(String), expect.any(String)],
    ]);
    expect(w.sent[2]?.to).toBe("directory");
    const site = w.sent[1];
    if (site === undefined) throw new Error("no call");
    expect(await claimAt(site, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });

    const accounts = await call(w, "GET", "/api/admin/export/accounts", {
      auth,
    });
    expect(accounts.status).toBe(200);
    // Owned agents by their "owner/name", from the directory's `agents` (`accounts` holds none),
    // in login order with everyone else: "-" sorts before "/". A retired agent is listed too.
    expect(accounts.body).toEqual([
      row("acceptance", 1, "Organization"),
      row("acceptance-agents", 2, "User"),
      row("acceptance-agents/r", 2 ** 40 + 2, "Bot"),
      row("acceptance-agents/w", 2 ** 40 + 1, "Bot"),
      row("acceptance/deployer", 2 ** 40 + 2049, "Bot"),
      row("mona", 101, "User"),
      row("mona/gone", 2 ** 40 + 1026, "Bot"),
      row("mona/scout", 2 ** 40 + 1025, "Bot"),
      row("octo-org", 3, "Organization"),
    ]);
  });

  it("lists one deleted that can still be undeleted, and since when", async () => {
    const w = fakeWorld({
      repos: [{ id: 777, owner_id: 1, name: "gone", deleted_at: 5 }],
    });
    const repos = await call(w, "GET", "/api/admin/repos", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(repos.body).toMatchObject([
      { full_name: "acceptance/pin", deletedAt: null },
      { full_name: "acceptance/gone", id: 777, deletedAt: 5 },
    ]);
  });

  it("links the next page when one is full, and resumes after it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const first = await call(w, "GET", "/api/admin/export/accounts?limit=2", {
      auth,
    });
    expect(first.status).toBe(200);
    expect(first.body).toHaveLength(2);
    expect(first.headers.get("link")).toBe(
      '</api/admin/export/accounts?limit=2&after=acceptance-agents>; rel="next"',
    );
    const rest = await call(
      w,
      "GET",
      "/api/admin/export/accounts?limit=7&after=acceptance-agents",
      { auth },
    );
    expect(rest.body).toEqual([
      row("acceptance-agents/r", 2 ** 40 + 2, "Bot"),
      row("acceptance-agents/w", 2 ** 40 + 1, "Bot"),
      row("acceptance/deployer", 2 ** 40 + 2049, "Bot"),
      row("mona", 101, "User"),
      row("mona/gone", 2 ** 40 + 1026, "Bot"),
      row("mona/scout", 2 ** 40 + 1025, "Bot"),
      row("octo-org", 3, "Organization"),
    ]);
    expect(rest.headers.get("link")).toBeNull();
    const repos = await call(w, "GET", "/api/admin/repos?limit=1", { auth });
    expect(repos.headers.get("link")).toBeNull();
    // A page's limit is a whole number, and its cursor the id a link names.
    expect(
      (await call(w, "GET", "/api/admin/repos?limit=x", { auth })).status,
    ).toBe(400);
    expect(
      (await call(w, "GET", "/api/admin/repos?after=acme", { auth })).status,
    ).toBe(400);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    for (const path of ["/api/admin/repos", "/api/admin/export/accounts"]) {
      expect((await call(w, "GET", path)).status).toBe(401);
      for (const who of ["person", "agent"] as const) {
        const r = await call(w, "GET", path, {
          auth: "Bearer " + w.accounts[who].token,
        });
        expect([who, r.status]).toEqual([who, 403]);
      }
    }
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
    expect(
      (
        await call(w, "DELETE", "/api/admin/repos", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});

describe("an administrator's expiry of kept tips (POST /api/admin/repos/:repo/kept/expire)", () => {
  const EXPIRE = "/api/admin/repos/pin/kept/expire";

  it("asks repo with S(api, kept-expire) for the caller, once auth says they're a site administrator: 202 {before, kept}", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", EXPIRE, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { before: "2026-01-02T03:04:05Z" },
    });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ before: "2026-01-02T03:04:05.000Z", kept: 2 });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/refs/kept/expire"],
    ]);
    const expire = w.sent[3];
    if (expire === undefined) throw new Error("no call");
    expect(expire.body).toEqual({ before: Date.parse("2026-01-02T03:04:05Z") });
    expect(await claimAt(expire, "repo")).toEqual({
      iss: "api",
      purpose: "kept-expire",
      acting: "for",
    });
  });

  it("takes now for no body, and never later than now", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const t0 = Date.now();
    await call(w, "POST", EXPIRE, { auth });
    await call(w, "POST", EXPIRE, {
      auth,
      body: { before: "2999-01-01T00:00:00Z" },
    });
    for (const s of w.sent.filter((x) => x.to === "repo")) {
      const before = field(s.body, "before");
      expect(typeof before).toBe("number");
      expect(Number(before)).toBeGreaterThanOrEqual(t0);
      expect(Number(before)).toBeLessThanOrEqual(Date.now());
    }
  });

  it("refuses a bad body, an unknown repository, and anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "POST", EXPIRE, { auth, body: { before: "soon" } }))
        .status,
    ).toBe(400);
    expect(
      (await call(w, "POST", "/api/admin/repos/nope/kept/expire", { auth }))
        .status,
    ).toBe(404);
    expect((await call(w, "POST", EXPIRE)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", EXPIRE, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "GET", EXPIRE, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's read of reclaim's state (GET /api/admin/repos/:repo/reclaim)", () => {
  const RECLAIM = "/api/admin/repos/pin/reclaim";

  it("asks repo with S(api, reclaim-state) for the caller, once auth says they're a site administrator: 200 with repo's state", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", RECLAIM, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(RECLAIM_STATE);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "GET", "/packs/reclaim"],
    ]);
    const read = w.sent[3];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "reclaim-state",
      acting: "for",
    });
  });

  it("refuses an unknown repository and anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/admin/repos/nope/reclaim", { auth })).status,
    ).toBe(404);
    expect((await call(w, "GET", RECLAIM)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "GET", RECLAIM, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "PUT", RECLAIM, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator has an agent's earlier jobs told to search again (/api/admin/accounts/:name/retell)", () => {
  const RETELL = "/api/admin/accounts/acceptance-agents%2Fw/retell";

  it("asks the agent's account with S(api, admin) for the caller, once auth says they're a site administrator", async () => {
    for (const [method, status, body] of [
      ["POST", 202, { telling: true }],
      ["GET", 200, { telling: false }],
    ] as const) {
      const w = fakeWorld({ account: agentAccount });
      const r = await call(w, method, RETELL, {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect([r.status, r.body]).toEqual([status, body]);
      expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
        ["auth", "POST", "/service/credentials/verify"],
        ["auth", "GET", "/service/site-admin"],
        ["directory", expect.any(String), expect.any(String)],
        ["account", method, "/goal/told"],
      ]);
      const told = w.sent[3];
      if (told === undefined) throw new Error("no call");
      expect(await claimAt(told, "auth")).toEqual({
        iss: "api",
        purpose: "admin",
        acting: "for",
      });
    }
  });

  it("reaches a retired agent too, by its name and by the id its list gives, a page at a time", async () => {
    const w = fakeWorld({ account: agentAccount });
    const auth = "Bearer " + w.accounts.admin.token;
    const retired = 2 ** 40 + 1026;
    const listed: unknown[] = [];
    let next: string | undefined = "/api/admin/agents?limit=2";
    while (next !== undefined) {
      const page = await call(w, "GET", next, { auth });
      expect(page.status).toBe(200);
      if (!Array.isArray(page.body)) throw new Error("no list");
      for (const row of page.body) listed.push(row);
      next = /^<([^>]+)>/.exec(page.headers.get("link") ?? "")?.[1];
    }
    expect(listed).toContainEqual({
      name: "mona/gone",
      id: retired,
      retired: true,
    });
    expect(listed).toContainEqual({
      name: "mona/scout",
      id: retired - 1,
      retired: false,
    });
    for (const name of ["mona%2Fgone", String(retired)]) {
      const r = await call(w, "POST", `/api/admin/accounts/${name}/retell`, {
        auth,
      });
      expect(r.status, name).toBe(202);
      expect(w.sent.at(-1)).toMatchObject({
        name: "a" + String(retired),
        path: "/goal/told",
      });
    }
    // A person has no goals.
    for (const name of ["mona", "101"])
      expect(
        (await call(w, "POST", `/api/admin/accounts/${name}/retell`, { auth }))
          .status,
        name,
      ).toBe(404);
  });

  it("refuses an unknown account and anyone but a site administrator, before asking the account", async () => {
    const w = fakeWorld({ account: agentAccount });
    const unknown = await call(
      w,
      "POST",
      "/api/admin/accounts/acceptance-agents%2Fnobody/retell",
      { auth: "Bearer " + w.accounts.admin.token },
    );
    expect(unknown.status).toBe(404);
    expect((await call(w, "POST", RETELL)).status).toBeGreaterThanOrEqual(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", RETELL, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(r.status, who).toBeGreaterThanOrEqual(403);
      expect(r.status, who).toBeLessThan(500);
    }
    expect(w.sent.some((s) => s.path === "/goal/told")).toBe(false);
  });
});

describe("an administrator's ask for reclaim's next scan (POST /api/admin/repos/:repo/reclaim)", () => {
  const RECLAIM = "/api/admin/repos/pin/reclaim";

  it("asks repo with S(api, reclaim-due) for the caller, once auth says they're a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", RECLAIM, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(202);
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/packs/reclaim"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "reclaim-due",
      acting: "for",
    });
  });

  it("refuses anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", RECLAIM)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", RECLAIM, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's ask for a repository to tell search all of itself again (POST /api/admin/repos/:repo/retell)", () => {
  const RETELL = "/api/admin/repos/pin/retell";

  it("asks repo with S(api, retell) for the caller, once auth says they're a site administrator", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", RETELL, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ telling: true });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/retell"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "retell",
      acting: "for",
    });
  });

  it("says whether search is still being told", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", RETELL, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect([r.status, r.body]).toEqual([200, { telling: false }]);
    expect(w.sent.at(-1)).toMatchObject({ method: "GET", path: "/retell" });
  });

  it("refuses anyone but a site administrator, before asking repo", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", RETELL)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", RETELL, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's ask for a Project to tell the lists all of itself again (POST /api/admin/projects/:project_id/retell)", () => {
  const RETELL = "/api/admin/projects/9001/retell";

  it("asks the Project with S(api, retell) for the caller, once auth says they're a site administrator", async () => {
    const w = fakeWorld({
      project: (s) =>
        s.path !== "/retell"
          ? undefined
          : s.method === "POST"
            ? { status: 202, body: { telling: true } }
            : { status: 200, body: { telling: false } },
    });
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "POST", RETELL, { auth });
    expect([r.status, r.body]).toEqual([202, { telling: true }]);
    const asked = w.sent.at(-1);
    if (asked === undefined) throw new Error("no call");
    expect([asked.method, asked.path]).toEqual(["POST", "/retell"]);
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "retell",
      acting: "for",
    });
    const read = await call(w, "GET", RETELL, { auth });
    expect([read.status, read.body]).toEqual([200, { telling: false }]);
  });

  it("refuses anyone but a site administrator, and what isn't an id, before asking the Project", async () => {
    const w = fakeWorld();
    expect((await call(w, "POST", RETELL)).status).toBe(401);
    for (const who of ["person", "agent"] as const)
      for (const method of ["POST", "GET"] as const) {
        const r = await call(w, method, RETELL, {
          auth: "Bearer " + w.accounts[who].token,
        });
        expect([who, method, r.status]).toEqual([who, method, 403]);
      }
    const r = await call(w, "POST", "/api/admin/projects/pin/retell", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(404);
    expect(w.sent.some((s) => s.path === "/retell")).toBe(false);
  });
});

describe("an administrator's connectivity check (GET /api/admin/repos/:repo/check)", () => {
  const CHECK = "/api/admin/repos/pin/check";

  it("starts one without an id, and reads it with one, through S(api, check) for a site administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const started = await call(w, "GET", CHECK, { auth });
    expect(started.status).toBe(202);
    expect(started.body).toEqual({ id: "c-1", running: true });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["repo", "POST", "/packs/check"],
    ]);
    const asked = w.sent[3];
    if (asked === undefined) throw new Error("no call");
    expect(await claimAt(asked, "repo")).toEqual({
      iss: "api",
      purpose: "check",
      acting: "for",
    });

    expect((await call(w, "GET", CHECK + "?id=c-1", { auth })).status).toBe(
      202,
    );
    const done = await call(w, "GET", CHECK + "?id=done", { auth });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ id: "done", ...CHECKED });
  });

  it("refuses anyone but a site administrator, and an id that isn't a check's, before asking repo", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", CHECK)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "GET", CHECK, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    for (const id of ["", "a/b", "a.b", "x".repeat(65), "%2E%2E"])
      expect([
        id,
        (await call(w, "GET", CHECK + "?id=" + id, { auth })).status,
      ]).toEqual([id, 400]);
    expect(
      (await call(w, "GET", "/api/admin/repos/nope/check", { auth })).status,
    ).toBe(404);
    expect((await call(w, "POST", CHECK, { auth })).status).toBe(405);
    expect((await call(w, "HEAD", CHECK, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "repo")).toBe(false);
  });
});

describe("an administrator's grant (PUT /api/admin/repos/:r/grants/:login)", () => {
  const PIN = "/api/admin/repos/" + encodeURIComponent("acceptance/pin");
  const grant = { role: "write", refs: ["main"], paths: ["docs"] };

  it("gives a person and an agent a grant with no invitation, on the Tenant's by-admin route", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "PUT", PIN + "/grants/Acceptance-Agents", {
      auth,
      body: grant,
    });
    expect(person.status).toBe(200);
    expect(person.body).toEqual({
      name: "acceptance-agents",
      role: "write",
      refs: ["refs/heads/main"],
      paths: ["docs"],
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["directory", expect.any(String), expect.any(String)],
      ["tenant", "PUT", "/reach/by-admin/access/501/2"],
    ]);
    const put = w.sent[4];
    if (put === undefined) throw new Error("no call");
    expect(put.name).toBe("t1");
    expect(put.body).toEqual({
      role: "write",
      refs: ["refs/heads/main"],
      paths: ["docs"],
    });
    expect(await claimAt(put, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });

    // An agent by `owner/name`; refs and paths absent are every one.
    const agent = await call(
      w,
      "PUT",
      PIN + "/grants/" + encodeURIComponent("acceptance-agents/w"),
      { auth, body: { role: "maintain" } },
    );
    expect(agent.body).toEqual({
      name: "acceptance-agents/w",
      role: "maintain",
      refs: null,
      paths: null,
    });
    expect(w.sent.at(-1)?.path).toBe(
      "/reach/by-admin/access/501/" + String(2 ** 40 + 1),
    );
  });

  it("refuses the old role names", async () => {
    const w = fakeWorld();
    for (const role of ["reader", "writer"]) {
      const r = await call(w, "PUT", PIN + "/grants/mona", {
        auth: "Bearer " + w.accounts.admin.token,
        body: { role },
      });
      expect([role, r.status]).toEqual([role, 400]);
    }
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("refuses a field it would ignore, and grants nothing", async () => {
    const w = fakeWorld();
    const r = await call(w, "PUT", PIN + "/grants/mona", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { role: "write", ref_patterns: ["main"] },
    });
    expect(r.status).toBe(400);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("answers 404 for a name that doesn't parse, no such repository, an organization or no one", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const put = async (path: string) =>
      (await call(w, "PUT", path, { auth, body: grant })).status;
    expect(await put("/api/admin/repos/pin/grants/mona")).toBe(404);
    expect(
      await put(
        "/api/admin/repos/" +
          encodeURIComponent("acceptance/nope") +
          "/grants/mona",
      ),
    ).toBe(404);
    expect(await put(PIN + "/grants/acceptance")).toBe(404);
    expect(await put(PIN + "/grants/nobody")).toBe(404);
    expect(
      await put(
        PIN + "/grants/" + encodeURIComponent("acceptance-agents/gone"),
      ),
    ).toBe(404);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
  });

  it("refuses a malformed grant (400) before reading anything", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const body of [
      { role: "owner" },
      { role: "write", refs: [] },
      { role: "write", refs: "main" },
      { role: "write", paths: ["../x"] },
      ["write"],
    ]) {
      const r = await call(w, "PUT", PIN + "/grants/mona", { auth, body });
      expect([body, r.status]).toEqual([body, 400]);
    }
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    const path = PIN + "/grants/mona";
    expect((await call(w, "PUT", path, { body: grant })).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "PUT", path, {
        auth: "Bearer " + w.accounts[who].token,
        body: grant,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "directory" || s.to === "tenant")).toBe(
      false,
    );
    expect(
      (
        await call(w, "GET", path, {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});

describe("why an administrator steps in (githost#766)", () => {
  const why = "Ada lost her phone – she asked me on a call";
  const PIN = "/api/admin/repos/" + encodeURIComponent("acceptance/pin");

  it.each([
    ["POST", LINKS, { login: "hubot" }, "/service/signin/links"],
    ["DELETE", LINKS + "/hubot", {}, "/service/signin/links/hubot"],
    [
      "PUT",
      PIN + "/grants/mona",
      { role: "write" },
      "/reach/by-admin/access/501/101",
    ],
    [
      "POST",
      "/api/admin/pitr",
      { object: "account", name: "mona", bookmark: "b" },
      "/audit/restores",
    ],
  ])(
    "%s %s passes the reason on, and is done without one",
    async (method, path, body, at) => {
      const w = fakeWorld();
      const auth = "Bearer " + w.accounts.admin.token;
      const said = await call(w, method, path, {
        auth,
        body: { ...body, reason: "  " + why + " " },
      });
      expect(said.status).toBeLessThan(300);
      expect(w.sent.find((s) => s.path === at)?.reason).toBe(why);
      // Passed as words of their own, never as part of what's done.
      expect(JSON.stringify(w.sent.map((s) => s.body))).not.toContain("phone");

      const quiet = fakeWorld();
      const unsaid = await call(quiet, method, path, {
        auth: "Bearer " + quiet.accounts.admin.token,
        body,
      });
      expect(unsaid.status).toBeLessThan(300);
      const sent = quiet.sent.find((s) => s.path === at);
      expect(sent).toBeDefined();
      expect(sent?.reason).toBeUndefined();

      const wrong = fakeWorld();
      const refused = await call(wrong, method, path, {
        auth: "Bearer " + wrong.accounts.admin.token,
        body: { ...body, reason: 7 },
      });
      expect(refused.status).toBe(400);
      expect(wrong.sent.some((s) => s.path === at)).toBe(false);
    },
  );
});

describe("an administrator's point-in-time recovery (POST /api/admin/pitr)", () => {
  const PITR = "/api/admin/pitr";
  const AT = "2026-12-01T00:00:00Z";

  it("recovers a repository's object to a time, then ends its session, for a site administrator", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "POST", PITR, {
      auth,
      body: { object: "repo", name: "Acceptance/Pin", at: AT },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      object: "repo",
      name: "acceptance/pin",
      bookmark: "at-" + String(Date.parse(AT)),
      undo: "undo-b",
      note: expect.stringContaining("so it stays as it is now") as unknown,
    });
    expect(w.sent.map((s) => [s.to, s.name, s.method, s.path])).toEqual([
      ["auth", "", "POST", "/service/credentials/verify"],
      ["auth", "", "GET", "/service/site-admin"],
      ["directory", "", expect.any(String), expect.any(String)],
      ["directory", "", expect.any(String), expect.any(String)],
      // Its owner's log and its owner hear before anything goes back (githost#766).
      ["tenant", "t1", "POST", "/audit/restores"],
      ["repo", "r501", "POST", "/pitr"],
      ["repo", "r501", "POST", "/pitr/restart"],
      ["repo", "r501", "POST", "/pitr/ended"],
    ]);
    // Whose it is and its name, as the directory says, and what it was just before.
    expect(w.sent[7]?.body).toEqual({
      at: expect.any(Number) as unknown,
      ownerId: expect.any(Number) as unknown,
      name: "pin",
      was: {
        visibility: "private",
        epoch: 0,
        version: 4,
        counters: { issue_numbers: 9 },
        forks: { network: null, forks: [], heads: [], cut: false },
        projects: { projects: [], autoAdds: [], cut: false },
      },
    });
    expect(w.sent[4]?.body).toEqual({
      act: expect.any(String) as unknown,
      kind: "repository",
      id: 501,
      to: Date.parse(AT),
    });
    const pitr = w.sent[5];
    if (pitr === undefined) throw new Error("no call");
    expect(pitr.body).toEqual({ at: Date.parse(AT) });
    expect(await claimAt(pitr, "repo")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("puts nothing back to a time its owner can't be told of, and a bookmark back all the same", async () => {
    const world = (restoreNoteFailures: number) => {
      const w = fakeWorld({ restoreNoteFailures });
      const ask = async (body: Readonly<Record<string, string>>) =>
        await call(w, "POST", PITR, {
          auth: "Bearer " + w.accounts.admin.token,
          body,
        });
      const paths = () =>
        w.sent
          .map((s) => s.path)
          .filter((p) => p === "/pitr" || p === "/audit/restores");
      const notes = () =>
        w.sent.filter((s) => s.path === "/audit/restores").map((s) => s.body);
      return { ask, paths, notes };
    };
    for (const what of [
      { object: "repo", name: "acceptance/pin" },
      { object: "account", name: "mona" },
    ]) {
      const timed = world(1);
      expect((await timed.ask({ ...what, at: AT })).status).toBe(503);
      expect(timed.paths()).toEqual(["/audit/restores"]);

      // Told once it has gone back, so there's nothing to warn of.
      const later = world(1);
      const told = await later.ask({ ...what, bookmark: "b" });
      expect(told.status).toBe(200);
      expect(told.body).not.toHaveProperty("warning");
      expect(later.paths()).toEqual([
        "/audit/restores",
        "/pitr",
        "/audit/restores",
      ]);
      // The same ask again, whose first may have been kept though its answer was lost.
      const [first, second] = later.notes();
      expect(second).toEqual(first);

      const never = await world(2).ask({ ...what, bookmark: "b" });
      expect(never.status).toBe(200);
      expect(never.body).toMatchObject({
        warning: expect.stringContaining("hasn't been told") as unknown,
      });
    }
  });

  it("puts a repository back as it was where it had another owner at that moment", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PITR, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { object: "repo", name: "acceptance/pin", bookmark: "theirs" },
    });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("had another owner");
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => [s.path, s.body]),
    ).toEqual([
      ["/pitr", { bookmark: "theirs" }],
      ["/pitr/restart", null],
      ["/pitr/ended", expect.anything()],
      ["/pitr", { bookmark: "undo-b" }],
      ["/pitr/restart", null],
    ]);
  });

  it("says how to put a repository back where it couldn't, after a second try", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PITR, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { object: "repo", name: "acceptance/pin", bookmark: "stuck" },
    });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).toContain(
      "pnpm data back repo acceptance/pin --bookmark gone",
    );
    expect(
      w.sent.filter((s) => s.to === "repo").map((s) => [s.path, s.body]),
    ).toEqual([
      ["/pitr", { bookmark: "stuck" }],
      ["/pitr/restart", null],
      ["/pitr/ended", expect.anything()],
      ["/pitr", { bookmark: "gone" }],
      ["/pitr", { bookmark: "gone" }],
    ]);
  });

  it("recovers an account's or an agent's object to a bookmark", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "POST", PITR, {
      auth,
      body: { object: "account", name: "mona", bookmark: "b" },
    });
    expect(person.body).toEqual({
      object: "account",
      name: "mona",
      bookmark: "b",
      undo: "undo-b",
      note: expect.stringContaining("revoked since work again") as unknown,
    });
    const agent = await call(w, "POST", PITR, {
      auth,
      body: { object: "account", name: "acceptance-agents/w", bookmark: "b" },
    });
    expect(agent.status).toBe(200);
    const objects = w.sent
      .filter((s) => s.to === "account" && s.path.startsWith("/pitr"))
      .map((s) => [s.name, s.path]);
    expect(objects).toEqual([
      ["a101", "/pitr"],
      ["a101", "/pitr/restart"],
      ["a101", "/pitr/ended"],
      ["a" + String(2 ** 40 + 1), "/pitr"],
      ["a" + String(2 ** 40 + 1), "/pitr/restart"],
      ["a" + String(2 ** 40 + 1), "/pitr/ended"],
    ]);
    // The moment of the recovery, which starts the account's stream over once.
    expect(w.sent.find((s) => s.path === "/pitr/ended")?.body).toEqual({
      at: expect.any(Number) as unknown,
    });
    const first = w.sent.find((s) => s.path === "/pitr");
    if (first === undefined) throw new Error("no call");
    expect(await claimAt(first, "auth")).toEqual({
      iss: "api",
      purpose: "admin",
      acting: "for",
    });
  });

  it("refuses a malformed ask (400) before reading anything, and no such name (404)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const status = async (body: unknown) =>
      (await call(w, "POST", PITR, { auth, body })).status;
    const registry = await call(w, "POST", PITR, {
      auth,
      body: { object: "registry", at: AT },
    });
    expect(registry.status).toBe(400);
    expect(JSON.stringify(registry.body)).toContain("time-travel");
    for (const body of [
      { object: "tenant", name: "mona", at: AT },
      { object: "repo", name: "acceptance/pin" },
      { object: "repo", name: "acceptance/pin", at: "yesterday" },
      { object: "repo", name: "acceptance/pin", bookmark: "" },
      { object: "repo", name: "pin", at: AT },
      { object: "repo", name: "a/" + "x".repeat(199), at: AT },
      { object: "account", name: "m".repeat(101), at: AT },
      ["repo"],
    ])
      expect([body, await status(body)]).toEqual([body, 400]);
    expect(w.sent.some((s) => s.to === "directory")).toBe(false);
    expect(
      await status({ object: "repo", name: "acceptance/nope", at: AT }),
    ).toBe(404);
    expect(await status({ object: "account", name: "nobody", at: AT })).toBe(
      404,
    );
    expect(w.sent.some((s) => s.path.startsWith("/pitr"))).toBe(false);
  });

  it("answers 422 with the storage's reason when it refuses the moment, and doesn't restart", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PITR, {
      auth: "Bearer " + w.accounts.admin.token,
      body: { object: "repo", name: "acceptance/pin", bookmark: "gone" },
    });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("no such bookmark");
    expect(w.sent.some((s) => s.path === "/pitr/restart")).toBe(false);
  });

  it("refuses everyone but a site administrator, before reading anything", async () => {
    const w = fakeWorld();
    const body = { object: "repo", name: "acceptance/pin", at: AT };
    expect((await call(w, "POST", PITR, { body })).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", PITR, {
        auth: "Bearer " + w.accounts[who].token,
        body,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect(w.sent.some((s) => s.to === "directory" || s.to === "repo")).toBe(
      false,
    );
    expect(
      (
        await call(w, "GET", PITR, {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(405);
  });
});

describe("the sign-in settings", () => {
  it("answers the settings with each invite's people by login; one nobody has here is null", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/signin", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      name: "githost",
      join: "invite",
      domains: [],
      verifiedEmail: true,
      invites: [
        {
          email: "used@example.com",
          invitedBy: "mona",
          createdAt: 1,
          usedBy: null,
          usedAt: 2,
        },
      ],
      providers: [],
    });
  });

  it("sets the policy and the name, and refuses a malformed policy before asking auth", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const policy = {
      join: "domains",
      domains: ["example.com"],
      verifiedEmail: false,
    };
    const set = await call(w, "PUT", "/api/admin/signin", {
      auth,
      body: policy,
    });
    expect({ status: set.status, body: set.body }).toEqual({
      status: 200,
      body: policy,
    });
    const named = await call(w, "PUT", "/api/admin/instance", {
      auth,
      body: { name: "Acme" },
    });
    expect(named.body).toEqual({ name: "Acme" });
    const before = w.sent.length;
    for (const bad of [
      { join: "anyone", domains: [], verifiedEmail: true },
      { join: "open", domains: "example.com", verifiedEmail: true },
      { join: "open", domains: [], verifiedEmail: "yes" },
    ])
      expect(
        (await call(w, "PUT", "/api/admin/signin", { auth, body: bad })).status,
      ).toBe(400);
    expect(w.sent.slice(before).map((s) => s.path)).not.toContain(
      "/service/signin/settings",
    );
  });

  it("leaves verifiedEmail as it is when the body leaves it out", async () => {
    const w = fakeWorld();
    const set = await call(w, "PUT", "/api/admin/signin", {
      auth: "Bearer " + w.accounts.admin.token,
      body: { join: "open", domains: [] },
    });
    expect(set.status).toBe(200);
    const sent = w.sent.find((s) => s.path === "/service/signin/settings");
    expect(sent?.body).toEqual({ join: "open", domains: [] });
  });
});

describe("organizations with no owner who can act", () => {
  const LIST = "/api/admin/orgs/without-owner";
  const ALONE = "/api/admin/accounts/mona/owns-alone";

  it("lists them, and what one person's revoke would leave, asking a few that haven't told their owners first", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LIST, { auth })).body).toEqual({
      organizations: [{ id: 501, login: "acceptance" }],
      next: null,
      complete: false,
    });
    expect(
      w.sent.filter((s) => s.to === "tenant").map((s) => [s.name, s.path]),
    ).toEqual([["t501", "/reach/owners/tell"]]);
    expect((await call(w, "GET", ALONE, { auth })).body).toEqual({
      organizations: [{ id: 501, login: "acceptance" }],
      more: false,
      complete: false,
    });
  });

  it("answers though an organization can't be asked", async () => {
    const w = fakeWorld({
      tenant: () => ({ status: 503, body: { message: "busy" } }),
    });
    const r = await call(w, "GET", LIST, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ complete: false });
  });

  it("is for site administrators only, and refuses what names no page or person", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent"] as const)
      for (const path of [LIST, ALONE])
        expect(
          (
            await call(w, "GET", path, {
              auth: "Bearer " + w.accounts[who].token,
            })
          ).status,
        ).toBe(403);
    expect(w.sent.some((s) => s.to === "tenant")).toBe(false);
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", LIST + "?cursor=mona", { auth })).status).toBe(
      400,
    );
    expect(
      (await call(w, "GET", "/api/admin/accounts/nobody/owns-alone", { auth }))
        .status,
    ).toBe(404);
    expect((await call(w, "POST", LIST, { auth })).status).toBe(405);
  });
});

describe("an administrator's revoke of an account (POST /api/admin/accounts/:name/revoke)", () => {
  it("asks auth whether the caller administers, finds the account, then its Account's POST /revoke on the caller's seal, and answers what it leaves without an owner", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const person = await call(w, "POST", "/api/admin/accounts/Mona/revoke", {
      auth,
    });
    expect(person.status).toBe(200);
    expect(person.body).toEqual({
      login: "Mona",
      organizations_without_owner: [],
      more: false,
      complete: true,
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["account", "POST", "/revoke"],
    ]);
    expect(w.sent[3]?.name).toBe("a101");

    // An agent by `owner%2Fname`.
    const agent = await call(
      w,
      "POST",
      "/api/admin/accounts/" +
        encodeURIComponent("acceptance-agents/w") +
        "/revoke",
      { auth },
    );
    expect(agent.status).toBe(200);
    expect(w.sent.at(-1)?.name).toBe("a" + String(2 ** 40 + 1));
  });

  it("answers 404 for no such account, without asking any Account", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const name of ["nobody", "acceptance-agents%2Fgone", "a%2Fb%2Fc"]) {
      const r = await call(
        w,
        "POST",
        "/api/admin/accounts/" + name + "/revoke",
        { auth },
      );
      expect(r.status, name).toBe(404);
    }
    expect(w.sent.some((s) => s.path === "/revoke")).toBe(false);
  });

  it("is for site administrators only: 403 for a person or an agent, 401 for none, never reaching the Account", async () => {
    const w = fakeWorld();
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "POST", "/api/admin/accounts/mona/revoke", {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(r.status, who).toBe(403);
    }
    const none = await call(w, "POST", "/api/admin/accounts/mona/revoke", {});
    expect(none.status).toBe(401);
    expect(w.sent.some((s) => s.path === "/revoke")).toBe(false);
  });

  it("answers 405 for another method, and the old DELETE /api/principals/:name/token is gone", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (await call(w, "GET", "/api/admin/accounts/mona/revoke", { auth }))
        .status,
    ).toBe(405);
    expect(
      (await call(w, "DELETE", "/api/principals/mona/token", { auth })).status,
    ).toBe(404);
    expect(w.sent.some((s) => s.path === "/revoke")).toBe(false);
  });
});

describe("an administrator's read of an account (GET /api/admin/accounts/:name)", () => {
  it("reads a person whole: profile, rate caps and sign-in identities", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      login: "mona",
      id: 101,
      type: "User",
      name: "Mona",
      bio: "octo",
      siteAdmin: true,
      revoked: false,
      createdAt: 1,
      owner: null,
      rateLimit: {
        core: 9000,
        graphql: null,
        web: null,
        writesPerMinute: null,
        writesPerHour: null,
      },
      identities: [
        {
          provider: "github",
          issuer: "https://github.com",
          subject: "583231",
          email: null,
          createdAt: 1,
          lastUsedAt: 2,
          standing: "good",
          linkedBy: "person",
        },
      ],
    });
  });

  it("reads an agent with its owner by login", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/mona%2Fscout", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      login: "mona/scout",
      type: "Bot",
      owner: "mona",
      identities: [],
    });
  });

  it("refuses someone not an administrator: 403, and 404 on the plan routes as GitHub's admin routes", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    expect(
      (await call(w, "GET", "/api/admin/accounts/mona", { auth })).status,
    ).toBe(403);
    expect(
      (await call(w, "GET", "/api/admin/accounts/mona/plan", { auth })).status,
    ).toBe(404);
    expect(
      (
        await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
          auth,
          body: { rate_limit: null },
        })
      ).status,
    ).toBe(403);
    expect(w.sent.map((x) => x.path)).not.toContain("/rate");
  });

  it("answers githost's own administrator routes under /api/admin, and only GitHub's under /api/v3/admin", async () => {
    // GitHub Enterprise's own, which gh and octokit call by these names.
    expect(
      API_ROUTES.filter((r) => r.path.startsWith("/api/v3/admin/"))
        .map((r) => r.method + " " + r.path)
        .sort(),
    ).toEqual([
      "DELETE /api/v3/admin/users/:username",
      "DELETE /api/v3/admin/users/:username/authorizations",
      "POST /api/v3/admin/organizations",
      "POST /api/v3/admin/users",
      "POST /api/v3/admin/users/:username/authorizations",
    ]);
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    for (const path of [
      "/accounts/mona/caps",
      "/accounts/mona/plan",
      "/accounts/mona/places",
      "/accounts/mona/machines",
      "/accounts/mona/refused",
    ]) {
      expect(
        (await call(w, "GET", "/api/admin" + path, { auth })).status,
        path,
      ).not.toBe(404);
      expect(
        (await call(w, "GET", "/api/v3/admin" + path, { auth })).status,
        "v3 " + path,
      ).toBe(404);
    }
  });

  it("is 404 for no such account", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/admin/accounts/nobody", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(404);
  });

  it("reads and raises one account's caps, saying who changed each and why; 404 to anyone else", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const got = await call(w, "GET", "/api/admin/accounts/mona/caps", {
      auth,
    });
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      account: "mona",
      caps: {
        agents: { limit: 500, default: 500, changed: null },
        repositories: { limit: 1_000, default: 1_000, changed: null },
      },
      changes: [],
    });
    const set = await call(w, "PUT", "/api/admin/accounts/mona/caps", {
      auth,
      body: { agents: 2_000, tokens: null, reason: "runs a program" },
    });
    expect(set.status).toBe(200);
    expect(w.sent.at(-1)?.body).toEqual({
      caps: { agents: 2_000, tokens: null },
      reason: "runs a program",
    });
    expect(set.body).toMatchObject({
      caps: {
        agents: {
          limit: 2_000,
          default: 500,
          changed: {
            cap: "agents",
            limit: 2_000,
            by: "ada",
            reason: "runs a program",
            at: "2026-12-15T00:00:00.000Z",
          },
        },
      },
    });
    // A cap misspelled is refused here, before auth is asked.
    const before = w.sent.length;
    const typo = await call(w, "PUT", "/api/admin/accounts/mona/caps", {
      auth,
      body: { agent: 2_000 },
    });
    expect(typo.status).toBe(422);
    expect(w.sent.slice(before).map((x) => x.path)).not.toContain("/caps");
    const person = "Bearer " + w.accounts.person.token;
    expect(
      (
        await call(w, "PUT", "/api/admin/accounts/mona/caps", {
          auth: person,
          body: { agents: 2_000 },
        })
      ).status,
    ).toBe(404);
  });

  it("reads and sets a plan, set by an administrator with its reason", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const got = await call(w, "GET", "/api/admin/accounts/mona/plan", {
      auth,
    });
    expect(got.body).toMatchObject({
      account: "mona",
      plan: { name: "team", label: "Team" },
      storage: { used_bytes: 1024 },
      assignment: {
        plan: "team",
        source: "stripe",
        reason: "bought",
        changed_at: "1970-01-01T00:00:00.000Z",
      },
    });
    const set = await call(w, "PUT", "/api/admin/accounts/mona/plan", {
      auth,
      body: { plan: "team", reason: "bought" },
    });
    expect(set.body).toEqual({ account: "mona", plan: "team" });
    expect(w.sent.at(-1)?.body).toMatchObject({
      plan: "team",
      source: "admin",
      reason: "bought",
    });
  });

  it("reads and sets how much runs at once for an account, jobs and sessions apart", async () => {
    const w = fakeWorld();
    const PLACES = "/api/admin/accounts/mona/places";
    const auth = "Bearer " + w.accounts.admin.token;
    const asked = () => w.sent.filter((s) => s.path === "/places");
    const got = await call(w, "GET", PLACES, { auth });
    expect(got.body).toEqual({
      account: "mona",
      jobs: { places: 20, taken: 3, waiting: 1 },
      sessions: { places: 20, taken: 0, waiting: 0 },
    });
    const read = asked()[0];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "places",
      acting: "for",
    });
    const set = await call(w, "PUT", PLACES, {
      auth,
      body: { jobs: 100, sessions: null },
    });
    expect(set.status).toBe(200);
    expect(asked().map((s) => [s.method, s.body])).toEqual([
      ["GET", null],
      ["PUT", { kind: "job", places: 100 }],
      ["PUT", { kind: "session", places: null }],
    ]);
    // Neither is set when one is wrong.
    for (const body of [
      {},
      { jobs: 100, sessions: -1 },
      { jobs: 10_001 },
      { jobs: "100" },
    ])
      expect([
        body,
        (await call(w, "PUT", PLACES, { auth, body })).status,
      ]).toEqual([body, 422]);
    for (const who of ["person", "agent"] as const) {
      const other = "Bearer " + w.accounts[who].token;
      expect((await call(w, "GET", PLACES, { auth: other })).status).toBe(404);
    }
    expect(asked()).toHaveLength(3);
  });

  it("reads and sets the most an account's cloud machines may cost a month", async () => {
    const w = fakeWorld();
    const MACHINES = "/api/admin/accounts/mona/machines";
    const auth = "Bearer " + w.accounts.admin.token;
    const asked = () => w.sent.filter((s) => s.path === "/usage/machines");
    expect((await call(w, "GET", MACHINES, { auth })).body).toEqual({
      account: "mona",
      month: "2026-12",
      month_ends_at: "2027-01-01T00:00:00.000Z",
      limit_usd: 50,
      own_limit_usd: 20,
      used_usd: 12.34,
      running: 2,
      usd_per_hour: {
        "standard-1": 0.1,
        "standard-2": 0.2,
        "standard-3": 0.3,
        "standard-4": 0.4,
      },
    });
    for (const limit_usd of [12.5, 0, null])
      expect(
        (await call(w, "PUT", MACHINES, { auth, body: { limit_usd } })).status,
      ).toBe(200);
    expect(asked().map((s) => [s.method, s.body])).toEqual([
      ["GET", null],
      ["PUT", { limitMicros: 12_500_000 }],
      ["PUT", { limitMicros: 0 }],
      ["PUT", { limitMicros: null }],
    ]);
    for (const body of [{}, { limit_usd: -1 }, { limit_usd: "5" }])
      expect([
        body,
        (await call(w, "PUT", MACHINES, { auth, body })).status,
      ]).toEqual([body, 422]);
    for (const who of ["person", "agent"] as const) {
      const other = "Bearer " + w.accounts[who].token;
      expect((await call(w, "GET", MACHINES, { auth: other })).status).toBe(
        404,
      );
    }
    expect(asked()).toHaveLength(4);
  });

  it("sets rate caps, and refuses a malformed one before asking", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.admin.token;
    const r = await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { core: 10 } },
    });
    expect(r.body).toEqual({
      login: "mona",
      rate_limit: {
        core: 10,
        graphql: null,
        pages: null,
        writes_per_minute: null,
        writes_per_hour: null,
      },
    });
    // Main's names (docs/api/rate-limits.md) reach auth.
    const lifted = await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
      auth,
      body: {
        rate_limit: {
          pages: 20_000,
          writes_per_minute: 1000,
          writes_per_hour: 5000,
        },
      },
    });
    expect(lifted.status).toBe(200);
    expect(w.sent.at(-1)?.body).toEqual({
      caps: {
        web: 20_000,
        writesPerMinute: 1000,
        writesPerHour: 5000,
      },
    });
    // Free: an administrator whose own requests or writes are used up can still raise a limit.
    expect(
      w.sent.find((s) => s.path === "/service/credentials/verify")?.body,
    ).toMatchObject({
      meter: { cost: 0, write: false },
    });
    // A misspelled cap is refused, never the default without a word.
    const typo = await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { writes_per_min: 1000 } },
    });
    expect(typo.status).toBe(422);
    const bad = await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
      auth,
      body: { rate_limit: { core: -1 } },
    });
    expect(bad.status).toBe(422);
  });

  it("charges somebody who isn't an administrator for asking to set a limit", async () => {
    const w = fakeWorld();
    const r = await call(w, "PATCH", "/api/admin/users/mona/rate_limit", {
      auth: "Bearer " + w.accounts.person.token,
      body: { rate_limit: { pages: 20_000 } },
    });
    expect(r.status).toBe(403);
    // Asked free first, since it might be an administrator, then charged as a write.
    expect(
      w.sent.flatMap((s) => {
        const meter = (s.body as { meter?: Meter } | null)?.meter;
        return meter === undefined ? [] : [[meter.cost, meter.write]];
      }),
    ).toEqual([
      [0, false],
      [1, true],
    ]);
    expect(w.sent.some((s) => s.path === "/rate")).toBe(false);
  });
});

describe("GET /api/instance", () => {
  it("answers main's shape on a stranger's claim, charging the address, never reading a credential", async () => {
    const w = fakeWorld();
    const r = await call(w, "GET", "/api/instance", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      name: "Acme",
      join: "invite",
      providers: [{ id: "github", name: "GitHub" }],
      claim: false,
      plans: null,
      version: null,
    });
    // The credential isn't verified: the sign-in info is the same for everyone.
    expect(w.sent.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/service/signin/info"],
    ]);
    const info = w.sent[0];
    if (info === undefined) throw new Error("no call");
    expect(await claimAt(info, "auth")).toEqual({
      iss: "api",
      purpose: "sign-in",
      acting: "anonymous",
    });
    expect(w.anon.keys).toHaveLength(1);
    expect(w.subrequests()).toBe(2);
  });

  it("answers the commit the instance was deployed from as version, with no call for it", async () => {
    const w = fakeWorld({
      version: {
        id: "0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b",
        tag: "3ab1d77fd34f",
      },
    });
    const r = await call(w, "GET", "/api/instance");
    expect(r.status).toBe(200);
    expect((r.body as { version: unknown }).version).toBe("3ab1d77fd34f");
    expect(w.subrequests()).toBe(2);
  });

  it("refuses a write", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/instance");
    expect(r.status).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

describe("how much reached someone (GET /api/admin/users/:login/notification-stats)", () => {
  const STATS = "/api/admin/users/mona/notification-stats";
  const HOUR = Date.UTC(2026, 11, 13, 10);
  const inbox = (s: { path: string }) =>
    s.path.startsWith("/stats")
      ? {
          status: 200,
          body: {
            hours: [
              {
                hour: HOUR,
                delivered: 3,
                pushed: 4,
                pushes: 1,
                taken: 0,
                takes: 0,
                nil: 2,
                fold: 1,
              },
            ],
          },
        }
      : undefined;

  it("reads the principal's Inbox with S(api, notification-stats) for a site administrator, in main's shape", async () => {
    const w = fakeWorld({ inbox });
    const r = await call(w, "GET", STATS + "?hours=2", {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      login: "mona",
      hours: [
        {
          hour: "2026-12-13T10:00:00.000Z",
          deliveries: { inbox: 3, push: 1 },
          lines: { inbox: 3, push: 4 },
          nil: 2,
          fold: 1,
        },
      ],
    });
    expect(w.sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["auth", "POST", "/service/credentials/verify"],
      ["auth", "GET", "/service/site-admin"],
      ["directory", expect.any(String), expect.any(String)],
      ["inbox", "GET", "/stats?hours=2"],
    ]);
    const read = w.sent[3];
    if (read === undefined) throw new Error("no call");
    expect(await claimAt(read, "repo")).toEqual({
      iss: "api",
      purpose: "notification-stats",
      acting: "for",
    });
  });

  it("asks for a day when hours isn't given, and 422 for another hours before asking the Inbox", async () => {
    const w = fakeWorld({ inbox });
    const auth = "Bearer " + w.accounts.admin.token;
    expect((await call(w, "GET", STATS, { auth })).status).toBe(200);
    expect(w.sent.at(-1)?.path).toBe("/stats?hours=24");
    const before = w.sent.filter((s) => s.to === "inbox").length;
    for (const hours of ["0", "169", "1.5", "x"]) {
      const r = await call(w, "GET", STATS + "?hours=" + hours, { auth });
      expect([hours, r.status]).toEqual([hours, 422]);
    }
    expect(w.sent.filter((s) => s.to === "inbox")).toHaveLength(before);
  });

  it("refuses an unknown login and anyone but a site administrator, before asking the Inbox", async () => {
    const w = fakeWorld({ inbox });
    const auth = "Bearer " + w.accounts.admin.token;
    expect(
      (
        await call(w, "GET", "/api/admin/users/nobody/notification-stats", {
          auth,
        })
      ).status,
    ).toBe(404);
    expect((await call(w, "GET", STATS)).status).toBe(401);
    for (const who of ["person", "agent"] as const) {
      const r = await call(w, "GET", STATS, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect([who, r.status]).toEqual([who, 403]);
    }
    expect((await call(w, "POST", STATS, { auth })).status).toBe(405);
    expect(w.sent.some((s) => s.to === "inbox")).toBe(false);
  });
});
