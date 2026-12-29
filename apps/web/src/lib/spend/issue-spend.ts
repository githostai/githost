// What agents spent on a repository's issues (program #389), read as GET …/issues/{n}/spend and MCP's `issue`
// read it (@githost/rest/issue-spend), which decides whose spend counts.
//
// Subrequests: the Repo's rows (1), then one ask per owner, at most MAX_OWNERS (2). None for a stranger, who
// sees no money.
import * as BudgetClient from "@githost/auth/budget-client";
import { HttpError } from "@githost/lib/http-error";
import * as SpendClient from "@githost/repo/spend-client";
import type * as Spend from "@githost/repo/spend";
import * as IssueSpend from "@githost/rest/issue-spend";
import type { Services } from "../services/request";

const NOTHING: IssueSpend.SpentHere = {
  issues: [],
  total: 0,
  withheld: false,
};

/** What the viewer may see spent on issues in repository `repoId`, or on one issue there. */
export async function spentHere(
  s: Services,
  repoId: number,
  issue?: Spend.Issue,
): Promise<IssueSpend.SpentHere> {
  if (s.viewerId === null) return NOTHING;
  const env = await s.env();
  return IssueSpend.spentHere(
    {
      // GET /spend takes only the fronts' S(web, collab) on the viewer's seal, never the seal itself
      // (githost#51): unfiltered rows go to what filters them, and to nothing else.
      rows: (id, q) =>
        s
          .withSeal(async (on) => {
            s.budget.spend("repo spend");
            return SpendClient.listSpend(
              {
                RepoDomain: env.RepoDomain,
                token: await s.claimOn("repo", "collab", on),
              },
              id,
              q,
            );
          })
          .catch((e: unknown) => {
            // A repository the viewer can't read: a page shows no money, rather than failing.
            if (
              e instanceof HttpError &&
              (e.status === 403 || e.status === 404)
            )
              return { rows: [], more: false };
            throw e;
          }),
      readers: (ownerId, ids) =>
        s.withSeal(async (on) => {
          s.budget.spend("auth budget readers");
          return BudgetClient.getReaders(
            { AccountDomain: env.AccountDomain, token: on ?? undefined },
            { accountId: ownerId },
            ids,
          );
        }),
    },
    repoId,
    issue,
  );
}
