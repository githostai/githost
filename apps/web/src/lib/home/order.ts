// Home's "What comes first": the top of the order the person's work is actually in, each card with
// who's on it. The order is a Project's, and githost prescribes no shape of Project, so Home starts
// from the work: the issues the agents' newest words name. The Projects those issues are items of are
// shown, each in its own order (its items' positions, GitHub's POSITION).
//
// Bounds, in subrequests: which Projects the named issues are on, one read per repository (at most
// ORDER_REPOS, together); then a Project's first page of items, one read per order shown (at most
// ORDERS_SHOWN, together). Neither grows with the number of agents, issues or Projects. What the viewer
// may not read (403, 404) is left out, and never said to be missing (./order-cards.ts noOrder).

import { HttpError } from "@githost/lib/http-error";
import * as ProjectItemsClient from "@githost/repo/project-items-client";
import * as ProjectsClient from "@githost/repo/projects-client";
import { onProject } from "../projects/on-project";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import type { AgentSaid } from "./agents";
import { noOrder, projectOrder, type Order, type Orders } from "./order-cards";

export {
  moveWords,
  onCard,
  orderShared,
  sharedWords,
  stillDays,
  type CardFacts,
  type OrderCard,
  type Orders,
} from "./order-cards";

/** The repositories whose named issues Home asks after. */
export const ORDER_REPOS = 2;
/** The orders Home shows. */
export const ORDERS_SHOWN = 2;
/** A Project's items Home reads to find its first open ones. */
const PROJECT_ITEMS_READ = 30;

interface NamedRepo {
  readonly repoId: number;
  readonly repo: string;
  readonly numbers: readonly number[];
}

/** The repositories the agents' newest words name, most named first, with the issues named. */
export function orderRepos(agents: readonly AgentSaid[]): NamedRepo[] {
  const named = new Map<
    number,
    { repo: string; n: number; numbers: Set<number> }
  >();
  for (const a of agents) {
    const i = a.said?.issue;
    // Only a numbered issue can be on a Project.
    if (i === undefined || i === null || !("number" in i)) continue;
    const at = named.get(i.repoId) ?? {
      repo: i.repo,
      n: 0,
      numbers: new Set<number>(),
    };
    at.n += 1;
    at.numbers.add(i.number);
    named.set(i.repoId, at);
  }
  return [...named]
    .sort((a, b) =>
      b[1].n !== a[1].n ? b[1].n - a[1].n : a[1].repo.localeCompare(b[1].repo),
    )
    .slice(0, ORDER_REPOS)
    .map(([repoId, { repo, numbers }]) => ({
      repoId,
      repo,
      numbers: [...numbers].slice(0, ProjectItemsClient.PROJECTS_OF_MAX),
    }));
}

/** Not the viewer's to read, or gone: nothing from it. */
const unread =
  <T>(fallback: T) =>
  (e: unknown): T => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return fallback;
    throw e;
  };

/** The top of each Project the named work is in, or why there's none to show. */
export async function readOrders(
  s: Services,
  repos: readonly NamedRepo[],
): Promise<Orders> {
  // Which Projects the named issues are items of: one read per repository, null where it isn't theirs.
  const held = await Promise.all(
    repos.map((r) =>
      onRepo(s, "projects of issues", (a) =>
        ProjectItemsClient.projectsOf(a, r.repoId, r.numbers),
      ).catch(unread(null)),
    ),
  );
  // The Projects holding the most named issues, across the repositories.
  const counts = new Map<number, number>();
  for (const page of held)
    for (const h of page ?? [])
      counts.set(
        h.projectId,
        (counts.get(h.projectId) ?? 0) + h.numbers.length,
      );
  const projects = [...counts]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
    .slice(0, ORDERS_SHOWN)
    .map(([id]) => id);
  const read = await Promise.all(
    projects.map((id) =>
      onProject(s, "project items", (a) =>
        ProjectsClient.items(a, id, {
          archived: "no",
          first: PROJECT_ITEMS_READ,
          after: undefined,
          texts: false,
          whole: false,
          query: "",
        }),
      )
        .then(projectOrder)
        .catch(unread(undefined)),
    ),
  );
  const shown = read.filter((o): o is Order => o !== undefined);
  return shown.length > 0
    ? { shown }
    : {
        shown,
        none: noOrder(
          repos.flatMap((r, i) => {
            const on = held[i];
            return on == null ? [] : [{ repo: r.repo, projects: on.length }];
          }),
        ),
      };
}
