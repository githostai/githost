// What githost gives a repository's mods, in .githost/mods/: every event, and what a hook can do.
// Save it beside them, as .githost/mods/githost.d.ts, and write in each:
//
//   import type { Register } from "./githost.d.ts";
//   export const register: Register = (on) => { … };
//
// Made from githost's own code by scripts/mod-types.ts. https://githost.ai/docs/using/mods
/** `export const permissions: ModPermissions = { issues: "write" }`: what this file's hooks may do. */
export type ModPermissions = ModsPermissions;
export type ModsPermissions = Readonly<
  Partial<Record<MODS_PERMISSIONS[number], "read" | "write" | "none">>
>;
export type MODS_PERMISSIONS = readonly ["contents", "issues", "pull_requests"];
/** What a hook that reacts can do. githost does it once the hook has returned, and none of it if it throws. */
export interface Dollar {
  /** A line of the run's message: at most 20 a run. */
  log(...parts: unknown[]): void;
  /** Tell people, by login, in their inbox: at most 250 people a run, over all its notices, and 5 notices to any one. */
  notify(
    to: string | readonly string[],
    text: string,
    options?: {
      /** What it's about: a later notice with the same key replaces this one. */
      readonly key?: string | undefined;
    },
  ): void;
  /** Comment on an issue or a pull request, as the repository's bot: at most 3 a run. */
  comment(
    on: { readonly issue: number } | { readonly pull: number },
    body: string,
  ): void;
  /** Start the agent the hook's matcher names: once a run. */
  start(ask: {
    /** What to tell the agent. */
    readonly message: string;
    /** The issue it works on, by number. */
    readonly goal?: number | undefined;
    /** Which one, when the matcher's `{assignee}` or `{reviewer}` finds several: its whole login. */
    readonly agent?: string | undefined;
  }): void;
  /**
   * Call where the matcher's `fetch` says, while the hook runs: at most 4 calls. Throws when nothing
   * answered. `url` is a whole address, as `e.repository.url + "/labels"` is.
   */
  fetch(
    url: string | URL,
    init?: {
      readonly method?: string | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      /** A string, as `JSON.stringify` makes. */
      readonly body?: string | undefined;
    },
  ): Promise<Response>;
}
export type OneOrMore = string | readonly string[];
export interface Named {
  /** What its runs are listed under; without it, the function's name. */
  readonly name?: string | undefined;
}
export interface Acting extends Named {
  /** The agent `$.start` starts, by its whole login, or whom the event's issue or pull request names. */
  readonly start?:
    | string
    | { readonly assignee: OneOrMore }
    | { readonly reviewer: OneOrMore }
    | undefined;
  /** Where `$.fetch` may call: this repository's API, any public https address, or both. */
  readonly fetch?: FetchTarget | readonly FetchTarget[] | undefined;
}
/** Where a hook may call. */
export type FetchTarget = "githost" | "https";
export interface OnRefs {
  /** Refs or globs, as `refs/heads/main`; without it, every branch. */
  readonly ref?: OneOrMore | undefined;
  /** Globs from the root; without it, every path. */
  readonly paths?: OneOrMore | undefined;
  /** Give each change's text, before and after. */
  readonly content?: boolean | undefined;
  /** Take part of a push too large to see whole. */
  readonly partial?: boolean | undefined;
}
export interface PreReceiveMatcher extends OnRefs, Named {}
export interface PushMatcher extends OnRefs, Acting {
  /** Give `e.work`: the other work on the paths this push changed. */
  readonly work?: boolean | undefined;
}
export interface EventMatcher extends Acting {
  /** Hear what anyone does, and not only what those who can write here do. */
  readonly from?: "anyone" | undefined;
}
export interface ScheduleMatcher extends Acting {
  readonly every: Every;
  /** In UTC: ":15" for every hour, "07:00" for every day and, on Mondays, every week. */
  readonly at?: string | undefined;
}
/** How often a `schedule` hook runs: an hour at the shortest. */
export type Every = "hour" | "day" | "week";
/** The whole name of what happened: a hook on `issues` hears `issues.opened` and the rest. */
export type WholeName<N extends HappenedName> = N extends WebhookEventName
  ? [WEBHOOK_EVENTS[N][number]] extends [never]
    ? N
    : `${N}.${WEBHOOK_EVENTS[N][number]}`
  : N;
/** Something that happened: a webhook's event, or one of its actions (`issues.labeled`). */
export type HappenedName = WebhookEventName | WebhookActionName;
export type WebhookEventName = keyof WEBHOOK_EVENTS;
export type WEBHOOK_EVENTS = {
  readonly push: readonly [];
  readonly create: readonly [];
  readonly delete: readonly [];
  readonly fork: readonly [];
  readonly status: readonly [];
  readonly issues: readonly [
    "opened",
    "edited",
    "closed",
    "reopened",
    "labeled",
    "unlabeled",
    "assigned",
    "unassigned",
    "milestoned",
    "demilestoned",
    "locked",
    "unlocked",
    "typed",
    "untyped",
  ];
  readonly sub_issues: readonly [
    "sub_issue_added",
    "sub_issue_removed",
    "parent_issue_added",
    "parent_issue_removed",
  ];
  readonly issue_dependencies: readonly [
    "blocked_by_added",
    "blocked_by_removed",
    "blocking_added",
    "blocking_removed",
  ];
  readonly issue_comment: readonly [
    "created",
    "edited",
    "deleted",
    "pinned",
    "unpinned",
  ];
  readonly pull_request: readonly [
    "opened",
    "edited",
    "closed",
    "reopened",
    "labeled",
    "unlabeled",
    "assigned",
    "unassigned",
    "milestoned",
    "demilestoned",
    "locked",
    "unlocked",
    "ready_for_review",
    "converted_to_draft",
    "review_requested",
    "review_request_removed",
    "auto_merge_enabled",
    "auto_merge_disabled",
    "synchronize",
    "enqueued",
    "dequeued",
  ];
  readonly pull_request_review: readonly ["submitted", "edited", "dismissed"];
  readonly pull_request_review_comment: readonly [
    "created",
    "edited",
    "deleted",
  ];
  readonly pull_request_review_thread: readonly ["resolved", "unresolved"];
  readonly release: readonly [
    "created",
    "published",
    "edited",
    "deleted",
    "prereleased",
    "released",
    "unpublished",
  ];
  readonly repository: readonly [
    "created",
    "deleted",
    "restored",
    "transferred",
    "edited",
    "renamed",
    "publicized",
    "privatized",
  ];
  readonly workflow_run: readonly ["requested", "in_progress", "completed"];
  readonly workflow_job: readonly [
    "queued",
    "waiting",
    "in_progress",
    "completed",
  ];
  readonly check_suite: readonly ["requested", "completed"];
  readonly check_run: readonly ["created", "completed", "rerequested"];
  readonly label: readonly ["created", "edited", "deleted"];
  readonly milestone: readonly [
    "created",
    "edited",
    "closed",
    "opened",
    "deleted",
  ];
  readonly branch_protection_rule: readonly ["created", "edited", "deleted"];
  readonly member: readonly ["added", "edited", "removed"];
  readonly provenance: readonly ["session_attached"];
  readonly budget: readonly ["spent"];
};
/** An event and one of its actions, as a name: `issues.labeled`. */
export type WebhookActionName = {
  [E in WebhookEventName]: `${E}.${ActionOf<E>}`;
}[WebhookEventName];
export type ActionOf<E extends WebhookEventName> = WEBHOOK_EVENTS[E][number];
/** What a hook on `N` is handed: the webhook's body, and the event's whole name. */
export type EventOf<N extends HappenedName> = N extends "push"
  ? PushEvent
  : N extends "release.published"
    ? ReleaseEvent
    : BodyOf<N> & { readonly event: WholeName<N> };
