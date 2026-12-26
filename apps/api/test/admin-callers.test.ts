// Every route for site administrators, asked by callers who aren't one: an administrator's limited token
// and an agent are refused on what their credential is, before anything is asked, and an ordinary person
// once auth has said they aren't one.
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "../src/routes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

type World = ReturnType<typeof fakeWorld>;

/** Who the caller is, and what their call counts for: asked of every call. */
const OF_EVERY_CALL = ["/service/credentials/verify", "/rate/charge"];

/** What the call asked of anything besides. */
const askedOf = (w: World) =>
  w.sent
    .filter((s) => !OF_EVERY_CALL.includes(s.path))
    .map((s) => s.to + " " + s.method + " " + s.path);

/** A route's path with a name for each login, and a number for each id. */
const pathOf = (path: string): string =>
  path.replace(/:(\w+)/g, (_, name: string) =>
    name.endsWith("_id") ? "5" : "mona",
  );

const ADMIN_ROUTES = API_ROUTES.filter((r) => r.path.startsWith("/api/admin/"));

/** A body with what the enterprise paths need, so that who's asking is what's refused. */
const bodyFor = (method: string) =>
  method === "GET" ? {} : { body: { login: "newcomer" } };

describe("an administrators' route", () => {
  it("is one of a known many", () => {
    expect(ADMIN_ROUTES.length).toBeGreaterThan(40);
  });

  it.each(ADMIN_ROUTES.map((r) => [r.method, r.path] as const))(
    "%s %s refuses everyone else",
    async (method, path) => {
      for (const who of ["adminNarrow", "agent", "agentToken"] as const) {
        const w = fakeWorld();
        const r = await call(w, method, pathOf(path), {
          auth: "Bearer " + w.accounts[who].token,
          ...bodyFor(method),
        });
        expect([403, 404], who).toContain(r.status);
        expect(askedOf(w), who).toEqual([]);
      }
      const w = fakeWorld();
      const r = await call(w, method, pathOf(path), {
        auth: "Bearer " + w.accounts.person.token,
        ...bodyFor(method),
      });
      // 400 is for a body that says too little, which anyone is told.
      expect([400, 403, 404]).toContain(r.status);
      expect(askedOf(w).filter((s) => !s.startsWith("auth "))).toEqual([]);
    },
  );
});

describe("GitHub Enterprise's paths", () => {
  it.each(
    API_ROUTES.filter(
      (r) =>
        r.path.startsWith("/api/v3/admin/") || r.path.endsWith("/site_admin"),
    ).map((r) => [r.method, r.path] as const),
  )("%s %s refuses an administrator's limited token", async (method, path) => {
    const w = fakeWorld();
    const r = await call(w, method, pathOf(path), {
      auth: "Bearer " + w.accounts.adminNarrow.token,
      ...bodyFor(method),
    });
    expect(r.status).toBe(403);
    expect(askedOf(w).filter((s) => !s.startsWith("directory "))).toEqual([]);
  });
});
