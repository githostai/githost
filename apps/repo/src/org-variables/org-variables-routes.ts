// The org-variables aspect's routes, within an organization's keys object for Actions (`o<id>`). auth
// decides who may manage them, on the claim that manages the organization's Actions secrets; a run's read
// is its repository's own CI.
import { service, type Route, type RowCeiling } from "@githost/lib/route-table";

/** Most variables an organization keeps (GitHub's 1,000). */
const MAX_VARIABLES = 1000;
/** Most repositories one variable is selected for, as a secret's. */
const MAX_SELECTED = 1000;

const MANAGE = [service(["auth"], "codespaces")];
/** One variable found by its name: its index entry and its row. */
const FOUND = 2;
/** Its selection replaced: every repository it had, and each it's given (its caller's, `each`). */
const RESELECTED = { read: MAX_SELECTED + 10, written: MAX_SELECTED + 10 };
const EACH_SELECTED = { read: 1, written: 1, most: MAX_SELECTED };
const ONE = "/org-variables/variables/:name";
const route = (
  method: Route["method"],
  path: string,
  summary: string,
  rows: RowCeiling,
  accepts: Route["accepts"] = MANAGE,
): Route => ({
  aspect: "org-variables",
  method,
  path,
  accepts,
  subrequests: 0,
  summary,
  rows,
});

const ORG_VARIABLES_ROUTES: readonly Route[] = [
  route(
    "POST",
    "/org-variables/run",
    "What a run in OrgVariables.RunQuery's repository reads, as much as there's room for: OrgVariables.RunAnswer.",
    // Each variable the organization may keep, and whether it's selected here.
    { read: MAX_VARIABLES * 3 + 10, written: 0 },
    [service(["repo"], "actions-job")],
  ),
  route(
    "GET",
    "/org-variables/variables",
    "A page of them with their values (?limit&offset): OrgVariables.Page.",
    // Counted, and walked by name to the page's end.
    { read: MAX_VARIABLES * 3 + 10, written: 0 },
  ),
  route(
    "POST",
    "/org-variables/variables",
    "OrgVariables.Write: a new one. 201; 409 when its name is taken.",
    { read: MAX_VARIABLES + 10, written: 4, each: EACH_SELECTED },
  ),
  route("GET", ONE, "One variable: OrgVariables.Val.", {
    read: FOUND,
    written: 0,
  }),
  route(
    "PATCH",
    ONE,
    "OrgVariables.Write: what's given changes, its name too. 204; 409 onto another.",
    // A rename moves its selection, or a new one replaces it.
    {
      read: MAX_SELECTED * 3 + 10,
      written: MAX_SELECTED * 3 + 10,
      each: EACH_SELECTED,
    },
  ),
  route(
    "DELETE",
    ONE,
    "Forget it, with its selection. 204; 404 for none.",
    RESELECTED,
  ),
  route(
    "GET",
    ONE + "/repositories",
    "The repositories selected for it (?limit&offset): Codespaces.Selected. 409 when its visibility isn't selected, here and below.",
    { read: MAX_SELECTED * 2 + 10, written: 0 },
  ),
  route("PUT", ONE + "/repositories", "{repoIds}: exactly these. 204.", {
    ...RESELECTED,
    each: EACH_SELECTED,
  }),
  route("PUT", ONE + "/repositories/:repoId(\\d+)", "Add one. 204.", {
    read: MAX_SELECTED + 10,
    written: 2,
  }),
  route("DELETE", ONE + "/repositories/:repoId(\\d+)", "Remove one. 204.", {
    read: 5,
    written: 2,
  }),
];

export { MAX_SELECTED, MAX_VARIABLES, ORG_VARIABLES_ROUTES };
