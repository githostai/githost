// A repository's Actions secrets and variables, and whether pull_request_target runs, for its
// settings page (pages/[owner]/[repo]/settings/actions.astro), on repo's CI client with the viewer's
// seal.
//
// Bounds, in subrequests: actionsSettings 2 (the secrets' names, a page of variables); pullTarget 1;
// lends 1; computers 1; environmentsHeld 1; variables 1; variable 1; each write 1.
import * as CiClient from "@githost/repo/ci-client";
import * as CiComputersClient from "@githost/repo/ci-computers-client";
import type * as Ci from "@githost/repo/ci";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";

/** Every secret a repository may keep (MAX_SECRETS), so one read lists them all. */
const SECRETS_LISTED = 100;
/** How many variables a page lists; a repository keeps at most 500. */
export const VARIABLES_LISTED = 100;

/** Secrets by name, never their values, and page `page` (from 1) of the variables. */
export async function actionsSettings(
  s: Services,
  repoId: number,
  page: number,
): Promise<{ secrets: Ci.Secrets; variables: Ci.Variables }> {
  const [secrets, vars] = await Promise.all([
    onRepo(s, "repo ci secrets", (a) =>
      CiClient.listSecrets(a, repoId, undefined, SECRETS_LISTED, 0),
    ),
    variables(s, repoId, undefined, page),
  ]);
  return { secrets, variables: vars };
}

/** Page `page` (from 1) of the variables of `environment`, or of the repository itself (undefined). */
export const variables = (
  s: Services,
  repoId: number,
  environment: string | undefined,
  page: number,
): Promise<Ci.Variables> =>
  onRepo(s, "repo ci variables", (a) =>
    CiClient.listVariables(
      a,
      repoId,
      environment,
      VARIABLES_LISTED,
      (page - 1) * VARIABLES_LISTED,
    ),
  );

/** What each environment holds, by name: its secrets' and variables' names. */
export const environmentsHeld = (
  s: Services,
  repoId: number,
): Promise<Ci.EnvironmentsHeld> =>
  onRepo(s, "repo ci environments", (a) =>
    CiClient.environmentsHeld(a, repoId),
  );

/** One variable, whole, for its form. 404 when there's none. */
export const variable = (
  s: Services,
  repoId: number,
  environment: string | undefined,
  name: string,
): Promise<Ci.VariableVal> =>
  onRepo(s, "repo ci variable", (a) =>
    CiClient.getVariable(a, repoId, environment, name),
  );

/** Make a variable (`was` undefined), or change the one named `was`, its name included. */
export const saveVariable = (
  s: Services,
  repoId: number,
  environment: string | undefined,
  was: string | undefined,
  name: string,
  value: string,
): Promise<void> =>
  onRepo(s, "repo ci variable write", (a) =>
    CiClient.writeVariable(a, repoId, environment, was, { name, value }),
  );

export const deleteVariable = (
  s: Services,
  repoId: number,
  environment: string | undefined,
  name: string,
): Promise<void> =>
  onRepo(s, "repo ci variable delete", (a) =>
    CiClient.deleteVariable(a, repoId, environment, name),
  );

/** Whether pull_request_target runs here, and which workflow files ask for it (an admin's read). */
export const pullTarget = (
  s: Services,
  repoId: number,
): Promise<Ci.PullTarget> =>
  onRepo(s, "repo ci pull target", (a) => CiClient.getPullTarget(a, repoId));

/** Allow pull_request_target, or stop allowing it. */
export async function setPullTarget(
  s: Services,
  repoId: number,
  allowed: boolean,
): Promise<void> {
  await onRepo(s, "repo ci pull target put", (a) =>
    CiClient.setPullTarget(a, repoId, { allowed }),
  );
}

/** Whether the owner's other repositories may call this one's workflows (githost#578), for its admins. */
export const lends = (s: Services, repoId: number): Promise<Ci.Lends> =>
  onRepo(s, "repo ci lends", (a) => CiClient.getLends(a, repoId));

export async function setLends(
  s: Services,
  repoId: number,
  allowed: boolean,
): Promise<void> {
  await onRepo(s, "repo ci lends put", (a) =>
    CiClient.setLends(a, repoId, { allowed }),
  );
}

/** The computers offered to the repository for its workflow jobs (githost#463), for its admins. */
export const computers = (
  s: Services,
  repoId: number,
): Promise<Ci.Computer[]> =>
  onRepo(s, "repo ci computers", (a) => CiComputersClient.list(a, { repoId }));

/** A computer taken off the repository: its jobs go to it no more. Any admin's. */
export const withdrawComputer = (
  s: Services,
  repoId: number,
  runnerId: string,
): Promise<void> =>
  onRepo(s, "repo ci computers withdraw", (a) =>
    CiComputersClient.withdraw(a, { repoId }, runnerId),
  );