export type PushEvent = BodyOf<"push"> & {
  readonly event: "push";
  /** What the push changed that the hook covers. */
  readonly changes: readonly HookChange[];
  /** Some of what it covers was left out (a `partial` hook only). */
  readonly truncated: boolean;
  /** Open pull requests from the branch or into it, newest first, at most 20. */
  readonly pulls: readonly PushedPull[];
};
/** The body the event `N` carries: `issues` any of its actions', `issues.labeled` that one's. */
export type BodyOf<N extends string> = N extends WebhookEventName
  ? AnyAction<N>
  : N extends `${infer E extends WebhookEventName}.${infer A}`
    ? Acted<E, A>
    : never;
/** `E`'s body: one for each of its actions, told apart by `action`. */
export type AnyAction<E extends WebhookEventName> = [ActionOf<E>] extends [
  never,
]
  ? Envelope<E> & EventBodies[E]
  : { [A in ActionOf<E>]: Acted<E, A> }[ActionOf<E>];
/** What every body holds beside the event's own part. */
export interface Envelope<E extends WebhookEventName> {
  readonly repository: E extends "push" ? PushedRepository : Repository;
  /** The organization that owns the repository, when one does. */
  readonly organization?: OrgListShape | undefined;
  /** Who did it. */
  readonly sender: SimpleUser;
}
export type AccountType = "User" | "Bot" | "Organization";
/** Our `agent_owner`: a Bot's owner, `{login, type}` (type null when not known). */
export interface AgentOwner {
  readonly login: string;
  readonly type: AccountType | null;
}
export type Repository = {
  archive_url: string;
  assignees_url: string;
  blobs_url: string;
  branches_url: string;
  collaborators_url: string;
  comments_url: string;
  commits_url: string;
  compare_url: string;
  contents_url: string;
  contributors_url: string;
  deployments_url: string;
  downloads_url: string;
  events_url: string;
  forks_url: string;
  git_commits_url: string;
  git_refs_url: string;
  git_tags_url: string;
  hooks_url: string;
  issue_comment_url: string;
  issue_events_url: string;
  issues_url: string;
  keys_url: string;
  labels_url: string;
  languages_url: string;
  merges_url: string;
  milestones_url: string;
  notifications_url: string;
  pulls_url: string;
  releases_url: string;
  stargazers_url: string;
  statuses_url: string;
  subscribers_url: string;
  subscription_url: string;
  tags_url: string;
  teams_url: string;
  trees_url: string;
  id: number;
  node_id: string;
  name: string;
  full_name: string;
  private: boolean;
  owner: Person;
  html_url: string;
  description: string | null;
  fork: boolean;
  url: string;
  git_url: string;
  ssh_url: null;
  clone_url: string;
  svn_url: null;
  mirror_url: null;
  homepage: string | null;
  size: number;
  stargazers_count: number;
  watchers_count: number;
  forks_count: number;
  open_issues_count: number;
  forks: number;
  open_issues: number;
  watchers: number;
  license: null;
  is_template: boolean;
  web_commit_signoff_required: boolean;
  custom_properties: {};
  language: null;
  has_issues: boolean;
  has_projects: boolean;
  has_wiki: boolean;
  has_pages: boolean;
  has_downloads: boolean;
  archived: boolean;
  disabled: boolean;
  visibility: "internal" | "private" | "public";
  topics: readonly string[];
  default_branch: string | null;
  created_at: string | null;
  updated_at: string | null;
  pushed_at: string | null;
};
/** Each event's own part of its body, beside `action`, `repository`, `organization` and `sender`. */
export interface EventBodies {
  push: PushPayload & {
    /** Ours: why the ref moved (a push, a merge, a release's tag). */
    readonly reason: string | null;
    readonly provenance: PushProvenance | null;
  };
  create: CreatePayload;
  delete: DeletePayload;
  fork: {
    readonly forkee: Omit<RepoMinimalShape, "fork"> & {
      readonly fork: boolean;
      readonly default_branch: string;
    };
  };
  status: StatusPayload;
  issues: Edited & { readonly issue: Issue };
  sub_issues: SubIssues;
  issue_dependencies: Dependencies;
  issue_comment: Edited & { readonly comment: Comment; readonly issue: Issue };
  pull_request: Edited & {
    readonly number: number;
    readonly pull_request: PullRequest;
  };
  pull_request_review: Edited & {
    /** Its state in lower case, as GitHub's webhooks write it: `changes_requested`. */
    readonly review: Omit<Review, "state"> & {
      readonly state: HookReviewState;
    };
    readonly pull_request: PullRequest;
  };
  pull_request_review_comment: Edited & {
    readonly comment: ReviewComment;
    readonly pull_request: PullRequest;
  };
  pull_request_review_thread: {
    readonly thread: ThreadShape;
    readonly pull_request: PullRequest;
  };
  release: Omit<ReleasePayload, "action" | "changes"> & EditedOwn;
  repository: EditedOwn;
  workflow_run: Omit<RunBody, "workflow_run"> & {
    readonly workflow_run: RunBody["workflow_run"] & {
      readonly repository: RunRepository;
      readonly head_repository: RunRepository;
    };
  };
  workflow_job: WorkflowJobPayload;
  check_suite: CheckSuitePayload;
  check_run: CheckRunPayload;
  label: EditedOwn & { readonly label: Label };
  milestone: EditedOwn & { readonly milestone: Milestone };
  branch_protection_rule: Omit<ProtectionPayload, "action">;
  member: {
    readonly member: Person;
    /** The role given, or what it replaced. */
    readonly changes?: Readonly<Record<string, unknown>> | undefined;
  };
  provenance: { readonly session: string; readonly commits: readonly string[] };
  budget: {
    /** Whose budget it is. */
    readonly budget: Who;
    readonly issue: {
      readonly number: number | null;
      readonly title: string | null;
    };
  };
}
/** An account's commit identity: what githost writes for it, and reads back as it. */
export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}
/** Ours: who pushed, for whom, and the sessions the new commits came from. */
export interface PushProvenance {
  readonly pushed_by: Who & { readonly kind: "agent" | "user" };
  readonly on_behalf_of: Pick<Person, "login" | "id"> | null;
  /** The agent's makers, up to a Person. */
  readonly chain: readonly Who[];
  readonly session: string | null;
  readonly sessions: readonly string[];
  readonly sessions_truncated: boolean;
}
export type Who = Pick<Person, "login" | "id" | "type">;
export type Person = {
  login: string;
  id: number;
  node_id: string;
  avatar_url: string;
  gravatar_id: string;
  url: string;
  html_url: string;
  followers_url: string;
  following_url: string;
  gists_url: string;
  starred_url: string;
  subscriptions_url: string;
  organizations_url: string;
  repos_url: string;
  events_url: string;
  received_events_url: string;
  type: AccountType;
  site_admin: boolean;
  agent_owner?: AgentOwner | null;
};
export type StatusState = "error" | "failure" | "pending" | "success";
export interface Edited {
  readonly changes?: Changes | undefined;
}
/** What an edit replaced, by what was edited: `changes.title.from`. */
export interface Changes {
  readonly title?: { readonly from: string } | undefined;
  readonly body?: { readonly from: string } | undefined;
  readonly [edited: string]: unknown;
}
export type Issue =
  | {
      session?: never;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      repository_url: string;
      labels_url: string;
      comments_url: string;
      events_url: string;
      html_url: string;
      number: number;
      state: "closed" | "open";
      state_reason:
        | "completed"
        | "duplicate"
        | "not_planned"
        | "reopened"
        | null;
      title: string;
      body: string | null;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      labels: Label[];
      assignee: Person | null;
      assignees: Person[];
      milestone: Milestone | null;
      locked: boolean;
      active_lock_reason: string | null;
      comments: number;
      pull_request?: {
        url: string;
        html_url: string;
        diff_url: string;
        patch_url: string;
        merged_at: string | null;
      };
      closed_at: string | null;
      created_at: string | null;
      updated_at: string | null;
      closed_by: Mannequin | Person | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      type?: IssueType | null;
      sub_issues_summary?: {
        total: number;
        completed: number;
        percent_completed: number;
      };
      issue_dependencies_summary?: {
        blocked_by: number;
        blocking: number;
        total_blocked_by: number;
        total_blocking: number;
      };
      parent_issue_url?: string | null;
    }
  | {
      session: string;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      repository_url: string;
      labels_url: string;
      comments_url: string;
      events_url: string;
      html_url: string;
      number: number;
      state: "closed" | "open";
      state_reason:
        | "completed"
        | "duplicate"
        | "not_planned"
        | "reopened"
        | null;
      title: string;
      body: string | null;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      labels: Label[];
      assignee: Person | null;
      assignees: Person[];
      milestone: Milestone | null;
      locked: boolean;
      active_lock_reason: string | null;
      comments: number;
      pull_request?: {
        url: string;
        html_url: string;
        diff_url: string;
        patch_url: string;
        merged_at: string | null;
      };
      closed_at: string | null;
      created_at: string | null;
      updated_at: string | null;
      closed_by: Mannequin | Person | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      type?: IssueType | null;
      sub_issues_summary?: {
        total: number;
        completed: number;
        percent_completed: number;
      };
      issue_dependencies_summary?: {
        blocked_by: number;
        blocking: number;
        total_blocked_by: number;
        total_blocking: number;
      };
      parent_issue_url?: string | null;
    };
