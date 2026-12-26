// What each GraphQL field costs in subrequests, for the static plan (graphql-plan.ts) and the
// resolvers (graphql-resolvers.ts), which must agree: a resolver loads only what its field names
// here.
//
// A *source* is one read or write of graphql-data.ts: a Domain call on the caller's seal, and the
// directory batch that names the people (and a pull's head fork) in its answer. Its cost is its
// worst case in subrequests. test/graphql.test.ts drives each operation through the service against
// the fakes and holds what it measures within its plan.
//
// An object carries *levels* of data from the field that made it (PROVIDES). A field that needs a
// level its object lacks (NEEDS) loads it with that level's source, once per object. A field that
// always makes its own call (CALLS) costs its source each time it is selected (per object and
// arguments). A repository's own fields cost nothing: every repository a request names is opened
// before execution (graphql-plan.ts openCost), its Repo's answer in hand.

/** One read or write of graphql-data.ts. */
interface GraphqlSource {
  readonly name: string;
  /** Worst-case subrequests. */
  readonly cost: number;
  /** What it calls, for the docs and the tests. */
  readonly calls: string;
}

const S = (name: string, cost: number, calls: string): GraphqlSource => ({
  name,
  cost,
  calls,
});

/**
 * A Commit's fields past its name (level `commitInfo`): a list of commits has them (a pull request's,
 * or `history`); a commit reached alone reads its own (commitLog).
 */
const COMMIT_INFO =
  "message messageHeadline messageBody committedDate authoredDate author committer authors";

/**
 * The most calls one request makes for its issues' links to other repositories, however many issues
 * and however deep (graphql-data.ts `elsewhere`).
 */
const LINKS_ELSEWHERE = 9;

/** The fields that show an issue's links, so read those in other repositories: `linksElsewhere`, once a request. */
const LINK_FIELDS: ReadonlySet<string> = new Set([
  "Issue.parent",
  "Issue.subIssues",
  "Issue.blockedBy",
  "Issue.blocking",
]);

