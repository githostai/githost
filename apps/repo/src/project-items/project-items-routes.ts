// The project-items aspect's routes, within the repository's object `r<repoId>`: a Project joining
// and leaving an issue or pull request it holds as an item (project-items-ops.ts). Only a Project
// calls them, on repo's own claim: S(repo, project-items), which carries the person's seal (`on`)
// where the Project acts for one.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A Project, on repo's own claim, acting on the person's seal. */
const PROJECT_ITEMS = service(["repo"], "project-items");

/** A reader of the issue, as GET /issues/:n takes one. */
const READ = [anonymous, principal, job, service(FRONTS, "collab")];

/** A Project brought back from a backup, telling a repository restored with it (projects-restore.ts). */
const RESTORED = service(["repo"], "project-restored");

const PROJECT_ITEMS_ROUTES: readonly Route[] = [
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/batch",
    accepts: [PROJECT_ITEMS],
    // can() for issues and for pull requests, 2 each at most; the org's issue types 2.
    subrequests: 6,
    summary:
      "A Project adding up to MAX_BATCH_ADD issues and pull requests here at once (Projects.BatchJoin {projectId, items: [{number, itemId, status}]}): each is read as the person may read it (issues:read or pulls:read), and its membership recorded with its Status, in one transaction. Projects.BatchJoinAnswer: those joined, and the numbers that aren't there or the person can't read, together.",
    // Three issues measured 25 read and 6 written, about 3 and 2 an issue: so for MAX_BATCH_ADD, 50.
    rows: { read: 240, written: 150 },
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/statuses/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, once for them all, only with a `close` or a `reopen`.
    subrequests: 2,
    summary:
      "A Project telling many of its items' Statuses here at once (a table's paste): {items: ≤ MAX_PASTE of {number, itemId, status, close, reopen}}, each as PUT /project-items/:number/:projectId takes one. Projects.StatusesTold: one StatusTold each, in order; one that fails says so and stops none of the others.",
    // Each item's membership written, and its issue closed or reopened with its event, its version and
    // what hangs off it. Measured for MAX_PASTE, 50, each closed and then each reopened
    // (tests/system/rows-projects.ts pasteAction): 84 read and 16 written an issue, 4,181 and 801 in
    // all, plus a fifth.
    rows: { read: 5_050, written: 970 },
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/restored/:projectId(\\d+)",
    accepts: [RESTORED],
    subrequests: 0,
    summary:
      "A restored Project's items here {items: [{number, itemId, status}], autoAdd}, at most a Project's: the memberships recorded, and whether an auto-add of its that's on takes from here. A number with no issue or pull request here is passed over. 204.",
    // At most a Project's items (Projects.MAX_ITEMS, 50,000): each one's issue looked up and its membership written.
    rows: { read: 150_010, written: 150_010 },
  },
  {
    aspect: "project-items",
    method: "GET",
    path: "/project-items/:number(\\d+)",
    accepts: READ,
    // can() 2.
    subrequests: 2,
    // A page of at most 100 memberships, by key: 8 read for one (projects-rows.test.ts).
    rows: { read: 20 + 2 * 100, written: 0 },
    summary:
      "A page of the Projects the issue or pull request is an item of (issues:read or pulls:read), by Project id: ?first ≤ 100, ?after a Project id. Each with its item's id and Status as the Project last told it (ProjectItemsSql.ListedPage). Which of them the caller may see is the Projects' to say: GraphQL's `projectItems` asks the directory.",
  },
  {
    aspect: "project-items",
    method: "GET",
    path: "/project-items/projects",
    accepts: READ,
    // can() 2.
    subrequests: 2,
    // The numbers (≤ 20) and the memberships they find, at most PROJECTS_OF_ROWS (40), by key.
    rows: { read: 80, written: 0 },
    summary:
      "Which Projects the issues ?numbers= (comma-separated, at most 20) are items of (issues:read): each Project id with the numbers it holds, most first (ProjectItemsSql.ProjectsOf). One read for Home's \"What comes first\", whatever the number of Projects; which of them the caller may see is the Projects' to say.",
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/:number(\\d+)/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, only with `close` or `reopen`.
    subrequests: 2,
    // The membership: 2 read and 1 written (projects-rows.test.ts). With `close` or `reopen`, the
    // issue's change as PATCH /issues/:n makes it, not measured here.
    rows: { read: 120, written: 40 },
    summary:
      "A Project telling its item's Status {itemId, status: {optionId, name} | null, close, reopen}, after a write set or cleared it; nothing is made for a membership not here. With `close` (its \"Auto-close issue\" workflow), an open issue is closed as completed by the person, when they may close it here (issues:write; its author or triage; the path rule). With `reopen` (that close's closedAt: Undo), the issue is reopened by the person, under the same rule, while it is still closed as completed at that time (an edit, label or comment since doesn't stop it; a reopen, a close again or not planned does). Projects.StatusTold {autoClose, reopened, issue}: closed or refused (the Status is kept either way), reopened, changed or refused, each null for nothing to do; and the issue's state after.",
  },
  {
    aspect: "project-items",
    method: "POST",
    path: "/project-items/:number(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 2, the org's issue types 2, as GET /issues/:n.
    subrequests: 4,
    // The issue and its membership: 11 read and 2 written (projects-rows.test.ts).
    rows: { read: 30, written: 6 },
    summary:
      "A Project adding the issue or pull request as item {projectId, itemId}: it's read as the person may read it (issues:read or pulls:read). The membership is recorded in the same transaction, so later changes reach the Project (project-items/facts). Issues.Val.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/:number(\\d+)/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    subrequests: 0,
    rows: { read: 6, written: 2 },
    summary:
      "A Project deleting its item for the issue or pull request: the membership ends. 204, whether or not there was one.",
  },
  {
    aspect: "project-items",
    method: "PUT",
    path: "/project-items/auto/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    // can() 4: issues:read and pulls:read, 2 each.
    subrequests: 4,
    rows: { read: 10, written: 2 },
    summary:
      "A Project adding from here by itself (GitHub's auto-add), as the person who sets it reads the issues and pull requests here (issues:read, pulls:read). From then on each issue or pull request opened or changed is offered to it (project-items/offer). 204; 422 past 20 Projects.",
  },
  {
    aspect: "project-items",
    method: "DELETE",
    path: "/project-items/auto/:projectId(\\d+)",
    accepts: [PROJECT_ITEMS],
    subrequests: 0,
    rows: { read: 10, written: 2 },
    summary: "A Project no longer adding from here by itself. 204.",
  },
];

export { PROJECT_ITEMS_ROUTES };
