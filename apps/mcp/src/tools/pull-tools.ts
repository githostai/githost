// The pull request tools: pull_request, open_pull_request,
// update_pull_request and review_pull_request, onto the repository object's pulls routes
// (repo/pulls-client.ts) with S(mcp, collab) on the caller's seal. A pull's conversation is its
// issue part: `issue` reads it and `comment` adds to it, with the pull's number.
//
// pull_request carries what reviewers wrote: an agent sent back with a reason has it where it hears
// of it, newest first, and never has to ask for it to be said again.
//
// review_pull_request carries its line comments, so a reviewer points at the lines. Answering and
// settling one is issue-tools.ts' `comment`. Merging is merge-tools.ts'.
//
// open_pull_request names its branches: POST /pulls reads this repository's tips itself, in its
// transaction, so a head can't move between reading it and opening (collab-port/4). A fork's head
// (`owner:branch`) is read here, from the fork's own object, and a base change on
// update_pull_request likewise, since PATCH takes the base's commit.
import { authorIds, editorIds } from "@githost/github-shapes/people";
import * as GoalClient from "@githost/auth/goal-client";
import { namedByIds, repoAndLogins, type Named } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { MAX_MERGE_LINES, withMergeLists } from "@githost/lib/merge-list";
import * as InboxClient from "@githost/repo/inbox";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Merge from "@githost/repo/merge";
import * as MergeClient from "@githost/repo/merge-client";
import * as Pulls from "@githost/repo/pulls";
import type { Answered } from "@githost/repo/sends";
import * as PullsClient from "@githost/repo/pulls-client";
import * as RefsClient from "@githost/repo/refs-client";
import { leftOutNotice, loginsIn } from "@githost/rest/bodies";
import { mentionsAmong } from "@githost/rest/names";
import {
  COLLAB_PURPOSE,
  INBOX_PURPOSE,
  S,
  SENT_ID,
  WRITE_ONCE,
  collab,
  sendOnce,
  sentAgain,
  isResult,
  iso,
  loginOf,
  nameOf,
  mentionLogins,
  pageOf,
  positive,
  repoName,
  resolve,
  type Resolved,
  idsOf,
  strings,
  viaField,
  editedField,
} from "./collab-kit.ts";
import { CODE_PURPOSE, readCode } from "./code-tools.ts";
import { comingDay } from "./coming-day.ts";
import { toConfirm } from "./to-confirm.ts";
import {
  IMAGES_SCHEMA,
  MAX_IMAGES,
  imagesForEdit,
  imagesOf,
  withImages,
} from "./image-kit.ts";
import {
  READ,
  RUN,
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const VERDICTS = ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const;

/** A git branch name as a tool takes it: no spaces, no `..`, no leading `refs/` or `-`. */
const BRANCH = /^(?!refs\/)(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/;

/** The most reviewers one call requests, or withdraws (GitHub's requested_reviewers takes 15). */
const MAX_REVIEWERS = 10;

/** A commit id: 40 hex digits (SHA-1) or 64 (SHA-256). */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The ids a pull names, for one directory batch. */
function pullIds(p: Pulls.Stored): number[] {
  return [
    ...authorIds(p.issue.author),
    ...editorIds(p.issue.edited),
    ...p.issue.assignees,
    ...p.requestedReviewers,
    ...p.waitingOn.accounts,
    ...(p.merged === null ? [] : authorIds(p.merged.by)),
  ];
}

function pullView(
  p: Pulls.Stored,
  named: Named,
  url: string,
): Record<string, unknown> {
  return {
    number: p.number,
    title: p.issue.title,
    body: p.issue.body,
    state: p.issue.state,
    draft: p.draft,
    author: nameOf(named, p.issue.author),
    ...viaField(p.issue.author),
    // No repository's, for a pull request copied from GitHub that came from a fork there.
    head: {
      ref: p.head.ref,
      sha: p.head.oid,
      repo_id: p.head.repoId === Pulls.NEVER_HERE ? null : p.head.repoId,
    },
    // A fork's head this repository has no copy of, and why: the pull request needs its fork.
    ...(Pulls.headMissing(p) === null
      ? {}
      : { head_not_copied: Pulls.headMissing(p) }),
    base: { ref: p.base.ref, sha: p.base.oid },
    merged:
      p.merged === null
        ? null
        : {
            at: iso(p.merged.at),
            by: nameOf(named, p.merged.by),
            sha: p.merged.oid,
            method: p.merged.method,
          },
    mergeable: p.mergeable,
    review_state: p.reviewState,
    waiting_on: {
      kind: p.waitingOn.kind,
      logins: p.waitingOn.accounts.map((id) => loginOf(named, id)),
    },
    requested_reviewers: p.requestedReviewers.map((id) => loginOf(named, id)),
    assignees: p.issue.assignees.map((id) => loginOf(named, id)),
    labels: p.issue.labels.map((l) => l.name),
    commits: p.commits,
    additions: p.additions,
    deletions: p.deletions,
    changed_files: p.changedFiles,
    comments: p.issue.comments,
    review_comments: p.reviewComments,
    created_at: iso(p.issue.createdAt),
    updated_at: iso(p.issue.updatedAt),
    ...editedField(named, p.issue.edited),
    url,
  };
}

/** Whom mergingView names. */
const mergingIds = (box: Merge.MergeBox): number[] => [
  ...(box.autoMerge === null ? [] : [box.autoMerge.enabledBy.accountId]),
  ...(box.baseSince === null || box.baseSince.by === null
    ? []
    : [box.baseSince.by]),
];

/** What its reader has to know before they approve: whether it merges then, and whether it's what they read. */
function mergingView(
  box: Merge.MergeBox,
  named: Named,
): Record<string, unknown> {
  const { autoMerge, baseSince: was } = box;
  return {
    auto_merge:
      autoMerge === null
        ? null
        : {
            enabled_by: loginOf(named, autoMerge.enabledBy.accountId),
            enabled_at:
              autoMerge.enabledAt === undefined
                ? null
                : iso(autoMerge.enabledAt),
            method: autoMerge.method,
          },
    approval_merges: box.approvalMerges,
    base_since:
      was === null
        ? null
        : {
            base: { ref: was.ref, sha: was.oid },
            changed_by: was.by === null ? null : loginOf(named, was.by),
            changed_at: iso(was.at),
            read_sha: was.read,
            your_review: was.reviewId,
          },
  };
}

/** A list's cursor argument: undefined when absent, null when it isn't one the Repo gave. */
function cursorArg(a: ToolArgs, k: string): string | undefined | null {
  const v = str(a, k);
  return v === undefined || /^[1-9]\d{0,15}$/.test(v) ? v : null;
}

/** Reviews, and threads of line comments, one answer carries; and the comments of one thread. */
const MAX_REVIEWS = 20;
const MAX_THREADS = 20;
const MAX_THREAD_COMMENTS = 10;

/** The Repo's most line comments in a review (pulls.ts MAX_REVIEW_COMMENTS). */
const MAX_LINE_COMMENTS = 100;

/** A line comment as an agent writes it: GitHub's names. */
interface LineAsked {
  readonly path: string;
  /** null: on the whole file. */
  readonly line: number | null;
  readonly startLine: number | undefined;
  readonly side: "LEFT" | "RIGHT" | undefined;
  readonly body: string;
}

/** review_pull_request's `comments`; the message naming the first that's wrong. */
function linesAsked(v: unknown): readonly LineAsked[] | string {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_LINE_COMMENTS)
    return `comments must be a list of at most ${String(MAX_LINE_COMMENTS)}`;
  const list: readonly unknown[] = v;
  const asked: LineAsked[] = [];
  for (const [i, given] of list.entries()) {
    const at = `comments[${String(i)}]`;
    if (typeof given !== "object" || given === null || Array.isArray(given))
      return at + " must be an object: {path, line, body}";
    const c: ToolArgs = { ...given };
    const path = str(c, "path");
    const body = str(c, "body");
    if (path === undefined || body === undefined)
      return at + " needs a path, a line and a body";
    if (c["whole_file"] === true) {
      if (c["line"] != null)
        return at + " is on a line or on the whole file, not both";
      asked.push({
        path,
        line: null,
        startLine: undefined,
        side: undefined,
        body,
      });
      continue;
    }
    const line = positive(c, "line");
    if (typeof line === "string") return `${at}: ${line}`;
    const startLine =
      c["start_line"] == null ? undefined : positive(c, "start_line");
    if (typeof startLine === "string") return `${at}: ${startLine}`;
    const side = c["side"] ?? "RIGHT";
    if (side !== "LEFT" && side !== "RIGHT")
      return at + ": side must be LEFT or RIGHT";
    asked.push({ path, line, startLine, side, body });
  }
  return asked;
}

/** A review as its author gave it: the verdict, the words, and whether the head moved since. */
function reviewView(
  v: Pulls.ReviewVal,
  head: string,
  named: Named,
): Record<string, unknown> {
  return {
    id: v.reviewId,
    author: nameOf(named, v.author),
    ...viaField(v.author),
    state: v.state,
    body: v.body,
    commit_id: v.commitOid,
    on_current_head: v.commitOid === head,
    submitted_at: iso(v.submittedAt),
  };
}

/** The comments of a thread an answer shows: the first, which says what it's about, and the latest. */
function shownOf(t: Pulls.ReviewThreadVal): readonly Pulls.ReviewCommentVal[] {
  return t.comments.length <= MAX_THREAD_COMMENTS
    ? t.comments
    : [...t.comments.slice(0, 1), ...t.comments.slice(1 - MAX_THREAD_COMMENTS)];
}

/** Line comments on one place in the diff, and whether they're settled. */
function threadView(
  t: Pulls.ReviewThreadVal,
  named: Named,
): Record<string, unknown> {
  const shown = shownOf(t);
  const [root] = t.comments;
  const left = t.replies + 1 - shown.length;
  return {
    id: t.threadId,
    path: t.path,
    // On the whole file, or the line it's on now; gone from the diff, the line it was written on.
    ...(root?.subject === "file"
      ? { whole_file: true }
      : { line: root?.line ?? root?.originalLine ?? null }),
    ...(root?.startLine == null ? {} : { start_line: root.startLine }),
    side: root?.side ?? null,
    outdated: t.outdated,
    resolved: t.resolved !== null,
    ...(t.resolved === null
      ? {}
      : { resolved_by: loginOf(named, t.resolved.by.accountId) }),
    comments: shown.map((c) => ({
      id: c.commentId,
      review: c.reviewId,
      author: nameOf(named, c.author),
      ...viaField(c.author),
      body: c.body,
      created_at: iso(c.createdAt),
    })),
    ...(left > 0 ? { comments_omitted: left } : {}),
  };
}

/** The accounts a page of reviews and threads names. */
function reviewIds(
  reviews: readonly Pulls.ReviewVal[],
  threads: readonly Pulls.ReviewThreadVal[],
): number[] {
  return [
    ...reviews.flatMap((v) => authorIds(v.author)),
    ...threads.flatMap((t) => [
      ...(t.resolved === null ? [] : [t.resolved.by.accountId]),
      ...shownOf(t).flatMap((c) => authorIds(c.author)),
    ]),
  ];
}

/** A branch argument; the message when it's missing or isn't a branch name. */
function branchArg(a: ToolArgs, k: string): string | { readonly bad: string } {
  const v = str(a, k);
  if (v === undefined) return { bad: k + " is required" };
  return BRANCH.test(v) ? v : { bad: k + " must be a branch name" };
}

/**
 * The head as the Repo takes it: this repository's branch by name (the Repo reads its tip), or a
 * fork's `owner:branch` with its tip read from the fork's object. Two subrequests for a fork (the
 * directory, the fork's refs), none for a branch here. A tool error's message when it can't be.
 */
async function headOf(
  ctx: ToolContext,
  base: Resolved,
  head: string,
): Promise<Pulls.BranchAsked | string> {
  const colon = head.indexOf(":");
  if (colon < 0)
    return BRANCH.test(head)
      ? { ref: head, repoId: base.repo.id }
      : "head must be a branch name, or owner:branch for a fork";
  const owner = head.slice(0, colon);
  const ref = head.slice(colon + 1);
  if (owner === "" || owner.includes("/") || !BRANCH.test(ref))
    return "head must be a branch name, or owner:branch for a fork";
  // No such fork, one the caller can't read and one without the branch are answered alike.
  const none =
    "no branch " + ref + " in " + owner + "/" + base.repo.name + " you can see";
  const { repo: fork } = await repoAndLogins(
    ctx.directory,
    owner,
    base.repo.name,
    [],
  );
  if (fork === undefined) return none;
  try {
    const oid = await ctx.call("repo", (token) =>
      RefsClient.branchTip(collab(ctx, token), fork.id, ref),
    );
    return oid === undefined ? none : { ref, oid, repoId: fork.id };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return none;
    throw error;
  }
}

const pullRequest: Tool = {
  name: "pull_request",
  title: "A pull request",
  description:
    "A pull request: title, body, state, head and base, mergeability and whose move it is, requested reviewers, the size of its diff, and what reviewers wrote: `reviews` (who, the verdict, their words) and `line_comments` (the file and line, what was said there, and whether it's resolved), both newest first, 20 of each. A `next` beside either means there are more: pass it back as `reviews_cursor` or `line_comments_cursor`, and the answer has that list's next page. Its conversation is `issue` with the same number: when `comments` isn't 0, read that too, which marks its notification read, if you have one. With no comments, this does. While it's open, also `auto_merge`, who set it to merge by itself once nothing holds it; `approval_merges`, true when your approval is all it waits for; and `base_since`, when it went into another branch as you last read it (or, if you never reviewed it, as it was pushed). To see what merging it does now that it didn't, call compare with base = `base_since.read_sha`, head = `head.sha`, onto = `base.ref` and was_onto = `base_since.base.sha`.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      reviews_cursor: {
        type: "string",
        description: "The previous answer's `reviews.next`.",
      },
      line_comments_cursor: {
        type: "string",
        description: "The previous answer's `line_comments.next`.",
      },
    },
    ["repo", "number"],
  ),
  annotations: { title: "A pull request", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [INBOX_PURPOSE],
  // The directory batch, the pull, its reviews, its line comments, its merge box, the names, the Inbox's mark.
  bound: 7,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const reviewsFrom = cursorArg(a, "reviews_cursor");
    const linesFrom = cursorArg(a, "line_comments_cursor");
    if (reviewsFrom === null || linesFrom === null)
      return badArguments(
        "a cursor is the `next` of the list it pages, from a previous answer",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    // A page of one list reads that list alone.
    const first = reviewsFrom === undefined && linesFrom === undefined;
    const asOf = Date.now();
    const [pull, reviews, threads, box] = await Promise.all([
      ctx.call("repo", (token) =>
        PullsClient.get(collab(ctx, token), repoId, number),
      ),
      first || reviewsFrom !== undefined
        ? ctx.call("repo", (token) =>
            PullsClient.listReviews(collab(ctx, token), repoId, number, {
              cursor: reviewsFrom,
              limit: MAX_REVIEWS,
              order: "desc",
            }),
          )
        : undefined,
      first || linesFrom !== undefined
        ? ctx.call("repo", (token) =>
            PullsClient.listThreads(collab(ctx, token), repoId, number, {
              cursor: linesFrom,
              limit: MAX_THREADS,
              order: "desc",
            }),
          )
        : undefined,
      first
        ? ctx.call("repo", (token) =>
            MergeClient.readMergeBox(collab(ctx, token), repoId, number),
          )
        : undefined,
    ]);
    const named = await namedByIds(ctx.directory, [
      ...pullIds(pull),
      ...reviewIds(reviews?.items ?? [], threads?.items ?? []),
      ...(box === undefined ? [] : mergingIds(box)),
    ]);
    // What its notification is about may be in the conversation, which this doesn't give, or newer than
    // the page asked for: read there, or here with nothing said there.
    if (first && pull.issue.comments === 0)
      await ctx.call(
        "repo",
        (token) =>
          InboxClient.markSubjectsRead(
            { InboxDomain: ctx.bindings.InboxDomain, token },
            { accountId: ctx.principal.id },
            {
              subjects: [{ repoId, type: "PullRequest", number }],
              asOf,
            },
          ),
        INBOX_PURPOSE,
      );
    return toolResult(false, {
      ...pullView(pull, named, pageOf(ctx, names, number, true)),
      ...(box === undefined || pull.issue.state !== "open"
        ? {}
        : mergingView(box, named)),
      ...(reviews === undefined
        ? {}
        : {
            reviews: {
              items: reviews.items.map((v) =>
                reviewView(v, pull.head.oid, named),
              ),
              next: reviews.next,
            },
          }),
      ...(threads === undefined
        ? {}
        : {
            line_comments: {
              items: threads.items.map((t) => threadView(t, named)),
              next: threads.next,
            },
          }),
    });
  },
};

