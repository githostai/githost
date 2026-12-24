// The deployments of the commit a merge made, for the merged pull request's own page (lib/went-out.ts).
//
// Bounds, in subrequests: 1.
import { HttpError } from "@githost/lib/http-error";
import * as DeploymentsClient from "@githost/repo/deployments-client";
import type { Services } from "../services/request";
import { wentOut, type WentOut } from "../went-out";
import { onRepo } from "./collab";

/** As many as are read: a commit put in one place again and again still shows where it stands in each other. */
const READ = 30;

/** Where the commit `sha` stands, place by place. None where the reader may not see deployments, or they can't be read now. */
export async function readWentOut(
  s: Services,
  repoId: number,
  sha: string,
): Promise<readonly WentOut[]> {
  try {
    const { items } = await onRepo(s, "repo deployments", (a) =>
      DeploymentsClient.listDeployments(a, repoId, { sha, limit: READ }),
    );
    return wentOut(items);
  } catch (e) {
    if (e instanceof HttpError) return [];
    throw e;
  }
}
