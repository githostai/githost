// The org-variables aspect's routes, within an organization's keys object for Actions (`o<id>`). auth
// decides who may manage them, on the claim that manages the organization's Actions secrets; a run's read
// is its repository's own CI.
import { service, type Route } from "@githost/lib/route-table";

const MANAGE = [service(["auth"], "codespaces")];
const ONE = "/org-variables/variables/:name";
const route = (
  method: Route["method"],
  path: string,
  summary: string,
  accepts: Route["accepts"] = MANAGE,
): Route => ({
  aspect: "org-variables",
  method,
  path,
  accepts,
  subrequests: 0,
  summary,
});

const ORG_VARIABLES_ROUTES: readonly Route[] = [
  route(
    "POST",
    "/org-variables/run",
    "What a run in OrgVariables.RunQuery's repository reads, as much as there's room for: OrgVariables.RunAnswer.",
    [service(["repo"], "actions-job")],
  ),
  route(
    "GET",
    "/org-variables/variables",
    "A page of them with their values (?limit&offset): OrgVariables.Page.",
  ),
  route(
    "POST",
    "/org-variables/variables",
    "OrgVariables.Write: a new one. 201; 409 when its name is taken.",
  ),
  route("GET", ONE, "One variable: OrgVariables.Val."),
  route(
    "PATCH",
    ONE,
    "OrgVariables.Write: what's given changes, its name too. 204; 409 onto another.",
  ),
  route("DELETE", ONE, "Forget it, with its selection. 204; 404 for none."),
  route(
    "GET",
    ONE + "/repositories",
    "The repositories selected for it (?limit&offset): Codespaces.Selected. 409 when its visibility isn't selected, here and below.",
  ),
  route("PUT", ONE + "/repositories", "{repoIds}: exactly these. 204."),
  route("PUT", ONE + "/repositories/:repoId(\\d+)", "Add one. 204."),
  route("DELETE", ONE + "/repositories/:repoId(\\d+)", "Remove one. 204."),
];

export { ORG_VARIABLES_ROUTES };
