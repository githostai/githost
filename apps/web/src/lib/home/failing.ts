// A repository's default branch failing its checks, on Home: GitHub's red ✗ on main, for the repositories
// they and their organizations own, and those the viewer's work is in (each repository keeps whether its default branch
// passes, and the readable read Home already makes carries it). Pure: no reads, so tests run it as it is.
//
// Only "failing" is news. Passing says nothing a person needs, and "not known yet" (a repository whose
// Tenant hasn't worked it out) carries none, so neither shows.
import type * as ReadsClient from "@githost/repo/reads";
import { repoPath } from "../format.ts";

/** A repository as the readable read answers it. */
type Found = Awaited<
  ReturnType<typeof ReadsClient.readable>
>["found"][number]["repo"];

/** One repository whose default branch is failing. */
export interface Failing {
  /** `owner/name`. */
  readonly repo: string;
  /** The default branch's name, where the repository says it. */
  readonly branch: string;
  /** When it turned, ms since the epoch. */
  readonly since: number;
  /** The check that turned it: its name, and its page or the run it's a job of. */
  readonly check: {
    readonly name: string;
    readonly url: string | null;
    readonly run: number | null;
  } | null;
  /** The commit that turned it, where its checks are and what they said. */
  readonly commit: string | null;
  /** The newest open issue or pull request found to be about the failure; null when none was, which doesn't say that nobody's on it. */
  readonly on: {
    readonly number: number;
    readonly title: string;
    readonly isPull: boolean;
  } | null;
  /** A newer commit is still being checked, so it may be fixed already. */
  readonly checking: boolean;
}

/** The most failing branches Home names; past them, how many more. */
export const FAILING_SHOWN = 3;

/** Of the repositories read, those whose default branch is failing: first those nobody is known to be on, then the longest failing. */
export function failingOf(repos: readonly Found[]): Failing[] {
  return repos
    .flatMap((r): Failing[] => {
      const c = r.checks;
      if (c?.state !== "failing" || c.since === null) return [];
      return [
        {
          repo: `${r.ownerLogin}/${r.name}`,
          branch: r.defaultBranch ?? "main",
          since: c.since,
          check: c.check,
          commit: c.commit,
          on: c.on,
          checking: c.newer === "checking",
        },
      ];
    })
    .sort((a, b) =>
      (a.on === null) !== (b.on === null)
        ? a.on === null
          ? -1
          : 1
        : a.since !== b.since
          ? a.since - b.since
          : a.repo.localeCompare(b.repo),
    );
}

/**
 * What one is, as a sentence without its period, led by the repository so it never opens on a
 * lowercase branch name: "harbor/host's main branch is failing".
 */
export function failingTitle(f: Failing): string {
  return `${f.repo}'s ${f.branch} branch is failing`;
}

/**
 * A new issue about one that nobody is on, filled in as its form's address: from there it's assigned to an agent, and
 * naming the commit is what makes Home say who's on it (the repository's default-checks-ops.ts).
 */
export function issueAbout(f: Failing, checkAt: string): string {
  const failed = f.check === null ? "Its checks" : `\`${f.check.name}\``;
  const body =
    `${failed} failed on \`${f.branch}\`` +
    (f.commit === null ? "" : `, at ${f.commit}`) +
    `: ${checkAt}`;
  return `${repoPath(f.repo)}/issues/new?${new URLSearchParams({
    title:
      f.check === null
        ? `${f.branch} is failing`
        : `${f.branch} is failing: ${f.check.name}`,
    body,
  }).toString()}`;
}
