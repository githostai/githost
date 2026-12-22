// What an organization's agents said in the past day about its public repositories, for whoever isn't
// one of its members (pages/orgs/[org]/agents.astro, githost/githost#258): the same list as REST's
// `GET /orgs/{org}/agents/now` (docs/api/statuses.md), which the Tenant decides alike for everyone.
// So it's asked with no one's seal, and one copy is kept for SHARED_S seconds for everybody looking:
// a page many strangers watch reaches the Tenant once in that time.
//
// Bounds, in subrequests: 3. The list (1, none from a kept copy), the agents' names (1), and what the
// words point to, read as anyone (1).
import { namedByIds } from "@githost/directory/read";
import * as TenantClient from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow } from "../status-refs";
import type { Spoke } from "./spoke-words";

/** How long one copy of an organization's list is kept, in seconds: as REST keeps its own. */
const SHARED_S = 5;
const CACHE = "org-agents-now";

/** A status as the Tenant answers it, its repository by name without the owner's. */
type Shown = Awaited<
  ReturnType<typeof TenantClient.shownStatuses>
>["statuses"][number];

export interface OrgAtWork {
  /** Newest first, retired and revoked agents left out. */
  readonly said: readonly Spoke[];
  readonly links: RefsNow;
}

/** The kept copy of `orgId`'s list, or the Tenant's answer, kept for the next reader. */
async function shownOf(s: Services, orgId: number): Promise<readonly Shown[]> {
  const key = "https://org-agents-now.githost/" + String(orgId);
  const cache = await caches.open(CACHE).catch(() => undefined);
  const kept = await cache?.match(key).catch(() => undefined);
  // Written below, by this function alone: the Tenant's statuses as they came.
  if (kept !== undefined) return (await kept.json()) as readonly Shown[];
  const token = await s.claimOn("repo", "shown", null);
  s.budget.spend("tenant shown statuses");
  const { statuses } = await TenantClient.shownStatuses(
    { TenantDomain: (await s.env()).TenantDomain, token },
    { tenantId: orgId },
  );
  await cache
    ?.put(
      key,
      Response.json(statuses, {
        headers: { "cache-control": "public, max-age=" + String(SHARED_S) },
      }),
    )
    .catch(() => undefined);
  return statuses;
}

export async function readOrgAtWork(
  s: Services,
  org: { readonly id: number; readonly login: string },
): Promise<OrgAtWork> {
  const statuses = await shownOf(s, org.id);
  if (statuses.length === 0) return { said: [], links: new Map() };
  s.budget.spend("directory names by id");
  const { agents } = await namedByIds(
    await s.directory(),
    statuses.map((x) => x.agentId),
  );
  const said = statuses.flatMap((x): Spoke[] => {
    const a = agents.get(x.agentId);
    if (a === undefined || a.retiredAt !== undefined || a.revoked) return [];
    return [
      {
        id: x.agentId,
        login: a.login,
        said: {
          text: x.text,
          at: x.at,
          issue: {
            repo: org.login + "/" + x.issue.repo,
            number: x.issue.number,
          },
        },
        withheld: false,
        elsewhere: false,
        madeAt: x.at,
        creator: null,
        working: false,
        starting: false,
        waiting: false,
        asleep: false,
        retired: false,
        trouble: null,
        goal: null,
        asks: null,
        wroteBack: null,
        withMe: null,
      },
    ];
  });
  return {
    said,
    links: await readStatusLinks(
      s,
      said.flatMap((r) => (r.said === null ? [] : [r.said])),
      { as: "anyone" },
    ),
  };
}
