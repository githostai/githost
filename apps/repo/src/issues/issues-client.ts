// The issues aspect's typed client (backend-client): one function per route in issues-routes.ts,
// each one call to the repository's object `r<repoId>`. The caller passes the seal it acts with
// (a person's or agent's, a job's), or none for an anonymous read. People go both ways as account
// ids: the front resolves logins (assignees, @mentions) before it calls.
import type { CommentOrder } from "./comment-order.ts";
import type { DomainResponse, DomainStub } from "@githost/lib/domain-fetch";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type { VersionListed } from "@githost/lib/versions";
import {
  type Since,
  pageQuery,
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import type * as Repo from "../repo/repo.ts";
import { RUN_HEADER } from "../repo/run.ts";
import type * as Sends from "../sends/sends.ts";
import type * as Issues from "./issues.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The binding as far as the clients use it (env.RepoDomain satisfies it), and the caller's seal. */
interface CollabAccess {
  readonly RepoDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
  /** The run a write names as the one it came from (repo/run.ts); absent for none. */
  readonly run?: string | undefined;
}

/** Who a write mentions, resolved to account ids by the front. */
interface Mentions {
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /** The teams of the repository's owner it mentions, as slugs: Repo tells their members. */
  readonly mentionedTeams?: readonly string[] | undefined;
}

/** One call to repository `repoId`; a non-2xx answer is thrown as the HttpError it carries. */
async function callRepo(
  access: CollabAccess,
  repoId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.RepoDomain.getByName("r" + String(repoId));
  const response = await fetchDomain(stub, "https://repo.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(access.run === undefined ? {} : { [RUN_HEADER]: access.run }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

function issuePath(number: number): string {
  return "/issues/" + seg(number);
}

function commentPath(commentId: number): string {
  return "/issues/comments/" + seg(commentId);
}

// issues

/** `GET /issues`: a page with open and closed counts. */
async function listIssues(
  access: CollabAccess,
  repoId: number,
  q: Issues.Query,
): Promise<Issues.Listed> {
  const path =
    "/issues" +
    query({
      numbers: q.numbers?.join(",") ?? null,
      state: q.state ?? null,
      labels: q.labels === undefined ? null : q.labels.join(","),
      assignee: q.assignee ?? null,
      author: q.author ?? null,
      mentioned: q.mentioned ?? null,
      milestone: q.milestone ?? null,
      type: q.type ?? null,
      since: q.since ?? null,
      sort: q.sort ?? null,
      direction: q.direction ?? null,
      pulls: q.pulls ?? false,
      cursor: q.cursor ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  const list = await (
    await callRepo(access, repoId, "GET", path)
  ).json<FromV57<Issues.Listed, "quiet">>();
  return { ...list, quiet: list.quiet ?? [] };
}

/** `GET /issues/similar`: open issues with titles like `title`, but number `except`, best match first. */
async function similarIssues(
  access: CollabAccess,
  repoId: number,
  q: { readonly title: string; readonly except?: number | undefined },
): Promise<Issues.Similar> {
  const path =
    "/issues/similar" + query({ title: q.title, except: q.except ?? null });
  return (await callRepo(access, repoId, "GET", path)).json<Issues.Similar>();
}

/** `GET /issues/templates`: what the New issue page offers, at the default branch's tip. */
async function issueTemplates(
  access: CollabAccess,
  repoId: number,
  /** The template to say what it would set here, by its file's name. */
  sets?: string,
): Promise<Issues.Templates> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/templates" + query({ sets: sets ?? null }),
    )
  ).json<Issues.Templates>();
}

/** `GET /issues/finished`: what agents finished here, or one of them, newest first. */
async function finishedIssues(
  access: CollabAccess,
  repoId: number,
  q: { readonly by?: number; readonly limit: number },
): Promise<Issues.Finished> {
  const path = "/issues/finished" + query({ by: q.by ?? null, limit: q.limit });
  return (await callRepo(access, repoId, "GET", path)).json<Issues.Finished>();
}

/** `POST /issues`. */
async function openIssue(
  access: CollabAccess,
  repoId: number,
  create: Issues.Create & Mentions & Sends.Carries,
): Promise<Sends.Answered<Issues.Val>> {
  return (await callRepo(access, repoId, "POST", "/issues", create)).json<
    Sends.Answered<Issues.Val>
  >();
}

/** The same from a program's start, on S(auth, program): one its person opened `since` with these words is answered again. */
async function openIssueOnce(
  access: CollabAccess,
  repoId: number,
  create: Issues.Create & Mentions,
  since: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "POST", "/issues", { ...create, since })
  ).json<Issues.Val>();
}

