// The issues aspect's routes, within the repository's object `r<repoId>`.
//
// Bounds: every route calls can() once, which asks the payer's Tenant at most once (repo-routes.ts),
// and then runs one transaction in this Domain: 1. An owner's own request asks nothing, so a bound is
// counted for anyone else's. A write that names people or teams asks the Tenant about them too: the
// assignees (1), the teams its text mentions (1). Nothing else leaves the object. People are account
// ids both ways: a front resolves the logins it was given (assignees, @mentions in a body) in its one
// bulk directory read and sends ids, and resolves the ids it gets back the same way. Mentions only
// decide who's notified, so taking them from the front trusts it with nothing more than the front
// already decides.
//
// Writes accept a job too: a CI job's token with `issues: write` comments and labels, as GitHub's
// GITHUB_TOKEN does, on pull requests too (githost#1105). can() checks the job's permissions block.
//
// Path parameters written `:name(\d+)` match digits only (route-guard.ts), so `/issues/versions` and
// `/issues/comments/…` can't fall into `/issues/:number`.
import { MAX_SKIP } from "@githost/lib/page-skip";
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A program's start, from its person's Account, acting for them (repo/program.ts): S(auth, program). */
const PROGRAM = service(["auth"], "program");

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** Another Repo telling this one of a cross-reference (issues-xref.ts): S(repo, cross-reference). */
const CROSS_REFERENCE = service(["repo"], "cross-reference");
/** Another Repo, the other end of a sub-issue link it dropped (issues-subs.ts): S(repo, sub-issue-link). */
const SUB_ISSUE_LINK = service(["repo"], "sub-issue-link");
/** Another Repo, the other end of a dependency (issues-deps-away.ts): S(repo, dependency-link). */
const DEPENDENCY_LINK = service(["repo"], "dependency-link");
/** An agent's Inbox telling this one it heard the comments that mentioned it: S(repo, mention-heard). */
const MENTION_HEARD = service(["repo"], "mention-heard");
/** Most mentions one heard names. */
const MAX_MENTIONS_HEARD = 100;
/** Most labels and assignees a template sets: an issue's (Issues.MAX_LABELS, Issues.MAX_ASSIGNEES). */
const MAX_TEMPLATE_SETS = 110;
/** An agent's Account, acting for the agent it started (session-ops.ts): S(auth, session). */
const STARTED = service(["auth"], "session");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, job, COLLAB];

/** What a mod's run may call too (`$.fetch`, docs/using/mods.md): reads of the repository's own work. */
const readMods = [...read, mod];
/** The writes a mod's run may make. Each row that lists it was read by whoever owns access. */
const writeMods = [...write, mod];

/**
 * The most a filtered list looks through for one page (issues-list-sql.ts): exact when a filter, or the
 * state asked, has no more than this.
 */
const LIST_WALK = 1_000;
/**
 * What a list may read past its page's own rows, for each issue it looks through: its order's index, its
 * row, and one for each filter. It looks through LIST_WALK at most for each filter's own index (9), for
 * each tab's count (2), for the page, past those a numbered page skips, and for a state read whole (2).
 */
const LIST_ROWS = {
  read: 10,
  written: 0,
  most: 14 * LIST_WALK + MAX_SKIP,
} as const;