/**
 * Someone who wrote it on GitHub, before it was copied here, as GitHub's simple user: of the type GitHub gives
 * the people an import of its own names. Their `id` is theirs there, below zero. `html_url` is their page
 * there; every other address is here, and answers 404.
 */
export interface Mannequin extends Omit<SimpleUser, "type"> {
  type: "Mannequin";
}
/** One end of a link between two issues: all null when that issue is in another repository. */
export interface SubIssues {
  readonly parent_issue_id: number | null;
  readonly parent_issue: Issue | null;
  readonly parent_issue_repo: Repository | null;
  readonly sub_issue_id: number | null;
  readonly sub_issue: Issue | null;
  readonly sub_issue_repo: Repository | null;
}
export interface Dependencies {
  readonly blocked_issue_id: number | null;
  readonly blocked_issue: Issue | null;
  /** Said on the blocker's event (`blocking_*`); null: another repository's. */
  readonly blocked_issue_repo?: Repository | null | undefined;
  readonly blocking_issue_id: number | null;
  readonly blocking_issue: Issue | null;
  /** Said on the blocked issue's event (`blocked_by_*`); null: another repository's. */
  readonly blocking_issue_repo?: Repository | null | undefined;
}
export type Comment =
  | {
      reach?: never;
      mentioned?: never;
      session?: never;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach?: never;
      mentioned?: never;
      session: string;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach?: never;
      mentioned: {
        login: string;
        type: AccountType;
        read_at: string | null;
        read_in: { session: string; at: string | null } | null;
        waits?: AgentWaits;
      }[];
      session?: never;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach?: never;
      mentioned: {
        login: string;
        type: AccountType;
        read_at: string | null;
        read_in: { session: string; at: string | null } | null;
        waits?: AgentWaits;
      }[];
      session: string;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach: { agent: string; act: "now" }[];
      mentioned?: never;
      session?: never;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach: { agent: string; act: "now" }[];
      mentioned?: never;
      session: string;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach: { agent: string; act: "now" }[];
      mentioned: {
        login: string;
        type: AccountType;
        read_at: string | null;
        read_in: { session: string; at: string | null } | null;
        waits?: AgentWaits;
      }[];
      session?: never;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    }
  | {
      reach: { agent: string; act: "now" }[];
      mentioned: {
        login: string;
        type: AccountType;
        read_at: string | null;
        read_in: { session: string; at: string | null } | null;
        waits?: AgentWaits;
      }[];
      session: string;
      last_edited_at?: string | null;
      editor?: Person | null;
      id: number;
      node_id: string;
      url: string;
      html_url: string;
      issue_url: string;
      body: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      created_at: string | null;
      updated_at: string | null;
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      pin: { pinned_at: string | null; pinned_by: Person } | null;
    };
