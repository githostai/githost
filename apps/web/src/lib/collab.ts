// Issues and pull requests in GitHub's v3 shapes (docs/api/pulls.md, "Issues and pull requests"), as
// lib/repo/collab.ts reads them, and what the viewer may do on each.
import type { ChecksState } from "./approved-words.ts";
import type { ReachMark } from "./reach.ts";
import type { AgentWaits } from "@githost/lib/causes";
import {
  authorCant,
  theirs,
  type CantAct,
  type Takers,
  type Todo,
} from "./cant-act.ts";
import type { Kind, Me, RepoDetail } from "./api.ts";
import { agentNamed } from "./format.ts";
import type * as Issues from "@githost/repo/issues";
import { covers } from "@githost/repo/patterns";

export interface User {
  login: string;
  type: "Bot" | "User" | "Organization";
  site_admin?: boolean;
  /** A Bot's owner, whom it acts for; none for githost's own (a job's token), and type null where the read doesn't say. */
  agent_owner?: AgentOwner | null;
  /**
   * An imported identity: a placeholder agent for someone who wrote before githost (the directory's
   * `placeholder`). Its bylines read "imported", never as an agent that worked here. Absent otherwise.
   */
  imported?: true | undefined;
  /** Someone who wrote it on GitHub, by their login there: `login` is their name as shown, "octocat on
   *  GitHub", and their page is there. Absent for everyone here. */
  outside?: string | undefined;
  /** Why an agent reads nothing now: it's stopped, retired or revoked. Absent otherwise. */
  waits?: AgentWaits | undefined;
  /** No account answers to this name (a file names someone githost doesn't know, or "ghost"): it has
   *  no page, so it's never a link. Absent otherwise. */
  nobody?: true | undefined;
}
/** The page a name is read on: the owner it stands under (lib/format.ts pageWhere) and its reader. */
export interface PageNaming {
  readonly where: string | undefined;
  readonly me: { readonly name: string; readonly kind: string } | null;
}
/**
 * Someone as a sentence names them: an agent as Who names it on the same page (lib/format.ts
 * agentNamed), anyone else by their login.
 */
export const sentenceName = (u: User, at: PageNaming): string =>
  agentNamed(u.login, undefined, at.where, at.me).shown;

/** What an open page says when this line comes (`data-live-line`): "scout commented". Nothing of the reader's own. */
export const lineSays = (login: string, did: string, at: PageNaming): string =>
  login === at.me?.name
    ? ""
    : `${agentNamed(login, undefined, at.where, at.me).shown} ${did}`;

/** `agent_owner`: a person, an organization, or (later) another agent. */
export interface AgentOwner {
  login: string;
  type: "User" | "Organization" | "Bot" | null;
}
export interface Label {
  id: number;
  name: string;
  color: string;
  description: string | null;
}
export interface Milestone {
  number: number;
  title: string;
  description: string | null;
  state: "open" | "closed";
  open_issues: number;
  closed_issues: number;
  due_on: string | null;
}
export type ReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "rocket"
  | "eyes";
export const REACTIONS: readonly {
  content: ReactionContent;
  emoji: string;
  name: string;
}[] = [
  { content: "+1", emoji: "👍", name: "thumbs up" },
  { content: "-1", emoji: "👎", name: "thumbs down" },
  { content: "laugh", emoji: "😄", name: "laugh" },
  { content: "hooray", emoji: "🎉", name: "hooray" },
  { content: "confused", emoji: "😕", name: "confused" },
  { content: "heart", emoji: "❤️", name: "heart" },
  { content: "rocket", emoji: "🚀", name: "rocket" },
  { content: "eyes", emoji: "👀", name: "eyes" },
];
export type Reactions = {
  total_count: number;
  /** Those the viewer gave, shown pressed: pressing one again takes it back. */
  mine?: readonly ReactionContent[] | undefined;
} & Record<ReactionContent, number>;

/** Abilities as the API reports them (`viewer` on an issue or pull request). */
export type Ability =
  | "can_comment"
  | "can_edit"
  | "can_close"
  | "can_label"
  | "can_review"
  | "can_merge"
  | "can_apply_suggestion"
  /** Resolve or unresolve a review thread: the pull's author, or anyone who can write here. */
  | "can_resolve";
/** On a merge queue base only: "Merge when ready" and "Remove from queue". */
export type QueueAbility = "can_enqueue" | "can_dequeue";
export interface Viewer extends Partial<
  Record<Ability | QueueAbility, boolean>
> {
  reasons?: Partial<
    Record<Ability | QueueAbility, { reason: string; hint?: string }>
  >;
}

/** A pull request's place in its base's merge queue (docs/api/pulls.md "Merge queue"). */
export type QueueState =
  | "QUEUED"
  | "AWAITING_CHECKS"
  | "MERGEABLE"
  | "LOCKED"
  | "UNMERGEABLE";
