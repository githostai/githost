// A repository's default branch failing its checks, on Home: GitHub's red ✗ on main, for the repositories
// they and their organizations own, and those the viewer's work is in (each repository keeps whether its default branch
// passes, and the readable read Home already makes carries it). Pure: no reads, so tests run it as it is.
//
// Only "failing" is news. Passing says nothing a person needs, and "not known yet" (a repository whose
// Tenant hasn't worked it out) carries none, so neither shows.
import type * as ReadsClient from "@githost/repo/reads";
import {
  actionsPath,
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
    /** The open pull request that closes it, where it's an issue with one. */
    readonly fix?: number | undefined;
  } | null;
  /**
   * The agents at work on it: the logins of up to three with that as their goal. Empty where none is, and where the reader
   * may not know of one, so it never says that nobody is (githost#1132).
   */
  readonly working: readonly string[];
  /** Where nobody is known to be at work on it: the agents it's assigned to, told and left out alike. */
  readonly assigned: readonly string[];
  /** The branch's newest commit, where it isn't the one that failed: it's being checked, or nothing has checked it. Either way it may be fixed already. */
  readonly newer: "checking" | "unchecked" | null;
  /** The check's last failure, and whether it has been tried since; undefined where the repository hasn't told it yet. */
  readonly last:
    | {
        readonly commit: string;
        readonly at: number | null;
        readonly url: string | null;
        readonly run: number | null;
        readonly workflow: number | null;
        readonly byHand: string | null;
        readonly again: "running" | "no" | null;
      }
    | undefined;
  /** What else failed and hasn't passed since: how many, and the first few by name. */
  readonly others:
    | {
        readonly count: number;
        readonly names: readonly string[];
        readonly running: boolean;
      }
    | undefined;
}

/** The most failing branches Home names; past them, how many more. */
export const FAILING_SHOWN = 3;

/** How far one is from being mended, as far as anybody knows: nothing is about it, something is, or an agent is on it. */
const along = (f: Failing): number =>
  f.on === null ? 0 : f.working.length === 0 ? 1 : 2;

/**
 * The pull request that fixes it, still open, as somebody opened it to. Undefined where none is known of, and while what
 * failed is running again, whose answer comes first.
 */
export const fixWaiting = (f: Failing): number | undefined =>
  f.last?.again === "running" ? undefined : f.on?.fix;

/** Whether it may be fixed already: what failed hasn't had its say on the newest commit, and no fix is still waiting to go in. */
export const mayBeFixed = (f: Failing): boolean =>
  fixWaiting(f) === undefined &&
  (f.last === undefined ? f.newer !== null : f.last.again !== null);

/**
 * Of the repositories read, those whose default branch is failing: first those that fail for certain and not those that may be
 * fixed already, of each those nobody is known to be on, then the longest failing.
 */
export function failingOf(repos: readonly Found[]): Failing[] {
  return repos
    .flatMap((r): Failing[] => {
      const c = r.checks;
      if (c?.state !== "failing" || c.since === null) return [];
      // The owner's own agents: where an agent has the repository, its owner's are its person's.
      const owner = r.ownerLogin.split("/")[0] ?? r.ownerLogin;
      const whole = (a: { readonly login: string }) => `${owner}/${a.login}`;
      return [
        {
          repo: `${r.ownerLogin}/${r.name}`,
          branch: r.defaultBranch ?? "main",
          since: c.since,
          check: c.check,
          commit: c.commit,
          on: c.on,
          working: (r.working ?? []).map(whole),
          assigned: (r.assigned ?? []).map(whole),
          newer: c.newer,
          last: c.last,
          others: c.others,
        },
      ];
    })
    .sort((a, b) => {
      const by = [
        Number(mayBeFixed(a)) - Number(mayBeFixed(b)),
        along(a) - along(b),
        a.since - b.since,
        a.repo.localeCompare(b.repo),
      ];
      return by.find((n) => n !== 0) ?? 0;
    });
}

/**
 * What one is, as a sentence without its period, led by the repository so it never opens on a
 * lowercase branch name: "harbor/host's main branch is failing".
 */
export function failingTitle(f: Failing): string {
  return `${f.repo}'s ${f.branch} branch is failing`;
}

/**
 * That the failure may be old news: the check that failed hasn't been tried on the newest commit, whatever else passed
 * there (githost#1147), or it's running now. Undefined where it failed on that very commit. It names the check, since on a
 * phone it stands without the line that does. A check that runs once a night leaves a mend unchecked all day (githost#1132).
 */
