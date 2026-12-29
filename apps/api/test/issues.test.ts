// REST v3's issues area through api: the routing, the caller's seal on the Repo call, and what only
// api adds (401 before any Domain, 201 and Location, ETag and 304, 404 for a number that isn't
// one). What each call answers is @githost/rest's, tested there.
import { issueId } from "@githost/github-shapes/ids";
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { askedOfRepo, ORIGIN, call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";
/** The `id` of acceptance/pin's issue `n`: that repository is 501 (fakes.ts). */
const idOf = (n: number): number => issueId(501, n);

describe("REST v3 issues", () => {
  it("opens an issue on the caller's seal: 201 with its Location", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", PIN + "/issues", {
      auth: "Bearer " + w.accounts.person.token,
      body: { title: "The header overlaps", assignees: ["mona/scout"] },
    });
    expect(r.status).toBe(201);
    const number = (r.body as { number: number }).number;
    expect(r.headers.get("location")).toBe(
      ORIGIN + PIN + "/issues/" + String(number),
    );
    const [open] = askedOfRepo(w);
    expect([open?.name, open?.method, open?.path]).toEqual([
      "r501",
      "POST",
      "/issues",
    ]);
    expect(open?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("says in a header which permission a token lacks, on each list that leaves out what it covers", async () => {
    for (const withheld of [undefined, ["pull_requests"]]) {
      const w = fakeWorld({
        repo: (s) => {
          const path = s.path.split("?")[0];
          const said = withheld === undefined ? {} : { withheld };
          if (path === "/statuses" || path === "/agents/now")
            return {
              status: 200,
              body: { statuses: [], next: null, ...said },
            };
          if (path === "/issues" || path === "/issues/comments")
            return {
              status: 200,
              body: {
                items: [],
                next: null,
                counts: { open: 0, closed: 0 },
                quiet: [],
                ...said,
              },
            };
          return undefined;
        },
      });
      for (const list of [
        "/issues",
        "/issues/comments",
        "/agent-statuses",
        "/agents/now",
      ]) {
        const r = await call(w, "GET", PIN + list, {
          auth: "Bearer " + w.accounts.person.token,
        });
        expect([r.status, r.body], list).toEqual([200, []]);
        expect(r.headers.get("x-githost-withheld"), list).toBe(
          withheld === undefined ? null : "pull_requests",
        );
      }
    }
  });

  it("reads an issue with an ETag, and answers 304 to it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/issues/1", { auth });
    expect(r.status).toBe(200);
    const etag = r.headers.get("etag");
    expect(etag).toMatch(/^W\/".+"$/);
    const again = await call(w, "GET", PIN + "/issues/1", {
      auth,
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(again.status).toBe(304);
  });

  it("answers what agents spent on an issue: only those whose budgets the caller may read", async () => {
    const row = (agentId: number, ownerId: number, microUsd: number) => ({
      issue: { number: 1 },
      title: null,
      agentId,
      budgetId: agentId,
      ownerId,
      microUsd,
      at: Date.UTC(2026, 11, 3),
    });
    const w = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/spend?")
          ? {
              status: 200,
              body: {
                rows: [row(104, 101, 2_000_000), row(105, 101, 500_000)],
                more: false,
              },
            }
          : undefined,
      account: (s) =>
        s.path.startsWith("/budget/readers?")
          ? { status: 200, body: { readers: [104] } }
          : undefined,
    });
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/issues/1/spend", { auth });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      basis: "estimate",
      total_usd: 2,
      agents: [{ usd: 2, last_spent_at: "2026-12-03T00:00:00Z" }],
      withheld: true,
    });
    const asked = w.sent.filter(
      (s) => s.path.startsWith("/spend?") || s.path.startsWith("/budget/r"),
    );
    expect(asked.map((s) => [s.name, s.path])).toEqual([
      ["r501", "/spend?limit=200&number=1"],
      ["a101", "/budget/readers?ids=104,105"],
    ]);
    // Money is for somebody signed in: nothing is asked for a stranger.
    const stranger = fakeWorld();
    const no = await call(stranger, "GET", PIN + "/issues/1/spend");
    expect(no.status).toBe(401);
    expect(stranger.sent.some((s) => s.path.startsWith("/spend?"))).toBe(false);
  });

  it("edits, comments, reacts, and makes labels and milestones", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const patched = await call(w, "PATCH", PIN + "/issues/1", {
      auth,
      body: { state: "closed" },
    });
    expect([patched.status, (patched.body as { state: string }).state]).toEqual(
      [200, "closed"],
    );
    const statuses = await Promise.all(
      (
        [
          ["/issues/1/comments", { body: "Seen it." }],
          ["/issues/1/reactions", { content: "rocket" }],
          ["/issues/comments/1/reactions", { content: "heart" }],
          ["/labels", { name: "ui" }],
          ["/milestones", { title: "v1" }],
        ] as const
      ).map(async ([path, body]) => {
        const r = await call(w, "POST", PIN + path, { auth, body });
        return r.status;
      }),
    );
    expect(statuses).toEqual([201, 201, 201, 201, 201]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method !== "GET")
        .map((s) => s.method + " " + s.path)
        .sort(),
    ).toEqual([
      "PATCH /issues/1",
      "POST /issues/1/comments",
      "POST /issues/1/reactions",
      "POST /issues/comments/1/reactions",
      "POST /milestones",
      "PUT /labels/ui",
    ]);
  });

  it("refuses a stranger's write 401 before any Domain, a non-number 404, and other methods 405", async () => {
    const w = fakeWorld();
    const anon = await call(w, "POST", PIN + "/issues", {
      body: { title: "t" },
    });
    expect(anon.status).toBe(401);
    expect(askedOfRepo(w)).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    expect((await call(w, "GET", PIN + "/issues/x1", { auth })).status).toBe(
      404,
    );
    expect((await call(w, "DELETE", PIN + "/issues/1", { auth })).status).toBe(
      405,
    );
    expect((await call(w, "PUT", PIN + "/labels", { auth })).status).toBe(405);
    expect(
      (await call(w, "POST", PIN + "/issues/1/lock", { auth })).status,
    ).toBe(405);
  });
});