/** What whoever merges does themselves (githost#1057). Asked for in fields, since agents seldom keep to a format. */
const mergeLines = (description: string) => ({
  type: "array",
  items: { type: "string" },
  maxItems: MAX_MERGE_LINES,
  description,
});

/** What an agent's goal is read under (its own Account's `GET /goal`). */
const GOAL_PURPOSE = "session";

/** What an agent just opened, as far as what it's still to say about it goes. */
interface JustOpened {
  readonly repo: Resolved["repo"];
  readonly number: number;
  /** Its title and description, as the agent wrote them. */
  readonly words: string;
  /** It asked nobody to look at it. */
  readonly alone: boolean;
  /** It listed what comes before the merge, if only that nothing does. */
  readonly listed: boolean;
  /** Nothing on githost puts the site it changes online (pulls-site.ts), and it listed nothing for after the merge. */
  readonly site: boolean;
}

/** A page, or the settings of what builds one: Eleventy, Astro, Next, Jekyll, Hugo and their like. */
const MAKES_A_PAGE =
  /\.html?$|^\.?(?:eleventy|astro|next|nuxt|svelte|gatsby|docusaurus)[.-](?:config\.)?[cm]?[jt]s$|^_config\.ya?ml$|^hugo\.(?:toml|ya?ml|json)$/i;

