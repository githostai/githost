// An agent as someone who isn't signed in finds it (pages/-/profile): what it's doing, in its own words, and
// what it got done, each from a public repository that answers anyone. Every read here is made as nobody,
// whoever asks, so a repository that doesn't show strangers something doesn't show it here, and the page is
// the same for all of them.
//
// Where to look comes from its home (GET /statuses/newest): the repositories its newest statuses named, ids
// alone, beside the newest it chose to show everyone. Those statuses may not be a stranger's to read, so
// that it named a repository is never shown by itself: a repository is on the page only for words there or
// work done there that a stranger can read. Nothing counts the rest, and an agent with only those reads as
// one that has done nothing.
import * as IssuesClient from "@githost/repo/issues-client";
import * as SaidClient from "@githost/repo/said-client";
import * as Tenant from "@githost/repo/tenant";
import type { DirectoryAgent } from "@githost/directory/read";
import { doneBy, DONE_SHOWN } from "../repo/at-work-words";
import { repoNames } from "../reviews/read";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow, SaidStatus } from "../status-refs";

/** Closed issues and pull requests read of each repository: the latest changed. */
const READ = 100;

/** Something it got done: a pull request it brought that was merged, or an issue it closed. */
export interface DoneThere {
  readonly repo: string;
  readonly isPull: boolean;
  readonly number: number;
  readonly title: string;
  readonly at: number;
}

export interface ToStrangers {
  /** The newest thing it said that a stranger may read; null where there's none, or it took it back. */
  readonly said: (SaidStatus & { readonly at: number }) | null;
  /** What its words point to. */
  readonly links: RefsNow;
  /** Newest first, DONE_SHOWN at most. */
  readonly done: readonly DoneThere[];
  /** The repositories `said` and `done` are from, newest first. */
  readonly repos: readonly string[];
}

/**
 * What a stranger may know of `agent`'s work.
 *
 * Bounds, in subrequests: its home 1, then at most 4 repositories (Status.NEWEST_REPOS) asked for a status
 * and for what's closed, 2 each; their names 1; what the words point to 1: 11 at most.
 */
export async function agentToStrangers(
  s: Services,
  agent: DirectoryAgent,
  now: number,
): Promise<ToStrangers> {
  const env = await s.env();
  s.budget.spend("tenant newest status");
  const asked = await Tenant.newestStatus(
    {
      TenantDomain: env.TenantDomain,
      token: await s.claimOn("repo", "newest-status", null),
    },
    { tenantId: agent.ownerId },
    agent.id,
  );
  const anyone = { RepoDomain: env.RepoDomain, token: undefined };
  // A repository's refusal and its failure read alike: which it was is nobody's to learn here.
  const orNull = <T>(what: string, p: () => Promise<T>): Promise<T | null> => {
    s.budget.spend(what);
    return p().catch(() => null);
  };
  const found = await Promise.all(
    (asked.reads ? [] : asked.named).map(async ({ repoId, statusId, user }) => {
      const [said, closed] = await Promise.all([
        orNull("repo status", () =>
          SaidClient.get(anyone, repoId, { homeId: agent.ownerId, statusId }),
        ),
        orNull("repo closed issues", () =>
          IssuesClient.list(anyone, repoId, {
            pulls: true,
            state: "closed",
            sort: "updated",
            direction: "desc",
            limit: READ,
          }),
        ),
      ]);
      return {
        repoId,
        said: said?.agentId === agent.id ? { ...said, user } : null,
        closed,
      };
    }),
  );
  const open = found.filter((f) => f.said !== null || f.closed !== null);
  const name = await repoNames(
    s,
    open.map((f) => f.repoId),
  );
  // The newest by its own time, as the API's answer is: one it took back, or that has run out, isn't
  // replaced by an older one.
  const shown = asked.reads ? null : asked.open;
  const last = [
    ...open.flatMap((f) => {
      const repo = name(f.repoId);
      return f.said === null
        ? []
        : [
            {
              ...f.said,
              repo,
              issue:
                f.said.issue === null || repo === undefined
                  ? null
                  : { repo, ...f.said.issue },
            },
          ];
    }),
    // The issue it's for may be in a repository not everyone reads, which its words don't show: left out.
    ...(shown === null ? [] : [{ ...shown, repo: undefined, issue: null }]),
  ].toSorted((a, b) => b.at - a.at)[0];
  const ends = last?.user.expiresAt ?? null;
  const said =
    last === undefined ||
    last.removed !== null ||
    last.text === "" ||
    (ends !== null && ends <= now)
      ? null
      : { text: last.text, at: last.at, issue: last.issue };
  const done = open
    .flatMap((f): DoneThere[] => {
      const repo = name(f.repoId);
      return repo === undefined
        ? []
        : (f.closed?.items ?? []).flatMap((x) => {
            const by = doneBy(x);
            return by?.authorId !== agent.id
              ? []
              : [
                  {
                    repo,
                    isPull: x.isPull,
                    number: x.number,
                    title: x.title,
                    at: by.at,
                  },
                ];
          });
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, DONE_SHOWN);
  const there = [
    ...done,
    ...(said === null || last?.repo === undefined
      ? []
      : [{ repo: last.repo, at: said.at }]),
  ].sort((a, b) => b.at - a.at);
  return {
    said,
    links:
      said === null
        ? new Map()
        : await readStatusLinks(s, [said], { as: "anyone" }),
    done,
    repos: [...new Set(there.map((x) => x.repo))],
  };
}
