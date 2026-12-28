// The pulls aspect's endpoint handlers, on PULLS_ROUTES, in issues-http.ts's shape: the router
// matches the table, can() runs once with the token action, and one op runs. A pull's title, body,
// labels and conversation are its issue part's, served by the issues routes.
import * as CiSql from "../ci/ci-sql.ts";
import * as ForksCopy from "../forks/forks-copy.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import { countItems } from "@githost/lib/row-meter-part";
import { listVersions } from "@githost/lib/versions";
import type { Env } from "../cloudflare.ts";
import {
  DEFAULT_LIMIT,
  json,
  mustReach,
  noContent,
  openedOf,
  readBody,
  writer,
  writerOrJob,
} from "../issues/issues-http.ts";
import * as CommentOrder from "../issues/comment-order.ts";
import * as Parse from "../issues/issues-parse.ts";
import { MAX_MENTION_TEAMS } from "../tenant/reach/reach.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import * as PushHooksCalls from "../pushhooks/pushhooks-calls-ops.ts";
import { actingOf, actingWithJob, readerOf } from "../repo/acting.ts";
import {
  allows,
  type Answer as CanAnswer,
  callerOf,
  can,
  sameCaller,
} from "../repo/can.ts";
import * as LeakedWords from "../repo/leaked-words.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { isEnded } from "../refs/refs.ts";
import { signedOut } from "../git/git.ts";
import * as SavedOps from "../refs/saved-ops.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeReviewers from "../merge/merge-reviewers.ts";
import * as NotifyTeams from "../notify/notify-teams.ts";
import * as MergeArranged from "../merge-queue/merge-arranged.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as Path from "../merge-queue/merge-queue-path.ts";
import * as PullsChecks from "./pulls-checks.ts";
import { withHunks } from "./pulls-hunks.ts";
import * as SendsOps from "../sends/sends-ops.ts";
import * as PullsLines from "./pulls-lines.ts";
import * as PullsOps from "./pulls-ops.ts";
import * as PullsParse from "./pulls-parse.ts";
import { PULLS_ROUTES } from "./pulls-routes.ts";
import { siteNotOnline } from "./pulls-site.ts";
import * as PullsSessions from "./pulls-sessions.ts";
import * as PullsBaseRead from "./pulls-base-read.ts";
import * as PullsSql from "./pulls-sql.ts";
import * as PullsSuggest from "./pulls-suggest.ts";
import * as Pulls from "./pulls.ts";

/** Branches one heads read names, and the pulls it answers, at most. */
const HEADS_PAGE = 100;

/** How many pulls a commit page lists. */
const COMMIT_PULLS = 100;

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

/** `?order=`: asc, the default, or desc (newest first); 400 for another. */
function orderOf(url: URL): Pulls.PageOrder {
  const v = url.searchParams.get("order");
  if (v === null || v === "asc") return "asc";
  if (v === "desc") return "desc";
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "order must be asc or desc",
  });
}

/** `?states=`: the submitted reviews' states a page keeps, comma-separated; undefined keeps every one. */
function statesOf(url: URL): readonly Pulls.SubmittedState[] | undefined {
  const v = url.searchParams.get("states");
  if (v === null) return undefined;
  return [...new Set(v.split(","))].map((name) => {
    const state = Pulls.SUBMITTED_STATES.find((s) => s === name);
    if (state !== undefined) return state;
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "states must be among " + Pulls.SUBMITTED_STATES.join(", "),
    });
  });
}

/** The teams a review mentions in its summary or any comment, the first MAX_MENTION_TEAMS. */
function teamsOfReview(review: Pulls.ReviewCreate): readonly string[] {
  return [
    ...new Set(
      [review, ...(review.comments ?? [])].flatMap(
        (t) => t.mentionedTeams ?? [],
      ),
    ),
  ].slice(0, MAX_MENTION_TEAMS);
}

/**
 * Who may give a review: whoever may comment on the pull, a reader included, as on GitHub. A verdict
 * (approve or request changes) asks `pulls:judge` on the pull's base branch, so a ref-scoped caller says
 * nothing of branches outside its refs; only a writer's counts toward a merge (PullsSql COUNTS).
 */