const SOURCE_LIST: readonly GraphqlSource[] = [
  S("issue", 2, "Repo GET /issues/:n, names"),
  S(
    "pull",
    2,
    "Repo GET /pulls/:n/view (reviews, comments, head checks, required contexts), names",
  ),
  S(
    "issueList",
    2,
    "Repo GET /issues, names (the accounts a filter names come with the repositories' batch)",
  ),
  S("pullList", 2, "Repo GET /pulls, names and head forks"),
  S("comments", 2, "Repo GET /issues/:n/comments, names"),
  S(
    "issueFamily",
    1,
    "Repo GET /issues/:n/family: its parent, its sub-issues (at most 100) and its dependencies (at most 50 each way), each's number, title and state",
  ),
  S(
    "linksElsewhere",
    LINKS_ELSEWHERE,
    "for the whole request, the issues its links name in at most 4 other repositories: repo's merged readable by id, their names, and each one's Repo GET /issues?numbers= (or GET /issues/:n/sub-issue-of for a parent)",
  ),
  S(
    "changeBlockedBy",
    4,
    "Repo POST or DELETE /issues/:n/dependencies/blocked_by, names; for a blocker in another repository, its end's PUT …/dependencies-elsewhere, the blocked end's, and the first undone if the second refuses",
  ),
  S(
    "changeSubIssues",
    4,
    "Repo POST /issues/:n/sub_issues, DELETE …/sub_issue or PATCH …/sub_issues/priority, names; for a sub-issue in another repository, its end's PUT …/parent-elsewhere, the parent's POST …/sub-issues-elsewhere, and the first undone if the second refuses",
  ),
  S("commentsLast", 2, "Repo GET /issues/:n/comments?last=, names"),
  S("contentEdits", 2, "Repo GET /issues/versions, names"),
  S(
    "reactors",
    2,
    "Repo GET /issues/reactors (who reacted to an issue, or to a page of comments, and which are the caller's), names",
  ),
  S("reviewsPage", 2, "Repo GET /pulls/:n/reviews, names"),
  S("pendingReview", 2, "Repo GET /pulls/:n/reviews/pending, names"),
  S("reviewThreads", 2, "Repo GET /pulls/:n/threads, names"),
  S("reviewThread", 2, "Repo GET /pulls/:n/threads/:id, names"),
  S("review", 2, "Repo GET /pulls/:n/reviews/:id, names"),
  S("reviewComment", 2, "Repo GET /pulls/comments/:id, names"),
  S(
    "replyInThread",
    3,
    "the directory's accounts its text @mentions, Repo POST /pulls/:n/comments, names",
  ),
  // By the pull request, its pending review is looked for first, and begun where there's none.
  S(
    "addDraftThread",
    5,
    "Repo GET /pulls/:n/reviews/pending, POST /pulls/:n/reviews, GET /pulls/:n/reviews/pending, GET /pulls/comments/:id, names",
  ),
  S(
    "submitDraft",
    4,
    "Repo GET /pulls/:n/reviews/pending, the directory's accounts its text @mentions, Repo POST /pulls/:n/reviews/pending/events, names",
  ),
  S(
    "discardDraft",
    3,
    "Repo GET /pulls/:n/reviews/pending, DELETE /pulls/:n/reviews/pending, names",
  ),
  // Read before the write too, so an id that isn't that pull request's thread changes nothing.
  S(
    "resolveThread",
    4,
    "Repo GET /pulls/:n/threads/:id, PUT /pulls/comments/:id/resolution, GET /pulls/:n/threads/:id, names",
  ),
  S("checks", 1, "Repo GET /ci/commits/:oid/rollup"),
  S(
    "commitLog",
    3,
    "the engine's log of commits, a page from one commit or a branch's tip (rest listCommits without its chains' names: the code read, the authors' accounts 2)",
  ),
  S(
    "pullCommits",
    3,
    "the engine's compare of the pull's commits, every one in one page (rest listPullCommits without its chains' names: the code read, the authors' accounts 2)",
  ),
  S(
    "pullFiles",
    1,
    "the engine's diff of the pull's files, a page (rest listPullFiles)",
  ),
  S("mergeQueue", 2, "Repo GET /merge-queue?branch=, names"),
  S(
    "search",
    1,
    "repo's merged reviews, narrowed by the query: one read a search",
  ),
  S(
    "searchLinked",
    1,
    "Repo GET /issues/:n/dependencies/:side, what blocked-by: or blocking: names: one a qualifier",
  ),
  S(
    "searchPulls",
    1,
    "Repo GET /pulls?numbers=, the pull requests every search in the request found there",
  ),
  S(
    "searchIssues",
    1,
    "Repo GET /issues?numbers=, the issues every search in the request found there",
  ),
  S(
    "searchNames",
    1,
    "the directory's names for what the request's searches found",
  ),
  S(
    "searchRepos",
    2,
    "the repositories a search across them found: repo's merged readable by id on the caller's seal, the directory's names",
  ),
  S("forkRepo", 1, "a fork head's Repo GET / on the caller's seal"),
  S(
    "forkHeads",
    2,
    "repo's merged readable by id on the caller's seal and the directory's names, for a page's fork heads, read together",
  ),
  S(
    "repoParent",
    2,
    "repo's merged readable by id on the caller's seal, the directory's names",
  ),
  S(
    "projectItemRepos",
    2,
    "repo's merged readable by id on the caller's seal and the directory's names, for every Project item's repository the request asks more than its names of, read together",
  ),
  S(
    "refList",
    2,
    "Repo GET /refs (a page of branches or tags by name, those holding `query`), and the same with count=1 for the total when the page alone doesn't give it",
  ),
  S(
    "labelList",
    2,
    "Repo GET /labels (a page by name or by when made), and its picker GET /labels?q= for the total when the page alone doesn't give it, or for the labels `query` finds, with their count",
  ),
  S("label", 1, "Repo GET /labels/:name"),
  S("saveLabel", 1, "Repo PUT /labels/:name"),
  S("deleteLabel", 1, "Repo DELETE /labels/:name"),
  S(
    "assignableUsers",
    3,
    "rest listCollaborators: the directory's row, the owner's Tenant GET /reach/people (a page), the page's names",
  ),
  S(
    "milestoneList",
    2,
    "Repo GET /milestones (a page), and its picker GET /milestones?q= for the total when the page alone doesn't give it",
  ),
  S(
    "issueClosing",
    2,
    "Repo GET /issues/:n/closing: what a pull request's description closes, or the pull requests that close an issue, and those pull requests' authors' names",
  ),
  S(
    "ownOrgs",
    2,
    "the caller's home Tenant GET /views/sources, the directory's accounts by id",
  ),
  S(
    "teamList",
    1,
    "the organization's Tenant GET /reach/teams, a page by slug",
  ),
  S(
    "askedTeams",
    1,
    "for the whole request, an organization's Tenant POST /reach/teams/which: the names of the teams its pull requests ask a review of",
  ),
  S("issueTypeList", 1, "the owner's Tenant GET /issue-types, at most 25"),
  S("rulesetList", 1, "Repo GET /rules, every protected pattern's rule"),
  S(
    "releaseList",
    1,
    "Repo GET /releases (a page, newest first, and which is the latest)",
  ),
  S("release", 1, "Repo GET /releases/tags/:tag, or /releases/latest"),
  // Mutations.
  S(
    "createRepository",
    7,
    "rest createUserRepo (or createOwnedRepo for an organization's ownerId: its directory row first): the most either makes, a first commit included, though this field asks for none",
  ),
  S(
    "cloneTemplateRepository",
    4,
    "rest cloneTemplateRepo: an organization's directory row, repo's POST /repos, the directory's new row, the Repo's GET /",
  ),
  S(
    "createIssue",
    3,
    "the directory's accounts its text @mentions, Repo POST /issues, names",
  ),
  S(
    "addComment",
    3,
    "the directory's accounts its text @mentions, Repo POST /issues/:n/comments, names",
  ),
  S("closeIssue", 2, "Repo PATCH /issues/:n, names"),
  S("reopenIssue", 2, "Repo PATCH /issues/:n, names"),
  S("closePullRequest", 2, "Repo PATCH /pulls/:n, names"),
  S(
    "updateIssue",
    3,
    "the directory's accounts its text @mentions, Repo PATCH /issues/:n, names",
  ),
  S(
    "updateIssueComment",
    3,
    "the directory's accounts its text @mentions, Repo PATCH /issues/comments/:id, names",
  ),
  S("deleteIssueComment", 1, "Repo DELETE /issues/comments/:id"),
  S("deleteIssue", 1, "Repo DELETE /issues/:n"),
  S("addLabelsToLabelable", 2, "Repo POST /issues/:n/labels, names"),
  S(
    "lockLockable",
    3,
    "Repo PUT or DELETE /issues/:n/lock, GET /issues/:n, names",
  ),
  // Read, then replace: one PATCH whatever the number of labels removed.
  S(
    "removeLabelsFromLabelable",
    4,
    "Repo GET /issues/:n and its names, then PATCH /issues/:n (the labels left) and its names",
  ),
  S("reopenPullRequest", 2, "Repo PATCH /pulls/:n, names"),
  S("convertPullRequestToDraft", 2, "Repo PATCH /pulls/:n, names"),
  S("markPullRequestReadyForReview", 2, "Repo PATCH /pulls/:n, names"),
  // Each part only when its fields are given; one names batch for the answer.
  S(
    "updatePullRequest",
    4,
    "the directory's accounts a new body @mentions, Repo PATCH /pulls/:n (baseRefName, state, maintainerCanModify; GET with nothing to write), PATCH /issues/:n (title, body, labels, assignees, milestone), names",
  ),
  // union: false replaces the requested set: read it, withdraw what goes, request what's new.
  S(
    "requestReviews",
    5,
    "the org's Tenant for its teams, Repo GET /pulls/:n, DELETE and POST /pulls/:n/requested_reviewers, names",
  ),
  S(
    "requestReviewsByLogin",
    6,
    "the directory's accounts the logins name, the org's Tenant for its teams, Repo GET /pulls/:n, DELETE and POST /pulls/:n/requested_reviewers, names",
  ),
  S(
    "replaceActorsForAssignable",
    3,
    "the directory's accounts actorLogins name, Repo PATCH /issues/:n, names",
  ),
  // A fork's head included: its row and tip (rest openStoredPull's BOUNDS).
  S(
    "createPullRequest",
    4,
    "rest openStoredPull: the directory, a fork's row and tip, Repo POST /pulls",
  ),
  S(
    "addPullRequestReview",
    3,
    "the directory's accounts its text @mentions, Repo POST /pulls/:n/reviews, names",
  ),
  S("mergePullRequest", 1, "Repo PUT /pulls/:n/merge"),
  S(
    "updatePullRequestBranch",
    2,
    "Repo PUT /pulls/:n/update-branch, and for a head in a fork the fork's POST /forks/update-branch",
  ),
  S(
    "compare",
    1,
    "the engine's compare of two branches (rest compareBranches)",
  ),
  S("enablePullRequestAutoMerge", 1, "Repo PUT /pulls/:n/auto-merge"),
  S("disablePullRequestAutoMerge", 1, "Repo DELETE /pulls/:n/auto-merge"),
  S("enqueuePullRequest", 2, "Repo PUT /pulls/:n/queue, names"),
  S("dequeuePullRequest", 1, "Repo DELETE /pulls/:n/queue"),
  // Projects (graphql-projects.ts): each Project's object `p<id>` on the caller's seal.
  S("account", 1, "the directory's account by login"),
  S(
    "userStatus",
    6,
    "an agent's home from the directory, its Tenant's GET /statuses/newest, and at most 4 repositories' copies (said/) that leaves to ask",
  ),
  S("statusOrganization", 1, "the directory's account by id"),
  S(
    "changeUserStatus",
    7,
    "the repositories its words name as the viewer reads them, its home's PUT /user-status (or DELETE, to clear), and the copies, at most 5",
  ),
  S(
    "ownerRepos",
    1,
    "the owner's Tenant GET /directory/repos: a page of its own repositories the caller reaches, with the owner's count",
  ),
  S(
    "projectByNumber",
    2,
    "the directory's Project by owner and number, the Project's GET / (it, the caller's role, its counts and fields)",
  ),
  S(
    "projectList",
    2,
    "the directory's page of Projects (each row with its counts), the owner's Tenant for whether the caller sees private ones",
  ),
  S("projectView", 1, "the Project's GET /"),
  S("projectFields", 1, "the Project's GET /fields"),
  S(
    "projectViews",
    1,
    "the Project's GET /views (every view, with its fields)",
  ),
  S(
    "projectWorkflows",
    1,
    "the Project's GET /workflows (every workflow, with its fields)",
  ),
  S(
    "projectStatusUpdates",
    1,
    "the Project's GET /status-updates (a page, newest first, with the total)",
  ),
  S(
    "copyProjectV2",
    2,
    "the directory's owner by id, the Project's POST /copy",
  ),
  S(
    "issueProjectItems",
    3,
    "Repo GET /project-items/:n (the Projects it's an item of, a page, each item's id and Status), the directory's rows for those Projects, and the repository owner's Tenant for whether the caller sees its private ones (asked only when the page holds one)",
  ),
  S(
    "projectItems",
    1,
    "the Project's GET /items (a page, each item with its issue's copied facts)",
  ),
  S(
    "projectItemTexts",
    1,
    "the Project's GET /items/texts (what a page's issues and pull requests say now, read together)",
  ),
  S(
    "projectNode",
    1,
    "the Project's GET /, or one part's (an item, a field, a view, its workflows, a status update)",
  ),
  S(
    "createProjectV2",
    3,
    "the directory's owner by id, the owner's Tenant POST /projects, the Project's PUT /links when a repository is named",
  ),
  S(
    "projectCollaborators",
    2,
    "the directory's accounts the collaborators name (1), the Project's PUT /collaborators (1)",
  ),
  S(
    "projectWrite",
    1,
    "the Project's one write (a field, an item, its values, a draft, a link, its template mark)",
  ),
];