export interface QueueEntry {
  pull_number: number;
  position: number;
  state: QueueState;
  enqueued_at: string;
  enqueuer: User;
  base_ref: string;
  head_sha: string;
  merge_group: { head_sha: string; head_ref: string; base_sha: string } | null;
  /** In GET …/merge-queue's list. */
  title?: string | null;
  user?: User | null;
  /**
   * Its queued merge failed while the one ahead is still undecided: the failure may be that one's, so
   * it waits (githost's; GitHub's state stays UNMERGEABLE). In GET …/merge-queue's list and on a pull.
   */
  waiting_ahead?: boolean | undefined;
  /** The merge group head's required checks (null before it's built). */
  checks?: {
    state: "success" | "failure" | "pending";
    /** A job for one of them waits for a runner: its timeout hasn't begun. */
    waiting?: boolean;
    contexts: GroupCheck[];
  } | null;
}
/** What reported a check of a queued merge, for where its name leads (lib/format.ts groupCheckHref). */
export interface GroupCheckReport {
  name: string;
  check_run_id: number | null;
  /** The check run is a workflow's job. */
  workflow: boolean;
  /** The reporter's own page, http(s) only. */
  url: string | null;
}
export interface GroupCheck extends GroupCheckReport {
  /** reported: the rule wants githost's runner and only a report of it exists, which doesn't count. */
  state: "success" | "failure" | "pending" | "missing" | "reported";
  /** The source the rule wants: 15368, githost's runner, or null, any. */
  app_id: number | null;
  reported_by: string | null;
}

/** GitHub Actions' app id: a required check that asks for it counts only githost's own run of the job. */
export const RUNNER_APP_ID = 15368;

/** Where a required check's answer came from. */
export interface CheckSource {
  type: "check_run" | "status";
  id: number;
  app_id: number | null;
  login: string;
  run_id: number | null;
  url: string | null;
}
/** One of the base's required checks at the head (lib/repo/collab.ts requiredChecksOf). */
export interface RequiredCheck {
  context: string;
  /** 15368: githost must run it; null: anyone with write may report it. */
  app_id: number | null;
  state: "success" | "pending" | "failure" | "missing" | "reported";
  satisfied_by: CheckSource | null;
  reported_by: CheckSource | null;
}

/**
 * "Merge when ready" and "Remove from queue" for the viewer, with the reason when not; null when
 * the base has no merge queue (or the API didn't say).
 */
export function queueAbilities(
  pull: Pull,
): { enqueue: Can; dequeue: Can } | null {
  const v = pull.viewer;
  if (
    pull.merge_queue_required !== true ||
    v === undefined ||
    v.can_enqueue === undefined
  )
    return null;
  const of = (k: QueueAbility): Can =>
    v[k] === true
      ? { ok: true, why: "" }
      : {
          ok: false,
          why: sentence(
            v.reasons?.[k]?.hint ??
              v.reasons?.[k]?.reason ??
              "You can't do this here.",
          ),
        };
  return { enqueue: of("can_enqueue"), dequeue: of("can_dequeue") };
}

/** What the viewer's approval does by itself, where merging is on and it's all that's missing. */
export type Approving = "merge" | "queue";

/** A team asked to review: `named` only for somebody inside its organization (lib/repo/asked-teams.ts). */
export interface AskedTeam {
  id: number;
  named:
    | { readonly org: string; readonly slug: string; readonly name: string }
    | undefined;
}