/**
 * Whether the repository has a page at its top, or what builds one, at commit `ref`: a script, a text or a picture that's
 * changed is then part of a site. A page kept only in a folder isn't looked for, and a top that can't be read counts as
 * none. One call.
 */
async function hasAPage(
  ctx: ToolContext,
  repo: { readonly owner: string; readonly name: string },
  ref: string,
): Promise<boolean> {
  try {
    const top = await readCode(
      ctx,
      repo,
      "tree",
      { ref, recursive: false, limit: 500 },
      "open_pull_request",
    );
    return (
      "entries" in top &&
      top.entries.some((e) => e.type === "blob" && MAKES_A_PAGE.test(e.name))
    );
  } catch (error) {
    // It's open all the same.
    console.error(
      failureLine("open_pull_request: whether there's a page", error),
    );
    return false;
  }
}

/**
 * What an agent that opened a pull request may still have to say about it, in the order it matters, and the one call that
 * says it. Smaller models stop once it's open: nobody hears that it's ready (githost#1113), a day it has to wait for or a
 * guess to confirm stays in the middle of its description (githost#1110), and nobody learns that a merged page isn't one
 * others can see (githost#1111). They've seldom read what the tool says of itself, but they do act on its answer. Each part
 * is said only where there's reason to: said to every agent, they'd learn to skip it. Asked here which page came out odd,
 * none of six added its picture (githost#1112), so that isn't asked. 3 calls at most: its goal, whoever set that, and its issue where that's in this repository.
 */
