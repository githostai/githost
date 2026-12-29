// The reads behind "What starts agents here" (githost#114, program #393 journey 7): the rules a
// repository's mods register that start agents, and what the agents each started have spent,
// counting only agents whose budget the viewer may read. The working out is ./rules-shown.ts.
//
// Subrequests, at most 4: the registration (GET /push-hooks, 1), the Repo's rule spend
// (GET /spend/rules, 1), then one ask per owner, the owners with the most spent here first, at most
// MAX_OWNERS (2). A stranger, signed out, reads the registration alone and sees no money.

import * as BudgetClient from "@githost/auth/budget-client";
import { HttpError } from "@githost/lib/http-error";
import type { Listing } from "@githost/repo/pushhooks";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import * as SpendClient from "@githost/repo/spend-client";
import { askOf } from "@githost/rest/issue-spend";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import {
  rulesShown,
  startingHooks,
  type RuleHook,
  type RuleLine,
} from "./rules-shown";

/** The rule rows read: every rule's agents on any real repository, largest first. */
const ROWS = 200;

/** `p`, or null where the callee refuses or doesn't know the target (403, 404). */
export const unlessRefused = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  });

/** A repository's mods with their newest runs, and their hooks that start agents with what those spent. */
export interface RulesHere {
  /** Null: this reader is refused it. */
  readonly listing: Listing | null;
  readonly lines: readonly RuleLine[];
}

/** The mods in repository `repoId`, read as `page` asks, and the lines their starting hooks take, as the viewer may see them. */
export async function rulesHere(
  s: Services,
  repoId: number,
  page: { readonly perPage: number; readonly code?: true },
): Promise<RulesHere> {
  const listing = await unlessRefused(
    onRepo(s, "repo push-hooks", (a) =>
      PushHooksClient.listPushHooks(a, repoId, page),
    ),
  );
  return { listing, lines: await spentBy(s, repoId, startingHooks(listing)) };
}

/** `hooks`' lines, each with what the agents it started spent. */
async function spentBy(
  s: Services,
  repoId: number,
  hooks: readonly RuleHook[],
): Promise<RuleLine[]> {
  // Nothing here starts an agent, so there's no spend to ask about.
  if (hooks.length === 0) return [];
  if (s.viewerId === null) return rulesShown(hooks, [], false, new Map());
  const env = await s.env();
  // GET /spend/rules takes only the fronts' S(web, collab) on the viewer's seal, never the seal
  // itself (as GET /spend, githost#51): unfiltered rows go to a page that filters them.
  const read = await unlessRefused(
    s.withSeal(async (on) => {
      s.budget.spend("repo rule spend");
      return SpendClient.listRules(
        {
          RepoDomain: env.RepoDomain,
          token: await s.claimOn("repo", "collab", on),
        },
        repoId,
        ROWS,
      );
    }),
  );
  if (read === null || read.rows.length === 0)
    return rulesShown(hooks, [], false, new Map());
  const answers = await Promise.all(
    [...askOf(read.rows).entries()].map(async ([ownerId, ids]) => {
      const answer = await unlessRefused(
        s.withSeal(async (on) => {
          s.budget.spend("auth budget readers");
          return BudgetClient.getReaders(
            { AccountDomain: env.AccountDomain, token: on ?? undefined },
            { accountId: ownerId },
            ids,
          );
        }),
      );
      // Only what was asked: an owner can't vouch for an agent it wasn't asked about.
      const asked = new Set(ids);
      return [
        ownerId,
        new Set((answer?.readers ?? []).filter((id) => asked.has(id))),
      ] as const;
    }),
  );
  return rulesShown(hooks, read.rows, read.more, new Map(answers));
}
