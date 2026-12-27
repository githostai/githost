// What a credential is, asked before anything is read or said: the lists of what's deleted are a full
// credential's, and a status is an agent's.
import { expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

type World = ReturnType<typeof fakeWorld>;

/** What the call asked of anything, after who the caller is and what it counts for. */
const askedOf = (w: World) =>
  w.sent.filter(
    (s) =>
      s.path !== "/service/credentials/verify" && s.path !== "/rate/charge",
  );

it.each([
  ["repositories", "/api/v3/user/deleted-repos"],
  ["repositories", "/api/v3/orgs/acceptance/deleted-repos"],
  ["Projects", "/api/v3/user/deleted-projects"],
  ["Projects", "/api/v3/orgs/acceptance/deleted-projects"],
])("a limited token lists no deleted %s at %s", async (what, path) => {
  for (const who of ["narrow", "wide", "adminNarrow", "agentToken"] as const) {
    const w = fakeWorld();
    const r = await call(w, "GET", path, {
      auth: "Bearer " + w.accounts[who].token,
    });
    expect(r.status, who).toBe(403);
    expect(JSON.stringify(r.body), who).toContain("can't list deleted " + what);
    expect(askedOf(w), who).toEqual([]);
  }
});

it.each([
  "/api/v3/orgs/acceptance/deleted-repos",
  "/api/v3/orgs/acceptance/deleted-projects",
])(
  "%s is the owners' alone: 404 for a member and an outsider",
  async (path) => {
    // The organization's Tenant says hubot is a member and not an owner, and has no place for mona.
    for (const who of ["person", "admin"] as const) {
      const w = fakeWorld();
      const r = await call(w, "GET", path, {
        auth: "Bearer " + w.accounts[who].token,
      });
      expect(r.status, who).toBe(404);
    }
  },
);

it("only an agent says a status", async () => {
  for (const who of ["person", "admin", "connector", "wide"] as const) {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/user/statuses", {
      auth: "Bearer " + w.accounts[who].token,
      body: { text: "On it" },
    });
    expect([r.status, askedOf(w)], who).toEqual([403, []]);
  }
});