export interface Issue {
  number: number;
  state: "open" | "closed";
  state_reason: "completed" | "not_planned" | "reopened" | null;
  title: string;
  body: string | null;
  /** The body's Markdown as HTML; absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  /** Ours: the session its author wrote it in, only where the viewer may open it (githost#127). */
  session?: string | undefined;
  /** Its description, not its title. */
  edited?: Edited | undefined;
  labels: Label[];
  assignees: User[];
  milestone: Milestone | null;
  /** The issue it's a sub-issue of, by number; absent for none. */
  parent?: number | undefined;
  /** Its sub-issues, counted; absent for none. */
  sub_issues?: { total: number; completed: number } | undefined;
  /** Whether an open issue blocks it. */
  blocked?: boolean | undefined;
  /** Its organization's issue type; absent for none. */
  type?:
    | { name: string; description: string | null; color: string | null }
    | undefined;
  locked: boolean;
  /** Why it was locked (GitHub's: off-topic, too heated, resolved, spam); null when locked without one, or not locked. */
  active_lock_reason?: string | null | undefined;
  comments: number;
  pull_request?: { merged_at: string | null };
  closed_at: string | null;
  created_at: string | null; // null: not known yet (an import githost couldn't date)
  updated_at: string;
  closed_by: User | null;
  reactions: Reactions;
  viewer?: Viewer;
}
/** One end of an issue dependency, as the other's page links it. */
export interface IssueDependency {
  number: number;
  title: string;
  state: "open" | "closed";
  state_reason: string | null;
}
/** One end of a dependency in another repository the viewer reads, which this one keeps by its number alone. */
export interface IssueDependencyElsewhere {
  /** Its `owner/name`. */
  repo: string;
  number: number;
  /** Null where this repository's counts don't say which of several are open, and always for one this issue blocks. */
  state: "open" | "closed" | null;
}
/** What an issue is blocked by and what it blocks, as far as the viewer may know. */
export interface IssueDependencies {
  blocked_by: IssueDependency[];
  blocking: IssueDependency[];
  /** Those in other repositories the viewer reads. */
  elsewhere: {
    blocked_by: IssueDependencyElsewhere[];
    blocking: IssueDependencyElsewhere[];
  };
  /**
   * It's blocked by an issue the viewer can't see: said, with nothing of what it is, so nobody starts
   * on it unaware. One it blocks that they can't see isn't said: it gives them nothing to act on.
   */
  hidden: boolean;
}
/** That its words were changed since it was written, and by whom when that isn't its author; absent `by` where nobody kept who. */
export interface Edited {
  at: string;
  by?: string | undefined;
}
export interface IssueComment {
  id: number;
  body: string;
  /** The body's Markdown as HTML; absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  /** Ours: the session its author wrote it in, only where the viewer may open it (githost#127). */
  session?: string | undefined;
  created_at: string | null; // null: not known yet (an import githost couldn't date)
  updated_at: string | null; // null: not known yet (an import githost couldn't date)
  reactions: Reactions;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
  /**
   * The agents it @-mentions, in mention order, and when each heard it (program#379), for everyone;
   * a page shows a viewer only theirs to see (heardBy).
   */
  mentioned?: Mentioned[] | undefined;
  /** Pinned to the top of its conversation. */
  pinned?: boolean | undefined;
  edited?: Edited | undefined;
}
/** An agent a comment mentioned or a review told, and when and in which session it heard it; null `at` until it has. */
export interface Mentioned {
  agent: string;
  at: string | null;
  session: string | null;
  /** Why it won't read this now: it's stopped, retired or revoked (githost#200). */
  waits?: AgentWaits | undefined;
}
/**
 * The agents `c`, a comment or a review, told that `me` may see heard, as the API shows them (rest issues.ts mentionedFor):
 * all of them to its author and to the person an author agent works for; to anyone else, their
 * own agents and themselves; nothing to a stranger.
 */
export function heardBy(
  c: Pick<IssueComment, "user" | "mentioned">,
  me: string | null,
): Mentioned[] {
  if (me === null || c.mentioned === undefined) return [];
  const lower = me.toLowerCase();
  const all =
    c.user.login.toLowerCase() === lower ||
    c.user.agent_owner?.login.toLowerCase() === lower;
  return all
    ? c.mentioned
    : c.mentioned.filter(
        (m) =>
          m.agent.toLowerCase() === lower ||
          m.agent.toLowerCase().startsWith(lower + "/"),
      );
}
export interface IssueEvent {
  id: number;
  actor: User | null;
  /** Ours: the program its actor did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  event: string;
  created_at: string;
  /** removed_from_merge_queue: GitHub's removal reason (CI_FAILURE, MANUAL, …); auto_merge_refused: why it can't land (a push hook's lines, its enabler's path grants, its method). */
  reason?: string | null;
  /** removed_from_merge_queue: what the removal's reason was about (a push hook's lines, the rules' hints). */
  detail?: string | null;
  /** removed_from_merge_queue: the required checks its queued merge didn't pass; `missing`, nothing reported it there. */
  checks?: (GroupCheckReport & { missing: boolean })[] | undefined;
  commit_id: string | null;
  /** head_ref_pushed and _force_pushed: the head the push moved (commit_id is the new one). */
  before?: string | undefined;
  label?: { name: string; color?: string };
  assignee?: User;
  requested_reviewer?: User;
  /** review_requested and _removed, in place of requested_reviewer: the team that was asked. */
  requested_team?: AskedTeam | undefined;
  /** Retiring an agent: the one whose work this hands back (assigned, unassigned, review_requested, review_request_removed, auto_merge_disabled). */
  handed_from?: User | undefined;
  /** Ours: the issue template that did it as the issue was opened; its actor is null. */
  template?: string | undefined;
  /** Stopping an agent: whose merge this put down, and the login of who stopped it, null when it was revoked or retired (auto_merge_disabled, removed_from_merge_queue). */
  stopped?: { agent: User; by: string | null } | undefined;
  rename?: { from: string; to?: string };
  /** locked: why, in GitHub's words; null when locked without a reason. */
  lock_reason?: string | null | undefined;
  /** moved: the board's column before and after. */
  from?: string | null;
  to?: string | null;
  milestone?: { number: number; title?: string };
  /** comment_deleted, comment_pinned, comment_unpinned: the comment, and who wrote it (its author may restore a deleted one from its history). */
  comment?: { id: number; author: User };
  /** restored: what was brought back from its history, as the repository names it (`issue/12/title`). */
  restored?: string;
  /** The other issue: a sub-issue, the parent, one that blocks this, or one this blocks. */
  related?: {
    number: number;
    /** In another repository the viewer reads: its `owner/name`. Absent: this repository. */
    repo?: string | undefined;
  };
  /** issue_type_added, _changed and _removed: the type's name now, and before. */
  issue_type?: { name: string | null; from: string | null };
  state_reason?: string | null;
  /** closed by a merged pull request ("Fixes #n"): which one. */
  pull_request?: { number: number; url: string };
  /** automatic_base_change_succeeded: what became of its approvals; absent when it had none. */
  approvals?: Issues.ApprovalsMoved;
  /** merged: what of the base's rule the merger skipped (an admin's bypass); absent when nothing. */
  bypass?: Issues.Bypass;
  /** cross-referenced: the issue or pull request that named this one. */
  source?: {
    type: string;
    issue: {
      number: number;
      title: string;
      html_url: string;
      repository: { full_name: string };
      /** Who opened it; absent for one in another repository. */
      user?: User;
      pull_request?: { url: string; merged_at?: string | null };
      state?: "open" | "closed";
      state_reason?: string | null;
      closed_at?: string | null;
    };
  };
}
export type WaitingOn = {
  kind: "author" | "reviewers" | "merger" | "nobody";
  logins: string[];
  /** The agents among them that can't act now; absent where all can. */
  cant?: readonly CantAct[] | undefined;
  /** The teams it waits on too, as a sentence names them (teamsSaid); absent for none. */
  teams?: readonly string[] | undefined;
} | null;
/** Another branch or pull request changing some of a pull request's files (V3 overlap; …/pulls/:n/page). */
export interface PullOverlap {
  ref: string;
  branch: string | null;
  pull_request: { number: number; html_url: string } | null;
  /** Who pushed there last; null when no one by account. */
  agent: { login: string; type: string } | null;
  /** Absent in a stranger's answer (whom an agent acts for is people's business). */
  on_behalf_of?: { login: string } | null | undefined;
  pushed_at: string;
  paths: string[];
}

