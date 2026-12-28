// The Project Domain's contract (docs/contributing/projects.md): GitHub's Projects
// (v2), one object per Project, `p<id>`. A Project is owned by a person or an organization, holds its
// fields (Title and Status built in; text, number, date, single select and iteration), and its items:
// issues and pull requests from any repository its owner's people can read, and drafts. Each item keeps
// a copy of its content's facts, so a page of a Project is one call, whatever the repositories.
//
// Values cross the object's edge as JSON, so absence there is GitHub's `null`.
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Issues from "../issues/issues.ts";

/** The object's name for Project `id`. */
const projectName = (id: number): string => "p" + String(id);

/** A Project's roles, GitHub's: what its people may do. */
type ProjectRole = "read" | "write" | "admin";

/** What a role may do, ranked: none below read. */
const ROLE_RANK: Readonly<Record<ProjectRole | "none", number>> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
};

/** A caller's permission on a repository, as its Repo's GET / answers it (Repo.View's). */
type RepoPermission = "read" | "triage" | "write" | "maintain" | "admin";

const REPO_RANK: Readonly<Record<RepoPermission, number>> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

/**
 * Who the caller is to a Project's owner. "reader": an org's agent, or a person's fine-grained token,
 * that reads its Projects only, where the base role lets members read. "owner-reader": an owner on a
 * token that reads Projects only: every one, whatever its base role.
 */
type ProjectStanding =
  | "owner"
  | "owner-reader"
  | "member"
  | "reader"
  | "outside";

/**
 * `GET /projects/standing`'s answer, for a front that lists the owner's Projects: the standing, and what a Project
 * may give the caller besides, so that a list shows them what the Project would let them open.
 */
interface ListStanding {
  readonly standing: ProjectStanding;
  /** The organization's teams they're in, as a person (at most 100: past that a list shows less). */
  readonly teams: readonly number[];
  /**
   * Whom a Project may name, and `rolesEndedAt`: a role given then or before counts no more. Null for an owner, who
   * needs none, and for a token that a role by name gives nothing (`cap` "none"). Somebody outside has it too: a
   * Project may name them, and nothing else of the owner's opens to them by it.
   */
  readonly named: {
    readonly accountId: number;
    readonly since: number;
  } | null;
}

/** The owner's Tenant's answer (POST /projects/standing): the standing, and which of the repositories asked the caller reads. */
interface StandingAnswer {
  readonly standing: ProjectStanding;
  readonly readable: readonly number[];
  /**
   * Of the repositories asked about, those whose owners weren't asked (projects-domain.ts portsOf:
   * MAX_OWNERS_ASKED): their items are hidden, and say only why.
   */
  readonly unasked: readonly number[];
  /**
   * The highest Project role an agent's token lets a collaborator's role give it, by their
   * organization_projects ("none" without it); null for anyone else, and for an agent neither bounds.
   */
  readonly cap: "read" | "write" | "none" | null;
  /**
   * For an agent outside only because no owner has made it a member, what tells it so (TenantAuth.membersOnly):
   * a Project the owner's members see answers it with this, and not a stranger's 404. Null otherwise.
   */
  readonly membersOnly: string | null;
  /**
   * Of the teams asked about (the Project's own, ≤ MAX_TEAM_COLLABORATORS), those the caller is in,
   * as a person: an agent is in none, and a person's Tenant has no teams.
   */
  readonly teams: readonly number[];
  /**
   * A role the Project gave the caller by name at this time or before counts no more: when they, or whoever
   * their agent answers to, last left the organization, and ROLES_BLOCKED while they're blocked. 0: every one counts.
   */
  readonly rolesEndedAt: number;
}

/** `rolesEndedAt` of somebody blocked: no role given by name counts, whenever it was given. */
const ROLES_BLOCKED = Number.MAX_SAFE_INTEGER;

/** `POST /projects/roles-changing`: whose roles by name on a Project are about to change, and what each holds before it. */
interface RolesChanging {
  readonly projectId: number;
  readonly number: number;
  /** Who changes them. */
  readonly by: number;
  readonly were: readonly {
    readonly accountId: number;
    readonly from: ProjectRole | null;
  }[];
}

/** `GET /roles-given`: the roles the accounts asked about hold by name, and what the Project gives besides. */
interface RolesGiven {
  readonly roles: readonly {
    readonly accountId: number;
    readonly role: ProjectRole;
  }[];
  readonly base: ProjectRole | "none";
  readonly public: boolean;
  readonly teams: readonly TeamCollaborator[];
}

/** `POST /projects/roles-ended`'s answer: of the accounts asked about, those with a `rolesEndedAt`. */
interface RolesEndedAnswer {
  readonly ended: readonly {
    readonly accountId: number;
    readonly at: number;
  }[];
}

/** The most repositories one standing call asks about. */
const MAX_STANDING_REPOS = 1000;
/**
 * The most owners whose Tenants a standing call asks which of their repositories the caller reads:
 * the Project's owner, and the two others with the most repositories among the items asked about. A
 * Tenant answers only for its own, so an item from a fourth owner's repository is hidden, unless
 * that owner's answer is remembered (OWNER_ANSWER_MS): POST /owners/check asks the next ones.
 */
const MAX_OWNERS_ASKED = 3;

/**
 * How long another owner's answer for one caller's credential is remembered, in the Project object's
 * memory, from when it answered: a page asks fresh only MAX_OWNERS_ASKED, and checking more owners
 * (POST /owners/check) lets the next page show their items. The Project's owner is never remembered.
 */
const OWNER_ANSWER_MS = 30_000;

/** The most remembered answers one Project object holds, the oldest dropped first. */
const MAX_OWNER_ANSWERS = 1000;

/** What checking the next owners did: how many owners with items here are still unchecked for the caller. */
interface OwnersChecked {
  readonly left: number;
}

/**
 * Which other owners a standing call asks beside the Project's own:
 * - `read`: the two with the most repositories here, for a page that shows the rest as unasked.
 * - `inOrder`: the two whose repositories come first in those asked about, for a page that ends
 *   before the first item it couldn't ask about (ItemsQuery.whole).
 * - `whole`: the next three, for an answer that needs every owner's. While some are left their
 *   answers are remembered (OWNER_ANSWER_MS), so the next call goes on from them.
 * - `check`: the next three, always remembered (POST /owners/check).
 */
type OwnersAsk = "read" | "inOrder" | "whole" | "check";

/** A repository's address as it is now: its owner's login and its name. */
interface RepoAddress {
  readonly owner: string;
  readonly repo: string;
}

/**
 * What a standing call says of its owners: how many other owners these repositories have (`owners`),
 * and how many of them it neither remembered nor had room to ask (`left`). And each repository's
 * address, by its id, from the directory rows that said whose it is.
 */
interface OwnersAsked extends OwnersChecked {
  readonly owners: number;
  readonly addresses: ReadonlyMap<number, RepoAddress>;
  /** Each person asked about (PeopleAsk's `ids`), by id, to their login now. */
  readonly named: ReadonlyMap<number, string>;
  /** Each login asked about (PeopleAsk's `logins`), lowercased, to whose account it is now. */
  readonly logins: ReadonlyMap<string, number>;
}

/**
 * The people a standing call names in the same directory batch: those on the items about to be shown
 * (`ids`, at most MAX_PEOPLE_NAMED), whose copies may have an old login, and the logins a filter
 * names (`logins`, at most MAX_FILTER_LOGINS), which may be old ones.
 */
interface PeopleAsk {
  readonly ids: readonly number[];
  readonly logins: readonly string[];
}

/** The most people a standing call names: past it, the rest show the login their copy has. */
const MAX_PEOPLE_NAMED = 2000;

/** The most logins of a filter a standing call resolves: past it, the rest match by name. */
const MAX_FILTER_LOGINS = 100;

/**
 * The calls past one for each MAX_OWNERS_ASKED owners that a whole read goes on checking for: room
 * for answers that expired or were lost with the object's memory. Past it, the read says it can't
 * be done rather than hand out cursors for good.
 */
const SPARE_CHECKS = 3;

/** An account as a Project shows it: a creator, an assignee. */
interface ProjectPerson {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Organization" | "Bot";
}

/** A collaborator: a person or an agent given a role on the Project itself (updateProjectV2Collaborators). */
interface Collaborator {
  readonly person: ProjectPerson;
  readonly role: ProjectRole;
}

/** One collaborator's change: a role given, or "none" taking it away (GitHub's NONE). */
interface CollaboratorSet {
  readonly person: ProjectPerson;
  readonly role: ProjectRole | "none";
}

/** A Project's collaborators, at most. */
const MAX_COLLABORATORS = 100;

/** One of its organization's teams given a role on the Project (GitHub's Manage access, Teams). */
interface TeamCollaborator {
  readonly teamId: number;
  readonly role: ProjectRole;
}

/** One team's change: a role given, or "none" taking it away. */
interface TeamCollaboratorSet {
  readonly teamId: number;
  readonly role: ProjectRole | "none";
}

/**
 * The most teams a Project gives a role: the standing call asks which of them the caller is in, so
 * the check is exact however many teams the caller is in.
 */
const MAX_TEAM_COLLABORATORS = 100;

/** GitHub's ProjectV2FieldType: the kinds of field a Project has. */
type FieldType =
  | "TITLE"
  | "ASSIGNEES"
  | "LABELS"
  | "LINKED_PULL_REQUESTS"
  | "MILESTONE"
  | "REPOSITORY"
  | "REVIEWERS"
  | "PARENT_ISSUE"
  | "SUB_ISSUES_PROGRESS"
  | "ISSUE_TYPE"
  | "TEXT"
  | "NUMBER"
  | "DATE"
  | "SINGLE_SELECT"
  | "MULTI_SELECT"
  | "ITERATION";

/** The kinds a person can add (GitHub's ProjectV2CustomFieldType). */
type CustomFieldType =
  | "TEXT"
  | "NUMBER"
  | "DATE"
  | "SINGLE_SELECT"
  | "MULTI_SELECT"
  | "ITERATION";

const CUSTOM_TYPES: readonly CustomFieldType[] = [
  "TEXT",
  "NUMBER",
  "DATE",
  "SINGLE_SELECT",
  "MULTI_SELECT",
  "ITERATION",
];

/** GitHub's ProjectV2SingleSelectFieldOptionColor. */
type OptionColor =
  | "BLUE"
  | "GRAY"
  | "GREEN"
  | "ORANGE"
  | "PINK"
  | "PURPLE"
  | "RED"
  | "YELLOW";

const COLORS: readonly OptionColor[] = [
  "BLUE",
  "GRAY",
  "GREEN",
  "ORANGE",
  "PINK",
  "PURPLE",
  "RED",
  "YELLOW",
];

