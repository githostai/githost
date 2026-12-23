// What each webhook event's body holds, by the event's name: the types whoever writes a mod's hook
// programs against (docs/using/mods.md, "Types"), and what the builders of those bodies are checked
// by (apps/repo/src/webhooks/webhooks-body.ts), so the two can't part. Each shape is what its
// function returns: nothing here is said a second time.
import type {
  checkRunPayload,
  checkSuitePayload,
  statusPayload,
  workflowJobPayload,
  workflowRunPayload,
} from "./ci.ts";
import type {
  commentShape,
  issueShape,
  issueTypeShape,
  labelShape,
  milestoneShape,
} from "./issues.ts";
import type { orgListShape } from "./orgs.ts";
import type { person } from "./people.ts";
import type { protectionPayload } from "./protection.ts";
import type {
  HookReviewState,
  pullShape,
  reviewCommentShape,
  reviewShape,
  threadShape,
} from "./pulls.ts";
import type { createPayload, deletePayload, pushPayload } from "./push.ts";
import type { releasePayload } from "./releases.ts";
import type { repoMinimalShape } from "./repos.ts";
import type { simpleUser } from "./users.ts";
import type {
  Changes,
  pushedRepository,
  repositoryObject,
  WEBHOOK_EVENTS,
  WebhookEventName,
} from "./webhooks.ts";

export type { Changes };
export type Person = ReturnType<typeof person>;
export type Issue = ReturnType<typeof issueShape>;
export type Comment = ReturnType<typeof commentShape>;
export type Label = ReturnType<typeof labelShape>;
export type Milestone = ReturnType<typeof milestoneShape>;
export type IssueType = ReturnType<typeof issueTypeShape>;
export type PullRequest = ReturnType<typeof pullShape>;
export type Review = ReturnType<typeof reviewShape>;
export type ReviewComment = ReturnType<typeof reviewCommentShape>;
export type Repository = ReturnType<typeof repositoryObject>;

interface Edited {
  readonly changes?: Changes | undefined;
}
interface EditedOwn {
  /** What an edit replaced, by what was edited. */
  readonly changes?: Readonly<Record<string, unknown>> | undefined;
}