export function newerSaid(f: Failing): string | undefined {
  if (!mayBeFixed(f)) return undefined;
  if (f.last !== undefined) {
    const check =
      f.check === null ? "The check that failed" : `The ${f.check.name} check`;
    if (f.last.again === "running") return `${check} is running again now.`;
    // The line above this one names them all, so one that spoke of the first alone would leave the rest open (githost#1130).
    const since =
      f.others === undefined || f.others.running
        ? `${check} hasn't run since it failed`
        : f.others.count === 1
          ? "Neither has run since"
          : "None of them has run since";
    return `${since}, so this may be fixed already.`;
  }
  return f.newer === "checking"
    ? "A newer commit is being checked."
    : "The newest commit hasn't been checked, so this may be fixed already.";
}

/** The other failed checks by name, each once and never the named one's: two workflows may each have a `test`. */
const otherNames = (f: Failing): readonly string[] => [
  ...new Set(f.others?.names.filter((n) => n !== f.check?.name)),
];

/** What failed beside the named check, to follow its name: " and gate", or " and 2 other checks"; empty where nothing did. */
export function othersSaid(f: Failing): string {
  if (f.others === undefined) return "";
  const { count } = f.others;
  const [only] = otherNames(f);
  if (count > 1) return ` and ${count} other checks`;
  return only === undefined ? " and 1 other check" : ` and ${only}`;
}

/** The runs of the workflow whose check failed: whether it has been tried since, and where to run it by hand. Undefined where it's no workflow's job. */
function runsOf(f: Failing): string | undefined {
  const workflow = f.last?.workflow ?? null;
  return workflow === null ? undefined : actionsPath(f.repo, { workflow });
}

/**
 * What to do about a failure that may be old: run it again, where it's a workflow that can be started by hand, or see
 * whether it ran. The words before the link, and its own. Undefined where there's nowhere to go.
 */
export function runsSaid(f: Failing):
  | {
      readonly before: string;
      readonly link: string;
      readonly href: string;
      readonly byHand: boolean;
    }
  | undefined {
  const href = runsOf(f);
  if (href === undefined || !mayBeFixed(f)) return undefined;
  return f.last?.again === "no" && f.last.byHand !== null
    ? {
        before: "To find out, ",
        // One workflow is one check of several.
        link:
          f.others === undefined || f.check === null
            ? `run its workflow, ${f.last.byHand}, again`
            : `run ${f.check.name}'s workflow, ${f.last.byHand}, again`,
        // With the form open: the press there is what runs it.
        href: `${href}&run=1`,
        byHand: true,
      }
    : { before: "", link: "See its runs", href, byHand: false };
}

/** When its check last failed: a branch that has failed every night for a week turned a week ago. */
export const failedWhen = (f: Failing): number => f.last?.at ?? f.since;

const DAY_MS = 86_400_000;
/** Whether the branch began to fail a day or more before that, which is worth its own words. */
export const failsLonger = (f: Failing): boolean =>
  failedWhen(f) - f.since >= DAY_MS;

/** The commit it last failed on. */
const failedOn = (f: Failing): string | null => f.last?.commit ?? f.commit;

/** Where its last failure is: that run here, else the check's own page where that's a web address, else the commit, which says what it found. */
export function failedAt(f: Failing): string {
  const from = f.last ?? f.check;
  const run = from?.run ?? null;
  if (run !== null) return runPath(f.repo, run);
  const url = from?.url ?? "";
  if (/^https?:\/\//.test(url)) return url;
  const commit = failedOn(f);
  return commit === null ? repoActionsPath(f.repo) : commitPath(f.repo, commit);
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
  const link = (commit: string): string =>
    `[${short(commit)}](${at(commitPath(f.repo, commit))})`;
  const commit = failedOn(f);
  const on = commit === null ? "" : `, at ${link(commit)}`;
  // Failing since an earlier commit, what broke it is likelier there.
  const began =
    f.commit === null || f.commit === commit
      ? ""
      : ` The branch began failing at ${link(f.commit)}.`;
  const names = otherNames(f);
  const more = (f.others?.count ?? 0) - names.length;
  const others =
    names.length === 0
      ? more === 0
        ? ""
        : ` Also failing: ${more} more by that name.`
      : ` Also failing: ${names.map((n) => `\`${n}\``).join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
  return {
    title:
      f.check === null
        ? `${f.branch} is failing`
        : `${f.branch} is failing: ${f.check.name}`,
    body: `${failed} failed on \`${f.branch}\`${on}. [What it said](${at(failedAt(f))}).${others}${began}\n\nFind out why, and get \`${f.branch}\` passing again.`,
  };
}

/** The New issue form, filled in with that issue. */
export const issueAbout = (f: Failing, origin: string): string =>
  `${newIssuePath(f.repo)}?${new URLSearchParams({ ...issueOf(f, origin) }).toString()}`;