/** Why an agent isn't reading what's addressed to it, as `send` says it: a cause, and what follows its name. */
export interface AgentWaits {
  readonly why: "stopped" | "retired" | "revoked";
  readonly words: string;
}
export type PullRequest = {
  url: string;
  id: number;
  node_id: string;
  html_url: string;
  diff_url: string;
  patch_url: string;
  issue_url: string;
  commits_url: string;
  review_comments_url: string;
  review_comment_url: string;
  comments_url: string;
  statuses_url: string;
  number: number;
  state: "closed" | "open";
  locked: boolean;
  title: string;
  user: Mannequin | Person;
  performed_via_github_app: {
    id: number;
    node_id: string;
    slug: string;
    name: string;
    owner: Person;
    permissions: {};
    events: never[];
  } | null;
  body: string | null;
  labels: Label[];
  milestone: Milestone | null;
  active_lock_reason: string | null;
  created_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
  merged_at: string | null;
  merge_commit_sha: string | null;
  assignee: Person | null;
  assignees: Person[];
  requested_reviewers: Person[];
  requested_teams: {
    id: number;
    node_id: string;
    url: string;
    html_url: string;
    name: string;
    slug: string;
    description: null;
    privacy: string;
    notification_setting: string;
    permission: string;
    members_url: string;
    repositories_url: string;
    parent: null;
    members_count: number | null;
  }[];
  head:
    | {
        label: string;
        ref: string;
        sha: string;
        user: Mannequin | Person;
        repo: {
          name: string;
          full_name: string;
          url: string;
          html_url: string;
          private: boolean;
          fork: boolean;
        };
      }
    | { label: string; ref: string; sha: string; user: null; repo: null }
    | {
        label: string;
        ref: string;
        sha: string;
        user: Person;
        repo:
          | Readonly<Record<string, unknown>>
          | {
              name: string;
              full_name: string;
              url: string;
              html_url: string;
              private: boolean;
              fork: boolean;
            }
          | null;
      };
  base:
    | {
        label: string;
        ref: string;
        sha: string;
        user: Person;
        repo: Readonly<Record<string, unknown>>;
      }
    | {
        label: string;
        ref: string;
        sha: string;
        user: null;
        repo: {
          name: string;
          full_name: string;
          url: string;
          html_url: string;
          private: boolean;
          fork: boolean;
        };
      };
  _links: { [k: string]: { href: string } };
  author_association:
    | "COLLABORATOR"
    | "CONTRIBUTOR"
    | "FIRST_TIME_CONTRIBUTOR"
    | "MEMBER"
    | "NONE"
    | "OWNER";
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  rebaseable: null;
  mergeable_state: string;
  merged_by: Mannequin | Person | null;
  comments: number;
  review_comments: number;
  maintainer_can_modify: boolean;
  commits: number | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  review_state: "approved" | "closed" | "merged" | "open" | "rejected";
  source: string;
  head_copy?: { sha: string | null; missing: string | null };
  merge_blockers?: {
    rule: string;
    reason: string;
    hint: string;
    scope: "pull" | "you";
  }[];
  code_owners?: {
    file: string | null;
    sets: {
      pattern: string;
      owners: string[];
      paths: number;
      sample: readonly string[];
    }[];
    unowned: number;
    unowned_sample: readonly string[];
    truncated: boolean;
    error?: string;
  };
  merge_method: "push" | MergeMethod | null;
  waiting_on: {
    kind: "author" | "merger" | "nobody" | "reviewers";
    logins: string[];
  };
  provenance?: {
    sessions: {
      id: string;
      pushed_by: { login: string; id: number };
      attached_at: string | null;
    }[];
    total: number;
    truncated: boolean;
  };
  auto_merge: {
    enabled_by: Mannequin | Person;
    merge_method: MergeMethod;
    commit_title: string | null;
    commit_message: string | null;
  } | null;
  merge_queue_required: boolean;
  merge_queue_entry:
    | {
        pull_number: number;
        position: number;
        state:
          | "AWAITING_CHECKS"
          | "LOCKED"
          | "MERGEABLE"
          | "QUEUED"
          | "UNMERGEABLE";
        enqueuer: Mannequin | Person;
        jump: boolean;
        enqueued_at: string | null;
        base_ref: string;
        head_sha: string;
        merge_group: {
          head_sha: string;
          head_ref: string;
          base_sha: string;
        } | null;
        checks: {
          state: "failure" | "pending" | "success";
          contexts: {
            name: string;
            state: "failure" | "pending" | "reported" | "success";
          }[];
        } | null;
      }
    | {
        pull_number: number;
        position: number;
        state: string;
        enqueued_at: string | null;
        base_ref: string;
        head_sha: string;
      }
    | null;
};
export type MergeMethod = "merge" | "squash" | "rebase";
export type Review =
  | {
      reach?: never;
      id: number;
      node_id: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      body: string;
      state:
        | "APPROVED"
        | "CHANGES_REQUESTED"
        | "COMMENTED"
        | "DISMISSED"
        | "PENDING";
      html_url: string;
      pull_request_url: string;
      _links: { [k: string]: { href: string } };
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      submitted_at?: string | null;
      commit_id: string;
    }
  | {
      reach: { agent: string; act: "now" }[];
      id: number;
      node_id: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      body: string;
      state:
        | "APPROVED"
        | "CHANGES_REQUESTED"
        | "COMMENTED"
        | "DISMISSED"
        | "PENDING";
      html_url: string;
      pull_request_url: string;
      _links: { [k: string]: { href: string } };
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      submitted_at?: string | null;
      commit_id: string;
    };
/** A review's state as GitHub's webhooks write it: in lower case, where the REST API has capitals. */
export type HookReviewState =
  | "pending"
  | "commented"
  | "approved"
  | "changes_requested"
  | "dismissed";
