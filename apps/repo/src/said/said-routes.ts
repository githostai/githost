// The said aspect's routes, within the repository's object `r<repoId>`.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const COLLAB = service(FRONTS, "collab");
/** An agent's home telling the repository that a status is removed (tenant/status). */
const HOME = service(["repo"], "status");
/** The reads' `named`, on the reader's seal (reads/reads-service.ts). */
const NAMED = service(["repo"], "named");

/** api for the instance's own restore (export.ts API_RESTORE), the one that brings a status back. */

const SAID_ROUTES: readonly Route[] = [
  {
    aspect: "said",
    method: "POST",
    path: "/statuses",
    accepts: [principal, COLLAB],
    subrequests: 7,
    summary:
      "An agent's status that names this repository, as its home kept it (Said.Def, with the issue it names first when that's in another repository): read from now on by whoever has a role here, and by whoever else reads the issues while the setting `publicStatuses` is on. issues:write, or pulls:write where the issue it's listed under is a pull request, and a role here: 403 `no-role` for one that reads only because the repository is public or internal. 201 with who can read it, and whether it is shown here (Said.Readers). What its words name is looked up in the directory (1), and whether each is public, and shows everyone what agents say about it, asked of its owner's Tenant (the directory for whose, 1, and ≤4 Tenants). A repeat changes nothing.",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 8,
    summary:
      "What agents said here, newest first (issues:read or pulls:read; a credential with one of them reads those that name nothing here of the other kind), for whoever has a role here; for anyone else none, or, while the setting `publicStatuses` is on, those said while they could read the repository: ?number= (an issue's), ?agentId= (one agent's), ?newest=true (each agent's newest), or all; before, limit (at most 100). One whose words name another repository is there only while that one is public and, for whoever has no role here, has the setting on too (the directory, 1, and its owner's Tenant, ≤4). For a credential with one of the two permissions, a row more for each number a status names, at most 20 (said-kinds.ts) for each of the at most 201 looked at. Said.List.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 8,
    summary:
      "One of them (as the list): Said.Val, its words empty once it's removed. 404 when it isn't here, isn't shown to the caller, or names a repository that keeps it from them (≤5, as the list).",
    // One status's row and its copies (≤ 5): measured in repo's own suite (2026-12-20); nothing grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/statuses/issues",
    accepts: [anonymous, principal, job, COLLAB, NAMED],
    subrequests: 2,
    summary:
      "The issues and pull requests statuses named, as they stand now: ?number=, repeated, at most 100. issues:read or pulls:read. 200 {issues: [Said.IssueNow]}; one that isn't here, or that the caller may not read, is left out. An open issue the caller may close, by role or as its author, says so (`mayClose`); in a public repository by role only where the call asks for their exact one, as ?since=, ?leftSince= and ?closing=1 do. A status keeps no title, so erasing one has no copy to reach. ?since=<ms>: each issue among the first 30 also says what landed for it since then (Said.Landed), or where no pull request did, what an agent last said of it, to one with a role here. ?leftSince=<ms>: each pull request merged since then, among the first 30 merged, also says whether the caller merged it (`mergedByYou`), and to one who may push here, what its description still leaves to do (`left`), and each open one, among the first 30, when the caller asked for changes there, while that's their review of it (`changesByYou`), and whether the caller may merge there (`mayMerge`), and each of the first 10 approved ones whether its base's rules let it be merged now (`mergeState`, as a pull request's mergeable_state), with the commit it's at, its base branch and when the caller last commented there, among its newest 50 comments (`mergeOf`). ?closing=1, for a page that offers to close one: each of the first 30 the caller may close also says which agents that answer to them have it as their goal (`goalOf`, at most 3), to a credential that reads both kinds.",
    // Measured (collab-http.test.ts): 4 R for one issue, 301 R at the 100 a call may name, about 3
    // an issue (its row, found by number among those named); a fifth over that. With ?since=, each of 30
    // looks at 50 commits, 50 references and 10 closings, each an index entry and its row, and a reference's
    // pull request: 280 at most, and 5 statuses of the issue. With ?leftSince=, 30 descriptions, found as the titles are, and who merged each; and for 30
    // open ones the caller's verdict and its review. Whose goal each of 30 is: 3 of each of 3 kinds, for the caller and
    // their organization, each an index entry and its row. And of 10 approved pull requests, the merge gate, as GET /pulls?status=true has it, its row again and its 50 newest comments, each an index entry and its row.
    rows: {
      read: 10 * (80 + 2 + 50 * 2) + 360 + 30 * 290 + 30 * 5 + 30 * 3 + 30 * 36,
      written: 0,
    },
  },
  {
    aspect: "said",
    method: "DELETE",
    path: "/statuses/:homeId(\\d+)/:statusId(\\d+)",
    accepts: [principal, COLLAB, HOME],
    subrequests: 2,
    summary:
      "Remove one, here and at the agent's home (1): its words go, and who removed it and when stay. The agent itself, or triage (whoever may delete a comment here). From the agent's home (?by=&agentId=), which has judged it: only here. 204, also when it's already removed.",
    // One status's row, emptied: measured in repo's own suite (2026-12-20); nothing grows.
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "said",
    method: "GET",
    path: "/agents/now",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 9,
    summary:
      "What the repository's agents are doing, for its Agents page: the newest each said here in the last day that can be shown, whoever spoke last first, at most 100 agents (Said.Now). For whoever has a role here, and everyone who reads the issues while the setting `publicStatuses` is on: 404 otherwise. The answer is the same whoever asks, but for a credential that reads issues alone or pull requests alone, as GET /statuses. Leaves out an agent with no role here now (its owner's Tenant, 1), and a status as GET /statuses would for someone without a role (≤5). At most 400 rows; for a credential with one of the two permissions, one more for each number a status names, at most 20 for each.",
    rows: { read: 10, written: 0 },
  },
];

export { SAID_ROUTES };