const ISSUES_ROUTES: readonly Route[] = [
  {
    aspect: "issues",
    method: "GET",
    path: "/issues",
    accepts: readMods,
    subrequests: 6,
    summary:
      "A page of issues (and pull requests with `pulls=true`), without the pull requests for a caller who may not read them, with open and closed counts under the same filters (Issues.List): state, labels, assignee, author, mentioned, milestone, since, numbers (these alone, at most 100), sort, direction, cursor, limit (at most 100). A filter more than LIST_WALK match may answer a short page, or an empty one, with `next` to look on from, and counts that say which are lower bounds (`atLeast`).",
    rows: { read: 30, written: 0, each: LIST_ROWS },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/similar",
    accepts: read,
    subrequests: 4,
    summary:
      "Possible duplicates (?title=&except=): {items}, at most 5 of the newest 500 open issues and pull requests, those whose titles share the most telling words with `title`, best match first, leaving out number `except` and what the caller may not read (issues:read or pulls:read).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/asked",
    accepts: read,
    subrequests: 4,
    summary:
      'What a commit that no pull request brought was asked for (Issues.Asked, githost#1114): the issues that `text`, its message (at most 2,000 characters), closes ("Fixes #3"), the first 3 in the words of whoever asked, with what they added later. `as` is this repository, as `owner/name`. issues:read.',
    rows: { read: 200, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/templates",
    accepts: read,
    subrequests: 7,
    summary:
      "What the New issue page offers, at the default branch's tip (Issues.Templates), for whoever may read the repository's files (contents:read, 1): the Markdown templates and YAML forms in .github/ISSUE_TEMPLATE/ by file name, at most 90, each with the name, about, title, labels, assignees and type it names, and its text or its fields; config.yml's blank_issues_enabled and contact_links; a lone ISSUE_TEMPLATE.md where the folder offers no template; and each file left out, with why (the engine's tree and blobs, 2). ?sets=, one of them by file name, adds `sets`: the labels, assignees and type of it that are here to be set, for the page to say or choose (the assignees' ids, whether they may be assigned, and the organization's types where they're not held, 3). None before a first commit.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/finished",
    accepts: read,
    subrequests: 4,
    summary:
      "What agents finished here, newest first (Issues.Finished): pull requests they brought that were merged, and issues they closed as completed, each with what whoever closed it wrote within a minute of it. ?by= one agent's; limit (at most 20). From the 400 issues and pull requests changed last. issues:read and pulls:read.",
    rows: { read: 500, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues",
    accepts: [...writeMods, PROGRAM],
    // can() 2, whom it assigns 1, their logins 1, the writer's 1, the people it names 2; from a template
    // 4 (issues-from-template.ts).
    subrequests: 16,
    summary:
      "Open an issue (issues:write). Labels, assignees and a milestone are set for triage and up, and dropped for others, as GitHub does: theirs come from `template`, the file in .github/ISSUE_TEMPLATE/ it was written from, read here at the default branch's tip. 201 with Issues.Val. From a program's start, `since`: one its person opened since then with the same title and body is answered in place of a second.",
    // Rows: measured at most 400 R / 76 W past the floor (rows, system and api suites, 2026-12-20: api-1 162/37, api-2 400/76, api-3 40/15, rows 50/14, system 95/32), and a quarter more.
    // Each label and assignee a template sets, measured with 110 (2026-12-21): 205 R / 7.3 W, and 9 W with 13.
    rows: {
      read: 510,
      written: 97,
      each: {
        read: 210,
        written: 9,
        most: MAX_TEMPLATE_SETS,
      },
    },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)",
    accepts: readMods,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts).
    subrequests: 5,
    summary: "An issue, or a pull request's issue part.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/page",
    accepts: read,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts).
    subrequests: 6,
    summary:
      "The issue page's one read (Issues.PageRead): the issue, the viewer's allowances with reasons and hints and own reactions, its pinned comments, the timeline window (head, tail, and a middle slice from `timeline_from`, their bodies within Issues.TIMELINE_BYTES, the tail first), and the label and milestone pickers (the first 100 and totals).",
    rows: { read: 60, written: 6 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/lists",
    accepts: read,
    subrequests: 1,
    summary:
      "The triage pickers in one read (Issues.Lists): labels and open milestones whose names contain `q` (all when absent), the first `limit` (at most 100) of each with totals, and the issue's current labels, milestone and assignees. Assignee candidates are the Tenant's collaborators.",
    // Rows: 25 R / 0 W beside a few issues, 167 R / 0 W beside 120 with as many comments and labels (it reads every live label and milestone to filter and count them, and nothing caps a repository's labels (rows.json)) (collab-http.test.ts), and a quarter more.
    rows: { read: 210, written: 0 },
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/:number(\\d+)",
    accepts: writeMods,
    subrequests: 18,
    summary:
      "Edit: title, body and state for the author or triage; labels, assignees and milestone for triage. Each changed field keeps its prior value. Reopening a pull request from a fork asks the fork where its branch is (1).",
    // Rows: measured at most 189 R / 34 W past the floor (rows, system and api suites, 2026-12-20: api-1 83/17, api-2 189/34, api-3 70/23, rows 90/19, system 74/22). Closing an issue that blocks
    // Issues.MAX_DEPENDENCIES others costs more, for the count it moves on each: 520 R / 67 W, and 521 / 69 when that
    // unblocks them all, which queues one issues/unblocked (issue-deps.test.ts, 2026-12-21). That, and a quarter more.
    rows: { read: 660, written: 87 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/promote",
    accepts: write,
    subrequests: 13,
    summary:
      "Make an unticked checklist item of the issue's body an issue of its own, {item, title?, body?, mentions?}, its last sub-issue, and the item a plain line naming it, `- item (#12)` (issues:write; the author or triage). Where it can't be a sub-issue (Issues.Promoted's parentRefused says why) it's opened all the same. 422 when there's no such item, or on a pull request. 201 with Issues.Promoted.",
    // Rows: measured at most 266 R / 44 W past the floor (rows, system and api suites, 2026-12-20: api-2 43/13, rows 266/44, system 234/44), and a quarter more.
    rows: { read: 350, written: 57 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/handed/:id(\\d+)",
    accepts: read,
    subrequests: 4,
    summary:
      "Whether agent `id` has read its newest assignment to the issue or pull request, or with ?review=1 the newest request for its review (issues:read), {heard: Issues.MentionHeard | null}: null where none was kept (it took it itself). Who may be told is the front's to judge (rest reach.ts).",
    // One row by its key, past what any read of an issue costs.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/sends/:id/settle",
    accepts: write,
    subrequests: 1,
    summary:
      "What the caller's send with this id made here (githost#787): {sent: {kind, number, made, at}}, or {sent: null} for nothing, for good: the id is withdrawn, and a send that arrives with it later is refused, 409. Only the caller's own, and never a CI job's.",
    rows: { read: 1, written: 1 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/mentions/heard",
    accepts: [MENTION_HEARD],
    subrequests: 0,
    summary:
      "From an agent's Inbox, {heard: [{seq, accountId, at, session}]}: the agent heard the comments whose events (seq) mentioned it, its session having acknowledged the delivery (program#379). Kept the first time only; an event that isn't a comment mentioning it keeps nothing. 200 {kept}.",
    // Each heard is one UPDATE by its key (mention_heard), ≤ MAX_MENTIONS_HEARD.
    rows: {
      read: 10,
      written: 4,
      each: { read: 1, written: 2, most: MAX_MENTIONS_HEARD },
    },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/picked-up",
    accepts: [STARTED],
    // can() (1), and its agent's standing at its home (1).
    subrequests: 2,
    rows: { read: 40, written: 20 },
    summary:
      "auth, once an assignment started the agent it acts for, {ownerId}, the agent's owner: 👀 on the issue or pull request as that agent, which must be able to react here itself now (issues:write, judged by its account as no seal of its own is there). Nothing else can be said this way. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/still-assigned",
    accepts: [STARTED],
    subrequests: 0,
    // The issue's row, and its assignees.
    rows: { read: 20, written: 0 },
    summary:
      "auth, before an assignment that waited for somewhere to run starts the agent it acts for (githost#870): {stands, open, closedAt}: whether the issue or pull request is open and still assigned to that agent; whether it's open, whoever has it, and if not, when it was closed, for a start that waited for its computer with it as its goal (githost#1156). One that's gone is neither, with closedAt null.",
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/cross-references",
    accepts: [CROSS_REFERENCE],
    subrequests: 0,
    // Rows: 51 R / 7 W beside a few issues, 148 R / 7 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 190, written: 10 },
    summary:
      "From another Repo whose public body names this issue or pull request ({repoId, number, title, isPull}, issues-xref.ts): a cross-referenced event, once per source. 204; 404 for no such issue.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/subscription",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The caller's subscription to the issue or pull request (issues:read): {number, subscribed, reason, at}; 404 when it has none.",
    // Rows: 7 R / 0 W beside a few issues, 7 R / 0 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/subscription",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "{subscribed: boolean}: the caller subscribes to the issue or pull request (`manual`), or unsubscribes, which nothing but subscribing again undoes (issues:read). 200 the subscription.",
    // Rows: 7 R / 2 W beside a few issues, 7 R / 2 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 10, written: 10 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/subscriptions",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The issues and pull requests here the caller is subscribed to, newest first, those numbered below ?before= where it's given, at most ?limit= (100): {subscriptions: [{number, subscribed, reason, at}], next}, `next` the ?before= for more, or null.",
    // A page of the caller's own, at most 100, however many others subscribe.
    rows: { read: 110, written: 0 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Delete an issue (a repository admin, githost#551): hidden at once, 410 from then on, restorable until the repository's restore window ends, then purged by the issues sweep. 422 for a pull request. 200 {number, deletedAt, deletedBy, restorableUntil, purged}.",
    // One issue's row moved and its audit entry and event written: a fixed number of rows, however
    // large the issue, since its comments and the rest wait for the sweep's pages. Written 42 where its
    // Projects, blocked issues and Inboxes are each told (tests/system/deleted-issue.test.ts).
    rows: { read: 130, written: 50 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/deleted",
    accepts: read,
    subrequests: 1,
    summary:
      "A deleted issue, for whoever may read the repository's issues: {number, deletedAt, deletedBy, restorableUntil, purged}. 404 for one that isn't deleted.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/restore",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Restore a deleted issue as it was (a repository admin), while its window lasts: 200 with the issue. 410 once it's purged or being purged; 404 for one that isn't deleted.",
    rows: { read: 150, written: 50 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/purge",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Purge a deleted issue now rather than at its window's end: a repository admin who is a person (403 for an agent). The sweep clears it in pages. 200 {number, deletedAt, deletedBy, restorableUntil: null, purged}.",
    rows: { read: 40, written: 20 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/lock",
    accepts: write,
    subrequests: 1,
    summary: "Lock the conversation, with an optional reason (triage). 204.",
    // Rows: measured at most 57 R / 12 W past the floor (rows, system and api suites, 2026-12-20: api-2 57/12), and a quarter more.
    rows: { read: 90, written: 17 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/lock",
    accepts: write,
    subrequests: 1,
    summary: "Unlock the conversation (triage). 204.",
    // Rows: 56 R / 10 W beside a few issues, 56 R / 10 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 70, written: 20 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/labels",
    accepts: writeMods,
    subrequests: 16,
    summary:
      "Add labels by name, creating unknown names (triage; pulls:label for a pull request, which issues:write does too). At most 100 on an issue. Issues.Labeled, as every write of its labels answers.",
    // Rows: measured at most 138 R / 33 W past the floor (rows, system and api suites, 2026-12-20: api-1 55/19, api-2 138/26, rows 125/33), and a quarter more.
    rows: { read: 190, written: 44 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/labels",
    accepts: writeMods,
    subrequests: 16,
    summary: "Replace the issue's labels (triage).",
    // Rows: 172 R / 29 W beside a few issues, 366 R / 29 W beside 120 with as many comments and labels (it remakes the issue's search text twice, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 460, written: 40 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/labels/:name",
    accepts: writeMods,
    subrequests: 16,
    summary: "Take a label off the issue (triage). 404 if it isn't on it.",
    // Rows: measured at most 86 R / 15 W past the floor (rows, system and api suites, 2026-12-20: api-2 70/13, rows 86/15), and a quarter more.
    rows: { read: 120, written: 21 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/assignees",
    accepts: [...writeMods, PROGRAM],
    subrequests: 16,
    summary:
      "Add assignees by account id (triage). At most 10. A program's start gives its lead the issue here, which starts nobody.",
    // Rows: measured at most 136 R / 25 W past the floor (rows, system and api suites, 2026-12-20: api-2 136/25), and a quarter more.
    rows: { read: 180, written: 34 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/assignees",
    accepts: writeMods,
    subrequests: 16,
    summary: "Remove assignees by account id (triage).",
    // Rows: measured at most 76 R / 13 W past the floor (rows, system and api suites, 2026-12-20: api-2 76/13), and a quarter more.
    rows: { read: 110, written: 19 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/sub_issues",
    accepts: read,
    subrequests: 4,
    summary:
      "The issue's sub-issues in their order (GitHub's sub-issues): `limit` of them (at most 100) past `skip`.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/sub_issues",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id, replace_parent?}: that issue made this one's last sub-issue (triage), the parent after (201). Both are this repository's issues, never a pull request; at most Issues.MAX_SUB_ISSUES under a parent and Issues.MAX_SUB_DEPTH levels, no loop, and one that has a parent only with replace_parent. 422 otherwise.",
    // Rows: 130 R / 17 W beside a few issues, 227 R / 17 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 290, written: 30 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub_issue",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id}: that issue no longer this one's sub-issue (triage), the parent after. 404 if it isn't one.",
    // Rows: 115 R / 18 W beside a few issues, 213 R / 18 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 270, written: 30 },
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/:number(\\d+)/sub_issues/priority",
    accepts: write,
    subrequests: 16,
    summary:
      "{sub_issue_id, after_id | before_id, and sub_issue_repo, after_repo, before_repo for one in another repository}: a sub-issue moved just after or before a sibling (triage), the parent after.",
    // Rows: 27 R / 6 W beside a few issues, 27 R / 6 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 40, written: 10 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/parent-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number, replace_parent?}: the sub-issue's end of a link to a parent in another repository (triage; issues-subs.ts). Refuses a pull request, a parent it has without replace_parent, and a sub-issue elsewhere below it. {below}: the levels that hang from it, itself included.",
    // The walk below it (MAX_LOOP_WALK), and leaving a parent here: its siblings renumbered and both events.
    rows: { read: 1500, written: 240 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/parent-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number}: the sub-issue's end of its link to that parent dropped, if it names it (triage), and the parent's end told. 204 either way.",
    // The end, its event, and the message.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/sub-issues-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number, below}: the parent's end of a link to a sub-issue in another repository, made its last (triage), once that end has taken this parent; the parent after (201). Refuses a pull request, a parent with Issues.MAX_SUB_ISSUES, a chain above that crosses already, and nesting past Issues.MAX_SUB_DEPTH.",
    // Its sub-issues (MAX_SUB_ISSUES), its chain above (MAX_SUB_DEPTH), its event, and the parent answered.
    rows: { read: 440, written: 40 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub-issues-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{repo_id, number}: that sub-issue in another repository no longer this one's (triage), and its end told; the parent after. 404 if it isn't one.",
    // Its sub-issues renumbered, here and elsewhere (MAX_SUB_ISSUES), and the parent answered.
    rows: { read: 700, written: 210 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/sub-issue-of",
    accepts: read,
    subrequests: 4,
    summary:
      "?repo_id=&number=: this issue, whole, if its end lists that issue in another repository as a sub-issue; 404 otherwise. How a reader checks the parent a sub-issue's end names.",
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/sub-issue-link",
    accepts: [SUB_ISSUE_LINK],
    subrequests: 2,
    summary:
      "{end, repo_id, number}, from the other end of a sub-issue link that dropped it: this end drops its own if it still names that one (`parent`: its listing of that sub-issue; `sub`: its naming of that parent). 204; 404 for no such issue.",
    rows: { read: 700, written: 210 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: read,
    subrequests: 4,
    summary:
      "The issues that block it, whole, the latest linked first: `limit` of them (at most 100) past `skip`.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/dependencies/blocking",
    accepts: read,
    subrequests: 4,
    summary:
      "The issues it blocks, whole, the latest linked first: `limit` of them (at most 100) past `skip`.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: write,
    subrequests: 16,
    summary:
      "{issue_id}: that issue blocks this one (triage), this one after (201). Both are this repository's issues, never a pull request, nor one issue twice; at most Issues.MAX_DEPENDENCIES each way. 422 otherwise.",
    // Rows: 105 R / 19 W beside a few issues, 205 R / 19 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 260, written: 30 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/dependencies/blocked_by",
    accepts: write,
    subrequests: 16,
    summary:
      "{add?, remove?}, lists of issue numbers: those taken off and those put on as what blocks this one (triage), all or none, this one after. POST and DELETE's rules.",
    // Rows: measured at most 148 R / 38 W past the floor (rows, system and api suites, 2026-12-20: rows 91/21, system 148/38), and a quarter more.
    rows: { read: 200, written: 50 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)",
    accepts: write,
    subrequests: 16,
    summary:
      "That issue no longer blocks this one (triage), this one after. 404 if it doesn't block it.",
    // Rows: 105 R / 17 W beside a few issues, 205 R / 17 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 260, written: 30 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/:number(\\d+)/dependencies-elsewhere",
    // otherOwner is trusted because every body here is built from the directory, never forwarded
    // from a caller (packages/rest, graphql-data): a passthrough to Repo routes would need this route
    // to take its own seal (access-set, #187). The same holds for parent- and sub-issues-elsewhere.
    accepts: write,
    subrequests: 16,
    summary:
      "{side, repo_id, number, open, other_owner, told?}: this issue's end of a dependency with an issue in another repository (triage; issues-deps-away.ts), counted here. The blocker's end (`blocking`) comes first: it refuses another owner's issue while this repository isn't public (404, as no such issue). Either refuses a pull request, Issues.MAX_DEPENDENCIES and the direct loop. When `told` isn't this issue's state, the other end is told it. The issue after.",
    // The end and its reverse, the row and its counts, its event (measured 47 and 16 in
    // test/issue-deps-away.test.ts, with a hook's delivery or two beside), and the issue answered.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/dependencies-elsewhere",
    accepts: write,
    subrequests: 16,
    summary:
      "{side, repo_id, number}: this issue's end of that dependency dropped (triage), and the other end told; the issue after. 404 if it isn't kept.",
    // As PUT's: measured 45 and 18.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/dependency-link",
    accepts: [DEPENDENCY_LINK],
    subrequests: 2,
    summary:
      "{side, repo_id, number, open}, from the other end of a dependency: `open` null, that end dropped it, and so does this one; otherwise that issue is now open or closed, and this end's count follows. 204; 404 when no such end is kept here.",
    // A state told: measured 5 and 2; a drop, with its event: 41 and 16.
    rows: { read: 80, written: 40 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/family",
    accepts: read,
    subrequests: 3,
    summary:
      "The issue's parent, its sub-issues in their order, and what blocks it and what it blocks (at most Issues.MAX_DEPENDENCIES each, the latest linked first), each as a link shows it (Issues.Family: number, title, state), and those in other repositories by repository id and number alone: GraphQL's parent, subIssues, blockedBy and blocking in one read.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/closing",
    accepts: read,
    subrequests: 3,
    summary:
      "{issues, pulls} (Issues.Closing): for a pull request into the default branch, the issues here its description closes when it merges, in the order it names them (at most 50); for an issue, the pull requests here into the default branch whose description closes it, the latest to name it first (among the latest 100 references to it). `?as=owner/name` is this repository's name, so a reference that spells it out counts. GraphQL's closingIssuesReferences and closedByPullRequestsReferences.",
    // An issue's: 100 references, each its event by the index, the pull's issue row and its pull row.
    rows: { read: 420, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/parent",
    accepts: read,
    subrequests: 4,
    summary: "The issue's parent, as an issue; 404 when it has none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/comments",
    accepts: readMods,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts).
    subrequests: 2,
    summary:
      "A page of the issue's comments, oldest first; `last` (1..100) instead: its last N, oldest first, with no next.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/comments",
    accepts: writeMods,
    subrequests: 13,
    summary:
      "Comment (issues:write; pulls:comment for a pull request, which issues:write does too). A locked conversation takes comments from write access up. 201 with CommentVal.",
    // Rows: measured at most 513 R / 23 W past the floor (rows, system and api suites, 2026-12-20: api-1 51/9, api-2 513/23, api-3 49/20, rows 120/14, system 46/9), and a quarter more.
    rows: { read: 660, written: 31 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/timeline",
    accepts: readMods,
    subrequests: 1,
    summary:
      "A page of the timeline: comments and events, in time order, from offset `after` (`limit` items, and their bodies within Issues.TIMELINE_BYTES; the first always comes). `next` is the offset to read from next. Reviews are listed by id, the pulls aspect's to read.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments",
    accepts: readMods,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts).
    subrequests: 3,
    summary:
      "A page of the repository's live comments on every issue and pull request, in the order they were made, or with `sort=updated` last changed, `direction=asc|desc` (cursor, limit, since: changed at or after, epoch ms): GitHub's repository comment list (issues:read or pulls:read; the comments on what the caller may not read are left out).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/events",
    accepts: readMods,
    subrequests: 3,
    summary:
      "A page of an issue's events, oldest first (cursor, limit); its comments aren't events.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: readMods,
    // One more than its own for whose sessions the reader may open (acts-sessions.ts).
    subrequests: 2,
    summary: "A comment by id.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 15,
    summary:
      "Edit a comment (its author or triage). The prior body is kept, restorable for the window.",
    // Rows: measured at most 52 R / 17 W past the floor (rows, system and api suites, 2026-12-20: api-2 50/17, rows 52/10, system 45/10), and a quarter more.
    rows: { read: 80, written: 24 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/comments/:commentId(\\d+)",
    accepts: write,
    subrequests: 15,
    summary:
      "Delete a comment (its author or triage): hidden at once, restorable for the window, purged after. 204.",
    // Rows: measured at most 67 R / 13 W past the floor (rows, system and api suites, 2026-12-20: api-2 67/13, rows 56/11, system 47/11), and a quarter more.
    rows: { read: 100, written: 20 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/issues/comments/:commentId(\\d+)/pin",
    accepts: write,
    subrequests: 15,
    summary:
      "Pin a comment to the top of its conversation (triage, or whoever opened it with a role here; at most Issues.MAX_PINNED): CommentVal.",
    rows: { read: 80, written: 24 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/comments/:commentId(\\d+)/pin",
    accepts: write,
    subrequests: 15,
    summary: "Unpin a comment (who may pin it). 204.",
    rows: { read: 80, written: 24 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/:number(\\d+)/reactions",
    accepts: read,
    subrequests: 3,
    summary: "A page of the issue's reactions, each with its account.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/:number(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary:
      "React to an issue: 201 when new, 200 when the caller already had it.",
    // Rows: measured at most 30 R / 9 W past the floor (rows, system and api suites, 2026-12-20: api-2 30/9), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 50, written: 16 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/:number(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction. 204.",
    // Rows: measured at most 30 R / 9 W past the floor (rows, system and api suites, 2026-12-20: api-2 30/9), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 50, written: 16 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/comments/:commentId(\\d+)/reactions",
    accepts: read,
    subrequests: 1,
    summary: "A page of a comment's reactions.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/comments/:commentId(\\d+)/reactions",
    accepts: write,
    subrequests: 1,
    summary: "React to a comment: 201 when new, 200 when already there.",
    // Rows: measured at most 18 R / 9 W past the floor (rows, system and api suites, 2026-12-20: api-2 18/9), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 40, written: 16 },
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/issues/comments/:commentId(\\d+)/reactions/:content",
    accepts: write,
    subrequests: 1,
    summary: "Remove the caller's own reaction to a comment. 204.",
    // Rows: 25 R / 7 W beside a few issues, 25 R / 7 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more; one more row written since for reactions_by_content.
    rows: { read: 40, written: 12 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/labels",
    accepts: readMods,
    subrequests: 1,
    summary:
      "A page of the repository's labels, by name, or by when each was made (?sort=name|created&direction=asc|desc); `q` narrows to names containing it (a picker past its first 100), with the total.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/deleted/labels",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The labels deleted and still restorable, newest deleted first (triage): `limit` (1–100, default 20), and `more` when there are more.",
    // Rows: 22 for a page of 20: one each, and one past the page, the same beside 25 deleted or 60 (collab-http.test.ts).
    rows: { read: 10, written: 0, each: { read: 1, written: 0, most: 101 } },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/deleted/milestones",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "The milestones deleted and still restorable, newest deleted first (triage): `limit` (1–100, default 20), and `more` when there are more.",
    // Rows: 64 for a page of 20: three each with its counts, and one past the page, the same beside 25 deleted or 60 (collab-http.test.ts).
    rows: { read: 10, written: 0, each: { read: 4, written: 0, most: 101 } },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/labels/:name",
    accepts: readMods,
    subrequests: 1,
    summary: "A live label by its name; 404 for none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "PUT",
    path: "/labels/:name",
    accepts: write,
    subrequests: 1,
    // A label made: 28 read and 7 written; one renamed, 30 and 9, beside 3 issues carrying it or 60:
    // none of them is touched (collab-http.test.ts).
    rows: { read: 50, written: 14 },
    summary:
      "Create a label, or edit one (rename with `newName`, color, description) (triage). An edit keeps the prior label.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/labels/:name",
    accepts: write,
    subrequests: 1,
    // 31 read and 9 written beside 3 issues carrying it or 60: none of them is touched
    // (collab-http.test.ts).
    rows: { read: 50, written: 14 },
    summary:
      "Delete a label (triage): hidden on every issue at once, restorable on all of them for the window. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/milestones",
    accepts: readMods,
    subrequests: 1,
    summary:
      "A page of milestones with their open and closed counts: state, cursor, limit. With `q`, the picker instead (Issues.Picker): open milestones whose title contains it, soonest due first, the first `limit` and the total.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/milestones/:number(\\d+)",
    accepts: readMods,
    subrequests: 1,
    summary:
      "A live milestone by its number, with its open and closed counts; 404 for none.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/milestones",
    accepts: write,
    subrequests: 1,
    // 31 read and 7 written, however many issues (collab-http.test.ts).
    rows: { read: 50, written: 12 },
    summary: "Create a milestone (triage). 201.",
  },
  {
    aspect: "issues",
    method: "PATCH",
    path: "/milestones/:number(\\d+)",
    accepts: write,
    subrequests: 1,
    // 37 read and 9 written beside 3 issues in it or 60: none of them is touched, and its counts are
    // its own row (migrations/issues/0028) (collab-http.test.ts).
    rows: { read: 60, written: 14 },
    summary:
      "Edit, close or reopen a milestone (triage). The prior one is kept.",
  },
  {
    aspect: "issues",
    method: "DELETE",
    path: "/milestones/:number(\\d+)",
    accepts: write,
    subrequests: 1,
    // 35 read and 9 written beside 3 issues in it or 60: none of them is touched
    // (collab-http.test.ts).
    rows: { read: 60, written: 14 },
    summary:
      "Delete a milestone (triage): hidden at once, restorable for the window. 204.",
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/link-facts",
    accepts: read,
    subrequests: 1,
    summary:
      "Which of `numbers` (comma-separated, at most 2000) exist here and which are pull requests: Issues.LinkFacts, for rendering a page's bodies with their autolinks.",
    // Rows: measured at most 0 R / 0 W past the floor (rows, system and api suites, 2026-12-20: api-2 0/0), and a quarter more.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/texts",
    accepts: read,
    subrequests: 2,
    summary:
      "The text of each of `numbers` (comma-separated, at most 100) that's an issue or pull request here: Issues.Texts, for a Project's items, which keep no copy of it. Judged as reading each is, issues by issues:read (1) and pull requests by pulls:read (1); one the caller may not read is left out.",
    // Rows: 301 R / 0 W beside a few issues, 301 R / 0 W beside 120 with as many comments and labels (100 numbers asked, its most) (collab-http.test.ts), and a quarter more.
    rows: { read: 380, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/reactors",
    accepts: read,
    subrequests: 2,
    summary:
      "Who reacted to each of `issues` and `comments` (comma-separated, at most 100 together): each reaction's first `most` people, at most 1000 asked for one reaction over them all and 2000 named in all, and which are the caller's own: Issues.Reactors, for a page that shows several. Judged as reading each is, an issue's by issues:read (1) and a pull request's by pulls:read (1); one the caller may not read is left out.",
    // Rows: a page of 100 comments with every reaction, 2000 people named, its most (collab-http.test.ts).
    rows: { read: 6000, written: 0 },
  },
  {
    aspect: "issues",
    method: "GET",
    path: "/issues/versions",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A thing's prior versions, newest first (`thing`, e.g. issue/12/body or comment/40; `before`, `limit`): the ⋯ menu's history. Shown to whoever may make the change; 404 for anyone else.",
    // Rows: 4 R / 0 W beside a few issues, 4 R / 0 W beside 120 with as many comments and labels (collab-http.test.ts), and a quarter more.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/versions/restore",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Restore `{thingId, version}` as the current value, under the same rules as the change it undoes. The restore is a new version; history is never rewritten.",
    // Rows: 56 R / 10 W beside a few issues, 153 R / 10 W beside 120 with as many comments and labels (it remakes the issue's search text, from its first SEARCH_COMMENTS comments at most) (collab-http.test.ts), and a quarter more.
    rows: { read: 200, written: 20 },
  },
  {
    aspect: "issues",
    method: "POST",
    path: "/issues/versions/delete",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Delete `{thingId, version}` from the thing's history, as GitHub's \"Delete revision from history\": for text that shouldn't stay readable there. Who may is who may read the history. 204; 404 for a thing or version they can't reach.",
    // Rows: 24 R / 6 W beside a few issues and beside 120 with as many comments (collab-http.test.ts): who
    // may, the version, the stored bytes and the event that records it, on the repository. And a quarter more.
    rows: { read: 30, written: 8 },
  },
];

export { ISSUES_ROUTES, LIST_ROWS, LIST_WALK, MAX_MENTIONS_HEARD };