/** `GET /issues/:n`. */
async function getIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number))
  ).json<Issues.Val>();
}

/** `T`, as a repository's object still on release 57's code answers it: without the fields `K`, which came after. */
type FromV57<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

/** A page's viewer from such an object, which doesn't know of pinning. */
type ViewerFromV57<V extends Issues.Viewer> = Omit<V, "can"> & {
  readonly can: FromV57<V["can"], "pin">;
};

/** An issue's or a pull request's page from such an object. */
type PageFromV57<T extends { readonly viewer: Issues.Viewer }> = Omit<
  T,
  "viewer"
> & { readonly viewer: ViewerFromV57<T["viewer"]> };

/** What an object still on release 57's code leaves out of a page, for the minutes after a deploy: nothing new, nothing pinned. */
const freshOf = (page: Partial<Pick<Issues.PageRead, "fresh" | "pinned">>) => ({
  fresh: page.fresh ?? null,
  pinned: page.pinned ?? [],
});

/** Who's looking, by such an object too: nobody pins there yet. */
function viewerOf<V extends Issues.Viewer>(viewer: ViewerFromV57<V>) {
  const pin: Issues.Allowance = viewer.can.pin ?? {
    allowed: false,
    reason: null,
    hint: null,
  };
  return { ...viewer, can: { ...viewer.can, pin } };
}

/** `GET /issues/:n/page`: the issue page's one read. */
async function readIssuePage(
  access: CollabAccess,
  repoId: number,
  number: number,
  params: Issues.PageParams = {},
): Promise<Issues.PageRead> {
  const page = await (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) +
        "/page" +
        query({
          timeline_after: params.timelineAfter ?? null,
          timeline_from: params.timelineFrom ?? null,
          since: params.since ?? null,
        }),
    )
  ).json<PageFromV57<FromV57<Issues.PageRead, "fresh" | "pinned" | "quiet">>>();
  return {
    ...page,
    ...freshOf(page),
    viewer: viewerOf(page.viewer),
    quiet: page.quiet ?? [],
  };
}

/** `PATCH /issues/:n`. */
async function editIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  patch: Issues.Patch & Mentions,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "PATCH", issuePath(number), patch)
  ).json<Issues.Val>();
}

/** `POST /issues/:n/promote`: a checklist item made an issue of its own; `title` defaults to the item. */
async function promoteItem(
  access: CollabAccess,
  repoId: number,
  number: number,
  promotion: Issues.Promotion & Mentions,
): Promise<Issues.Promoted> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/promote",
      promotion,
    )
  ).json<Issues.Promoted>();
}

/** `PUT /issues/:n/lock`, or `DELETE` to unlock. */
/** `DELETE /issues/:n`: an admin deletes the issue; it's restorable until the window ends. */
async function deleteIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Deleted> {
  return (
    await callRepo(access, repoId, "DELETE", issuePath(number))
  ).json<Issues.Deleted>();
}

/** `GET /issues/:n/deleted`: who deleted it, when, and until when it can come back. */
async function readDeleted(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Deleted> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number) + "/deleted")
  ).json<Issues.Deleted>();
}

/** `POST /issues/:n/restore`: an admin brings a deleted issue back as it was. */
async function restoreIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "POST", issuePath(number) + "/restore")
  ).json<Issues.Val>();
}

/** `POST /issues/:n/purge`: a person who is an admin makes a deleted issue go for good now. */
async function purgeIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Deleted> {
  return (
    await callRepo(access, repoId, "POST", issuePath(number) + "/purge")
  ).json<Issues.Deleted>();
}