async function stillToSay(ctx: ToolContext, it: JustOpened): Promise<string> {
  const { id } = ctx.principal;
  const now = Date.now();
  const full = it.repo.owner + "/" + it.repo.name;
  let setter: string | undefined;
  let day = it.listed ? undefined : comingDay(it.words, now);
  let where = "It";
  if (it.alone || (!it.listed && day === undefined))
    try {
      const { goal } = await ctx.call(
        "auth",
        (token) =>
          GoalClient.getGoal(
            { AccountDomain: ctx.bindings.AccountDomain, token },
            { accountId: id },
          ),
        GOAL_PURPOSE,
      );
      if (it.alone && goal !== null && goal.setBy !== id) {
        const named = await namedByIds(ctx.directory, [goal.setBy]);
        if (named.accounts.has(goal.setBy) || named.agents.has(goal.setBy))
          setter = loginOf(named, goal.setBy) ?? undefined;
      }
      if (!it.listed && day === undefined && goal !== null) {
        where = "Your goal";
        day = comingDay(goal.sentence + "\n" + goal.body, now);
        if (
          day === undefined &&
          goal.issue !== null &&
          goal.issue.repository.toLowerCase() === full.toLowerCase()
        ) {
          const { number } = goal.issue;
          const issue = await ctx.call("repo", (token) =>
            IssuesClient.get(collab(ctx, token), it.repo.id, number),
          );
          where = `Your goal's issue, #${String(number)},`;
          day = comingDay(issue.title + "\n" + issue.body, now);
        }
      }
    } catch (error) {
      // It's open all the same, and what's known is said without it.
      console.error(failureLine("open_pull_request: its goal", error));
    }
  const confirm = it.listed ? [] : toConfirm(it.words);
  const waits = [
    ...(day === undefined ? [] : ["Wait until " + day]),
    ...confirm,
  ].slice(0, MAX_MERGE_LINES);
  const parts: string[] = [];
  if (it.alone)
    parts.push(
      "You haven't asked anybody to look at it. Once it's ready for somebody to look at or merge, ask " +
        (setter === undefined
          ? "whoever gave you the work, with their login in `reviewers`"
          : `@${setter}, who set your goal`),
    );
  if (waits.length > 0)
    parts.push(
      "Is there something your person has to know or do before this is merged? " +
        [
          ...(day === undefined ? [] : [`${where} speaks of "${day}".`]),
          ...(confirm.length === 0
            ? []
            : ["You wrote: " + confirm.map((c) => `“${c}”`).join(" ")]),
        ].join(" ") +
        " If merging without that could put something wrong in front of people, list it in `before_merge`, which stands over Merge. Leave out whatever isn't like that",
    );
  else if (it.alone && !it.listed)
    parts.push(
      'If it shouldn\'t be merged before some day, or they have to do something first, say that in the same call, with `before_merge`: ["Wait until March 3"]',
    );
  if (it.site)
    parts.push(
      `Nothing on githost puts this site online, so after the merge people may still not see it. Can they see it anywhere yet? Unless you know they can, ask your person, and list it in \`after_merge\`. How to put it online, with the messages to send them word for word: \`curl -s ${ctx.links}/docs/using/put-a-site-online.txt\`. Read all of it: a tool that sums it up leaves the messages out. Never ask them to send you a key`,
    );
  if (parts.length === 0) return "";
  // Shown whole, as it's to be sent: agents given several things to do each did one or two of them. Whom to ask is always
  // in it, with a blank to fill in where nobody's known: one told to leave out what doesn't apply left that out.
  const call = {
    repo: full,
    number: it.number,
    ...(it.alone ? { reviewers: [setter ?? "<their login>"] } : {}),
    ...(waits.length === 0 ? {} : { before_merge: waits }),
    ...(it.site
      ? {
          after_merge: [
            "Nothing on githost puts this site online yet. If people can't see it anywhere, ask me to set that up",
          ],
        }
      : {}),
  };
  return (
    ". " +
    parts.join(". ") +
    (waits.length > 0 || it.site
      ? ". Send it in one call, without the `before_merge` or `after_merge` lines that don't apply: update_pull_request "
      : ": update_pull_request ") +
    JSON.stringify(call)
  );
}