export type ReviewComment =
  | {
      reach?: never;
      url: string;
      id: number;
      node_id: string;
      pull_request_review_id: number | null;
      diff_hunk: string;
      path: string;
      commit_id: string;
      original_commit_id: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      body: string;
      created_at: string | null;
      updated_at: string | null;
      html_url: string;
      pull_request_url: string;
      _links: { [k: string]: { href: string } };
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      in_reply_to_id?: number;
      start_line: number | null;
      original_start_line: number | null;
      start_side: DiffSide | null;
      line: number | null;
      original_line: number | null;
      side: DiffSide;
      subject_type: "file" | "line";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      thread_id: number;
      thread_resolved?: boolean | undefined;
      applied_as?: string;
    }
  | {
      reach: { agent: string; act: "now" }[];
      url: string;
      id: number;
      node_id: string;
      pull_request_review_id: number | null;
      diff_hunk: string;
      path: string;
      commit_id: string;
      original_commit_id: string;
      user: Mannequin | Person;
      performed_via_github_app: {
        id: number;
        node_id: string;
        slug: string;
        name: string;
        owner: Person;
        permissions: {};
        events: never[];
      } | null;
      body: string;
      created_at: string | null;
      updated_at: string | null;
      html_url: string;
      pull_request_url: string;
      _links: { [k: string]: { href: string } };
      author_association:
        | "COLLABORATOR"
        | "CONTRIBUTOR"
        | "FIRST_TIME_CONTRIBUTOR"
        | "MEMBER"
        | "NONE"
        | "OWNER";
      in_reply_to_id?: number;
      start_line: number | null;
      original_start_line: number | null;
      start_side: DiffSide | null;
      line: number | null;
      original_line: number | null;
      side: DiffSide;
      subject_type: "file" | "line";
      reactions: {
        url: string;
        total_count: number;
        "+1": number;
        "-1": number;
        laugh: number;
        confused: number;
        heart: number;
        hooray: number;
        rocket: number;
        eyes: number;
      };
      thread_id: number;
      thread_resolved?: boolean | undefined;
      applied_as?: string;
    };
export type DiffSide = "LEFT" | "RIGHT";
export interface EditedOwn {
  /** What an edit replaced, by what was edited. */
  readonly changes?: Readonly<Record<string, unknown>> | undefined;
}
export type RunBody = {
  workflow_run: {
    id: number;
    name: string;
    node_id: string;
    head_branch: string | null;
    head_sha: string;
    path: string;
    referenced_workflows: { path: string; sha: string; ref: string }[];
    display_title: string;
    run_number: number;
    event: string;
    status: CiStatus;
    conclusion: CiConclusion | null;
    workflow_id: number;
    check_suite_id: number;
    check_suite_node_id: string;
    url: string;
    html_url: string;
    created_at: string | null;
    updated_at: string | null;
    actor: Person;
    run_attempt: number;
    run_started_at: string | null;
    triggering_actor: Person;
    jobs_url: string;
    logs_url: string;
    check_suite_url: string;
    artifacts_url: string;
    cancel_url: string;
    rerun_url: string;
    previous_attempt_url: string | null;
    workflow_url: string;
    repository: {
      id: number;
      node_id: string;
      name: string;
      full_name: string;
      owner: { login: string };
      html_url: string;
      url: string;
    };
    cancel_requested: boolean;
    approved_by: { login: string } | null;
    approved_at: string | null;
    no_secrets: string | null;
    started_by_run: { id: number; name: string; run_number: number } | null;
    waiting_for_runner: {
      tries: number;
      next_try_at: string | null;
      last_error: string | null;
    } | null;
    pull_requests: {
      url: string;
      id: number;
      number: number;
      head: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
      base: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
    }[];
    head_commit: {
      id: string;
      tree_id: string;
      message: string;
      timestamp: string | null;
      author: { name: string; email: string };
      committer: { name: string; email: string };
    } | null;
    head_repository: {
      id: number;
      node_id: string;
      name: string;
      full_name: string;
      owner: { login: string };
      html_url: string;
      url: string;
    };
  };
  workflow: {
    id: number;
    node_id: string;
    name: string;
    path: string;
    state: WorkflowState;
    can_start: boolean;
    unsupported_events: readonly string[];
    created_at: string | null;
    updated_at: string | null;
    url: string;
    html_url: string;
    badge_url: string;
  } | null;
};
export type CiStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "waiting"
  | "requested"
  | "pending";
export type CiConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "startup_failure";
/** A workflow on, or why it is off: by hand, its repository idle for 60 days, or brought by a fork (GitHub's). */
export type WorkflowState =
  | "active"
  | "disabled_manually"
  | "disabled_inactivity"
  | "disabled_fork";
export type RunRepository = Pick<
  Repository,
  "id" | "name" | "full_name" | "private" | "description" | "fork" | "html_url"
>;
export type Label = {
  id: number;
  node_id: string;
  url: string;
  name: string;
  color: string;
  default: boolean;
  description: string | null;
};
export type Milestone = {
  url: string;
  html_url: string;
  labels_url: string;
  id: number;
  node_id: string;
  number: number;
  state: "closed" | "open";
  title: string;
  description: string | null;
  creator: Mannequin | Person;
  open_issues: number;
  closed_issues: number;
  created_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
  due_on: string | null;
};
/** The body of `E` with one of its actions: `labeled` has its `label`. */
export type Acted<E extends WebhookEventName, A extends string> = Envelope<E> &
  Omit<EventBodies[E], "action"> & { readonly action: A } & (E extends
    | "issues"
    | "pull_request"
    ? A extends keyof DetailOf
      ? DetailOf[A]
      : unknown
    : unknown);