async function lockIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  lock: Issues.Lock,
): Promise<void> {
  if (lock.locked)
    await callRepo(access, repoId, "PUT", issuePath(number) + "/lock", {
      reason: lock.reason,
    });
  else await callRepo(access, repoId, "DELETE", issuePath(number) + "/lock");
}

/** `GET /issues/:n/handed/:id[?review=1]`: whether that agent has read the newest time it was handed it; null where none was kept. */
async function getHanded(
  access: CollabAccess,
  repoId: number,
  number: number,
  handed: "assigned" | "review",
  agentId: number,
): Promise<Issues.MentionHeard | null> {
  const { heard } = await (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) +
        "/handed/" +
        String(agentId) +
        (handed === "review" ? "?review=1" : ""),
    )
  ).json<{ readonly heard: Issues.MentionHeard | null }>();
  return heard;
}

/** `PUT /issues/:n/subscription`: the caller subscribes (`manual`) or unsubscribes itself. */
async function subscribeIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  subscribed: boolean,
): Promise<Issues.Subscription> {
  return (
    await callRepo(access, repoId, "PUT", issuePath(number) + "/subscription", {
      subscribed,
    })
  ).json<Issues.Subscription>();
}

/** `GET /subscriptions`: a page of the caller's subscriptions here, by number after `after`. */
async function listSubscriptions(
  access: CollabAccess,
  repoId: number,
  after: number,
  limit: number,
): Promise<{
  readonly subscriptions: readonly Issues.Subscription[];
  readonly next: number | null;
}> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/subscriptions?after=" + String(after) + "&limit=" + String(limit),
    )
  ).json();
}

/** `POST /issues/:n/labels` (add) or `PUT` (replace). */
async function labelIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  labels: readonly string[],
  mode: "add" | "replace",
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      mode === "add" ? "POST" : "PUT",
      issuePath(number) + "/labels",
      { labels },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/labels/:name`. */
async function unlabelIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  name: string,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/labels/" + seg(name),
    )
  ).json<Issues.Val>();
}

/** `POST /issues/:n/assignees` (add) or `DELETE` (remove). */
async function assignIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  assignees: readonly Repo.AccountId[],
  mode: "add" | "remove",
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      mode === "add" ? "POST" : "DELETE",
      issuePath(number) + "/assignees",
      { assignees },
    )
  ).json<Issues.Val>();
}

// sub-issues

/** `GET /issues/:n/sub_issues`: its sub-issues in their order, `limit` of them past `skip`. */
async function listSubIssues(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: {
    readonly limit?: number | undefined;
    readonly skip?: number | undefined;
  } = {},
): Promise<Issues.SubIssuePage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/sub_issues" + pageQuery(page),
    )
  ).json<Issues.SubIssuePage>();
}

/** `GET /issues/:n/parent`: its parent (404 when it has none). */
async function getParent(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number) + "/parent")
  ).json<Issues.Val>();
}

/** `GET /issues/:n/family`: its parent, sub-issues and dependencies, as links show them. */
async function getFamily(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.Family> {
  return (
    await callRepo(access, repoId, "GET", issuePath(number) + "/family")
  ).json<Issues.Family>();
}

/** `GET /issues/:n/closing`: what a pull request closes, or what closes an issue; `as` is this repository's `owner/name`. */
async function getClosing(
  access: CollabAccess,
  repoId: number,
  number: number,
  as: string,
): Promise<Issues.Closing> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/closing?as=" + encodeURIComponent(as),
    )
  ).json<Issues.Closing>();
}

/** `POST /issues/:n/sub_issues`: the parent after. */
async function addSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.SubIssueAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "POST", issuePath(number) + "/sub_issues", {
      sub_issue_id: add.subIssue,
      replace_parent: add.replaceParent,
    })
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/sub_issue`: the parent after. */
async function removeSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  subIssue: number,
): Promise<Issues.Val> {
  return (
    await callRepo(access, repoId, "DELETE", issuePath(number) + "/sub_issue", {
      sub_issue_id: subIssue,
    })
  ).json<Issues.Val>();
}