/** The Repo calls a world made: method and path, in order. */
const repoCalls = (w: ReturnType<typeof fakeWorld>): string[] =>
  askedOfRepo(w).map((s) => s.method + " " + s.path);

/** A field of a JSON answer, read without a cast. */
function field(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null
    ? new Map<string, unknown>(Object.entries(body)).get(key)
    : undefined;
}

/** A JSON answer's items: the list, or none when it isn't one. */
function listOf(body: unknown): readonly unknown[] {
  const items: unknown[] = Array.isArray(body) ? body : [];
  return items;
}

describe("REST v3 issues: the rest of GitHub's surface", () => {
  it("lists issues with GitHub's filters, the logins read with the repository, pull requests included", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "GET",
      PIN +
        "/issues?state=all&labels=bug,ui&assignee=*&creator=mona&milestone=none&sort=updated&direction=asc",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    const [list] = repoCalls(w);
    expect(list).toMatch(/^GET \/issues\?/);
    const q = new URLSearchParams(list?.split("?")[1] ?? "");
    expect([
      q.get("state"),
      q.get("labels"),
      q.get("assignee"),
      q.get("milestone"),
      q.get("sort"),
      q.get("direction"),
    ]).toEqual(["all", "bug,ui", "any", "none", "updated", "asc"]);
    expect(
      (
        await call(w, "GET", PIN + "/issues?state=shut", {
          auth: "Bearer " + w.accounts.person.token,
        })
      ).status,
    ).toBe(422);
  });

  it("reads, edits and deletes a comment by id, and lists the repository's comments with Link", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const got = await call(w, "GET", PIN + "/issues/comments/1", { auth });
    expect(got.status).toBe(200);
    const edited = await call(w, "PATCH", PIN + "/issues/comments/1", {
      auth,
      body: { body: "Edited." },
    });
    expect([edited.status, field(edited.body, "body")]).toEqual([
      200,
      "Edited.",
    ]);
    const gone = await call(w, "DELETE", PIN + "/issues/comments/1", { auth });
    expect(gone.status).toBe(204);
    const list = await call(w, "GET", PIN + "/issues/comments", { auth });
    expect(list.status).toBe(200);
    expect(list.headers.get("link")).toMatch(/rel="next"/);
    expect(repoCalls(w)).toEqual([
      "GET /issues/comments/1",
      "PATCH /issues/comments/1",
      "DELETE /issues/comments/1",
      expect.stringMatching(/^GET \/issues\/comments\?/),
    ]);
  });

  it("pins a comment, saying who and when, and unpins it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const plain = await call(w, "GET", PIN + "/issues/comments/1", { auth });
    expect(field(plain.body, "pin")).toBeNull();
    const pinned = await call(w, "PUT", PIN + "/issues/comments/1/pin", {
      auth,
    });
    expect(pinned.status).toBe(200);
    const pin = field(pinned.body, "pin");
    expect(field(pin, "pinned_at")).toMatch(/^\d{4}-/);
    expect(field(field(pin, "pinned_by"), "login")).toMatch(/./);
    const gone = await call(w, "DELETE", PIN + "/issues/comments/1/pin", {
      auth,
    });
    expect(gone.status).toBe(204);
    const other = await call(w, "GET", PIN + "/issues/comments/1/pin", {
      auth,
    });
    expect(other.status).toBe(405);
    expect(repoCalls(w)).toEqual([
      "GET /issues/comments/1",
      "PUT /issues/comments/1/pin",
      "DELETE /issues/comments/1/pin",
    ]);
  });

  it("lists reactions, filtered by content, and deletes one by the id it was listed with", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", PIN + "/issues/1/reactions?content=rocket", {
      auth,
    });
    expect(r.status).toBe(200);
    const items = listOf(r.body);
    expect(items.map((i) => field(i, "content"))).toEqual(["rocket"]);
    const id = field(items[0], "id");
    expect(typeof id).toBe("number");
    const gone = await call(
      w,
      "DELETE",
      PIN + "/issues/1/reactions/" + String(id),
      { auth },
    );
    expect(gone.status).toBe(204);
    expect(repoCalls(w).at(-1)).toBe("DELETE /issues/1/reactions/rocket");
    const c = await call(w, "DELETE", PIN + "/issues/comments/1/reactions/1", {
      auth,
    });
    expect(c.status).toBe(204);
    expect(repoCalls(w).at(-1)).toBe("DELETE /issues/comments/1/reactions/-1");
  });

  it("reads, adds, replaces and removes an issue's labels, a list body as GitHub takes it", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const got = await call(w, "GET", PIN + "/issues/1/labels", { auth });
    expect(got.status).toBe(200);
    const added = await call(w, "POST", PIN + "/issues/1/labels", {
      auth,
      body: ["bug"],
    });
    expect(added.status).toBe(200);
    expect(listOf(added.body).map((l) => field(l, "name"))).toEqual(["bug"]);
    const set = await call(w, "PUT", PIN + "/issues/1/labels", {
      auth,
      body: { labels: [{ name: "bug" }] },
    });
    expect(set.status).toBe(200);
    const one = await call(w, "DELETE", PIN + "/issues/1/labels/good%20first", {
      auth,
    });
    expect(one.status).toBe(200);
    const all = await call(w, "DELETE", PIN + "/issues/1/labels", { auth });
    expect(all.status).toBe(204);
    expect(repoCalls(w)).toEqual([
      "GET /issues/1",
      "POST /issues/1/labels",
      "PUT /issues/1/labels",
      "DELETE /issues/1/labels/good%20first",
      "PUT /issues/1/labels",
    ]);
    const sent = askedOfRepo(w);
    expect(sent.map((s) => s.body)).toEqual([
      null,
      { labels: ["bug"] },
      { labels: ["bug"] },
      null,
      { labels: [] },
    ]);
  });

  it("assigns and unassigns by login, locks and unlocks", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const add = await call(w, "POST", PIN + "/issues/1/assignees", {
      auth,
      body: { assignees: ["mona/scout"] },
    });
    expect(add.status).toBe(201);
    const remove = await call(w, "DELETE", PIN + "/issues/1/assignees", {
      auth,
      body: { assignees: ["mona/scout"] },
    });
    expect(remove.status).toBe(200);
    const lock = await call(w, "PUT", PIN + "/issues/1/lock", {
      auth,
      body: { lock_reason: "too heated" },
    });
    expect(lock.status).toBe(204);
    const unlock = await call(w, "DELETE", PIN + "/issues/1/lock", { auth });
    expect(unlock.status).toBe(204);
    const bad = await call(w, "PUT", PIN + "/issues/1/lock", {
      auth,
      body: { lock_reason: "bored" },
    });
    expect(bad.status).toBe(422);
    expect(repoCalls(w)).toEqual([
      "POST /issues/1/assignees",
      "DELETE /issues/1/assignees",
      "PUT /issues/1/lock",
      "DELETE /issues/1/lock",
    ]);
  });

  it("lists, adds, reorders and removes sub-issues, and reads a parent, in GitHub's shape", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const list = await call(w, "GET", PIN + "/issues/1/sub_issues", { auth });
    expect(list.status).toBe(200);
    const [sub] = listOf(list.body);
    expect(field(sub, "parent_issue_url")).toBe(ORIGIN + PIN + "/issues/1");
    expect(field(sub, "id")).toBe(idOf(2));
    const add = await call(w, "POST", PIN + "/issues/1/sub_issues", {
      auth,
      body: { sub_issue_id: idOf(2) },
    });
    expect(add.status).toBe(201);
    expect(field(add.body, "sub_issues_summary")).toEqual({
      total: 1,
      completed: 0,
      percent_completed: 0,
    });
    const move = await call(w, "PATCH", PIN + "/issues/1/sub_issues/priority", {
      auth,
      body: { sub_issue_id: idOf(2), after_id: idOf(3) },
    });
    expect(move.status).toBe(200);
    const both = await call(w, "PATCH", PIN + "/issues/1/sub_issues/priority", {
      auth,
      body: { sub_issue_id: idOf(2), after_id: idOf(3), before_id: idOf(4) },
    });
    expect(both.status).toBe(422);
    const remove = await call(w, "DELETE", PIN + "/issues/1/sub_issue", {
      auth,
      body: { sub_issue_id: idOf(2) },
    });
    expect(remove.status).toBe(200);
    const parent = await call(w, "GET", PIN + "/issues/2/parent", { auth });
    expect(parent.status).toBe(200);
    expect(repoCalls(w)).toEqual([
      "GET /issues/1/sub_issues?limit=30",
      "POST /issues/1/sub_issues",
      "PATCH /issues/1/sub_issues/priority",
      "DELETE /issues/1/sub_issue",
      "GET /issues/2",
      "GET /issues/2/parent",
    ]);
  });

  it("lists, adds and removes what blocks an issue, in GitHub's shape", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const deps = PIN + "/issues/1/dependencies";
    for (const side of ["blocked_by", "blocking"]) {
      const list = await call(w, "GET", deps + "/" + side, { auth });
      expect(list.status).toBe(200);
      expect(listOf(list.body).map((i) => field(i, "number"))).toEqual([2]);
    }
    const add = await call(w, "POST", deps + "/blocked_by", {
      auth,
      body: { issue_id: idOf(2) },
    });
    expect(add.status).toBe(201);
    expect(field(add.body, "issue_dependencies_summary")).toEqual({
      blocked_by: 1,
      blocking: 0,
      total_blocked_by: 2,
      total_blocking: 0,
    });
    const none = await call(w, "POST", deps + "/blocked_by", {
      auth,
      body: {},
    });
    expect(none.status).toBe(422);
    const remove = await call(
      w,
      "DELETE",
      deps + "/blocked_by/" + String(idOf(2)),
      { auth },
    );
    expect(remove.status).toBe(200);
    expect(repoCalls(w)).toEqual([
      "GET /issues/1/dependencies/blocked_by?limit=30",
      "GET /issues/1/dependencies/blocking?limit=30",
      "POST /issues/1/dependencies/blocked_by",
      "DELETE /issues/1/dependencies/blocked_by/2",
    ]);
  });

  it("refuses a bare number where an issue's id goes, and a sub-issue or blocker elsewhere, alike for one hidden and one that isn't anywhere: no write", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const ROUTES = [
      ["POST", "/sub_issues", (id: number) => ({ sub_issue_id: id })],
      ["DELETE", "/sub_issue", (id: number) => ({ sub_issue_id: id })],
      [
        "PATCH",
        "/sub_issues/priority",
        (id: number) => ({ sub_issue_id: idOf(2), after_id: id }),
      ],
      ["POST", "/dependencies/blocked_by", (id: number) => ({ issue_id: id })],
      ["DELETE", "/dependencies/blocked_by/", undefined],
    ] as const;
    const refused = async (id: number, which: readonly number[]) => {
      const says: unknown[] = [];
      for (const i of which) {
        const [method, path, body] = ROUTES[i] ?? ROUTES[0];
        const r = await call(
          w,
          method,
          PIN + "/issues/1" + path + (body === undefined ? String(id) : ""),
          { auth, body: body?.(id) },
        );
        expect(r.status, method + " " + path).toBe(422);
        says.push(field(r.body, "message"));
      }
      return says;
    };
    for (const m of await refused(2, [0, 1, 2, 3, 4]))
      expect(m).toContain("not its number");
    // A sub-issue elsewhere is added only in a repository of this owner the caller can read; one
    // that's there but hidden (777) and one that isn't anywhere get the same words.
    // A blocker elsewhere, likewise, in a repository of this owner or another owner's public one.
    const hidden = await refused(issueId(777, 2), [0, 3]);
    expect(await refused(issueId(999_999, 2), [0, 3])).toEqual(hidden);
    for (const m of hidden) expect(m).toContain("names no issue you can read");
    expect(repoCalls(w)).toEqual([]);
  });

  it("drops and moves a sub-issue in another repository at the parent's end, and drops a blocker there at the blocked end, naming each by its repository's id", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const unblocked = await call(
      w,
      "DELETE",
      PIN + "/issues/1/dependencies/blocked_by/" + String(issueId(777, 5)),
      { auth },
    );
    expect(unblocked.status).toBe(200);
    expect(
      w.sent.find((s) => s.path === "/issues/1/dependencies-elsewhere")?.body,
    ).toEqual({ side: "blocked_by", repo_id: 777, number: 5 });
    await call(w, "DELETE", PIN + "/issues/1/sub_issue", {
      auth,
      body: { sub_issue_id: issueId(777, 5) },
    });
    await call(w, "PATCH", PIN + "/issues/1/sub_issues/priority", {
      auth,
      body: { sub_issue_id: issueId(777, 5), before_id: idOf(2) },
    });
    expect(repoCalls(w)).toEqual([
      "DELETE /issues/1/dependencies-elsewhere",
      "DELETE /issues/1/sub-issues-elsewhere",
      "PATCH /issues/1/sub_issues/priority",
    ]);
  });

  it("leaves out a link to an issue in a repository the caller can't open, and names one here", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const events = await call(w, "GET", PIN + "/issues/1/events", { auth });
    expect(events.status).toBe(200);
    const links = listOf(events.body).filter(
      (e) => field(e, "event") === "blocked_by_added",
    );
    expect(
      links.map((e) => field(field(e, "blocking_issue"), "number")),
    ).toEqual([2]);
  });

  it("leaves out every event of a page the caller can't see, with the next page after it", async () => {
    const auth = (w: ReturnType<typeof fakeWorld>) =>
      "Bearer " + w.accounts.person.token;
    const hidden = {
      eventId: 20,
      actor: { accountId: 101, ownerId: null },
      at: 1,
      source: null,
      data: { event: "sub_issue_added", issue: 5, repoId: 777 },
    };
    for (const of of ["events", "timeline"]) {
      const w = fakeWorld({
        repo: (s) =>
          s.path.startsWith("/issues/1/" + of)
            ? {
                status: 200,
                body: {
                  items:
                    of === "events"
                      ? [hidden]
                      : [{ kind: "event", event: hidden }],
                  next: "1.20",
                },
              }
            : undefined,
      });
      const r = await call(w, "GET", PIN + "/issues/1/" + of, {
        auth: auth(w),
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual([]);
      expect(r.headers.get("link")).toContain('rel="next"');
    }
  });

  it("answers an issue's events and timeline as GitHub's: a comment is `commented` with its author as actor", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const events = await call(w, "GET", PIN + "/issues/1/events", { auth });
    expect(events.status).toBe(200);
    const [e] = listOf(events.body);
    expect([field(e, "event"), field(field(e, "label"), "name")]).toEqual([
      "labeled",
      "bug",
    ]);
    const timeline = await call(w, "GET", PIN + "/issues/1/timeline", {
      auth,
    });
    expect(timeline.status).toBe(200);
    const items = listOf(timeline.body);
    expect(items.map((i) => field(i, "event"))).toEqual([
      "commented",
      "labeled",
      "cross-referenced",
      "cross-referenced",
      "closed",
    ]);
    expect(field(items[0], "actor")).toEqual(field(items[0], "user"));
    // What mentioned it here, as it is now; one in another repository isn't described.
    const source = field(field(items[2], "source"), "issue");
    expect([
      field(source, "number"),
      field(source, "title"),
      field(source, "state"),
      String(field(source, "html_url")).endsWith("/pull/4"),
      field(field(source, "pull_request"), "merged_at"),
    ]).toEqual([4, "Fix it", "closed", true, "2023-11-14T22:13:20Z"]);
    expect(field(items[3], "source")).toBeUndefined();
    // The pull request whose merge closed it.
    expect([
      field(items[4], "commit_id"),
      field(field(items[4], "pull_request"), "number"),
    ]).toEqual(["c".repeat(40), 4]);
  });

  it("reads, edits and deletes labels and milestones; an unknown label is 404 and PATCH makes none", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const statuses = [
      (await call(w, "GET", PIN + "/labels", { auth })).status,
      (await call(w, "GET", PIN + "/labels/bug", { auth })).status,
      (
        await call(w, "PATCH", PIN + "/labels/bug", {
          auth,
          body: { new_name: "defect", color: "#ff0000" },
        })
      ).status,
      (await call(w, "DELETE", PIN + "/labels/bug", { auth })).status,
      (await call(w, "GET", PIN + "/milestones?state=all", { auth })).status,
      (await call(w, "GET", PIN + "/milestones/1", { auth })).status,
      (
        await call(w, "PATCH", PIN + "/milestones/1", {
          auth,
          body: { state: "closed" },
        })
      ).status,
      (await call(w, "DELETE", PIN + "/milestones/1", { auth })).status,
    ];
    expect(statuses).toEqual([200, 200, 200, 204, 200, 200, 200, 204]);
    const rename = w.sent.find(
      (s) => s.to === "repo" && s.method === "PUT" && s.path === "/labels/bug",
    );
    expect(rename?.body).toEqual({
      only: "existing",
      newName: "defect",
      color: "ff0000",
    });
    const before = repoCalls(w).length;
    const ghost = await call(w, "PATCH", PIN + "/labels/ghost", {
      auth,
      body: { color: "000000" },
    });
    expect(ghost.status).toBe(404);
    expect(repoCalls(w).slice(before)).toEqual(["PUT /labels/ghost"]);
    // Nor does making one that's there change it.
    const again = await call(w, "POST", PIN + "/labels", {
      auth,
      body: { name: "bug", color: "000000" },
    });
    expect(again.status).toBe(422);
    expect(again.body).toMatchObject({
      errors: [{ resource: "Label", field: "name", code: "already_exists" }],
    });
  });
});