const SOURCE: ReadonlyMap<string, GraphqlSource> = new Map(
  SOURCE_LIST.map((s) => [s.name, s]),
);

/**
 * Levels: `issue` (an issue's or a pull's issue part), `pullBase` (a pull as a list or a write
 * gives it), `pull` (its view), `mergeQueue`. Each loads with one source.
 */
const LEVEL_SOURCE: ReadonlyMap<string, string> = new Map([
  ["issue", "issue"],
  ["family", "issueFamily"],
  ["pullBase", "pull"],
  ["pull", "pull"],
  ["mergeQueue", "mergeQueue"],
  ["repoView", "forkRepo"],
  ["projectView", "projectView"],
  ["projectVal", "projectView"],
  ["projectFields", "projectFields"],
  // An item an issue's `projectItems` names: only by opening its Project, so never under a list.
  ["projectItem", "projectNode"],
  // A pull request's head commit's message, dates and authors: its pull's list of commits.
  ["commitInfo", "pullCommits"],
  ["reviewVal", "review"],
]);

/**
 * A fork head's Repository fields the directory's names can't answer: its own Repo `GET /` gives
 * them (the `forkRepo` source). Every other Repository is opened before execution, so these are
 * free there; graphql-resolvers.ts reads the fork's view exactly when one of them is selected.
 */