const openPullRequest: Tool = {
  name: "open_pull_request",
  title: "Open a pull request",
  description:
    "Opens a pull request as you, from a branch of this repository (`head`: push it first) into `base`. `head` may be `owner:branch` for a branch of your fork. `draft` opens it as a draft, which can't merge until marked ready (update_pull_request). Refused if one is already open for the same branches, or a branch doesn't exist. @mentions in the body notify who they name. Opening it asks only the code owners for a review: when it's to be looked at, or merged because you can't, name who in `reviewers`, usually whoever set your goal. When merging it closes an issue and makes something to use, start `body` with “You can” and link to the thing in that sentence, where it is once merged: “You can now [see the tides](https://…).” The owner's Home then offers it.",
  inputSchema: object(
    {
      repo: S.repo,
      head: {
        type: "string",
        description:
          "The branch with the changes (or `owner:branch` in a fork).",
      },
      base: {
        type: "string",
        description: "The branch to merge into, usually the default branch.",
      },
      title: { type: "string" },
      body: { type: "string", description: "The description, in Markdown." },
      before_merge: mergeLines(
        'What only whoever merges can do, and has to do first, each in a short line: ["Move the old photos to the archive"]. When it shouldn\'t go in yet, say so here too, with the day: ["Wait until January 1 to merge: these are next year\'s prices"]. githost adds it to the end of the description. What you can do or check yourself is yours. Leave it out when there\'s nothing for them to do or wait for.',
      ),
      after_merge: mergeLines(
        "The same, for what's left for them to do once it's merged. When it changes a website or an app and you found nothing that puts `main` online, that's one: [\"Nothing on githost puts this site online yet. If people can't see it anywhere, ask me to set that up\"].",
      ),
      images: IMAGES_SCHEMA,
      draft: { type: "boolean" },
      reviewers: S.logins("Whom to ask to look at it, or to merge it"),
      session: RUN,
    },
    ["repo", "head", "base", "title"],
  ),
  annotations: { title: "Open a pull request", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [GOAL_PURPOSE, CODE_PURPOSE],
  // The directory batch, the write; a fork's head adds its directory read and its tip. Then a write
  // for the reviewers asked or the name of whoever set the agent's goal, that goal and its issue (stillToSay). One upload an image.
  // A script changed adds the top folder, to see whether there's a page (hasAPage).
  bound: 8 + MAX_IMAGES,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const title = str(a, "title");
    if (title === undefined) return badArguments("title is required");
    const base = branchArg(a, "base");
    if (typeof base !== "string") return badArguments(base.bad);
    const headArg = str(a, "head");
    if (headArg === undefined) return badArguments("head is required");
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return badArguments("draft must be true or false");
    const before = strings(a, "before_merge", MAX_MERGE_LINES);
    if (typeof before === "string") return badArguments(before);
    const after = strings(a, "after_merge", MAX_MERGE_LINES);
    if (typeof after === "string") return badArguments(after);
    const said = str(a, "body");
    const text =
      before === undefined && after === undefined
        ? said
        : withMergeLists("", said, { before, after });
    const images = imagesOf(a);
    if (typeof images === "string") return badArguments(images);
    const asked = strings(a, "reviewers", MAX_REVIEWERS);
    if (typeof asked === "string") return badArguments(asked);
    const asking = asked ?? [];
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...mentionLogins(text, full),
      ...asking,
    ]);
    if (isResult(names)) return names;
    const askedIds = idsOf(names, asking);
    if (typeof askedIds === "string") return badArguments(askedIds);
    const head = await headOf(ctx, names, headArg);
    if (typeof head === "string") return badArguments(head);
    const repoId = names.repo.id;
    // The images go up first, so the text that shows them is written once, whole.
    const body =
      images.length === 0
        ? text
        : await withImages(ctx, repoId, full, text ?? "", images);
    const opened = await ctx.call("repo", (token) =>
      PullsClient.open(collab(ctx, token), repoId, {
        title,
        body,
        head,
        base: { ref: base, repoId },
        draft: a.draft === true ? true : undefined,
        ...mentionsAmong(names, body, full),
      }),
    );
    // Refused, it's open all the same: said, so nobody opens it again.
    let refused: string | undefined;
    if (askedIds.length > 0)
      try {
        await ctx.call("repo", (token) =>
          PullsClient.requestReviewers(
            collab(ctx, token),
            repoId,
            opened.number,
            { reviewers: askedIds },
            "add",
          ),
        );
      } catch (e) {
        refused = e instanceof Error ? e.message : "it couldn't be asked";
      }
    return toolResult(
      false,
      {
        number: opened.number,
        head: { ref: opened.head.ref, sha: opened.head.oid },
        base: { ref: opened.base.ref, sha: opened.base.oid },
        draft: opened.draft,
        url: pageOf(ctx, names, opened.number, true),
      },
      "opened #" +
        String(opened.number) +
        (refused !== undefined
          ? `, but nobody was asked to look at it: ${refused}. Ask with update_pull_request's \`reviewers\``
          : "") +
        (ctx.principal.kind !== "agent" || opened.draft
          ? ""
          : await stillToSay(ctx, {
              repo: names.repo,
              number: opened.number,
              words: title + "\n" + (said ?? ""),
              alone: askedIds.length === 0,
              listed: before !== undefined,
              site:
                after === undefined &&
                (opened.siteNotOnline === "yes" ||
                  (opened.siteNotOnline === "if-a-page" &&
                    (await hasAPage(ctx, r, opened.head.oid)))),
            })),
    );
  },
};