async function reviewer(
  access: Repo.ContextAccess,
  number: number,
  event: Pulls.ReviewVerdict | undefined,
): Promise<{
  readonly acting: Issues.Acting;
  /**
   * The reviewer's teams in the organization that owns the repository, as can() was answered just
   * now: an approval keeps them, and meets a code-owner set that names one (docs/api/pulls.md "Code
   * owners"). A review by one of a team that was asked answers its request. Empty for a pending one.
   */
  readonly teams: readonly number[];
}> {
  // A CI job comments, and never approves or asks for changes: its own change would pass its own gate.
  if (event === "COMMENT") {
    const answer = await can(access, "pulls:write");
    return { acting: actingWithJob(access, answer), teams: answer.teams };
  }
  if (event !== "APPROVE" && event !== "REQUEST_CHANGES")
    return { acting: await writer(access, "pulls:write"), teams: [] };
  const ref = "refs/heads/" + PullsOps.mustPull(access, number).base.ref;
  const answer = await can(access, "pulls:judge", { ref });
  return { acting: actingOf(access, answer), teams: answer.teams };
}

/**
 * 422 for a branch of this repository that's saved work the caller isn't shown (refs/saved-ops.ts), as
 * for one that doesn't exist: a pull request from it, or into it, would show what's there.
 */
async function requireShown(
  access: Repo.ContextAccess,
  branches: readonly string[],
): Promise<void> {
  const refs = branches.map((b) => "refs/heads/" + b);
  if (await SavedOps.hidesAny(access, refs))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "branch " +
        (branches.find((b) => isEnded("refs/heads/" + b)) ?? "") +
        " doesn't exist",
    });
}

/** A fork's branch as the head lent it: 422 when it has none, 409 when it moved off the oid given. */
function forkHead(
  asked: Pulls.BranchAsked,
  tip: Repo.Oid | null,
): Pulls.BranchAsked {
  if (tip === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "head branch " + asked.ref + " doesn't exist",
    });
  if (asked.oid !== undefined && asked.oid !== tip)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "head " + asked.ref + " moved: it's at " + tip + " now",
    });
  return { ...asked, oid: tip };
}

/** GET /pulls/:n/view's `checks_cursor` (a rollup's `next`): null when absent, 400 for another. */
function viewChecksCursor(url: URL): CiSql.RollupCursor | null {
  const v = url.searchParams.get("checks_cursor");
  if (v === null || v === "") return null;
  return (
    CiSql.parseRollupCursor(v) ??
    Parse.contract("checks_cursor must be c:<name> or s:<context>")
  );
}

/**
 * Whether the caller reads checks here: false for a refusal (403, or 404 for a token scoped away),
 * any other error thrown on.
 */