/**
 * What a Project item's repository answers from the facts the item copied. Asked for anything else,
 * the repository is read, every item's in the request together (`projectItemRepos`, under the
 * `itemRepo` level).
 */
const ITEM_REPO_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "databaseId",
  "name",
  "nameWithOwner",
  "url",
]);

/** Where a Repository is a Project item's: the item's content, or its Repository field's value. */
const ITEM_REPO_PARENTS: ReadonlySet<string> = new Set([
  "Issue.repository",
  "PullRequest.repository",
  "ProjectV2ItemFieldRepositoryValue.repository",
]);

const FORK_VIEW_FIELDS: ReadonlySet<string> = new Set(
  "isPrivate visibility isArchived isTemplate hasIssuesEnabled hasWikiEnabled hasProjectsEnabled mergeCommitAllowed rebaseMergeAllowed squashMergeAllowed viewerPermission description defaultBranchRef updatedAt pushedAt viewerCanAdminister repositoryTopics archivedAt deleteBranchOnMerge allowUpdateBranch homepageUrl isEmpty forkCount watchers viewerSubscription".split(
    " ",
  ),
);

const fields = (
  type: string,
  names: string,
  value: string,
): [string, string][] =>
  names
    .split(/\s+/)
    .filter((n) => n !== "")
    .map((n) => [type + "." + n, value]);

const SHARED =
  "databaseId fullDatabaseId title body lastEditedAt editor state closed closedAt createdAt updatedAt author authorAssociation locked milestone assignees assignedActors labels reactionGroups viewerDidAuthor";

/** What a Project reached on its own carries: its GET / answer (it, the role, counts and fields). */
const PROJECT_WHOLE: readonly string[] = [
  "projectView",
  "projectVal",
  "projectFields",
  "projectCounts",
];

/** The level a field needs from its object (absent: free with the object). */
const NEEDS: ReadonlyMap<string, string> = new Map([
  ...fields(
    "Issue",
    SHARED +
      " stateReason comments issueType issueDependenciesSummary userContentEdits",
    "issue",
  ),
  ...fields(
    "Issue",
    "parent subIssues subIssuesSummary blockedBy blocking",
    "family",
  ),
  ...fields("PullRequest", SHARED + " comments userContentEdits", "issue"),
  ...fields(
    "PullRequest",
    "merged mergedAt mergedBy mergeCommit isDraft maintainerCanModify baseRef baseRefName headRefName headRefOid baseRefOid isCrossRepository headRepository headRepositoryOwner mergeable additions deletions changedFiles reviewRequests",
    "pullBase",
  ),
  ...fields(
    "PullRequest",
    "autoMergeRequest isInMergeQueue isMergeQueueEnabled mergeQueue mergeQueueEntry commits reviews latestReviews reviewDecision mergeStateStatus baseRef",
    "pull",
  ),
  ...fields("MergeQueue", "configuration entries", "mergeQueue"),
  ...fields("Repository", [...FORK_VIEW_FIELDS].join(" "), "repoView"),
  // A Project as a list shows it (its directory row) has its facts and counts; the rest is its own.
  ...fields("ProjectV2", "closedAt creator", "projectVal"),
  ...fields(
    "ProjectV2",
    "viewerCanUpdate viewerCanClose viewerCanReopen",
    "projectView",
  ),
  ...fields("ProjectV2", "fields field", "projectFields"),
  // An item as an issue's `projectItems` gives it has its id, its Project's directory row and its
  // Status (graphql-plan.ts answers `fieldValueByName(name: "Status")` from it); the rest is its
  // Project's (LEVEL_WITHIN: only on such an item).
  ...fields(
    "ProjectV2Item",
    "createdAt updatedAt creator content type isArchived fieldValues fieldValueByName",
    "projectItem",
  ),
  // A commit's message, dates and authors: a pull request's list of commits has them
  // (graphql-plan.ts COMMIT_LIST); its head commit, from its view, reads that list.
  ...fields("Commit", COMMIT_INFO, "commitInfo"),
  // A review comment knows its review's id alone.
  ...fields(
    "PullRequestReview",
    "author authorAssociation body state submittedAt createdAt commit url",
    "reviewVal",
  ),
]);

