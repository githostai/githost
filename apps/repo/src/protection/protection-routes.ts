// The protection aspect's routes within the repository's object `r<repoId>`: branch protection rules,
// each read and written by whoever may change the repository's settings (rules:admin, admin only, as on GitHub).
// GET /rules shows them to every reader (contents:read), as GitHub's rulesets do.
// A pattern travels as one path segment, its slashes encoded (`release%2F*`).
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** At most this many required checks in a rule: a write held by them looks up each. */
const MAX_CHECKS = 50;

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const settings = [principal, COLLAB];

const PROTECTION_ROUTES: readonly Route[] = [
  {
    aspect: "protection",
    method: "GET",
    path: "/rules",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "Every protected pattern with its rule (contents:read), for GitHub's rulesets and the rules on a branch: {rules: Protection.Val[], actors}. With ?actors=1, actors says whether the caller may change the rules (rules:admin), for a ruleset's bypass_actors; else false.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "protection",
    method: "GET",
    path: "/protection",
    accepts: settings,
    subrequests: 1,
    summary:
      "Every protected pattern with its rule, in the order they were protected (rules:admin): at most 100 Protection.Val.",
    // Every rule, one row each, and rules are capped at MAX_RULES (100): its floor and 100 rows.
    rows: { read: 120, written: 0 },
  },
  {
    aspect: "protection",
    method: "GET",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 1,
    summary:
      "The rule written for exactly this pattern (rules:admin). 404 when it isn't protected.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "protection",
    method: "PUT",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 2,
    summary:
      "Write the pattern's rule, protecting it if it wasn't (rules:admin): Protection.RuleWrite, bypass teams by slug. 200 with Protection.Val. Open pulls, auto-merge and merge queues it covers are redone in the background.",
    // A rule moved to a new pattern deletes the old row and writes the new one, each with its audit entry
    // and the number index, then queues the redo of what it covers: 60 R / 34 W past the floor in the
    // system suite's rulesets test (2026-12-20), and a quarter more. Rules are capped at MAX_RULES and one
    // write moves at most one, so it doesn't grow.
    rows: { read: 80, written: 44 },
  },
  {
    aspect: "protection",
    method: "DELETE",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 1,
    summary:
      "Unprotect the pattern (rules:admin). 204; 404 when it isn't protected.",
    // Most 34 R and 23 W past its request's floor (2026-12-19), and a fifth: an administrator's rare
    // change, none of it growing. 9 W are the rule's row, its two indexes and its audit entry; the rest
    // its event, its act, and the steps it queues.
    rows: { read: 40, written: 28 },
  },
];

export { MAX_CHECKS, PROTECTION_ROUTES };
