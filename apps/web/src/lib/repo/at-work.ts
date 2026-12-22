// A repository's public Agents page (githost/githost#257): what each agent last said about the
// repository in the last day, and what agents got done: pull requests merged and issues closed. The
// statuses are the same for every reader who may open it: the Repo picks each agent's words (its said/said-now-ops.ts), and
// answers members what it answers strangers once the page is shown to everyone.
//
// On a public repository it's then read as someone who isn't signed in, whoever is looking, so nothing
// meant for one person can reach the page and a cached copy is right for all. On one that only
// signed-in people can read, and while the page isn't shown to everyone, it's read as its viewer: what
// the words point to has only the titles that viewer may see, so two readers' pages can differ.
// Never share a copy of those.
//
// Bounds, in subrequests: 4. Side by side the statuses (1) and the pull requests and issues agents
// finished last, with what they said of each (1), then the names and which agents the words mention (1), then what the
// words point to (1).
import { MAX_LOOKUP, namedByIdsAndMentions } from "@githost/directory/read";
import type * as Issues from "@githost/repo/issues";
import type { CollabAccess } from "@githost/repo/issues-client";
import * as IssuesClient from "@githost/repo/issues-client";
import * as SaidClient from "@githost/repo/said-client";
import type { Spoke } from "../account/spoke-words";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { agentsNamed, type RefsNow } from "../status-refs";
import { DONE_SHOWN, doneOf, stillHere } from "./at-work-words";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** A merged pull request and the agent that brought it, or a closed issue and the agent that closed it. */
export interface Done extends Omit<Issues.FinishedItem, "by" | "for"> {
  readonly by: string;
  /** Whose work it was, where that isn't `by`; null where it's `by`'s, or the directory doesn't know them. */
  readonly for: string | null;
}

export interface AtWork {
  /** What the words point to now. */
  readonly links: RefsNow;
  /** The agents the words mention that githost has, retired ones too, lowercased: each has a page to open. */
  readonly mentioned: ReadonlySet<string>;
  /** Newest first. */
  readonly said: readonly Spoke[];
  readonly done: readonly Done[];
  /** Every one of `done` was in the last day. */
  readonly today: boolean;
  /** The owners of these agents that are organizations, lowercased. */
  readonly orgs: ReadonlySet<string>;
}

/** Whether anyone at all may open the page, signed in or not. */
const forAnyone = ({ view }: FoundRepo): boolean =>
  view.repo.visibility === "public" && view.repo.settings.publicStatuses;

/** `call` as anyone where anyone may open the page, and otherwise as the viewer. */
async function asItsReaders<T>(
  s: Services,
  found: FoundRepo,
  what: string,
  call: (access: CollabAccess) => Promise<T>,
): Promise<T> {
  if (!forAnyone(found)) return onRepo(s, what, call);
  const { RepoDomain } = await s.env();
  s.budget.spend(what);
  return call({ RepoDomain, token: undefined });
}

export async function readAtWork(
  s: Services,
  found: FoundRepo,
  now: number,
): Promise<AtWork> {
  const [said, finished] = await Promise.all([
    asItsReaders(s, found, "repo statuses", (a) =>
      SaidClient.now(a, found.repoId),
    ),
    asItsReaders(s, found, "repo finished", (a) =>
      IssuesClient.finished(a, found.repoId, { limit: DONE_SHOWN }),
    ),
  ]);
  const got = doneOf(finished.items, now);
  const ids = [
    ...said.statuses.map((x) => x.agentId),
    ...got.done.flatMap((x) => (x.for === null ? [x.by] : [x.by, x.for])),
  ];
  const mentions = [
    ...new Set(
      said.statuses.flatMap((x) =>
        agentsNamed(x.text).map((login) => login.toLowerCase()),
      ),
    ),
  ].slice(0, MAX_LOOKUP);
  if (ids.length > 0) s.budget.spend("directory names by id");
  const { agents, accounts, mentioned } = await namedByIdsAndMentions(
    await s.directory(),
    ids,
    mentions,
  );
  const repo = found.detail.name;
  const whose = (id: number | null): string | null =>
    id === null
      ? null
      : (agents.get(id)?.login ?? accounts.get(id)?.login ?? null);
  const rows = stillHere(said.statuses, agents).map(
    ({ said: x, login }): Spoke => ({
      id: x.agentId,
      login,
      said: {
        text: x.text,
        at: x.at,
        issue: x.issue === null ? null : { repo, ...x.issue },
      },
      withheld: false,
      elsewhere: false,
      madeAt: x.at,
      creator: null,
      working: false,
      starting: false,
      waiting: false,
      asleep: false,
      asks: null,
      wroteBack: null,
      retired: false,
      trouble: null,
      goal: null,
      withMe: null,
    }),
  );
  return {
    said: rows,
    links: await readStatusLinks(
      s,
      rows.flatMap((r) => (r.said === null ? [] : [r.said])),
      { as: forAnyone(found) ? "anyone" : "viewer" },
    ),
    mentioned,
    done: got.done.flatMap((x) => {
      const by = agents.get(x.by)?.login;
      return by === undefined ? [] : [{ ...x, by, for: whose(x.for) }];
    }),
    today: got.today,
    orgs: new Set(
      [...agents.values()].flatMap((a) =>
        a.ownerType === "Organization"
          ? [a.login.slice(0, a.login.indexOf("/")).toLowerCase()]
          : [],
      ),
    ),
  };
}