/** What one action on an issue or a pull request names beside it. */
interface Details {
  /** A label deleted since has only what the event kept of it. */
  readonly label: Label | { readonly name: string };
  readonly assignee: Person;
  /** A milestone deleted since has only what the event kept of it. */
  readonly milestone: Milestone | { readonly number: number };
  /** An issue type its organization has deleted since has only its name. */
  readonly type: IssueType | { readonly name: string };
  /** The person or agent asked; a team is `requested_team`. */
  readonly requested_reviewer: Person;
  readonly requested_team: { readonly id: number };
  /** The head commit before the push, and after it. */
  readonly before: string | null;
  readonly after: string | null;
  readonly reason: string | null;
}
/** Which of those each action names. */
interface DetailOf {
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

/** One end of a link between two issues: all null when that issue is in another repository. */
interface SubIssues {
  readonly parent_issue_id: number | null;
  readonly parent_issue: Issue | null;
  readonly parent_issue_repo: Repository | null;
  readonly sub_issue_id: number | null;
  readonly sub_issue: Issue | null;
  readonly sub_issue_repo: Repository | null;
}
interface Dependencies {
  readonly blocked_issue_id: number | null;
  readonly blocked_issue: Issue | null;
  /** Said on the blocker's event (`blocking_*`); null: another repository's. */
  readonly blocked_issue_repo?: Repository | null | undefined;
  readonly blocking_issue_id: number | null;
  readonly blocking_issue: Issue | null;
  /** Said on the blocked issue's event (`blocked_by_*`); null: another repository's. */
  readonly blocking_issue_repo?: Repository | null | undefined;
}

type Who = Pick<Person, "login" | "id" | "type">;

/** Ours: who pushed, for whom, and the sessions the new commits came from. */
export interface PushProvenance {
  readonly pushed_by: Who & { readonly kind: "agent" | "user" };
  readonly on_behalf_of: Pick<Person, "login" | "id"> | null;
  /** The agent's makers, up to a person. */
  readonly chain: readonly Who[];
  readonly session: string | null;
  readonly sessions: readonly string[];
  readonly sessions_truncated: boolean;
}

type RunBody = ReturnType<typeof workflowRunPayload>;
type RunRepository = Pick<
  Repository,
  "id" | "name" | "full_name" | "private" | "description" | "fork" | "html_url"
>;

/** Each event's own part of its body, beside `action`, `repository`, `organization` and `sender`. */
export interface EventBodies {
  push: ReturnType<typeof pushPayload> & {
    /** Ours: why the ref moved (a push, a merge, a release's tag). */
    readonly reason: string | null;
    readonly provenance: PushProvenance | null;
  };
  create: ReturnType<typeof createPayload>;
  delete: ReturnType<typeof deletePayload>;
  fork: {
    readonly forkee: Omit<ReturnType<typeof repoMinimalShape>, "fork"> & {
      readonly fork: boolean;
      readonly default_branch: string;
    };
  };
  status: ReturnType<typeof statusPayload>;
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
    readonly thread: ReturnType<typeof threadShape>;
    readonly pull_request: PullRequest;
  };
  release: Omit<ReturnType<typeof releasePayload>, "action" | "changes"> &
    EditedOwn;
  repository: EditedOwn;
  workflow_run: Omit<RunBody, "workflow_run"> & {
    readonly workflow_run: RunBody["workflow_run"] & {
      readonly repository: RunRepository;
      readonly head_repository: RunRepository;
    };
  };
  workflow_job: ReturnType<typeof workflowJobPayload>;
  check_suite: ReturnType<typeof checkSuitePayload>;
  check_run: ReturnType<typeof checkRunPayload>;
  label: EditedOwn & { readonly label: Label };
  milestone: EditedOwn & { readonly milestone: Milestone };
  branch_protection_rule: Omit<ReturnType<typeof protectionPayload>, "action">;
  member: {
    readonly member: Person;
    /** The role given, or what it replaced. */
    readonly changes?: Readonly<Record<string, unknown>> | undefined;
  };
  provenance: {
    readonly session: string;
    readonly commits: readonly string[];
  };
  budget: {
    /** Whose budget it is. */
    readonly budget: Who;
    readonly issue: {
      readonly number: number | null;
      readonly title: string | null;
    };
  };
}

/** What a builder of `E`'s own part answers: with whichever details its action names. */
export type BuiltBody<E extends WebhookEventName> = EventBodies[E] &
  (E extends "issues" | "pull_request" ? Partial<Details> : unknown);

type ActionOf<E extends WebhookEventName> = (typeof WEBHOOK_EVENTS)[E][number];

/** What every body holds beside the event's own part. */
interface Envelope<E extends WebhookEventName> {
  readonly repository: E extends "push"
    ? ReturnType<typeof pushedRepository>
    : Repository;
  /** The organization that owns the repository, when one does. */
  readonly organization?: ReturnType<typeof orgListShape> | undefined;
  /** Who did it. */
  readonly sender: ReturnType<typeof simpleUser>;
}

/** The body of `E` with one of its actions: `labeled` has its `label`. */
type Acted<E extends WebhookEventName, A extends string> = Envelope<E> &
  Omit<EventBodies[E], "action"> & { readonly action: A } & (E extends
    | "issues"
    | "pull_request"
    ? A extends keyof DetailOf
      ? DetailOf[A]
      : unknown
    : unknown);

/** `E`'s body: one for each of its actions, told apart by `action`. */
type AnyAction<E extends WebhookEventName> = [ActionOf<E>] extends [never]
  ? Envelope<E> & EventBodies[E]
  : { [A in ActionOf<E>]: Acted<E, A> }[ActionOf<E>];

/** The body the event `N` carries: `issues` any of its actions', `issues.labeled` that one's. */
export type BodyOf<N extends string> = N extends WebhookEventName
  ? AnyAction<N>
  : N extends `${infer E extends WebhookEventName}.${infer A}`
    ? Acted<E, A>
    : never;