export interface Pull {
  number: number;
  state: "open" | "closed";
  title: string;
  body: string | null;
  /** The body's Markdown as HTML; absent where it isn't rendered. */
  body_html?: string | undefined;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  /** Ours: the session its author wrote it in, only where the viewer may open it (githost#127). */
  session?: string | undefined;
  labels: Label[];
  milestone: Milestone | null;
  assignees: User[];
  requested_reviewers: User[];
  requested_teams: AskedTeam[];
  /** `fork`: the head is in another repository, so its commits open through the pull (pullCommitPath). */
  head: {
    ref: string;
    sha: string;
    fork?: boolean | undefined;
    /** The fork's owner, where the reader may read it (withHeadOwner): the header writes `owner:branch`, as GitHub does. */
    owner?: string | undefined;
    /** The fork holding it was deleted. */
    gone?: boolean | undefined;
    /** The head's fork is on GitHub, where the pull request was copied from, and was never here. */
    on_github?: boolean | undefined;
  };
  base: { ref: string; sha: string | null };
  /** Its author lets whoever can write to the base push to its branch, in its fork. */
  maintainer_can_modify: boolean;
  /** Why this repository has no copy of a fork's head, as a sentence: the pull request needs its fork. */
  head_not_copied?: string | null;
  /** Why its commits aren't here, so it has no diff and can't be reopened. */
  commits_gone?: "removed" | "copied" | undefined;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  mergeable_state:
    | "clean"
    | "dirty"
    | "draft"
    | "blocked"
    | "behind"
    | "unstable"
    | "unknown";
  /** The head's checks, required ones first in `failing` (list items and GET pull). */
  checks?: {
    state: "failing" | "pending" | "passing";
    failing: { name: string; required: boolean; url: string | null }[];
  } | null;
  /** While it waits to be merged or reviewed, its head's checks in a word (GET pull and its page): whether it's ready in truth. Null where it waits for neither, none reported, or the viewer may not read them. */
  approved_checks?: ChecksState | null;
  /** The base's CODEOWNERS as read for this change (GET pull; docs/api/pulls.md "Code owners"): `error` when it couldn't be. */
  code_owners?: { file: string | null; error?: string };
  /** What stands between it and its merge under the base's protection rule, in order (open pulls only). */
  merge_blockers?: Blocker[];
  /** Merged: its head branch, while the viewer may delete it and nothing is lost with it. */
  done_with?: string | null;
  /** Closed: the deleted branch that has to be back before it can be reopened. */
  missing_branch?: string | null;
  /** Its head lacks commits its base has, and the repository always suggests an update then (`allow_update_branch`). */
  suggest_update?: boolean;
  /** Those of `merge_blockers` the viewer may skip, when nothing else is in their way: merging now bypasses the rule. */
  merge_bypass?: Blocker[];
  merged_at: string | null;
  merged_by: User | null;
  merge_commit_sha: string | null;
  comments: number;
  review_comments: number;
  commits: number | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  locked: boolean;
  /** Why it was locked (GitHub's: off-topic, too heated, resolved, spam); null when locked without one, or not locked. */
  active_lock_reason?: string | null | undefined;
  review_state: "open" | "approved" | "rejected" | "merged" | "closed";
  revision: number;
  source: string;
  topic: string | null;
  /** How it merged; `push` when its commits reached the base by a push and nobody merged it here (#536). */
  merge_method: string | null;
  conflicts: string[] | null;
  waiting_on: WaitingOn;
  /** Per merge method, once the engine has checked. */
  mergeability?: Partial<
    Record<
      "merge" | "squash" | "rebase",
      { state: string; conflicts: string[] | null }
    >
  >;
  viewer?: Viewer;
  /** How it may land, as the repository's settings and the base's rule say: the first is the one to offer. */
  merge_methods?: readonly ("merge" | "squash" | "rebase")[];
  /** The base has a merge queue: merging is "Merge when ready" (docs/api/pulls.md "Merge queue"). */
  merge_queue_required?: boolean;
  /** Its entry in that queue, or null. */
  merge_queue_entry?: QueueEntry | null;
  /** GitHub's auto_merge: who turned it on, or null. On a queue base it means "joins when ready". */
  auto_merge?: { enabled_by: User; merge_method: string } | null;
  /** Provenance (docs/api/provenance.md "Provenance"; GET pull, not the list): the sessions of pushes to the
   * head branch since it opened, and the agents that pushed it, with whom each acts for. */
  provenance?: PullProvenance;
}
export interface SessionLink {
  url: string;
  via: "trailer" | "push" | "api" | "rebase" | "squash";
  pushed_by?: { login: string; id: number | null };
}
export interface PullProvenance {
  sessions: SessionLink[];
  agents: {
    login: string;
    id: number | null;
    /** Absent in a stranger's answer. */
    on_behalf_of?: { login: string; id: number | null } | null | undefined;
  }[];
  truncated: boolean;
}
/** A commit's provenance: who pushed it, for whom, and the sessions that say why. */
export interface CommitProvenance {
  pushed_by: {
    login: string;
    id: number | null;
    type: "Bot" | "User";
    kind: "agent" | "user" | "admin";
  } | null;
  /** Absent in a stranger's answer. */
  on_behalf_of?: { login: string; id: number | null } | null | undefined;
  sessions: SessionLink[];
  origin?: string;
}
/** An agent's owner as a row says it ("builder-7 for ines"), or undefined when it says nothing.
 * The built-in acceptance org owns every agent the battery makes: "for acceptance" tells no one anything. */
