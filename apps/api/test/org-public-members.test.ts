// An organization's public members, as GitHub has them (githost#537): each member chooses whether
// strangers may see that they belong, private until they make it public, and only that member can
// change it. The fake acceptance org (fakes.ts fakeOrgReach) has mona (admin, 101) as its one member;
// hubot (person) is outside it, and mona/scout is mona's agent. Each route stays within what
// routes.ts says it calls.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const O = "/api/v3/orgs/acceptance";

function boundOf(method: string, path: string): number {
  const r = API_ROUTES.find((x) => x.method === method && x.path === path);
  if (r === undefined) throw new Error("no route " + method + " " + path);
  return r.subrequests;
}

/** The logins of a list's answer. */
const logins = (body: unknown): string[] =>
  Array.isArray(body)
    ? body.map((u: unknown) =>
        typeof u === "object" && u !== null && "login" in u
          ? String(u.login)
          : "",
      )
    : [];

/** What a stranger (signed out, or signed in outside the org) sees of mona's membership. */
async function seen(w: FakeWorld, auth: string | undefined) {
  const as = auth === undefined ? {} : { auth };
  return {
    members: logins((await call(w, "GET", O + "/members", as)).body),
    publicMembers: logins(
      (await call(w, "GET", O + "/public_members", as)).body,
    ),
    one: (await call(w, "GET", O + "/public_members/mona", as)).status,
    member: (await call(w, "GET", O + "/members/mona", as)).status,
  };
}

const HIDDEN = { members: [], publicMembers: [], one: 404, member: 404 };
const SHOWN = {
  members: ["mona"],
  publicMembers: ["mona"],
  one: 204,
  member: 204,
};

describe("an organization's public members", () => {
  it("is private by default, shows once the member makes it public, and hides again", async () => {
    const w = fakeWorld({ orgReads: true });
    const mona = "Bearer " + w.accounts.admin.token;
    const hubot = "Bearer " + w.accounts.person.token;
    expect(await seen(w, undefined)).toEqual(HIDDEN);
    expect(await seen(w, hubot)).toEqual(HIDDEN);

    const put = await call(w, "PUT", O + "/public_members/mona", {
      auth: mona,
    });
    expect(put.status).toBe(204);
    expect(await seen(w, undefined)).toEqual(SHOWN);
    expect(await seen(w, hubot)).toEqual(SHOWN);

    const del = await call(w, "DELETE", O + "/public_members/mona", {
      auth: mona,
    });
    expect(del.status).toBe(204);
    expect(await seen(w, undefined)).toEqual(HIDDEN);
    expect(await seen(w, hubot)).toEqual(HIDDEN);
  });

  it("is that member's alone to change: anyone else, an agent and a stranger are refused", async () => {
    const w = fakeWorld({ orgReads: true });
    for (const method of ["PUT", "DELETE"]) {
      // Someone else, about mona.
      const other = await call(w, method, O + "/public_members/mona", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(other.status, method).toBe(403);
      // An agent, about itself: organization members who show are people. GitHub's 403.
      const agent = await call(w, method, O + "/public_members/mona%2Fscout", {
        auth: "Bearer " + w.accounts.agent.token,
      });
      expect(agent.status, method).toBe(403);
      expect(agent.body).toMatchObject({ type: "not-a-user" });
      // Signed out.
      const anon = await call(w, method, O + "/public_members/mona");
      expect(anon.status, method).toBe(401);
    }
    expect(await seen(w, undefined)).toEqual(HIDDEN);
  });

  it("answers an agent's as never public, and no such person 404", async () => {
    const w = fakeWorld({ orgReads: true });
    for (const login of ["mona%2Fscout", "nobody"])
      expect(
        (await call(w, "GET", O + "/public_members/" + login)).status,
        login,
      ).toBe(404);
  });

  it("stays within each route's bound", async () => {
    const reads = [
      ["/api/v3/orgs/:org/members", O + "/members"],
      ["/api/v3/orgs/:org/public_members", O + "/public_members"],
      [
        "/api/v3/orgs/:org/public_members/:username",
        O + "/public_members/mona",
      ],
      ["/api/v3/orgs/:org/members/:username", O + "/members/mona"],
    ] as const;
    for (const [route, path] of reads)
      for (const who of ["anonymous", "person", "admin"] as const) {
        const w = fakeWorld({ orgReads: true });
        await call(w, "PUT", O + "/public_members/mona", {
          auth: "Bearer " + w.accounts.admin.token,
        });
        const before = w.subrequests();
        const r = await call(
          w,
          "GET",
          path,
          who === "anonymous"
            ? {}
            : { auth: "Bearer " + w.accounts[who].token },
        );
        expect(r.status, route + " " + who).toBeLessThan(300);
        expect(w.subrequests() - before, route + " " + who).toBeLessThanOrEqual(
          boundOf("GET", route),
        );
      }
    for (const method of ["PUT", "DELETE"]) {
      const w = fakeWorld({ orgReads: true });
      const r = await call(w, method, O + "/public_members/mona", {
        auth: "Bearer " + w.accounts.admin.token,
      });
      expect(r.status).toBe(204);
      expect(w.subrequests()).toBeLessThanOrEqual(
        boundOf(method, "/api/v3/orgs/:org/public_members/:username"),
      );
    }
  });
});