/** A level needed only on objects carrying a marker: a Repository's view, only on a fork head. */
const LEVEL_WITHIN: ReadonlyMap<string, string> = new Map([
  ["repoView", "forkHead"],
  ["commitInfo", "prHead"],
  ["projectItem", "projectMembership"],
  ["reviewVal", "reviewRef"],
]);

/** Levels a field's object(s) carry. */
const PROVIDES: ReadonlyMap<string, readonly string[]> = new Map([
  ["PullRequest.headRepository", ["forkHead"]],
  ["Repository.issue", ["issue"]],
  ["Repository.releases", ["releaseList"]],
  ["Repository.latestRelease", ["releaseList"]],
  ["Repository.issueOrPullRequest", ["issue"]],
  ["Repository.pullRequest", ["issue", "pullBase", "pull", "prView"]],
  ["Repository.issues", ["issue"]],
  ["Repository.pullRequests", ["issue", "pullBase", "status"]],
  ["Query.search", ["issue", "pullBase", "status"]],
  ["PullRequest.baseRef", ["baseRule"]],
  ["Repository.refs", ["refPoint"]],
  ["Commit.history", ["commitInfo"]],
  // A parent and sub-issues come as links show them (issueFamily): number, title and state.
  ["Issue.parent", ["issueHead"]],
  ["Issue.subIssues", ["issueHead"]],
  // So do the issues at the other end of its dependencies (issueFamily).
  ["Issue.blockedBy", ["issueHead"]],
  ["Issue.blocking", ["issueHead"]],
  // And those a pull request closes, and the pull requests that close one (issueClosing).
  ["PullRequest.closingIssuesReferences", ["issueHead"]],
  ["Issue.closedByPullRequestsReferences", ["linkedPull", "closingPull"]],
  ["PullRequest.commits", ["prHead"]],
  // A thread's comments come together, with the one its replies answer.
  ["PullRequestReviewThread.comments", ["inThread"]],
  ["PullRequestReviewComment.pullRequestReview", ["reviewRef"]],
  ["CreateIssuePayload.issue", ["issue"]],
  ["CloseIssuePayload.issue", ["issue"]],
  ["ReopenIssuePayload.issue", ["issue"]],
  ["UpdateIssuePayload.issue", ["issue"]],
  ["UpdateIssueIssueTypePayload.issue", ["issue"]],
  ["AddBlockedByPayload.issue", ["issue"]],
  ["RemoveBlockedByPayload.issue", ["issue"]],
  ["AddSubIssuePayload.issue", ["issue"]],
  ["RemoveSubIssuePayload.issue", ["issue"]],
  ["ReprioritizeSubIssuePayload.issue", ["issue"]],
  ["AddLabelsToLabelablePayload.labelable", ["issue"]],
  ["RemoveLabelsFromLabelablePayload.labelable", ["issue"]],
  ["ReplaceActorsForAssignablePayload.assignable", ["issue"]],
  ["ReopenPullRequestPayload.pullRequest", ["issue", "pullBase"]],
  ["ConvertPullRequestToDraftPayload.pullRequest", ["issue", "pullBase"]],
  ["MarkPullRequestReadyForReviewPayload.pullRequest", ["issue", "pullBase"]],
  ["UpdatePullRequestPayload.pullRequest", ["issue"]],
  ["RequestReviewsByLoginPayload.pullRequest", ["issue", "pullBase"]],
  ["ClosePullRequestPayload.pullRequest", ["issue", "pullBase"]],
  ["MergeQueueEntry.pullRequest", []],
  // Projects: what each way of reaching one carries.
  ["User.projectV2", PROJECT_WHOLE],
  ["Organization.projectV2", PROJECT_WHOLE],
  ["Query.node", PROJECT_WHOLE],
  ["Query.nodes", PROJECT_WHOLE],
  ["User.projectsV2", ["projectCounts"]],
  ["Organization.projectsV2", ["projectCounts"]],
  ["Repository.projectsV2", ["projectCounts"]],
  ["CreateProjectV2Payload.projectV2", ["projectVal", "projectCounts"]],
  ["UpdateProjectV2Payload.projectV2", ["projectVal"]],
  ["DeleteProjectV2Payload.projectV2", PROJECT_WHOLE],
  ["CopyProjectV2Payload.projectV2", ["projectVal"]],
  ["MarkProjectV2AsTemplatePayload.projectV2", ["projectVal"]],
  ["UnmarkProjectV2AsTemplatePayload.projectV2", ["projectVal"]],
  ["ProjectV2Workflow.project", ["projectVal", "projectFields"]],
  // A status update comes alone, so its Project is a read of its own (CALLS).
  ["ProjectV2StatusUpdate.project", PROJECT_WHOLE],
  ["DeleteProjectV2StatusUpdatePayload.projectV2", PROJECT_WHOLE],
  ["ProjectV2Item.project", ["projectVal", "projectFields"]],
  ["ProjectV2View.project", ["projectVal", "projectFields"]],
  ["ProjectV2Field.project", ["projectVal", "projectFields"]],
  ["ProjectV2SingleSelectField.project", ["projectVal", "projectFields"]],
  ["ProjectV2MultiSelectField.project", ["projectVal", "projectFields"]],
  ["ProjectV2IterationField.project", ["projectVal", "projectFields"]],
  // An item's issue or pull request is the facts it copied, what a board shows, with no read; its
  // body isn't among them (PAGE_CALLS).
  ["ProjectV2Item.content", ["issue", "itemContent"]],
  // A Linked pull requests value: each pull's number, title and state as its Repo last told them.
  ["ProjectV2ItemFieldPullRequestValue.pullRequests", ["linkedPull"]],
  // The Projects an issue is an item of, as its Repo keeps them (issueProjectItems).
  ["Issue.projectItems", ["projectMembership"]],
  ["PullRequest.projectItems", ["projectMembership"]],
  ["Query.resource", ["issue"]],
]);