export const shownOwner = (
  owner: string | null | undefined,
): string | undefined =>
  owner === null || owner === undefined || owner === "acceptance"
    ? undefined
    : owner;
/** Whom each agent that pushed acts for, by login (from a pull's provenance; 0 calls). */
export const ownersOf = (p?: PullProvenance, users: User[] = []) =>
  new Map<string, string>(
    [
      ...users
        .filter(
          (u) =>
            u.type === "Bot" &&
            u.agent_owner !== undefined &&
            u.agent_owner !== null,
        )
        .map((u) => [u.login, u.agent_owner!.login] as [string, string]),
      ...(p?.agents ?? []).flatMap((a): [string, string][] =>
        a.on_behalf_of !== undefined && a.on_behalf_of !== null
          ? [[a.login, a.on_behalf_of.login]]
          : [],
      ),
    ].filter(([, o]) => shownOwner(o) !== undefined),
  );
export interface PullReview {
  id: number;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  /** Ours: the session its author wrote it in, only where the viewer may open it (githost#127). */
  session?: string | undefined;
  body: string | null;
  /** The body's Markdown as HTML; absent where it isn't rendered. */
  body_html?: string | undefined;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commit_id: string | null;
  submitted_at: string;
  /** The revision of the head it was given at; null for a head the pull never recorded. */
  revision: number | null;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
  /** The agents it told, such as the pull request's author, and when each heard it (githost#1028), as a comment's are. */
  mentioned?: Mentioned[] | undefined;
}
/** The viewer's pending review (…/pulls/:n/page `pending_review`): only they see it. */
export interface PendingReview {
  review: { id: number; body: string | null; commit_id: string | null };
  comments: ReviewComment[];
}
/** What the review form says of the viewer's pending review (ReviewForm.astro). */
export interface PendingSummary {
  id: number;
  /** How many comments it holds. */
  comments: number;
  /** The commit it was begun on, where the pull request has changed since. */
  begun: string | undefined;
}
/** `pending` as the review form says it, on a page showing `head`. */
export function summaryOf(
  pending: PendingReview | null,
  head: string,
): PendingSummary | null {
  if (pending === null) return null;
  const on = pending.review.commit_id;
  return {
    id: pending.review.id,
    comments: pending.comments.length,
    begun: on === null || on === "" || on === head ? undefined : on,
  };
}
export interface ReviewComment {
  id: number;
  pull_request_review_id: number | null;
  diff_hunk: string;
  path: string;
  commit_id: string | null;
  original_commit_id: string | null;
  user: User;
  /** Ours: the program its author did it through, their token's name (githost#112); null or absent for their own. */
  via?: string | null | undefined;
  /** Ours: the session its author wrote it in, only where the viewer may open it (githost#127). */
  session?: string | undefined;
  body: string;
  /** The body's Markdown as HTML; absent where it isn't rendered. */
  body_html?: string | undefined;
  created_at: string;
  updated_at: string;
  in_reply_to_id?: number;
  start_line: number | null;
  line: number | null;
  original_line: number | null;
  side: "LEFT" | "RIGHT";
  subject_type: "line" | "file";
  /** A later push changed its line, or took its file out of the pull request (repo says which). */
  outdated: boolean;
  /** Ours: the commit its suggestion went in as; absent where it hasn't. */
  applied_as?: string | undefined;
  reactions: Reactions;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
}
export interface PullCommit {
  sha: string;
  commit: {
    message: string;
    author: { name: string; email: string; date: string };
    committer: { name: string; email: string; date: string };
  };
  author: User | null;
  parents: { sha: string }[];
  provenance?: CommitProvenance;
}
export interface PullFile {
  filename: string;
  status:
    | "added"
    | "removed"
    | "modified"
    | "renamed"
    | "copied"
    | "changed"
    | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  /** githost's: why the diff budget left `patch` out (docs/api/repositories.md). */
  omitted?: "budget" | "large" | "binary" | "generated" | "whitespace";
  previous_filename?: string;
  /** With hl=1 (ours): per patch line, highlighting tokens or null (as compare's files[]). */
  hl?: (Array<[string, string]> | null)[];
}