describe("since on the comment lists (githost#840)", () => {
  it("goes to the repository in its own words, and is refused when it isn't a time", async () => {
    for (const [path, asked] of [
      ["/issues/5/comments", "/issues/5/comments"],
      ["/issues/comments", "/issues/comments"],
      ["/pulls/5/comments", "/pulls/5/comments"],
      ["/pulls/comments", "/pulls/comments"],
    ] as const) {
      const w = fakeWorld();
      const get = (since: string) =>
        call(
          w,
          "GET",
          "/api/v3/repos/acceptance/pin" + path + "?since=" + since,
          { auth: "Bearer " + w.accounts.person.token },
        );
      const r = await get("2026-12-22T20:30:00Z");
      expect(r.status, path + JSON.stringify(r.body)).toBe(200);
      const sent = w.sent.find(
        (s) => s.to === "repo" && s.path.split("?")[0] === asked,
      );
      expect(new URLSearchParams(sent?.path.split("?")[1]).get("since")).toBe(
        String(Date.UTC(2026, 11, 22, 20, 30)),
      );
      expect((await get("yesterday")).status, path).toBe(422);
    }
  });
});

describe("sort and direction on the comment lists (githost#840)", () => {
  it("go to the repository, direction only beside a sort, and are refused when they aren't GitHub's", async () => {
    for (const path of [
      "/issues/comments",
      "/pulls/5/comments",
      "/pulls/comments",
    ]) {
      const w = fakeWorld();
      const get = (q: string) =>
        call(w, "GET", "/api/v3/repos/acceptance/pin" + path + "?" + q, {
          auth: "Bearer " + w.accounts.person.token,
        });
      const order = async (q: string): Promise<(string | null)[]> => {
        const from = w.sent.length;
        const r = await get(q);
        expect(r.status, path + JSON.stringify(r.body)).toBe(200);
        const sent = w.sent
          .slice(from)
          .find((s) => s.to === "repo" && s.path.split("?")[0] === path);
        const asked = new URLSearchParams(sent?.path.split("?")[1]);
        return [asked.get("sort"), asked.get("direction")];
      };
      expect(await order("sort=updated&direction=desc")).toEqual([
        "updated",
        "desc",
      ]);
      expect(await order("direction=desc")).toEqual([null, null]);
      expect((await get("sort=length")).status, path).toBe(422);
      expect((await get("sort=created&direction=up")).status, path).toBe(422);
    }
  });
});