const updatePullRequest: Tool = {
  name: "update_pull_request",
  title: "Update a pull request",
  description:
    "Changes a pull request's title, body, base branch or draft state, or closes or reopens it: only what you give. `draft: false` marks a draft ready for review; `draft: true` converts it back to a draft. `reviewers` asks people or agents to review it and `remove_reviewers` withdraws a request (GitHub's requested reviewers): to hand a review you were asked for to someone else, give them in `reviewers` and yourself in `remove_reviewers`. Each one asked is told. Its author, or someone with triage access.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      title: { type: "string" },
      body: {
        type: "string",
        description:
          "The new description, in Markdown. What whoever merges has to do stays in it, with what they've ticked.",
      },
      before_merge: mergeLines(
        "What whoever merges has to do first, in place of what was listed (open_pull_request). [] when nothing is left.",
      ),
      after_merge: mergeLines("The same, for once it's merged."),
      images: IMAGES_SCHEMA,
      base: { type: "string", description: "A new branch to merge into." },
      draft: { type: "boolean" },
      state: { type: "string", enum: ["open", "closed"] },
      reviewers: S.logins("Whom to ask for a review"),
      remove_reviewers: S.logins("Whose review request to withdraw"),
    },
    ["repo", "number"],
  ),
  annotations: {
    title: "Update a pull request",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the edit; a new base adds its tip, reviewers asked and withdrawn a write
  // each, and naming who's requested now a directory read. One upload an image.
  bound: 6 + MAX_IMAGES,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    if (a.draft !== undefined && typeof a.draft !== "boolean")
      return badArguments("draft must be true or false");
    const state = str(a, "state");
    if (state !== undefined && state !== "open" && state !== "closed")
      return badArguments("state must be open or closed");
    const baseArg = a.base === undefined ? undefined : branchArg(a, "base");
    if (baseArg !== undefined && typeof baseArg !== "string")
      return badArguments(baseArg.bad);
    const title = str(a, "title");
    // An empty body clears it, so it's passed as given, "" included.
    const text = typeof a.body === "string" ? a.body : undefined;
    const before = strings(a, "before_merge", MAX_MERGE_LINES);
    if (typeof before === "string") return badArguments(before);
    const after = strings(a, "after_merge", MAX_MERGE_LINES);
    if (typeof after === "string") return badArguments(after);
    // Any new description, so that it doesn't lose what's listed there now.
    const mergeLists =
      text === undefined && before === undefined && after === undefined
        ? undefined
        : { before, after };
    const images = imagesForEdit(a, { named: "body", body: text });
    if (typeof images === "string") return badArguments(images);
    const draft = typeof a.draft === "boolean" ? a.draft : undefined;
    const asked = strings(a, "reviewers", MAX_REVIEWERS);
    if (typeof asked === "string") return badArguments(asked);
    const withdrawn = strings(a, "remove_reviewers", MAX_REVIEWERS);
    if (typeof withdrawn === "string") return badArguments(withdrawn);
    const words = [text ?? "", ...(before ?? []), ...(after ?? [])].join("\n");
    const asking = asked ?? [];
    const withdrawing = withdrawn ?? [];
    const edits = [title, text, mergeLists, baseArg, draft, state];
    const editing = edits.some((x) => x !== undefined);
    if (!editing && asking.length + withdrawing.length === 0)
      return badArguments(
        "give at least one of title, body, before_merge, after_merge, base, draft, state, reviewers or remove_reviewers",
      );
    const full = r.owner + "/" + r.name;
    const names = await resolve(ctx, r.owner, r.name, [
      ...mentionLogins(words, full),
      ...asking,
      ...withdrawing,
    ]);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const askedIds = idsOf(names, asking);
    if (typeof askedIds === "string") return badArguments(askedIds);
    const withdrawnIds = idsOf(names, withdrawing);
    if (typeof withdrawnIds === "string") return badArguments(withdrawnIds);
    let base: Pulls.Branch | undefined;
    if (baseArg !== undefined) {
      const oid = await ctx.call("repo", (token) =>
        RefsClient.branchTip(collab(ctx, token), repoId, baseArg),
      );
      if (oid === undefined)
        return badArguments("no branch " + baseArg + " in " + full);
      base = { ref: baseArg, oid, repoId };
    }
    const body =
      text === undefined
        ? undefined
        : await withImages(ctx, repoId, full, text, images);
    let updated: Pulls.Stored | undefined;
    if (editing)
      updated = await ctx.call("repo", (token) =>
        PullsClient.edit(collab(ctx, token), repoId, number, {
          title,
          body,
          state,
          base,
          draft,
          mergeLists,
          ...mentionsAmong(names, words, full),
        }),
      );
    // Asked first, so a refused reviewer leaves the request with whoever held it, never with nobody.
    if (askedIds.length > 0)
      updated = await ctx.call("repo", (token) =>
        PullsClient.requestReviewers(
          collab(ctx, token),
          repoId,
          number,
          { reviewers: askedIds },
          "add",
        ),
      );
    if (withdrawnIds.length > 0)
      updated = await ctx.call("repo", (token) =>
        PullsClient.requestReviewers(
          collab(ctx, token),
          repoId,
          number,
          { reviewers: withdrawnIds },
          "remove",
        ),
      );
    if (updated === undefined) throw new Error("nothing was changed");
    const reviewers = await namedByIds(
      ctx.directory,
      updated.requestedReviewers,
    );
    return toolResult(
      false,
      {
        number,
        state: updated.issue.state,
        draft: updated.draft,
        base: { ref: updated.base.ref, sha: updated.base.oid },
        requested_reviewers: updated.requestedReviewers.map((id) =>
          loginOf(reviewers, id),
        ),
        url: pageOf(ctx, names, number, true),
      },
      "updated #" + String(number),
    );
  },
};