/** Which of those each action names. */
export interface DetailOf {
  labeled: Pick<Details, "label">;
  unlabeled: Pick<Details, "label">;
  assigned: Pick<Details, "assignee">;
  unassigned: Pick<Details, "assignee">;
  milestoned: Pick<Details, "milestone">;
  demilestoned: Pick<Details, "milestone">;
  typed: Pick<Details, "type">;
  untyped: Partial<Pick<Details, "type">>;
  review_requested: Partial<
    Pick<Details, "requested_reviewer" | "requested_team">
  >;
  review_request_removed: Partial<
    Pick<Details, "requested_reviewer" | "requested_team">
  >;
  synchronize: Pick<Details, "before" | "after">;
  dequeued: Pick<Details, "reason">;
  auto_merge_disabled: Pick<Details, "reason">;
}
/** What one action on an issue or a pull request names beside it. */
export interface Details {
  /** A label deleted since has only what the event kept of it. */
  readonly label: Label | { readonly name: string };
  readonly assignee: Person;
  /** A milestone deleted since has only what the event kept of it. */
  readonly milestone: Milestone | { readonly number: number };
  /** An issue type its organization has deleted since has only its name. */
  readonly type: IssueType | { readonly name: string };
  /** The Person or agent asked; a team is `requested_team`. */
  readonly requested_reviewer: Person;
  readonly requested_team: { readonly id: number };
  /** The head commit before the push, and after it. */
  readonly before: string | null;
  readonly after: string | null;
  readonly reason: string | null;
}
export type IssueType = {
  id: number;
  node_id: string;
  name: string;
  description: string | null;
  color: string | null;
  created_at: string | null;
  updated_at: string | null;
  is_enabled: boolean;
};
export interface HookChange {
  path: string;
  status: "A" | "M" | "D" | "R";
  /** A rename's old path. */
  from?: string;
  oldOid?: string;
  newOid?: string;
  /** How big the file is after the push, in bytes, whatever its size. A deletion and a submodule have none. */
  size?: number;
  /** The text before (D, M, R), for a hook with `content: true`, within the caps. */
  old?: string;
  /** The text after (A, M, R). */
  new?: string;
  /** What the push leaves isn't text, such as a photo, so there's no `new`. An `old` that wasn't text is only absent. */
  binary?: true;
  /** A side left out over a cap (a `partial` hook only; any other is refused before it runs). */
  omitted?: "size" | "total" | "unreadable";
  /**
   * Only on what a later commit of the same push changed again or deleted: the commit that brings this version of
   * the file. The branch doesn't end with it, but its history has it.
   */
  commit?: string;
}
/** An open pull request a `push` hook sees (`e.pulls`): one from its ref, or into it. */
export interface PushedPull {
  number: number;
  title: string;
  /** Branch names, as GitHub's pull request `head.ref` and `base.ref` say them. */
  head: string;
  base: string;
  draft: boolean;
}
/** A release that's out. */
export type ReleaseEvent = BodyOf<"release.published"> & {
  readonly event: "release.published";
  /** The issues its commits name, those past the last release: open ones first, at most 100. */
  readonly issues: readonly ReleasedIssue[];
  /** Some were left out: over 100 issues, or over 1,000 commits. */
  readonly issues_truncated: boolean;
};
/** An issue the commits of a release name, for a hook on `release.published` (`e.issues`). */
export interface ReleasedIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  /** Logins. */
  assignees: string[];
  /** The commits that name it, newest first, at most RELEASED_COMMITS. */
  commits: ReleasedCommit[];
}
/** A commit that names an issue, in a release that's out. */
export interface ReleasedCommit {
  sha: string;
  /** Its subject. */
  title: string;
  /** Who its author line says; `login` is null when their address isn't an account's here. */
  author: { name: string; login: string | null };
}
/** A push, for a hook with `work: true`. */
export type PushWithWork = PushEvent & {
  readonly work: readonly PushedWork[];
  readonly work_truncated: boolean;
};
/**
 * Other work a `push` hook with `work: true` sees (`e.work`): a live branch here, or an open pull
 * request's head, changing paths this push changed, as the overlaps rows hold it.
 */
export interface PushedWork {
  /** The full ref: `refs/heads/<branch>` or `refs/pull/<n>/head`. */
  ref: string;
  /** The branch's name; null for refs/pull/<n>/head. */
  branch: string | null;
  /** Its open pull request here; null when it has none. */
  pull: number | null;
  /** The login of whoever last pushed it; null when no account did. */
  by: string | null;
  /** The paths it shares with this push, sorted, at most PUSHED_WORK_PATHS. */
  paths: string[];
  /** How many more shared paths there are past `paths`. */
  more: number;
  /** When it was last pushed, ISO 8601. */
  pushed_at: string;
}
export interface ScheduleEvent {
  readonly event: "schedule";
  readonly schedule: Schedule;
  /** When it was due, ISO 8601. */
  readonly due_at: string;
  readonly repository: Repository;
  /** The repository's bot, since nobody acted. */
  readonly sender: BodyOf<"issues">["sender"];
}
/**
 * When a `schedule` hook runs, in UTC: `every` hour at `at` ":MM", or every day, or every Monday, at
 * `at` "HH:MM". Stored with `at` filled in (":00", "00:00") when the file left it out.
 */
export interface Schedule {
  every: Every;
  at: string;
}
/** What a `pre-receive` hook answers: nothing passes, `{refuse}` refuses with what the pusher reads. */
export type PreReceiveAnswer =
  | { readonly refuse: string }
  | null
  | undefined
  | void;
/** Runs the hooks beneath this one: null when they pass. */
export type Next = (
  e?: PreReceiveEvent,
) => Promise<{ readonly refuse: string; readonly by: string } | null>;
/** What a `pre-receive` hook judges. */
export interface PreReceiveEvent {
  event: "pre-receive";
  ref: string;
  old: string;
  new: string;
  pusher: { name: string; kind: string };
  changes: HookChange[];
  /** Some changes this hook covers were left out (a `partial` hook only). */
  truncated: boolean;
}
export type PreReceiveHook = (
  $: Pick<Dollar, "log">,
  e: PreReceiveEvent,
  next: Next,
) => PreReceiveAnswer | Promise<PreReceiveAnswer>;
export type Hook<E> = ($: Dollar, e: E) => void | Promise<void>;
export interface PreReceiveAdded {
  /** Answers instead when the hook throws; without it, a throw refuses the push. */
  catch(
    handler: (
      error: unknown,
      ...rest: Parameters<PreReceiveHook>
    ) => ReturnType<PreReceiveHook>,
  ): void;
}
export interface Added<E> {
  /** Runs instead when the hook throws; without it, the run does nothing and says so. */
  catch(
    handler: (error: unknown, $: Dollar, e: E) => void | Promise<void>,
  ): void;
}
/** What a hook can be on: something that happened, a push before it lands, or a time. */
export type EventName = "pre-receive" | "schedule" | HappenedName;
/** What says when a hook on `N` runs, and what it may do. */
export type MatcherOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveMatcher
  : N extends "schedule"
    ? ScheduleMatcher
    : N extends "push"
      ? PushMatcher
      : EventMatcher;
/** The hook itself: `($, e)`, and `next` before a push lands. */
export type HookOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveHook
  : N extends "schedule"
    ? Hook<ScheduleEvent>
    : N extends HappenedName
      ? Hook<EventOf<N>>
      : never;
export type AddedOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveAdded
  : N extends "schedule"
    ? Added<ScheduleEvent>
    : N extends HappenedName
      ? Added<EventOf<N>>
      : never;
