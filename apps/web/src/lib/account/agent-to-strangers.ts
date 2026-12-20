// An agent as someone who isn't signed in finds it (pages/-/profile): what it's doing, in its own words, and
// what it got done, each from a public repository that answers anyone. Every read here is made as nobody,
// whoever asks, so a repository that doesn't show strangers something doesn't show it here, and the page is
// the same for all of them.
//
// Where to look comes from its home, ids alone. For its words: the repositories its newest statuses named
// (GET /statuses/newest), beside the newest it chose to show everyone. For what it got done: the public
// repositories it last acted in (GET /views/public), so a status it took back, or work somewhere private,
// doesn't take finished work off the page. That its home gave an id is never shown by itself: a repository
// is on the page only for words or work there that a stranger can read. Nothing counts the rest, and an
// agent with only those reads as one that has done nothing.
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import * as SaidClient from "@githost/repo/said-client";
import * as Tenant from "@githost/repo/tenant";
import { namedByIds, type DirectoryAgent } from "@githost/directory/read";
import { DONE_SHOWN } from "../repo/at-work-words";
import { repoNames } from "../reviews/read";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { orgPublicCount } from "./orgs";
import type { RefsNow, SaidStatus } from "../status-refs";

/** Something it finished: a pull request it brought that was merged, or an issue it closed. */
export interface DoneThere extends Omit<Issues.FinishedItem, "for"> {
  readonly repo: string;
  /** Whose work it was, where that isn't this agent's; null where it is, or the directory doesn't know them. */
  readonly for: string | null;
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
  /** How many of its organization's members anyone may see: those who answer for it, by name. 0 for a person's agent. */
  readonly answerers: number;
}

/**
 * What a stranger may know of `agent`'s work.
 *
 * Bounds, in subrequests: its home 2; at most 4 repositories (Status.NEWEST_REPOS) asked for a status and
 * 4 (Views.PUBLIC_WORKED) for what it finished; their names 1; whose work an item was, where it wasn't its
 * own, 1; what the words point to 1; for an organization's agent, how many members are public 1: 14 at most.
 */
export async function agentToStrangers(
  s: Services,
  agent: DirectoryAgent,
  now: number,
): Promise<ToStrangers> {
  const env = await s.env();
  const home = { tenantId: agent.ownerId };
  const atHome = async (purpose: string) => ({
    TenantDomain: env.TenantDomain,
    token: await s.claimOn("repo", purpose, null),
  });
  s.budget.spend("tenant newest status");
  s.budget.spend("tenant public work");
  const [asked, worked, answerers] = await Promise.all([
    atHome("newest-status").then((a) => Tenant.newestStatus(a, home, agent.id)),
    atHome("public-work").then((a) => Tenant.publicWork(a, home, agent.id)),
    // Its organization's answer, or its failure, reads as nobody named: the line still says who answers.
    agent.ownerType === "Organization"
      ? orgPublicCount(s, agent.ownerId).catch(() => 0)
      : Promise.resolve(0),
  ]);
  const anyone = { RepoDomain: env.RepoDomain, token: undefined };
  // A repository's refusal and its failure read alike: which it was is nobody's to learn here.
  const orNull = <T>(what: string, p: () => Promise<T>): Promise<T | null> => {
    s.budget.spend(what);
    return p().catch(() => null);
  };
  const [spoke, closed] = await Promise.all([
    Promise.all(
      (asked.reads ? [] : asked.named).map(
        async ({ repoId, statusId, user }) => {
          const said = await orNull("repo status", () =>
            SaidClient.get(anyone, repoId, { homeId: agent.ownerId, statusId }),
          );
          return said?.agentId === agent.id ? [{ ...said, repoId, user }] : [];
        },
      ),
    ).then((x) => x.flat()),
    Promise.all(
      worked.repoIds.map(async (repoId) => {
        const there = await orNull("repo finished", () =>
          IssuesClient.finished(anyone, repoId, {
            by: agent.id,
            limit: DONE_SHOWN,
          }),
        );
        return (there?.items ?? []).map((x) => ({ repoId, x }));
      }),
    ).then((x) => x.flat()),
  ]);
  const name = await repoNames(s, [
    ...new Set([...spoke, ...closed].map((f) => f.repoId)),
  ]);
  // The newest by its own time, as the API's answer is: one it took back, or that has run out, isn't
  // replaced by an older one.
  const shown = asked.reads ? null : asked.open;
  const last = [
    ...spoke.map((f) => {
      const repo = name(f.repoId);
      return {
        ...f,
        repo,
        issue:
          f.issue === null || repo === undefined ? null : { repo, ...f.issue },
      };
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
  const shownDone = closed
    .flatMap(({ repoId, x }) => {
      const repo = name(repoId);
      return repo === undefined ? [] : [{ ...x, repo }];
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, DONE_SHOWN);
  const others = [
    ...new Set(shownDone.flatMap((x) => (x.for === null ? [] : [x.for]))),
  ];
  if (others.length > 0) s.budget.spend("directory names by id");
  const named =
    others.length === 0
      ? undefined
      : await namedByIds(await s.directory(), others);
  const done = shownDone.map((x): DoneThere => ({
    ...x,
    for:
      x.for === null
        ? null
        : (named?.agents.get(x.for)?.login ??
          named?.accounts.get(x.for)?.login ??
          null),
  }));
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
    answerers,
  };
}