/** `PATCH /issues/:n/sub_issues/priority`: the parent after. */
async function moveSubIssue(
  access: CollabAccess,
  repoId: number,
  number: number,
  move: Issues.SubIssueMove,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PATCH",
      issuePath(number) + "/sub_issues/priority",
      {
        sub_issue_id: move.subIssue.number,
        ...repoOf("sub_issue_repo", move.subIssue),
        ...(move.after === undefined
          ? {}
          : {
              after_id: move.after.number,
              ...repoOf("after_repo", move.after),
            }),
        ...(move.before === undefined
          ? {}
          : {
              before_id: move.before.number,
              ...repoOf("before_repo", move.before),
            }),
      },
    )
  ).json<Issues.Val>();
}

/** A sub-issue key's repository on the wire, for one in another repository. */
function repoOf(key: string, k: Issues.SubIssueKey): Record<string, number> {
  return k.repoId === null ? {} : { [key]: k.repoId };
}

// sub-issues across repositories (issues-subs.ts): each end in its own repository

/** `PUT /issues/:n/parent-elsewhere`: the sub-issue's end takes `parent`; the levels below it. */
async function takeParentElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  take: Issues.ParentElsewhereTake,
): Promise<{ readonly below: number }> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/parent-elsewhere",
      {
        repo_id: take.parent.repoId,
        number: take.parent.number,
        replace_parent: take.replaceParent,
      },
    )
  ).json<{ readonly below: number }>();
}

/** `DELETE /issues/:n/parent-elsewhere`: the sub-issue's end drops `parent`, if it names it. */
async function dropParentElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  parent: Issues.Elsewhere,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    issuePath(number) + "/parent-elsewhere",
    { repo_id: parent.repoId, number: parent.number },
  );
}

