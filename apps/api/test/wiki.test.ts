// A repository's wiki over REST v3: it's read and written by git, the web and MCP, and GitHub's API
// doesn't answer it as a repository. Only its kept tips (archived-refs, ours) are there.
import { describe, expect, it } from "vitest";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** pin's wiki, and an ordinary repository that took a name like one's before wikis. */
const repos = [
  { id: 901, owner_id: 1, name: "pin.wiki", wiki_of: 501 },
  { id: 902, owner_id: 1, name: "older.wiki" },
];

/** Every archived-refs route, with what each takes. */
const archive = "refs/archive/heads/topic/19700101T000000Z-41";
const KEPT = [
  ["GET", "/archived-refs?ref=refs/heads/topic", undefined],
  ["GET", "/archived-refs/removed", undefined],
  ["DELETE", "/archived-refs?archive=" + archive, undefined],
  ["POST", "/archived-refs/restore", { archive }],
  ["POST", "/archived-refs/removals", { commit: "c".repeat(40) }],
  ["GET", "/archived-refs/removals/1", undefined],
  ["POST", "/archived-refs/removals/1/confirm", undefined],
] as const;

describe("a wiki over REST", () => {
  it("answers on every route exactly as for a repository that never was, signed in or out", async () => {
    const routes = [
      ["GET", ""],
      ["GET", "/commits"],
      ["GET", "/contents/Home.md"],
      ["GET", "/readme"],
      ["GET", "/issues"],
      ["GET", "/collaborators"],
      ["PATCH", ""],
      ["DELETE", ""],
    ] as const;
    for (const [method, sub] of routes)
      for (const who of ["signed out", "person", "outsider"] as const) {
        const answer = async (name: string) => {
          const w = fakeWorld({
            repos,
            // What the owner's Tenant says each may read: `person` the wiki's repository, `outsider` nothing.
            tenant: (s) =>
              s.path === "/projects/standing"
                ? {
                    status: 200,
                    body: {
                      standing: "outside",
                      cap: null,
                      membersOnly: null,
                      unasked: [],
                      teams: [],
                      readable: who === "person" ? [501] : [],
                    },
                  }
                : undefined,
          });
          const r = await call(
            w,
            method,
            "/api/v3/repos/acceptance/" + name + sub,
            {
              ...(who === "signed out"
                ? {}
                : { auth: "Bearer " + w.accounts.person.token }),
            },
          );
          const repo = w.sent.filter((s) => s.to === "repo");
          return {
            status: r.status,
            // The fake's code service answers any name, and its URLs and etag say the name it was
            // asked, so the name a wiki goes on under shows there. The real system's don't: on
            // githost.ai (2026-12-19, signed out), a name no repository can have and a missing one
            // answered the repository, contents, readme, commits, issues, collaborators and branches
            // with equal bodies and equal headers, none of them an etag (all but date, cf-ray,
            // report-to and the rate limit's reset and remaining, which change every request).
            // The limit's reset is the end of this minute, and a minute can end between two answers.
            headers: [...r.headers]
              .filter(([k]) => k !== "date" && k !== "etag")
              .map(([k, v]) => [k, k === "x-ratelimit-reset" ? "" : v]),
            body: JSON.stringify(r.body)
              .replaceAll("~" + name, name)
              .replaceAll(name, "<name>"),
            repo: repo.length,
            directory: w.sent.filter((s) => s.to === "directory").length,
          };
        };
        const wiki = await answer("Pin.Wiki");
        // A name that isn't a wiki's asks the directory nothing more; any `.wiki` name one read more.
        const { directory: _, ...asAny } = wiki;
        const { directory: __, ...never } = await answer("never");
        expect({ method, sub, who, ...asAny }).toEqual({
          method,
          sub,
          who,
          ...never,
        });
        const { directory: missing, ...nothing } = await answer("nothing.wiki");
        expect({ method, sub, who, ...asAny }).toEqual({
          method,
          sub,
          who,
          ...nothing,
        });
        // Who may read it is settled before a delete does anything (rest/silent-http.ts), and there a name nothing has
        // ends, as a wiki does for whoever can't read it. For somebody who can, the delete goes on to find no such name.
        const goesOn = method === "DELETE" && who === "person";
        expect({ method, sub, who, directory: wiki.directory }).toEqual({
          method,
          sub,
          who,
          directory: goesOn ? missing + 1 : missing,
        });
        expect(wiki.repo).toBe(0);
      }
  });

  it("takes a wiki on the kept tips' routes as it takes a repository, in the wiki's own object, asking no more", async () => {
    for (const [method, sub, body] of KEPT) {
      const answer = async (name: string) => {
        const w = fakeWorld({ repos });
        const r = await call(
          w,
          method,
          "/api/v3/repos/acceptance/" + name + sub,
          {
            auth: "Bearer " + w.accounts.person.token,
            ...(body === undefined ? {} : { body }),
          },
        );
        return {
          status: r.status,
          body: r.body,
          // Which object was asked, and what: the wiki's own (901), on the caller's seal, which
          // decides who may, on its parent's roles (repo/can.ts).
          repo: w.sent
            .filter((s) => s.to === "repo")
            .map((s) => [s.name, s.method, s.path, s.authorization !== null]),
          directory: w.sent.filter((s) => s.to === "directory").length,
        };
      };
      const wiki = await answer("Pin.Wiki");
      const repo = await answer("pin");
      expect({ method, sub, status: wiki.status }).toEqual({
        method,
        sub,
        status: repo.status,
      });
      expect(wiki.body).toEqual(repo.body);
      expect(wiki.directory).toBe(repo.directory);
      expect(wiki.repo.length).toBeGreaterThan(0);
      expect(wiki.repo).toEqual(
        repo.repo.map(([n, ...rest]) => [n === "r501" ? "r901" : n, ...rest]),
      );
      expect(wiki.repo.map(([n]) => n)).toContain("r901");
    }
  });

  it("says nothing of a private wiki on those routes: what its object refuses reads as no such name", async () => {
    for (const [method, sub, body] of KEPT)
      for (const who of ["signed out", "person"] as const) {
        const answer = async (name: string) => {
          const w = fakeWorld({
            repos,
            // What the wiki's object says to someone with no role there (wiki-follows.test.ts).
            repo: (s) =>
              s.name === "r901"
                ? {
                    status: 404,
                    body: { type: "not-found", message: "Not Found" },
                  }
                : undefined,
          });
          const r = await call(
            w,
            method,
            "/api/v3/repos/acceptance/" + name + sub,
            {
              ...(who === "signed out"
                ? {}
                : { auth: "Bearer " + w.accounts.person.token }),
              ...(body === undefined ? {} : { body }),
            },
          );
          return { status: r.status, body: r.body };
        };
        const wiki = await answer("pin.wiki");
        expect({ method, sub, who, ...wiki }).toEqual({
          method,
          sub,
          who,
          ...(await answer("nothing.wiki")),
        });
        expect(wiki.status).toBe(
          who === "signed out" && method !== "GET" ? 401 : 404,
        );
      }
  });

  it("leaves an ordinary repository named like one, and every other name, as they were", async () => {
    const w = fakeWorld({ repos });
    const auth = "Bearer " + w.accounts.person.token;
    const older = await call(w, "GET", "/api/v3/repos/acceptance/older.wiki", {
      auth,
    });
    expect(older.status).toBe(200);
    const asked = fakeWorld({ repos });
    await call(asked, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + asked.accounts.person.token,
    });
    const plain = fakeWorld();
    await call(plain, "GET", "/api/v3/repos/acceptance/pin", {
      auth: "Bearer " + plain.accounts.person.token,
    });
    // No read more than before for a name that can't be a wiki's.
    expect(asked.sent.length).toBe(plain.sent.length);
  });
});