/**
 * Fields read for a whole page of objects in one call, so they may be asked under a list: the level
 * that marks such an object, and the call.
 */
const PAGE_CALLS: ReadonlyMap<
  string,
  { readonly on: string; readonly source: string }
> = new Map([
  ["Issue.body", { on: "itemContent", source: "projectItemTexts" }],
  ["PullRequest.body", { on: "itemContent", source: "projectItemTexts" }],
]);

/** Fields that make their own call each time (per object and arguments). */
const CALLS: ReadonlyMap<string, string> = new Map([
  ["Repository.parent", "repoParent"],
  ["Repository.issue", "issue"],
  ["Repository.issueOrPullRequest", "issue"],
  ["Repository.pullRequest", "pull"],
  ["Repository.issues", "issueList"],
  ["Repository.pullRequests", "pullList"],
  ["Repository.labels", "labelList"],
  ["Repository.label", "label"],
  ["Repository.refs", "refList"],
  ["Repository.assignableUsers", "assignableUsers"],
  ["Repository.milestones", "milestoneList"],
  ["Repository.rulesets", "rulesetList"],
  ["Repository.issueTypes", "issueTypeList"],
  ["Organization.issueTypes", "issueTypeList"],
  ["Organization.teams", "teamList"],
  ["Repository.releases", "releaseList"],
  ["Repository.release", "release"],
  ["Repository.latestRelease", "release"],
  // Whether a release is the latest: a list says which; one release alone asks.
  ["Release.isLatest", "release"],
  ["Issue.comments", "comments"],
  ["Issue.closedByPullRequestsReferences", "issueClosing"],
  ["PullRequest.closingIssuesReferences", "issueClosing"],
  ["PullRequest.comments", "comments"],
  // A body's edits: its history, one read per body, so never under a list.
  ["Issue.userContentEdits", "contentEdits"],
  ["PullRequest.userContentEdits", "contentEdits"],
  ["IssueComment.userContentEdits", "contentEdits"],
  ["Commit.statusCheckRollup", "checks"],
  ["PullRequest.files", "pullFiles"],
  ["PullRequest.reviewThreads", "reviewThreads"],
  ["PullRequestReviewComment.replyTo", "reviewComment"],
  ["Mutation.addPullRequestReviewThreadReply", "replyInThread"],
  ["Mutation.addPullRequestReviewThread", "addDraftThread"],
  ["Mutation.submitPullRequestReview", "submitDraft"],
  ["Mutation.deletePullRequestReview", "discardDraft"],
  ["Mutation.resolveReviewThread", "resolveThread"],
  ["Mutation.unresolveReviewThread", "resolveThread"],
  ["Mutation.createRepository", "createRepository"],
  ["Mutation.cloneTemplateRepository", "cloneTemplateRepository"],
  ["Mutation.createIssue", "createIssue"],
  ["Mutation.addComment", "addComment"],
  ["Mutation.closeIssue", "closeIssue"],
  ["Mutation.reopenIssue", "reopenIssue"],
  ["Mutation.closePullRequest", "closePullRequest"],
  ["Mutation.updateIssue", "updateIssue"],
  ["Mutation.updateIssueIssueType", "updateIssue"],
  ["Mutation.addBlockedBy", "changeBlockedBy"],
  ["Mutation.removeBlockedBy", "changeBlockedBy"],
  ["Mutation.addSubIssue", "changeSubIssues"],
  ["Mutation.removeSubIssue", "changeSubIssues"],
  ["Mutation.reprioritizeSubIssue", "changeSubIssues"],
  ["Mutation.updateIssueComment", "updateIssueComment"],
  ["Mutation.deleteIssueComment", "deleteIssueComment"],
  ["Mutation.deleteIssue", "deleteIssue"],
  ["Mutation.addLabelsToLabelable", "addLabelsToLabelable"],
  ["Mutation.createLabel", "saveLabel"],
  ["Mutation.updateLabel", "saveLabel"],
  ["Mutation.deleteLabel", "deleteLabel"],
  ["Mutation.lockLockable", "lockLockable"],
  ["Mutation.unlockLockable", "lockLockable"],
  ["Mutation.removeLabelsFromLabelable", "removeLabelsFromLabelable"],
  ["Mutation.replaceActorsForAssignable", "replaceActorsForAssignable"],
  ["Mutation.reopenPullRequest", "reopenPullRequest"],
  ["Mutation.convertPullRequestToDraft", "convertPullRequestToDraft"],
  ["Mutation.markPullRequestReadyForReview", "markPullRequestReadyForReview"],
  ["Mutation.updatePullRequest", "updatePullRequest"],
  ["Mutation.requestReviews", "requestReviews"],
  ["Mutation.requestReviewsByLogin", "requestReviewsByLogin"],
  ["Mutation.createPullRequest", "createPullRequest"],
  ["Mutation.addPullRequestReview", "addPullRequestReview"],
  ["Mutation.mergePullRequest", "mergePullRequest"],
  ["Mutation.updatePullRequestBranch", "updatePullRequestBranch"],
  ["Ref.compare", "compare"],
  // Where `refs` lists it, its target is in the list (refPoint).
  ["Ref.target", "commitLog"],
  ["Commit.history", "commitLog"],
  ["Mutation.enablePullRequestAutoMerge", "enablePullRequestAutoMerge"],
  ["Mutation.disablePullRequestAutoMerge", "disablePullRequestAutoMerge"],
  ["Mutation.enqueuePullRequest", "enqueuePullRequest"],
  ["Mutation.dequeuePullRequest", "dequeuePullRequest"],
  ["Query.user", "account"],
  ["User.status", "userStatus"],
  ["UserStatus.organization", "statusOrganization"],
  ["Mutation.changeUserStatus", "changeUserStatus"],
  ["Query.repositoryOwner", "account"],
  ["User.repositories", "ownerRepos"],
  ["User.organizations", "ownOrgs"],
  ["Organization.repositories", "ownerRepos"],
  ["Query.organization", "account"],
  ["Query.resource", "issue"],
  ["User.projectV2", "projectByNumber"],
  ["Organization.projectV2", "projectByNumber"],
  ["User.projectsV2", "projectList"],
  ["Organization.projectsV2", "projectList"],
  ["Repository.projectsV2", "projectList"],
  ["ProjectV2.items", "projectItems"],
  ["ProjectV2.views", "projectViews"],
  ["ProjectV2.view", "projectViews"],
  ["ProjectV2.workflows", "projectWorkflows"],
  ["ProjectV2.workflow", "projectWorkflows"],
  ["ProjectV2.statusUpdates", "projectStatusUpdates"],
  ["ProjectV2StatusUpdate.project", "projectView"],
  ["DeleteProjectV2StatusUpdatePayload.projectV2", "projectView"],
  ["UpdateProjectV2ItemPositionPayload.items", "projectItems"],
  ["Issue.projectItems", "issueProjectItems"],
  ["PullRequest.projectItems", "issueProjectItems"],
  ["Mutation.createProjectV2", "createProjectV2"],
  ["Mutation.copyProjectV2", "copyProjectV2"],
  ["Mutation.updateProjectV2Collaborators", "projectCollaborators"],
  ...[
    "updateProjectV2",
    "deleteProjectV2",
    "markProjectV2AsTemplate",
    "unmarkProjectV2AsTemplate",
    "convertProjectV2DraftIssueItemToIssue",
    "createProjectV2Field",
    "updateProjectV2Field",
    "deleteProjectV2Field",
    "createProjectV2View",
    "updateProjectV2View",
    "deleteProjectV2View",
    "createProjectV2StatusUpdate",
    "updateProjectV2StatusUpdate",
    "deleteProjectV2StatusUpdate",
    "updateProjectV2ViewPosition",
    "addProjectV2ItemById",
    "addProjectV2DraftIssue",
    "updateProjectV2DraftIssue",
    "updateProjectV2ItemFieldValue",
    "clearProjectV2ItemFieldValue",
    "updateProjectV2ItemPosition",
    "deleteProjectV2Item",
    "archiveProjectV2Item",
    "unarchiveProjectV2Item",
    "linkProjectV2ToRepository",
    "unlinkProjectV2FromRepository",
  ].map((m): [string, string] => ["Mutation." + m, "projectWrite"]),
]);