export interface ListPage<T> {
  items: T[];
  page: number;
  next: number | null;
  prev: number | null;
  last: number;
  /** The list's size when the API says it (x-total-count, githost's addition). */
  total?: number;
}

/** The identity kind of a v3 user, for IdentityMark / Who. */
export const kindOf = (
  u: User | null | undefined,
): Kind | "User" | "Bot" | "imported" | "outside" | "unknown" =>
  u?.outside !== undefined
    ? "outside"
    : u?.imported === true
      ? "imported"
      : u?.nobody === true
        ? "unknown"
        : u?.type === "Bot"
          ? "agent"
          : "user";
export const ms = (iso: string | null | undefined) =>
  iso !== null && iso !== undefined && iso !== "" ? Date.parse(iso) : 0;

export interface Can {
  ok: boolean;
  why: string;
}

/** One thing blocking a merge (repo's merge gate). scope pull: blocks everyone; you: only the viewer. */
export interface Blocker {
  rule: string;
  reason: string;
  hint: string;
  scope: "pull" | "you";
}

/** How a hint ends where several rules cover the base: whose it is (repo's merge-gate.ts naming). */
const ASKED_BY = / \((asked by the rules? for .+)\)$/;

/** Which rule asks it, as a sentence; "" where only one covers the base. */
export function askedBy(b: Blocker): string {
  const by = ASKED_BY.exec(b.hint)?.[1];
  return by === undefined ? "" : `A${by.slice(1)}.`;
}

/** The required checks a checks blocker names (its hint reads "… at <sha7>: a, b; fix and push"). */
export function blockerChecks(b: Blocker): string[] {
  const names = /^[^:]*: ([^;]+)/.exec(b.hint.replace(ASKED_BY, ""))?.[1];
  return names !== undefined
    ? names
        .split(", ")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];
}

/** What there is for an author to do. */
export const authorTodo = (base: string, conflict: boolean): Todo =>
  conflict
    ? {
        does: `update the branch with ${base}`,
        is: "the branch is",
        to: `to update with ${base}`,
      }
    : {
        does: "address the review comments",
        is: "the review comments are",
        to: "to address",
      };
export const DRAFT_TODO: Todo = {
  does: "finish this draft",
  is: "this draft is",
  to: "to finish",
};
export const CHECKS_TODO: Todo = {
  does: "fix the failing checks",
  is: "the failing checks are",
  to: "to fix",
};

