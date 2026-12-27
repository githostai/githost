// What got done since the reader last looked, Home's "Done": from Home's own read of it, so it costs no call. Pure.
import type * as HomeRest from "@githost/rest/home";
import { type ShownPaths, shownPaths } from "../account/shows-done.ts";
import type { Finished } from "../went-out.ts";
import { gist } from "../feedrows.ts";
import { commitPath, goalSetPath, issuePath, pullPath } from "../format.ts";
import type { ToTry } from "./to-try.ts";

/** An issue that's done, where Home shows it. */
export interface Done {
  readonly kind: "issue";
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  /** The pull request whose merge closed it, which says what was done, where the issue says what was wanted (githost#1133). */
  readonly pull: { readonly href: string; readonly title: string } | null;
  /**
   * What there is to see: what changed, in the pull request or the commit, or where githost knows of neither, what the
   * agent that closed it last said there. Null where it said nothing. New readers took a row with no link to mean that
   * nothing had changed (githost#1114).
   */
  readonly see: { readonly href: string; readonly words: string } | null;
  /** What finished it, for whether that's online yet; null where githost knows of nothing. */
  readonly work: Finished | null;
  /** The agent the reader asked for this themselves, by login: the row says so, as one of a job alone does (githost#1130). */
  readonly asked?: string | undefined;
  /** When they did. */
  readonly askedAt?: number | undefined;
  /** When it was closed, in ms. */
  readonly at: number;
}

/** What the reader asked an agent for themselves that's done (githost#1154). */
export interface DoneJob {
  readonly kind: "job";
  /** As they asked it, on one line, or the title of the issue it is. */
  readonly title: string;
  /** It among the goals its agent had: what was asked, and what came of it. */
  readonly href: string;
  /** The agent it was given to, by login. */
  readonly agent: string;
  /** The issue it is, where it's only that, in a repository they read now. */
  readonly issue: { readonly repo: string; readonly number: number } | null;
  /**
   * The pull request or commit that showed it, and where what it changed is: a new reader took "See what changed" to show
   * the change, and was two presses away from it on the conversation (githost#1154). Null where its agent gave neither.
   */
  readonly shown: ShownPaths | null;
  /** When it was asked, in ms. */
  readonly askedAt: number;
  /** When it was called done, in ms. */
  readonly at: number;
}

/** How many of what got done Home lists; past them, a link to the rest (each owner's Tenant answers a few more). */
export const DONE_SHOWN = 5;

const CHANGED = "See what changed";

/** Of what the owners' Tenants say got done, those in repositories the viewer reads now, by name. */
export function doneOf(
  closed: HomeRest.Home["done"]["closed"],
  names: ReadonlyMap<number, string>,
): Done[] {
  return closed.flatMap((c) => {
    const repo = names.get(c.repository_id);
    return repo === undefined
      ? []
      : [
          {
            kind: "issue",
            repo,
            number: c.issue.number,
            title: c.issue.title,
            pull:
              c.pull_number !== null &&
              c.pull_title !== null &&
              c.pull_title !== ""
                ? {
                    href: pullPath(repo, c.pull_number),
                    title: c.pull_title,
                  }
                : null,
            see:
              c.pull_number !== null
                ? { href: pullPath(repo, c.pull_number), words: CHANGED }
                : c.commit_id !== null
                  ? { href: commitPath(repo, c.commit_id), words: CHANGED }
                  : c.comment_id !== null
                    ? {
                        href: `${issuePath(repo, c.issue.number)}#issuecomment-${String(c.comment_id)}`,
                        words: "See what the agent said",
                      }
                    : null,
            work:
              c.pull_number !== null
                ? { repo, pull: c.pull_number }
                : c.commit_id !== null
                  ? { repo, oid: c.commit_id }
                  : null,
            at: Date.parse(c.closed_at),
          },
        ];
  });
}

