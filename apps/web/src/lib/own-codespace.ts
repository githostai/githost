// The viewer's own codespace, for its page (pages/codespaces/[name].astro). auth answers 404 to anyone but its
// person, admins and the organization's owners included, so the page is a 404 to them too.
//
// Bounds, in subrequests: ownCodespace 1; standInOf 2, and none for one that's running or has no repository.
import { nothingUnpushed } from "@githost/lib/machine-unpushed";
import type * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import { HttpError } from "@githost/lib/http-error";
import { reposWith } from "@githost/rest/names";
import type { StandIn } from "./machine-view";
import type { Services } from "./services/request";

/** The viewer's codespace `name`, or undefined when it isn't theirs or isn't there. */
export async function ownCodespace(
  s: Services,
  name: string,
): Promise<Codespace.Val | undefined> {
  const person = s.viewerId;
  if (person === null) return undefined;
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth codespace");
      return await CodespaceClient.get(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: person },
        name,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/**
 * What `c` shows while it starts: its repository at its branch, as far as the viewer reads it now. Undefined
 * for one that's up, made with no repository, or on one they can't read any more.
 */
export async function standInOf(
  s: Services,
  c: Codespace.Val,
): Promise<StandIn | undefined> {
  const on = c.on;
  if (on === null || c.state === "Available") return undefined;
  const repo = await s.withSeal(async (seal) => {
    s.budget.spend("directory repositories by id");
    s.budget.spend("repo reads readable");
    return (await reposWith(await s.rest(seal), [on.repoId])).get(on.repoId);
  });
  if (repo === undefined) return undefined;
  const git = c.git;
  return {
    repo: `${repo.owner}/${repo.name}`,
    ref: git?.ref ?? on.ref,
    unpushed: c.unpushed === null || !nothingUnpushed(c.unpushed),
  };
}
