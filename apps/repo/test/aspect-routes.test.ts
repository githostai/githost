// Every route the Repo Domain's table declares reaches a router: its first path segment is an
// aspect's (ASPECT_ROUTES) or one the Domain answers itself. A route declared, tested at its ops and
// never dispatched answers 404 in production: POST /mentions/heard did, so no agent's hearing a
// mention was ever kept (program#379).
import { describe, expect, it } from "vitest";
import { ASPECT_ROUTES } from "../src/repo/repo-domain.ts";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../src/routes.ts";

/** The segments RepoDomain.route answers before it looks for an aspect (repo-domain.ts). */
const OWN = new Set([
  "",
  "version",
  "restore",
  "purge",
  "pitr",
  "roles",
  "facts",
  "agent-work",
  "hand-back",
  "transfer",
  "events",
  "log",
  "refs",
]);

describe("the Repo Domain's dispatch", () => {
  it("reaches a router for every route its table declares", () => {
    const unreached = (OBJECT_ROUTES["RepoDomain"] ?? [])
      .map((r) => r.path.split("/")[1] ?? "")
      .filter((s) => !OWN.has(s) && !Object.hasOwn(ASPECT_ROUTES, s));
    expect([...new Set(unreached)]).toEqual([]);
  });
});

// A read that's a POST is refused to a stopped agent unless its route is marked, and a marked one is
// answered wherever it's asked. So each mark is here with why it may stand: a new one is a decision.
describe("what a stopped agent may still ask repo", () => {
  it("is what can() decides, and what a Worker asks about others", () => {
    const marked = [...SERVICE_ROUTES, ...Object.values(OBJECT_ROUTES).flat()]
      .filter((r) => r.whileStopped === true)
      .map((r) => r.method + " " + r.path);
    expect([...new Set(marked)].sort()).toEqual(
      [
        // can() decides, and lets only a save to ended/ through.
        "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/built",
        "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/claim",
        "POST /ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/release",
        "POST /ci/runs/:id(\\d+)/logs/claim",
        "POST /code/:action",
        "POST /git/fetch",
        "POST /git/receive",
        "POST /git/receive/commit",
        "POST /git/receive/stage",
        "POST /git/receive/start",
        "POST /git/refs",
        // Asked by githost's own Workers, to decide: roles, teams and standing, never content.
        "GET /directory/repos/:repoId/agents",
        "GET /directory/repos/shown",
        "GET /reach/approvers",
        "GET /reach/compare",
        "POST /reach/members/which",
        "POST /reach/roles",
        "POST /reach/teams/which",
      ].sort(),
    );
  });
});