/**
 * Connections a count alone answers (`first: 0`, as gh asks a list's totals) when their object
 * carries the level: a Project's items and fields, from its counts.
 */
const ZERO_FREE: ReadonlyMap<string, string> = new Map([
  ["ProjectV2.items", "projectCounts"],
  ["ProjectV2.fields", "projectCounts"],
]);

/**
 * Fields a level answers in place of the one NEEDS names: an issue reached as a parent or a
 * sub-issue (`issueHead`) has its title and state from issueFamily, and loads `issue` only for more.
 */
const NEEDED_UNLESS: ReadonlyMap<string, string> = new Map([
  ...fields("Issue", "title state closed stateReason", "issueHead"),
  // A Project item's repository is read whole with every other item's (projectItemRepos).
  ...fields("Repository", [...FORK_VIEW_FIELDS].join(" "), "itemRepo"),
  // An issue's linked pull requests (a Project item's, and those that close it) are what the link
  // says of them (linkedPull).
  ...fields("PullRequest", "title state closed merged isDraft", "linkedPull"),
  // One that closes an issue says who opened it too.
  ...fields("PullRequest", "author", "closingPull"),
]);

/** What a search across repositories has of each it finds (`found`): anything more is its own read. */
const FOUND_FIELDS: ReadonlySet<string> = new Set([
  ..."title state closed closedAt createdAt updatedAt"
    .split(" ")
    .flatMap((f) => ["Issue." + f, "PullRequest." + f]),
  "PullRequest.merged",
  "PullRequest.mergedAt",
  "PullRequest.isDraft",
]);

