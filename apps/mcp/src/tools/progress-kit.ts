// How a report is getting on, for `agent`: the last thing it said it was on, and its pull requests with whose
// move each is. "How is it getting on?" is what a person asks most, often from a phone, and it took a chat
// four to six calls, each one approved by hand (githost#583).
import type { Named } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import { agoWords, iso, loginOf } from "./collab-kit.ts";
import type { ToolContext } from "./tool.ts";

const PROGRESS_PURPOSES = ["reads", "status"] as const;

/** Its pull requests `agent` shows: the newest updated, open or not. */
const PULLS_SHOWN = 5;
/** Statuses read for the last one that still stands: a removed one keeps its place, with no words. */
const STATUSES_READ = 3;
/** How much of what it said is said back in words; the data has it whole. */
const SAID_WORDS = 280;

type Status = TenantClient.Status.Val;
type Listed = ReadsClient.ReviewsAnswer["reviews"][number];

interface Progress {
  /** Null when it has said nothing; undefined when that wasn't read: the caller may not, or its home didn't answer. */
  readonly said: Status | null | undefined;
  /** Newest updated first; null when they couldn't be read just now. */
  readonly pulls: readonly Listed[] | null;
}

/** A part the caller may not read, or that didn't answer, is left out: how it stands is still said. */
async function orNull<T>(part: Promise<T>): Promise<T | null> {
  try {
    return await part;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return null;
  }
}

/** What it last said, and its pull requests in the repositories the caller reads (2 calls). */
async function progressOf(
  ctx: ToolContext,
  report: { readonly id: number; readonly owner: number },
): Promise<Progress> {
  const [page, found] = await Promise.all([
    orNull(
      ctx.call(
        "repo",
        (token) =>
          TenantClient.statuses(
            { TenantDomain: ctx.bindings.TenantDomain, token },
            { tenantId: report.owner },
            {
              of: { kind: "agent", accountId: report.id },
              before: null,
              limit: STATUSES_READ,
            },
          ),
        "status",
      ),
    ),
    orNull(
      ctx.call(
        "repo",
        (token) =>
          ReadsClient.reviews(
            { RepoService: ctx.bindings.RepoService, token },
            {
              filter: "all",
              state: "all",
              kind: "pull",
              q: null,
              repoId: null,
              narrow: { authorId: report.id },
              cursor: null,
              limit: PULLS_SHOWN,
            },
          ),
        "reads",
      ),
    ),
  ]);
  return {
    said:
      page === null
        ? undefined
        : (page.statuses.find((s) => s.removed === null) ?? null),
    pulls: found?.reviews ?? null,
  };
}

/** Who and which repositories its pull requests name, for the one naming read. */
const namesIn = (
  p: Progress,
): { readonly accounts: number[]; readonly repos: number[] } => ({
  accounts: (p.pulls ?? []).flatMap((e) => e.pull?.waitingOn.accounts ?? []),
  repos: (p.pulls ?? []).map((e) => e.repoId),
});

type NamedWithRepos = Named & {
  readonly repos: ReadonlyMap<
    number,
    { readonly owner: string; readonly name: string }
  >;
};

/** Nothing known stops it: it waits only on whoever may merge it. */
const readyToMerge = (e: Listed): boolean =>
  e.state === "open" &&
  e.pull !== null &&
  !e.pull.draft &&
  e.pull.waitingOn.kind === "merger" &&
  e.pull.mergeable === "clean" &&
  e.pull.checks !== "failing" &&
  e.pull.checks !== "pending";

interface PullShown {
  readonly repo: string;
  readonly number: number;
  readonly entry: Listed;
  readonly page: string;
}

/** Those whose repository the directory still has. */
const shownPulls = (
  ctx: ToolContext,
  p: Progress,
  named: NamedWithRepos,
): readonly PullShown[] =>
  (p.pulls ?? []).flatMap((entry) => {
    const r = named.repos.get(entry.repoId);
    if (r === undefined) return [];
    const repo = r.owner + "/" + r.name;
    const { number } = entry;
    return [
      {
        repo,
        number,
        entry,
        page: ctx.links + "/" + repo + "/pull/" + String(number),
      },
    ];
  });

/** `said` and `pull_requests` as `agent` answers them. */
function progressView(
  ctx: ToolContext,
  p: Progress,
  named: NamedWithRepos,
): Record<string, unknown> {
  return {
    // Left out where it wasn't read: null says that it has said nothing.
    ...(p.said === undefined
      ? {}
      : {
          said:
            p.said === null ? null : { at: iso(p.said.at), text: p.said.text },
        }),
    ...(p.pulls === null
      ? {}
      : {
          pull_requests: shownPulls(ctx, p, named).map(
            ({ repo, number, entry: e, page }) => ({
              repo,
              number,
              title: e.title,
              state: e.state,
              updated_at: iso(e.updatedAt),
              ...(e.pull === null || e.state !== "open"
                ? {}
                : {
                    draft: e.pull.draft,
                    ready_to_merge: readyToMerge(e),
                    checks: e.pull.checks,
                    failing: e.pull.failingRequired,
                    review: e.pull.reviewState,
                    mergeable: e.pull.mergeable,
                    waits_on: {
                      kind: e.pull.waitingOn.kind,
                      who: e.pull.waitingOn.accounts.flatMap(
                        (id) => loginOf(named, id) ?? [],
                      ),
                    },
                  }),
              page,
            }),
          ),
        }),
  };
}

/** How an open pull request stands, worst first, in a few words. */
function standing(ctx: ToolContext, e: Listed): string {
  const p = e.pull;
  if (p === null) return "is open";
  const yours = p.waitingOn.accounts.includes(ctx.principal.id);
  if (p.draft) return "is still a draft";
  if (p.mergeable === "conflicting") return "conflicts with its base";
  if (p.checks === "failing") return "has checks failing";
  if (p.reviewState === "changes_requested") return "has changes asked for";
  if (p.checks === "pending") return "has checks running";
  if (p.waitingOn.kind === "reviewers")
    return yours ? "waits for your review" : "waits for a review";
  if (readyToMerge(e))
    return yours ? "is ready for you to merge" : "is ready to merge";
  return "is open";
}

/** The last thing it said and the pull request to look at, for someone who hears it. */
function progressWords(
  ctx: ToolContext,
  p: Progress,
  named: NamedWithRepos,
): readonly string[] {
  const pulls = shownPulls(ctx, p, named);
  const open = pulls.filter((x) => x.entry.state === "open");
  const [newest] = open;
  const merged = pulls.find((x) => x.entry.state === "merged");
  const text = p.said?.text.replace(/\s+/g, " ").trim() ?? "";
  return [
    ...(p.said === null || p.said === undefined || text === ""
      ? []
      : [
          `It last said, ${agoWords(p.said.at)}: "${text.length > SAID_WORDS ? text.slice(0, SAID_WORDS - 1).trimEnd() + "…" : text}"`,
        ]),
    ...(newest !== undefined
      ? [
          `Its pull request "${newest.entry.title}" ${standing(ctx, newest.entry)}: ${newest.page}` +
            (open.length > 1
              ? ` (and ${String(open.length - 1)} more open in \`pull_requests\`)`
              : ""),
        ]
      : merged !== undefined
        ? [
            `Its newest merged pull request is "${merged.entry.title}": ${merged.page}`,
          ]
        : []),
  ];
}

export {
  PROGRESS_PURPOSES,
  namesIn,
  progressOf,
  progressView,
  progressWords,
  type Progress,
};