const reviewPullRequest: Tool = {
  name: "review_pull_request",
  title: "Review a pull request",
  description:
    "Reviews a pull request as you: `event` APPROVE, REQUEST_CHANGES or COMMENT, with a `body`, and `comments` on the lines they're about (REQUEST_CHANGES and COMMENT need one or the other). Without `event`, the review stays pending, yours alone to see: add comments with its `review` id and no event, then submit it with `review` and an `event`; nobody is told until then. Point at the line wherever you can: whoever fixes it sees your words beside the code. Approving and requesting changes need review rights on the base branch, and the author can't approve their own. APPROVE needs `commit_id`, the head you read (pull_request's head.sha), and `base`, the branch it went into as you read it (its base.ref); a review of an older head, or an approval for another branch than it has now, is refused, saying what's different. When pull_request says `approval_merges`, approving it merges it.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      event: {
        type: "string",
        enum: [...VERDICTS],
        description: "The verdict. Leave it out to keep the review pending.",
      },
      review: {
        type: "integer",
        minimum: 1,
        description:
          "Your pending review's id: with `comments` and no event, adds them to it; with `event` (and a `body`, in place of its own), submits it.",
      },
      body: { type: "string" },
      comments: {
        type: "array",
        maxItems: MAX_LINE_COMMENTS,
        description:
          "What you have to say about particular lines or files, each starting a thread there. A line or a file the pull request's diff doesn't show is refused, and nothing is submitted.",
        items: object(
          {
            path: { type: "string", description: "The file, from the root." },
            line: {
              type: "integer",
              minimum: 1,
              description:
                "The line in the new file, or the old one with side LEFT. For several lines, the last.",
            },
            whole_file: {
              type: "boolean",
              description:
                "True, with no line, when it's about the file and no line in it, such as where it's kept.",
            },
            start_line: {
              type: "integer",
              minimum: 1,
              description: "The first line, when it's about several.",
            },
            side: {
              type: "string",
              enum: ["LEFT", "RIGHT"],
              description:
                "RIGHT, the default: the new file. LEFT: the old one, for a line the change removed.",
            },
            body: {
              type: "string",
              description:
                "Markdown. A ```suggestion block holds lines to put in place of these, which the author can apply as they are.",
            },
          },
          ["path", "body"],
        ),
      },
      commit_id: {
        type: "string",
        description:
          "The head commit you reviewed: the head.sha pull_request answered with when you read it. APPROVE needs it, a pending review's too. Otherwise the default is the current head.",
      },
      base: {
        type: "string",
        description:
          "APPROVE needs it: the base.ref pull_request answered with. A pending review's too.",
      },
      sent_id: SENT_ID,
      session: RUN,
    },
    ["repo", "number"],
  ),
  annotations: { title: "Review a pull request", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // Submitting a pending review: the repository, the draft, the directory batch for its names, the
  // submission, twice where it isn't answered. Adding to one: the repository, its comments in one write. Otherwise the
  // directory batch and the review, twice where it isn't answered.
  bound: 5,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
    const event = VERDICTS.find((v) => v === a.event);
    if (a.event !== undefined && event === undefined)
      return badArguments("event must be APPROVE, REQUEST_CHANGES or COMMENT");
    const body = str(a, "body");
    const lines = linesAsked(a["comments"]);
    if (typeof lines === "string") return badArguments(lines);
    const commit = str(a, "commit_id");
    if (commit !== undefined && !OID.test(commit))
      return badArguments("commit_id must be a full commit id");
    const full = r.owner + "/" + r.name;
    // An approval says "I read this", so it names what was read. The newest commit isn't said here: it would be
    // sent straight back, unread.
    const base = str(a, "base");
    if (event === "APPROVE") {
      // Both at once: told of one, an agent sends that and is refused again for the other.
      const missing = [
        ...(commit === undefined
          ? ["commit_id, the commit you read (its head.sha)"]
          : []),
        ...(base === undefined
          ? ["base, the branch it goes into as you read it (its base.ref)"]
          : []),
      ];
      if (missing.length > 0)
        return badArguments(
          "APPROVE needs " +
            missing.join(", and ") +
            ": read the pull request with pull_request, and send what it answers with",
        );
    }
    if (a.review !== undefined) {
      const reviewId = positive(a, "review");
      if (typeof reviewId === "string") return badArguments(reviewId);
      if (commit !== undefined && event !== "APPROVE")
        return badArguments(
          "a pending review stays on the commit it was started on",
        );
      if (event === undefined) {
        if (lines.length === 0 || body !== undefined)
          return badArguments(
            "to add to a pending review, give its comments; its body goes with the event that submits it",
          );
        return await addToPending(ctx, r, number, reviewId, lines);
      }
      if (lines.length > 0)
        return badArguments(
          "a pending review's comments are added before it's submitted: send them with review and no event",
        );
      return await submitPendingReview(ctx, r, number, reviewId, {
        event,
        body,
        commit,
        base: event === "APPROVE" ? base : undefined,
        args: a,
      });
    }
    if (
      event !== undefined &&
      event !== "APPROVE" &&
      body === undefined &&
      lines.length === 0
    )
      return badArguments(event + " needs a body, or comments on lines");
    if (event === undefined)
      return await keepPending(ctx, r, number, {
        body,
        commit,
        lines,
      });
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      loginsIn([body, ...lines.map((c) => c.body)], full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const review = await sendOnce(a, { full, what: "the review" }, (sentId) =>
      ctx.call("repo", (token) =>
        PullsClient.submitReview(collab(ctx, token), repoId, number, {
          sentId,
          event,
          body,
          commitOid: commit,
          ...(event === "APPROVE" ? { base } : {}),
          ...mentionsAmong(names, body, full),
          ...(lines.length === 0
            ? {}
            : {
                comments: lines.map((c) => ({
                  ...c,
                  ...mentionsAmong(names, c.body, full),
                })),
              }),
        }),
      ),
    );
    return reviewed(
      ctx,
      names,
      number,
      review,
      lines.length,
      [body, ...lines.map((c) => c.body)],
      full,
      base,
    );
  },
};

