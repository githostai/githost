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
  "org-removed",
  "pitr",
  "roles",
  "facts",
  "agent-work",
  "made",
  "hand-back",
  "own",
  "transfer",
  "events",
  "retell",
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

// A stopped agent is refused at every door unless the route is marked, and a marked one is answered
// whoever asks. So only a route whose answer can() decides is marked: can() lets a save to ended/
// through and refuses the rest.
describe("what a stopped agent may still ask repo", () => {
  it("is only what can() decides", () => {
    const marked = [...SERVICE_ROUTES, ...Object.values(OBJECT_ROUTES).flat()]
      .filter((r) => r.whileStopped === true)
      .map((r) => r.method + " " + r.path);
    expect([...new Set(marked)].sort()).toEqual(
      [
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
        "POST /git/still-reads",
        "POST /lfs/batch",
        "POST /lfs/verify",
        "POST /lfs/write",
        "PUT /lfs/file",
      ].sort(),
    );
  });
});