/** `POST /issues/:n/sub-issues-elsewhere`: the parent's end adds `add.sub`; the parent after. */
async function addSubIssueElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.SubIssueElsewhereAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/sub-issues-elsewhere",
      { repo_id: add.sub.repoId, number: add.sub.number, below: add.below },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/sub-issues-elsewhere`: the parent's end drops `sub`; the parent after. */
async function removeSubIssueElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  sub: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/sub-issues-elsewhere",
      { repo_id: sub.repoId, number: sub.number },
    )
  ).json<Issues.Val>();
}

/** `GET /issues/:n/sub-issue-of`: the issue, if its end lists `sub` (404 otherwise). */
async function subIssueOf(
  access: CollabAccess,
  repoId: number,
  number: number,
  sub: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) +
        "/sub-issue-of" +
        query({ repo_id: sub.repoId, number: sub.number }),
    )
  ).json<Issues.Val>();
}

// dependencies

/** `GET /issues/:n/dependencies/blocked_by` or `/blocking`: those issues, `limit` of them past `skip`. */
async function listDependencies(
  access: CollabAccess,
  repoId: number,
  number: number,
  side: "blocked_by" | "blocking",
  page: {
    readonly limit?: number | undefined;
    readonly skip?: number | undefined;
  } = {},
): Promise<Issues.DependencyPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/dependencies/" + side + pageQuery(page),
    )
  ).json<Issues.DependencyPage>();
}

/** `PUT /issues/:n/dependencies-elsewhere`: this issue's end of a dependency elsewhere. The issue after. */
async function addDependencyElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  add: Issues.DependencyElsewhereAdd,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/dependencies-elsewhere",
      {
        side: add.side,
        repo_id: add.other.repoId,
        number: add.other.number,
        open: add.open,
        other_owner: add.otherOwner,
        told: add.told,
      },
    )
  ).json<Issues.Val>();
}

/**
 * `blocker` blocks `blocked`, in another repository: the blocker's end first (1), which refuses what
 * the link mustn't be, then the blocked end (1), told the blocker's state; the first undone if the
 * second refuses (1). The blocked issue after. `otherOwner`: their repositories have other owners.
 */
async function addBlockedByElsewhere(
  access: CollabAccess,
  blocked: Issues.Elsewhere,
  blocker: Issues.Elsewhere,
  otherOwner: boolean,
): Promise<Issues.Val> {
  const by = await addDependencyElsewhere(
    access,
    blocker.repoId,
    blocker.number,
    { side: "blocking", other: blocked, open: true, otherOwner },
  );
  try {
    return await addDependencyElsewhere(
      access,
      blocked.repoId,
      blocked.number,
      {
        side: "blocked_by",
        other: blocker,
        open: by.state === "open",
        otherOwner,
        told: true,
      },
    );
  } catch (error) {
    await dropDependencyElsewhere(
      access,
      blocker.repoId,
      blocker.number,
      "blocking",
      blocked,
    ).catch(() => undefined);
    throw error;
  }
}

/** `DELETE /issues/:n/dependencies-elsewhere`: this issue's end dropped, the other told. The issue after. */
async function dropDependencyElsewhere(
  access: CollabAccess,
  repoId: number,
  number: number,
  side: Issues.DependencySide,
  other: Issues.Elsewhere,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/dependencies-elsewhere",
      { side, repo_id: other.repoId, number: other.number },
    )
  ).json<Issues.Val>();
}

/** `POST /issues/:n/dependencies/blocked_by`: `by` blocks it. The blocked issue after. */
async function addBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  by: number,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/dependencies/blocked_by",
      { issue_id: by },
    )
  ).json<Issues.Val>();
}

/** `DELETE /issues/:n/dependencies/blocked_by/:m`: `by` no longer blocks it. The issue after. */
async function removeBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  by: number,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "DELETE",
      issuePath(number) + "/dependencies/blocked_by/" + String(by),
    )
  ).json<Issues.Val>();
}

/** `PUT /issues/:n/dependencies/blocked_by`: several taken off and put on, all or none. The issue after. */
async function changeBlockedBy(
  access: CollabAccess,
  repoId: number,
  number: number,
  change: Issues.BlockedByChange,
): Promise<Issues.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "PUT",
      issuePath(number) + "/dependencies/blocked_by",
      change,
    )
  ).json<Issues.Val>();
}

// comments

/** `GET /issues/:n/comments`. */
async function listComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams & Since = {},
): Promise<Repo.Page<Issues.CommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/comments" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `GET /issues/:n/comments?last=N`: the last `last` comments (1..100), oldest first. */
async function listLastComments(
  access: CollabAccess,
  repoId: number,
  number: number,
  last: number,
): Promise<Repo.Page<Issues.CommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/comments" + query({ last }),
    )
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `POST /issues/:n/comments`. */
async function commentOn(
  access: CollabAccess,
  repoId: number,
  number: number,
  comment: { readonly body: string } & Mentions &
    Sends.Carries & {
      /** How mentioned agents hear it: account id to "now" or "send" (judged by the Repo). */
      readonly reach?: { readonly [accountId: string]: Issues.ReachChoice };
      /** The author can't go on until whom it mentions answer (githost/githost#653), or takes back what it asked them here (false). */
      readonly asks?: boolean | undefined;
      /** Pinned to the top as it's posted. */
      readonly pin?: boolean | undefined;
    },
): Promise<Sends.Answered<Issues.CommentVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      issuePath(number) + "/comments",
      comment,
    )
  ).json<Sends.Answered<Issues.CommentVal>>();
}

/** `POST /sends/:id/settle`: what the caller's send made; null for nothing, and then nothing ever will be. */
async function settleSend(
  access: CollabAccess,
  repoId: number,
  id: string,
): Promise<Sends.Settled> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/sends/" + encodeURIComponent(id) + "/settle",
    )
  ).json<Sends.Settled>();
}

/** `GET /issues/:n/timeline`: a page of items after `cursor` (a previous page's `next`). */
async function listTimeline(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.TimelineItem>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/timeline" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.TimelineItem>>();
}

/**
 * `GET /issues/comments`: a page of the repository's comments, oldest first; with `since` (epoch ms), only those changed at or after it.
 */
async function listRepoComments(
  access: CollabAccess,
  repoId: number,
  page: Repo.PageParams & Since & Partial<CommentOrder> = {},
): Promise<Repo.Page<Issues.CommentVal>> {
  return (
    await callRepo(access, repoId, "GET", "/issues/comments" + pageQuery(page))
  ).json<Repo.Page<Issues.CommentVal>>();
}

/** `GET /issues/:n/events`: a page of an issue's events, oldest first. */
async function listEvents(
  access: CollabAccess,
  repoId: number,
  number: number,
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.EventVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      issuePath(number) + "/events" + pageQuery(page),
    )
  ).json<Repo.Page<Issues.EventVal>>();
}

/** `GET /issues/comments/:id`. */
async function getComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<Issues.CommentVal> {
  return (
    await callRepo(access, repoId, "GET", commentPath(commentId))
  ).json<Issues.CommentVal>();
}

/** `PATCH /issues/comments/:id`. */
async function editComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
  edit: {
    readonly body: string;
    /** The text the edit began from: 409 when it has changed since. */
    readonly bodyWas?: string | undefined;
  } & Mentions,
): Promise<Issues.CommentVal> {
  return (
    await callRepo(access, repoId, "PATCH", commentPath(commentId), edit)
  ).json<Issues.CommentVal>();
}

/** `DELETE /issues/comments/:id`. */
async function deleteComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", commentPath(commentId));
}

/** `PUT /issues/comments/:id/pin`. */
async function pinComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<Issues.CommentVal> {
  return (
    await callRepo(access, repoId, "PUT", commentPath(commentId) + "/pin")
  ).json<Issues.CommentVal>();
}

/** `DELETE /issues/comments/:id/pin`. */
async function unpinComment(
  access: CollabAccess,
  repoId: number,
  commentId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", commentPath(commentId) + "/pin");
}

// reactions

function reactionsPath(
  subject: "issue" | "issue-comment",
  subjectId: number,
): string {
  return (
    (subject === "issue" ? issuePath(subjectId) : commentPath(subjectId)) +
    "/reactions"
  );
}

/** `GET …/reactions` on an issue or a comment. */
async function listReactions(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  page: Issues.ReactionsQuery = {},
): Promise<Repo.Page<Issues.ReactionVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      reactionsPath(subject, subjectId) +
        query({
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
          content: page.content ?? null,
        }),
    )
  ).json<Repo.Page<Issues.ReactionVal>>();
}

/** `POST …/reactions`: the reaction, new or already there. */
async function react(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  content: Issues.Reaction,
): Promise<Issues.ReactionMade> {
  const res = await callRepo(
    access,
    repoId,
    "POST",
    reactionsPath(subject, subjectId),
    { content },
  );
  // 201 a new one, 200 one the caller had already made (as GitHub answers).
  return {
    ...(await res.json<Issues.ReactionVal>()),
    created: res.status === 201,
  };
}

/** `POST /issues/:number/picked-up`: 👀 as the agent auth's claim acts for, whose owner is `ownerId`. */
async function pickedUp(
  access: CollabAccess,
  repoId: number,
  number: number,
  ownerId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", issuePath(number) + "/picked-up", {
    ownerId,
  });
}

/** `GET /issues/:number/still-assigned`: whether the agent auth's claim acts for is still to do it. */
async function stillAssigned(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<boolean> {
  const response = await callRepo(
    access,
    repoId,
    "GET",
    issuePath(number) + "/still-assigned",
  );
  return (await response.json<{ readonly stands: boolean }>()).stands;
}

/** `DELETE …/reactions/:content`: the caller's own. */
async function unreact(
  access: CollabAccess,
  repoId: number,
  subject: "issue" | "issue-comment",
  subjectId: number,
  content: Issues.Reaction,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    reactionsPath(subject, subjectId) + "/" + seg(content),
  );
}

// labels and milestones

/** `GET /labels`: a page by name, or by when each was made, either way up. */
async function listLabels(
  access: CollabAccess,
  repoId: number,
  page: Repo.PageParams = {},
  order?: {
    readonly sort: "name" | "created";
    readonly direction: "asc" | "desc";
  },
): Promise<Repo.Page<Issues.LabelVal>> {
  // By name, ascending, is the Repo's own order: left off the wire.
  const plain =
    order === undefined || (order.sort === "name" && order.direction === "asc");
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/labels" +
        query({
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
          sort: plain ? null : order.sort,
          direction: plain ? null : order.direction,
        }),
    )
  ).json<Repo.Page<Issues.LabelVal>>();
}

/** `GET /labels?q=`: a picker narrowed past its first page. */
async function pickLabels(
  access: CollabAccess,
  repoId: number,
  q: string,
  limit?: number,
): Promise<Issues.Picker<Issues.LabelVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/labels" + query({ q, limit: limit ?? null }),
    )
  ).json<Issues.Picker<Issues.LabelVal>>();
}

/** `GET /milestones?q=&state=`: milestones in `state` (open unless given) whose title contains `q`, with the total. */
async function pickMilestones(
  access: CollabAccess,
  repoId: number,
  q: string,
  limit?: number,
  state?: "open" | "closed" | "all",
): Promise<Issues.Picker<Issues.MilestoneVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/milestones" + query({ q, limit: limit ?? null, state: state ?? null }),
    )
  ).json<Issues.Picker<Issues.MilestoneVal>>();
}

/** `GET /issues/:n/lists`: the triage pickers narrowed by `q`, and the issue's picks. */
async function readLists(
  access: CollabAccess,
  repoId: number,
  number: number,
  q: string,
  limit?: number,
): Promise<Issues.Lists> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/" + seg(number) + "/lists" + query({ q, limit: limit ?? null }),
    )
  ).json<Issues.Lists>();
}

/** `GET /labels/:name`: a label by its name. */
async function getLabel(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Issues.LabelVal> {
  return (
    await callRepo(access, repoId, "GET", "/labels/" + seg(name))
  ).json<Issues.LabelVal>();
}

/** `GET /milestones/:n`: a milestone by its number. */
async function getMilestone(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<Issues.MilestoneVal> {
  return (
    await callRepo(access, repoId, "GET", "/milestones/" + seg(number))
  ).json<Issues.MilestoneVal>();
}

/** `PUT /labels/:name`: create, or edit (rename with `newName`). */
async function saveLabel(
  access: CollabAccess,
  repoId: number,
  save: Issues.LabelSave,
): Promise<Issues.LabelVal> {
  const { name, ...body } = save;
  return (
    await callRepo(access, repoId, "PUT", "/labels/" + seg(name), body)
  ).json<Issues.LabelVal>();
}

/** `DELETE /labels/:name`. */
async function deleteLabel(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/labels/" + seg(name));
}

/** `GET /milestones`. */
async function listMilestones(
  access: CollabAccess,
  repoId: number,
  state: Issues.State | "all",
  page: Repo.PageParams = {},
): Promise<Repo.Page<Issues.MilestoneVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/milestones" +
        query({
          state,
          cursor: page.cursor ?? null,
          limit: page.limit ?? null,
          skip: skipOf(page),
        }),
    )
  ).json<Repo.Page<Issues.MilestoneVal>>();
}

/** `GET /issues/deleted/labels`: deleted labels still restorable, newest deleted first (triage). */
async function listDeletedLabels(
  access: CollabAccess,
  repoId: number,
  page: { readonly limit?: number } = {},
): Promise<Issues.Restorable<Issues.LabelVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/deleted/labels" + query({ limit: page.limit ?? null }),
    )
  ).json<Issues.Restorable<Issues.LabelVal>>();
}

/** `GET /issues/deleted/milestones`: deleted milestones still restorable, newest deleted first (triage). */
async function listDeletedMilestones(
  access: CollabAccess,
  repoId: number,
  page: { readonly limit?: number } = {},
): Promise<Issues.Restorable<Issues.MilestoneVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/deleted/milestones" + query({ limit: page.limit ?? null }),
    )
  ).json<Issues.Restorable<Issues.MilestoneVal>>();
}

/** `POST /milestones` (no number) or `PATCH /milestones/:n`. */
async function saveMilestone(
  access: CollabAccess,
  repoId: number,
  save: Issues.MilestoneSave,
): Promise<Issues.MilestoneVal> {
  const { number, ...body } = save;
  return (
    await callRepo(
      access,
      repoId,
      number === undefined ? "POST" : "PATCH",
      number === undefined ? "/milestones" : "/milestones/" + seg(number),
      body,
    )
  ).json<Issues.MilestoneVal>();
}

/** `DELETE /milestones/:n`. */
async function deleteMilestone(
  access: CollabAccess,
  repoId: number,
  number: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/milestones/" + seg(number));
}

// bodies, history

/** `GET /issues/link-facts`: which `#n` exist here and which are pulls. */
async function linkFacts(
  access: CollabAccess,
  repoId: number,
  numbers: readonly number[],
): Promise<Issues.LinkFacts> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/link-facts" + query({ numbers }),
    )
  ).json<Issues.LinkFacts>();
}