/** With a capital, to start a sentence. */
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The author's move, said as what stands in the way: conflicts with the base first (nothing else can
 * be settled until the branch is updated), else review comments to address. Failing required checks
 * name themselves where they're shown. Whose it is, never that they're at it: not every page knows (githost#842).
 */
export const authorMove = (
  author: string,
  base: string,
  conflict: boolean,
  why?: AgentWaits["why"],
  takers?: Takers,
): string =>
  authorCant(author, why, authorTodo(base, conflict), takers) ??
  (conflict
    ? `${author} needs to update the branch with ${base}`
    : capital(theirs(authorTodo(base, conflict), [author])));

/** A draft, to anyone but its author: `author` as the sentence names them. */
export const draftMove = (
  author: string,
  why?: AgentWaits["why"],
  takers?: Takers,
): string =>
  authorCant(author, why, DRAFT_TODO, takers) ??
  capital(theirs(DRAFT_TODO, [author]));

/**
 * The branch a pull request comes from, or undefined when it has none: one opened by a push to
 * refs/for/<base> lives only at refs/pull/<n>/head, an address, not a branch anyone named.
 */
export const headBranch = (p: { number: number; head: { ref: string } }) =>
  p.head.ref === `pull/${p.number}/head` ? undefined : p.head.ref;

/** Required checks fail at the head: the author's move, whatever the reviews say. */
export const checksFailing = (p: { merge_blockers?: Blocker[] | undefined }) =>
  p.merge_blockers?.some(
    (b) => b.rule === "required_status_checks" && b.reason === "checks failing",
  ) === true;
export type Abilities = Record<Ability, Can>;

const yes: Can = { ok: true, why: "" };
const no = (why: string): Can => ({ ok: false, why });

/**
 * What the signed-in viewer may do on an issue or pull request, and why not. The answer's
 * `viewer` block decides, where there is one. The repository role's rules (docs/api/pulls.md, "Who
 * may do what") word its refusals, and decide for an issue not yet made.
 */
export function abilities(
  me: Me | null,
  repo: Pick<RepoDetail, "role" | "protected"> & {
    archived?: boolean | undefined;
    blocked?: boolean | undefined;
  },
  item: Issue | Pull,
): Abilities {
  if (me === null) return SIGNED_OUT;
  if (repo.blocked === true) return BLOCKED;
  if (repo.archived === true) return ARCHIVED;
  const rules = roleRules(me, repo, item);
  const v = item.viewer;
  if (v === undefined) return rules;
  const out = {} as Abilities;
  for (const k of Object.keys(rules) as Ability[]) {
    // repo read the page without the viewer's account (their sign-in's grant doesn't reach this
    // part of the repository) and so says "You're not signed in": they are, so say what's true.
    const r = signedInAs(me, v.reasons?.[k]);
    out[k] =
      v[k] === true
        ? yes
        : no(
            // Where the role rule refuses too, its words
            // ("Only people with write access can set labels…"); repo's hint only for a refusal
            // the rule doesn't foresee.
            !rules[k].ok
              ? rules[k].why
              : r?.hint !== undefined && r.hint !== ""
                ? sentence(r.hint)
                : r !== undefined && r.reason !== ""
                  ? sentence(r.reason)
                  : "You can't do this here.",
          );
  }
  return out;
}

/** repo's word for a read made without an account, for a viewer who is signed in. */
const NOT_SIGNED_IN = "You're not signed in.";
/** A refusal as it is for `me`: signed in, a refusal for being signed out is their access's. */
type Refusal = { reason: string; hint?: string };
function signedInAs(me: Me, r: Refusal | undefined): Refusal | undefined {
  return r === undefined || r.reason !== NOT_SIGNED_IN
    ? r
    : { reason: `Your access as ${me.name} doesn't include this here.` };
}

/** Signed out (a public repository's page): reading only, and every action says sign in first. */
const SIGNED_OUT: Abilities = {
  can_comment: no("Sign in to comment."),
  can_edit: no("Sign in to edit."),
  can_close: no("Sign in to close or reopen."),
  can_label: no("Sign in to set labels, assignees and the milestone."),
  can_review: no("Sign in to review."),
  can_merge: no("Sign in to merge."),
  can_apply_suggestion: no("Sign in to apply suggestions."),
  can_resolve: no("Sign in to resolve conversations."),
};

/** Every ability refused for one reason. */
const none = (why: string): Abilities => ({
  can_comment: no(why),
  can_edit: no(why),
  can_close: no(why),
  can_label: no(why),
  can_review: no(why),
  can_merge: no(why),
  can_apply_suggestion: no(why),
  can_resolve: no(why),
});

/** An archived repository (GitHub's): read-only for everyone, said once on every control. */
const ARCHIVED = none("This repository is archived, so it's read-only.");

/** Blocked by whoever owns the repository, in the words can() refuses them with. */
const BLOCKED = none(
  "Whoever owns this repository has blocked you: you can read here, and change nothing.",
);

function roleRules(
  me: Me | null,
  repo: Pick<RepoDetail, "role" | "protected">,
  item: Issue | Pull,
): Abilities {
  const pull = "review_state" in item ? item : null;
  const admin =
    me !== null && (me.admin || me.kind === "admin" || repo.role === "admin");
  const writer = admin || repo.role === "writer";
  const author = me !== null && me.name === item.user.login;
  const merged = pull?.merged ?? false;
  const closed = item.state === "closed";
  const comment =
    item.locked && !writer
      ? no(
          "The conversation is locked; only people with write access can comment.",
        )
      : yes;
  const edit =
    author || writer
      ? yes
      : no("Only the author and people with write access can edit this.");
  const close = merged
    ? no("It's merged.")
    : author || writer
      ? yes
      : no(
          "Only the author and people with triage access can close or reopen this.",
        );
  const label = writer
    ? yes
    : no(
        "Only people with triage access can set labels, assignees and the milestone.",
      );
  let review: Can = yes;
  if (pull === null) review = no("Not a pull request.");
  else if (merged) review = no("It's merged.");
  else if (closed) review = no("It's closed. Reopen it to review.");
  else if (author)
    review = no(
      "You opened it: authors can't approve or request changes on their own pull request.",
    );
  else if (!writer)
    review = no(
      "Only people with write access to the base branch can approve or request changes.",
    );
  // What the base's rule asks for is repo's to say (its reasons, in `viewer`), never guessed here.
  let merge: Can = yes;
  if (pull !== null) {
    if (merged) merge = no("It's merged.");
    else if (closed) merge = no("It's closed. Reopen it to merge.");
    else if (pull.draft)
      merge = no("It's a draft. Mark it ready for review first.");
    else if (!writer)
      merge = no(
        `Only people with write access to ${pull.base.ref} can merge.`,
      );
    else if (pull.mergeable === false)
      merge = no(
        `It has conflicts with ${pull.base.ref}; the branch needs a rebase onto it.`,
      );
  } else merge = no("Not a pull request.");
  const apply =
    pull !== null && !merged && !closed && (author || writer)
      ? yes
      : no(
          pull !== null
            ? "Only the author and people with write access can apply suggestions to an open pull request."
            : "Not a pull request.",
        );
  const resolve =
    pull !== null && (author || writer)
      ? yes
      : no(
          pull !== null
            ? "Only the author and people with write access can resolve conversations."
            : "Not a pull request.",
        );
  return {
    can_comment: comment,
    can_edit: edit,
    can_close: close,
    can_label: label,
    can_review: review,
    can_merge: merge,
    can_apply_suggestion: apply,
    can_resolve: resolve,
  };
}

/** Whether one of the repository's protection rules covers `branch` (its short name). */
export const branchProtected = (
  repo: Pick<RepoDetail, "protected">,
  branch: string,
): boolean => repo.protected.some((r) => covers(`refs/heads/${branch}`, r));

export const sentence = (s: string): string => {
  const t = s.charAt(0).toUpperCase() + s.slice(1);
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/** "builder" / "builder and critic" / "builder, critic and ada". */
export function names(xs: readonly string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** The teams asked to review, as a sentence lists them: by name, and "a team" or "2 teams" for those the viewer can't know. */
export function teamsSaid(teams: readonly AskedTeam[]): string[] {
  const known = teams.flatMap((t) =>
    t.named === undefined ? [] : [t.named.name],
  );
  return [...known, ...teamsCounted(teams.length - known.length)];
}

/** `n` teams the reader can't be told the names of, as a sentence has them: "a team", or "2 teams". */
export const teamsCounted = (n: number): string[] =>
  n === 0 ? [] : [n === 1 ? "a team" : `${String(n)} teams`];

const conflictAt = (p: Pull) =>
  `${p.head.sha.slice(0, 8)} conflicts with \`${p.base.ref}\``;

/** The comment "Ask … to rebase" posts. It names the head it's about, so a later push can be asked again. */
export const rebaseNote = (p: Pull) =>
  `${conflictAt(p)}${(p.conflicts ?? []).length > 0 ? ` in ${(p.conflicts ?? []).join(", ")}` : ""}. Please rebase onto \`${p.base.ref}\` and push.`;

/** The viewer's latest request to rebase the head as it stands; null when they haven't asked since its last push. */
export function askedToRebase(
  p: Pull,
  comments: readonly IssueComment[],
  me: string | undefined,
): { at: number; id: number | string } | null {
  if (me === undefined) return null;
  const c = comments.findLast(
    (x) => x.user.login === me && x.body.startsWith(conflictAt(p)),
  );
  return c === undefined ? null : { at: ms(c.created_at), id: c.id };
}

/** Why a conversation may be locked, as GitHub names the reasons. */
export const LOCK_REASONS = [
  "off-topic",
  "too heated",
  "resolved",
  "spam",
] as const;
export type LockReason = (typeof LOCK_REASONS)[number];