/**
 * What `gh pr status` asks of each pull in a list: the list's own read answers them all at once
 * (`status=true`), where one pull reads its view (`pull`). Only on a list of more than one that
 * carries `status` (graphql-plan.ts pullStatus).
 */
const STATUS_FIELDS: ReadonlySet<string> = new Set(
  "autoMergeRequest commits latestReviews reviewDecision mergeStateStatus baseRef"
    .split(" ")
    .map((f) => "PullRequest." + f),
);

/**
 * Fields whose call a level makes unneeded: a pull asked for by number or id has its first and last
 * comments in its view (past them, with a cursor: CALLS_AFTER); a pull's head commit
 * (`commits(last: 1)`, the only commit PullRequest.commits gives) has its checks in it.
 */
const FREE_WITH: ReadonlyMap<string, string> = new Map([
  ["Release.isLatest", "releaseList"],
  ["PullRequest.comments", "prView"],
  ["Commit.statusCheckRollup", "prHead"],
  ["Ref.target", "refPoint"],
  ["PullRequestReviewComment.replyTo", "inThread"],
]);

/** Fields that make a call of their own only when given a cursor (past what their level carries). */
const CALLS_AFTER: ReadonlyMap<string, string> = new Map([
  ["PullRequest.reviews", "reviewsPage"],
  ["PullRequest.comments", "comments"],
]);

/**
 * Fields that call another source when asked for the last items with no cursor: a conversation's
 * last comments (`comments(last: n)`) are a read of their own.
 */
const CALLS_LAST: ReadonlyMap<string, string> = new Map([
  ["Issue.comments", "commentsLast"],
  ["PullRequest.comments", "commentsLast"],
]);

/**
 * Levels every descendant keeps (a head commit's rollup, its contexts; a listed one's counts alone;
 * a pull's listed commits' messages and authors).
 */
const STICKY: readonly string[] = ["prHead", "countsOnly", "commitInfo"];

/** Levels a level brings along (loading `pull` gives `issue` and `pullBase` too). */
const LEVEL_IMPLIES: ReadonlyMap<string, readonly string[]> = new Map([
  ["pull", ["issue", "pullBase", "pull"]],
  ["pullBase", ["issue", "pullBase", "pull"]],
  ["issue", ["issue"]],
  ["mergeQueue", ["mergeQueue"]],
  ["repoView", ["repoView"]],
  ["projectView", PROJECT_WHOLE],
  ["projectVal", PROJECT_WHOLE],
  ["projectFields", ["projectFields"]],
  ["reviewVal", ["reviewVal"]],
]);

/** A source by name: the table defines every one CALLS and the levels name, so a missing one is a bug. */
function sourceOf(name: string): GraphqlSource {
  const s = SOURCE.get(name);
  if (s === undefined) throw new Error("graphql-sources has no source " + name);
  return s;
}

/** The source that loads `level` on an object of `type` (a pull request loads every level from its view). */
function levelSource(type: string, level: string): GraphqlSource | undefined {
  const name = type === "PullRequest" ? "pull" : LEVEL_SOURCE.get(level);
  return name === undefined ? undefined : sourceOf(name);
}

export type { GraphqlSource };
export {
  CALLS,
  COMMIT_INFO,
  CALLS_AFTER,
  CALLS_LAST,
  FORK_VIEW_FIELDS,
  ITEM_REPO_FIELDS,
  FOUND_FIELDS,
  ITEM_REPO_PARENTS,
  FREE_WITH,
  LEVEL_IMPLIES,
  NEEDED_UNLESS,
  LEVEL_WITHIN,
  LINKS_ELSEWHERE,
  LINK_FIELDS,
  NEEDS,
  PAGE_CALLS,
  PROVIDES,
  SOURCE_LIST,
  STATUS_FIELDS,
  STICKY,
  ZERO_FREE,
  levelSource,
  sourceOf,
};