/** A single select's option: its id is a string, GitHub's, stable through renames. */
interface FieldOption {
  readonly id: string;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/** One iteration of an iteration field: `startDate` is `YYYY-MM-DD`, `duration` in days. */
interface FieldIteration {
  readonly id: string;
  readonly title: string;
  readonly startDate: string;
  readonly duration: number;
}

/** An iteration field's settings: weekday its iterations start (1 Monday … 7 Sunday), and their length. */
interface IterationConfig {
  readonly startDay: number;
  readonly duration: number;
  readonly iterations: readonly FieldIteration[];
}

interface FieldVal {
  readonly fieldId: number;
  readonly name: string;
  readonly dataType: FieldType;
  /** Its place in the field list, from 1. */
  readonly position: number;
  /** A single select's options, in order; [] for any other kind. */
  readonly options: readonly FieldOption[];
  /** An iteration field's settings; null for any other kind. */
  readonly iteration: IterationConfig | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A new field (POST /fields), GitHub's: a single select needs an option; an iteration its settings. */
interface FieldCreate {
  readonly name: string;
  readonly dataType: CustomFieldType;
  readonly options: readonly OptionSave[];
  readonly iteration: IterationSave | null;
}

/** An option as a write gives it: with the id of one it keeps, or none for a new one. */
interface OptionSave {
  readonly id: string | null;
  readonly name: string;
  readonly color: OptionColor;
  readonly description: string;
}

/** An iteration field's settings as a write gives them: `startDate` the first iteration's. */
interface IterationSave {
  readonly startDate: string;
  readonly duration: number;
  readonly iterations: readonly {
    readonly id: string | null;
    readonly title: string;
    readonly startDate: string;
    readonly duration: number;
  }[];
}

/** PATCH /fields/:id/option: one option, named by its id; the field's others stay as they are. */
type OptionPatch = FieldOption;

/** A field changed (PATCH /fields/:id): its name, and a single select's options or an iteration's settings, replaced. */
interface FieldPatch {
  readonly name: string | null;
  readonly options: readonly OptionSave[] | null;
  readonly iteration: IterationSave | null;
  /**
   * The field's updatedAt as the writer read it: 409 when it has changed since, so options written
   * back whole can't drop one someone else just added. Null: not asked.
   */
  readonly expectUpdatedAt: number | null;
}

/**
 * An issue's or pull request's facts, copied into each item it is (ISSUES-DB.md): what a Project sorts,
 * filters and draws. Never its text, which a copy would go on showing after someone took it out of
 * the issue: GET /items/texts reads it from the issue, for whoever asks.
 */
interface ContentFacts {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly isPull: boolean;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly stateReason: string | null;
  readonly merged: boolean;
  readonly type: string | null;
  readonly author: ProjectPerson | null;
  readonly assignees: readonly ProjectPerson[];
  readonly labels: readonly {
    readonly name: string;
    readonly color: string;
    readonly description: string | null;
  }[];
  readonly milestone: {
    readonly number: number;
    readonly title: string;
    readonly description: string | null;
    readonly dueOn: number | null;
    readonly state: "open" | "closed";
  } | null;
  readonly parent: number | null;
  /** The parent's title as its Repo last told it (stale until this issue's next change); null for none. */
  readonly parentTitle: string | null;
  /** A draft pull request; false for an issue. */
  readonly draft: boolean;
  /** Blocked by an open issue (GitHub's Blocked icon); absent: not blocked. */
  readonly blocked?: boolean | undefined;
  /** An issue's linked pull requests (LinkedPull), newest first. */
  readonly linkedPulls: readonly LinkedPull[];
  /** A pull request's reviewers (Reviewer). */
  readonly reviewers: readonly Reviewer[];
  readonly subIssues: { readonly total: number; readonly completed: number };
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  /** The epoch its repository told it under (FactsTold); absent: none was said, below every other. */
  readonly epoch?: number | undefined;
}

/** An issue's or pull request's facts, or undefined for a draft or a redacted item. */
function contentFacts(c: ItemContent): ContentFacts | undefined {
  return c.type === "Issue" || c.type === "PullRequest" ? c.facts : undefined;
}

/** A draft's own content: it lives in the Project alone. */
interface DraftFacts {
  readonly title: string;
  readonly body: string;
  readonly assignees: readonly ProjectPerson[];
}

/** What a Project stores of an item. */
type StoredContent =
  | { readonly type: "Issue" | "PullRequest"; readonly facts: ContentFacts }
  | { readonly type: "DraftIssue"; readonly draft: DraftFacts };

type ItemContent =
  | StoredContent
  /** An issue or pull request in a repository the caller doesn't read: GitHub's REDACTED item, as it's answered (never stored). */
  | {
      readonly type: "Redacted";
      /** Hidden because its repository's owner wasn't asked (MAX_OWNERS_ASKED), not because the caller can't read it. */
      readonly unasked?: true;
    };

/** An item's value for one custom field. */
type ItemValue =
  | { readonly fieldId: number; readonly kind: "text"; readonly text: string }
  | {
      readonly fieldId: number;
      readonly kind: "number";
      readonly number: number;
    }
  | { readonly fieldId: number; readonly kind: "date"; readonly date: string }
  | {
      readonly fieldId: number;
      readonly kind: "option";
      readonly optionId: string;
    }
  /** A multi-select's: at least one, none twice. The field's own order is the one to show them in. */
  | {
      readonly fieldId: number;
      readonly kind: "options";
      readonly optionIds: readonly string[];
    }
  | {
      readonly fieldId: number;
      readonly kind: "iteration";
      readonly iterationId: string;
    };

interface ItemVal {
  readonly itemId: number;
  readonly content: ItemContent;
  readonly creator: ProjectPerson;
  /** Its order among the Project's items (GitHub's POSITION), ascending. */
  readonly position: number;
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /**
   * When its Status last really changed (to none included), whoever or whatever set it, or its issue
   * or pull request last closed or reopened. Null when neither has happened since it was added, or
   * since githost began keeping this. A change of place in the order isn't one, nor is an option of
   * Status being deleted.
   */
  readonly movedAt: number | null;
  readonly values: readonly ItemValue[];
}

/** One value set: a field and what it holds now, or null to clear it. */
interface ValueSet {
  readonly fieldId: number;
  readonly value:
    | { readonly text: string }
    | { readonly number: number }
    | { readonly date: string }
    | { readonly optionId: string }
    /** Every option a multi-select holds from now on; none clears it. */
    | { readonly optionIds: readonly string[] }
    | { readonly iterationId: string }
    /** REST's value, read by the field's kind: an option's or iteration's id, a date, text or a number. */
    | { readonly raw: string | number }
    | null;
}

/**
 * A value set by names, as people say it: the field's name, and an option's or iteration's name, a
 * date, text or a number, or a multi-select's options' names (null clears it). The Project resolves it against its fields.
 */
interface NamedSet {
  readonly field: string;
  readonly value: string | number | readonly string[] | null;
}

/** PATCH /items/:id: values set, archived or not, and a draft's own title, body and assignees. */
interface ItemPatch {
  readonly values: readonly ValueSet[];
  /** Values by names (mcp's project_set_item): one write, no read of the fields first. */
  readonly named: readonly NamedSet[];
  readonly archived: boolean | null;
  readonly draft: {
    readonly title: string | null;
    readonly body: string | null;
    /** Who it's assigned to now, the whole set (GitHub's assigneeIds); null leaves them. */
    readonly assignees: readonly ProjectPerson[] | null;
  } | null;
  /**
   * githost's web alone (a board's drop): a move in the same write as the values, after an item,
   * or `after: null` for the top. GitHub's shapes never send it.
   */
  readonly position: { readonly after: number | null } | null;
  /** githost's web alone: the item's `updatedAt` as the caller last read it; another is a 409. */
  readonly expect: number | null;
  /**
   * githost's web alone (a drop in another person's lane): who its issue or pull request is
   * assigned to, changed there as the caller, so its Repo decides whether they may.
   */
  readonly assignees?: AssigneesChange | undefined;
  /**
   * githost's web alone (Undo of a write that closed the issue, "Auto-close issue"): reopen it as the
   * caller, if it's still as that close left it. The value is the close's own time, its `closedAt`.
   */
  readonly reopen?: number | undefined;
  /**
   * githost's web alone (Undo): the values the item must still hold, the ones the write it takes back
   * set, in place of `expect`; another is a 409. A change to its issue, or to another field, doesn't
   * stop it.
   */
  readonly holds?: readonly ValueSet[] | undefined;
}

/** People put on an issue and taken off it, by account id. */
interface AssigneesChange {
  readonly add: readonly number[];
  readonly remove: readonly number[];
}

/** POST /archive: items archived, or brought back, in one write (at most MAX_PAGE). */
interface ArchiveSet {
  readonly items: readonly number[];
  readonly archived: boolean;
}

/** One item's part of a ValuesSet. */
interface ItemValueSet {
  readonly itemId: number;
  /** What it takes; null clears it. */
  readonly value: ValueSet["value"];
  /** What the page showed it holding: an item that holds something else now is left as it is. */
  readonly was: ValueSet["value"];
  /** Undo of a write that closed the issue: as ItemPatch.reopen. */
  readonly reopen: number | null;
  /**
   * Where it goes too: just after this item, null for the top; undefined leaves its place. Items are
   * placed in the order given, so several dropped together each name the one before.
   */
  readonly after: number | null | undefined;
}

/**
 * POST /items/values: one field's value on many items in one write, each its own (a table's paste,
 * its clear, several cards dragged together, and their Undo). At most MAX_PASTE.
 */
interface ValuesSet {
  readonly fieldId: number;
  readonly sets: readonly ItemValueSet[];
}

/** GET /archive: a page of the archived items, the latest archived first, and the words they match. */
interface ArchiveQuery {
  /** Words a title holds, every one of them, in any case; empty for all. */
  readonly words: readonly string[];
  readonly first: number;
  readonly after: string | undefined;
  /** As ItemsQuery's. */
  readonly whole: boolean;
}

/** PUT /items/:id/position. */
interface ItemMove {
  /** The item it goes after; null for the top. */
  readonly after: number | null;
  /** As ItemPatch's. */
  readonly expect: number | null;
}

/**
 * What a write changed, as it was before: each field it set, as a ValueSet that puts it back, and
 * the item it came after (null at the top), so the web can offer Undo without a read.
 */
interface ItemBefore {
  readonly values: readonly ValueSet[];
  readonly after: number | null;
  /** Who it was assigned to, when the write changed that. */
  readonly assignees?: readonly ProjectPerson[] | undefined;
}

/** POST /items: an issue or pull request, by its repository and number, as the front resolved them. */
interface ItemAdd {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

/**
 * PUT /items/facts: an item's issue or pull request as its Repo tells it changed (project-items-ops.ts),
 * on repo's own claim S(repo, project-facts).
 */
interface FactsTold {
  readonly repoId: number;
  /** The repository's name now. */
  readonly repo: string;
  /** Its owner now, whose login the item keeps (named with the issue's people, in the same call). */
  readonly ownerId: number;
  readonly issue: Issues.Val;
  readonly extras: ContentExtras;
  /** When the Repo read it: one read before the issue was deleted brings nothing back (DeletedTold). */
  readonly readAt: number;
  /**
   * The repository's epoch, higher after a point-in-time recovery: what's told under a higher one replaces
   * the copy though its issue's `updatedAt` went back, and what's told under a lower one is from before.
   */
  readonly epoch: number;
}

/** The most items one PUT /items/held answers, and the most it sets aside. */
const HELD_PAGE = 50;
const HELD_ASIDE = 10;

/**
 * PUT /items/held: a repository that went back to an earlier moment asks what this Project holds from
 * it, a page at a time, and says which of those aren't its issues any more; on the same claim.
 */
interface HeldAsk {
  readonly repoId: number;
  /** The page after this issue number; null: no page, only `aside`. */
  readonly after: number | null;
  /**
   * Issues the repository doesn't have: each one's item is kept out of sight, as a deleted issue's is, so
   * undoing the recovery brings it back. At most HELD_ASIDE.
   */
  readonly aside: readonly HeldItem[];
  readonly readAt: number;
}

/** An issue a Project holds: its number, and when it was made, which tells it from another under that number. */
interface HeldItem {
  readonly number: number;
  readonly createdAt: number;
}

interface HeldAnswer {
  /** By number, those kept out of sight included. */
  readonly items: readonly (HeldItem & { readonly itemId: number })[];
  /** The number to go on after; null: no more. */
  readonly next: number | null;
}

/**
 * PUT /items/deleted: an item's issue was deleted in its repository (githost#551), on the same claim.
 * It's restorable until it's `purged`, so its item is kept out of sight till then.
 */
interface DeletedTold {
  readonly repoId: number;
  readonly number: number;
  readonly deletedAt: number;
  readonly purged: boolean;
}

/** The most linked pull requests, and the most reviewers, an item keeps. */
const MAX_ITEM_LINKED = 20;
const MAX_ITEM_REVIEWERS = 20;

/**
 * A pull request that named the item's issue, as the issue's own page lists them. Always one of the
 * issue's repository: whoever reads the item reads it, and one in another repository is left out
 * because the item's readers may not read it.
 */
interface LinkedPull {
  readonly number: number;
  readonly title: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
}

/**
 * A reviewer's word on a pull request: asked and not yet given, the latest verdict they gave, or,
 * with no verdict, that they commented (GitHub's Reviewers field counts everyone who reviewed).
 */
type ReviewWord = "requested" | "approved" | "changes_requested" | "commented";

/** Who a pull request asks to review it, or who has reviewed it: approved, asked for changes, or commented. */
interface Reviewer {
  readonly person: ProjectPerson;
  readonly word: ReviewWord;
}

/** What an item keeps of its content beside its issue: its Repo reads them locally as it tells. */
interface ContentExtras {
  /** Its parent's title; null for none. */
  readonly parentTitle: string | null;
  /** A draft pull request. */
  readonly draft: boolean;
  readonly linkedPulls: readonly LinkedPull[];
  /** By account: the Project names them, as it does assignees. */
  readonly reviewers: readonly {
    readonly accountId: number;
    readonly word: ReviewWord;
  }[];
}

/** POST /project-items/:n's answer: the issue as the Repo has it, and its extras. */
interface JoinAnswer {
  readonly issue: Issues.Val;
  readonly extras: ContentExtras;
  /** When the Repo read it: later than a delete the Project was told of, the Repo has it again. */
  readonly readAt: number;
}

/** POST /items/batch: up to MAX_BATCH_ADD of one repository's issues and pull requests at once. */
interface ItemsAdd {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly numbers: readonly number[];
  /** What each item added takes, as Add item in a view's column or group gives it. */
  readonly values: readonly ValueSet[];
  /** The same by names (mcp's open_issue into a Project): the Project resolves them, no read first. */
  readonly named: readonly NamedSet[];
}

/**
 * POST /items/batch's answer: the items added, the numbers already items here, and those that
 * don't exist or the caller can't read, together, so it never says which of those exist.
 */
type FramedItemsAdded = Framed & {
  readonly added: readonly ItemVal[];
  readonly already: readonly number[];
  readonly unreadable: readonly number[];
};

/** The Repo's POST /project-items/batch: each issue with the item it is and the Status it has. */
interface BatchJoin {
  readonly projectId: number;
  readonly items: readonly {
    readonly number: number;
    readonly itemId: number;
    readonly status: ItemStatus;
  }[];
}

/** Its answer: those joined, read as the person reads them; the rest, unread. */
interface BatchJoinAnswer {
  readonly joined: readonly (JoinAnswer & { readonly itemId: number })[];
  readonly unreadable: readonly number[];
}

/** An item's Status option, as its issue's Repo keeps it (project-items); null for none. */
type ItemStatus = { readonly optionId: string; readonly name: string } | null;

/** PUT /items/facts's answer: the item, and its Status after the workflows ran. */
interface FactsAnswer {
  readonly itemId: number;
  readonly status: ItemStatus;
}

/**
 * POST /items/:id/convert (GitHub's convertProjectV2DraftIssueItemToIssue): the repository a draft
 * becomes an issue in, as the front resolved it. The item keeps its id, place and values.
 */
interface ItemConvert {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
}

/**
 * GitHub's built-in workflows (ProjectV2Workflow), by what sets them off: most set an item's Status;
 * `issue_auto_close` closes an issue by its Status, and `sub_issues_added` adds items.
 */
type WorkflowKind =
  | "item_added"
  | "item_reopened"
  | "item_closed"
  | "pull_request_merged"
  | "issue_auto_close"
  | "code_review_approved"
  | "code_changes_requested"
  | "pull_request_linked"
  | "sub_issues_added";

/**
 * Each workflow as GitHub has it: its number and name, on or off by default, and the Status option
 * it sets by default, by name (a Project without that option sets nothing).
 */
const WORKFLOWS: readonly {
  readonly kind: WorkflowKind;
  readonly number: number;
  readonly name: string;
  readonly enabled: boolean;
  /** The Status option it sets by default, by name; null for one that sets no Status. */
  readonly status: string | null;
}[] = [
  {
    kind: "item_added",
    number: 1,
    name: "Item added to project",
    enabled: false,
    status: "Todo",
  },
  {
    kind: "item_reopened",
    number: 2,
    name: "Item reopened",
    enabled: false,
    status: "In Progress",
  },
  {
    kind: "item_closed",
    number: 3,
    name: "Item closed",
    enabled: true,
    status: "Done",
  },
  {
    kind: "pull_request_merged",
    number: 4,
    name: "Pull request merged",
    enabled: true,
    status: "Done",
  },
  // The one that runs the other way: its Status option is what sets it off, and it closes the issue.
  {
    kind: "issue_auto_close",
    number: 5,
    name: "Auto-close issue",
    enabled: false,
    status: "Done",
  },
  {
    kind: "code_review_approved",
    number: 6,
    name: "Code review approved",
    enabled: false,
    status: "In Progress",
  },
  {
    kind: "code_changes_requested",
    number: 7,
    name: "Code changes requested",
    enabled: false,
    status: "In Progress",
  },
  {
    kind: "pull_request_linked",
    number: 8,
    name: "Pull request linked to issue",
    enabled: false,
    status: "In Progress",
  },
  // Adds a new sub-issue of an item, as whoever last changed this workflow; it sets no Status.
  {
    kind: "sub_issues_added",
    number: 9,
    name: "Auto-add sub-issues to project",
    enabled: false,
    status: null,
  },
];

/** A workflow as a Project runs it now: on or off, and the Status option it sets (null: none here). */
interface WorkflowVal {
  readonly number: number;
  readonly kind: WorkflowKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly optionId: string | null;
  /** The items it runs for, in a view's filter language; null for every item. */
  readonly filter: string | null;
  /** One of GitHub's nine (numbers 1 to 9), which can't be renamed or deleted; else a duplicate. */
  readonly builtIn: boolean;
  /** When someone last changed it; null for GitHub's default, unchanged. */
  readonly updatedAt: number | null;
}

/**
 * PATCH /workflows/:number: turned on or off, the Status option it sets, its filter ("" for none) and
 * a duplicate's name; null leaves each as it is.
 */
interface WorkflowPatch {
  readonly enabled: boolean | null;
  readonly optionId: string | null;
  readonly filter: string | null;
  readonly name: string | null;
}

/** The most workflows a Project keeps, GitHub's nine and their duplicates. */
const MAX_WORKFLOWS = 50;

/** The longest name a duplicate takes. */
const MAX_WORKFLOW_NAME = 256;

/** GitHub's auto-archive: items its filter matches are archived, checked every ARCHIVE_EVERY. */
interface AutoArchiveVal {
  readonly enabled: boolean;
  readonly filter: string;
  readonly updatedAt: number | null;
}

/** PUT /workflows/auto-archive. */
interface AutoArchiveSave {
  readonly enabled: boolean;
  readonly filter: string;
}

/** Auto-archive before anyone sets it: GitHub's filter, off. */
const AUTO_ARCHIVE_DEFAULT: AutoArchiveVal = {
  enabled: false,
  filter: "is:closed updated:<@today-2w",
  updatedAt: null,
};

/** How often auto-archive looks, and the most it archives at a time (the rest at once after). */
const ARCHIVE_EVERY = 6 * 60 * 60 * 1000;
/**
 * How soon after a change auto-archive looks again: an issue closed, or an item set, comes to match
 * its filter then, and goes within a minute rather than at the next ARCHIVE_EVERY. Changes close
 * together share the one look.
 */
const ARCHIVE_SOON = 60 * 1000;
const MAX_ARCHIVE_PASS = 500;

/**
 * GitHub's auto-add: a repository's issues and pull requests its filter matches are added as they
 * open or change (an empty filter takes them all). What's there already isn't added.
 */
interface AutoAddVal {
  readonly number: number;
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly filter: string;
  readonly enabled: boolean;
  /** Who last set it: the creator of what it adds. */
  readonly by: ProjectPerson;
  readonly updatedAt: number;
}

/** POST /workflows/auto-add: the repository as the front resolved it. */
interface AutoAddSave {
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly filter: string;
  readonly enabled: boolean;
}

/** PATCH /workflows/auto-add/:n; null leaves either as it is. */
interface AutoAddPatch {
  readonly filter: string | null;
  readonly enabled: boolean | null;
}

/** The most auto-adds a Project keeps (GitHub's Enterprise limit). */
const MAX_AUTO_ADDS = 20;

/** PUT /items/offer's answer: the item added (or already here), or null where no filter takes it. */
interface OfferAnswer {
  readonly itemId: number | null;
  readonly status: ItemStatus;
}

/** GET /workflows: every workflow in order, with the Project, its fields and the caller's role. */
type FramedWorkflows = Framed & {
  readonly role: ProjectRole;
  readonly workflows: readonly WorkflowVal[];
  readonly autoArchive: AutoArchiveVal;
  /**
   * Auto-archive stands paused: the Project has more than MAX_COPIED_ITEMS open items, which it
   * can't yet match a filter against. Null when it runs.
   */
  readonly autoArchivePaused: string | null;
  /** Only those whose repository the caller reads. */
  readonly autoAdds: readonly AutoAddVal[];
};

/** GitHub's Insights chart layouts (current charts). */
type ChartLayout = "bar" | "column" | "stacked_bar" | "stacked_column" | "line";

const CHART_LAYOUTS: readonly ChartLayout[] = [
  "column",
  "bar",
  "stacked_column",
  "stacked_bar",
  "line",
];

/** GitHub's ProjectV2StatusUpdateStatus: where a Project stands, as a status update says. */
type StatusUpdateStatus =
  | "INACTIVE"
  | "ON_TRACK"
  | "AT_RISK"
  | "OFF_TRACK"
  | "COMPLETE";
const STATUS_UPDATE_STATUSES: readonly StatusUpdateStatus[] = [
  "ON_TRACK",
  "AT_RISK",
  "OFF_TRACK",
  "INACTIVE",
  "COMPLETE",
];

/**
 * A status update (GitHub's ProjectV2StatusUpdate): where the Project stands, in its writer's words
 * (markdown), with the dates it's working to. Anyone who may change the Project posts one; its writer
 * or an admin edits or deletes it.
 */
interface StatusUpdateVal {
  /** From 1 in the Project, never given out twice; the newest is the highest. */
  readonly id: number;
  readonly status: StatusUpdateStatus | null;
  /** YYYY-MM-DD, or null. */
  readonly startDate: string | null;
  readonly targetDate: string | null;
  readonly body: string;
  readonly creator: ProjectPerson;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** POST /status-updates, PATCH /status-updates/:id: what a writer says. */
type StatusUpdateSave = Pick<
  StatusUpdateVal,
  "status" | "startDate" | "targetDate" | "body"
>;

/** GET /status-updates: `first` (1..MAX_STATUS_UPDATES_PAGE) older than the cursor `after`. */
interface StatusUpdatesQuery {
  readonly first: number;
  readonly after: string | null;
}

/** A page of status updates, newest first, with what the caller may do. */
interface FramedStatusUpdates {
  readonly project: ProjectVal;
  readonly role: ProjectRole;
  readonly updates: readonly StatusUpdateVal[];
  readonly total: number;
  readonly after: string | null;
}

/** The longest body a status update keeps (GitHub's comment body), and the most one page reads. */
const MAX_STATUS_UPDATE_BODY = 65_536;
const MAX_STATUS_UPDATES_PAGE = 50;

/** How a chart's Y-axis reads its number field (GitHub's Sum, Average, Minimum and Maximum). */
type ChartMeasure = "sum" | "average" | "min" | "max";

const CHART_MEASURES: readonly ChartMeasure[] = [
  "sum",
  "average",
  "min",
  "max",
];

/** A chart of the items as they stand (GitHub's current charts): a field across X, optionally one it's grouped by. */
interface FieldChart {
  readonly kind: "field";
  readonly layout: ChartLayout;
  readonly xField: number;
  readonly groupField: number | null;
  /** The number field measured; null counts items. */
  readonly sumField: number | null;
  /** How the number field is read: summed, averaged, or its least or greatest. Counting ignores it. */
  readonly measure: ChartMeasure;
  readonly filter: string | null;
}

/** A chart with Time across X (GitHub's historical charts): the items by state over a range, as the burn-up is. */
interface TimeChart {
  readonly kind: "time";
  readonly range: BurnupRange;
  /** A custom range's first moment (null: the first item's add) and last (null: now); else null. */
  readonly from: number | null;
  readonly to: number | null;
  /** The number field summed, as each item has it now; null counts items. */
  readonly sumField: number | null;
  readonly filter: string | null;
}

type ChartDrawn = FieldChart | TimeChart;

interface ChartNamed {
  /** Its number in the Project, from 1; 0 for the two a Project shows unsaved (Burn up, and by Status). */
  readonly number: number;
  readonly name: string;
}

type ChartVal = ChartDrawn & ChartNamed;

/** POST /charts: a chart as saved. */
type ChartSave = ChartDrawn & Pick<ChartNamed, "name">;

/** PATCH /charts/:n: its new name, or all of what it draws; null leaves either as it is. */
interface ChartPatch {
  readonly name: string | null;
  readonly drawn: ChartDrawn | null;
}

/**
 * GET /insights: one chart's read, the saved one (`chart`) or the query's unsaved changes. A saved
 * chart over time answers a Burnup, unless `xField` puts a field in Time's place.
 */
interface InsightsQuery {
  readonly chart: number | null;
  readonly layout: ChartLayout | null;
  readonly xField: number | null;
  /** `{field: null}` drops the grouping; null leaves the chart's. */
  readonly groupField: { readonly field: number | null } | null;
  readonly sumField: { readonly field: number | null } | null;
  /** null leaves the chart's. */
  readonly measure: ChartMeasure | null;
  /** Empty drops the filter; null leaves the chart's. */
  readonly filter: string | null;
  /** For a saved chart over time, as BurnupQuery's. */
  readonly zone: string | null;
}

/** The most charts a Project keeps, and the most X values a chart draws (the rest are "and more"). */
const MAX_CHARTS = 20;
const MAX_CHART_KEYS = 50;
/** A chart's colors (the categorical palette's slots): past them, the last slot's groups and on fold into Other. */
const CHART_SLOTS = 8;

/** A chart's read: its X values and groups in order, each cell's count or sum, and the charts' list. */
type Insights = Framed & {
  readonly role: ProjectRole;
  readonly charts: readonly ChartVal[];
  /** The chart as drawn, the query's changes applied. */
  readonly chart: FieldChart & ChartNamed;
  readonly x: readonly Heading[];
  /** One heading for an ungrouped chart: everything. */
  readonly groups: readonly Heading[];
  /**
   * values[x][group]: a count or sum, 0 where nothing is; an average, minimum or maximum, null
   * where no item there has a number.
   */
  readonly values: readonly (readonly (number | null)[])[];
  /** Each X value measured over all its items, whatever their group: a table's "in all". */
  readonly totals: readonly (number | null)[];
  /** Groups past CHART_SLOTS, measured together, with how many they are; null when they fit. */
  readonly other: {
    readonly groups: number;
    readonly values: readonly (number | null)[];
  } | null;
  /** X values past MAX_CHART_KEYS, left out. */
  readonly more: { readonly x: number };
  readonly total: number | null;
  /** Items in repositories the caller doesn't read: in no count, and said beside the chart. */
  readonly unread: number;
  readonly filterErrors: readonly FilterError[];
};

/**
 * An item's state as GitHub's burn-up counts it, never its Status: open (a draft is), completed
 * (an issue closed as completed, or a pull request merged), not planned (closed as not planned, or as
 * a duplicate), or closed (a pull request closed unmerged).
 */
type ItemState = "open" | "completed" | "not_planned" | "closed";

const ITEM_STATES: readonly ItemState[] = [
  "open",
  "completed",
  "not_planned",
  "closed",
];

/** An item's state from what it holds. */
function itemStateOf(c: StoredContent): ItemState {
  if (c.type === "DraftIssue" || c.facts.state === "open") return "open";
  if (c.facts.isPull) return c.facts.merged ? "completed" : "closed";
  return c.facts.stateReason === "not_planned" ||
    c.facts.stateReason === "duplicate"
    ? "not_planned"
    : "completed";
}

/** The burn-up's time ranges (GitHub's 2 weeks, 1 month, 3 months, everything, and a custom one). */
const BURNUP_RANGES = ["2w", "1m", "3m", "max", "custom"] as const;
type BurnupRange = (typeof BURNUP_RANGES)[number];

/** GET /insights/burnup: a saved chart (`chart`; null: the Project's Burn up), with the query's unsaved changes. */
interface BurnupQuery {
  readonly chart: number | null;
  /** Null leaves the chart's, its two moments with it. */
  readonly range: BurnupRange | null;
  /** A custom range's, as TimeChart's are; else null. */
  readonly from: number | null;
  readonly to: number | null;
  /** `{field: null}` counts items; null leaves the chart's. */
  readonly sumField: { readonly field: number | null } | null;
  /** Empty drops the filter; null leaves the chart's. */
  readonly filter: string | null;
  /** The reader's time zone (an IANA name), whose days the points end; null: UTC. */
  readonly zone: string | null;
}

/** The items in each state, counted or a field of theirs summed, at the end of one day (or week): those added by then, not since archived or deleted. */
interface BurnupPoint {
  readonly at: number;
  readonly open: number;
  readonly completed: number;
  readonly notPlanned: number;
  readonly closed: number;
}

/**
 * The most state changes one burn-up reads, newest first. Past it, the chart starts at the oldest
 * change read (`cut`), since before it a state would be a guess.
 */
const MAX_STATE_ROWS = 5_000;

/** A range past this many days draws a point a week, not a day. */
const BURNUP_DAILY_DAYS = 120;

type Burnup = Framed & {
  readonly role: ProjectRole;
  /** The chart as drawn, the query's changes applied. */
  readonly chart: TimeChart & ChartNamed;
  /** The saved charts, for the list beside it. */
  readonly charts: readonly ChartVal[];
  /** Its points' spacing. */
  readonly step: "day" | "week";
  /** Oldest first, the last at `to`. */
  readonly points: readonly BurnupPoint[];
  readonly from: number;
  readonly to: number;
  /**
   * When the Project began keeping each change (migration 0018). Before it, an item is open from
   * when it was added and closed from when it closed: a reopen and close then aren't seen. Null:
   * kept from the Project's start.
   */
  readonly historyFrom: number | null;
  /** Past MAX_STATE_ROWS changes, where what was read begins (the chart starts there); else null. */
  readonly cut: number | null;
  /**
   * When the Project began counting each day (migration 0026, #483): from then, a chart of every item,
   * counted rather than summed, by someone who reads them all, is exact without reading the changes.
   * Null: nothing counted yet.
   */
  readonly countedFrom: number | null;
  /**
   * Cut short by a filter or a sum: whether the same range counting every item would show every day.
   * False otherwise.
   */
  readonly wholeWithout: boolean;
  /** How many items the filter keeps now. */
  readonly total: number;
  /** Items in repositories the caller doesn't read: in no count, and said beside the chart. */
  readonly unread: number;
  readonly filterErrors: readonly FilterError[];
};

/** POST /drafts. */
interface DraftAdd {
  readonly title: string;
  readonly body: string;
  /** Who it's assigned to, as the front named them (at most MAX_DRAFT_ASSIGNEES). */
  readonly assignees: readonly ProjectPerson[];
}

interface ProjectVal {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly shortDescription: string | null;
  readonly readme: string | null;
  readonly public: boolean;
  readonly closedAt: number | null;
  readonly creator: ProjectPerson;
  /** What an organization's members may do here (GitHub's base role); a person's Project has none. */
  readonly baseRole: ProjectRole | "none";
  /** An organization's template, offered to start new Projects from (markProjectV2AsTemplate). */
  readonly template: boolean;
  /** Its newest status update (GitHub's ProjectV2.statusUpdates' first), which its header says; null for none. */
  readonly status: StatusUpdateVal | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A Project's deletion, as its object keeps it. */
interface ProjectDeletion {
  readonly at: number;
  readonly by: ProjectPerson;
  /** It's going for good, so nothing brings it back. */
  readonly ending: boolean;
}

/** GET /deleted: a deleted Project, to its admins, while it can be restored. */
interface DeletedProjectVal {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly deletedAt: number;
  readonly deletedBy: ProjectPerson;
  readonly creator: ProjectPerson;
  /** Until when it can be restored; then it's gone for good. */
  readonly restorableUntil: number;
}

/** A field deleted from a Project, kept with its values. */
interface DeletedField {
  readonly fieldId: number;
  readonly name: string;
  readonly dataType: FieldType;
  readonly deletedAt: number;
  readonly deletedBy: ProjectPerson;
}

/** One as it's listed: with until when it can be restored; then it's gone for good. */
interface DeletedFieldVal extends DeletedField {
  readonly restorableUntil: number;
}

/** GET /fields/deleted: the fields that can be restored, the latest deleted first. */
interface DeletedFields {
  readonly deleted: readonly DeletedFieldVal[];
}

/** DELETE /fields/:fieldId: the field as it was, and until when it can be restored. */
interface FieldRemoved extends FramedField {
  readonly restorableUntil: number;
}

/** POST /fields/:fieldId/restore: the field as it is, and the name it had, which another may have taken since. */
interface FieldRestored extends FramedField {
  readonly was: string;
}

/** DELETE /: the Project as it was, and until when it can be restored. */
interface ProjectRemoved extends ProjectView {
  readonly restorableUntil: number;
}

/** Whether the Project is gone with its organization, waits for its audit log's copies, or isn't its. */
interface ProjectOrgRemovedAnswer {
  readonly answer: "gone" | "copying" | "not-its";
}

/** POST /: the Project as its owner's Tenant made it. */
interface ProjectCreate {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly creator: ProjectPerson;
  /** What a copy takes from the Project it copies (copyProjectV2); null for a new one. */
  readonly template: ProjectTemplate | null;
}

/** A custom field as a copy takes it: the source's id, so its views and values can name it. */
interface TemplateField {
  readonly fieldId: number;
  readonly name: string;
  readonly dataType: CustomFieldType;
  readonly options: readonly OptionSave[];
  readonly iteration: IterationSave | null;
}

/** A view as a copy takes it, naming the source's field ids. */
interface TemplateView {
  readonly name: string;
  readonly layout: ViewLayout;
  readonly filter: string | null;
  readonly visibleFields: readonly number[];
  readonly sortBy: readonly ViewSort[];
  readonly groupBy: readonly number[];
  readonly verticalGroupBy: readonly number[];
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums;
  readonly roadmap: RoadmapSettings;
  readonly columns: ColumnSettings;
}

/** A draft as a copy takes it, with its custom fields' values (the source's field ids). */
interface TemplateDraft {
  readonly title: string;
  readonly body: string;
  readonly values: readonly ValueSet[];
}

/**
 * What copyProjectV2 copies, GitHub's: the description and README, Status's options, the custom
 * fields, the views, the workflows, and the drafts when asked (at most MAX_COPIED_DRAFTS). Issues
 * and pull requests stay in the Project they're in; nobody's role is copied.
 */
interface ProjectTemplate {
  readonly shortDescription: string | null;
  readonly readme: string | null;
  readonly status: readonly OptionSave[] | null;
  /** The source's built-in fields by id, so its views can name them: they're matched here by name. */
  readonly builtIn: readonly {
    readonly fieldId: number;
    readonly name: string;
  }[];
  readonly fields: readonly TemplateField[];
  readonly views: readonly TemplateView[];
  readonly workflows: readonly {
    readonly number: number;
    readonly kind: WorkflowKind;
    readonly name: string;
    readonly filter: string | null;
    readonly enabled: boolean;
    readonly optionId: string | null;
  }[];
  /** Null where nobody has set it. Auto-adds aren't copied, as GitHub doesn't copy them. */
  readonly autoArchive: AutoArchiveSave | null;
  readonly drafts: readonly TemplateDraft[];
}

/** The most drafts a copy takes, in their order. */
const MAX_COPIED_DRAFTS = 100;

/** POST /copy (copyProjectV2): the new Project's owner, as the front resolved it, and its title. */
interface ProjectCopy {
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly title: string;
  readonly includeDrafts: boolean;
}

/** PATCH /'s answer: the Project as it's saved. */
interface ProjectSaved extends ProjectVal {
  /** Whether the lists of Projects have it too; false while the Project's alarm goes on telling them. */
  readonly listed: boolean;
}

/** PATCH /: what changes, GitHub's updateProjectV2; null leaves it. */
interface ProjectPatch {
  readonly title: string | null;
  readonly shortDescription: string | null;
  readonly readme: string | null;
  /** The README the new one was written over: another there now is a 409. Null doesn't ask. */
  readonly readmeWas: string | null;
  readonly public: boolean | null;
  readonly closed: boolean | null;
  /** markProjectV2AsTemplate / unmarkProjectV2AsTemplate: an organization's Project only. */
  readonly template: boolean | null;
}

/** GET /: the Project and what the caller may do there. */
interface ProjectView {
  readonly project: ProjectVal;
  readonly role: ProjectRole;
  /** Its items not archived (GitHub's items totalCount), and its fields, counted. */
  readonly items: number;
  readonly fields: number;
  /** Its fields, in order (≤ MAX_FIELDS): a front answers a Project's fields from this one call. */
  readonly fieldVals: readonly FieldVal[];
}

/** GitHub's view layouts, as REST names them (GraphQL's TABLE_LAYOUT, BOARD_LAYOUT, ROADMAP_LAYOUT). */
type ViewLayout = "table" | "board" | "roadmap";

const LAYOUTS: readonly ViewLayout[] = ["table", "board", "roadmap"];

type SortDirection = "asc" | "desc";

/** A roadmap's marker line: an iteration field's iterations, the items' milestones, or a date field. */
type RoadmapMarker =
  | { readonly kind: "iteration"; readonly fieldId: number }
  | { readonly kind: "milestone" }
  | { readonly kind: "date"; readonly fieldId: number };

type RoadmapZoom = "month" | "quarter" | "year";

const ZOOMS: readonly RoadmapZoom[] = ["month", "quarter", "year"];

/**
 * A roadmap's settings, githost's own (roadmap-ux): GitHub keeps them but its API shows none. Its
 * start and target date fields (date or iteration; null until chosen), its zoom and its markers.
 */
interface RoadmapSettings {
  readonly startField: number | null;
  readonly targetField: number | null;
  readonly zoom: RoadmapZoom;
  readonly markers: readonly RoadmapMarker[];
}

const ROADMAP_DEFAULT: RoadmapSettings = {
  startField: null,
  targetField: null,
  zoom: "month",
  markers: [],
};

/** A view's field sums (GitHub's View › Field sum, in group heads): number fields, and the count. */
interface FieldSums {
  readonly fields: readonly number[];
  readonly count: boolean;
}

/** A new view's headings show their count (GitHub's Field sum › Count, on at first) and sum nothing. */
const SUMS_DEFAULT: FieldSums = { fields: [], count: true };

/**
 * A board's columns, githost's own (projects-ux; GitHub's advisory limits): a column's limit by
 * option id, and the columns hidden ("none" for the "No <field>" column).
 */
interface ColumnSettings {
  readonly limits: Readonly<Record<string, number>>;
  readonly hidden: readonly string[];
}

const COLUMNS_DEFAULT: ColumnSettings = { limits: {}, hidden: [] };

/** One sort: a field and its direction, applied in order. */
interface ViewSort {
  readonly fieldId: number;
  readonly direction: SortDirection;
}

/** A Project's view (GitHub's ProjectV2View; REST's view). Field ids are the Project's fields'. */
interface ViewVal {
  readonly viewId: number;
  /** Its number in the Project, from 1, never reused. */
  readonly number: number;
  readonly name: string;
  readonly layout: ViewLayout;
  /** GitHub's filter query, as written; null for none. */
  readonly filter: string | null;
  /** The fields it shows, in order (a roadmap shows none: GitHub's `visible_fields` isn't one's). */
  readonly visibleFields: readonly number[];
  readonly sortBy: readonly ViewSort[];
  /** Its row grouping, at most one field. */
  readonly groupBy: readonly number[];
  /** A board's columns, at most one field. */
  readonly verticalGroupBy: readonly number[];
  /** githost's own, as GitHub keeps them unseen by its API: the field it's sliced by (any layout). */
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums;
  readonly roadmap: RoadmapSettings;
  readonly columns: ColumnSettings;
  /** Its place among the views, ascending. */
  readonly position: number;
  readonly creator: ProjectPerson;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * POST /views, GitHub's body: `visibleFields` null for the layout's default fields. githost's own
 * settings ride along (null for the default), so a view is made whole in one write: "Save as new
 * view" and Duplicate are one create.
 */
interface ViewCreate {
  readonly name: string;
  readonly layout: ViewLayout;
  readonly filter: string | null;
  readonly visibleFields: readonly number[] | null;
  readonly sortBy: readonly ViewSort[];
  readonly groupBy: readonly number[];
  readonly verticalGroupBy: readonly number[];
  readonly sliceBy: number | null;
  readonly fieldSums: FieldSums | null;
  readonly roadmap: RoadmapSettings | null;
  readonly columns: ColumnSettings | null;
}

/**
 * PATCH /views/:n/column: one column of a board, the others left as they are (two people setting two
 * columns both keep theirs). `limit` null takes its limit away; what's undefined stays.
 */
interface ColumnPatch {
  readonly key: string;
  readonly limit: number | null | undefined;
  readonly hidden: boolean | undefined;
}

/** PATCH /views/:number: what changes; null leaves it. A `filter` of "" clears it. */
interface ViewPatch {
  readonly name: string | null;
  readonly layout: ViewLayout | null;
  readonly filter: string | null;
  readonly visibleFields: readonly number[] | null;
  readonly sortBy: readonly ViewSort[] | null;
  readonly groupBy: readonly number[] | null;
  readonly verticalGroupBy: readonly number[] | null;
  /** `{field: null}` clears it; null leaves it. */
  readonly sliceBy: { readonly field: number | null } | null;
  readonly fieldSums: FieldSums | null;
  readonly roadmap: RoadmapSettings | null;
  readonly columns: ColumnSettings | null;
  /**
   * Its new place among the views: after the view numbered `viewNumber`, or first for null
   * (updateProjectV2ViewPosition, as GitHub's updateProjectV2ItemPosition places an item); null
   * leaves it.
   */
  readonly after: { readonly viewNumber: number | null } | null;
}

/** A view's routes' answer: the view, with the Project and its fields to shape it. */
type FramedView = Framed & { readonly view: ViewVal };
/** GET /views: every view, in order (≤ MAX_VIEWS). */
type FramedViews = Framed & { readonly views: readonly ViewVal[] };

type FramedCollaborators = Framed & {
  readonly collaborators: readonly Collaborator[];
  /** Its teams' roles (an organization's Project; [] for a person's). Names are the Tenant's. */
  readonly teams: readonly TeamCollaborator[];
};

/** GET /access: who has a role here, and what the organization's members get (project.baseRole). */
type FramedAccess = FramedCollaborators & { readonly role: ProjectRole };

/** PUT /base-role's: the access after it, and whether the directory's lists have it yet (its alarm tells them if not). */
type BaseRoleSet = FramedAccess & { readonly listed: boolean };

/** /retell's: whether the directory may still not have what the Project has now. */
interface Telling {
  readonly telling: boolean;
}

/**
 * GET /assignable (a writer's): whom a draft may be offered to, by id, for the front to name: the
 * Project's owner (a person) and the people and agents given a role on it. An organization's members
 * the front asks its Tenant for. Ids only: the directory names them and leaves out whoever is gone.
 */
interface AssignableAnswer {
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly ids: readonly number[];
}

/** The most views a Project has (GitHub's 50). */
const MAX_VIEWS = 50;
/** The longest view name and filter. */
const MAX_VIEW_NAME = 256;
const MAX_FILTER = 1024;

// ---- the grid: a board's or a table's one read (GET /views/:n/grid) ----

/** A grid's paging: the first answer's groups from `after`, or one cell's next page ("Load more"). */
type GridPage =
  | { readonly groups: { readonly after: string | null } }
  | {
      readonly cell: {
        readonly group: string;
        readonly column: string;
        readonly after: string;
      };
    };

/** The read's query: overrides of the saved view (unsaved changes ride the URL), and paging. */
interface GridQuery {
  /** An unsaved layout (GitHub lets one draw before it's saved); null: the view's. */
  readonly layout: ViewLayout | null;
  /** null: the view's own. */
  readonly filter: string | null;
  readonly sortBy: readonly ViewSort[] | null;
  /** [] turns the view's grouping off. */
  readonly groupBy: readonly number[] | null;
  readonly verticalGroupBy: readonly number[] | null;
  /** 1..MAX_PER_CELL. */
  readonly perCell: number;
  readonly page: GridPage;
  /** The slice value to show (a Slice value's key); null for every item. */
  readonly slice: CellKey | null;
  /** The field to slice by, `{field: null}` for none; null: the view's own. */
  readonly sliceBy: { readonly field: number | null } | null;
  /** null: the view's own. */
  readonly fieldSums: FieldSums | null;
  /** The fields whose values its rows carry: an unsaved choice of them; null: the view's own. */
  readonly visibleFields: readonly number[] | null;
}

/** A group's or column's key: an option or iteration id, a value's, "none" for "No <field>", "all" ungrouped. */
type CellKey = string;

/** What a heading draws: an iteration's dates (and whether it's the current one), an assignee. */
interface Heading {
  readonly key: CellKey;
  readonly name: string;
  readonly color: OptionColor | null;
  readonly description: string | null;
  readonly person: ProjectPerson | null;
  readonly iteration: {
    readonly startDate: string;
    readonly duration: number;
    readonly current: boolean;
  } | null;
}

interface GridColumn extends Heading {
  /** The view's advisory limit (columns.limits); null for none. */
  readonly limit: number | null;
  /** Hidden by the view (columns.hidden): listed and counted, with no cell in any group. */
  readonly hidden: boolean;
  /** Its items across every group. */
  readonly count: number;
  /** Over its items across every group; null when the view sums nothing. */
  readonly sums: Sums | null;
}

/** A view's field sums (field_sums) over some items: the count if asked, each number field's total. */
interface Sums {
  readonly count: number | null;
  /** By field id (wire keys are strings). */
  readonly fields: Readonly<Record<string, number>>;
}

/** GitHub's slice panel: the slice field's values, each with its items under the filter, "No <field>" first. */
interface Slice {
  readonly field: number;
  /** The value this answer shows; null for every item. */
  readonly applied: CellKey | null;
  readonly values: readonly (Heading & { readonly count: number })[];
}

interface GridCell {
  readonly column: CellKey;
  /** Every item in the cell, not the page. */
  readonly count: number;
  readonly rows: readonly GridRow[];
  readonly after: string | null;
  /** The view's field sums over the cell's items (not the page); null when the view sums nothing. */
  readonly sums: Sums | null;
}

interface GridGroup extends Heading {
  readonly count: number;
  /** One per shown column, in column order. */
  readonly cells: readonly GridCell[];
  /** Over the group's items, each once. */
  readonly sums: Sums | null;
}

/** A card's or a row's content: enough to draw it without a second read. */
interface GridRow {
  readonly itemId: number;
  readonly position: number;
  /** "Redacted": an item in a repository the caller doesn't read, titled to say so, with nothing of its content. */
  readonly type: "Issue" | "PullRequest" | "DraftIssue" | "Redacted";
  /** A Redacted row's owner wasn't asked (MAX_OWNERS_ASKED): checking more owners may show it. */
  readonly unasked?: true;
  readonly title: string;
  readonly number: number | null;
  readonly repo: { readonly owner: string; readonly name: string } | null;
  /** null for a draft. */
  readonly state: "open" | "closed" | null;
  readonly stateReason: string | null;
  readonly merged: boolean;
  /** A draft pull request. */
  readonly draft: boolean;
  /** An open issue waiting on another that's open (GitHub's Blocked icon, on a board's cards). */
  readonly blocked: boolean;
  readonly issueType: string | null;
  readonly assignees: readonly ProjectPerson[];
  readonly labels: readonly { readonly name: string; readonly color: string }[];
  /** `title` null until its Repo next tells it (the card says "Part of #n"). */
  readonly parent: {
    readonly number: number;
    readonly title: string | null;
  } | null;
  readonly subIssues: { readonly total: number; readonly completed: number };
  /** Its issue's or pull request's milestone, `dueOn` YYYY-MM-DD; null for none, and for a draft. */
  readonly milestone: {
    readonly title: string;
    readonly dueOn: string | null;
  } | null;
  /** An issue's linked pull requests, all in its own repository; empty for anything else. */
  readonly linkedPulls: readonly LinkedPull[];
  /** A pull request's reviewers; empty for anything else. */
  readonly reviewers: readonly Reviewer[];
  /** The facts' updatedAt: when its issue last changed (a draft's own). */
  readonly updatedAt: number;
  /** The item's own updatedAt, for a write's `expect`. */
  readonly itemUpdatedAt: number;
  /** Only the view's visible fields' values. */
  readonly values: readonly ItemValue[];
}

/** A filter's part that didn't apply: the rest still did (GitHub marks it and shows results). */
interface FilterError {
  readonly qualifier: string;
  readonly message: string;
}

/** A view's tab: every view of the Project, in order, comes with a grid. */
interface ViewTab {
  readonly number: number;
  readonly name: string;
  readonly layout: ViewLayout;
}

interface Grid {
  readonly project: ProjectVal;
  /** The caller's role, as GET / answers it: what the page offers (drag, Add item, Save). */
  readonly role: ProjectRole;
  /** The view tabs (≤ MAX_VIEWS), in order. */
  readonly views: readonly ViewTab[];
  /** The view as saved. */
  readonly view: ViewVal;
  /** What this answer used, overrides included. */
  readonly applied: {
    /** An unsaved layout draws as it would saved: a board's columns are its own, else Status. */
    readonly layout: ViewLayout;
    readonly filter: string | null;
    readonly sortBy: readonly ViewSort[];
    readonly groupBy: readonly number[];
    readonly verticalGroupBy: readonly number[];
    /** Count shows each heading's count; the fields are summed beside it. */
    readonly fieldSums: FieldSums;
  };
  readonly filterErrors: readonly FilterError[];
  /** False when a sort applies: the web keeps drags across columns, not reordering. */
  readonly manualOrder: boolean;
  readonly fields: readonly FieldVal[];
  /** [{key: "all"}] for a table. */
  readonly columns: readonly GridColumn[];
  /** [{key: "all"}] ungrouped; "none" first, when an item is in it. */
  readonly groups: readonly GridGroup[];
  readonly groupsAfter: string | null;
  /** Groups before this page. */
  readonly groupsBefore: number;
  /** Groups past this page. */
  readonly groupsMore: number;
  /** The page of groups before this one: its cursor (null: the first page) and how many it holds; null on the first. */
  readonly groupsPrevious: {
    readonly after: string | null;
    readonly count: number;
  } | null;
  /** Items the filter (and the slice) match, each once. */
  readonly total: number;
  /**
   * Some of the items read are from owners who weren't asked (MAX_OWNERS_ASKED), so this may be
   * partial: hidden before the filter, such an item matches almost none and is in no row. Judged
   * before the filter too, so it never says whether a hidden item would match.
   */
  readonly unasked: boolean;
  /** The view's slice panel; null when it slices by nothing. */
  readonly slice: Slice | null;
}

/** A roadmap bar's end: a date field's date, an iteration field's iteration (its days), or unset. */
type RoadmapEnd =
  | { readonly date: string }
  | { readonly iteration: FieldIteration }
  | null;

/** A roadmap row: a grid row with its bar's ends and the dates its markers name. */
interface RoadmapRow extends GridRow {
  /** The view's start field's value; null unset (or no start field). */
  readonly start: RoadmapEnd;
  readonly target: RoadmapEnd;
  /** Each date marker's field value, by field id (wire keys are strings). */
  readonly dates: Readonly<Record<string, string | null>>;
}

interface RoadmapGroup extends Heading {
  /** Every item in the group, not the page. */
  readonly count: number;
  /** The earliest start and the latest target over the whole group (YYYY-MM-DD); null when none has either. */
  readonly span: {
    readonly start: string | null;
    readonly target: string | null;
  } | null;
  readonly rows: readonly RoadmapRow[];
  /** The group's next page: GridQuery's `group` with column "all". */
  readonly after: string | null;
  /** Over the group's items, not its page. */
  readonly sums: Sums | null;
}

/**
 * GET /views/:n/roadmap's query: the grid's (verticalGroupBy unused; a group's next page is its cell
 * "all"), with unsaved start and target fields (null: the view's), and the window the milestones are
 * listed for (null: all). Every row comes whatever the window: GitHub's roadmap lists each item.
 */
interface RoadmapQuery extends GridQuery {
  readonly startField: number | null;
  readonly targetField: number | null;
  /** Unsaved markers (the Markers menu); null: the view's. */
  readonly markers: readonly RoadmapMarker[] | null;
  /** YYYY-MM-DD, inclusive. */
  readonly window: { readonly from: string; readonly to: string } | null;
}

/**
 * A roadmap's one read (GET /views/:n/roadmap, GridQuery's overrides and paging): the grid's groups as
 * bars, the iterations its start, target and markers name, and its items' milestones with due dates.
 * The window and zoom are the web's: everything here is the view's, whatever the window.
 */
interface Roadmap extends Omit<Grid, "columns" | "groups" | "applied"> {
  readonly applied: Grid["applied"] & {
    readonly startField: number | null;
    readonly targetField: number | null;
    readonly markers: readonly RoadmapMarker[];
  };
  readonly groups: readonly RoadmapGroup[];
  readonly iterations: readonly {
    readonly fieldId: number;
    readonly name: string;
    readonly iterations: readonly FieldIteration[];
  }[];
  readonly milestones: readonly {
    readonly title: string;
    readonly dueOn: string;
    readonly repo: string;
  }[];
}

/** A view page's one read (GET /views/:n/page): a roadmap's when the applied layout is one, else a grid. */
type ViewPage =
  | { readonly kind: "grid"; readonly grid: Grid }
  | { readonly kind: "roadmap"; readonly roadmap: Roadmap };

/** GET /views/:n/items (GitHub's view items): the filter applied, in the view's order, a page. */
interface ViewItemsQuery {
  readonly first: number;
  readonly after: string | null;
  /** As ItemsQuery's. */
  readonly texts: boolean;
  /** As ItemsQuery's. */
  readonly whole: boolean;
}

/** GET /items: a page of items in order. */
interface ItemsQuery {
  readonly archived: Archived;
  readonly first: number;
  readonly after: string | undefined;
  /**
   * The page's texts will be asked for: it ends before its items come from more than
   * MAX_TEXT_REPOS repositories, so one GET /items/texts answers them all. The next page goes on.
   */
  readonly texts: boolean;
  /**
   * Never a partial answer (the API's and MCP's, whose reader has no page to compare with): no item
   * is shown as unasked. A list in the Project's order ends before the first item whose owner
   * wasn't asked, and the next page goes on. A filter, a sort or a search needs every owner's answer
   * first, so while some are left it answers no rows, `unasked`, and a cursor that checks the next
   * ones: what's said depends on the Project's repositories alone, never on what would match.
   */
  readonly whole: boolean;
  /**
   * GitHub's Projects filter (`items(query:)`, REST's `q`), as a view's filter is: "" for none. It's
   * matched against the open items the object keeps (MAX_COPIED_ITEMS), in the Project's order.
   */
  readonly query: string;
}

/** The most repositories one GET /items/texts reads: one call each. */
const MAX_TEXT_REPOS = 20;

/** GET /items/texts: what each item's issue or pull request says now; one the caller can't read isn't here. */
interface ItemTexts {
  readonly texts: readonly { readonly itemId: number; readonly body: string }[];
}

/**
 * GET /items/contains: which of one repository's issue and pull request numbers are items here, the
 * archived ones included, in ascending order. None for a repository the caller doesn't read.
 */
interface Contains {
  readonly numbers: readonly number[];
}

/** As many of `items`, in order, as come from at most MAX_TEXT_REPOS repositories. */
function withinTextRepos(items: readonly ItemVal[]): readonly ItemVal[] {
  const repos = new Set<number>();
  const past = items.findIndex((i) => {
    const f = contentFacts(i.content);
    if (f !== undefined) repos.add(f.repoId);
    return repos.size > MAX_TEXT_REPOS;
  });
  return past === -1 ? items : items.slice(0, past);
}

/** The most items a cell's page holds. */
const MAX_PER_CELL = 50;
/**
 * A page of groups ends at this many groups, or before the group that would take its rows past
 * this many: a Project of many small groups fits one page, and no answer grows with the Project.
 */
const MAX_GROUPS = 100;
const MAX_GROUP_ROWS = 500;

/** An item's place in a page: `<position>:<itemId>`, base64url, opaque to the caller (`after`). */
function itemCursor(item: ItemVal): string {
  return btoa(String(item.position) + ":" + String(item.itemId))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The cursor before every item: a cell's whose cards a read counted and didn't draw. */
const START_CURSOR = btoa(String(-Number.MAX_VALUE) + ":0")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

/** The place an itemCursor names; null for anything else. */
function parseItemCursor(
  raw: string,
): { readonly position: number; readonly itemId: number } | null {
  let s: string;
  try {
    s = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^(-?[\d.e+-]+):(\d+)$/.exec(s);
  const position = Number(m?.[1]);
  const itemId = Number(m?.[2]);
  return m !== null && Number.isFinite(position) && Number.isSafeInteger(itemId)
    ? { position, itemId }
    : null;
}

/** A whole read's cursor while owners are left: how many calls have checked, and the page it's for. */
function checkCursor(checks: number, after: string | null): string {
  return btoa("C" + String(checks) + ":" + (after ?? ""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The calls so far and the page a cursor is for: any cursor but a checkCursor is the page's own. */
function parseCheckCursor(raw: string | null): {
  readonly checks: number;
  readonly after: string | null;
} {
  let s = "";
  try {
    s = atob((raw ?? "").replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    // Not base64url: the page's reader says so.
  }
  const m = /^C(\d{1,4}):([\w-]*)$/.exec(s);
  return m === null
    ? { checks: 0, after: raw }
    : { checks: Number(m[1]), after: m[2] === "" ? null : (m[2] ?? null) };
}

/**
 * What a field's or an item's route answers beside its own value: the Project and its fields, so a
 * front shapes GitHub's answer (its URLs, an item's values by field) from the one call.
 */
interface Framed {
  readonly project: ProjectVal;
  readonly fields: readonly FieldVal[];
}

type FramedField = Framed & { readonly field: FieldVal };
/** How many items, archived ones too, have a value in a field: what deleting it would lose. */
/** The most values GET /fields/:id/use counts, so its rows don't grow with the Project: past it,
 *  `used` is this and a page says "or more". */
const FIELD_USE_COUNTED = 1_000;

interface FieldUse {
  /** Items with a value in it, counted up to FIELD_USE_COUNTED. */
  readonly used: number;
  /** By option or iteration id, where the field has them; one no item has isn't here. */
  readonly usedBy: Readonly<Record<string, number>>;
}
/** GET /fields/:id/use's answer, a writer's. */
type FramedFieldUse = FramedField & FieldUse;
type FramedItem = Framed & { readonly item: ItemVal };
/**
 * What "Auto-close issue" did with a Status write: closed the issue; left it open, as whoever set the
 * Status may not close it in its repository; or couldn't tell, as the repository didn't answer.
 */
type AutoClose = "closed" | "refused" | "failed";
/**
 * What became of reopening the issue (ItemPatch.reopen). `changed`: it's closed, and it has changed
 * since that close; `refused`: the caller may not reopen it; `failed`: its Repo didn't answer.
 */
type Reopened = "reopened" | "changed" | "refused" | "failed";
/** An issue's state as its Repo just set it, for the item's copy of it. */
type IssueState = Pick<
  ContentFacts,
  "state" | "stateReason" | "updatedAt" | "closedAt"
>;
/** The Repo's answer to an item's Status (PUT /project-items/:n/:projectId). */
interface StatusTold {
  readonly autoClose: AutoClose | null;
  readonly reopened: Reopened | null;
  /** The issue's state now, when this closed or reopened it. */
  readonly issue: IssueState | null;
}
/** One item's part of a Project telling a Repo many Statuses: what StatusTold answers for one. */
interface StatusTell {
  readonly number: number;
  readonly itemId: number;
  readonly status: ItemStatus;
  readonly close: boolean;
  readonly reopen: number | null;
}
/** The Repo's answer to them (PUT /project-items/statuses/:projectId), one each, in their order. */
interface StatusesTold {
  readonly told: readonly StatusTold[];
}
/**
 * A write's answer: the item now, what it changed as it was (ItemBefore), and what auto-close did,
 * null when it had nothing to do (off, another Status, a pull request, an issue closed already).
 */
type ChangedItem = FramedItem & {
  readonly before: ItemBefore;
  readonly autoClose: AutoClose | null;
  /** What reopening did; null when the write didn't ask, or the issue was open already. */
  readonly reopened: Reopened | null;
};
type FramedItems = Framed & {
  readonly page: Page<ItemVal>;
  /**
   * Some owners weren't asked whether the caller reads their items. Judged before any filter, so it
   * never says a hidden item matched. On a `whole` read the page is then empty, its total 0 (nothing
   * is counted yet) and its `after` goes on checking.
   */
  readonly unasked: boolean;
};
/**
 * GET /views/:n/items's answer: the page, with the view it's of and every view (≤ MAX_VIEWS), so
 * one call draws a view and its tabs. View 0 asks for the first view.
 */
type FramedViewItems = FramedItems & {
  /**
   * Whether `page.total` counts what the view shows. False for a filtered view in the Project's
   * order: its page holds what matched among the items it looked at, and `total` is the Project's
   * open items, since what matches past the page isn't read (githost#715).
   */
  readonly counted: boolean;
  readonly view: ViewVal;
  readonly views: readonly ViewVal[];
};
/** The archived items, and what the caller may do here: a writer brings them back. */
type FramedArchive = FramedItems & {
  readonly role: ProjectRole;
};
/** The items a POST /archive changed, as they are now; one gone, or already so, isn't among them. */
type FramedArchived = Framed & { readonly items: readonly ItemVal[] };
/** An item a POST /items/values left holding what was asked, and what that did to its issue. */
interface ItemValueWas {
  readonly itemId: number;
  /** What it held before: its Undo's `value`. */
  readonly value: ValueSet["value"];
  readonly autoClose: AutoClose | null;
  /** When this write closed its issue: its Undo's `reopen`. */
  readonly closedAt: number | null;
  readonly reopened: Reopened | null;
  /**
   * The item it came after when it was placed, null at the top: its Undo's `after`, once those placed
   * later are back. Undefined when it wasn't placed.
   */
  readonly after: number | null | undefined;
}

/**
 * What a POST /items/values did: the items that hold what was asked, as they are now, with what each
 * held (`before`, in the same order; one that held it already is among them, unwritten). Left as they
 * were: `changed`, which held something other than `was`, and `waiting`, whose issues are in more
 * repositories than one write tells of a Status (MAX_PASTE_REPOS); asked again, they're next. One
 * gone, or in a repository the caller doesn't read, is in none of them.
 */
type FramedValuesSet = Framed & {
  readonly items: readonly ItemVal[];
  readonly before: readonly ItemValueWas[];
  readonly changed: readonly number[];
  readonly waiting: readonly number[];
};

/** A page of a list: `after` the cursor of the last row shown; null at the end. */
interface Page<T> {
  readonly rows: readonly T[];
  readonly total: number;
  readonly after: string | null;
}

/** The most rows a page holds (GitHub's `first` and `per_page` ≤ 100). */
const MAX_PAGE = 100;
/** The most fields a Project has (GitHub's 50). */
const MAX_FIELDS = 50;
/**
 * The most deleted fields kept to be restored. An item's values are read with those of its deleted fields among
 * them, so this bounds what a read of every item costs beyond its fields' own.
 */
const MAX_DELETED_FIELDS = 20;
/**
 * The most iterations one save of an iteration field gives: the window a writer sees (the active
 * one, KEPT_UPCOMING upcoming and the last completed) with room to add, so a save writes a bounded
 * number of rows. Older ones aren't given and stay.
 */
const MAX_ITERATIONS_SAVED = 100;
/** The most options a single select has. */
const MAX_OPTIONS = 50;
/**
 * The most columns a board read from open_values draws cards in: every option and "No <field>". An
 * iteration field can have more columns, its old ones, which show their count and load their cards
 * when asked.
 */
const MAX_DRAWN_COLUMNS = MAX_OPTIONS + 1;
/** The most items a Project holds, archived included (GitHub's 50,000). */
const MAX_ITEMS = 50_000;
/**
 * The most open items a Project filters, sorts by a field, groups, sums, charts or auto-archives
 * from: those work from a copy of its open items kept in memory (projects-sql.ts selectLiveItems),
 * which at 50,000 took 3.5 s and some 60 MB. Past this, they answer `tooLarge` (or, in the
 * background, stand paused); views in the Project's order work, and so does a board by one select or
 * iteration (projects-ops.ts boardInOrder). Why no stored index serves the rest: githost#715.
 */
const MAX_COPIED_ITEMS = 10_000;

/**
 * A query's `is:archived` and `-is:archived` taken out (GitHub's `items(query:)` and REST's `q`):
 * which items it reads, and the rest of it, for the filter.
 */
function archivedOf(query: string): {
  readonly archived: "no" | "yes";
  readonly rest: string;
} {
  let archived: "no" | "yes" = "no";
  const rest = query
    .replace(
      /(^|\s)(-?)is:archived(?=\s|$)/gi,
      (_m, sp: string, not: string) => {
        if (not === "") archived = "yes";
        return sp;
      },
    )
    .trim();
  return { archived, rest };
}

/** The most people a draft is assigned to, as an issue's assignees on GitHub. */
const MAX_DRAFT_ASSIGNEES = 10;

/** What a read that needs the copy says past MAX_COPIED_ITEMS. */
const tooLarge = (open: number): string =>
  "This Project has " +
  open.toLocaleString("en-US") +
  " open items. Filtering, sorting by a field, grouping and sums need at most " +
  MAX_COPIED_ITEMS.toLocaleString("en-US") +
  ": archive some to use them. Views in the Project's order work.";
/** The most issues one POST /items/batch adds (GitHub's Add item from repository). */
const MAX_BATCH_ADD = 50;
/** The most items one POST /items/values sets. */
const MAX_PASTE = 50;
/**
 * The most repositories one POST /items/values tells of a Status, one call each: the route's calls
 * stay fixed however many items are set.
 */
const MAX_PASTE_REPOS = 5;
/** The longest title and body, GitHub's: an issue's. */
const MAX_TITLE = 256;
const MAX_BODY = 65_536;

/** Which items a list shows. */
type Archived = "no" | "yes" | "all";

/** The binding as far as the client uses it, and the seal it acts with. */
interface ProjectAccess {
  readonly ProjectDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
  /** The reader's zone, an IANA name, sent as ZONE_HEADER: a filter's `@today` and `@current` are their day. */
  readonly zone?: string | undefined;
}

/** The header the reader's zone travels in, from githost's web to a Project. */
const ZONE_HEADER = "githost-zone";

export { ZONE_HEADER };

export type {
  ProjectOrgRemovedAnswer as OrgRemovedAnswer,
  ProjectDeletion,
  DeletedProjectVal,
  ProjectRemoved,
  DeletedField,
  DeletedFieldVal,
  DeletedFields,
  FieldRemoved,
  FieldRestored,
  AutoClose,
  StatusTold,
  IssueState,
  Reopened,
  AutoAddPatch,
  AutoAddSave,
  AutoAddVal,
  AutoArchiveSave,
  AutoArchiveVal,
  OfferAnswer,
  CellKey,
  RepoPermission,
  FilterError,
  Grid,
  GridCell,
  GridColumn,
  GridGroup,
  GridPage,
  GridQuery,
  Roadmap,
  RoadmapEnd,
  RoadmapGroup,
  RoadmapQuery,
  RoadmapRow,
  Slice,
  Sums,
  ViewPage,
  ViewTab,
  GridRow,
  Heading,
  ViewItemsQuery,
  ContentExtras,
  LinkedPull,
  Reviewer,
  ReviewWord,
  JoinAnswer,
  ItemsAdd,
  FramedItemsAdded,
  BatchJoin,
  BatchJoinAnswer,
  ColumnSettings,
  FieldSums,
  FramedView,
  FramedViews,
  FramedCollaborators,
  FramedAccess,
  BaseRoleSet,
  Telling,
  AssignableAnswer,
  RoadmapMarker,
  RoadmapSettings,
  RoadmapZoom,
  SortDirection,
  ViewCreate,
  ViewLayout,
  ViewPatch,
  ViewSort,
  ViewVal,
  Archived,
  ContentFacts,
  FactsAnswer,
  FactsTold,
  DeletedTold,
  HeldAsk,
  HeldItem,
  HeldAnswer,
  ItemStatus,
  CustomFieldType,
  ItemsQuery,
  ItemTexts,
  Contains,
  DraftAdd,
  ChartLayout,
  ChartMeasure,
  ChartDrawn,
  ChartNamed,
  ChartPatch,
  ChartSave,
  ChartVal,
  FieldChart,
  TimeChart,
  StatusUpdateStatus,
  StatusUpdateVal,
  StatusUpdateSave,
  StatusUpdatesQuery,
  FramedStatusUpdates,
  Insights,
  ItemState,
  BurnupRange,
  BurnupQuery,
  BurnupPoint,
  Burnup,
  InsightsQuery,
  ProjectCopy,
  ProjectTemplate,
  TemplateDraft,
  TemplateField,
  TemplateView,
  FramedWorkflows,
  WorkflowKind,
  WorkflowPatch,
  WorkflowVal,
  ItemConvert,
  DraftFacts,
  FieldCreate,
  FieldIteration,
  FieldOption,
  FieldPatch,
  ColumnPatch,
  OptionPatch,
  FieldType,
  FieldVal,
  Framed,
  FieldUse,
  FramedField,
  FramedFieldUse,
  ChangedItem,
  FramedItem,
  ArchiveQuery,
  ArchiveSet,
  ItemValueSet,
  ValuesSet,
  ItemValueWas,
  FramedValuesSet,
  StatusTell,
  StatusesTold,
  FramedArchive,
  FramedArchived,
  FramedItems,
  FramedViewItems,
  ItemAdd,
  ItemContent,
  RepoAddress,
  RolesChanging,
  RolesEndedAnswer,
  RolesGiven,
  StandingAnswer,
  OwnersChecked,
  OwnersAsk,
  OwnersAsked,
  PeopleAsk,
  StoredContent,
  AssigneesChange,
  ItemBefore,
  ItemMove,
  NamedSet,
  ItemPatch,
  ItemVal,
  ItemValue,
  IterationConfig,
  IterationSave,
  OptionColor,
  OptionSave,
  Page,
  ProjectAccess,
  ProjectCreate,
  ProjectPatch,
  ProjectSaved,
  ProjectPerson,
  ProjectRole,
  ListStanding,
  ProjectStanding,
  Collaborator,
  CollaboratorSet,
  TeamCollaborator,
  TeamCollaboratorSet,
  ProjectVal,
  ProjectView,
  ValueSet,
};
export {
  MAX_COPIED_ITEMS,
  MAX_DRAFT_ASSIGNEES,
  archivedOf,
  ITEM_STATES,
  itemStateOf,
  BURNUP_RANGES,
  MAX_STATE_ROWS,
  BURNUP_DAILY_DAYS,
  tooLarge,
  WORKFLOWS,
  MAX_WORKFLOWS,
  MAX_WORKFLOW_NAME,
  ARCHIVE_EVERY,
  ARCHIVE_SOON,
  AUTO_ARCHIVE_DEFAULT,
  MAX_ARCHIVE_PASS,
  MAX_AUTO_ADDS,
  CHART_LAYOUTS,
  CHART_MEASURES,
  CHART_SLOTS,
  MAX_CHARTS,
  STATUS_UPDATE_STATUSES,
  MAX_STATUS_UPDATE_BODY,
  MAX_STATUS_UPDATES_PAGE,
  MAX_CHART_KEYS,
  MAX_COPIED_DRAFTS,
  MAX_GROUPS,
  MAX_GROUP_ROWS,
  MAX_PER_CELL,
  COLUMNS_DEFAULT,
  LAYOUTS,
  MAX_FILTER,
  MAX_VIEW_NAME,
  MAX_VIEWS,
  ROADMAP_DEFAULT,
  SUMS_DEFAULT,
  ZOOMS,
  itemCursor,
  parseItemCursor,
  checkCursor,
  parseCheckCursor,
  SPARE_CHECKS,
  MAX_PEOPLE_NAMED,
  MAX_FILTER_LOGINS,
  START_CURSOR,
  MAX_DRAWN_COLUMNS,
  COLORS,
  CUSTOM_TYPES,
  MAX_BODY,
  MAX_FIELDS,
  MAX_DELETED_FIELDS,
  MAX_ITERATIONS_SAVED,
  HELD_PAGE,
  HELD_ASIDE,
  MAX_ITEM_LINKED,
  MAX_ITEM_REVIEWERS,
  MAX_ITEMS,
  FIELD_USE_COUNTED,
  MAX_BATCH_ADD,
  MAX_PASTE,
  MAX_PASTE_REPOS,
  MAX_OPTIONS,
  MAX_PAGE,
  MAX_TITLE,
  ROLE_RANK,
  REPO_RANK,
  ROLES_BLOCKED,
  MAX_COLLABORATORS,
  MAX_TEAM_COLLABORATORS,
  MAX_STANDING_REPOS,
  MAX_OWNERS_ASKED,
  OWNER_ANSWER_MS,
  MAX_OWNER_ANSWERS,
  MAX_TEXT_REPOS,
  withinTextRepos,
  contentFacts,
  projectName,
};