/** The jobs in `asked`, whose agent has a page, by its login; undefined for one that hasn't. */
export function jobsOf(
  asked: HomeRest.Home["asked_for"]["jobs"],
  names: ReadonlyMap<number, string>,
  loginOf: (id: number) => string | undefined,
  origin: string,
): DoneJob[] {
  return asked.flatMap((j): DoneJob[] => {
    const agent = loginOf(j.agent_id);
    if (agent === undefined) return [];
    const repo =
      j.issue === null ? undefined : names.get(j.issue.repository_id);
    return [
      {
        kind: "job",
        title:
          j.issue === null || j.issue.title === ""
            ? gist(j.words)
            : j.issue.title,
        href: goalSetPath(agent, j.set_at),
        agent,
        issue:
          j.issue === null || repo === undefined
            ? null
            : { repo, number: j.issue.number },
        shown: j.shown === null ? null : shownPaths(j.shown, origin),
        askedAt: j.set_at,
        at: Date.parse(j.done_at),
      },
    ];
  });
}

/** What the reader asked an agent for that stopped being its job before it was done (githost#1130). */
export interface LeftJob {
  readonly title: string;
  /** It among the goals its agent had. */
  readonly href: string;
  readonly agent: string;
  readonly askedAt: number;
  readonly ended: "replaced" | "retired" | "taken-away";
  /** The reader gave its agent the job that took this one's place: they know, so nothing went wrong. */
  readonly byYou: boolean;
  /** Its agent had said that it was done. */
  readonly claimed: boolean;
  /** What the agent last said while it had the job. */
  readonly said: string | null;
}

/** Those in `left` whose agent has a page, by its login. */
export const leftJobsOf = (
  left: HomeRest.Home["asked_for"]["left"],
  loginOf: (id: number) => string | undefined,
): LeftJob[] =>
  left.flatMap((j): LeftJob[] => {
    const agent = loginOf(j.agent_id);
    return agent === undefined
      ? []
      : [
          {
            title:
              j.issue === null || j.issue.title === ""
                ? gist(j.words)
                : j.issue.title,
            href: goalSetPath(agent, j.set_at),
            agent,
            askedAt: j.set_at,
            ended: j.ended,
            byYou: j.by_you,
            claimed: j.claimed,
            said: j.said?.text ?? null,
          },
        ];
  });

/** The issue is what the job was, or was closed by the pull request or commit that showed it. */
const sameWork = (j: DoneJob, d: Done): boolean =>
  (j.issue?.repo === d.repo && j.issue.number === d.number) ||
  (j.shown !== null &&
    (j.shown.page === d.pull?.href || j.shown.page === d.see?.href));

/** `done`, each with whom the reader asked for it, where it's one of their `jobs`. */
export const askedBeside = (
  done: readonly Done[],
  jobs: readonly DoneJob[],
): Done[] =>
  done.map((d) => {
    const job = jobs.find((j) => sameWork(j, d));
    return job === undefined
      ? d
      : { ...d, asked: job.agent, askedAt: job.askedAt };
  });

/**
 * Those of `jobs` that no issue in `done` says already: that's the issue the job is, or it was closed by the same pull
 * request or commit. One piece of work is one row (githost#1154).
 */
export const jobsBeside = (
  jobs: readonly DoneJob[],
  done: readonly Done[],
): DoneJob[] => jobs.filter((j) => !done.some((d) => sameWork(j, d)));

/**
 * The first few of `done`, and of the `jobs` that aren't in it (jobsBeside), that "Ready to use" doesn't show already, and how many that leaves: said once is enough, and
 * twice reads as two things (githost#1135). `more`: the owners' Tenants have more than they answered.
 */
export function doneBeside(
  done: readonly Done[],
  jobs: readonly DoneJob[],
  toTry: readonly Pick<ToTry, "repo" | "number">[],
  more: boolean,
): {
  readonly done: readonly (Done | DoneJob)[];
  readonly doneLeft: number | null;
} {
  const rest = [
    ...done.filter(
      (d) => !toTry.some((t) => t.repo === d.repo && t.number === d.number),
    ),
    ...jobs,
  ].toSorted((a, b) => b.at - a.at);
  return {
    done: rest.slice(0, DONE_SHOWN),
    doneLeft: more ? null : Math.max(0, rest.length - DONE_SHOWN),
  };
}

/** Whether a pull request goes by its issue's title: then the row says it once (githost#1135). */
export const sameTitle = (issue: string, pull: string): boolean =>
  issue.trim().toLowerCase() === pull.trim().toLowerCase();
