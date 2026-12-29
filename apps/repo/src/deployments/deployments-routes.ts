// The deployments aspect's routes, within the repository's object `r<repoId>`: GitHub's deployments,
// their statuses, and environments. An environment's name travels as one path segment, its slashes
// encoded (`staging%2Feu`).
//
// Bounds: each route makes can()'s one Tenant call; a create naming a commit by an id no branch is at
// the engine's reach of it besides, at most 2.
import {
  anonymous,
  job,
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { MAX_SKIP } from "@githost/lib/page-skip";
import { TIP_ROWS } from "../objects/objects.ts";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const callers = [principal, job, COLLAB];

/** Who may ask a read: anyone, signed out too; can() decides, and a private repository 404s. */
const readers = [anonymous, principal, job, COLLAB];

/**
 * At most this many statuses a deployment. GitHub drops statuses after 90 days; we keep them, so the
 * history a deployment carries is bounded here instead.
 */
const MAX_STATUSES = 1000;

/**
 * A page: each item shown (at most 100) and each passed over to reach a numbered page, a row and
 * its index entry. A sha, a ref, an environment or a task walks its own index; a second filter beside
 * the first is checked on each row of the first's range.
 */
const PAGE_ROWS = {
  read: 10,
  written: 0,
  each: { read: 2, written: 0, most: MAX_SKIP + 100 },
};

/** The most jobs that wait before one environment (ci-reviews-ops.ts), and the most secrets and variables it has. */
const MAX_WAITING = 250;
const MAX_SECRETS = 100;
const MAX_VARIABLES = 100;

/** An environment's rules written, with the audit entry, and each job waiting there and its run's step. */
const RULES_ROWS = {
  read: 20,
  written: 10,
  each: { read: 6, written: 6, most: MAX_WAITING },
};

const DEPLOYMENTS_ROUTES: readonly Route[] = [
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?sha=&ref=&task=&environment=&before=<id>&limit=<1..100>&skip=`: deployments newest first by id, {items: Deployments.Val[], next} (deployments:read). `?commits=<ids>&limit=`: at most limit of each of up to 10 commits, with no next.",
    rows: PAGE_ROWS,
  },
  {
    aspect: "deployments",
    method: "POST",
    path: "/deployments",
    accepts: callers,
    subrequests: 3,
    summary:
      "Deployments.Create → 201 Deployments.Val (deployments:write): the commit its ref names (a commit's id no branch is at, the engine's reach, ≤2), to its environment, made when new. 422 a ref naming no commit here; 409 a required context not passing.",
    // Measured at 13 read and 4 written. Its required contexts are read from the commit's own
    // statuses and checks (tests/system/rows.json).
    rows: { read: 17, written: 5, each: TIP_ROWS },
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary: "A deployment (deployments:read). 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "deployments",
    method: "DELETE",
    path: "/deployments/:deploymentId(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete a deployment and its statuses (deployments:write): 204. 422 for an active one that isn't its environment's only deployment.",
    // Measured at 9 read and 3 written with 2 statuses, and about 2 read and 1 written for each.
    rows: {
      read: 12,
      written: 4,
      each: { read: 3, written: 2, most: MAX_STATUSES },
    },
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)/statuses",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?before=<id>&limit=&skip=`: a deployment's statuses newest first, {items, next} (deployments:read).",
    rows: PAGE_ROWS,
  },
  {
    aspect: "deployments",
    method: "POST",
    path: "/deployments/:deploymentId(\\d+)/statuses",
    accepts: callers,
    subrequests: 1,
    summary:
      "Deployments.StatusCreate → 201 StatusVal (deployments:write); a success marks earlier ones in its environment inactive unless autoInactive is false. 422 past 1,000 a deployment.",
    // Measured at 29 read and 11 written, with the one success before it marked inactive.
    rows: { read: 37, written: 14 },
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/deployments/:deploymentId(\\d+)/statuses/:statusId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary: "A deployment status (deployments:read). 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/environments",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?limit=&skip=`: environments by name, {items: EnvironmentVal[], total} (deployments:read).",
    // Each shown with its newest deployment; `total` is the kept count's one row.
    rows: {
      read: 10,
      written: 0,
      each: { read: 4, written: 0, most: MAX_SKIP + 100 },
    },
  },
  {
    aspect: "deployments",
    method: "GET",
    path: "/environments/:name",
    accepts: readers,
    subrequests: 1,
    summary:
      "An environment, its name one encoded segment (deployments:read). 404 when there's none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "deployments",
    method: "PUT",
    path: "/environments/:name",
    accepts: callers,
    subrequests: 2,
    summary:
      "Deployments.EnvironmentPut → EnvironmentVal, made when new, its rules these from now on (members:admin), kept to one more name where `refs` is one: can(), and the roles of the reviewers it adds. 422 for one with no role here. The jobs waiting there are looked at again.",
    rows: RULES_ROWS,
  },
  {
    aspect: "deployments",
    method: "POST",
    path: "/environments/:name/refs",
    accepts: callers,
    subrequests: 1,
    summary:
      "{name, type: branch|tag} → 201 EnvironmentVal: a name or pattern that may deploy there (members:admin). 422 for an environment not kept to them, 409 for one it has.",
    rows: RULES_ROWS,
  },
  {
    aspect: "deployments",
    method: "PUT",
    path: "/environments/:name/refs/:id(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "{name} → EnvironmentVal: that one's name or pattern from now on (members:admin).",
    rows: RULES_ROWS,
  },
  {
    aspect: "deployments",
    method: "DELETE",
    path: "/environments/:name/refs/:id(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "The EnvironmentVal without that name or pattern (members:admin). 404 when it has none of that number.",
    rows: RULES_ROWS,
  },
  {
    aspect: "deployments",
    method: "DELETE",
    path: "/environments/:name",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete an environment, its rules, secrets and variables (members:admin): 204; its deployments stay, and a job waiting there fails. 404 when there's none.",
    // A secret or a variable is a row, its audit entry and that one's index; a job waiting, as RULES_ROWS has it.
    rows: {
      read: 30,
      written: 20,
      each: {
        read: 6,
        written: 6,
        most: MAX_SECRETS + MAX_VARIABLES + MAX_WAITING,
      },
    },
  },
];

export {
  DEPLOYMENTS_ROUTES,
  MAX_SECRETS,
  MAX_STATUSES,
  MAX_VARIABLES,
  MAX_WAITING,
};