/** `GET /issues/texts`: the text of each of `numbers` that's here. */
async function issueTexts(
  access: CollabAccess,
  repoId: number,
  numbers: readonly number[],
): Promise<Issues.Texts> {
  return (
    await callRepo(access, repoId, "GET", "/issues/texts" + query({ numbers }))
  ).json<Issues.Texts>();
}

/** `GET /issues/reactors`: who reacted to each of these issues and comments. */
async function reactors(
  access: CollabAccess,
  repoId: number,
  ask: Issues.ReactorsAsk,
): Promise<Issues.Reactors> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/reactors" +
        query({
          issues: ask.issues,
          comments: ask.comments,
          most: ask.most,
        }),
    )
  ).json<Issues.Reactors>();
}

/** `GET /issues/versions`: a thing's history, newest first. */
async function listVersions(
  access: CollabAccess,
  repoId: number,
  thing: string,
  page: { readonly before?: number; readonly limit?: number } = {},
): Promise<{ readonly items: readonly VersionListed[] }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/issues/versions" +
        query({
          thing,
          before: page.before ?? null,
          limit: page.limit ?? null,
        }),
    )
  ).json<{ readonly items: readonly VersionListed[] }>();
}

/** `POST /issues/versions/restore`. */
async function restoreVersion(
  access: CollabAccess,
  repoId: number,
  restore: Issues.Restore,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/issues/versions/restore", restore);
}

