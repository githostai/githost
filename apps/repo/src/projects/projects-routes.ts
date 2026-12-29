// The Project Domain's routes, within its object `p<id>` (projects.ts). The fronts call them on the
// caller's seal, or none for a stranger; the Project decides who may (projects-ops.ts). Its owner's
// Tenant alone constructs one. Bounds: the owner's Tenant for the caller's standing (1), and per
// route what more it reaches: an item's Repo, the directory.
import type * as Projects from "./projects.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import {
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/**
 * Written here because config reads this table and may load only data (config/check.ts). Its type is
 * projects.ts's own number, so the two can't differ.
 */
const MAX_TEXT_REPOS: typeof Projects.MAX_TEXT_REPOS = 20;
const MAX_VIEWS: typeof Projects.MAX_VIEWS = 50;
const MAX_PASTE: typeof Projects.MAX_PASTE = 50;
const MAX_PASTE_REPOS: typeof Projects.MAX_PASTE_REPOS = 5;
const MAX_COLLABORATORS: typeof Projects.MAX_COLLABORATORS = 100;
const MAX_TEAMS: typeof Projects.MAX_TEAM_COLLABORATORS = 100;
const MAX_OPTIONS: typeof Projects.MAX_OPTIONS = 50;
const MAX_ITERATIONS_SAVED: typeof Projects.MAX_ITERATIONS_SAVED = 100;
const MAX_COPIED_DRAFTS: typeof Projects.MAX_COPIED_DRAFTS = 100;
const MAX_PER_CELL: typeof Projects.MAX_PER_CELL = 50;
const MAX_DRAWN_COLUMNS: typeof Projects.MAX_DRAWN_COLUMNS = 51;

/** The owner's Tenant making the Project it just numbered. */
const CONSTRUCT = service(["repo"], "projects");

/**
 * An item's Repo telling it its issue changed (project-items-ops.ts). A deleted Project goes on hearing them:
 * a 404 ends the issue's membership, and restored it would be without what it missed.
 */
const FACTS = service(["repo"], "project-facts");

/** mcp's Projects tools, on the caller's seal: the Project judges the principal under it. */
const MCP = service(["mcp"], "projects");

/**
 * The principal mcp's Projects tools act on and its seal, when the claims are mcp's for `projects`.
 * It names the issuer and purpose itself, since a route may take other services' claims beside them.
 */
function underMcp(opened: OpenedClaims | undefined) {
  if (opened?.iss !== "mcp" || opened.claims.kind !== "service")
    return undefined;
  const { purpose, acting } = opened.claims;
  return purpose === "projects" && acting.kind === "on" ? acting : undefined;
}

// The whole Project, which its export reads, bounded by its limits. Written here for the same reason as MAX_TEXT_REPOS.
const MAX_ITEMS: typeof Projects.MAX_ITEMS = 50_000;
const MAX_FIELDS: typeof Projects.MAX_FIELDS = 50;
const MAX_DELETED_FIELDS: typeof Projects.MAX_DELETED_FIELDS = 20;
/** The most values an item has: those of its deleted fields, kept to be restored, are read with the rest. */
const MAX_VALUES = MAX_FIELDS + MAX_DELETED_FIELDS;
const HELD_PAGE: typeof Projects.HELD_PAGE = 50;
const HELD_ASIDE: typeof Projects.HELD_ASIDE = 10;
/**
 * The rows a Project holds at its limits: each item with a value in every field, deleted ones kept to be
 * restored among them, its kept-from-archive
 * row and its number, four rows of its burn-up history (added, closed, reopened, closed: an allowance,
 * since nothing caps how often one is reopened), and 10,000 for the small tables (fields, their options
 * and iterations, views, collaborators, workflows, charts, auto-adds).
 */
const PROJECT_ROWS = MAX_ITEMS * (MAX_VALUES + 7) + 10_000;
/** Rows one written row costs at most, its indexes' entries counted: an item and its three indexes. */
const PER_ROW = 4;

/**
 * What a board or a table reads at most once its open items are kept (projects-ops.ts grid): a page
 * per cell, each item with a value in every field, across every column a board draws, beside every
 * field's options. A table of 120 items in 50 fields read 1,097 (projects-rows.test.ts); this is the
 * widest board, not measured.
 */
const GRID_ROWS =
  MAX_DRAWN_COLUMNS * MAX_PER_CELL * (MAX_VALUES + 2) +
  MAX_FIELDS * (MAX_OPTIONS + 1);

const READ = [anonymous, principal, MCP];
const WRITE = [principal, MCP];

