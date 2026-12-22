// GitHub's filters on lists of repositories, workflow runs, updates and collaborators: each reaches the
// store that answers it, and a value githost can't answer is refused, never read as the whole list.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** A world whose lists are empty, and the query each store was asked. */
function listWorld() {
  const w = fakeWorld({
    tenant: (s) =>
      s.path.startsWith("/directory/repos?")
        ? { status: 200, body: { repos: [], next: null, count: null } }
        : undefined,
    service: (s) =>
      s.path.startsWith("/reads/repos")
        ? { status: 200, body: { repos: [], cursor: null } }
        : undefined,
    repo: (s) =>
      s.method === "GET" && /^\/(ci\/runs|log)\?/.test(s.path)
        ? { status: 200, body: { items: [], total: 0, next: null } }
        : undefined,
  });
  const auth = "Bearer " + w.accounts.person.token;
  return {
    w,
    status: async (path: string): Promise<number> =>
      (await call(w, "GET", "/api/v3" + path, { auth })).status,
    /** What `store` was asked for `path`, its page left out. */
    asked: async (
      path: string,
      store: string,
    ): Promise<Record<string, string>> => {
      const from = w.sent.length;
      const r = await call(w, "GET", "/api/v3" + path, { auth });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const sent = w.sent.slice(from).find((s) => s.path.startsWith(store));
      const q = Object.fromEntries(
        new URLSearchParams(sent?.path.split("?")[1] ?? "none=1"),
      );
      for (const k of ["limit", "sort", "direction", "ownerId"])
        Reflect.deleteProperty(q, k);
      return q;
    },
  };
}

describe("GitHub's filters on lists", () => {
  it("keeps the caller's repositories by type, or by visibility and affiliation", async () => {
    const { asked, status } = listWorld();
    const repos = (q: string) => asked("/user/repos?" + q, "/reads/repos");
    expect(await repos("type=all")).toEqual({});
    expect(await repos("type=owner")).toEqual({ affiliations: "owner" });
    expect(await repos("type=member")).toEqual({
      affiliations: "collaborator,organization_member",
    });
    expect(await repos("type=private")).toEqual({ privacy: "private" });
    expect(
      await repos("visibility=public&affiliation=owner,collaborator"),
    ).toEqual({ privacy: "public", affiliations: "owner,collaborator" });
    for (const q of [
      "type=mine",
      "visibility=secret",
      "affiliation=boss",
      "type=owner&visibility=public",
    ])
      expect(await status("/user/repos?" + q), q).toBe(422);
  });

  it("keeps an organization's repositories by type, and says when a person's can't be", async () => {
    const { asked, status } = listWorld();
    const org = (q: string) =>
      asked("/orgs/acceptance/repos?" + q, "/directory/repos");
    expect(await org("type=forks")).toEqual({ fork: "true" });
    expect(await org("type=sources")).toEqual({ fork: "false" });
    expect(await org("type=public")).toEqual({ privacy: "public" });
    expect(await status("/orgs/acceptance/repos?type=member")).toBe(422);
    expect(await status("/users/mona/repos?type=member")).toBe(422);
    expect(await status("/users/mona/repos?type=owner")).toBe(200);
  });

  it("keeps workflow runs by when they were made, as gh run list --created asks, and by check suite", async () => {
    const { asked, status } = listWorld();
    const R = "/repos/acceptance/pin/actions/runs?";
    const runs = (q: string) => asked(R + q, "/ci/runs");
    const day = Date.UTC(2026, 11, 1);
    expect(await runs("created=%3E%3D2026-12-01")).toEqual({
      createdFrom: String(day),
    });
    expect(await runs("created=2026-12-01..2026-12-02")).toEqual({
      createdFrom: String(day),
      createdTo: String(day + 2 * 86_400_000 - 1),
    });
    expect(await runs("check_suite_id=12")).toEqual({ suite: "12" });
    expect(await status(R + "created=lately")).toBe(422);
    expect(await status(R + "check_suite_id=x")).toBe(422);
  });

  it("keeps a repository's activity by who, what and how lately", async () => {
    const { w, asked, status } = listWorld();
    const R = "/repos/acceptance/pin/activity?";
    const log = (q: string) => asked(R + q, "/log");
    expect(await log("actor=mona&activity_type=force_push")).toEqual({
      actor: "101",
      move: "force_push",
    });
    const { since } = await log("time_period=day");
    const ago = Date.now() - Number(since);
    expect(ago).toBeGreaterThanOrEqual(86_400_000);
    expect(ago).toBeLessThan(86_400_000 + 60_000);
    for (const q of [
      "time_period=decade",
      "activity_type=poke",
      "direction=asc&actor=mona",
    ])
      expect(await status(R + q), q).toBe(422);
    // Nobody by that name did anything, so the repository isn't asked.
    const from = w.sent.length;
    expect(await status(R + "actor=nobody-here")).toBe(200);
    expect(w.sent.slice(from).some((s) => s.path.startsWith("/log"))).toBe(
      false,
    );
  });

  it("refuses a permission of collaborators it doesn't know", async () => {
    const { status } = listWorld();
    expect(
      await status("/repos/acceptance/pin/collaborators?permission=owner"),
    ).toBe(422);
  });
});