/** `POST /issues/versions/delete`: one version out of a thing's history. */
async function deleteRevision(
  access: CollabAccess,
  repoId: number,
  revision: Issues.Restore,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/issues/versions/delete", revision);
}

export type { FromV57, PageFromV57, CollabAccess, Mentions, Method };
export {
  freshOf,
  viewerOf,
  deleteIssue,
  readDeleted,
  restoreIssue,
  purgeIssue,
  deleteRevision,
  listDeletedLabels,
  listDeletedMilestones,
  subscribeIssue,
  listSubscriptions,
  callRepo,
  listIssues as list,
  similarIssues as similar,
  issueTemplates as templates,
  finishedIssues as finished,
  issueTexts as texts,
  reactors,
  openIssue as open,
  getIssue as get,
  getHanded,
  readIssuePage as page,
  editIssue as edit,
  promoteItem as promote,
  lockIssue as lock,
  labelIssue as label,
  unlabelIssue as unlabel,
  assignIssue as assign,
  listSubIssues,
  getParent,
  getFamily,
  getClosing,
  addSubIssue,
  removeSubIssue,
  moveSubIssue,
  takeParentElsewhere,
  dropParentElsewhere,
  addSubIssueElsewhere,
  removeSubIssueElsewhere,
  subIssueOf,
  listDependencies,
  addDependencyElsewhere,
  dropDependencyElsewhere,
  addBlockedByElsewhere,
  addBlockedBy,
  removeBlockedBy,
  changeBlockedBy,
  listComments,
  listLastComments,
  commentOn,
  settleSend,
  listTimeline,
  listRepoComments,
  listEvents,
  getLabel,
  getMilestone,
  getComment,
  editComment,
  deleteComment,
  pinComment,
  unpinComment,
  listReactions,
  react,
  pickedUp,
  stillAssigned,
  openIssueOnce as openOnce,
  unreact,
  listLabels,
  pickLabels,
  pickMilestones,
  readLists,
  saveLabel,
  deleteLabel,
  listMilestones,
  saveMilestone,
  deleteMilestone,
  linkFacts,
  listVersions,
  restoreVersion,
};