/** Each route with the rows it reads beside its Project's teams, which `withTeams` adds. */
const ROUTES: readonly Route[] = [
  {
    aspect: "projects",
    method: "POST",
    path: "/",
    accepts: [CONSTRUCT],
    subrequests: 2,
    // Its tables made and its first fields, views and workflows: 1,246 read and 230 written,
    // whatever the Project (projects-rows.test.ts).
    rows: { read: 1_600, written: 300 },
    summary:
      "Projects.ProjectCreate: the Project its owner's Tenant numbered, with GitHub's built-in fields, and a copy's template applied. 201 Projects.ProjectVal; 409 once made. The directory's counts (1), a copy's description and README (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/",
    accepts: READ,
    subrequests: 1,
    summary:
      "Projects.ProjectView: the Project, the caller's role, its items and fields counted. The owner's Tenant for the caller's standing (1).",
    // Measured 6 to 10 with the fields and views kept (projects-sql.ts Kept). The first request after
    // the object wakes reads them whole, about 100 to 250 rows more; the ceilings here price a warm use.
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/",
    accepts: WRITE,
    subrequests: 5,
    rows: { read: 20, written: 4 },
    summary:
      "Projects.ProjectPatch (updateProjectV2; an admin's, closing a writer's too) → the Project. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's row: title, visibility, state, description and readme (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/",
    accepts: WRITE,
    subrequests: 2,
    // Its fields and its status update read for the answer; its deletion, the audit log's entry with its copy,
    // and the directory's mark written.
    rows: { read: 60, written: 24 },
    summary:
      "deleteProjectV2 (an admin's) → Projects.ProjectRemoved: the Project as it was, and until when it can be restored. It keeps all it holds and answers only the routes marked `whileDeleted`; its alarm empties it once its time is over. The Tenant (1), the directory's row moved out of its lists (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/deleted",
    accepts: WRITE,
    whileDeleted: true,
    subrequests: 1,
    rows: { read: 20, written: 0 },
    summary:
      "Projects.DeletedProjectVal: who deleted it, when, and until when it can be restored, to its admins; 404 for anybody else, for a Project that's there, and for one that can't be restored now. The Tenant (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/restore",
    accepts: WRITE,
    whileDeleted: true,
    subrequests: 2,
    rows: { read: 60, written: 24 },
    summary:
      "A deleted Project back as it was (an admin's, an agent's too; 404 as GET /deleted) → Projects.ProjectSaved. The Tenant (1), the directory's whole row (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/deleted",
    accepts: WRITE,
    whileDeleted: true,
    subrequests: 2,
    rows: { read: 40, written: 24 },
    summary:
      "A deleted Project gone for good now, by a person who is its admin, themselves: 403 `sign-in-required` for an agent or a fine-grained token, 404 as GET /deleted → 204. Nothing restores it from here; its alarm sends what's left of its audit log and empties it. The Tenant (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/retell",
    accepts: [service(["api"], "retell")],
    subrequests: 0,
    rows: { read: 10, written: 4 },
    summary:
      "An administrator's ask, through api's `retell` seal once auth says they're a site administrator: the alarm tells the directory the whole Project again, as it is then. It's how a fact new to the directory's lists is filled for a Project that hasn't changed since. Nothing else changes and nobody is notified. 202 `{telling: true}`; 404 for a deleted Project, which is in no list.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/retell",
    accepts: [service(["api"], "retell")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "Whether the directory may still not have what the Project has now, through api's `retell` seal. 200 `{telling}`.",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    whileDeleted: true,
    subrequests: 3,
    rows: { read: 20, written: 8 },
    summary:
      "From the Account of the organization that owns it, once nobody can restore that organization ({id, org, at} → {answer: gone | copying | not-its}): emptied, and out of the directory. Its audit log's last copies to the Tenant first (1; `copying` while they haven't arrived), the Tenant, which has to say that the deletion at `at` stands and is over (1), or it's 409 and nothing changes, then the directory (1). One already emptied, or never finished, only leaves the directory. not-its: another account owns it.",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/links/:repoId(\\d+)",
    accepts: WRITE,
    subrequests: 6,
    rows: { read: 20, written: 4 },
    summary:
      "linkProjectV2ToRepository (an admin's, for a repository the caller writes: 403 for one it only reads). 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the Repo's GET / (1), the directory (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/links/:repoId(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    rows: { read: 20, written: 4 },
    summary:
      "unlinkProjectV2FromRepository (an admin's). 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields",
    accepts: READ,
    subrequests: 4,
    summary:
      "Every field in order (≤ 50): Projects.FieldVal[]. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // 11 to 24 measured with the fields kept, as they are past the object's wake (GET / above).
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/fields",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.FieldCreate (a writer's) → 201 the field. 422 for a name taken, past 50 fields, or a single select without options. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts (1).",
    // §4's figure: the fields kept, the items counted on the Project's row, so nothing grows here.
    rows: { read: 40, written: 6 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields/:fieldId(\\d+)",
    accepts: READ,
    subrequests: 4,
    // The field, its options and its kept iterations.
    rows: { read: 20 + MAX_OPTIONS + MAX_ITERATIONS_SAVED, written: 0 },
    summary:
      "One field. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields/:fieldId(\\d+)/use",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.FramedFieldUse (a writer's): the field, how many items have a value in it, and how many have each option or iteration, counted up to Projects.FIELD_USE_COUNTED values. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // The values counted (≤ FIELD_USE_COUNTED, each an index entry and its row, since
    // item_values_field is on field_id alone), the fields with their options and iterations, and
    // the caller's role, whatever the Project's size. Estimated from the query, not measured yet.
    rows: { read: 2_200, written: 0 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/fields/:fieldId(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.FieldPatch (a writer's): renamed, options replaced, or the iterations it showed (the active one, 50 upcoming, the last 3 completed) replaced, older ones kept; values naming one gone are cleared. 409 when expectUpdatedAt is given and the field has changed since. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // A rename measured 14 read and 3 written. Options are the field's row rewritten whole (≤ 50), and the
    // values naming one gone are cleared later, a step at a time (stale_options). Iterations are the
    // costliest: the window read (≤ 54), each given id looked up and inserted, the window's deleted,
    // at most MAX_ITERATIONS_SAVED (100) given.
    rows: { read: 200, written: 160 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/fields/:fieldId(\\d+)/option",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.OptionPatch {id, name, color, description} (a writer's): one option of a single select, the field's others left as they are → Projects.FramedField. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // The field's row rewritten whole with its options (≤ 50), and the Project's touched: as a view's PATCH.
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/fields/:fieldId(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    // Every field and its options read; the field's options deleted, its row kept aside and the fields
    // after it moved up: 1,973 read and 41 written beside 43 fields of 50 options (projects-rows.test.ts).
    rows: {
      read: 200 + MAX_FIELDS * (MAX_OPTIONS + 1),
      written: 50 + MAX_FIELDS + MAX_OPTIONS,
    },
    summary:
      "A custom field goes with its values (a writer's), kept to be restored for 90 days → Projects.FieldRemoved: the field as it was, and until when. 422 with MAX_DELETED_FIELDS kept already. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/fields/deleted",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.DeletedFields: the deleted fields that can be restored, the latest first (a writer's). The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    rows: { read: 20 + MAX_DELETED_FIELDS, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/fields/:fieldId(\\d+)/restore",
    accepts: WRITE,
    subrequests: 5,
    // As its delete: every field and its options read, the field's options written and the fields after it moved.
    rows: {
      read: 200 + MAX_FIELDS * (MAX_OPTIONS + 1),
      written: 50 + MAX_FIELDS + MAX_OPTIONS,
    },
    summary:
      "A deleted field back with its options, iterations and values (a writer's) → Projects.FieldRestored: the field, under its name, or that with “(restored)” where another field has it, and the name it had. 422 with MAX_FIELDS there. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/fields/:fieldId(\\d+)/deleted",
    accepts: WRITE,
    subrequests: 4,
    // Its values and iterations go later, a page an alarm.
    rows: { read: 50 + MAX_DELETED_FIELDS, written: 20 },
    summary:
      "A deleted field gone for good before its 90 days are over: a person's who can edit the Project, never an agent's or a fine-grained token's (403 sign-in-required) → 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items",
    accepts: READ,
    subrequests: 5,
    summary:
      "A page of items in order (?first ≤ 100, ?after the last page's cursor, ?archived=no|yes|all): Projects.Page<ItemVal>. With ?texts=1 the page ends before its items come from more than MAX_TEXT_REPOS repositories. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). With ?whole=1 (the API's and MCP's) it ends before the first item whose owner wasn't asked. With ?query= (GitHub's items(query:) and REST's q) it's the open items that filter keeps, as a view's filter keeps them, cut from the copy a filtered view reads (archived=no only; a 422 past MAX_COPIED_ITEMS), and with ?whole=1 three more owners asked (3), as a filtered view's items.",
    // A page, and with ?query= a filter's iteration offsets past the kept window, as a filtered
    // view's items (projects-sql.ts fieldsTitled): at most 212 more.
    rows: { read: 100 + 212, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/texts",
    accepts: READ,
    subrequests: 1 + MAX_TEXT_REPOS + 3,
    // At most 100 items, each with its repository's row: 305 read for 100 (projects-rows.test.ts).
    rows: { read: 400, written: 0 },
    summary:
      "Projects.ItemTexts: what the issue or pull request of each of `items` (comma-separated ids, at most 100) says now, read from its repository as the caller may; one the caller can't read is left out. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), then each repository's GET /issues/texts (1 each, at most MAX_TEXT_REPOS: a page asked with `texts=1` holds no more; more is a 422).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/contains",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.Contains: which of `numbers` (comma-separated, at most MAX_BATCH_ADD) of the repository `repoId`'s issues and pull requests are items here, archived ones included, ascending; none for a repository the caller doesn't read. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // Measured 11 read for none asked, and about one more for each number (63 at 50), with a fifth over.
    rows: { read: 76, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/archive",
    accepts: READ,
    subrequests: 5,
    summary:
      "The archived items, the latest archived first (?first ≤ 100, ?after the last page's cursor, ?query words of a title, matched only in what the caller reads): Projects.FramedArchive. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). With ?whole=1 a page ends before the first item whose owner wasn't asked, and a search asks three more owners (3), answering no rows, `unasked` and a cursor that goes on while some are left.",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/owners/check",
    accepts: READ,
    subrequests: 6,
    summary:
      "Check the next owners of this Project's items' repositories for the caller (a reader's) → Projects.OwnersChecked {left}: the Tenant (1) for the caller's role, then the directory (1), the Project's owner's Tenant again (1) and up to three other owners' Tenants that have no answer remembered for the caller (3), whose answers are remembered for Projects.OWNER_ANSWER_MS on the caller's credential, in memory, so the next page shows what of theirs the caller reads. Nothing in the request picks whom to ask.",
    // The Project's repositories, one index entry each (at most Projects.MAX_STANDING_REPOS + 1), and its row and the caller's role.
    rows: { read: 1100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/archive",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.ArchiveSet {items ≤ 100, archived} (a writer's): items archived, or brought back, in one write → Projects.FramedArchived, the ones it changed. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts (1).",
    // 100 items of three changes each, an hour apart, measured 2,824 read and 2,327 written: the
    // items and their indexes, and the burn-up's tree, a row a level for each change, summed across
    // all 100 so the levels they share are written once (#483). An item changed more often writes more.
    rows: { read: 3_200, written: 2_700 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items/batch",
    accepts: WRITE,
    subrequests: 8,
    summary:
      "Projects.ItemsAdd {repoId, owner, repo, numbers ≤ MAX_BATCH_ADD, values, named} (a writer's): GitHub's Add item from repository, each taking `values`, and `named` by the field's and option's names → 201 Projects.FramedItemsAdded: those added, those already here, and those not there or the caller can't read, together. A value that doesn't fit, or more items than the Project holds, refuses all of them (422). The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the Repo's POST /project-items/batch, which reads them and records their memberships with their Status (1), the directory's logins (1), its counts (1), and the Repo's PUT /project-items/statuses for those another call or a restore made items by then (1).",
    // Three issues measured 333 read (the fields' and options' reads, the same for any batch) and 16
    // written, about 5 an issue: so for MAX_BATCH_ADD, 50.
    rows: { read: 600, written: 400 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items",
    accepts: WRITE,
    subrequests: 8,
    // 207 read and 95 written with 50 fields (projects-rows.test.ts).
    rows: { read: 300, written: 130 },
    summary:
      "Projects.ItemAdd (a writer's, for an issue or pull request the caller reads) → 201 the item, or the one it already is. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the Repo's POST /project-items/:n, which reads the issue and records the membership (1), the directory's logins (1), its counts (1), its Repo told the Status the \"Item added\" workflow set (1). One it already is: the Tenant (1), the Repo's GET /issues/:n (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/drafts",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.DraftAdd (a writer's) → 201 the draft's item. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts (1).",
    // §4's figure: the items counted on the Project's row, so a draft costs the same at any size. Its
    // burn-up row (item_states and its index) is an allowance in both: 4 read, 2 written. The mark
    // that the directory is behind, set and cleared, is 6 read and 2 written (projects-ops.ts tell).
    rows: { read: 50, written: 17 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/template",
    accepts: READ,
    subrequests: 4,
    // At most MAX_COPIED_DRAFTS drafts, each with a value in every field, and every field's options:
    // 4,247 read for 100 drafts in 44 fields (projects-rows.test.ts).
    rows: {
      read:
        MAX_COPIED_DRAFTS * (MAX_VALUES + 2) + MAX_FIELDS * (MAX_OPTIONS + 1),
      written: 0,
    },
    summary:
      "Projects.ProjectTemplate (?drafts=1 with its drafts, ≤ MAX_COPIED_DRAFTS): what a copy of it takes. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/copy",
    accepts: WRITE,
    subrequests: 5,
    // What GET /template reads: 4,264 read for 100 drafts in 44 fields (projects-rows.test.ts). The
    // copy is written in the new Project, its own object.
    rows: {
      read:
        MAX_COPIED_DRAFTS * (MAX_VALUES + 2) + MAX_FIELDS * (MAX_OPTIONS + 1),
      written: 0,
    },
    summary:
      "Projects.ProjectCopy {ownerId, ownerLogin, title, includeDrafts} (copyProjectV2; a reader's here) → 201 the copy's Projects.ProjectVal, made by its owner's Tenant as the caller, who must be able to make a Project there. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the new owner's Tenant (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/workflows",
    accepts: READ,
    subrequests: 4,
    // Every workflow and auto-add (at most MAX_AUTO_ADDS, 20): 48 read (projects-rows.test.ts).
    rows: { read: 80, written: 0 },
    summary:
      "Projects.FramedWorkflows: GitHub's built-in workflows (ProjectV2Workflow) as the Project runs them, each on or off with the Status option it sets. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/workflows/:workflowNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 80, written: 8 },
    summary:
      "Projects.WorkflowPatch {enabled, optionId, filter, name} (an admin's; a name for a duplicate only) → Projects.FramedWorkflows. 422 for an option that isn't Status's, or a filter a workflow can't run by (@me, a part that doesn't apply). The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/workflows/:workflowNumber(\\d+)/duplicate",
    accepts: WRITE,
    subrequests: 4,
    // As PATCH: the workflows (at most MAX_WORKFLOWS) read to frame the answer, one row written.
    rows: { read: 80, written: 8 },
    summary:
      "GitHub's Duplicate workflow (an admin's): another of its kind, filter and Status, off, as \"<name> (copy)\" → 201 Projects.FramedWorkflows. 422 for Auto-add sub-issues, or past MAX_WORKFLOWS. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/workflows/:workflowNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 80, written: 8 },
    summary:
      "A duplicate workflow deleted (an admin's) → Projects.FramedWorkflows. 422 for one of GitHub's own, which is turned off instead. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/insights",
    accepts: READ,
    subrequests: 4,
    // Every chart (at most MAX_CHARTS, 20): 44 read (projects-rows.test.ts).
    rows: { read: 80, written: 0 },
    summary:
      "Projects.Insights: GitHub's Insights (current charts), one chart drawn from the items (`chart`, a saved chart's number, else the first of a field or the default by Status), with unsaved `layout`, `xField`, `groupField`, `sumField` (empty: none) and `filter`; and every saved chart. A saved chart over time answers a Projects.Burnup. Redacted before filtering. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), whatever the items.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/insights/burnup",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.Burnup: GitHub's burn-up, the items open, completed, not planned and closed at the end of each day in `zone` (the reader's; UTC without one), the last one so far (a week past BURNUP_DAILY_DAYS), over `range` (2w, 1m, 3m, max, or custom with `from` and `to`), through `filter`, counted or `sumField` summed; or a saved `chart` over time with those changes; with where the kept history starts and how many items the caller can't read. Redacted before filtering. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), whatever the items.",
    // The changes in range, MAX_STATE_ROWS at most, one entry each of the covering item_states_at;
    // the Project, its fields and the caller's role. A chart the log serves (#483) reads, for each
    // point, the log's row and at most 166 of removed_tree's, only those its archived and deleted
    // items fill: 121 daily points at worst is 20,200, beside the changes from before the log. The
    // open items' copy is kept warm, as the Project page's is (its first read after a wake reads them
    // whole). Estimated from the queries; measured on #483.
    rows: { read: 26_000, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/status-updates",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.FramedStatusUpdates: GitHub's ProjectV2.statusUpdates, newest first, a page (first 1..MAX_STATUS_UPDATES_PAGE, after) with the total and the caller's role. A reader's. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // A page is at most 51. Past one page the total is counted too, a row an update: room for 200,
    // which is four years of weekly posts.
    rows: { read: 252, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/status-updates",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Projects.StatusUpdateSave {status, startDate, targetDate, body} (createProjectV2StatusUpdate; a writer's, as the caller) → 201 Projects.StatusUpdateVal. 422 for one that says nothing, or a start after its target. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). Then the directory, told the newest (1).",
    // The Project and the caller's role as GET / reads them (12), the update read back (1); written: its
    // row and AUTOINCREMENT's sqlite_sequence (2), and the Project's own row touched, marked and cleared (3).
    rows: { read: 24, written: 5 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/status-updates/:updateId(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "Part of a Projects.StatusUpdateSave (updateProjectV2StatusUpdate; its writer's or an admin's; present and null clears a status or a date) → Projects.StatusUpdateVal. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). Then the directory, told the newest (1).",
    // The Project and the caller's role (12), the update before and after (2); written: its row, the
    // Project's touched, and the mark that the directory is behind, set and cleared (projects-ops.ts tell).
    rows: { read: 24, written: 4 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/status-updates/:updateId(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    summary:
      "A status update deleted (deleteProjectV2StatusUpdate; its writer's or an admin's) → 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). Then the directory, told the newest (1).",
    // The Project and the caller's role (12), the update (1); written: as PATCH's, its row deleted.
    rows: { read: 24, written: 4 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/charts",
    accepts: WRITE,
    subrequests: 4,
    // Every chart (at most MAX_CHARTS, 20): 34 read (projects-rows.test.ts).
    rows: { read: 60, written: 6 },
    summary:
      "Projects.ChartSave {name, kind: 'field', layout, xField, groupField, sumField, filter} or {name, kind: 'time', range, from, to, sumField, filter} (a writer's) → 201 {number}. 422 for a field that can't go there, or past MAX_CHARTS. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/charts/:chartNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 60, written: 6 },
    summary:
      "A chart renamed (`name`), or with `kind` all of what it draws, as a Projects.ChartSave has it (a writer's) → {number}. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/charts/:chartNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 60, written: 6 },
    summary:
      "A chart deleted (a writer's) → 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items/:itemId(\\d+)/convert",
    accepts: WRITE,
    subrequests: 8,
    // 260 read with 50 fields (projects-rows.test.ts).
    rows: { read: 350, written: 10 },
    summary:
      "Projects.ItemConvert {repoId, owner, repo} (convertProjectV2DraftIssueItemToIssue; a writer's): the draft opens an issue there as the caller, and the item, its id, place and values kept, is that issue → Projects.FramedItem. 422 for an item that isn't a draft. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the Repo's POST /issues (1; 2 where the issue an earlier try opened has been deleted), its POST /project-items/:n (1), the directory's logins (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/items/:itemId(\\d+)",
    accepts: READ,
    subrequests: 4,
    // The item, its values and the fields they name: 171 read with 50 fields (projects-rows.test.ts).
    rows: { read: 250, written: 0 },
    summary:
      "One item with its values. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/items/:itemId(\\d+)",
    accepts: WRITE,
    subrequests: 9,
    summary:
      "Projects.ItemPatch (a writer's): values set or cleared, archived or not, a draft's title and body; for githost's web a move in the same write, its issue's assignees and `expect` → Projects.ChangedItem (the item, and what it changed as it was), or 409 conflict with the item now. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's counts when archiving (1), an issue's Repo told its Status when Status changed, and to close it or, with `reopen`, take that close back (1); with `assignees`, its Repo's POST and DELETE /issues/:n/assignees as the caller (2) and the directory's logins (1).",
    // The answer is the item with all its values: 20, and 1 for each (≤ 50 fields). Writes are 2, and
    // 2 for each value set, up to all 50 in one call (docs/contributing/issues.md). A Status that changes reads what
    // it was (1) and writes the item's row once more (movedAt). Closing or reopening its issue
    // adds its row read and written again, and its change of state for the burn-up (2), with its
    // place in the burn-up's log (3). Archiving or restoring reads the item's changes and writes a
    // row of the log's tree at each of 11 levels for each (#483): within this for an item changed
    // a few times.
    rows: { read: 160, written: 110 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/items/values",
    accepts: WRITE,
    subrequests: 4 + MAX_PASTE_REPOS,
    summary:
      "Projects.ValuesSet {fieldId, sets ≤ MAX_PASTE of {itemId, value, was, reopen, after}} (a writer's; githost's web, a table's paste and clear, several cards dragged together, and their Undo): one field's value on many items in one write, each with an `after` placed just after that item (null: the top) → Projects.FramedValuesSet: the items that hold it and what each held before, those left because they no longer held `was`, and those waiting. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2); with Status, at most MAX_PASTE_REPOS of the issues' Repos, one call each, told all of theirs, to close them when Auto-close issue says so or take that close back. Items of the repositories past those wait, unset.",
    // Each item read with its values, before and after (2 × MAX_PASTE × (1 + MAX_VALUES)), the field
    // and the Project with the caller's role (≈ 20); written: each item's value and its own row, with
    // their indexes (2 × PER_ROW each), and with Status an issue closed: its row again and its
    // burn-up history (2 × PER_ROW). When it moved (movedAt) is its row once more, and no index's.
    // Placed too, each item's neighbors (10 read) and its row and place in the index (2 × PER_ROW).
    // MAX_PASTE in one gap halve it past what it holds, so the items around it are respread at most
    // twice, RESPREAD_ITEMS each (300 read and written, as PUT /items/:id/position allows for one).
    rows: {
      read: 2 * MAX_PASTE * (1 + MAX_VALUES) + 20 + MAX_PASTE * 10 + 600,
      written: MAX_PASTE * 6 * PER_ROW + 10 + 600,
    },
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/:itemId(\\d+)/position",
    accepts: WRITE,
    subrequests: 4,
    // 291 read and 44 written with 50 fields (projects-rows.test.ts). A move that finds no room
    // respreads the items around it (projects-sql.ts respread): RESPREAD_ITEMS (128) here, wider
    // and rarer as a spot keeps filling, which tests/system/rows.json's `grows` says.
    rows: { read: 400, written: 300 },
    summary:
      "Projects.ItemMove {after: item id | null, expect} (updateProjectV2ItemPosition; a writer's) → Projects.ChangedItem, or 409 conflict. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/items/:itemId(\\d+)",
    accepts: WRITE,
    subrequests: 7,
    // 352 read and 94 written with 50 fields (projects-rows.test.ts).
    rows: { read: 450, written: 130 },
    summary:
      "The item goes, with its values (a writer's). 204. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), an issue's Repo forgetting the membership first (1), the directory's counts (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/workflows/auto-archive",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 80, written: 8 },
    summary:
      "Projects.AutoArchiveSave {enabled, filter} (an admin's) → Projects.FramedWorkflows: GitHub's auto-archive, run by the object's alarm, at once and then every six hours. 422 for an empty filter, one that doesn't apply whole, or @me. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/workflows/auto-add",
    accepts: WRITE,
    subrequests: 6,
    // Every auto-add (at most MAX_AUTO_ADDS, 20): 95 read beside 20 (projects-rows.test.ts).
    rows: { read: 130, written: 8 },
    summary:
      "Projects.AutoAddSave {repoId, owner, repo, filter, enabled} (an admin's who reads the repository) → 201 Projects.FramedWorkflows: its issues and pull requests the filter takes are added as they open or change. 422 past MAX_AUTO_ADDS, or for a filter that doesn't apply whole. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the repository (1, 2 when made off).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/workflows/auto-add/:autoAddNumber(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    rows: { read: 130, written: 8 },
    summary:
      "Projects.AutoAddPatch {filter, enabled} (an admin's; on, one who reads the repository) → Projects.FramedWorkflows. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the repository (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/workflows/auto-add/:autoAddNumber(\\d+)",
    accepts: WRITE,
    subrequests: 5,
    rows: { read: 130, written: 8 },
    summary:
      "An auto-add deleted (an admin's) → Projects.FramedWorkflows; what it added stays. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the repository (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/offer",
    accepts: [FACTS],
    whileDeleted: true,
    subrequests: 2,
    summary:
      "Projects.FactsTold, from a repository this Project adds from (S(repo, project-facts)) → Projects.OfferAnswer: the item it's added as, or already is, or null where no auto-add's filter takes it. The directory's logins (1), its counts (1).",
    // 39 read and 18 written measured for an issue added with its Status, 11 and none for one it has.
    // Then for each field with options: its row, its value's, and its column's place and count.
    rows: { read: 60 + 4 * MAX_VALUES, written: 24 + 2 * MAX_VALUES },
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/facts",
    accepts: [FACTS],
    whileDeleted: true,
    subrequests: 2,
    summary:
      "Projects.FactsTold, from an item's Repo (S(repo, project-facts)): the item's copy of its issue or pull request told again, and GitHub's default workflows (closed or merged → Status Done, from open). → {itemId}; 404 when the Project or its item for the issue is gone. Restored after a delete, its item goes back first. The directory's logins (1), and its counts for one that goes back (1).",
    // The item with its values, read before and after the logins (2 × MAX_VALUES at most), and 26 to 40
    // measured besides. Written: its facts, its burn-up history and the Status a workflow sets (7
    // measured); nothing when it's told what it has. One that goes back: its row, its values (each with
    // its place and count in its field's column), its state changes and the burn-up's levels.
    rows: { read: 100 + 6 * MAX_VALUES, written: 60 + 4 * MAX_VALUES },
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/held",
    accepts: [FACTS],
    whileDeleted: true,
    subrequests: 1,
    summary:
      "Projects.HeldAsk, from a repository recovered to an earlier moment (S(repo, project-facts)): what this Project holds from it, HELD_PAGE a page → Projects.HeldAnswer; and each issue it no longer has (`aside`, at most HELD_ASIDE) leaves the Project, kept as a deleted one's item is. 404 when the Project is gone. The directory's counts, where any left (1).",
    // A page: two rows an item at most, live or kept. Each set aside: what PUT /items/deleted reads and
    // writes for one.
    rows: {
      read: 60 + 2 * HELD_PAGE,
      written: 4,
      each: {
        read: 100 + 6 * MAX_VALUES,
        written: 60 + 4 * MAX_VALUES,
        most: HELD_ASIDE,
      },
    },
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/items/deleted",
    accepts: [FACTS],
    whileDeleted: true,
    subrequests: 1,
    summary:
      "Projects.DeletedTold, from an item's Repo (S(repo, project-facts)): its issue was deleted, so its item leaves the Project, kept for a restore until it's purged → 204. The directory's counts (1).",
    // The item, its values and its state changes, read, kept as one row and deleted.
    // 173 read and 53 written measured with three values, a sub-issue's telling among them; going back
    // (PUT /items/facts), 225 and 71.
    rows: { read: 100 + 6 * MAX_VALUES, written: 60 + 4 * MAX_VALUES },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.FramedViews: every view, in order (≤ MAX_VIEWS), with the Project and its fields. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/views",
    accepts: WRITE,
    subrequests: 4,
    // Every view, to number it (MAX_VIEWS): 119 read beside 50 (projects-rows.test.ts).
    rows: { read: 200, written: 10 },
    summary:
      "Projects.ViewCreate (createProjectV2View; REST's POST …/views; a writer's; githost's own settings too, so a duplicate is one create) → 201 Projects.FramedView. 422 for a field that isn't here, can't be grouped by, or a second group field. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)",
    accepts: READ,
    subrequests: 4,
    rows: { read: 20, written: 0 },
    summary:
      "Projects.FramedView: one view by its number. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/views/:viewNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.ViewPatch (updateProjectV2View, updateProjectV2ViewPosition's `after`, and githost's own settings: slice, sums, roadmap, columns; a writer's) → Projects.FramedView. A move writes the moved view alone. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // Warm, about 20: the Project and the caller's role (12), the view, its row written and read
    // back, moved the same way, the Project touched. An object just woken reads every view once first
    // (≤ MAX_VIEWS). Past these only when some 50 moves have used up the room between the same two
    // views, and one numbers every view again (projects-sql.ts moveView).
    rows: { read: 20 + MAX_VIEWS, written: 8 },
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/views/:viewNumber(\\d+)/column",
    accepts: WRITE,
    subrequests: 4,
    summary:
      "Projects.ColumnPatch {key, limit?, hidden?} (a writer's): one column of a board, limit null for none, the view's others left as they are → Projects.FramedView. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
    // The view's row rewritten with its columns, and the Project's touched: as a view's PATCH.
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/views/:viewNumber(\\d+)",
    accepts: WRITE,
    subrequests: 4,
    rows: { read: 30, written: 6 },
    summary:
      "deleteProjectV2View (a writer's) → Projects.FramedView as it was; 422 for a Project's last view. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/grid",
    accepts: READ,
    subrequests: 4,
    // See GRID_ROWS. A view with a filter or a sort reads the kept copy, which tests/system/rows.json's
    // `grows` says.
    rows: { read: GRID_ROWS, written: 0 },
    summary:
      "Projects.Grid: a board's or a table's one read (projects-grid.ts). The view, with the query's unsaved overrides (filter, sortBy, groupBy, verticalGroupBy), its items filtered, grouped by columns and paged per cell, \"No <field>\" first; or one cell's next page. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), whatever the items, groups or cells.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/export",
    accepts: READ,
    subrequests: 4,
    summary:
      "Projects.Grid: GitHub's \"Export view data\" (projects-ops.ts exportView). Every item the view shows under the query's filter, sortBy, slice and visibleFields, ungrouped, in one cell, each with the visible fields' values (≤ MAX_ITEMS); perCell, layout and grouping are ignored. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), whatever the items.",
    // The whole view at once: at most every item and its values, the Project at its limits.
    rows: { read: PROJECT_ROWS, written: 0 },
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/access",
    accepts: READ,
    subrequests: 6,
    // Every collaborator, twice: which are agents, then as they stand once the directory has said
    // which of those are gone (projects-rows.test.ts).
    rows: { read: 50 + 4 * MAX_COLLABORATORS, written: 0 },
    summary:
      "Projects.FramedAccess (an admin's): every collaborator with their role, but agents retired or revoked, and whoever left the organization since or is blocked, and the base role on the Project. The Tenant (1), and again for who has left or is blocked (1), the directory for its agents (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/assignable",
    accepts: READ,
    subrequests: 4,
    // Its collaborators once (projects-rows.test.ts).
    rows: { read: 50 + MAX_COLLABORATORS, written: 0 },
    summary:
      "Projects.AssignableAnswer (a writer's): whom a draft may be assigned to, by id: a person's Project's owner, and the people and agents with a role on it. An organization's members come from its Tenant, and the directory names them all. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/base-role",
    accepts: WRITE,
    subrequests: 7,
    // Every collaborator and team before and after: 737 read beside 100 of each (projects-rows.test.ts).
    rows: { read: 50 + 4 * MAX_COLLABORATORS + 4 * MAX_TEAMS, written: 30 },
    summary:
      "{role: none | read | write | admin} (an admin's, an organization's Project): what every member may do here, recorded in the audit log → Projects.BaseRoleSet. 422 on a person's Project. The Tenant (1), and again for who has left or is blocked (1), the directory for its agents (1), and for items from other owners the directory (1) and two more owners' Tenants (2), then the directory, whose lists show members the Project by it (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/collaborators",
    accepts: WRITE,
    subrequests: 8,
    // Every collaborator and team before and after, and a row and its index each changed: 836 read
    // beside 100 of each (projects-rows.test.ts).
    rows: {
      read: 100 + 5 * MAX_COLLABORATORS + 4 * MAX_TEAMS,
      written: 20 + 4 * MAX_COLLABORATORS,
    },
    summary:
      "updateProjectV2Collaborators (an admin's): {collaborators: [{id, login, type, role}]}, each a person's or an agent's role on this Project, or none to take it away → Projects.FramedCollaborators, every collaborator after it. A collaborator's role applies when it's higher than their standing gives. A retired agent's role is deleted first; a revoked one's is kept, unlisted; neither is given one (422), nor is somebody blocked, whose role is kept, unlisted; one of somebody who left the organization since is deleted. The Tenant (1), and again for who left or is blocked (1), and for items from other owners the directory (1) and two more owners' Tenants (2), the directory's agents (1), the owner's Tenant told whose role is changing, which tells each of them (1), then the directory's lists, which show a member a Project they're named on (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/roles-given",
    accepts: [service(["repo"], "roles-given")],
    subrequests: 0,
    // The Project, each account asked about by its key, and its teams.
    rows: { read: 20 + 2 * MAX_COLLABORATORS + 2 * MAX_TEAMS, written: 0 },
    summary:
      "?ids=<account ids> → Projects.RolesGiven, for the owner's Tenant to say in a line what changed (githost#1175): the roles these accounts hold by name now, the base role, whether it's public, and its teams' roles.",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/collaborators/me",
    accepts: WRITE,
    subrequests: 7,
    // Every collaborator and team, read for the caller's, their agents' and what each holds, and again for the
    // directory; a row and its index for each role given up.
    rows: {
      read: 100 + 8 * MAX_COLLABORATORS + 3 * MAX_TEAMS,
      written: 20 + 8 * MAX_COLLABORATORS,
    },
    summary:
      "A person gives up the role this Project gives them by name, whatever it is. 204, with nothing of who else has one. What they hold as a member or through a team stays. 404 for somebody given none; 403 for a limited token or an agent, since only an admin can give it back. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), then the directory's lists (1). `?agents=1`: the roles it gives their own agents by name go too, and each agent is told: the directory for whose they are (1) and the Tenant (1).",
  },
  {
    aspect: "projects",
    method: "PUT",
    path: "/collaborators/teams",
    accepts: WRITE,
    subrequests: 7,
    summary:
      "{teams: [{teamId, role}]} (an admin's, an organization's Project): each of its organization's teams given a role here, or none to take it away; a member of the team holds at least that role, as a person, never an agent → Projects.FramedCollaborators. At most MAX_TEAM_COLLABORATORS teams (422). 422 on a person's Project. The Tenant (1), and again for who has left or is blocked (1), the directory for its agents (1), and for items from other owners the directory (1) and two more owners' Tenants (2), then the directory's copy, for its lists and the team's page (1).",
    // Every collaborator and team before and after, and each team looked up as it's written; written:
    // each team changed, and its audit entry, with their indexes: 1,624 read and 904 written for 100
    // teams given a role at once (projects-rows.test.ts).
    rows: {
      read: 100 + 5 * MAX_COLLABORATORS + 13 * MAX_TEAMS,
      written: 50 + 10 * MAX_TEAMS,
    },
  },

  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/page",
    accepts: READ,
    subrequests: 4,
    // The grid's or the roadmap's (GRID_ROWS).
    rows: { read: GRID_ROWS, written: 0 },
    summary:
      "Projects.ViewPage: a view page's one read (roadmap-ux). The roadmap's (as /roadmap) when the applied layout, the query's else the view's, is a roadmap; else the grid's (as /grid). Takes both queries; a board or table ignores startField, targetField, from and to. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/roadmap",
    accepts: READ,
    subrequests: 4,
    // From the kept copy of the open items: 6 read (projects-rows.test.ts). Its first read after the
    // object wakes reads the copy, which tests/system/rows.json's `grows` says.
    rows: { read: 100, written: 0 },
    summary:
      "Projects.Roadmap: a roadmap's one read (projects-grid.ts roadmap). The grid's groups (one column), each with its span over the whole group and a page of rows with their start, target, marker dates and milestone; the iterations and milestones its markers draw. startField/targetField override the saved ones; from/to bound the milestones. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2), whatever the items or groups.",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/views/:viewNumber(\\d+)/items",
    accepts: READ,
    subrequests: 5,
    summary:
      "Projects.FramedViewItems: GitHub's view items, the view's filter applied, in its order, a page (first, after, texts as GET /items's), with the view and every view (≤ MAX_VIEWS); view 0 is the first view. The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2). With ?whole=1 a page in the Project's order ends before the first item whose owner wasn't asked, and a filtered or sorted one asks three more owners (3), answering no rows, `unasked` and a cursor that goes on while some are left.",
    // And a filter's iteration offsets past the kept window: at most 212 rows (projects-sql.ts fieldsTitled).
    rows: { read: 100 + 212, written: 0 },
  },
];

/**
 * What a caller's role costs besides: a team may have one here, so the Project's teams are read to say
 * what the caller may do, on every route that takes a person or an agent. Added in one place, since a
 * route that left it out held only for a Project without teams.
 */
const withTeams = (route: Route): Route =>
  route.rows !== undefined && route.accepts.includes(principal)
    ? { ...route, rows: { ...route.rows, read: route.rows.read + MAX_TEAMS } }
    : route;

const PROJECTS_ROUTES: readonly Route[] = ROUTES.map(withTeams);

export { CONSTRUCT, PROJECTS_ROUTES, underMcp };
