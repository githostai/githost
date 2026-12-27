// A repository's default branch failing its checks, on Home: GitHub's red ✗ on main, for the repositories
// they and their organizations own, and those the viewer's work is in (each repository keeps whether its default branch
// passes, and the readable read Home already makes carries it). Pure: no reads, so tests run it as it is.
//
// Only "failing" is news. Passing says nothing a person needs, and "not known yet" (a repository whose
// Tenant hasn't worked it out) carries none, so neither shows.
import type * as ReadsClient from "@githost/repo/reads";
import {
  commitPath,
  newIssuePath,
  repoActionsPath,
  runPath,
  short,
} from "../format.ts";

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
  /**
   * The agents at work on it: the logins of up to three with that as their goal. Empty where none is, and where the reader
   * may not know of one, so it never says that nobody is (githost#1132).
   */
  readonly working: readonly string[];
  /** The branch's newest commit, where it isn't the one that failed: it's being checked, or nothing has checked it. Either way it may be fixed already. */
  readonly newer: "checking" | "unchecked" | null;
}

/** The most failing branches Home names; past them, how many more. */
export const FAILING_SHOWN = 3;

/** How far one is from being mended, as far as anybody knows: nothing is about it, something is, or an agent is on it. */
const along = (f: Failing): number =>
  f.on === null ? 0 : f.working.length === 0 ? 1 : 2;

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
          // The owner's own agents: where an agent has the repository, its owner's are its person's.
          working: (r.working ?? []).map(
            (a) => `${r.ownerLogin.split("/")[0] ?? r.ownerLogin}/${a.login}`,
          ),
          newer: c.newer,
        },
      ];
    })
    .sort((a, b) =>
      along(a) !== along(b)
        ? along(a) - along(b)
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
 * That the branch has a newer commit than the one that failed, whose checks haven't said anything, so the failure may be
 * old news: undefined where the newest commit is the one that failed. A check that runs once a night leaves a mend
 * unchecked all day (githost#1132).
 */
export function newerSaid(f: Failing): string | undefined {
  if (f.newer === null) return undefined;
  return f.newer === "checking"
    ? "A newer commit is being checked."
    : "The newest commit hasn't been checked, so this may be fixed already.";
}

/** Where the failed check is: its run here, else its own page where that's a web address, else the commit it failed on, which says what it found. */
export function failedAt(f: Failing): string {
  if (f.check !== null && f.check.run !== null)
    return runPath(f.repo, f.check.run);
  const url = f.check?.url ?? "";
  if (/^https?:\/\//.test(url)) return url;
  return f.commit === null
    ? repoActionsPath(f.repo)
    : commitPath(f.repo, f.commit);
}

/**
 * The issue about one that nobody is on, its links whole addresses from `origin`. Linking the commit is what makes Home
 * say that an issue is about it (the repository's default-checks-ops.ts).
 */
export function issueOf(
  f: Failing,
  origin: string,
): { readonly title: string; readonly body: string } {
  const at = (path: string): string => new URL(path, origin).href;
  const failed = f.check === null ? "Its checks" : `\`${f.check.name}\``;
  const on =
    f.commit === null
      ? ""
      : `, at [${short(f.commit)}](${at(commitPath(f.repo, f.commit))})`;
  return {
    title:
      f.check === null
        ? `${f.branch} is failing`
        : `${f.branch} is failing: ${f.check.name}`,
    body: `${failed} failed on \`${f.branch}\`${on}. [What it said](${at(failedAt(f))}).\n\nFind out why, and get \`${f.branch}\` passing again.`,
  };
}

/** The New issue form, filled in with that issue. */
export const issueAbout = (f: Failing, origin: string): string =>
  `${newIssuePath(f.repo)}?${new URLSearchParams({ ...issueOf(f, origin) }).toString()}`;