/** Adds a hook: `on(event, matcher?, hook)`. */
export interface On {
  <N extends Exclude<EventName, "schedule">>(
    event: N,
    hook: HookOf<N>,
  ): AddedOf<N>;
  (
    event: "push",
    matcher: PushMatcher & { readonly work: true },
    hook: Hook<PushWithWork>,
  ): Added<PushWithWork>;
  <N extends EventName>(
    event: N,
    matcher: MatcherOf<N>,
    hook: HookOf<N>,
  ): AddedOf<N>;
}
/** What a mod's file exports: `export const register: Register = (on) => { … }`. */
export type Register = (on: On) => void | Promise<void>;
export type PushedRepository = {
  archive_url: string;
  assignees_url: string;
  blobs_url: string;
  branches_url: string;
  collaborators_url: string;
  comments_url: string;
  commits_url: string;
  compare_url: string;
  contents_url: string;
  contributors_url: string;
  deployments_url: string;
  downloads_url: string;
  events_url: string;
  forks_url: string;
  git_commits_url: string;
  git_refs_url: string;
  git_tags_url: string;
  hooks_url: string;
  issue_comment_url: string;
  issue_events_url: string;
  issues_url: string;
  keys_url: string;
  labels_url: string;
  languages_url: string;
  merges_url: string;
  milestones_url: string;
  notifications_url: string;
  pulls_url: string;
  releases_url: string;
  stargazers_url: string;
  statuses_url: string;
  subscribers_url: string;
  subscription_url: string;
  tags_url: string;
  teams_url: string;
  trees_url: string;
  id: number;
  node_id: string;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  description: string | null;
  fork: boolean;
  url: string;
  git_url: string;
  ssh_url: null;
  clone_url: string;
  svn_url: null;
  mirror_url: null;
  homepage: string | null;
  size: number;
  stargazers_count: number;
  watchers_count: number;
  forks_count: number;
  open_issues_count: number;
  forks: number;
  open_issues: number;
  watchers: number;
  license: null;
  is_template: boolean;
  web_commit_signoff_required: boolean;
  custom_properties: {};
  language: null;
  has_issues: boolean;
  has_projects: boolean;
  has_wiki: boolean;
  has_pages: boolean;
  has_downloads: boolean;
  archived: boolean;
  disabled: boolean;
  visibility: "internal" | "private" | "public";
  topics: readonly string[];
  default_branch: string | null;
  updated_at: string | null;
  owner: {
    login: string;
    id: number;
    node_id: string;
    avatar_url: string;
    gravatar_id: string;
    url: string;
    html_url: string;
    followers_url: string;
    following_url: string;
    gists_url: string;
    starred_url: string;
    subscriptions_url: string;
    organizations_url: string;
    repos_url: string;
    events_url: string;
    received_events_url: string;
    type: AccountType;
    site_admin: boolean;
    agent_owner?: AgentOwner | null;
    name: string;
    email: string;
  };
  created_at: number | null;
  pushed_at: number | null;
  stargazers: number;
  master_branch: string | null;
};
export type OrgListShape = {
  login: string;
  id: number;
  node_id: string;
  url: string;
  repos_url: string;
  events_url: string;
  hooks_url: string;
  issues_url: string;
  members_url: string;
  public_members_url: string;
  avatar_url: string;
  description: null;
  role?: "admin" | "member";
};
export type SimpleUser = Person;
export type PushPayload = {
  ref: string;
  before: string;
  after: string;
  created: boolean;
  deleted: boolean;
  forced: boolean;
  base_ref: null;
  compare: string;
  commits: {
    added: string[];
    removed: string[];
    modified: string[];
    id: string;
    tree_id: string;
    distinct: boolean;
    message: string;
    timestamp: string | null;
    url: string;
    author: {
      name: string;
      email: string;
      date: string | null;
      username?: string;
    };
    committer: {
      name: string;
      email: string;
      date: string | null;
      username?: string;
    };
  }[];
  head_commit: {
    added: string[];
    removed: string[];
    modified: string[];
    id: string;
    tree_id: string;
    distinct: boolean;
    message: string;
    timestamp: string | null;
    url: string;
    author: {
      name: string;
      email: string;
      date: string | null;
      username?: string;
    };
    committer: {
      name: string;
      email: string;
      date: string | null;
      username?: string;
    };
  } | null;
  pusher: GitIdentity | { name: string };
};
export type CreatePayload = {
  ref: string;
  ref_type: "branch" | "tag";
  master_branch: string;
  description: string | null;
  pusher_type: string;
};
export type DeletePayload = {
  ref: string;
  ref_type: "branch" | "tag";
  pusher_type: string;
};
export type RepoMinimalShape = {
  archive_url: string;
  assignees_url: string;
  blobs_url: string;
  branches_url: string;
  collaborators_url: string;
  comments_url: string;
  commits_url: string;
  compare_url: string;
  contents_url: string;
  contributors_url: string;
  deployments_url: string;
  downloads_url: string;
  events_url: string;
  forks_url: string;
  git_commits_url: string;
  git_refs_url: string;
  git_tags_url: string;
  hooks_url: string;
  issue_comment_url: string;
  issue_events_url: string;
  issues_url: string;
  keys_url: string;
  labels_url: string;
  languages_url: string;
  merges_url: string;
  milestones_url: string;
  notifications_url: string;
  pulls_url: string;
  releases_url: string;
  stargazers_url: string;
  statuses_url: string;
  subscribers_url: string;
  subscription_url: string;
  tags_url: string;
  teams_url: string;
  trees_url: string;
  id: number;
  node_id: string;
  name: string;
  full_name: string;
  owner: Person;
  html_url: string;
  url: string;
  git_url: string;
  clone_url: string;
  private: boolean;
  visibility: "internal" | "private" | "public";
};
export type StatusPayload = {
  url: string;
  avatar_url: null;
  id: number;
  node_id: string;
  state: StatusState;
  description: string | null;
  target_url: string | null;
  context: string;
  created_at: string | null;
  updated_at: string | null;
  creator: Person;
  sha: string;
  name: string;
  commit: {
    sha: string;
    node_id: string;
    commit: {
      author: { name: string; email: string; date: string | null };
      committer: { name: string; email: string; date: string | null };
      message: string;
      tree: { sha: string; url: string };
      url: string;
      comment_count: number;
      verification: {
        verified: boolean;
        reason: string;
        signature: null;
        payload: null;
        verified_at: null;
      };
    };
    url: string;
    html_url: string;
    comments_url: string;
    author: Person | null;
    committer: Person | null;
    parents: { sha: string; url: string; html_url: string }[];
  } | null;
  branches: {
    name: string;
    commit: { sha: string; url: string };
    protected: boolean;
  }[];
};
export type ThreadShape = {
  id: number;
  node_id: string;
  url: string;
  path: string;
  line: number | null;
  start_line: number | null;
  side: DiffSide;
  original_line: number | null;
  original_commit_id: string;
  commit_id: string;
  is_outdated: boolean;
  is_resolved: boolean;
  resolved_by: Mannequin | Person | null;
  resolved_at: string | null;
  comments: ReviewComment[];
  total_comments: number;
};
export type ReleasePayload = {
  action: string;
  changes?: Readonly<Record<string, unknown>>;
  release: {
    url: string;
    html_url: string;
    assets_url: string;
    upload_url: string;
    tarball_url: string;
    zipball_url: string;
    id: number;
    node_id: string;
    tag_name: string;
    target_commitish: string;
    name: string | null;
    body: string | null;
    draft: boolean;
    prerelease: boolean;
    created_at: string | null;
    published_at: string | null;
    author: Mannequin | Person;
    assets: {
      url: string;
      browser_download_url: string;
      id: number;
      node_id: string;
      name: string;
      label: string;
      state: string;
      content_type: string;
      size: number;
      download_count: number;
      created_at: string | null;
      updated_at: string | null;
      uploader: Person;
    }[];
  };
};
export type WorkflowJobPayload = {
  workflow_job: {
    id: number;
    run_id: number | null;
    run_url: string;
    run_attempt: number | null;
    node_id: string;
    head_sha: string;
    head_branch: string | null;
    url: string;
    html_url: string;
    status: CiStatus;
    conclusion: CiConclusion | null;
    created_at: string | null;
    started_at: string | null;
    completed_at: string | null;
    name: string;
    steps: {
      name: string;
      status: CiStatus;
      conclusion: CiConclusion | null;
      number: number;
      started_at: string | null;
      completed_at: string | null;
    }[];
    check_run_url: string;
    labels: string[];
    runner_id: null;
    runner_name: string | null;
    runner_group_id: null;
    runner_group_name: null;
    workflow_name: string | null;
    logs_url: string;
    log: {
      complete: boolean;
      parts: number;
      live_url: string;
      expired_at: null;
    };
    key: string | null;
    needs: readonly string[];
    archived_at: null;
    summary_url: string | null;
    cause: string | null;
  };
};
export type CheckSuitePayload = {
  check_suite: {
    id: number;
    node_id: string;
    head_branch: string | null;
    head_sha: string;
    status: CiStatus;
    conclusion: CiConclusion | null;
    url: string;
    before: null;
    after: string;
    app:
      | { id: number; slug: string; name: string; owner: null }
      | { id: number; slug: string; name: string; owner: Person };
    created_at: string | null;
    updated_at: string | null;
    rerequestable: boolean;
    runs_rerequestable: boolean;
    latest_check_runs_count: number;
    check_runs_url: string;
    repository: {
      id: number;
      node_id: string;
      name: string;
      full_name: string;
      owner: { login: string };
      html_url: string;
      url: string;
    };
    workflow_run_id: number | null;
    pull_requests: {
      url: string;
      id: number;
      number: number;
      head: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
      base: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
    }[];
    head_commit: {
      id: string;
      tree_id: string;
      message: string;
      timestamp: string | null;
      author: { name: string; email: string };
      committer: { name: string; email: string };
    } | null;
  };
};
export type CheckRunPayload = {
  check_run: {
    id: number;
    head_sha: string;
    node_id: string;
    external_id: string;
    url: string;
    html_url: string;
    details_url: string | null;
    status: CiStatus;
    conclusion: CiConclusion | null;
    started_at: string | null;
    completed_at: string | null;
    output: {
      title: string | null;
      summary: string | null;
      text: string | null;
      annotations_count: number;
      annotations_url: string;
      annotations_dropped: number;
      annotations_expired_at: string | null;
    };
    name: string;
    archived_at: null;
    app:
      | { id: number; slug: string; name: string; owner: null }
      | { id: number; slug: string; name: string; owner: Person };
    creator: Person;
    workflow_run_id: number | null;
    workflow_name?: string | null;
    event?: string | null;
    pull_requests: {
      url: string;
      id: number;
      number: number;
      head: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
      base: {
        ref: string;
        sha: string;
        repo: { id: number; url: string; name: string };
      };
    }[];
    check_suite:
      | { id: number }
      | {
          id: number;
          node_id: string;
          head_branch: string | null;
          head_sha: string;
          status: CiStatus;
          conclusion: CiConclusion | null;
          url: string;
          before: null;
          after: string;
          app:
            | { id: number; slug: string; name: string; owner: null }
            | { id: number; slug: string; name: string; owner: Person };
          created_at: string | null;
          updated_at: string | null;
          rerequestable: boolean;
          runs_rerequestable: boolean;
          latest_check_runs_count: number;
          check_runs_url: string;
          repository: {
            id: number;
            node_id: string;
            name: string;
            full_name: string;
            owner: { login: string };
            html_url: string;
            url: string;
          };
          workflow_run_id: number | null;
          pull_requests: {
            url: string;
            id: number;
            number: number;
            head: {
              ref: string;
              sha: string;
              repo: { id: number; url: string; name: string };
            };
            base: {
              ref: string;
              sha: string;
              repo: { id: number; url: string; name: string };
            };
          }[];
        };
  };
};
export type ProtectionPayload = {
  action: string;
  changes?: {
    [k: string]: {
      from: string | number | boolean | never[] | readonly string[];
    };
  };
  rule: {
    pull_request_reviews_enforcement_level: "everyone" | "non_admins" | "off";
    required_approving_review_count: number;
    dismiss_stale_reviews_on_push: boolean;
    require_code_owner_review: boolean;
    require_last_push_approval: boolean;
    authorized_dismissal_actors_only: boolean;
    ignore_approvals_from_contributors: boolean;
    required_status_checks: readonly string[];
    required_status_checks_enforcement_level: "everyone" | "non_admins" | "off";
    strict_required_status_checks_policy: boolean;
    signature_requirement_enforcement_level: "everyone" | "non_admins" | "off";
    linear_history_requirement_enforcement_level:
      | "everyone"
      | "non_admins"
      | "off";
    admin_enforced: boolean;
    allow_force_pushes_enforcement_level: string;
    allow_deletions_enforcement_level: string;
    merge_queue_enforcement_level: "everyone" | "non_admins" | "off";
    required_deployments_enforcement_level: "everyone" | "non_admins" | "off";
    required_conversation_resolution_level: "everyone" | "non_admins" | "off";
    lock_branch_enforcement_level: "everyone" | "non_admins" | "off";
    create_protected: boolean;
    authorized_actors_only: boolean;
    authorized_actor_names: never[];
    enforcement: string;
    id: number;
    repository_id: number;
    name: string;
    updated_at: string;
  };
};