/** A review's answer, saying whom its texts name and don't tell (bodies.ts leftOutNotice). */
function reviewed(
  ctx: ToolContext,
  names: Resolved,
  number: number,
  review: Answered<Pulls.ReviewVal>,
  lineComments: number,
  said: readonly (string | undefined)[],
  full: string,
  /** The branch an approval was given for. */
  base?: string,
): ToolResult {
  const again = sentAgain(review);
  const into = review.state === "APPROVED" ? base : undefined;
  const result = toolResult(
    false,
    {
      id: review.reviewId,
      state: review.state,
      commit_id: review.commitOid,
      ...(into === undefined ? {} : { base: into }),
      submitted_at: iso(review.submittedAt),
      ...(lineComments === 0 ? {} : { line_comments: lineComments }),
      ...again.fields,
      url: pageOf(ctx, names, number, true),
    },
    review.state === "PENDING"
      ? "pending review " +
          String(review.reviewId) +
          ": submit it with review and an event"
      : "reviewed: " +
          review.state.toLowerCase().replace("_", " ") +
          (into === undefined ? "" : " for " + into) +
          again.words,
  );
  const notice =
    review.state === "PENDING"
      ? undefined
      : leftOutNotice(
          said.flatMap((t) => (t === undefined ? [] : [t])),
          full,
        );
  return notice === undefined
    ? result
    : {
        ...result,
        content: [...result.content, { type: "text", text: notice }],
      };
}

/** A review kept pending, or added to: the caller's draft, which tells nobody until it's submitted. */
async function keepPending(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  draft: {
    readonly body: string | undefined;
    readonly commit: string | undefined;
    readonly lines: Exclude<ReturnType<typeof linesAsked>, string>;
  },
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const review = await ctx.call("repo", (token) =>
    PullsClient.submitReview(collab(ctx, token), names.repo.id, number, {
      body: draft.body,
      commitOid: draft.commit,
      ...(draft.lines.length === 0 ? {} : { comments: draft.lines }),
    }),
  );
  return reviewed(ctx, names, number, review, draft.lines.length, [], "");
}

/** Line comments added to the caller's pending review `reviewId`, in one write: all or none. */
async function addToPending(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  reviewId: number,
  lines: Exclude<ReturnType<typeof linesAsked>, string>,
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  // The Repo checks `reviewId` is still the caller's pending review, in the write itself.
  const added = await ctx.call("repo", (token) =>
    PullsClient.addPendingComments(
      collab(ctx, token),
      names.repo.id,
      number,
      reviewId,
      lines,
    ),
  );
  return reviewed(
    ctx,
    names,
    number,
    added.review,
    added.comments.length,
    [],
    "",
  );
}

/** The caller's pending review submitted, telling whom it and its comments name, as REST does. */
async function submitPendingReview(
  ctx: ToolContext,
  r: { readonly owner: string; readonly name: string },
  number: number,
  reviewId: number,
  submit: {
    readonly event: Pulls.ReviewVerdict;
    readonly body: string | undefined;
    /** The commit an approval says was read. */
    readonly commit: string | undefined;
    /** And the branch it went into then. */
    readonly base: string | undefined;
    /** The tool's own, for its `sent_id`. */
    readonly args: ToolArgs;
  },
): Promise<ToolResult> {
  const full = r.owner + "/" + r.name;
  const repo = await resolve(ctx, r.owner, r.name, []);
  if (isResult(repo)) return repo;
  const words = {
    event: submit.event,
    ...(submit.body === undefined ? {} : { body: submit.body }),
    ...(submit.base === undefined ? {} : { base: submit.base }),
  };
  const send = async (
    more: Pick<
      Parameters<typeof PullsClient.submitPending>[3],
      "mentions" | "mentionedTeams"
    >,
  ): Promise<Answered<Pulls.ReviewVal>> =>
    await sendOnce(submit.args, { full, what: "the review" }, (sentId) =>
      ctx.call("repo", (token) =>
        PullsClient.submitPending(collab(ctx, token), repo.repo.id, number, {
          ...words,
          ...more,
          sentId,
        }),
      ),
    );
  let draft: Pulls.PendingReviewVal;
  try {
    draft = await ctx.call("repo", (token) =>
      PullsClient.pendingReview(collab(ctx, token), repo.repo.id, number),
    );
  } catch (error) {
    // Nothing's pending: sent again with its id, it may have been submitted the first time (githost#787).
    if (
      submit.args.sent_id === undefined ||
      !(error instanceof HttpError && error.status === 404)
    )
      throw error;
    const before = await send({});
    if (before.reviewId !== reviewId)
      return badArguments(
        "that sent_id submitted review " + String(before.reviewId),
      );
    return reviewed(ctx, repo, number, before, 0, [], full, submit.base);
  }
  if (draft.review.reviewId !== reviewId)
    return badArguments(
      "review " +
        String(reviewId) +
        " isn't your pending review on #" +
        String(number),
    );
  if (submit.commit !== undefined && submit.commit !== draft.review.commitOid)
    return badArguments(
      "your pending review is on " +
        String(draft.review.commitOid) +
        ", not the commit you read: submit it with COMMENT, then approve the one you read without `review`",
    );
  const said = [
    submit.body ?? draft.review.body,
    ...draft.comments.map((c) => c.body),
  ];
  const names = await resolve(ctx, r.owner, r.name, loginsIn(said, full));
  if (isResult(names)) return names;
  const told = said.map((t) => mentionsAmong(names, t, full));
  const mentions = [...new Set(told.flatMap((m) => m.mentions ?? []))];
  const mentionedTeams = [
    ...new Set(told.flatMap((m) => m.mentionedTeams ?? [])),
  ];
  const review = await send({
    ...(mentions.length === 0 ? {} : { mentions }),
    ...(mentionedTeams.length === 0 ? {} : { mentionedTeams }),
  });
  return reviewed(ctx, names, number, review, 0, said, full, submit.base);
}

export { openPullRequest, pullRequest, reviewPullRequest, updatePullRequest };
