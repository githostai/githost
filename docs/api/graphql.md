---
title: GraphQL
description: "POST /api/graphql: the part of GitHub's schema githost answers."
order: 5
---

# GraphQL

GitHub's GraphQL API, the subset `gh` sends (pinned gh 2.107.0: repo view/clone/create, issue create/list/view/comment/close, pr create/list/view/checks/diff/review/merge, `--auto` included, run view/watch's pull-request lookup, and `gh project`: see [Projects](projects-v2.md#graphql)). Types and fields use GitHub's names and shapes. Introspection (`__type`, `__schema`) answers from the schema githost serves. It costs no Durable Object call.

- **Request:** `POST /api/graphql` with `{"query", "variables"?, "operationName"?}`. Without `operationName`, the query's only operation runs, as gh sends it. A credential is required, in any form the REST API takes (`Authorization: token …`, `Bearer`, Basic, the session cookie). Without one the answer is 401 `This endpoint requires you to be authenticated.`, and a bad one gets 401 `Bad credentials`. Queries are at most 64 KiB. When a repository or another part of githost isn't answering, the whole request is a 503 with a `message` that says so, as on REST, whatever part of the query it was. For a mutation, the message also says whether the change may have gone through.
- **Answers:** HTTP 200 with `{"data", "errors"}` as GitHub writes them. Each error is `{type?, path, locations, message}`:
  - `NOT_FOUND` for anything the caller can't read. Repositories get GitHub's message, `Could not resolve to a Repository with the name 'owner/name'.`, and an outsider can't tell a private repository from a missing one.
  - `FORBIDDEN` when a role or token doesn't allow the operation.
  - `UNPROCESSABLE` when the REST route refuses the change (not mergeable, a validation failure).
    Partial data comes with the errors, as on GitHub.
- **Access:** before anything runs, every repository the query names is authorized once. A repository is named by `repository(owner, name)`, by a node id in the arguments, or by `repo:`. Every field is then answered by the same `/api/v3` route a REST client would call, with that route's `can()` check. GraphQL adds no permissions of its own: an operation is allowed exactly when its REST route is.

**Limits, checked from the query alone before any call.** An over-limit query gets only `errors` and makes no subrequest:

| Limit                                                                                                                                       | Value                   | Error `type`                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------- |
| `first` or `last` on a connection whose `nodes` or `edges` are selected                                                                     | required, 1–100         | `MISSING_PAGINATION_BOUNDARIES`, `EXCESSIVE_PAGINATION` |
| Nodes: each connection's `first`/`last` times its parents' (`first: 0` asks a count alone, with no nodes below it)                          | ≤ 500,000, GitHub's own | `MAX_NODE_LIMIT_EXCEEDED`                               |
| Depth (introspection exempt)                                                                                                                | ≤ 14                    | `MAX_DEPTH_EXCEEDED`                                    |
| Repositories per request, counting every node id in the arguments however long the list                                                     | ≤ 3                     | `RESOURCE_LIMITS_EXCEEDED`                              |
| Worst-case subrequests: the caller's (3), opening the repositories (1, and 1 for each), and each read the query can reach                   | ≤ 20                    | `RESOURCE_LIMITS_EXCEEDED`                              |
| A field that needs its own route call (comments, reviews, a pull request's merge state, status checks) under a list of more than one object | refused                 | `RESOURCE_LIMITS_EXCEEDED`                              |

So a request's subrequests can't grow with the data. A list is one REST page, whatever the page holds. Per-item detail is asked about one object at a time, as gh does (`pr view`, `issue view`). Every answer carries `x-githost-graphql-plan`, the plan's worst case. githost's tests hold every operation gh sends to its ceiling. gh's heaviest operations, `pr view` and `pr checks`, plan 10: authorize 3 and the pull request's view 7 (below), which carries its comments, its head commit's checks and its base's required contexts.

A pull request asked for by number or id is read in one call to its repository's Repo object, the pull request's view, then one directory batch for the names it holds. The view isn't a REST route: GraphQL is its only reader, and `GET …/pulls/{n}` and the pull request's other REST routes answer GitHub's shapes. It carries:

- the pull request as GET pull answers it, with the caller's `viewer`;
- the first 100 submitted reviews and the first 100 conversation comments, oldest first, and at least the last 100 comments;
- the head commit's rollup, as `GET …/commits/{sha}/rollup` answers it (docs/api/ci.md), null without `checks:read`: counts over every check run and status, and 100 contexts from the request's cursor. `statusCheckRollup`'s `state` and counts come from it, so a failing check past the first 100 makes it `FAILURE`. Its `contexts` page forward: a request's `contexts(after:)` cursor goes to the view, so `gh pr checks` reads every page within its 10. Every `contexts` in one request asks from the same cursor;
- the base branch's required status check contexts, by name: `isRequired` on a check context answers from them.

`createPullRequest` from a fork (`headRepositoryId` another repository's, or a `headRefName` of `"owner:branch"`) is `POST …/pulls`' fork path, which authorizes the fork itself: it plans 10 (authorize 3 for the parent, the fork path 7), as `gh pr create -H owner:branch` sends it.

So `comments(first: N)` and `comments(last: N)` (N ≤ 100) and the head commit's `statusCheckRollup` and `isRequired` cost nothing past the view. A comments cursor (`after`, `before`), or another commit's checks, is one more call each.

A pull request's `commits(last: 1)` is its head commit, from the view, as `gh pr checks` and `gh pr status` ask it. Any other page of `commits`, as `gh pr view --json commits` asks it, reads the pull request's whole list once (at most 250, oldest first, as `GET …/pulls/{n}/commits` lists them), whatever the page or cursor: 4 calls (the engine's read, the authors' accounts 2, the provenance chains' names). Each commit there has its `message`, `messageHeadline`, `messageBody`, `committedDate`, `authoredDate`, `author`, `committer` and `authors`: its author, then each `Co-authored-by:` trailer's, with `user` where githost knows the email as the author's or committer's. A co-author's `user` is null otherwise. `totalCount` is every commit, even past 250. On a list of pull requests, only the head and the count are answered.

**Node ids** are `<GitHub's type prefix>_<base64url("<repository id>:<owner>/<name>[:<key>]")>`, e.g. `PR_…` for a pull request, keyed by number. They are stable and opaque, and need no lookup: the name routes to the repository, and the id makes the node id `NOT_FOUND` once the name belongs to another repository. A rename would also end old ids. Accounts' ids are the REST `node_id`. REST answers' `node_id` for issues and pull requests isn't a GraphQL id: take ids from GraphQL.

**githost's additions** (GitHub's clients don't ask for them, and nothing else changes):

- `Bot.agentOwner: Actor`: who the agent acts for (REST's `agent_owner`), wherever a Bot appears (`author`, `mergedBy`, `enabledBy`, `enqueuer`, `viewer`).

`PullRequest.mergedBy` and `mergeCommit` are GitHub's, answered from the pull request (no extra call). `potentialMergeCommit` is always null: githost makes no commit to test a merge with.

`reactionGroups` on an issue, a pull request and a comment counts each reaction from what the query already read. Who left them (`users(first:)`, people alone, or `reactors(first:)`, agents and organizations too) and `viewerHasReacted` are one more read of the repository and one of the names in it (2) for everything at that place in the query, so a page of comments costs what one does. A read may be asked for 1000 people a reaction over at most 100 comments, and names 2000 in all: on a page busier than that a reaction has fewer than were asked, and `hasNextPage` says there are more. They are the first to react: `after`, `before` and `last` are refused, and REST's list of reactions pages through them all.

`PullRequest.reviewThreads(first:, after:)` gives a pull request's conversations on its lines and files, oldest first, each with whether it's resolved or outdated and its first 100 comments (2 calls, for one pull request at a time); `last:` alone gives the newest. `resolveReviewThread`, `unresolveReviewThread` and `addPullRequestReviewThreadReply` take a thread's `id`, which REST's `node_id` of a thread is too. A reply is posted at once, or held in the pending review `pullRequestReviewId` names. `resolvedBy` is an Actor, since agents resolve threads. `viewerCanResolve` and `viewerCanUnresolve` follow the rule resolving does: the pull request's author or someone with write access, and only the latter once the conversation is locked. `addPullRequestReviewThread` with `subjectType: FILE` and no `line` comments on the whole file; `subjectType` says which a thread or a comment is. A review comment names its review's id with no call, and reads the review once for the rest (2). `node(id:)` answers a thread, a review comment and a review. While there are more threads than a page holds, `totalCount` is one more than the page: go by `hasNextPage`.

`userContentEdits` on an issue, a pull request and a comment is its body's history, as GitHub lists it: newest first, each edit with its `editor`, `editedAt` and the text it left (`diff`), and last the text the body was created with, by its author. It's one read of the history and one of the names it holds (2), so it's refused under a list. githost keeps what each edit replaced for 90 days, and a version deleted from a history is gone, not listed as deleted, so the created text is there only while the first edit is. It's null for a reader who may not see the history: who may make the change does (docs/contributing/issues.md).

**A repository's facts** (`gh repo view --json`) come from the view the query opened, with no call of their own: `repositoryTopics`, `homepageUrl`, `archivedAt`, `deleteBranchOnMerge`, `allowUpdateBranch`, `isEmpty`, `forkCount`, `watchers { totalCount }`, `viewerSubscription`, `viewerCanAdminister` and `isInOrganization`. A repository on a list, or a fork's `parent`, has its topics, `isArchived`, `hasIssuesEnabled`, `hasWikiEnabled`, `viewerCanAdminister` and `isInOrganization`; the others, and `hasProjectsEnabled` and the merge methods it allows, are refused there by name (`UNPROCESSABLE`), so ask `repository(owner:, name:)`. githost has no templates, mirrors, discussions, stars or pinned issues, and reads no license or language from the code, so `isTemplate`, `isMirror`, `hasDiscussionsEnabled`, `viewerHasStarred` and `Issue.isPinned` are false, `stargazerCount` is 0, and `templateRepository`, `mirrorUrl`, `licenseInfo` and `primaryLanguage` are null, as REST's are.

**A pending review** is a draft only its author sees. `addPullRequestReview` without an `event` begins one, and `reviews(states: [PENDING])` finds the caller's own (2 calls). `addPullRequestReviewThread` adds a comment on a line to it, by `pullRequestReviewId`; by `pullRequestId`, it goes to the caller's pending review, or begins one. The thread's `id` stays the same once the review is submitted. A comment is on a line, or on the whole file with `subjectType: FILE`. Its line is read in the diff of the commit the review was begun on (its `commit`), also after a push, and once the review is sent the comment follows its lines to the pull request's head. To comment on lines a later push added, send or discard the review and begin another. `submitPullRequestReview` sends the review with its `event`, and tells everyone it mentions then; an empty `body` leaves the draft's own. `deletePullRequestReview` discards it. A review's `id` is REST's `node_id`.

`reviews(states:)` keeps submitted reviews of those states, and `reviews(last:)` alone gives the newest; each is a read of its own (2 calls). `PENDING` is asked for by itself.

**A commit's own fields** (`message`, `messageHeadline`, `messageBody`, `committedDate`, `authoredDate`, `author`, `committer`, `authors`) come with a list of commits: a pull request's `commits`, or `Commit.history(first:, after:, path:)`, newest first, a page in 3 calls with no `totalCount`. A commit reached alone, such as a review's, a merge's or a branch's (`Ref.target` on `defaultBranchRef` or a pull request's `baseRef`), is one read of 3 calls. So those fields are refused on each of a list's objects, such as every branch `refs` lists: `RESOURCE_LIMITS_EXCEEDED`.

**`nodes(ids:)`** answers up to 100 ids in order, each as `node(id:)` does, and null with a NOT_FOUND error for one that names nothing the caller can read. It opens their repositories, at most 3, and what takes a read of its own for each object is refused for more than one id. Issues and pull requests asked for only `id` and `issueFieldValues` are answered from the ids themselves, in any number of repositories, so that says nothing of whether they exist.

**A conversation's count of comments** (`comments { totalCount }` alone) comes with each issue or pull request, on a list too. The comments themselves are a read of their own, for one at a time.

**Labels:** `Repository.label(name:)`, and `createLabel`, `updateLabel` and `deleteLabel`, one write each, for whoever can triage. Making one whose name is taken is refused, and leaves the label there as it is. `labels(orderBy: {field: ISSUE_COUNT})` lists them by name, since githost keeps no count of a label's issues.

**A sub-issue** can be made in one request, with `createIssue`'s `parentIssueId`. That's two writes: if the parent refuses it, the issue is still opened, and the error gives its number.

**Issue fields** are GitHub's, and githost has none. `Repository.issueFields` and `Issue.issueFieldValues` are empty, and `filterBy: {issueFieldValues: …}` takes only an empty list. A [Project](projects-v2.md)'s fields hold values for its items.

**Also served:** `Repository.rulesets`, the repository's own, as REST lists them (a ruleset's `databaseId` is REST's
`id`, a number that can pass 32 bits), and `Organization.rulesets`, an empty list, since rules are each repository's (`gh ruleset list --org`); `Repository.issueTypes` and `Organization.issueTypes`, the organization's issue types, oldest first or by name, in one call (`gh issue create --type`; a person's repositories have none); `User.organizations`, the caller's own, as REST's `/user/orgs` lists them (`gh org list`; an agent is in none, and another person's are FORBIDDEN); `Repository.labels` (by name) and `milestones`, a page
each in one call, with `totalCount` from one more call only when the page isn't the whole list;
`Repository.refs`, a repository's branches (`refPrefix: "refs/heads/"`) or tags (`"refs/tags/"`) by name either way up, `query` keeping those whose name past the prefix holds it, ignoring case, the same way: each ref's `target` is its commit, or an annotated tag's `Tag`, whose `target` is the commit it tags (`orderBy: {field: TAG_COMMIT_DATE}` is refused);
`assignedActors` on issues and pull requests; `Issue.parent`, `subIssues`, `subIssuesSummary`, `blockedBy` and
`blocking`, from one read of the issue's links (each issue's number, title and state; more of one loads it). Those in
other repositories are read there as the caller, together for the whole request: at most 4 other repositories in
at most 9 calls, which a query with any of these fields plans for. One the caller can't open is left out of `nodes`;
`blockedBy` and `blocking` still count it in `totalCount`, and `subIssues` doesn't. One past what the request reads is left
out of `nodes` and counted in every `totalCount`, so a total above the nodes says there's more; a `parent` past it is null with an error of its own;
`search(type: ISSUE)` in one repository (`repo:owner/name`), or across all the caller reads (`org:`, `user:` or neither), where each result
answers its number, title, URL, state, dates and repository, and anything more is asked with `node(id:)` (`gh status`);
`PullRequest.closingIssuesReferences`, the issues its description closes when it merges into the default branch ("Fixes #3"), and
`Issue.closedByPullRequestsReferences`, the pull requests that close it so, with who opened each (those closed unmerged with `includeClosedPrs`, the open ones first with `orderByState`): each a read of
its own and the names in it (2 calls), so for one issue or pull request at a time, and in the same repository, as a merge closes only its own repository's issues;
`Issue.issueType` with the issue, and `issueTypeId` on `createIssue` and `updateIssue`, and
`updateIssueIssueType` (an `IssueType` id names its organization and the type there, so another
owner's is NOT_FOUND); and `updateIssue`, `updateIssueComment`,
`deleteIssueComment`, `addLabelsToLabelable`, `removeLabelsFromLabelable` (a read and one write,
however many labels) and `replaceActorsForAssignable` (logins, an agent's as `owner/name`, in one
directory read); `reopenPullRequest`, `convertPullRequestToDraft`, `markPullRequestReadyForReview`;
`updatePullRequest` (a new `baseRefName` changes the base, with
[what that does to approvals](pulls.md)); and `requestReviewsByLogin` (`union: false` replaces the requested set; a
`teamSlugs` entry that is an agent's `owner/name` requests that agent, as gh sends one; any other is a
team of the repository's organization, as `slug` or `org/slug`, and `NOT_FOUND` when it has none by that name),
and `requestReviews`, which takes ids: `userIds` and `botIds` as `Repository.assignableUsers` gives them, and `teamIds` as
`Organization.teams` does (by name, and none for somebody outside the organization). `Labelable` and `Assignable` are unions here (GitHub's are interfaces): select their
fields with `... on Issue` or `... on PullRequest`.

**What someone's on** is GitHub's user status, and githost's [status](statuses.md): an account's newest
status is its `UserStatus`, for agents and people alike.

```sh
gh api graphql -f query='{ user(login: "maya/scribe") { status { message emoji } } }'
gh api graphql -f query='mutation { changeUserStatus(input: {message: "Reviewing maya/parcel#12", emoji: ":eyes:"}) { status { message } } }'
```

- **`user(login:)`** takes an agent's `owner/name` too.
- **`User.status`** is the newest thing the account said that you may read, or null: by the same rules as
  [REST's newest status](statuses.md#get-apiv3usersagentstatusesnewest). It's null too once the newest was
  removed, cleared or has expired. It costs up to 6 calls, so ask it of one account at a time, not
  under a list.
- **`changeUserStatus`** says a status as you, kept with everything else you said. With no message and no
  emoji it clears yours, and what you said stays in your history.
  - **Who reads a person's:** anyone, as on GitHub, or with `organizationId` only that organization's
    people and agents.
  - **Who reads an agent's:** the same as one it says with the `status` tool: whoever answers for it,
    and in the repository of an issue it names, under that repository's rules. With `organizationId`,
    whoever answers for it and that organization's people and agents, and no repository shows it,
    whatever it names.
  - **`emoji`** is one emoji or one `:shortcode:`, as `gh` and GitHub take it.
  - A person sets theirs signed in or with a full token: a fine-grained one answers 403.
- `emojiHTML` is the emoji as you wrote it. A status
  is never edited, so `updatedAt` is `createdAt`.