async function readsChecks(access: Repo.ContextAccess): Promise<boolean> {
  try {
    await allows(access, "checks:read");
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/** Its head's checks in a word, while it waits to be merged or reviewed, so nobody is told it's ready while one runs. At most 5 rows. */
async function approvedChecks(
  access: Repo.ContextAccess,
  pull: Pulls.Stored,
): Promise<Pulls.ApprovedChecks> {
  return {
    approvedChecks:
      (pull.waitingOn.kind === "merger" ||
        pull.waitingOn.kind === "reviewers") &&
      (await readsChecks(access))
        ? CiSql.headState(access.context.sql, pull.head.oid)
        : null,
  };
}

/** GET /pulls/:n/view's answer for `stored`, read after pulls:read was allowed. */
async function pullView(
  access: Repo.ContextAccess,
  stored: Pulls.Stored,
  checksCursor: CiSql.RollupCursor | null,
): Promise<Pulls.View> {
  const checks = await readsChecks(access);
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const number = stored.number;
  const reviewers = await MergeReviewers.reviewersToShow(access, [number]);
  return {
    pull: MergeQueueOps.pullVal(access, stored),
    reviews: PullsSql.selectReviews(sql, repoId, number, 0, Pulls.VIEW_PAGE),
    comments: IssuesSql.selectComments(sql, repoId, number, 0, Pulls.VIEW_PAGE),
    commentsLast: IssuesSql.selectLastComments(
      sql,
      repoId,
      number,
      Pulls.VIEW_PAGE,
    ),
    rollup: checks
      ? CiSql.selectRollup(
          sql,
          repoId,
          stored.head.oid,
          checksCursor,
          Pulls.VIEW_PAGE,
        )
      : null,
    required: PullsChecks.requiredContexts(sql, stored.base.ref),
    standing: MergeOps.standing(access, number, reviewers),
  };
}

async function routePulls(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    PULLS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const now = Date.now();
  const number = (): number => Parse.numberParam(params, "number");
  const reviewId = (): number => Parse.numberParam(params, "reviewId");
  const commentId = (): number => Parse.numberParam(params, "commentId");
  const threadId = (): number => Parse.numberParam(params, "threadId");
  // A cause and what it re-arms in the merge aspect commit together (savepoints nest).
  const tx = <T>(fn: () => T): T => access.context.storage.transactionSync(fn);

  switch (route.method + " " + route.path) {
    case "GET /pulls": {
      await allows(access, "pulls:read");
      const query = PullsParse.parsePullQuery(url, repoId);
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      if (query.status === true && limit > Pulls.MAX_STATUS)
        return Parse.contract(
          "status answers at most " +
            String(Pulls.MAX_STATUS) +
            " pulls a page",
        );
      const page = PullsSql.list(sql, repoId, query, limit, skipParam(url));
      const queued = MergeQueueOps.listedEntries(
        access,
        page.items.map((p) => p.issue.number),
      );
      const checks = (await readsChecks(access))
        ? PullsChecks.listedChecks(
            sql,
            page.items.map((p) => ({
              baseRef: p.base.ref,
              headOid: p.head.oid,
            })),
          )
        : null;
      const status =
        query.status === true
          ? MergeOps.listedStatus(
              access,
              page.items,
              checks !== null,
              await MergeReviewers.reviewersToShow(
                access,
                page.items.map((p) => p.number),
              ),
            )
          : null;
      const listed: Issues.List<Pulls.Listed> = {
        ...page,
        items: page.items.map((p, i) => ({
          ...p,
          queue: queued.get(p.issue.number) ?? null,
          checks: checks?.[i] ?? null,
          ...(status === null ? {} : { status: status[i] }),
        })),
      };
      return json(listed);
    }
    case "GET /pulls/heads": {
      await allows(access, "pulls:read");
      const raw = url.searchParams.get("refs") ?? "";
      const refs = [...new Set(raw.split(",").filter((r) => r !== ""))];
      if (refs.length > HEADS_PAGE)
        return Parse.contract(
          "refs names at most " + String(HEADS_PAGE) + " branches",
        );
      return json({
        items: PullsSql.selectOpenPullsForHeads(sql, repoId, refs, HEADS_PAGE),
      });
    }
    case "POST /pulls": {
      const parsed = PullsParse.parsePullOpen(await readBody(request));
      const acting = await writerOrJob(access, "pulls:write");
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this pull request",
        [
          { where: "its title", now: parsed.create.title },
          { where: "its description", now: parsed.create.body },
        ],
        now,
      );
      // A head in another repository must be in this one's fork network, readable by the author,
      // and its branch there must exist at the oid given: the head says so (1).
      const asked = parsed.create.head;
      await requireShown(
        access,
        [asked, parsed.create.base].flatMap((b) =>
          b.repoId === repoId ? [b.ref] : [],
        ),
      );
      const lent =
        asked.repoId === repoId
          ? null
          : await ForksOps.headKeys(
              access.context,
              asked.repoId,
              asked.ref,
              // The caller's claims go with the loan when they're the author's own.
              acting.act,
              sameCaller(callerOf(access), acting.actor),
            );
      const head = lent === null ? asked : forkHead(asked, lent.tip ?? null);
      const open = {
        ...parsed,
        create: {
          ...parsed.create,
          head,
          // gh asks for it with every pull it opens: it's on only where it gives what it says.
          maintainerCanModify:
            parsed.create.maintainerCanModify === true &&
            lent?.takesMaintainers === true,
        },
        teamMentions: await NotifyTeams.expand(
          access.context,
          parsed.teams,
          acting.actor.accountId,
        ),
      };
      // The pull and its compute in one transaction: a compute is never lost to a failure between.
      const pull = tx(() => {
        const p = PullsOps.openPull(access, acting, open, now);
        MergeOps.opened(access, p.number, p.base.ref, now);
        // A fork's head is stored here next, so the pull outlives its author's access to the fork.
        ForksCopy.askCopy(access.context, p.number, now);
        return p;
      });
      const opened: Pulls.Opened = {
        ...pull,
        siteNotOnline: siteNotOnline(access.context, pull),
      };
      return json(opened, 201);
    }
    case "GET /pulls/:number(\\d+)": {
      await allows(access, "pulls:read");
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      const pull = PullsOps.mustPull(access, number());
      return json({
        ...MergeQueueOps.pullVal(access, pull),
        ...(await approvedChecks(access, pull)),
      });
    }
    case "GET /pulls/:number(\\d+)/view": {
      await allows(access, "pulls:read");
      const checksCursor = viewChecksCursor(url);
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      return json(
        await pullView(
          access,
          PullsOps.mustPull(access, number()),
          checksCursor,
        ),
      );
    }
    case "GET /pulls/:number(\\d+)/page": {
      const answer = await can(access, "pulls:read");
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      const page = PullsOps.readPullPage(
        access,
        readerOf(access, answer),
        number(),
        {
          // Checked here (400), read again by the window.
          timelineAfter:
            Parse.timelineCursor(url, "timeline_after") === undefined
              ? undefined
              : (url.searchParams.get("timeline_after") ?? undefined),
          timelineFrom: Parse.queryInt(url, "timeline_from"),
          since: Parse.queryInt(url, "since"),
          // An issue's words are for who may read issues: a token for pull requests alone gets none.
          askedAs: answer.withheld.includes("issues")
            ? undefined
            : (url.searchParams.get("asked_as") ?? undefined),
        },
      );
      const known = {
        ...page,
        pull: { ...page.pull, ...(await approvedChecks(access, page.pull)) },
      };
      const placed =
        url.searchParams.get("placed") === "1"
          ? {
              ...known,
              threads: {
                ...page.threads,
                items: await PullsLines.placeThreads(
                  access.context,
                  number(),
                  page.pull.head.oid,
                  page.threads.items,
                  signedOut(access),
                ),
              },
            }
          : known;
      return json(
        await PullsSessions.page(
          access,
          IssuesOps.withholdPage(access, answer.withheld, placed),
        ),
      );
    }
    case "PATCH /pulls/:number(\\d+)": {
      const { patch, mentions, teams } = PullsParse.parsePullPatch(
        await readBody(request),
      );
      PushHooksCalls.mustOnly(access, patch, ["state"]);
      const acting = await writerOrJob(access, "pulls:write");
      const written = IssuesSql.selectRow(sql, number());
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this edit",
        [
          { where: "its title", now: patch.title, was: written?.title },
          { where: "its description", now: patch.body, was: written?.body },
        ],
        now,
      );
      if (patch.base !== undefined && patch.base.repoId === repoId)
        await requireShown(access, [patch.base.ref]);
      const teamMentions = await NotifyTeams.expand(
        access.context,
        NotifyTeams.newlyMentioned(
          patch.body === undefined ? [] : teams,
          IssuesSql.selectRow(sql, number())?.body ?? "",
        ),
        acting.actor.accountId,
      );
      const maintainerCanModify =
        patch.maintainerCanModify === true
          ? await mayTakeMaintainers(access, acting, number())
          : patch.maintainerCanModify;
      const moved =
        patch.state === "open"
          ? await ForksOps.reopening(access.context, number())
          : undefined;
      const edited = tx(() => {
        const before = PullsSql.selectRow(sql, number())?.baseRef;
        const e = PullsOps.editPull(
          access,
          acting,
          {
            number: number(),
            patch: { ...patch, maintainerCanModify },
            mentions,
            teamMentions,
          },
          now,
        );
        // Closing, a draft or a new base: auto-merge and the queue follow (merge-queue-ops).
        MergeQueueOps.pullEdited(
          access,
          Path.domainPath,
          e.number,
          {
            state: patch.state,
            draft: patch.draft,
            baseBy: e.base.ref === before ? undefined : acting.actor.accountId,
          },
          e.base.ref,
          now,
        );
        if (patch.state === "open")
          ForksCopy.askCopy(access.context, e.number, now);
        ForksOps.reopened(access.context, e.number, moved);
        return e;
      });
      return json(edited);
    }
    case "POST /pulls/:number(\\d+)/requested_reviewers":
    case "DELETE /pulls/:number(\\d+)/requested_reviewers": {
      const { accounts, teams } = PullsParse.parseReviewers(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "pulls:write");
      const mode = route.method === "POST" ? "add" : "remove";
      if (mode === "add")
        await mustReach(access, "reviewers", accounts, "reviewers");
      return json(
        tx(() =>
          PullsOps.requestReviewers(
            access,
            acting,
            { number: number(), accounts, teams, mode },
            now,
          ),
        ),
      );
    }
    case "GET /pulls/:number(\\d+)/reviews": {
      await allows(access, "pulls:read");
      PullsOps.mustPull(access, number());
      return json(
        PullsSql.selectReviews(
          sql,
          repoId,
          number(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          orderOf(url),
          skipParam(url),
          statesOf(url),
        ),
      );
    }
    case "POST /pulls/:number(\\d+)/reviews": {
      const posting = await readBody(request);
      const asked = PullsParse.parseReview(posting);
      const sending = await SendsOps.sending(access, posting, [
        asked.event,
        asked.body ?? "",
        (asked.comments ?? []).map((c) => c.body),
      ]);
      countItems(asked.comments?.length ?? 0);
      const { acting, teams } = await reviewer(access, number(), asked.event);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this review",
        [
          { where: "its text", now: asked.body },
          ...(asked.comments ?? []).map((c) => ({
            where: "its comment on " + c.path,
            now: c.body,
          })),
        ],
        now,
      );
      // A pending review tells nobody yet: its mentions are asked when it's submitted. Before
      // the hunks, after which nothing may wait (withHunks).
      const teamMentions =
        asked.event === undefined
          ? NotifyTeams.NONE
          : await NotifyTeams.expand(
              access.context,
              teamsOfReview(asked),
              acting.actor.accountId,
            );
      if (asked.commitOid !== undefined)
        PullsOps.reviewOn(access, number(), asked.commitOid);
      const review = {
        ...asked,
        // The route resolves the reviewer's teams; a body's own say nothing.
        teams,
        comments: await withHunks(
          access,
          number(),
          asked.comments ?? [],
          asked.commitOid ?? null,
        ),
      };
      const { accountId } = acting.actor;
      return json(
        await PullsBaseRead.explained(access, number(), accountId, () =>
          PullsBaseRead.telling(access, number(), accountId, now, () =>
            tx(() => {
              const r = SendsOps.once(
                access.context,
                sending,
                {
                  authorId: accountId,
                  kind: "review",
                  on: number(),
                  make: () =>
                    PullsOps.submitReview(
                      access,
                      acting,
                      number(),
                      review,
                      now,
                      teamMentions,
                    ),
                  madeOf: (made) => ({ number: number(), made: made.reviewId }),
                  read: (sent) =>
                    PullsSql.selectReview(sql, repoId, sent.number, sent.made),
                },
                now,
              );
              MergeOps.reconsider(access, number(), now);
              return r;
            }),
          ),
        ),
        201,
      );
    }
    case "GET /pulls/:number(\\d+)/reviews/pending": {
      const acting = await writer(access, "pulls:read");
      const pending =
        PullsOps.pendingReview(access, acting, number()) ??
        notFound("no pending review");
      const head = url.searchParams.get("placed_at");
      return json(
        head === null
          ? pending
          : await PullsLines.placeDrafts(
              access.context,
              number(),
              head,
              pending,
            ),
      );
    }
    case "POST /pulls/:number(\\d+)/reviews/pending/comments": {
      const posting = await readBody(request);
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      const review = PullsSql.selectPendingReview(
        sql,
        number(),
        acting.actor.accountId,
      );
      if (Parse.record(posting)["comments"] === undefined) {
        const one = PullsParse.parseLineComment(posting);
        await LeakedWords.refuseInWords(
          access,
          acting,
          "this comment",
          [{ where: "its text", now: one.body }],
          now,
        );
        const sending = await SendsOps.sending(access, posting, one.body);
        const [comment = one] = await withHunks(
          access,
          number(),
          [one],
          review?.commitOid ?? one.commitOid ?? null,
        );
        return json(
          SendsOps.once(
            access.context,
            sending,
            {
              authorId: acting.actor.accountId,
              kind: "draft",
              on: number(),
              make: () => ({
                commentId: PullsOps.addPendingComment(
                  access,
                  acting,
                  number(),
                  comment,
                  now,
                ),
              }),
              madeOf: (made) => ({ number: number(), made: made.commentId }),
              // Still a draft, or submitted since: it keeps its id.
              read: ({ made }) =>
                PullsSql.isPendingComment(sql, made) ||
                PullsSql.selectReviewComment(sql, repoId, made) !== undefined
                  ? { commentId: made }
                  : undefined,
            },
            now,
          ),
          201,
        );
      }
      const asked = PullsParse.parsePendingComments(posting);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this review",
        asked.comments.map((c) => ({
          where: "its comment on " + c.path,
          now: c.body,
        })),
        now,
      );
      const comments =
        review === undefined
          ? asked.comments
          : await withHunks(
              access,
              number(),
              asked.comments,
              PullsOps.draftsOn(access, number(), review, asked.comments),
            );
      PullsOps.addPendingComments(
        access,
        acting,
        number(),
        comments,
        asked.reviewId,
        now,
      );
      return json(
        PullsOps.pendingReview(access, acting, number()) ??
          notFound("no pending review"),
        201,
      );
    }
    case "PATCH /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)":
    case "DELETE /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)": {
      const text =
        request.method === "PATCH"
          ? Parse.parseText(await readBody(request))
          : null;
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      if (text !== null)
        await LeakedWords.refuseInWords(
          access,
          acting,
          "this edit",
          [
            {
              where: "its text",
              now: text.body,
              was: PullsOps.draft(access, acting, commentId())?.body,
            },
          ],
          now,
        );
      PullsOps.changePendingComment(
        access,
        acting,
        number(),
        commentId(),
        text,
        now,
      );
      return json(
        PullsOps.pendingReview(access, acting, number()) ??
          notFound("no pending review"),
      );
    }
    case "POST /pulls/:number(\\d+)/suggestions": {
      const b = Parse.record(await readBody(request));
      const asked = b["comments"];
      if (
        !Array.isArray(asked) ||
        !asked.every((x): x is number => Number.isSafeInteger(x) && x > 0)
      )
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "comments: a list of review comment ids",
        });
      const pull =
        PullsSql.selectRow(sql, number()) ??
        notFound("pull request " + String(number()) + " not found");
      // Who may: whoever may push to the head branch, which a fork says of its own (the answer is what to
      // ask it for, so reading the pull is enough here); for a proposal (refs/for), which has none,
      // its author or whoever may review into its base.
      const answer =
        pull.topic !== null
          ? await proposalApplier(access, pull)
          : pull.headRepoId === access.context.entity.repoId
            ? await can(access, "contents:write", {
                ref: "refs/heads/" + pull.headRef,
              })
            : await can(access, "pulls:read");
      return json(
        await PullsSuggest.applySuggestions(access, answer, number(), {
          ids: asked,
          message: Parse.optStr(b["commit_message"], "commit_message"),
        }),
        201,
      );
    }
    case "POST /pulls/:number(\\d+)/reviews/pending/events": {
      const posting = await readBody(request);
      const { event, body, base, mentions, teams } =
        PullsParse.parseSubmit(posting);
      // As a review with no comments of its own is digested: once this one's sent, the page's box, sent again,
      // goes by that route.
      const sending = await SendsOps.sending(access, posting, [
        event,
        body ?? "",
        [],
      ]);
      const { acting, teams: reviewerTeams } = await reviewer(
        access,
        number(),
        event,
      );
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this review",
        [{ where: "its text", now: body }],
        now,
      );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      const { accountId } = acting.actor;
      return json(
        await PullsBaseRead.explained(access, number(), accountId, () =>
          PullsBaseRead.telling(access, number(), accountId, now, () =>
            tx(() => {
              const r = SendsOps.once(
                access.context,
                sending,
                {
                  authorId: accountId,
                  kind: "review",
                  on: number(),
                  make: () =>
                    PullsOps.submitPending(
                      access,
                      acting,
                      number(),
                      event,
                      body,
                      now,
                      { mentions, teamMentions },
                      reviewerTeams,
                      base,
                    ),
                  madeOf: (made) => ({ number: number(), made: made.reviewId }),
                  read: (sent) =>
                    PullsSql.selectReview(sql, repoId, sent.number, sent.made),
                },
                now,
              );
              MergeOps.reconsider(access, number(), now);
              return r;
            }),
          ),
        ),
      );
    }
    case "DELETE /pulls/:number(\\d+)/reviews/pending": {
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      PullsOps.discardPending(access, acting, number(), now);
      return noContent();
    }
    case "GET /pulls/:number(\\d+)/reviews/:reviewId(\\d+)": {
      const answer = await can(access, "pulls:read");
      return json(
        PullsOps.review(
          access,
          readerOf(access, answer),
          number(),
          reviewId(),
        ) ?? notFound("review not found"),
      );
    }
    case "GET /pulls/:number(\\d+)/reviews/:reviewId(\\d+)/comments": {
      const answer = await can(access, "pulls:read");
      PullsOps.mustPull(access, number());
      // The caller's own pending review: its drafts, at most MAX_REVIEW_COMMENTS, in one page.
      const drafts = PullsOps.draftsOf(
        access,
        readerOf(access, answer),
        number(),
        reviewId(),
      );
      if (drafts !== undefined) return json({ items: drafts, next: null });
      return json(
        PullsSql.selectReviewCommentsOf(
          sql,
          repoId,
          number(),
          reviewId(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/reviews/:reviewId(\\d+)": {
      const { body, bodyWas } = Parse.parseText(await readBody(request));
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this edit",
        [
          {
            where: "its text",
            now: body,
            was: PullsSql.selectReviewRow(sql, number(), reviewId())?.body,
          },
        ],
        now,
      );
      return json(
        PullsOps.editReview(
          access,
          acting,
          number(),
          reviewId(),
          body,
          now,
          bodyWas,
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/reviews/:reviewId(\\d+)/dismissals": {
      const message = PullsParse.parseDismissal(await readBody(request));
      // Dismissing undoes a verdict, so it's judged as one: pulls:review on the base, inside the
      // caller's ref scope (main's can(pulls:review, target)).
      const base = PullsOps.mustPull(access, number()).base.ref;
      const acting = actingOf(
        access,
        await can(access, "pulls:review", { ref: "refs/heads/" + base }),
      );
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this dismissal",
        [{ where: "its text", now: message }],
        now,
      );
      return json(
        tx(() => {
          const r = PullsOps.dismissReview(
            access,
            acting,
            number(),
            reviewId(),
            message,
            now,
          );
          MergeOps.reconsider(access, number(), now);
          return r;
        }),
      );
    }
    case "GET /pulls/:number(\\d+)/comments": {
      await allows(access, "pulls:read");
      PullsOps.mustPull(access, number());
      const { order, after } = CommentOrder.commentOrderOf(url);
      return json(
        PullsSql.selectReviewComments(
          sql,
          repoId,
          number(),
          order,
          after,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
          Parse.queryInt(url, "since"),
        ),
      );
    }
    case "POST /pulls/:number(\\d+)/comments": {
      const posting = await readBody(request);
      const asked = PullsParse.parseLineComment(posting);
      const sending = await SendsOps.sending(access, posting, asked.body);
      const acting = await writerOrJob(access, "pulls:write");
      const teamMentions = await NotifyTeams.expand(
        access.context,
        asked.mentionedTeams ?? [],
        acting.actor.accountId,
      );
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this comment",
        [{ where: "its text", now: asked.body }],
        now,
      );
      const [comment = asked] = await withHunks(
        access,
        number(),
        [asked],
        null,
      );
      return json(
        SendsOps.once(
          access.context,
          sending,
          {
            authorId: acting.actor.accountId,
            kind: "line-comment",
            on: number(),
            make: () =>
              PullsOps.commentOnLine(
                access,
                acting,
                number(),
                comment,
                now,
                teamMentions,
              ),
            madeOf: (made) => ({ number: number(), made: made.commentId }),
            read: (sent) =>
              PullsSql.selectReviewComment(sql, repoId, sent.made),
          },
          now,
        ),
        201,
      );
    }
    case "GET /pulls/:number(\\d+)/threads": {
      const answer = await can(access, "pulls:read");
      const page = PullsOps.threads(
        access,
        readerOf(access, answer),
        number(),
        Parse.queryAfter(url),
        Parse.queryLimit(url, Pulls.PAGE_THREADS),
        orderOf(url),
      );
      const head = url.searchParams.get("placed_at");
      return json(
        await PullsSessions.threads(
          access,
          head === null
            ? page
            : {
                ...page,
                items: await PullsLines.placeThreads(
                  access.context,
                  number(),
                  head,
                  page.items,
                  signedOut(access),
                ),
              },
        ),
      );
    }
    case "GET /pulls/:number(\\d+)/threads/:threadId(\\d+)": {
      const answer = await can(access, "pulls:read");
      return json(
        PullsOps.thread(
          access,
          readerOf(access, answer),
          number(),
          threadId(),
        ) ?? notFound("review thread not found"),
      );
    }
    case "GET /pulls/comments": {
      await allows(access, "pulls:read");
      const { order, after } = CommentOrder.commentOrderOf(url);
      return json(
        PullsSql.selectRepoReviewComments(
          sql,
          repoId,
          order,
          after,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
          Parse.queryInt(url, "since"),
        ),
      );
    }
    case "GET /pulls/comments/:commentId(\\d+)": {
      const answer = await can(access, "pulls:read");
      return json(
        PullsSql.selectReviewComment(sql, repoId, commentId()) ??
          PullsOps.draft(access, readerOf(access, answer), commentId()) ??
          notFound("comment not found"),
      );
    }
    case "PATCH /pulls/comments/:commentId(\\d+)": {
      const { body, bodyWas } = Parse.parseText(await readBody(request));
      const acting = await writerOrJob(access, "pulls:write");
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this edit",
        [
          {
            where: "its text",
            now: body,
            was: PullsSql.selectReviewCommentRow(sql, commentId())?.body,
          },
        ],
        now,
      );
      return json(
        PullsOps.editLineComment(
          access,
          acting,
          commentId(),
          body,
          now,
          bodyWas,
        ),
      );
    }
    case "DELETE /pulls/comments/:commentId(\\d+)": {
      const acting = await writerOrJob(access, "pulls:write");
      PullsOps.deleteLineComment(access, acting, commentId(), now);
      return noContent();
    }
    case "GET /pulls/comments/:commentId(\\d+)/reactions": {
      await allows(access, "pulls:read");
      PullsOps.mustReviewComment(access, commentId());
      return json(
        IssuesSql.selectReactions(
          sql,
          "review-comment",
          commentId(),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          Parse.reactionsCursor(url),
          {
            skip: skipParam(url),
            content: Parse.queryOneOf(url, "content", Issues.REACTIONS),
          },
        ),
      );
    }
    case "POST /pulls/comments/:commentId(\\d+)/reactions": {
      const content = Parse.parseReaction(await readBody(request));
      const acting = await writer(access, "pulls:write");
      const added = PullsOps.reactOnLine(
        access,
        acting,
        commentId(),
        content,
        now,
      );
      const reaction: Issues.ReactionVal = {
        subject: "review-comment",
        subjectId: commentId(),
        account: acting.actor.accountId,
        content,
        at: now,
      };
      return json(reaction, added ? 201 : 200);
    }
    case "DELETE /pulls/comments/:commentId(\\d+)/reactions/:content": {
      const acting = await writer(access, "pulls:write");
      PullsOps.unreactOnLine(
        access,
        acting,
        commentId(),
        Parse.reactionParam(params),
        now,
      );
      return noContent();
    }
    case "PUT /pulls/comments/:commentId(\\d+)/resolution": {
      const resolved = PullsParse.parseResolution(await readBody(request));
      const acting = await writer(access, "pulls:write");
      tx(() => {
        PullsOps.resolveThread(access, acting, commentId(), resolved, now);
        const pull = PullsSql.selectReviewCommentRow(sql, commentId())?.number;
        if (pull !== undefined) MergeOps.reconsider(access, pull, now);
      });
      return noContent();
    }
    case "GET /commits/:oid/pulls": {
      await allows(access, "pulls:read");
      const oid = PullsParse.oid(Parse.param(params, "oid"), "oid");
      return json({
        items: PullsSql.selectCommitPulls(sql, oid, COMMIT_PULLS).flatMap(
          (n) => {
            const pull = PullsSql.select(sql, repoId, n);
            return pull === undefined ? [] : [pull];
          },
        ),
      });
    }
    case "GET /pulls/versions": {
      const acting = await writer(access, "pulls:read");
      const thing = url.searchParams.get("thing");
      if (thing === null) return Parse.contract("thing is required");
      if (!PullsOps.mayReadHistory(access, acting, thing))
        return notFound("no such thing " + thing);
      const items = listVersions(sql, PullsSql.VERSIONS_TABLE, thing, {
        before: Parse.queryInt(url, "before"),
        limit: Parse.queryLimit(url, DEFAULT_LIMIT),
      });
      if (!thing.startsWith("pending/")) return json({ items });
      // A discarded pending review is its author's alone, as it was while pending: anyone else
      // finds nothing, as for a missing thing.
      const own = items.filter((v) => v.actor === acting.actor.accountId);
      if (own.length < items.length || own.length === 0)
        return notFound("no such thing " + thing);
      return json({ items: own });
    }
    case "POST /pulls/versions/restore": {
      const restore = Parse.parseRestore(await readBody(request));
      const acting = await writer(access, "pulls:write");
      // Only whoever may read the version is told what's in it; the restore refuses anybody else.
      if (PullsOps.mayReadHistory(access, acting, restore.thingId))
        await LeakedWords.refuseInWords(
          access,
          acting,
          "this version",
          PullsOps.restoredWords(access, restore),
          now,
        );
      PullsOps.restoreVersion(access, acting, restore, now);
      return noContent();
    }
    case "POST /pulls/versions/delete": {
      const revision = Parse.parseRestore(await readBody(request));
      const acting = await writer(access, "pulls:write");
      PullsOps.deleteRevision(access, acting, revision, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

/**
 * What a patch's yes to maintainers' edits comes to for pull `number`: `true` where its head's fork says the
 * branch can take them (forks/lend, 1, asked only of the author turning it on), and where whether the
 * caller may is editPull's to refuse; undefined, nothing changed, where they'd give nobody anything.
 */
async function mayTakeMaintainers(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
): Promise<true | undefined> {
  const { context } = access;
  const pull = PullsSql.selectRow(context.sql, number);
  if (pull === undefined || pull.maintainersAct !== null) return true;
  if (
    IssuesSql.selectRow(context.sql, number)?.authorId !==
    acting.actor.accountId
  )
    return true;
  if (pull.headRepoId === context.entity.repoId || pull.headGoneAt !== null)
    return undefined;
  const lent = await ForksOps.headKeys(
    context,
    pull.headRepoId,
    pull.headRef,
    acting.act,
    sameCaller(callerOf(access), acting.actor),
  );
  return lent.takesMaintainers === true ? true : undefined;
}

/**
 * Who may apply suggestions to a proposal: its author, if they may still push it again (what
 * git-receive.ts asks of a push to refs/for), or whoever may review into its base; anyone else is
 * refused as can() refuses pulls:review there.
 */
async function proposalApplier(
  access: Repo.ContextAccess,
  pull: PullsSql.PullRow,
): Promise<CanAnswer> {
  const author = IssuesSql.selectRow(access.context.sql, pull.number)?.authorId;
  const read = await can(access, "pulls:read");
  return read.subject.accountId !== null && read.subject.accountId === author
    ? can(access, "contents:write", { namesRefs: true })
    : can(access, "pulls:review", { ref: "refs/heads/" + pull.baseRef });
}

export { routePulls };
