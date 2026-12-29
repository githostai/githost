// What a Project does (projects.ts): who may, then the change, over the object's own tables. Every
// call reaches beyond the object only through its ports, each one subrequest: the owner's Tenant for
// the caller's standing, an item's Repo for its facts, the directory for logins and the index.
import { failureLine } from "@githost/lib/failure-line";
import { alarmAt } from "@githost/lib/alarm-at";
import type { StatusFacts } from "@githost/directory/projects";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import * as Projects from "./projects.ts";
import * as ProjectsBurnup from "./projects-burnup.ts";
import * as ProjectsFilter from "./projects-filter.ts";
import * as ProjectsGrid from "./projects-grid.ts";
import { countItems } from "@githost/lib/row-meter-part";
import * as ProjectsSql from "./projects-sql.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import {
  keysNewIn,
  type KeysWritten,
  type Written,
} from "@githost/lib/keys-written";
import * as ProjectsAudit from "./projects-audit.ts";

/** What a Project reaches beyond itself, each one subrequest, on the caller's own seal. */
interface ProjectPorts {
  /**
   * The caller's standing with the owner, and which of `repos` (items' repositories) it reads, each
   * as its own owner's Tenant says (POST /projects/standing): the directory says whose each is (1),
   * then the Project's owner's Tenant and those of up to two others (3), or three (4) for a whole
   * read; `how` says which others (Projects.OwnersAsk).
   */
  readonly standing: (
    ownerId: number,
    repos: readonly number[],
    how: Projects.OwnersAsk,
    /** The Project's teams, for its owner's Tenant to say which the caller is in. */
    teams: readonly number[],
    /** The people to name as they are now, in the same directory batch (githost#679). */
    people?: Projects.PeopleAsk,
  ) => Promise<Projects.StandingAnswer & Partial<Projects.OwnersAsked>>;
  /**
   * Ask the next owners of `repos` (up to MAX_OWNERS_ASKED) that have no remembered answer for the
   * caller, and remember theirs: the directory (1) and the Tenants (1 + 3, the Project's owner fresh).
   */
  readonly checkOwners: (
    ownerId: number,
    repos: readonly number[],
  ) => Promise<Projects.OwnersChecked>;
  /** An issue or pull request, as the caller may read it (its Repo's GET /issues/:n). */
  readonly issue: (repoId: number, number: number) => Promise<Issues.Val>;
  /**
   * The same read, recording in its Repo that it's item `itemId` here, in the same call (POST
   * /project-items/:n): from then on its Repo tells this Project when it changes (PUT /items/facts).
   */
  readonly join: (
    repoId: number,
    number: number,
    m: { readonly projectId: number; readonly itemId: number },
  ) => Promise<Projects.JoinAnswer>;
  /**
   * A new issue, opened as the caller in its Repo (POST /issues): a draft converted. Its Repo
   * decides whether the caller may.
   */
  readonly open: (
    repoId: number,
    issue: {
      readonly title: string;
      readonly body: string;
      readonly assignees: readonly number[];
      /** Sent again with the same one, it's the issue opened then (sends/sends.ts). */
      readonly sentId?: string | undefined;
    },
  ) => Promise<{ readonly number: number }>;
  /**
   * People put on an issue or pull request, or taken off it, as the caller in its Repo (POST or
   * DELETE /issues/:n/assignees), which decides whether the caller may. Answers it as it is then.
   */
  readonly assign: (
    repoId: number,
    number: number,
    people: readonly number[],
    mode: "add" | "remove",
  ) => Promise<Issues.Val>;
  /** A new Project made by its owner's Tenant (POST /projects), as the caller: a copy. */
  readonly makeProject: (
    ownerId: number,
    make: {
      readonly title: string;
      readonly ownerLogin: string;
      readonly template: Projects.ProjectTemplate;
    },
  ) => Promise<Projects.ProjectVal>;
  /**
   * A repository told the Project adds from it by itself, judged as the caller reads it, or no
   * longer does (PUT or DELETE /project-items/auto/:id).
   */
  readonly autoAdd: (
    repoId: number,
    projectId: number,
    on: boolean,
  ) => Promise<void>;
  /** Its Repo told the item's Status (PUT /project-items/:n/:projectId). */
  readonly status: (
    repoId: number,
    number: number,
    m: {
      readonly projectId: number;
      readonly itemId: number;
      readonly status: Projects.ItemStatus;
      /** The Status is the one "Auto-close issue" closes at: close the issue, as the person may. */
      readonly close: boolean;
      /** Reopen the issue this closed at this time, as the person may (ItemPatch.reopen). */
      readonly reopen: number | null;
    },
  ) => Promise<Projects.StatusTold>;
  /** One Repo told many of its items' Statuses (PUT /project-items/statuses/:projectId). */
  readonly statuses: (
    repoId: number,
    projectId: number,
    items: readonly Projects.StatusTell[],
  ) => Promise<Projects.StatusesTold>;
  /** Its Repo forgets that it's an item here (DELETE /project-items/:n/:projectId). */
  readonly leave: (
    repoId: number,
    number: number,
    projectId: number,
  ) => Promise<void>;
  /**
   * Up to MAX_BATCH_ADD of one repository's issues read as the caller reads them, and joined, each
   * with its Status, in one call (POST /project-items/batch).
   */
  readonly joinMany: (
    repoId: number,
    b: Projects.BatchJoin,
  ) => Promise<Projects.BatchJoinAnswer>;
  /**
   * Whose account each login is now, lowercased as asked: an old login resolves to the account that
   * goes by another, and an agent's `owner/name` to the agent (1). For a filter with no reader to
   * name its people (auto-archive).
   */
  readonly accounts: (
    logins: readonly string[],
  ) => Promise<ReadonlyMap<string, number>>;
  /** Accounts by id, as the directory names them; one not there is left out. */
  readonly people: (
    ids: readonly number[],
  ) => Promise<readonly Projects.ProjectPerson[]>;
  /**
   * The caller's permission on the repository, as its Repo's GET / computes it (can(), the caller's
   * grant and token included); null when it reads it only as a visitor. Throws as the Repo answered
   * (404 for one it can't read).
   */
  readonly repoPermission: (
    repoId: number,
  ) => Promise<Projects.RepoPermission | null>;
  /**
   * The text of the repository's issues and pull requests with these numbers, as the caller may read
   * them (1). Throws as the Repo answered (404 for one the caller can't read).
   */
  readonly texts: (
    repoId: number,
    numbers: readonly number[],
  ) => Promise<Issues.Texts["texts"]>;
  /**
   * Which of these agents are retired or revoked, as the directory has them: one read. At most
   * the Project's MAX_COLLABORATORS and as many again in the change, well within MAX_NAMED.
   */
  /** Which of these agents are this person's own (1). */
  readonly agentsOf: (
    ownerId: number,
    ids: readonly number[],
  ) => Promise<ReadonlySet<number>>;
  readonly agentsGone: (
    ids: readonly number[],
  ) => Promise<ReadonlyMap<number, "retired" | "revoked">>;
  /** When the roles given these accounts by name stopped counting, as the owner's Tenant says (1): those that did. */
  readonly rolesEnded: (
    ownerId: number,
    ids: readonly number[],
  ) => Promise<ReadonlyMap<number, number>>;
  /** The owner's Tenant told whose roles by name are about to change, for it to tell each of them (1). */
  readonly rolesChanging: (
    ownerId: number,
    change: Projects.RolesChanging,
  ) => Promise<void>;
  /** The directory's row: title, visibility and state now. */
  readonly indexSet: (p: Projects.ProjectVal) => Promise<void>;
  /** The directory's counts: items not archived, and fields. */
  readonly indexCounts: (
    id: number,
    counts: { readonly items: number; readonly fields: number },
  ) => Promise<void>;
  /** The directory's word of where the Project stands: its newest status update, changed at `at`. */
  readonly indexStatus: (
    id: number,
    newest: StatusFacts,
    at: number,
  ) => Promise<void>;
  /** The directory's whole row, its teams and its people, as the Project is now. */
  readonly indexAll: (p: Listing) => Promise<void>;
  /** The directory's row out of its lists, kept for a restore. */
  readonly indexDeleted: (
    p: Projects.ProjectVal,
    d: Projects.ProjectDeletion,
  ) => Promise<void>;
  /** The directory forgets the Project, for good. */
  readonly indexRelease: (id: number) => Promise<void>;
  /** The directory links or unlinks a repository. */
  readonly indexLink: (
    id: number,
    repoId: number,
    linked: boolean,
  ) => Promise<void>;
}

/** All the directory keeps of a Project: what its lists and its teams' pages show. */
interface Listing {
  readonly project: Projects.ProjectVal;
  readonly items: number;
  readonly fields: number;
  readonly newest: StatusFacts;
  readonly teams: readonly Projects.TeamCollaborator[];
  readonly people: readonly {
    readonly accountId: number;
    /** When its role was last given: the directory's lists judge it as roleOf does. */
    readonly givenAt: number;
    /** From making the Project: given in the same moment (projects-sql.ts insertProject). */
    readonly made: boolean;
  }[];
}

/** Who asks: a principal by its claims, or no one (a signed-out reader). */
type ProjectCaller = Projects.ProjectPerson | undefined;

interface ProjectContext {
  readonly sql: SqlStorage;
  /** For an act the audit log records (projects-audit.ts). */
  readonly storage: DurableObjectStorage;
  /** Who the claims say acts, for the audit log. */
  readonly actor: Audit.Actor;
  readonly ports: ProjectPorts;
  readonly caller: ProjectCaller;
  /** Whether the caller is a person at their full strength (lib's actsAsPerson), as what can't be undone takes. */
  readonly asPerson: boolean;
  readonly now: number;
  /** The reader's zone, as githost's web says it (Projects.ZONE_HEADER), for a filter's `@today`; none from the API. */
  readonly zone: string | undefined;
  /** The refusal for keys in what's written, its githost tokens sent to be ended (1 call, only with one). */
  readonly keyRefusal: (what: string, keys: KeysWritten) => Promise<HttpError>;
}

/**
 * Refuses a write whose words hold a key they didn't hold before (lib's keys-written.ts). When there's none it waits for
 * nothing but its own turn, so no other write comes between a guard before it and the write after it.
 */
async function requireNoKey(
  ctx: ProjectContext,
  what: string,
  texts: readonly Written[],
): Promise<void> {
  const keys = keysNewIn(texts);
  if (keys !== undefined) throw await ctx.keyRefusal(what, keys);
}

/** The words a field's value is, for requireNoKey: none for a field that isn't text. */
const wordsOf = (stored: Stored | undefined): string | undefined =>
  stored?.kind === "text" ? stored.text : undefined;

/** What the item's field says now, where it's text. */
function wordsIn(
  item: Projects.ItemVal | undefined,
  fieldId: number,
): string | undefined {
  const v = item?.values.find((x) => x.fieldId === fieldId);
  return v?.kind === "text" ? v.text : undefined;
}

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

function projectOf(ctx: ProjectContext): Projects.ProjectVal {
  return ProjectsSql.selectProject(ctx.sql) ?? notFound();
}

/** The repositories of the items a caller is about to be shown, which the caller must read to see them. */
/** The repositories the caller reads, and those whose owners weren't asked (Projects.MAX_OWNERS_ASKED). */
type Readable = ReadonlySet<number> & {
  readonly unasked?: ReadonlySet<number>;
  readonly left?: number;
  readonly owners?: number;
  readonly addresses?: ReadonlyMap<number, Projects.RepoAddress>;
  /** People's logins now, by id: a copy keeps the one they had when its issue last changed. */
  readonly named?: ReadonlyMap<number, string>;
  /** A filter's logins, lowercased, to whose account each is now (ProjectsFilter's scope `people`). */
  readonly logins?: ReadonlyMap<string, number>;
};

/**
 * The caller's role here: the owner's owners admin; an organization's members its base role; anyone
 * reads a public Project. And which of `repos`, the repositories of the items it's about to be shown,
 * it reads. One Tenant call for a principal, or for a stranger shown items; none for a stranger shown
 * none.
 */
async function roleOf(
  ctx: ProjectContext,
  p: Projects.ProjectVal,
  repos: readonly number[],
  how: Projects.OwnersAsk,
  people: Projects.PeopleAsk | undefined,
): Promise<{
  readonly role: Projects.ProjectRole | "none";
  readonly readable: Readable;
  /** Why an agent has no role here, where the owner's members have one (Projects.StandingAnswer.membersOnly). */
  readonly membersOnly: string | null;
}> {
  // Its teams, for a signed-in caller of an organization's Project: the Tenant says which they're in.
  const teams =
    ctx.caller === undefined || p.ownerType !== "Organization"
      ? []
      : ProjectsSql.selectTeamCollaborators(ctx.sql).map((t) => t.teamId);
  const answer: Projects.StandingAnswer & Partial<Projects.OwnersAsked> =
    ctx.caller === undefined && repos.length === 0
      ? {
          standing: "outside",
          readable: [],
          unasked: [],
          cap: null,
          membersOnly: null,
          teams: [],
          rolesEndedAt: 0,
        }
      : await ctx.ports.standing(
          p.ownerId,
          repos.slice(0, Projects.MAX_STANDING_REPOS),
          how,
          teams,
          people,
        );
  const readable: Readable = Object.assign(new Set(answer.readable), {
    unasked: new Set(answer.unasked),
    left: answer.left ?? 0,
    owners: answer.owners ?? 0,
    addresses: answer.addresses ?? new Map<number, Projects.RepoAddress>(),
    named: answer.named ?? new Map<number, string>(),
    logins: answer.logins ?? new Map<string, number>(),
  });
  const standing = answer.standing;
  const role: Projects.ProjectRole | "none" =
    standing === "owner"
      ? "admin"
      : standing === "member"
        ? p.baseRole
        : standing === "owner-reader" ||
            (standing === "reader" && p.baseRole !== "none")
          ? "read"
          : "none";
  // A collaborator's own role here, when it's higher (GitHub's project collaborators), and given since they
  // last left the organization: the Tenant says when, and that none counts while they're blocked.
  // An agent's is no more than its token gives it (organization_projects): none gives
  // nothing and read reads. Write is the most a grant gives here (there's no admin level), so it
  // leaves a named admin its role: the creator's (githost#133) or one an admin gave.
  const named =
    ctx.caller === undefined
      ? undefined
      : ProjectsSql.selectCollaboratorRole(
          ctx.sql,
          ctx.caller.id,
          answer.rolesEndedAt,
        );
  // A named role, cut to what the caller's token gives (the cap), whether it's the caller's own
  // or a team's: a fine-grained token without the Projects permission gets neither.
  const cap = answer.cap;
  const capped = (
    r: Projects.ProjectRole | undefined,
  ): Projects.ProjectRole | undefined =>
    r === undefined || cap === null
      ? r
      : cap === "none"
        ? undefined
        : cap === "read" && Projects.ROLE_RANK[r] > Projects.ROLE_RANK.read
          ? cap
          : r;
  const own = capped(named);
  // A team's role, for a person in it (the Tenant names no team for an agent).
  const team = capped(ProjectsSql.selectTeamRole(ctx.sql, answer.teams));
  const best = [own, team].reduce<Projects.ProjectRole | "none">(
    (a, b) =>
      b !== undefined && Projects.ROLE_RANK[b] > Projects.ROLE_RANK[a] ? b : a,
    role,
  );
  if (p.public && Projects.ROLE_RANK[best] < Projects.ROLE_RANK.read)
    return { role: "read", readable, membersOnly: null };
  return {
    role: best,
    readable,
    // Said only of a Project its people see: of any other, it would tell the agent the Project exists.
    membersOnly:
      best === "none" && p.baseRole !== "none" ? answer.membersOnly : null,
  };
}

/**
 * A request's refusal, as whoever asked may hear it: someone who reads the Project hears why, and
 * anyone else gets its 404. One already known to read it (`readers`) isn't asked about again. A 404
 * passes as it is, so one thrown before `allowed` says only "Not Found", as `notFound` does.
 */
async function refusal(ctx: ProjectContext, e: unknown): Promise<unknown> {
  if (!(e instanceof HttpError) || e.status === 404 || e.status >= 500)
    return e;
  if (!readers.has(ctx)) await allowed(ctx, "read");
  return e;
}

/** The distinct repositories of these items (drafts have none), for roleOf. */
function reposOf(items: readonly ProjectsSql.ItemAlone[]): number[] {
  const ids = new Set<number>();
  for (const i of items)
    if (i.content.type === "Issue" || i.content.type === "PullRequest")
      ids.add(i.content.facts.repoId);
  return [...ids];
}

/**
 * The people these items show (authors, assignees, reviewers, creators), and the logins `filters`
 * name people by, for roleOf to name as they are now (githost#679).
 */
function peopleOf(
  items: readonly ProjectsSql.ItemAlone[],
  filters: readonly (string | null)[] = [],
): Projects.PeopleAsk {
  const ids = new Set<number>();
  for (const i of items) {
    ids.add(i.creator.id);
    const c = i.content;
    if (c.type === "DraftIssue")
      for (const p of c.draft.assignees) ids.add(p.id);
    else if (c.type === "Issue" || c.type === "PullRequest") {
      if (c.facts.author !== null) ids.add(c.facts.author.id);
      for (const p of c.facts.assignees) ids.add(p.id);
      for (const r of c.facts.reviewers) ids.add(r.person.id);
    }
  }
  return {
    ids: [...ids],
    logins: [...new Set(filters.flatMap((f) => ProjectsFilter.loginsNamed(f)))],
  };
}

/** One item's repository (none for a draft) and people, or neither for no such item, for roleOf. */
function askedOfItem(
  ctx: ProjectContext,
  itemId: number,
): [number[], Projects.OwnersAsk, Projects.PeopleAsk | undefined] {
  const had = ProjectsSql.selectItemAlone(ctx.sql, itemId);
  return had === undefined
    ? [[], "read", undefined]
    : [reposOf([had]), "read", peopleOf([had])];
}

/**
 * The item as the caller may see it: an issue or pull request in a repository it doesn't read is
 * GitHub's REDACTED item, its content gone and its values with it ("You don't have permission to
 * see this item"): a Project's field on it (a status, a note) can say what the issue is, so a public
 * Project shows none of it to someone who doesn't read the repository (githost#133). One it does read
 * has its repository's address as it is now, which a rename or a transfer changes without the issue.
 */
function seen(readable: Readable, had: Projects.ItemVal): Projects.ItemVal {
  const item = named(readable, had);
  const c = item.content;
  if (c.type !== "Issue" && c.type !== "PullRequest") return item;
  if (readable.has(c.facts.repoId)) {
    const address = readable.addresses?.get(c.facts.repoId);
    return address === undefined
      ? item
      : { ...item, content: { ...c, facts: { ...c.facts, ...address } } };
  }
  return {
    ...item,
    content:
      readable.unasked?.has(c.facts.repoId) === true
        ? { type: "Redacted", unasked: true }
        : { type: "Redacted" },
    // When its Status changed or its issue closed is the issue's news too.
    movedAt: null,
    values: [],
  };
}

/**
 * The item with each person's login as it is now, where the standing call named them: a copy keeps
 * the login a person had when its issue last changed, and a person's issues are spread over too
 * many repositories for anything to tell them all of a new one (githost#679).
 */
function named(readable: Readable, item: Projects.ItemVal): Projects.ItemVal {
  const now = readable.named;
  if (now === undefined || now.size === 0) return item;
  const person = (p: Projects.ProjectPerson): Projects.ProjectPerson => {
    const login = now.get(p.id);
    return login === undefined || login === p.login ? p : { ...p, login };
  };
  const c = item.content;
  const content: Projects.ItemContent =
    c.type === "DraftIssue"
      ? {
          ...c,
          draft: { ...c.draft, assignees: c.draft.assignees.map(person) },
        }
      : c.type === "Issue" || c.type === "PullRequest"
        ? {
            ...c,
            facts: {
              ...c.facts,
              author: c.facts.author === null ? null : person(c.facts.author),
              assignees: c.facts.assignees.map(person),
              reviewers: c.facts.reviewers.map((r) => ({
                ...r,
                person: person(r.person),
              })),
            },
          }
        : c;
  return { ...item, creator: person(item.creator), content };
}

/** The Project, the caller's role on it, and which of the repositories asked about they read. */
interface Access {
  readonly project: Projects.ProjectVal;
  readonly role: Projects.ProjectRole;
  readonly readable: Readable;
}

/** The requests whose caller `allowed` found reads the Project. */
const readers = new WeakSet<ProjectContext>();

/** At least `need`, or 404 for one who can't read it and 403 for one who reads but can't do this. */
async function allowed(
  ctx: ProjectContext,
  need: Projects.ProjectRole,
  repos: readonly number[] = [],
  how: Projects.OwnersAsk = "read",
  people?: Projects.PeopleAsk,
): Promise<Access> {
  const project = projectOf(ctx);
  const { role, readable, membersOnly } = await roleOf(
    ctx,
    project,
    repos,
    how,
    people,
  );
  // Deleted while its owner's Tenant answered.
  if (ProjectsSql.selectDeletion(ctx.sql) !== undefined) return notFound();
  if (role === "none")
    return membersOnly === null ? notFound() : forbidden(membersOnly);
  readers.add(ctx);
  if (Projects.ROLE_RANK[role] < Projects.ROLE_RANK[need])
    return forbidden(
      need === "admin"
        ? "Only the Project's admins may do this"
        : "You can read this Project but not change it",
    );
  if (need !== "read" && ctx.caller === undefined)
    return forbidden("Sign in to change a Project");
  // As it is now: another write may have come while the Tenant answered, and a change is made to this one.
  return { project: projectOf(ctx), role, readable };
}

/** An owner that couldn't be asked just now: a whole read says so, never that the item is hidden. */
const notAnswered = (): never => {
  throw new HttpError({
    status: 503,
    type: "unavailable",
    message:
      "Whether you can read some of this Project's items couldn't be checked just now: try again",
  });
};

/** Whether this item is hidden only because its repository's owner wasn't asked. */
function isUnasked(readable: Readable, item: Projects.ItemVal): boolean {
  const c = item.content;
  return (
    (c.type === "Issue" || c.type === "PullRequest") &&
    !readable.has(c.facts.repoId) &&
    readable.unasked?.has(c.facts.repoId) === true
  );
}

/**
 * A whole page in the Project's order (ItemsQuery.whole): the items before the first whose owner
 * wasn't asked. The owners are asked in the page's order, so the first item's always is, and a page
 * that would start at one unasked is one whose owner didn't answer.
 */
function beforeUnasked(
  readable: Readable,
  items: readonly Projects.ItemVal[],
): readonly Projects.ItemVal[] {
  const at = items.findIndex((i) => isUnasked(readable, i));
  return at === -1 ? items : at === 0 ? notAnswered() : items.slice(0, at);
}

/**
 * Where a whole read that needs every owner's answer stands (ItemsQuery.whole): undefined once
 * they've all answered, else the cursor that checks the next ones. It ends: past a call for each
 * MAX_OWNERS_ASKED owners and SPARE_CHECKS more, or past the repositories one standing call takes,
 * it says it can't be done here. What it says rests on the Project's repositories alone.
 */
function stillChecking(
  readable: Readable,
  repos: readonly number[],
  { checks, after }: { readonly checks: number; readonly after: string | null },
): string | undefined {
  const inOrder =
    " List its items with no sort or search instead: that needs no such check";
  if (repos.length > Projects.MAX_STANDING_REPOS)
    return invalid(
      "This Project has items from more than " +
        Projects.MAX_STANDING_REPOS.toLocaleString("en-US") +
        " repositories, too many to check which you can read before filtering them." +
        inOrder,
    );
  if ((readable.unasked?.size ?? 0) === 0) return undefined;
  if (readable.left === 0) return notAnswered();
  const most =
    Math.ceil((readable.owners ?? 0) / Projects.MAX_OWNERS_ASKED) +
    Projects.SPARE_CHECKS;
  if (checks + 1 >= most)
    return invalid(
      // Not how many owners: redacted items don't say, so neither does this.
      "This Project has items from too many other owners to check in time which you can read." +
        inOrder,
    );
  return Projects.checkCursor(checks + 1, after);
}

/**
 * How long the directory is given before the alarm tells it again: 2 seconds, then 8, 32 and so on as
 * its tries fail, to 10 minutes, for as long as it takes. The first come quickly because a list may be
 * showing what isn't so.
 */
const relistIn = (tries: number): number =>
  Math.min(2_000 * 4 ** tries, 600_000);

/** A telling under way, and whether another was under way in any of its time. */
interface Telling {
  alone: boolean;
}

/** The tellings under way in each Project, by the SqlStorage its Domain holds for its life. */
const tellingBy = new WeakMap<SqlStorage, Set<Telling>>();

/**
 * Tell the directory what just changed here, by `send`: whether it took it. Called with no `await`
 * since the change, so the mark that the directory is behind is written with the change itself. The
 * mark goes once the directory has answered, unless another telling overlapped this one, since which of
 * the two arrived last isn't known, or the directory was behind already: this one says only its own
 * part, and only `whole` says all that was missed. A mark that's left is the alarm's to clear (relist), so a change that's
 * saved is never answered as a failure because a list couldn't be told.
 */
async function tell(
  sql: SqlStorage,
  send: () => Promise<void>,
  whole = false,
): Promise<boolean> {
  const under = tellingBy.get(sql) ?? new Set<Telling>();
  tellingBy.set(sql, under);
  const mine: Telling = { alone: under.size === 0 };
  for (const other of under) other.alone = false;
  under.add(mine);
  try {
    const at = Date.now() + relistIn(0);
    const telling = whole
      ? ProjectsSql.setRelisting(sql, at)
      : ProjectsSql.setUnlisted(sql, at);
    await send();
    if (mine.alone && (whole || telling === 1))
      ProjectsSql.setListed(sql, telling);
    return true;
  } catch (error) {
    console.error(
      failureLine(
        "the directory wasn't told of a Project's change; its alarm tells it again",
        error,
      ),
    );
    return false;
  } finally {
    under.delete(mine);
  }
}

/**
 * The alarm set before a change is written, for an object lost while the directory is told: it may be
 * long before a request comes to set one.
 */
async function alarmFirst(ctx: ProjectContext): Promise<void> {
  const at = Date.now() + relistIn(0);
  const set = await ctx.storage.getAlarm();
  if (set === null || set > at) await ctx.storage.setAlarm(at);
}

/** What the directory is told of the whole Project, by what the Project is now. */
type WholePorts = Pick<
  ProjectPorts,
  "indexAll" | "indexDeleted" | "indexRelease"
>;

/**
 * The directory told the whole of this Project as it is now: there, deleted, or going for good. Never the
 * change that was made, so whichever of a delete and a restore reaches it last, the next telling is right.
 */
const tellAll = (sql: SqlStorage, ports: WholePorts): Promise<boolean> =>
  tell(
    sql,
    async () => {
      const project = ProjectsSql.selectProject(sql);
      if (project === undefined) return;
      const deletion = ProjectsSql.selectDeletion(sql);
      if (deletion?.ending === true) await ports.indexRelease(project.id);
      else if (deletion !== undefined)
        await ports.indexDeleted(project, deletion);
      else
        await ports.indexAll({
          project,
          items: ProjectsSql.countOpenItems(sql),
          fields: ProjectsSql.countFields(sql),
          newest: ProjectsSql.newestStatus(sql),
          teams: ProjectsSql.selectTeamCollaborators(sql),
          people: [...ProjectsSql.selectRolesGiven(sql)].map(
            ([accountId, givenAt]) => ({
              accountId,
              givenAt,
              made:
                accountId === project.creator.id &&
                givenAt === project.createdAt,
            }),
          ),
        });
    },
    true,
  );

/** When the alarm tells the directory again; null while the directory has what's here. */
const relistNext = (sql: SqlStorage): number | null =>
  ProjectsSql.selectUnlisted(sql)?.at ?? null;

/**
 * The directory told all it keeps of this Project, as it is now, when it may not have it and it's time
 * (the object's alarm). 1 subrequest.
 */
async function relist(
  sql: SqlStorage,
  ports: WholePorts,
  now: number,
): Promise<void> {
  const behind = ProjectsSql.selectUnlisted(sql);
  const project = ProjectsSql.selectProject(sql);
  if (behind === undefined || behind.at > now || project === undefined) return;
  if (!(await tellAll(sql, ports))) relistLater(sql, now);
}

/** One more try of the alarm's failed: when the next is. */
function relistLater(sql: SqlStorage, now: number): number {
  const at = now + relistIn((ProjectsSql.selectUnlisted(sql)?.tries ?? 0) + 1);
  ProjectsSql.setListFailed(sql, at);
  return at;
}

/**
 * POST /retell, an administrator's: the directory told the whole Project again by the alarm, as it is then. For a
 * fact an upgrade added to the directory's lists, or one it lost: a Project tells nothing that hasn't changed.
 */
function retell(sql: SqlStorage, now: number): Projects.Telling {
  ProjectsSql.setUnlisted(sql, now);
  return telling(sql);
}

/** GET /retell: whether the directory may still not have what's here. */
const telling = (sql: SqlStorage): Projects.Telling => ({
  telling: relistNext(sql) !== null,
});

/** Whether the alarm's last try to tell the directory failed. */
const relistFailing = (sql: SqlStorage): boolean =>
  (ProjectsSql.selectUnlisted(sql)?.tries ?? 0) > 0;

/** The directory's counts, as the Project holds them now (after an item or a field comes or goes). */
async function recount(ctx: ProjectContext): Promise<void> {
  const { id } = projectOf(ctx);
  await tell(ctx.sql, () =>
    ctx.ports.indexCounts(id, {
      items: ProjectsSql.countOpenItems(ctx.sql),
      fields: ProjectsSql.countFields(ctx.sql),
    }),
  );
}

/**
 * The Project and its fields as they are now, beside a route's own answer: with `items`, the fields
 * carry the iterations those items name besides the kept ones (ProjectsSql.fieldsNaming).
 */
const framed = (
  ctx: ProjectContext,
  items: readonly Projects.ItemVal[] = [],
): Projects.Framed => ({
  project: projectOf(ctx),
  fields: fieldsWith(ctx.sql, items),
});

/**
 * The fields, with the iterations `items` name that their kept windows leave out, and those that
 * `filters` (the ones about to be compiled against them) name by title (ProjectsSql.fieldsTitled):
 * a saved filter can name an older iteration by its title.
 */
const fieldsWith = (
  sql: SqlStorage,
  items: readonly Projects.ItemVal[],
  filters: readonly (string | null)[] = [],
): Projects.FieldVal[] =>
  ProjectsSql.fieldsTitled(
    sql,
    ProjectsSql.fieldsNaming(sql, ProjectsSql.selectFields(sql), items),
    filters,
  );

const callerOf = (ctx: ProjectContext): Projects.ProjectPerson =>
  ctx.caller ?? forbidden("Sign in to change a Project");

// ---- the Project ----

/** GitHub's default Status options, as a new Project has them (each Project's own ids: statusOptions). */
const STATUS_OPTIONS: readonly Omit<Projects.FieldOption, "id">[] = [
  {
    name: "Todo",
    color: "GREEN",
    description: "This item hasn't been started",
  },
  {
    name: "In Progress",
    color: "YELLOW",
    description: "This is actively being worked on",
  },
  {
    name: "Done",
    color: "PURPLE",
    description: "This has been completed",
  },
];

/** The fields every Project starts with, in GitHub's order. */
const BUILT_IN: readonly {
  readonly name: string;
  readonly dataType: Projects.FieldType;
}[] = [
  { name: "Title", dataType: "TITLE" },
  { name: "Assignees", dataType: "ASSIGNEES" },
  { name: "Status", dataType: "SINGLE_SELECT" },
  { name: "Labels", dataType: "LABELS" },
  { name: "Linked pull requests", dataType: "LINKED_PULL_REQUESTS" },
  { name: "Milestone", dataType: "MILESTONE" },
  { name: "Repository", dataType: "REPOSITORY" },
  { name: "Type", dataType: "ISSUE_TYPE" },
  { name: "Reviewers", dataType: "REVIEWERS" },
  { name: "Parent issue", dataType: "PARENT_ISSUE" },
  { name: "Sub-issues progress", dataType: "SUB_ISSUES_PROGRESS" },
];

/** POST /: the Project as its owner's Tenant made it, with GitHub's built-in fields. */
function create(
  sql: SqlStorage,
  c: Projects.ProjectCreate,
  now: number,
): Projects.ProjectVal {
  const made = ProjectsSql.insertProject(sql, c, now);
  ProjectsAudit.creatorAdmin(sql, made);
  for (const f of BUILT_IN)
    ProjectsSql.insertField(
      sql,
      {
        name: f.name,
        dataType: f.dataType,
        options:
          f.name === "Status"
            ? STATUS_OPTIONS.map((o) => ({ ...o, id: newId() }))
            : [],
        iteration: null,
      },
      now,
    );
  if (c.template !== null && c.template.views.length > 0)
    return fromTemplate(sql, made, c.template, c.creator, now);
  // GitHub's first view: "View 1", a table.
  ProjectsSql.insertView(
    sql,
    {
      ...viewDefaults(ProjectsSql.selectFields(sql), "table"),
      name: "View 1",
      filter: null,
      sortBy: [],
      groupBy: [],
      creator: c.creator,
    },
    now,
  );
  return c.template === null
    ? made
    : fromTemplate(sql, made, c.template, c.creator, now);
}

/**
 * A copy made from its template (copyProjectV2), after the built-in fields: the description and
 * README, Status's options (their ids kept, so workflows and views naming them still do), the custom
 * fields, the views and workflows with the source's field ids made this Project's, and the drafts
 * with their values. Each checked as a write here would be; a template that doesn't hold is a 422,
 * and the Tenant lets the number go.
 */
function fromTemplate(
  sql: SqlStorage,
  made: Projects.ProjectVal,
  t: Projects.ProjectTemplate,
  creator: Projects.ProjectPerson,
  now: number,
): Projects.ProjectVal {
  const project: Projects.ProjectVal = {
    ...made,
    shortDescription: t.shortDescription,
    readme: t.readme,
  };
  ProjectsSql.updateProject(sql, project, now);
  const statusId = ProjectsSql.fieldNamed(sql, "Status");
  if (t.status !== null && statusId !== undefined)
    ProjectsSql.setOptions(sql, statusId, keptOptions(t.status));
  // The source's field ids to this Project's: built-ins by name, each custom one as it's made.
  const ids = new Map<number, number>();
  const builtIn = new Map(
    ProjectsSql.selectFields(sql).map((f) => [f.name, f.fieldId]),
  );
  if (t.fields.length + builtIn.size > Projects.MAX_FIELDS)
    invalid(`a Project has at most ${String(Projects.MAX_FIELDS)} fields`);
  for (const f of t.fields) {
    const name = checkName(f.name);
    if (
      builtIn.has(name) ||
      [...ids.values()].some(
        (id) =>
          ProjectsSql.selectField(sql, id)?.name.toLowerCase() ===
          name.toLowerCase(),
      )
    )
      invalid(`a field named ${name} is given twice`);
    ids.set(
      f.fieldId,
      ProjectsSql.insertField(
        sql,
        {
          name,
          dataType: f.dataType,
          options: hasOptions(f.dataType) ? keptOptions(f.options) : [],
          iteration:
            f.dataType === "ITERATION" && f.iteration !== null
              ? iterationOf(f.iteration, givenIds(f.iteration))
              : null,
        },
        now,
      ),
    );
  }
  for (const b of t.builtIn) {
    const here = builtIn.get(b.name);
    if (here !== undefined) ids.set(b.fieldId, here);
  }
  const fields = ProjectsSql.selectFields(sql);
  const to = (id: number): number =>
    ids.get(id) ?? invalid(`field ${String(id)} isn't in the template`);
  if (t.views.length > Projects.MAX_VIEWS)
    invalid(`a Project has at most ${String(Projects.MAX_VIEWS)} views`);
  for (const v of t.views) {
    const view = checkView(fields, {
      viewId: 0,
      number: 0,
      position: 0,
      createdAt: now,
      updatedAt: now,
      name: checkViewName(v.name),
      layout: v.layout,
      filter: checkFilter(v.filter),
      visibleFields: v.visibleFields.map(to),
      sortBy: v.sortBy.map((x) => ({ ...x, fieldId: to(x.fieldId) })),
      groupBy: v.groupBy.map(to),
      verticalGroupBy: v.verticalGroupBy.map(to),
      sliceBy: v.sliceBy === null ? null : to(v.sliceBy),
      fieldSums: { ...v.fieldSums, fields: v.fieldSums.fields.map(to) },
      roadmap: {
        ...v.roadmap,
        startField:
          v.roadmap.startField === null ? null : to(v.roadmap.startField),
        targetField:
          v.roadmap.targetField === null ? null : to(v.roadmap.targetField),
        markers: v.roadmap.markers.map((m) =>
          m.kind === "milestone" ? m : { ...m, fieldId: to(m.fieldId) },
        ),
      },
      columns: v.columns,
      creator,
    });
    ProjectsSql.insertView(sql, view, now);
  }
  const status =
    statusId === undefined
      ? []
      : (ProjectsSql.selectField(sql, statusId)?.options ?? []);
  for (const w of t.workflows.slice(0, Projects.MAX_WORKFLOWS))
    ProjectsSql.setWorkflow(
      sql,
      {
        ...w,
        optionId: status.some((o) => o.id === w.optionId) ? w.optionId : null,
      },
      now,
      creator,
    );
  if (t.autoArchive !== null)
    ProjectsSql.setAutoArchive(sql, t.autoArchive, now);
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  for (const d of t.drafts.slice(0, Projects.MAX_COPIED_DRAFTS)) {
    const itemId = ProjectsSql.insertItem(
      sql,
      ProjectsSql.takeItemId(sql),
      {
        type: "DraftIssue",
        draft: {
          title: checkTitle(d.title),
          body: checkBody(d.body),
          assignees: [],
        },
      },
      creator,
      now,
    );
    for (const x of d.values) {
      if (x.value === null) continue;
      const field =
        byId.get(to(x.fieldId)) ?? invalid("a draft's value names no field");
      ProjectsSql.setValue(
        sql,
        itemId,
        field.fieldId,
        storedOf(sql, field, x.value),
        now,
      );
    }
  }
  return project;
}

/** Whether a kind of field has options to choose from. */
const hasOptions = (t: Projects.FieldType): boolean =>
  t === "SINGLE_SELECT" || t === "MULTI_SELECT";

/** A copy's options, their ids kept: GitHub's checks, with the given ids as the ones it had. */
const keptOptions = (
  given: readonly Projects.OptionSave[],
): Projects.FieldOption[] =>
  optionsOf(
    given,
    given.flatMap((o) =>
      o.id === null
        ? []
        : [
            {
              id: o.id,
              name: o.name,
              color: o.color,
              description: o.description,
            },
          ],
    ),
  );

/** A copy's iterations, their ids kept: each id it gives is one it had. */
const givenIds = (given: Projects.IterationSave): ((id: string) => boolean) => {
  const ids = new Set(given.iterations.map((it) => it.id));
  return (id) => ids.has(id);
};

/** GET /template: what a copy of this Project takes (copyProjectV2), its drafts when asked. A reader's. */
async function template(
  ctx: ProjectContext,
  includeDrafts: boolean,
): Promise<Projects.ProjectTemplate> {
  const { project } = await allowed(ctx, "read");
  return templateOf(ctx, project, includeDrafts);
}

function templateOf(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  includeDrafts: boolean,
): Projects.ProjectTemplate {
  const drafts = includeDrafts
    ? ProjectsSql.selectDrafts(ctx.sql, Projects.MAX_COPIED_DRAFTS)
    : [];
  // The drafts' values are copied too, so an iteration one names goes with its field's window.
  const fields = fieldsWith(ctx.sql, drafts);
  const status = fields.find(
    (f) => f.name === "Status" && f.dataType === "SINGLE_SELECT",
  );
  // Status is a single select, but built in: GitHub's built-ins are matched by name, never made.
  const builtInNames = new Set(BUILT_IN.map((b) => b.name));
  const custom = fields.filter(
    (f) => CUSTOM.has(f.dataType) && !builtInNames.has(f.name),
  );
  const customIds = new Set(custom.map((f) => f.fieldId));
  const saves = (os: readonly Projects.FieldOption[]): Projects.OptionSave[] =>
    os.map((o) => ({
      id: o.id,
      name: o.name,
      color: o.color,
      description: o.description,
    }));
  const changed = ProjectsSql.selectWorkflows(ctx.sql);
  const archive = ProjectsSql.selectAutoArchive(ctx.sql);
  return {
    shortDescription: project.shortDescription,
    readme: project.readme,
    status: status === undefined ? null : saves(status.options),
    builtIn: fields
      .filter((f) => builtInNames.has(f.name))
      .map((f) => ({ fieldId: f.fieldId, name: f.name })),
    fields: custom.map((f) => ({
      fieldId: f.fieldId,
      name: f.name,
      dataType:
        f.dataType === "TEXT" ||
        f.dataType === "NUMBER" ||
        f.dataType === "DATE" ||
        f.dataType === "SINGLE_SELECT" ||
        f.dataType === "MULTI_SELECT" ||
        f.dataType === "ITERATION"
          ? f.dataType
          : "TEXT",
      options: saves(f.options),
      iteration:
        f.iteration === null
          ? null
          : {
              // Only the kept window (and what the copied drafts name): older iterations stay here.
              startDate:
                f.iteration.iterations[0]?.startDate ??
                new Date(ctx.now).toISOString().slice(0, 10),
              duration: f.iteration.duration,
              iterations: f.iteration.iterations,
            },
    })),
    views: ProjectsSql.selectViews(ctx.sql).map((v) => ({
      name: v.name,
      layout: v.layout,
      filter: v.filter,
      visibleFields: v.visibleFields,
      sortBy: v.sortBy,
      groupBy: v.groupBy,
      verticalGroupBy: v.verticalGroupBy,
      sliceBy: v.sliceBy,
      fieldSums: v.fieldSums,
      roadmap: v.roadmap,
      columns: v.columns,
    })),
    workflows: [...changed.values()].map((w) => ({
      number: w.number,
      kind: w.kind,
      name: w.name,
      filter: w.filter,
      enabled: w.enabled,
      optionId: w.optionId,
    })),
    autoArchive:
      archive === undefined
        ? null
        : { enabled: archive.enabled, filter: archive.filter },
    drafts: includeDrafts
      ? drafts.map((d) => ({
          title: d.content.type === "DraftIssue" ? d.content.draft.title : "",
          body: d.content.type === "DraftIssue" ? d.content.draft.body : "",
          values: d.values.flatMap((v): Projects.ValueSet[] =>
            !customIds.has(v.fieldId) && v.fieldId !== status?.fieldId
              ? []
              : [
                  {
                    fieldId: v.fieldId,
                    value: valueSetOf(v),
                  },
                ],
          ),
        }))
      : [],
  };
}

/**
 * copyProjectV2: a reader's here, then the new owner's Tenant numbers and makes the copy as the
 * caller, who must be able to make a Project there. Subrequests: the Tenant (1), the new owner's
 * Tenant (1).
 */
async function copy(
  ctx: ProjectContext,
  c: Projects.ProjectCopy,
): Promise<Projects.ProjectVal> {
  const { project } = await allowed(ctx, "read");
  return ctx.ports.makeProject(c.ownerId, {
    title: checkTitle(c.title),
    ownerLogin: c.ownerLogin,
    template: templateOf(ctx, project, c.includeDrafts),
  });
}

async function view(ctx: ProjectContext): Promise<Projects.ProjectView> {
  const { project, role } = await allowed(ctx, "read");
  return {
    project,
    role,
    items: ProjectsSql.countOpenItems(ctx.sql),
    fields: ProjectsSql.countFields(ctx.sql),
    fieldVals: ProjectsSql.selectFields(ctx.sql),
  };
}

function checkTitle(title: string): string {
  const t = title.trim();
  if (t === "") invalid("title can't be blank");
  if (t.length > Projects.MAX_TITLE)
    invalid(`title is longer than ${String(Projects.MAX_TITLE)} characters`);
  return t;
}

/** updateProjectV2: an admin's; closing or opening, a writer's too, as GitHub lets. */
async function patch(
  ctx: ProjectContext,
  p: Projects.ProjectPatch,
): Promise<Projects.ProjectSaved> {
  const onlyState =
    p.title === null &&
    p.shortDescription === null &&
    p.readme === null &&
    p.public === null &&
    p.template === null;
  const { project } = await allowed(ctx, onlyState ? "write" : "admin");
  const lines = (t: string | null): string => (t ?? "").replace(/\r\n?/g, "\n");
  if (
    p.readme !== null &&
    p.readmeWas !== null &&
    lines(p.readmeWas) !== lines(project.readme) &&
    lines(p.readme) !== lines(project.readme)
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the README changed since it was read",
    });
  const next: Projects.ProjectVal = {
    ...project,
    title: p.title === null ? project.title : checkTitle(p.title),
    shortDescription:
      p.shortDescription === null
        ? project.shortDescription
        : p.shortDescription,
    readme: p.readme === null ? project.readme : p.readme,
    public: p.public ?? project.public,
    template:
      p.template === null
        ? project.template
        : p.template && project.ownerType !== "Organization"
          ? invalid("Only an organization's Projects can be templates")
          : p.template,
    closedAt:
      p.closed === null
        ? project.closedAt
        : p.closed
          ? (project.closedAt ?? ctx.now)
          : null,
    updatedAt: ctx.now,
  };
  await requireNoKey(ctx, "this change", [
    { where: "its title", now: next.title, was: project.title },
    {
      where: "its description",
      now: next.shortDescription,
      was: project.shortDescription,
    },
    { where: "its README", now: next.readme, was: project.readme },
  ]);
  await alarmFirst(ctx);
  ProjectsSql.updateProject(ctx.sql, next, ctx.now);
  const listed = await tell(ctx.sql, () => ctx.ports.indexSet(next));
  return { ...next, listed };
}

/** Until when a Project deleted at `at` can be restored. */
const restorableUntil = (at: number): number => at + RESTORE_WINDOW_MS;

/**
 * The Project's deletion, or 404 while it's there, and once nothing can bring it back: going for good, or
 * past its time, which the alarm may be late to see.
 */
function deletionOf(ctx: ProjectContext): Projects.ProjectDeletion {
  const d = ProjectsSql.selectDeletion(ctx.sql);
  return d === undefined || d.ending || restorableUntil(d.at) <= Date.now()
    ? notFound()
    : d;
}

/**
 * A deleted Project, for its admins alone: 404 for everybody else, whom a 403 would tell that it was here. Its
 * state is read again once its owner's Tenant has answered, since it may have been restored or gone meanwhile.
 */
async function deletedFor(ctx: ProjectContext): Promise<{
  readonly project: Projects.ProjectVal;
  readonly deletion: Projects.ProjectDeletion;
}> {
  deletionOf(ctx);
  const project = projectOf(ctx);
  const { role } = await roleOf(ctx, project, [], "read", undefined);
  if (role !== "admin" || ctx.caller === undefined) return notFound();
  readers.add(ctx);
  return { project, deletion: deletionOf(ctx) };
}

/** A change to the Project's own being there, in the audit log as its actor's. */
const actOn = (
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  change: () => void,
): void =>
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: project.ownerId, now: ctx.now },
    change,
  );

/**
 * deleteProjectV2: an admin's. It keeps all it holds, and an admin can restore it until its time is over
 * (githost#885); until then it answers nobody else, and the directory's lists no longer have it. The answer
 * is the Project as it was, counted (GitHub's payload).
 */
async function remove(ctx: ProjectContext): Promise<Projects.ProjectRemoved> {
  const { project, role } = await allowed(ctx, "admin");
  const by = callerOf(ctx);
  const was: Projects.ProjectView = {
    project,
    role,
    items: ProjectsSql.countOpenItems(ctx.sql),
    fields: ProjectsSql.countFields(ctx.sql),
    fieldVals: ProjectsSql.selectFields(ctx.sql),
  };
  await alarmFirst(ctx);
  // Another delete, or a restore, may have come first while the alarm was set.
  if (ProjectsSql.selectDeletion(ctx.sql) !== undefined) return notFound();
  actOn(ctx, project, () => ProjectsSql.setDeleted(ctx.sql, ctx.now, by));
  await tellAll(ctx.sql, ctx.ports);
  return { ...was, restorableUntil: restorableUntil(ctx.now) };
}

/** GET /deleted: who deleted it, when, and until when it can be restored; its admins' alone. */
async function deleted(
  ctx: ProjectContext,
): Promise<Projects.DeletedProjectVal> {
  const { project, deletion } = await deletedFor(ctx);
  return {
    id: project.id,
    ownerId: project.ownerId,
    ownerLogin: project.ownerLogin,
    ownerType: project.ownerType,
    number: project.number,
    title: project.title,
    deletedAt: deletion.at,
    deletedBy: deletion.by,
    creator: project.creator,
    restorableUntil: restorableUntil(deletion.at),
  };
}

/** POST /restore: a deleted Project back as it was, for its admins, an agent of theirs among them. */
async function restore(ctx: ProjectContext): Promise<Projects.ProjectSaved> {
  const { project } = await deletedFor(ctx);
  await alarmFirst(ctx);
  deletionOf(ctx);
  actOn(ctx, project, () => ProjectsSql.setRestored(ctx.sql));
  const listed = await tellAll(ctx.sql, ctx.ports);
  return { ...project, listed };
}

/**
 * DELETE /deleted: a deleted Project gone for good before its time is over, by a person who is its admin,
 * themselves (lib's actsAsPerson), since nothing undoes it. From here nothing restores it; the alarm sends
 * what's left of its audit log and empties the object.
 */
async function endNow(ctx: ProjectContext): Promise<void> {
  const { project } = await deletedFor(ctx);
  if (!ctx.asPerson)
    throw new HttpError({
      status: 403,
      type: "sign-in-required",
      message:
        "Deleting a Project for good can't be undone, so a person who is its admin does it themselves: signed in, on a full-access token or in an app they connected, never an agent or a fine-grained token",
    });
  const now = Date.now();
  await ctx.storage.setAlarm(alarmAt(now, now));
  deletionOf(ctx);
  actOn(ctx, project, () => ProjectsSql.setEnding(ctx.sql));
  await tellAll(ctx.sql, ctx.ports);
}

/** When the alarm ends a deleted Project; null for one that's there, or is ending already. */
function endNext(sql: SqlStorage): number | null {
  const d = ProjectsSql.selectDeletion(sql);
  return d === undefined || d.ending ? null : restorableUntil(d.at);
}

/** A deleted Project whose time is over starts to go for good (the object's alarm). Whether it's going. */
function endWhenOver(
  sql: SqlStorage,
  storage: DurableObjectStorage,
  now: number,
): boolean {
  const d = ProjectsSql.selectDeletion(sql);
  if (d === undefined) return false;
  if (d.ending) return true;
  const project = ProjectsSql.selectProject(sql);
  if (project === undefined || restorableUntil(d.at) > now) return false;
  ProjectsAudit.act(
    storage,
    {
      actor: { by: null, through: null, login: null },
      ownerId: project.ownerId,
      now,
      from: { act: null, why: "window-ended" },
    },
    () => ProjectsSql.setEnding(sql),
  );
  return true;
}

/** link/unlinkProjectV2ToRepository: an admin's, for a repository the caller reads. */
async function link(
  ctx: ProjectContext,
  repoId: number,
  linked: boolean,
): Promise<void> {
  const { project } = await allowed(ctx, "admin");
  // GitHub's rule: linking takes write on the repository too, so a Project admin can't attach one
  // it only reads (githost#133). Unlinking is the Project's own act.
  if (linked) {
    const permission = await ctx.ports.repoPermission(repoId);
    if (
      permission === null ||
      Projects.REPO_RANK[permission] < Projects.REPO_RANK.write
    )
      forbidden("Linking a repository takes write on it");
  }
  await ctx.ports.indexLink(project.id, repoId, linked);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
}

// ---- fields ----

async function fields(ctx: ProjectContext): Promise<Projects.Framed> {
  await allowed(ctx, "read");
  return framed(ctx);
}

async function field(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FramedField> {
  await allowed(ctx, "read");
  return {
    ...framed(ctx),
    field: ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound(),
  };
}

/** GET /fields/:id/use, a writer's: the field, and how many items would lose a value with it. */
async function fieldUse(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FramedFieldUse> {
  await allowed(ctx, "write");
  return {
    ...withField(ctx, fieldId),
    ...ProjectsSql.fieldUse(ctx.sql, fieldId),
  };
}

/** A new id for an option or an iteration: 8 hex digits, as GitHub's. */
const newId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A calendar date, `YYYY-MM-DD`, or 422. A date-time (gh sends one) is read for its date. */
function checkDate(raw: string, what: string): string {
  const d =
    raw.length > 10 && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? raw.slice(0, 10) : raw;
  const m = DATE.exec(d);
  const ok =
    m !== null && new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d;
  if (!ok) invalid(`${what} must be a date, YYYY-MM-DD`);
  return d;
}

/** The longest name of a field, an option or a view, in characters. */
const MAX_NAME = 100;

function checkName(name: string): string {
  const n = name.trim();
  if (n === "") invalid("name can't be blank");
  if (n.length > MAX_NAME)
    invalid(`name is longer than ${String(MAX_NAME)} characters`);
  return n;
}

/** A select field's options as given: ids kept where named and known, new ones made; names unique. */
function optionsOf(
  given: readonly Projects.OptionSave[],
  had: readonly Projects.FieldOption[],
): Projects.FieldOption[] {
  if (given.length === 0) invalid("a select field needs an option");
  if (given.length > Projects.MAX_OPTIONS)
    invalid(`a field has at most ${String(Projects.MAX_OPTIONS)} options`);
  const seen = new Set<string>();
  return given.map((o) => {
    const name = checkName(o.name);
    if (seen.has(name.toLowerCase())) invalid(`option ${name} is given twice`);
    seen.add(name.toLowerCase());
    const kept = o.id === null ? undefined : had.find((h) => h.id === o.id)?.id;
    return {
      id: kept ?? newId(),
      name,
      color: o.color,
      description: o.description,
    };
  });
}

/**
 * An iteration field's settings as given: GitHub's, with iterations made where none are given. A
 * given id is kept when `had` says the field holds it (any of its iterations, not only the kept ones).
 */
function iterationOf(
  given: Projects.IterationSave,
  had: (id: string) => boolean,
): Projects.IterationConfig {
  const start = checkDate(given.startDate, "start date");
  if (
    !Number.isSafeInteger(given.duration) ||
    given.duration < 1 ||
    given.duration > 98
  )
    invalid("duration must be 1 to 98 days");
  if (given.iterations.length > Projects.MAX_ITERATIONS_SAVED)
    invalid(
      `a save gives ${String(Projects.MAX_ITERATIONS_SAVED)} iterations at most`,
    );
  const startDay = ((new Date(start + "T00:00:00Z").getUTCDay() + 6) % 7) + 1;
  const iterations =
    given.iterations.length > 0
      ? given.iterations.map((it) => {
          // As the field's own: an iteration active today then started within the last 98 days,
          // which is how the kept window finds every active one (projects-sql.ts keptIterationsOf).
          if (
            !Number.isSafeInteger(it.duration) ||
            it.duration < 1 ||
            it.duration > 98
          )
            invalid("an iteration's duration must be 1 to 98 days");
          const kept = it.id !== null && had(it.id) ? it.id : undefined;
          return {
            id: kept ?? newId(),
            title: checkName(it.title),
            startDate: checkDate(it.startDate, "an iteration's start date"),
            duration: it.duration,
          };
        })
      : // GitHub starts a new field with three iterations from its start date.
        [0, 1, 2].map((i) => ({
          id: newId(),
          title: "Iteration " + String(i + 1),
          startDate: new Date(
            Date.parse(start + "T00:00:00Z") + i * given.duration * 86_400_000,
          )
            .toISOString()
            .slice(0, 10),
          duration: given.duration,
        }));
  return { startDay, duration: given.duration, iterations };
}

type WithField = Projects.FramedField;
type WithItem = Projects.FramedItem;

const withField = (ctx: ProjectContext, fieldId: number): WithField => ({
  ...framed(ctx),
  field: ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound(),
});

function withItem(
  ctx: ProjectContext,
  itemId: number,
  readable: Readable,
): WithItem {
  const item = seen(
    readable,
    ProjectsSql.selectItem(ctx.sql, itemId) ?? notFound(),
  );
  return { ...framed(ctx, [item]), item };
}

async function createField(
  ctx: ProjectContext,
  f: Projects.FieldCreate,
): Promise<WithField> {
  await allowed(ctx, "write");
  const name = checkName(f.name);
  if (ProjectsSql.fieldNamed(ctx.sql, name) !== undefined)
    invalid(`a field named ${name} is here already`);
  if (ProjectsSql.countFields(ctx.sql) >= Projects.MAX_FIELDS)
    invalid(`a Project has at most ${String(Projects.MAX_FIELDS)} fields`);
  if (f.dataType === "ITERATION" && f.iteration === null)
    invalid("an iteration field needs its configuration");
  const fieldId = ProjectsSql.insertField(
    ctx.sql,
    {
      name,
      dataType: f.dataType,
      options: hasOptions(f.dataType) ? optionsOf(f.options, []) : [],
      iteration:
        f.dataType === "ITERATION" && f.iteration !== null
          ? iterationOf(f.iteration, () => false)
          : null,
    },
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return withField(ctx, fieldId);
}

/**
 * Before Status's options change: a workflow nobody has changed finds its option by GitHub's name
 * for it ("Done"), so one whose option is being renamed keeps it by id from here.
 */
function keepWorkflows(
  ctx: ProjectContext,
  next: readonly Projects.FieldOption[],
): void {
  for (const w of workflowsOf(ctx)) {
    const named = Projects.WORKFLOWS.find((x) => x.kind === w.kind)?.status;
    const option = next.find((o) => o.id === w.optionId);
    if (w.updatedAt === null && option !== undefined && option.name !== named)
      ProjectsSql.setWorkflow(ctx.sql, { ...w, optionId: option.id }, ctx.now);
  }
}

const CUSTOM = new Set<Projects.FieldType>(Projects.CUSTOM_TYPES);

async function patchField(
  ctx: ProjectContext,
  fieldId: number,
  p: Projects.FieldPatch,
): Promise<WithField> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (!CUSTOM.has(had.dataType))
    invalid(`${had.name} is built in: it can't be changed`);
  if (p.expectUpdatedAt !== null && p.expectUpdatedAt !== had.updatedAt)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the field changed since it was read",
    });
  if (p.name !== null) {
    const name = checkName(p.name);
    // Workflows, closing an issue and an issue's page all find Status by its name.
    if (had.name === "Status" && name !== "Status")
      invalid("Status is built in: it can't be renamed");
    const taken = ProjectsSql.fieldNamed(ctx.sql, name);
    if (taken !== undefined && taken !== fieldId)
      invalid(`a field named ${name} is here already`);
    ProjectsSql.renameField(ctx.sql, fieldId, name, ctx.now);
  }
  if (p.options !== null) {
    if (!hasOptions(had.dataType)) invalid(`${had.name} has no options`);
    const options = optionsOf(p.options, had.options);
    if (had.name === "Status") keepWorkflows(ctx, options);
    ProjectsSql.setOptions(ctx.sql, fieldId, options);
  }
  if (p.iteration !== null) {
    if (had.dataType !== "ITERATION")
      invalid(`${had.name} isn't an iteration field`);
    // The client edits what it saw: the kept window. Ids are matched against every iteration the
    // field holds, and setIterations keeps those outside the window that the patch doesn't name.
    const kept = new Set(had.iteration?.iterations.map((i) => i.id));
    ProjectsSql.setIterations(
      ctx.sql,
      fieldId,
      iterationOf(
        p.iteration,
        (id) => kept.has(id) || ProjectsSql.hasIteration(ctx.sql, fieldId, id),
      ),
    );
  }
  ProjectsSql.touchField(ctx.sql, fieldId, ctx.now);
  return withField(ctx, fieldId);
}

/**
 * One option's name, color and description. Never the whole list: an option someone added meanwhile,
 * and the values items have of it, would go with a list that doesn't name it.
 */
async function patchOption(
  ctx: ProjectContext,
  fieldId: number,
  o: Projects.OptionPatch,
): Promise<WithField> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (!hasOptions(had.dataType)) invalid(`${had.name} has no options`);
  if (!had.options.some((h) => h.id === o.id)) notFound();
  ProjectsSql.setOptions(
    ctx.sql,
    fieldId,
    optionsOf(
      had.options.map((h) => (h.id === o.id ? o : h)),
      had.options,
    ),
  );
  ProjectsSql.touchField(ctx.sql, fieldId, ctx.now);
  return withField(ctx, fieldId);
}

async function deleteField(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FieldRemoved> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectField(ctx.sql, fieldId) ?? notFound();
  if (!CUSTOM.has(had.dataType) || had.name === "Status")
    invalid(`${had.name} is built in: it can't be deleted`);
  if (
    ProjectsSql.selectDeletedFields(ctx.sql).length >=
    Projects.MAX_DELETED_FIELDS
  )
    invalid(
      `${String(Projects.MAX_DELETED_FIELDS)} deleted fields are kept here already, the most a Project keeps. ` +
        "Restore one, or ask a person who can edit the Project to delete one for good in its settings",
    );
  ProjectsSql.deleteField(ctx.sql, fieldId, ctx.now, callerOf(ctx));
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return {
    ...framed(ctx),
    field: had,
    restorableUntil: restorableUntil(ctx.now),
  };
}

/** The fields that can be restored now: the alarm may be late to end one whose time is over. */
const restorableFields = (ctx: ProjectContext): Projects.DeletedFieldVal[] =>
  ProjectsSql.selectDeletedFields(ctx.sql)
    .map((f) => ({ ...f, restorableUntil: restorableUntil(f.deletedAt) }))
    .filter((f) => f.restorableUntil > Date.now());

async function deletedFields(
  ctx: ProjectContext,
): Promise<Projects.DeletedFields> {
  await allowed(ctx, "write");
  return { deleted: restorableFields(ctx) };
}

/** `name`, or where a field has it by now, "name (restored)", then "name (restored 2)" and on. */
function restoredName(ctx: ProjectContext, name: string): string {
  const taken = (n: string) => ProjectsSql.fieldNamed(ctx.sql, n) !== undefined;
  if (!taken(name)) return name;
  for (let i = 1; ; i++) {
    const end = i === 1 ? " (restored)" : ` (restored ${String(i)})`;
    const next = name.slice(0, MAX_NAME - end.length).trimEnd() + end;
    if (!taken(next)) return next;
  }
}

/** POST /fields/:fieldId/restore: a deleted field back with its values, for whoever may delete one. */
async function restoreField(
  ctx: ProjectContext,
  fieldId: number,
): Promise<Projects.FieldRestored> {
  await allowed(ctx, "write");
  const { name } =
    restorableFields(ctx).find((f) => f.fieldId === fieldId) ?? notFound();
  if (ProjectsSql.countFields(ctx.sql) >= Projects.MAX_FIELDS)
    invalid(
      `a Project has at most ${String(Projects.MAX_FIELDS)} fields: delete one to restore this one`,
    );
  ProjectsSql.restoreField(ctx.sql, fieldId, restoredName(ctx, name), ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return { ...withField(ctx, fieldId), was: name };
}

/** DELETE /fields/:fieldId/deleted: a deleted field gone for good, by a person who can edit the Project. */
async function endField(ctx: ProjectContext, fieldId: number): Promise<void> {
  await allowed(ctx, "write");
  if (!restorableFields(ctx).some((f) => f.fieldId === fieldId)) notFound();
  if (!ctx.asPerson)
    throw new HttpError({
      status: 403,
      type: "sign-in-required",
      message:
        "Deleting a field for good can't be undone, so a person who can edit the Project does it themselves: signed in, on a full-access token or in an app they connected, never an agent or a fine-grained token",
    });
  ProjectsSql.endField(ctx.sql, fieldId);
}

/** When the alarm next ends a deleted field; null with none. */
function fieldEndNext(sql: SqlStorage): number | null {
  const first = ProjectsSql.selectDeletedFields(sql).at(-1);
  return first === undefined ? null : restorableUntil(first.deletedAt);
}

/** The deleted fields whose time is over go for good (the object's alarm): at most MAX_DELETED_FIELDS. */
function endFieldsOver(sql: SqlStorage, now: number): void {
  for (const f of ProjectsSql.selectDeletedFields(sql))
    if (restorableUntil(f.deletedAt) <= now)
      ProjectsSql.endField(sql, f.fieldId);
}

// ---- items ----

const cursorOf = Projects.itemCursor;

const parseCursor = (raw: string) =>
  Projects.parseItemCursor(raw) ??
  invalid("after isn't a cursor this list gave");

async function items(
  ctx: ProjectContext,
  q: Projects.ItemsQuery,
): Promise<Projects.FramedItems> {
  if (q.query.trim() !== "") return queried(ctx, q);
  const first = Math.min(Math.max(q.first, 0), Projects.MAX_PAGE);
  const page = ProjectsSql.selectItems(ctx.sql, {
    archived: q.archived,
    first,
    after: q.after === undefined ? undefined : parseCursor(q.after),
  });
  const asked = q.texts ? Projects.withinTextRepos(page.items) : page.items;
  const { readable } = await allowed(
    ctx,
    "read",
    reposOf(asked),
    q.whole ? "inOrder" : "read",
    peopleOf(asked),
  );
  const kept = q.whole ? beforeUnasked(readable, asked) : asked;
  const more = page.more || kept.length < page.items.length;
  const last = kept.at(-1);
  const rows = kept.map((i) => seen(readable, i));
  return {
    ...framed(ctx, rows),
    page: {
      rows,
      total: page.total,
      after: more && last !== undefined ? cursorOf(last) : null,
    },
    unasked: kept.some((i) => isUnasked(readable, i)),
  };
}

/**
 * GitHub's `items(query:)` and REST's `q`: the open items the filter keeps, in the Project's order, a
 * page at a time, as a view's filter keeps them (ProjectsGrid.queryItems), from the copy of the open
 * items a filtered view reads (copied). Archived items aren't in the copy, so a query reads open ones.
 * Redacted before matching, so a query can't find what the caller can't read; a whole one answers
 * once every owner has (stillChecking), as a filtered view does.
 */
async function queried(
  ctx: ProjectContext,
  q: Projects.ItemsQuery,
): Promise<Projects.FramedItems> {
  if (q.archived !== "no")
    invalid(
      "a query filters the open items: archived ones aren't matched by it",
    );
  const place = Projects.parseCheckCursor(q.after ?? null);
  const live = copied(ctx);
  const repos = reposOf(live);
  const { readable } = await allowed(
    ctx,
    "read",
    repos,
    q.whole ? "whole" : "read",
    peopleOf(live, [q.query]),
  );
  if (q.whole) {
    const after = stillChecking(readable, repos, place);
    if (after !== undefined)
      return {
        ...framed(ctx, []),
        page: { rows: [], total: 0, after },
        unasked: true,
      };
  }
  const items = live.map((i) => seen(readable, i));
  const got = ProjectsGrid.queryItems(
    {
      fields: fieldsWith(ctx.sql, items, [q.query]),
      items,
      callerLogin: ctx.caller?.login,
      zone: ctx.zone,
      people: readable.logins,
      now: ctx.now,
    },
    q.query,
    {
      first: Math.min(Math.max(q.first, 0), Projects.MAX_PAGE),
      after: place.after,
      texts: q.texts,
    },
  );
  return {
    ...framed(ctx, got.items),
    page: { rows: got.items, total: got.total, after: got.after },
    unasked: (readable.unasked?.size ?? 0) > 0,
  };
}

/** A repository that answered it isn't the caller's to read: its texts are left out, not an error. */
const unreadable = (e: unknown): boolean =>
  e instanceof HttpError &&
  (e.status === 404 || (e.status === 403 && e.type === "forbidden"));

/**
 * What these items' issues and pull requests say now: the Project keeps no copy, so each repository is
 * asked, as the caller, for its own in one call, MAX_TEXT_REPOS at most. A draft's text is its item's.
 */
async function texts(
  ctx: ProjectContext,
  itemIds: readonly number[],
): Promise<Projects.ItemTexts> {
  await allowed(ctx, "read");
  const byRepo = new Map<number, Map<number, number>>();
  for (const r of ProjectsSql.selectContentRefs(ctx.sql, itemIds)) {
    const numbers = byRepo.get(r.repoId) ?? new Map<number, number>();
    numbers.set(r.number, r.itemId);
    byRepo.set(r.repoId, numbers);
  }
  if (byRepo.size > Projects.MAX_TEXT_REPOS)
    return invalid(
      `at most ${String(Projects.MAX_TEXT_REPOS)} repositories' items at once`,
    );
  const read = await Promise.all(
    [...byRepo].map(async ([repoId, numbers]) => {
      try {
        return (await ctx.ports.texts(repoId, [...numbers.keys()])).flatMap(
          (t) => {
            const itemId = numbers.get(t.number);
            return itemId === undefined ? [] : [{ itemId, body: t.body }];
          },
        );
      } catch (e) {
        if (unreadable(e)) return [];
        throw e;
      }
    }),
  );
  return { texts: read.flat() };
}

/**
 * Which of one repository's issues and pull requests are items here (archived ones too): only for a
 * caller who reads both the Project and the repository, since the answer says what its issues are on.
 */
async function contains(
  ctx: ProjectContext,
  q: { readonly repoId: number; readonly numbers: readonly number[] },
): Promise<Projects.Contains> {
  const { readable } = await allowed(ctx, "read", [q.repoId]);
  if (!readable.has(q.repoId) || q.numbers.length === 0) return { numbers: [] };
  return {
    numbers: ProjectsSql.selectContained(ctx.sql, q.repoId, q.numbers),
  };
}

/** The cursor of an archived item: when it was archived, then its id. */
const archivedCursorOf = (i: Projects.ItemVal): string =>
  cursorOf({ ...i, position: i.archivedAt ?? 0 });

/**
 * GET /archive: the archived items, the latest archived first, for anyone who reads the Project. A
 * search asks which repositories the caller reads first, so it matches only what they can; without
 * one, only the page's own are asked about (≤ MAX_PAGE), however many the archive holds. A whole
 * search answers once every owner has (stillChecking).
 */
async function archive(
  ctx: ProjectContext,
  q: Projects.ArchiveQuery,
): Promise<Projects.FramedArchive> {
  const place = Projects.parseCheckCursor(q.after ?? null);
  const read = (readable: readonly number[]) =>
    ProjectsSql.selectArchived(ctx.sql, {
      words: q.words,
      readable,
      first: Math.min(Math.max(q.first, 0), Projects.MAX_PAGE),
      after: place.after === null ? undefined : parseCursor(place.after),
    });
  const unsearched = q.words.length === 0 ? read([]) : undefined;
  const repos =
    unsearched === undefined
      ? ProjectsSql.selectArchivedRepos(ctx.sql)
      : reposOf(unsearched.items);
  const { role, readable } = await allowed(
    ctx,
    "read",
    repos,
    !q.whole ? "read" : unsearched === undefined ? "whole" : "inOrder",
  );
  if (q.whole && unsearched === undefined) {
    const after = stillChecking(readable, repos, place);
    if (after !== undefined)
      return {
        ...framed(ctx, []),
        role,
        page: { rows: [], total: 0, after },
        unasked: true,
      };
  }
  const page = unsearched ?? read([...readable]);
  const kept = q.whole ? beforeUnasked(readable, page.items) : page.items;
  const more = page.more || kept.length < page.items.length;
  const last = kept.at(-1);
  const rows = kept.map((i) => seen(readable, i));
  return {
    ...framed(ctx, rows),
    role,
    page: {
      rows,
      total: page.total,
      after: more && last !== undefined ? archivedCursorOf(last) : null,
    },
    // Judged by the repositories asked about, not by what matched.
    unasked: (readable.unasked?.size ?? 0) > 0 && !q.whole,
  };
}

/**
 * POST /archive: items archived, or brought back, in one write. One that's gone, or is already as
 * asked, is left as it is and out of the answer, so what it says changed did.
 */
async function setArchived(
  ctx: ProjectContext,
  p: Projects.ArchiveSet,
): Promise<Projects.FramedArchived> {
  const touched = ProjectsSql.selectItemsById(ctx.sql, p.items);
  const { readable } = await allowed(
    ctx,
    "write",
    reposOf(touched),
    "read",
    peopleOf(touched),
  );
  // Read again after the waits: another write may have come between.
  const ids: number[] = [];
  const tree: ProjectsSql.TreeChange[] = [];
  for (const had of ProjectsSql.selectItemsById(ctx.sql, p.items)) {
    if ((had.archivedAt !== null) === p.archived) continue;
    archiveByHand(ctx, had, p.archived, tree);
    ids.push(had.itemId);
  }
  ProjectsSql.addToTree(ctx.sql, tree);
  if (ids.length > 0) {
    ProjectsSql.touchProject(ctx.sql, ctx.now);
    await recount(ctx);
  }
  const items = ProjectsSql.selectItemsById(ctx.sql, ids).map((i) =>
    seen(readable, i),
  );
  return { ...framed(ctx, items), items };
}

/**
 * Two values as the same: by key, a text's line ends whichever way a form or a page spells them, and
 * a multi-select's options in any order, a form's as one string (`{raw}`, its ids with commas between).
 */
function sameValue(
  a: Projects.ValueSet["value"],
  b: Projects.ValueSet["value"],
): boolean {
  const several = [a, b].some((v) => v !== null && "optionIds" in v);
  const key = (v: Projects.ValueSet["value"]) => {
    const k = heldKey(v);
    return several ? k?.split(",").sort().join() : k?.replace(/\r\n?/g, "\n");
  };
  return key(a) === key(b);
}

/**
 * POST /items/values: one field's value on many items, each its own, in one write (a table's paste,
 * its clear, and their Undo). A value that doesn't fit the field refuses the whole write before
 * anything is written. An item that's gone, or whose repository the caller doesn't read, is left
 * out; one that no longer holds what the caller saw (`was`) stays as it is, and is named.
 *
 * A Status is told to the issues' Repos as one item's is, closing or reopening them, but one call a
 * Repo, side by side, to at most MAX_PASTE_REPOS: the items of the repositories past those wait,
 * unwritten, and are named. One that holds its value already is neither written nor told, so the
 * same write again goes on to them.
 *
 * An item given a place (`after`) goes there too, in the order given. One to go after an item this
 * write left alone goes where that one would have, so a stack of cards stays together; one to go after
 * an item that's gone keeps its place.
 */
async function setValues(
  ctx: ProjectContext,
  p: Projects.ValuesSet,
): Promise<Projects.FramedValuesSet> {
  const ids = p.sets.map((x) => x.itemId);
  const touched = ProjectsSql.selectItemsById(ctx.sql, ids);
  const { readable } = await allowed(
    ctx,
    "write",
    reposOf(touched),
    "read",
    peopleOf(touched),
  );
  const field =
    ProjectsSql.selectField(ctx.sql, p.fieldId) ??
    invalid(`no field ${String(p.fieldId)} here`);
  if (!CUSTOM.has(field.dataType))
    invalid(`${field.name} comes from the issue itself: change it there`);
  const sets = p.sets.map((x) => ({
    ...x,
    stored: x.value === null ? undefined : storedOf(ctx.sql, field, x.value),
  }));
  const were = new Map(touched.map((i) => [i.itemId, i]));
  await requireNoKey(
    ctx,
    "this change",
    sets.map((s) => ({
      where: `its ${field.name}`,
      now: wordsOf(s.stored),
      was: wordsIn(were.get(s.itemId), p.fieldId),
    })),
  );
  const isStatus = ProjectsSql.fieldNamed(ctx.sql, "Status") === p.fieldId;
  const closeAt = isStatus ? autoCloseAt(ctx) : null;
  // Read again after the wait: another write may have come between.
  const byId = new Map(
    ProjectsSql.selectItemsById(ctx.sql, ids).map((i) => [i.itemId, i]),
  );
  const changed: number[] = [];
  const waiting: number[] = [];
  const items = new Map<number, Projects.ItemVal>();
  const before = new Map<number, Projects.ItemValueWas>();
  const tells = new Map<number, Projects.StatusTell[]>();
  const here = ProjectsSql.itemsHere(
    ctx.sql,
    sets.flatMap((s) => s.after ?? []),
  );
  /** Where each item left alone would have gone. */
  const left = new Map<number, number | null>();
  const placeOf = (after: number | null): number | null => {
    let at = after;
    for (let n = 0; at !== null && left.has(at) && n < sets.length; n += 1)
      at = left.get(at) ?? null;
    return at;
  };
  const leave = (s: Projects.ItemValueSet): void => {
    if (s.after !== undefined) left.set(s.itemId, placeOf(s.after));
  };
  /** Puts the item where the write says; what it came after, or undefined when it wasn't placed. */
  const put = (s: Projects.ItemValueSet): number | null | undefined => {
    if (s.after === undefined) return undefined;
    const after = placeOf(s.after);
    if (after === s.itemId || (after !== null && !here.has(after)))
      return undefined;
    const came = ProjectsSql.itemBeforeNow(ctx.sql, s.itemId);
    if (came !== after)
      ProjectsSql.moveItem(ctx.sql, s.itemId, after ?? undefined);
    return came;
  };
  for (const s of sets) {
    const had = byId.get(s.itemId);
    if (had === undefined || seen(readable, had).content.type === "Redacted") {
      leave(s);
      continue;
    }
    const v = had.values.find((x) => x.fieldId === p.fieldId);
    const held = v === undefined ? null : valueSetOf(v);
    const was: Projects.ItemValueWas = {
      itemId: had.itemId,
      value: held,
      autoClose: null,
      closedAt: null,
      reopened: null,
      after: undefined,
    };
    if (sameValue(held, s.value)) {
      const after = put(s);
      if (after !== undefined)
        ProjectsSql.touchItem(ctx.sql, had.itemId, ctx.now);
      items.set(
        had.itemId,
        after === undefined ? had : itemAfter(ctx, had, []),
      );
      before.set(had.itemId, { ...was, after });
      continue;
    }
    if (!sameValue(held, s.was)) {
      changed.push(had.itemId);
      leave(s);
      continue;
    }
    const facts = isStatus ? Projects.contentFacts(had.content) : undefined;
    if (
      facts !== undefined &&
      !tells.has(facts.repoId) &&
      tells.size >= Projects.MAX_PASTE_REPOS
    ) {
      waiting.push(had.itemId);
      leave(s);
      continue;
    }
    ProjectsSql.setValue(ctx.sql, had.itemId, p.fieldId, s.stored, ctx.now);
    const after = put(s);
    ProjectsSql.touchItem(ctx.sql, had.itemId, ctx.now);
    const now = itemAfter(ctx, had, [{ fieldId: p.fieldId, stored: s.stored }]);
    items.set(had.itemId, now);
    before.set(had.itemId, { ...was, after });
    if (facts === undefined) continue;
    const status = statusIn(ctx, now.values);
    const tell: Projects.StatusTell = {
      number: facts.number,
      itemId: had.itemId,
      status,
      reopen: s.reopen,
      close:
        s.reopen === null &&
        status !== null &&
        status.optionId === closeAt &&
        !facts.isPull &&
        facts.state === "open",
    };
    tells.set(facts.repoId, [...(tells.get(facts.repoId) ?? []), tell]);
  }
  if (items.size > 0) ProjectsSql.touchProject(ctx.sql, ctx.now);
  // Written first, then told: a Repo's answer may come after another write here.
  await Promise.all(
    [...tells].map(async ([repoId, its]) => {
      const told = await tellStatuses(ctx, repoId, its);
      for (const [n, t] of its.entries()) {
        const answer = told[n];
        const now = items.get(t.itemId);
        const was = before.get(t.itemId);
        if (answer === undefined || now === undefined || was === undefined)
          continue;
        before.set(t.itemId, {
          ...was,
          autoClose: answer.autoClose,
          closedAt:
            answer.autoClose === "closed"
              ? (answer.issue?.closedAt ?? null)
              : null,
          reopened: answer.reopened,
        });
        if (answer.issue !== null)
          items.set(t.itemId, restated(ctx, now, answer.issue));
      }
    }),
  );
  const shown = [...items.values()].map((i) => seen(readable, i));
  return {
    ...framed(ctx, shown),
    items: shown,
    before: [...before.values()],
    changed,
    waiting,
  };
}

async function item(ctx: ProjectContext, itemId: number): Promise<WithItem> {
  const { readable } = await allowed(ctx, "read", ...askedOfItem(ctx, itemId));
  return withItem(ctx, itemId, readable);
}

/** Whose facts, and the epoch its Repo told them under, where it did (Projects.FactsTold). */
interface FactsOf extends Projects.ItemAdd {
  readonly epoch?: number | undefined;
}

/**
 * An issue's or pull request's facts, from its Repo's answer and the directory's logins: with
 * `ownerId`, the repository's owner is named in the same read, so a transfer reaches the copy.
 */
async function factsOf(
  ctx: ProjectContext,
  add: FactsOf,
  issue: Issues.Val,
  extras: Projects.ContentExtras,
  ownerId?: number,
): Promise<Projects.ContentFacts> {
  const ids = [
    ...(ownerId === undefined ? [] : [ownerId]),
    ...issue.assignees,
    ...accountIdsOf(issue.author),
    ...extras.reviewers.map((r) => r.accountId),
  ];
  const people = ids.length === 0 ? [] : await ctx.ports.people(ids);
  const named = new Map(people.map((p) => [p.id, p]));
  const owner = ownerId === undefined ? undefined : named.get(ownerId)?.login;
  return factsNamed(
    owner === undefined ? add : { ...add, owner },
    issue,
    extras,
    named,
  );
}

/** An author's account, to be named; none for nobody and for someone outside. */
const accountIdsOf = (a: Repo.Author): readonly number[] =>
  a.outside === undefined && a.accountId > 0 ? [a.accountId] : [];

/** The facts an item copies, its people named from `named` (factsOf's, or a batch's one read). */
function factsNamed(
  add: FactsOf,
  issue: Issues.Val,
  extras: Projects.ContentExtras,
  named: ReadonlyMap<number, Projects.ProjectPerson>,
): Projects.ContentFacts {
  return {
    repoId: add.repoId,
    owner: add.owner,
    repo: add.repo,
    number: issue.number,
    isPull: issue.isPull,
    title: issue.title,
    state: issue.state,
    stateReason: issue.stateReason,
    merged: issue.mergedAt !== null,
    type: issue.type?.name ?? null,
    author:
      accountIdsOf(issue.author).flatMap((id) => named.get(id) ?? [])[0] ??
      null,
    assignees: issue.assignees.flatMap((id) => {
      const p = named.get(id);
      return p === undefined ? [] : [p];
    }),
    labels: issue.labels.map((l) => ({
      name: l.name,
      color: l.color,
      description: l.description,
    })),
    milestone:
      issue.milestone === null
        ? null
        : {
            number: issue.milestone.number,
            title: issue.milestone.title,
            description: issue.milestone.description,
            dueOn: issue.milestone.dueOn,
            state: issue.milestone.state,
          },
    parent: issue.parent,
    parentTitle: extras.parentTitle,
    draft: extras.draft,
    linkedPulls: extras.linkedPulls,
    reviewers: extras.reviewers.flatMap((r) => {
      const person = named.get(r.accountId);
      return person === undefined ? [] : [{ person, word: r.word }];
    }),
    subIssues: issue.subIssues,
    ...(issue.dependencies.blockedBy > 0 ? { blocked: true } : {}),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
    ...(add.epoch === undefined || add.epoch === 0 ? {} : { epoch: add.epoch }),
  };
}

function roomForItem(sql: SqlStorage): void {
  if (ProjectsSql.countItems(sql) >= Projects.MAX_ITEMS)
    invalid(`a Project holds at most ${String(Projects.MAX_ITEMS)} items`);
}

interface Adding {
  readonly repoId: number;
  readonly numbers: ReadonlySet<number>;
  readonly done: Promise<unknown>;
}

/** The adds under way in each Project, by the SqlStorage its Domain holds for its life. */
const addingBy = new WeakMap<SqlStorage, Set<Adding>>();

/**
 * `add`, which has its Repo record the membership and then writes the item. The Repo can tell a change
 * in between, and would forget the membership if it heard there's no such item: contentChanged waits
 * for the add instead (githost#753). An add that fails, or is lost with the object, leaves no item.
 */
async function whileAdding<T>(
  ctx: ProjectContext,
  repoId: number,
  numbers: readonly number[],
  add: () => Promise<T>,
): Promise<T> {
  const under = addingBy.get(ctx.sql) ?? new Set<Adding>();
  addingBy.set(ctx.sql, under);
  const running = add();
  const entry: Adding = {
    repoId,
    numbers: new Set(numbers),
    done: running.catch(() => undefined),
  };
  under.add(entry);
  try {
    return await running;
  } finally {
    under.delete(entry);
  }
}

/** Resolves once no add of the issue that's under way now is, whether it made the item or not. */
const addsDone = (
  ctx: ProjectContext,
  repoId: number,
  number: number,
): Promise<unknown> =>
  Promise.all(
    [...(addingBy.get(ctx.sql) ?? [])]
      .filter((a) => a.repoId === repoId && a.numbers.has(number))
      .map((a) => a.done),
  );

/**
 * addProjectV2ItemById: an issue or pull request the caller reads, its facts read once from its Repo,
 * which records the membership in the same call. Already an item here, it's that item, as GitHub
 * answers.
 */
const addItem = (
  ctx: ProjectContext,
  add: Projects.ItemAdd,
): Promise<WithItem> =>
  whileAdding(ctx, add.repoId, [add.number], () => addOne(ctx, add));

async function addOne(
  ctx: ProjectContext,
  add: Projects.ItemAdd,
): Promise<WithItem> {
  const { project } = await allowed(ctx, "write");
  const creator = callerOf(ctx);
  const had = ProjectsSql.itemOfContent(ctx.sql, add.repoId, add.number);
  // The caller reads it: its Repo answered for the caller (the issue read, or the join).
  const reads: Readable = new Set([add.repoId]);
  if (had !== undefined) {
    await ctx.ports.issue(add.repoId, add.number);
    return withItem(ctx, had, reads);
  }
  roomForItem(ctx.sql);
  // Its id first, so its Repo records which item it is.
  const itemId = ProjectsSql.takeItemId(ctx.sql);
  const { issue, extras, readAt } = await ctx.ports.join(
    add.repoId,
    add.number,
    { projectId: project.id, itemId },
  );
  const facts = await factsOf(ctx, add, issue, extras);
  if (deletedSince(ctx, facts, readAt)) return notFound();
  // Added by another call meanwhile, or back from a delete: that one's the item, and its Repo, which
  // recorded the id taken above, is told so.
  const raced = ProjectsSql.itemOfContent(ctx.sql, add.repoId, add.number);
  if (raced !== undefined) {
    await recount(ctx);
    await tellStatus(ctx, facts, raced);
    return withItem(ctx, raced, reads);
  }
  ProjectsSql.insertItem(
    ctx.sql,
    itemId,
    { type: issue.isPull ? "PullRequest" : "Issue", facts },
    creator,
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  if (runWorkflow(ctx, itemId, "item_added"))
    await tellStatus(ctx, facts, itemId);
  return withItem(ctx, itemId, reads);
}

/**
 * GitHub's Add item from repository: up to MAX_BATCH_ADD of one repository's issues and pull
 * requests the caller reads, each added as Add item adds one, and each taking `values` (a view's
 * column or group). One already here stays as it is; one that isn't there, or the caller can't read,
 * is left out, the two together. A value that doesn't fit its field, or more items than the Project
 * holds, refuses the whole batch before anything is written. Subrequests, whatever the batch: the
 * Tenant (1), the Repo once (1), the directory's logins (1), its counts (1), and the Repo again when one
 * was an item by then (1).
 */
const addItems = (
  ctx: ProjectContext,
  add: Projects.ItemsAdd,
): Promise<Projects.FramedItemsAdded> =>
  whileAdding(ctx, add.repoId, add.numbers, () => addBatch(ctx, add));

async function addBatch(
  ctx: ProjectContext,
  add: Projects.ItemsAdd,
): Promise<Projects.FramedItemsAdded> {
  const { project } = await allowed(ctx, "write");
  const creator = callerOf(ctx);
  const numbers = [...new Set(add.numbers)];
  const fields = ProjectsSql.selectFields(ctx.sql);
  const fieldsById = new Map(fields.map((f) => [f.fieldId, f]));
  // Each value read before anything is written: one that doesn't fit refuses them all.
  const given = [...add.values, ...add.named.map((n) => namedSetOf(fields, n))];
  const values = given.flatMap((v) => {
    if (v.value === null) return [];
    const field =
      fieldsById.get(v.fieldId) ??
      invalid(`no field ${String(v.fieldId)} here`);
    return [
      { fieldId: field.fieldId, stored: storedOf(ctx.sql, field, v.value) },
    ];
  });
  await requireNoKey(
    ctx,
    "this change",
    values.map((v) => ({
      where: `its ${fieldsById.get(v.fieldId)?.name ?? "field"}`,
      now: wordsOf(v.stored),
    })),
  );
  const had = ProjectsSql.itemsOfContent(ctx.sql, add.repoId, numbers);
  const fresh = numbers.filter((n) => !had.has(n));
  if (ProjectsSql.countItems(ctx.sql) + fresh.length > Projects.MAX_ITEMS)
    invalid(`a Project holds at most ${String(Projects.MAX_ITEMS)} items`);
  // The Status each new one will have, so its Repo records it as it joins: what `values` gives, else
  // what the Item added workflow sets.
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  const added = workflowsOf(ctx).find((w) => w.kind === "item_added");
  const chosen =
    values.find((v) => v.fieldId === statusId)?.stored ??
    (added?.enabled === true && added.optionId !== null
      ? { kind: "option" as const, text: added.optionId }
      : undefined);
  const option =
    statusId === undefined || chosen?.kind !== "option"
      ? undefined
      : fieldsById.get(statusId)?.options.find((o) => o.id === chosen.text);
  const status: Projects.ItemStatus =
    option === undefined ? null : { optionId: option.id, name: option.name };
  // One already here is asked too, as the item and Status it is, so its Repo says whether the
  // caller reads it: only then is it said to be here.
  const ids = ProjectsSql.takeItemIds(ctx.sql, fresh.length);
  const idOf = new Map(fresh.map((n, i) => [n, ids[i] ?? 0]));
  const asked = numbers.map((number) => {
    const itemId = had.get(number);
    return itemId === undefined
      ? { number, itemId: idOf.get(number) ?? 0, status }
      : { number, itemId, status: statusOf(ctx, itemId) };
  });
  const got = await ctx.ports.joinMany(add.repoId, {
    projectId: project.id,
    items: asked,
  });
  const joining = got.joined.filter((j) => !had.has(j.issue.number));
  const accountIds = joining.flatMap((j) => [
    ...j.issue.assignees,
    ...accountIdsOf(j.issue.author),
  ]);
  const people =
    accountIds.length === 0 ? [] : await ctx.ports.people(accountIds);
  const named = new Map(people.map((p) => [p.id, p]));
  const made: number[] = [];
  const already = new Set(
    got.joined
      .filter((j) => had.has(j.issue.number))
      .map((j) => j.issue.number),
  );
  const there = joining.flatMap((j) => {
    const of = { ...add, number: j.issue.number };
    const facts = factsNamed(of, j.issue, j.extras, named);
    return deletedSince(ctx, facts, j.readAt) ? [] : [{ ...j, facts }];
  });
  // Added by another call meanwhile (the Repo and the directory were asked since), or back from a
  // delete: that one's the item, and its Repo, which recorded the id and Status a new one would have,
  // is told so.
  const meanwhile = ProjectsSql.itemsOfContent(
    ctx.sql,
    add.repoId,
    there.map((j) => j.issue.number),
  );
  for (const j of there) {
    if (meanwhile.has(j.issue.number)) {
      already.add(j.issue.number);
      continue;
    }
    ProjectsSql.insertItem(
      ctx.sql,
      j.itemId,
      { type: j.issue.isPull ? "PullRequest" : "Issue", facts: j.facts },
      creator,
      ctx.now,
    );
    runWorkflow(ctx, j.itemId, "item_added");
    for (const v of values)
      ProjectsSql.setValue(ctx.sql, j.itemId, v.fieldId, v.stored, ctx.now);
    made.push(j.itemId);
  }
  if (made.length > 0) ProjectsSql.touchProject(ctx.sql, ctx.now);
  if (made.length > 0 || meanwhile.size > 0) await recount(ctx);
  if (meanwhile.size > 0)
    await tellStatuses(
      ctx,
      add.repoId,
      [...meanwhile].map(([number, itemId]) => ({
        number,
        itemId,
        status: statusOf(ctx, itemId),
        close: false,
        reopen: null,
      })),
    );
  const unreadable = new Set(got.unreadable);
  const reads: Readable = new Set([add.repoId]);
  const addedItems = made.map((id) =>
    seen(reads, ProjectsSql.selectItem(ctx.sql, id) ?? notFound()),
  );
  return {
    ...framed(ctx, addedItems),
    added: addedItems,
    already: numbers.filter((n) => already.has(n)),
    unreadable: numbers.filter((n) => unreadable.has(n)),
  };
}

/**
 * The item's issue or pull request changed (its Repo's project-items/facts, PUT /items/facts): its
 * copy is told again, and the Project's workflows run on it (workflowsOf): closed, a pull request
 * merged, or reopened sets Status as its workflow says, when it's on (GitHub's two defaults: closed
 * and merged set Done). Only on a change of state, so a Status someone set meanwhile stays. 404 when the Project, or its item for the issue, is gone: its Repo forgets it.
 * Answers the item's id and Status, which its Repo keeps. The directory's logins: 1 subrequest.
 */
async function contentChanged(
  ctx: ProjectContext,
  told: Projects.FactsTold,
): Promise<Projects.FactsAnswer> {
  projectOf(ctx);
  const find = (): Projects.ItemVal | undefined => {
    const id = ProjectsSql.itemOfContent(
      ctx.sql,
      told.repoId,
      told.issue.number,
    );
    return id === undefined ? undefined : ProjectsSql.selectItem(ctx.sql, id);
  };
  const { repoId } = told;
  const { number } = told.issue;
  let before = find();
  if (before === undefined) {
    // Being added now: its Repo has the membership already, and the item is on its way.
    await addsDone(ctx, repoId, number);
    before = find();
  }
  // Another issue under a deleted one's number, joined by an add that then failed: it's no item here, and
  // the old one's item isn't its own. Its Repo forgets it, and it can be added again.
  const another = (kept: ProjectsSql.DeletedItem): boolean =>
    kept.item !== undefined &&
    told.readAt > kept.deletedAt &&
    factsKept(kept.item).createdAt !== told.issue.createdAt;
  const aside = ProjectsSql.selectDeleted(ctx.sql, repoId, number);
  if (aside !== undefined && another(aside)) {
    ProjectsSql.dropDeleted(ctx.sql, repoId, number, aside.deletedAt);
    if (before === undefined) return notFound();
  }
  // Read before the issue was deleted, and here after: the Repo has told the delete since.
  if (aside?.item !== undefined && told.readAt <= aside.deletedAt)
    return { itemId: aside.item.item.item_id, status: null };
  // Restored, and it was no item here (deleted as it was being added): it can be added again.
  if (aside !== undefined && aside.item === undefined) {
    if (told.readAt <= aside.deletedAt) return notFound();
    ProjectsSql.dropDeleted(ctx.sql, repoId, number, aside.deletedAt);
  }
  const facts = await factsOf(
    ctx,
    {
      repoId,
      owner:
        (before === undefined
          ? aside?.item === undefined
            ? undefined
            : factsKept(aside.item).owner
          : Projects.contentFacts(before.content)?.owner) ?? notFound(),
      repo: told.repo,
      number: told.issue.number,
      epoch: told.epoch,
    },
    told.issue,
    told.extras,
    told.ownerId,
  );
  // Restored in its repository: its item goes back as it was, then takes what changed meanwhile.
  const kept = ProjectsSql.selectDeleted(ctx.sql, repoId, number);
  if (kept !== undefined && another(kept))
    ProjectsSql.dropDeleted(ctx.sql, repoId, number, kept.deletedAt);
  else if (kept?.item !== undefined) {
    const { item } = kept;
    // Deleted during that wait: kept for the restore, as above.
    if (told.readAt <= kept.deletedAt)
      return { itemId: item.item.item_id, status: null };
    if (find() === undefined)
      ctx.storage.transactionSync(() => {
        ProjectsSql.takeBack(ctx.sql, item);
      });
    await recount(ctx);
    ProjectsSql.dropDeleted(ctx.sql, repoId, number, kept.deletedAt);
  }
  // As it is after the read: deleted meanwhile, it's gone.
  const now = find() ?? notFound();
  const was = Projects.contentFacts(now.content) ?? notFound();
  // Told before this repository went back to an earlier moment: it tells what stands since next.
  const newer = told.epoch - (was.epoch ?? 0);
  if (newer < 0)
    return { itemId: now.itemId, status: statusOf(ctx, now.itemId) };
  // Another issue under its number, its own gone with the recovery of a repository that couldn't say how far
  // its numbers had got: this item isn't its. The Repo forgets it, and it can be added again.
  if (was.createdAt !== facts.createdAt) {
    ctx.storage.transactionSync(() => {
      ProjectsSql.setAside(ctx.sql, repoId, number, told.readAt);
    });
    await recount(ctx);
    return notFound();
  }
  // Told before the state this copy has: the Project's own write took a newer one (restated) while the
  // telling was on its way, and the Repo tells that one next. One recovered to an earlier moment tells
  // older states that stand now, under a higher epoch.
  if (newer === 0 && facts.updatedAt < was.updatedAt)
    return { itemId: now.itemId, status: statusOf(ctx, now.itemId) };
  // Already as told (the Project's own write put it there): the item hasn't changed, so what a page
  // read of it still holds.
  if (JSON.stringify(was) !== JSON.stringify(facts))
    ProjectsSql.setFacts(ctx.sql, now.itemId, facts, ctx.now);
  // Closed while it's at the Status auto-close closes at: that Status is why, so it stays.
  const closedAt = autoCloseAt(ctx);
  const byStatus =
    !facts.isPull &&
    closedAt !== null &&
    statusOf(ctx, now.itemId)?.optionId === closedAt;
  if (was.state === "open" && facts.state === "closed" && !byStatus)
    runWorkflow(
      ctx,
      now.itemId,
      facts.merged && facts.isPull ? "pull_request_merged" : "item_closed",
    );
  else if (was.state === "closed" && facts.state === "open")
    runWorkflow(ctx, now.itemId, "item_reopened");
  else if (facts.isPull && facts.state === "open") {
    // A review just submitted: a reviewer whose word is new. Changes asked for go first, as they hold the pull back.
    const word = (r: Projects.Reviewer): string =>
      r.person.login + "\u0000" + r.word;
    const had = new Set(was.reviewers.map(word));
    const fresh = facts.reviewers.filter((r) => !had.has(word(r)));
    if (fresh.some((r) => r.word === "changes_requested"))
      runWorkflow(ctx, now.itemId, "code_changes_requested");
    else if (fresh.some((r) => r.word === "approved"))
      runWorkflow(ctx, now.itemId, "code_review_approved");
  } else if (!facts.isPull) {
    const had = new Set(was.linkedPulls.map((l) => l.number));
    if (facts.linkedPulls.some((l) => !had.has(l.number)))
      runWorkflow(ctx, now.itemId, "pull_request_linked");
  }
  return { itemId: now.itemId, status: statusOf(ctx, now.itemId) };
}

/** A deleted issue's kept item's copy of it. Written only by insertItem and setFacts, from checked values. */
const factsKept = ({ item }: ProjectsSql.KeptItem): Projects.ContentFacts =>
  JSON.parse(item.facts) as Projects.ContentFacts;

/**
 * The item's issue was deleted in its repository (PUT /items/deleted): the item leaves the Project,
 * its views, counts and charts, and is kept until the issue is restored (contentChanged) or gone for
 * good. An add under way finds what's kept here and adds nothing. The directory's counts: 1 subrequest.
 */
async function contentDeleted(
  ctx: ProjectContext,
  told: Projects.DeletedTold,
): Promise<void> {
  projectOf(ctx);
  const { repoId, number, deletedAt } = told;
  ctx.storage.transactionSync(() => {
    ProjectsSql.setAside(ctx.sql, repoId, number, deletedAt);
    if (told.purged)
      ProjectsSql.dropDeleted(ctx.sql, repoId, number, deletedAt);
  });
  await recount(ctx);
}

/**
 * What this Project holds from a repository that went back to an earlier moment (PUT /items/held), which
 * tells it each of those again (project-items-ops.ts settleStep). One made after that moment isn't there
 * any more: its item is kept as a deleted issue's is, unless it's another issue's by now. The
 * directory's counts, where any left: 1 subrequest.
 */
async function held(
  ctx: ProjectContext,
  ask: Projects.HeldAsk,
): Promise<Projects.HeldAnswer> {
  projectOf(ctx);
  const { repoId, after, aside, readAt } = ask;
  countItems(aside.length);
  ctx.storage.transactionSync(() => {
    for (const { number, createdAt } of aside) {
      const now = ProjectsSql.itemMade(ctx.sql, repoId, number);
      if (now === createdAt)
        ProjectsSql.setAside(ctx.sql, repoId, number, readAt);
    }
  });
  if (aside.length > 0) await recount(ctx);
  if (after === null) return { items: [], next: null };
  const items = ProjectsSql.selectHeld(
    ctx.sql,
    repoId,
    after,
    Projects.HELD_PAGE,
  );
  return {
    items,
    next:
      items.length === Projects.HELD_PAGE
        ? (items.at(-1)?.number ?? null)
        : null,
  };
}

/**
 * Whether the issue was deleted since its repository read it at `readAt`, to add it here. Read after the
 * delete, its repository has it, whether or not it has said so: restored, or brought back to an earlier
 * time. Its kept item goes back; another issue under the same number takes nothing from the old one.
 */
function deletedSince(
  ctx: ProjectContext,
  facts: Projects.ContentFacts,
  readAt: number,
): boolean {
  const { repoId, number } = facts;
  const kept = ProjectsSql.selectDeleted(ctx.sql, repoId, number);
  if (kept === undefined) return false;
  if (readAt <= kept.deletedAt) return true;
  const { item } = kept;
  ctx.storage.transactionSync(() => {
    if (item !== undefined && factsKept(item).createdAt === facts.createdAt) {
      ProjectsSql.takeBack(ctx.sql, item);
      ProjectsSql.setFacts(ctx.sql, item.item.item_id, facts, ctx.now);
    }
    ProjectsSql.dropDeleted(ctx.sql, repoId, number, kept.deletedAt);
  });
  return false;
}

/**
 * Each workflow as the Project runs it now: GitHub's nine, as someone changed them or as GitHub has
 * them by default, then their duplicates, in number order.
 */
function workflowsOf(ctx: ProjectContext): Projects.WorkflowVal[] {
  const changed = ProjectsSql.selectWorkflows(ctx.sql);
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  const options =
    statusId === undefined
      ? []
      : (ProjectsSql.selectField(ctx.sql, statusId)?.options ?? []);
  const kept = (optionId: string | null): string | null =>
    options.some((o) => o.id === optionId) ? optionId : null;
  const builtIns = Projects.WORKFLOWS.map((w): Projects.WorkflowVal => {
    const c = changed.get(w.number);
    return c === undefined
      ? {
          number: w.number,
          kind: w.kind,
          name: w.name,
          enabled: w.enabled,
          optionId:
            w.status === null
              ? null
              : (options.find((o) => o.name === w.status)?.id ?? null),
          filter: null,
          builtIn: true,
          updatedAt: null,
        }
      : {
          number: w.number,
          kind: w.kind,
          name: w.name,
          enabled: c.enabled,
          optionId: kept(c.optionId),
          filter: c.filter,
          builtIn: true,
          updatedAt: c.updatedAt,
        };
  });
  const copies = [...changed.values()]
    .filter((c) => c.number > Projects.WORKFLOWS.length)
    .map((c): Projects.WorkflowVal => ({
      number: c.number,
      kind: c.kind,
      name: c.name,
      enabled: c.enabled,
      optionId: kept(c.optionId),
      filter: c.filter,
      builtIn: false,
      updatedAt: c.updatedAt,
    }));
  // Each copy right after the one of its kind it came from, so the pair reads together.
  return builtIns.flatMap((b) => [
    b,
    ...copies.filter((c) => c.kind === b.kind),
  ]);
}

/**
 * The workflows of a kind on the item, those that are on and whose filter takes it: Status set to the
 * option of the last of them, the unfiltered first, so a narrower one's Status is what stays (an
 * "Item closed" for `is:pr` over the plain one). Answers whether it set one. Only here, in the
 * Project's own write: an issue's Repo hears of it as its write's answer or tellStatus. The item is
 * read only when a filter needs it, once.
 */
function runWorkflow(
  ctx: ProjectContext,
  itemId: number,
  kind: Projects.WorkflowKind,
): boolean {
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  if (statusId === undefined) return false;
  const on = workflowsOf(ctx).filter(
    (w) => w.kind === kind && w.enabled && w.optionId !== null,
  );
  const plain = on.filter((w) => w.filter === null);
  const filtered = on.filter((w) => w.filter !== null);
  const item =
    filtered.length === 0 ? undefined : ProjectsSql.selectItem(ctx.sql, itemId);
  const fields = item === undefined ? [] : ProjectsSql.selectFields(ctx.sql);
  const takes = (w: Projects.WorkflowVal): boolean => {
    if (w.filter === null) return true;
    if (item === undefined) return false;
    const { match, errors } = ProjectsFilter.compile(w.filter, {
      fields,
      callerLogin: undefined,
      now: ctx.now,
    });
    return errors.length === 0 && match(item);
  };
  const last = [...plain, ...filtered].filter(takes).at(-1);
  if (last === undefined || last.optionId === null) return false;
  ProjectsSql.setValue(
    ctx.sql,
    itemId,
    statusId,
    { kind: "option", text: last.optionId },
    ctx.now,
  );
  return true;
}

/** GET /workflows: a reader's. */
async function workflows(
  ctx: ProjectContext,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "read", autoAddRepos(ctx));
  return framedWorkflows(ctx, role, readable);
}

const autoAddRepos = (ctx: ProjectContext): number[] => [
  ...new Set(ProjectsSql.selectAutoAdds(ctx.sql).map((a) => a.repoId)),
];

function framedWorkflows(
  ctx: ProjectContext,
  role: Projects.ProjectRole,
  readable: Readable,
): Projects.FramedWorkflows {
  const archive = ProjectsSql.selectAutoArchive(ctx.sql);
  return {
    ...framed(ctx),
    role,
    workflows: workflowsOf(ctx),
    autoArchive:
      archive === undefined
        ? Projects.AUTO_ARCHIVE_DEFAULT
        : {
            enabled: archive.enabled,
            filter: archive.filter,
            updatedAt: archive.updatedAt,
          },
    autoArchivePaused: ((open) =>
      archive?.enabled === true && open > Projects.MAX_COPIED_ITEMS
        ? "Paused: this Project has " +
          open.toLocaleString("en-US") +
          " open items, and auto-archive works on at most " +
          Projects.MAX_COPIED_ITEMS.toLocaleString("en-US") +
          ". It carries on once you've archived some."
        : null)(ProjectsSql.countOpenItems(ctx.sql)),
    // A repository's name is its readers' to see.
    autoAdds: ProjectsSql.selectAutoAdds(ctx.sql)
      .filter((a) => readable.has(a.repoId))
      .map((a) => ({ ...a, ...readable.addresses?.get(a.repoId) })),
  };
}

/**
 * A filter a workflow runs by itself: 422 for a part that doesn't apply (a view leaves one out and
 * shows more, but a workflow would archive or add more) and for @me, since nobody is asking.
 */
function checkRunFilter(ctx: ProjectContext, filter: string): string {
  if (filter.length > Projects.MAX_FILTER)
    invalid(`filter is longer than ${String(Projects.MAX_FILTER)} characters`);
  if (/@me\b/i.test(filter))
    invalid(
      "a workflow's filter names people by login: it runs for nobody, so @me is no one",
    );
  const [error] = ProjectsFilter.compile(filter, {
    fields: ProjectsSql.selectFields(ctx.sql),
    callerLogin: undefined,
    now: ctx.now,
  }).errors;
  if (error !== undefined) invalid(`${error.qualifier}: ${error.message}`);
  return filter;
}

/** PUT /workflows/auto-archive: an admin's. Turned on, it looks at once (the alarm: archiveDue). */
async function setAutoArchive(
  ctx: ProjectContext,
  save: Projects.AutoArchiveSave,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  if (save.filter === "")
    invalid(
      "auto-archive needs a filter: an empty one would archive everything",
    );
  checkRunFilter(ctx, save.filter);
  ProjectsSql.setAutoArchive(ctx.sql, save, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/** When auto-archive next looks; null when it's off, or the Project is closed or deleted. */
function archiveNext(sql: SqlStorage): number | null {
  const a = ProjectsSql.selectAutoArchive(sql);
  return a?.enabled === true &&
    ProjectsSql.selectDeletion(sql) === undefined &&
    ProjectsSql.selectProject(sql)?.closedAt === null
    ? (a.nextAt ?? 0)
    : null;
}

/**
 * After a write, auto-archive looks again within ARCHIVE_SOON, if it's on and would look later: what
 * the write made match its filter goes then. Every write to the Project comes through here (the
 * Domain's fetch).
 */
function archiveSoon(sql: SqlStorage, now: number): void {
  const due = archiveNext(sql);
  if (due !== null && due > now + Projects.ARCHIVE_SOON)
    ProjectsSql.setArchiveNext(sql, now + Projects.ARCHIVE_SOON);
}

/**
 * Auto-archive, when it's due (the object's alarm): every live item the filter matches is archived,
 * MAX_ARCHIVE_PASS at a time, then it's due again in ARCHIVE_EVERY, or at once with more to archive.
 * An item someone restored stays until the filter stops matching it; matched again after that, it goes.
 * A filter that no longer applies whole (its field deleted since) archives nothing. A person it names
 * matches by account, so a card whose copy has their old login goes too (githost#679). The
 * directory for those accounts: 1 subrequest, when the filter names people. Its counts are told by
 * the same alarm (relist), when it archived any.
 */
async function archiveDue(
  sql: SqlStorage,
  ports: Pick<ProjectPorts, "accounts">,
  now: number,
): Promise<void> {
  const due = archiveNext(sql);
  const archive = ProjectsSql.selectAutoArchive(sql);
  const project = ProjectsSql.selectProject(sql);
  if (
    due === null ||
    due > now ||
    archive === undefined ||
    project === undefined
  )
    return;
  // Paused past the copy's size (Projects.MAX_COPIED_ITEMS): the workflow's page says so. It
  // looks again at its next time, so it resumes once the Project is back under.
  if (ProjectsSql.countOpenItems(sql) > Projects.MAX_COPIED_ITEMS) {
    ProjectsSql.setArchiveNext(sql, now + Projects.ARCHIVE_EVERY);
    return;
  }
  const logins = ProjectsFilter.loginsNamed(archive.filter).slice(
    0,
    Projects.MAX_FILTER_LOGINS,
  );
  const people = logins.length === 0 ? undefined : await ports.accounts(logins);
  const compile = (fields: readonly Projects.FieldVal[]) =>
    ProjectsFilter.compile(archive.filter, {
      fields,
      callerLogin: undefined,
      people,
      now,
    });
  const { errors } = compile(ProjectsSql.selectFields(sql));
  const live = errors.length > 0 ? [] : ProjectsSql.selectLiveItems(sql);
  // Matched with the iterations the items name besides the kept ones (an older sprint by title).
  const matched = live.filter(
    compile(fieldsWith(sql, live, [archive.filter])).match,
  );
  const kept = ProjectsSql.selectArchiveKept(sql);
  const found = matched.filter((i) => !kept.has(i.itemId));
  if (errors.length === 0) {
    const still = new Set(matched.map((i) => i.itemId));
    for (const id of kept)
      if (!still.has(id)) ProjectsSql.dropArchiveKept(sql, id);
  }
  const pass = found.slice(0, Projects.MAX_ARCHIVE_PASS);
  const tree: ProjectsSql.TreeChange[] = [];
  for (const i of pass) ProjectsSql.setArchived(sql, i.itemId, now, now, tree);
  ProjectsSql.addToTree(sql, tree);
  // The alarm's rows are held per item archived (routes.ts OBJECT_ROWS ProjectDomain's alarm `each`).
  countItems(pass.length);
  ProjectsSql.setArchiveNext(
    sql,
    found.length > pass.length ? now : now + Projects.ARCHIVE_EVERY,
  );
  if (pass.length === 0) return;
  ProjectsSql.touchProject(sql, now);
  ProjectsSql.setUnlisted(sql, now);
}

/** A pass of auto-archive that failed is tried again this much later. */
const ARCHIVE_AGAIN = 10 * 60_000;

/**
 * The alarm's auto-archive, when it's due: whether it failed, and undefined when it wasn't due. One that failed is
 * put off, or the alarm would go off again at once for as long as it fails.
 */
async function archiveTried(
  sql: SqlStorage,
  ports: Pick<ProjectPorts, "accounts">,
  now: number,
): Promise<boolean | undefined> {
  const due = archiveNext(sql);
  if (due === null) return false;
  if (due > now) return undefined;
  try {
    await archiveDue(sql, ports, now);
    return false;
  } catch (error) {
    console.error(failureLine("project auto-archive", error));
    ProjectsSql.setArchiveNext(sql, now + ARCHIVE_AGAIN);
    return true;
  }
}

/**
 * POST /workflows/auto-add: an admin's who reads the repository's issues and pull requests (the
 * repository says). It's told first, so nothing opened after the answer is missed. The Tenant (1),
 * the repository (1).
 */
async function createAutoAdd(
  ctx: ProjectContext,
  save: Projects.AutoAddSave,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(ctx, "admin", [
    ...new Set([...autoAddRepos(ctx), save.repoId]),
  ]);
  const by = callerOf(ctx);
  checkRunFilter(ctx, save.filter);
  const room = (): number => {
    const all = ProjectsSql.selectAutoAdds(ctx.sql);
    if (all.length >= Projects.MAX_AUTO_ADDS)
      invalid(
        `a Project keeps ${String(Projects.MAX_AUTO_ADDS)} auto-add workflows at most`,
      );
    return Math.max(0, ...all.map((a) => a.number)) + 1;
  };
  room();
  await listen(ctx, project.id, save.repoId, save.enabled);
  ProjectsSql.putAutoAdd(ctx.sql, { number: room(), ...save, by }, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/**
 * A repository told whether the Project adds from it. Made or kept on, it's judged as the caller
 * reads it; made off, still judged, since the row names the repository.
 */
async function listen(
  ctx: ProjectContext,
  projectId: number,
  repoId: number,
  on: boolean,
  but?: number,
): Promise<void> {
  await ctx.ports.autoAdd(repoId, projectId, true);
  if (!on) await unlisten(ctx, projectId, repoId, but);
}

/** A repository told it needn't offer, unless another auto-add (than `but`) still takes from it. */
async function unlisten(
  ctx: ProjectContext,
  projectId: number,
  repoId: number,
  but?: number,
): Promise<void> {
  const others = ProjectsSql.selectAutoAdds(ctx.sql).some(
    (a) => a.repoId === repoId && a.enabled && a.number !== but,
  );
  if (!others) await ctx.ports.autoAdd(repoId, projectId, false);
}

/**
 * PATCH /workflows/auto-add/:n: an admin's. Left on, or turned on, it's judged by the repository as
 * the caller reads it, and what it adds is theirs from then on; turning one off needs no more than
 * the Project. The Tenant (1), the repository (1).
 */
async function patchAutoAdd(
  ctx: ProjectContext,
  number: number,
  p: Projects.AutoAddPatch,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(
    ctx,
    "admin",
    autoAddRepos(ctx),
  );
  const by = callerOf(ctx);
  const find = (): Projects.AutoAddVal =>
    ProjectsSql.selectAutoAdds(ctx.sql).find((a) => a.number === number) ??
    notFound();
  const was = find();
  const next = {
    ...was,
    by,
    filter: p.filter === null ? was.filter : checkRunFilter(ctx, p.filter),
    enabled: p.enabled ?? was.enabled,
  };
  if (next.enabled) await ctx.ports.autoAdd(was.repoId, project.id, true);
  else await unlisten(ctx, project.id, was.repoId, number);
  find();
  ProjectsSql.putAutoAdd(ctx.sql, next, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/** DELETE /workflows/auto-add/:n: an admin's. The Tenant (1), the repository (1). */
async function deleteAutoAdd(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedWorkflows> {
  const { project, role, readable } = await allowed(
    ctx,
    "admin",
    autoAddRepos(ctx),
  );
  const was =
    ProjectsSql.selectAutoAdds(ctx.sql).find((a) => a.number === number) ??
    notFound();
  await unlisten(ctx, project.id, was.repoId, number);
  ProjectsSql.deleteAutoAdd(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/**
 * PUT /items/offer, from a repository: the issue or pull request is added when an auto-add's filter
 * takes it, as that workflow's person, or, a sub-issue of an item here while "Auto-add sub-issues to
 * project" is on, as whoever turned that on; and "Item added to project" runs on it. Already an item
 * (archived too), it's that item; nothing taking it, a closed Project or a full one, null. 404 when
 * the Project is gone. The directory's logins (1) and counts (1).
 */
async function offered(
  ctx: ProjectContext,
  told: Projects.FactsTold,
): Promise<Projects.OfferAnswer> {
  const none: Projects.OfferAnswer = { itemId: null, status: null };
  const project = projectOf(ctx);
  const { number } = told.issue;
  const answer = (itemId: number): Projects.OfferAnswer => ({
    itemId,
    status: statusOf(ctx, itemId),
  });
  const had = ProjectsSql.itemOfContent(ctx.sql, told.repoId, number);
  if (had !== undefined) return answer(had);
  if (project.closedAt !== null) return none;
  const rows = (): Projects.AutoAddVal[] =>
    ProjectsSql.selectAutoAdds(ctx.sql).filter(
      (a) => a.enabled && a.repoId === told.repoId,
    );
  // Its parent's item, while sub-issues are added: the item's owner is the parent's.
  const subsBy = (): readonly [Projects.ProjectPerson, string] | undefined => {
    const w = workflowsOf(ctx).find((x) => x.kind === "sub_issues_added");
    const by =
      w === undefined
        ? undefined
        : ProjectsSql.selectWorkflows(ctx.sql).get(w.number)?.by;
    const parent =
      told.issue.parent === null
        ? undefined
        : ProjectsSql.itemOfContent(ctx.sql, told.repoId, told.issue.parent);
    const item =
      parent === undefined
        ? undefined
        : ProjectsSql.selectItem(ctx.sql, parent);
    const owner =
      item === undefined
        ? undefined
        : Projects.contentFacts(item.content)?.owner;
    return w?.enabled === true && by !== undefined && owner !== undefined
      ? [by, owner]
      : undefined;
  };
  const owner = rows()[0]?.owner ?? subsBy()?.[1];
  if (owner === undefined) return none;
  const facts = await factsOf(
    ctx,
    { repoId: told.repoId, owner, repo: told.repo, number, epoch: told.epoch },
    told.issue,
    told.extras,
    told.ownerId,
  );
  if (deletedSince(ctx, facts, told.readAt)) return none;
  // As it is after the read: added by another call, back from a delete, or the workflows changed,
  // meanwhile.
  const raced = ProjectsSql.itemOfContent(ctx.sql, told.repoId, number);
  if (raced !== undefined) {
    await recount(ctx);
    return answer(raced);
  }
  const content: Projects.ItemContent = {
    type: told.issue.isPull ? "PullRequest" : "Issue",
    facts,
  };
  const fields = ProjectsSql.selectFields(ctx.sql);
  const taken = rows().find((a) => {
    const { match, errors } = ProjectsFilter.compile(a.filter, {
      fields,
      callerLogin: undefined,
      now: ctx.now,
    });
    return (
      errors.length === 0 &&
      match({
        itemId: 0,
        content,
        creator: a.by,
        position: 0,
        archivedAt: null,
        createdAt: ctx.now,
        updatedAt: ctx.now,
        movedAt: null,
        values: [],
      })
    );
  });
  const by = taken?.by ?? subsBy()?.[0];
  if (by === undefined || ProjectsSql.countItems(ctx.sql) >= Projects.MAX_ITEMS)
    return none;
  const itemId = ProjectsSql.takeItemId(ctx.sql);
  ProjectsSql.insertItem(ctx.sql, itemId, content, by, ctx.now);
  runWorkflow(ctx, itemId, "item_added");
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return answer(itemId);
}

/**
 * PATCH /workflows/:number: an admin's, as GitHub's workflows are the Project admins' to change.
 * 422 for an option that isn't Status's.
 */
async function patchWorkflow(
  ctx: ProjectContext,
  number: number,
  p: Projects.WorkflowPatch,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  const now = workflowsOf(ctx).find((w) => w.number === number) ?? notFound();
  if (p.optionId !== null && now.kind === "sub_issues_added")
    invalid("Auto-add sub-issues sets no Status");
  if (p.optionId !== null) {
    const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
    const options =
      statusId === undefined
        ? []
        : (ProjectsSql.selectField(ctx.sql, statusId)?.options ?? []);
    if (!options.some((o) => o.id === p.optionId))
      invalid("a workflow sets one of Status's options");
  }
  if (p.name !== null && now.builtIn)
    invalid(
      "GitHub's own workflows keep their names: duplicate one to name it",
    );
  ProjectsSql.setWorkflow(
    ctx.sql,
    {
      number,
      kind: now.kind,
      name: p.name === null ? now.name : workflowName(p.name),
      filter:
        p.filter === null
          ? now.filter
          : p.filter.trim() === ""
            ? null
            : checkRunFilter(ctx, p.filter.trim()),
      enabled: p.enabled ?? now.enabled,
      optionId: p.optionId ?? now.optionId,
    },
    ctx.now,
    callerOf(ctx),
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

function workflowName(name: string): string {
  const n = name.trim();
  if (n === "") invalid("a workflow needs a name");
  if (n.length > Projects.MAX_WORKFLOW_NAME)
    invalid(
      `a workflow's name is at most ${String(Projects.MAX_WORKFLOW_NAME)} characters`,
    );
  return n;
}

/**
 * POST /workflows/:number/duplicate: an admin's (GitHub's Duplicate workflow). The same kind, filter
 * and Status as "<name> (copy)", off until someone turns it on, so it doesn't run twice at once.
 */
async function duplicateWorkflow(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  const all = workflowsOf(ctx);
  const from = all.find((w) => w.number === number) ?? notFound();
  if (from.kind === "sub_issues_added")
    invalid("Auto-add sub-issues adds items; it has nothing to tell apart");
  if (all.length >= Projects.MAX_WORKFLOWS)
    invalid(
      `a Project keeps at most ${String(Projects.MAX_WORKFLOWS)} workflows`,
    );
  ProjectsSql.setWorkflow(
    ctx.sql,
    {
      number: ProjectsSql.nextWorkflowNumber(ctx.sql),
      kind: from.kind,
      name: workflowName(
        `${from.name} (copy)`.slice(0, Projects.MAX_WORKFLOW_NAME),
      ),
      filter: from.filter,
      enabled: false,
      optionId: from.optionId,
    },
    ctx.now,
    callerOf(ctx),
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

/** DELETE /workflows/:number: an admin's; a duplicate only (GitHub's own are turned off instead). */
async function deleteWorkflow(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedWorkflows> {
  const { role, readable } = await allowed(ctx, "admin", autoAddRepos(ctx));
  const w = workflowsOf(ctx).find((x) => x.number === number) ?? notFound();
  if (w.builtIn) invalid("GitHub's own workflows are turned off, not deleted");
  ProjectsSql.deleteWorkflow(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return framedWorkflows(ctx, role, readable);
}

function checkBody(body: string): string {
  if (body.length > Projects.MAX_BODY)
    invalid(`body is longer than ${String(Projects.MAX_BODY)} characters`);
  return body;
}

/**
 * A draft's assignees, once each: people and agents, as the front named them (GitHub's assigneeIds
 * name Users, and an agent answers as one). Nobody is told: a draft is the Project's alone.
 */
function checkAssignees(
  people: readonly Projects.ProjectPerson[],
): Projects.ProjectPerson[] {
  const seen = new Map<number, Projects.ProjectPerson>();
  for (const p of people) {
    if (p.type === "Organization")
      invalid("an organization can't be assigned a draft: " + p.login);
    if (!seen.has(p.id)) seen.set(p.id, p);
  }
  if (seen.size > Projects.MAX_DRAFT_ASSIGNEES)
    invalid(
      "a draft has at most " +
        String(Projects.MAX_DRAFT_ASSIGNEES) +
        " assignees",
    );
  return [...seen.values()];
}

async function addDraft(
  ctx: ProjectContext,
  d: Projects.DraftAdd,
): Promise<WithItem> {
  await allowed(ctx, "write");
  const creator = callerOf(ctx);
  await requireNoKey(ctx, "this draft", [
    { where: "its title", now: d.title },
    { where: "its text", now: d.body },
  ]);
  roomForItem(ctx.sql);
  const itemId = ProjectsSql.insertItem(
    ctx.sql,
    ProjectsSql.takeItemId(ctx.sql),
    {
      type: "DraftIssue",
      draft: {
        title: checkTitle(d.title),
        body: checkBody(d.body),
        assignees: checkAssignees(d.assignees),
      },
    },
    creator,
    ctx.now,
  );
  runWorkflow(ctx, itemId, "item_added");
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return withItem(ctx, itemId, new Set());
}

/**
 * convertProjectV2DraftIssueItemToIssue: a writer's. The draft's title, body and assignees open an
 * issue in the repository, as the caller (its Repo decides whether they may), which then records
 * the membership; the item keeps its id, place and values, and is that issue from then on. 422 for
 * an item that isn't a draft. Subrequests: the Tenant (1), the issue opened (1, and 1 more where the one
 * an earlier try opened has been deleted), its membership (1), the
 * directory's logins (1).
 */
async function convertDraft(
  ctx: ProjectContext,
  itemId: number,
  to: Projects.ItemConvert,
): Promise<WithItem> {
  await allowed(ctx, "write");
  const item = ProjectsSql.selectItem(ctx.sql, itemId) ?? notFound();
  if (item.content.type !== "DraftIssue")
    return invalid("Only a draft converts to an issue");
  const opened = await openDraft(ctx, itemId, to.repoId, item.content.draft);
  return whileAdding(ctx, to.repoId, [opened.number], () =>
    convertTo(ctx, itemId, to, opened.number),
  );
}

/**
 * The draft's issue, opened once: tried again after a convert that stopped partway, or whose answer was
 * lost, it's the issue the first one opened. A draft changed since opens one with its new words, and one
 * whose issue has been deleted since opens another.
 */
async function openDraft(
  ctx: ProjectContext,
  itemId: number,
  repoId: number,
  draft: Projects.DraftFacts,
): Promise<{ readonly number: number }> {
  const issue = {
    title: draft.title,
    body: draft.body,
    assignees: draft.assignees.map((a) => a.id),
  };
  const words = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(issue)),
  );
  const said = [...new Uint8Array(words)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const sentId = `project/${String(projectOf(ctx).id)}/item/${String(itemId)}/${said}`;
  try {
    return await ctx.ports.open(repoId, { ...issue, sentId });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 410) throw e;
    return ctx.ports.open(repoId, issue);
  }
}

/** convertDraft's second half: the draft's item becomes issue `number`, just opened. */
async function convertTo(
  ctx: ProjectContext,
  itemId: number,
  to: Projects.ItemConvert,
  number: number,
): Promise<WithItem> {
  const { issue, extras, readAt } = await ctx.ports.join(to.repoId, number, {
    projectId: projectOf(ctx).id,
    itemId,
  });
  const facts = await factsOf(
    ctx,
    { repoId: to.repoId, owner: to.owner, repo: to.repo, number: issue.number },
    issue,
    extras,
  );
  // Deleted meanwhile: the issue stays in its repository, as any issue removed from a Project does.
  if (
    ProjectsSql.selectItem(ctx.sql, itemId) === undefined ||
    deletedSince(ctx, facts, readAt)
  )
    return notFound();
  ProjectsSql.convertItem(ctx.sql, itemId, facts, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return withItem(ctx, itemId, new Set([to.repoId]));
}

type Stored =
  | { readonly kind: "number"; readonly number: number }
  | {
      readonly kind: "text" | "date" | "option" | "options" | "iteration";
      readonly text: string;
    };

/** A value as `field` holds it, undefined for a multi-select's none, or 422 for one it can't. */
function storedOf(
  sql: SqlStorage,
  field: Projects.FieldVal,
  value: Exclude<Projects.ValueSet["value"], null>,
): Stored | undefined {
  const raw = "raw" in value ? value.raw : undefined;
  switch (field.dataType) {
    case "TEXT": {
      const text =
        "text" in value
          ? value.text
          : typeof raw === "string"
            ? raw
            : undefined;
      if (text === undefined) return invalid(`${field.name} takes text`);
      if (text.length > 1024)
        invalid(`${field.name} takes at most 1024 characters`);
      return { kind: "text", text };
    }
    case "NUMBER": {
      const n =
        "number" in value
          ? value.number
          : typeof raw === "number"
            ? raw
            : undefined;
      if (n === undefined || !Number.isFinite(n))
        return invalid(`${field.name} takes a number`);
      return { kind: "number", number: n };
    }
    case "DATE": {
      const d =
        "date" in value
          ? value.date
          : typeof raw === "string"
            ? raw
            : undefined;
      if (d === undefined) return invalid(`${field.name} takes a date`);
      return { kind: "date", text: checkDate(d, field.name) };
    }
    case "SINGLE_SELECT": {
      const id =
        "optionId" in value
          ? value.optionId
          : typeof raw === "string"
            ? raw
            : undefined;
      if (id === undefined || !field.options.some((o) => o.id === id))
        return invalid(`${field.name} has no option ${String(id)}`);
      return { kind: "option", text: id };
    }
    case "MULTI_SELECT": {
      // As one string, for a form or REST: the ids, a comma between.
      const ids =
        "optionIds" in value
          ? value.optionIds
          : typeof raw === "string"
            ? raw.split(",").filter((id) => id !== "")
            : undefined;
      if (ids === undefined)
        return invalid(
          `${field.name} is a multi-select, which takes a list of options`,
        );
      const chosen = new Set(ids);
      for (const id of chosen)
        if (!field.options.some((o) => o.id === id))
          invalid(`${field.name} has no option ${id}`);
      return chosen.size === 0
        ? undefined
        : { kind: "options", text: JSON.stringify([...chosen]) };
    }
    case "ITERATION": {
      const id =
        "iterationId" in value
          ? value.iterationId
          : typeof raw === "string"
            ? raw
            : undefined;
      // Any iteration the field holds: one outside the kept window is read by id.
      if (
        id === undefined ||
        field.iteration === null ||
        !(
          field.iteration.iterations.some((i) => i.id === id) ||
          ProjectsSql.hasIteration(sql, field.fieldId, id)
        )
      )
        return invalid(`${field.name} has no iteration ${String(id)}`);
      return { kind: "iteration", text: id };
    }
    default:
      return invalid(
        `${field.name} comes from the issue itself: change it there`,
      );
  }
}

/**
 * A value given by names, as a ValueSet: the field by its name and an option or iteration by its,
 * without regard to case; 422 naming what the Project has when one isn't there.
 */
function namedSetOf(
  fields: readonly Projects.FieldVal[],
  n: Projects.NamedSet,
): Projects.ValueSet {
  const lc = (s: string) => s.toLowerCase();
  const field =
    fields.find((f) => lc(f.name) === lc(n.field)) ??
    invalid(
      `no field ${JSON.stringify(n.field)} here: its fields are ${fields.map((f) => f.name).join(", ")}`,
    );
  const v = n.value;
  if (v === null) return { fieldId: field.fieldId, value: null };
  if (field.dataType === "SINGLE_SELECT") {
    const o =
      typeof v === "string"
        ? field.options.find((x) => lc(x.name) === lc(v))
        : undefined;
    return o === undefined
      ? invalid(
          `${field.name} is one of ${field.options.map((x) => x.name).join(", ")}`,
        )
      : { fieldId: field.fieldId, value: { optionId: o.id } };
  }
  if (field.dataType === "MULTI_SELECT") {
    const ids = (typeof v === "object" ? v : [v]).map(
      (name) =>
        field.options.find((x) => lc(x.name) === lc(String(name)))?.id ??
        invalid(
          `${field.name} takes any of ${field.options.map((x) => x.name).join(", ")}`,
        ),
    );
    return { fieldId: field.fieldId, value: { optionIds: ids } };
  }
  if (typeof v === "object") return invalid(`${field.name} takes one value`);
  if (field.dataType === "ITERATION") {
    const its = field.iteration?.iterations ?? [];
    const i =
      typeof v === "string"
        ? its.find((x) => lc(x.title) === lc(v))
        : undefined;
    return i === undefined
      ? invalid(`${field.name} is one of ${its.map((x) => x.title).join(", ")}`)
      : { fieldId: field.fieldId, value: { iterationId: i.id } };
  }
  // Text, a number and a date as storedOf reads REST's raw value; anything else it refuses there.
  return { fieldId: field.fieldId, value: { raw: v } };
}

/** An item changed since the caller read it (githost's web's `expect`): the item as it is now. */
class ItemConflict extends Error {
  readonly now: WithItem;
  constructor(now: WithItem) {
    super("This item changed since you read it");
    this.name = "ItemConflict";
    this.now = now;
  }
}

/**
 * An item archived or restored by someone, as it was (`had`). One restored while auto-archive is on is
 * kept from it, so it doesn't go straight back (archiveDue). Every write a person makes goes through here.
 * Its logged changes go into `tree`, which the caller writes once (ProjectsSql.addToTree).
 */
function archiveByHand(
  ctx: ProjectContext,
  had: Pick<Projects.ItemVal, "itemId" | "archivedAt">,
  archived: boolean,
  tree: ProjectsSql.TreeChange[],
): void {
  ProjectsSql.setArchived(
    ctx.sql,
    had.itemId,
    archived ? (had.archivedAt ?? ctx.now) : null,
    ctx.now,
    tree,
  );
  if (archived) ProjectsSql.dropArchiveKept(ctx.sql, had.itemId);
  else if (
    had.archivedAt !== null &&
    ProjectsSql.selectAutoArchive(ctx.sql)?.enabled === true
  )
    ProjectsSql.keepFromArchive(ctx.sql, had.itemId);
}

/** The item, or 404; with `expect` given and not its updatedAt, ItemConflict. */
function itemExpected(
  ctx: ProjectContext,
  found: Projects.ItemVal | undefined,
  expect: number | null,
  readable: Readable,
): Projects.ItemVal {
  const had = found ?? notFound();
  if (expect !== null && expect !== had.updatedAt) {
    const item = seen(readable, had);
    throw new ItemConflict({ ...framed(ctx, [item]), item });
  }
  return had;
}

/** A 409 with the item as it is, unless it still holds each of `holds` (null: no value). */
function itemHolds(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  holds: readonly Projects.ValueSet[],
  readable: Readable,
): void {
  // As a form sends it: an option or an iteration comes as its id, `{raw}`.
  const held = (h: Projects.ValueSet): boolean => {
    const v = had.values.find((x) => x.fieldId === h.fieldId);
    return sameValue(v === undefined ? null : valueSetOf(v), h.value);
  };
  if (holds.every(held)) return;
  const item = seen(readable, had);
  throw new ItemConflict({ ...framed(ctx, [item]), item });
}

/**
 * The item after a write that changed its row and set `sets`, built from what was read before it
 * (`had`) and its row read again: one row, where reading the item whole reads every value it holds
 * (up to MAX_FIELDS), which is what its answer carries.
 */
function itemAfter(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  sets: readonly {
    readonly fieldId: number;
    readonly stored: Stored | undefined;
  }[],
): Projects.ItemVal {
  const row = ProjectsSql.selectItemRow(ctx.sql, had.itemId) ?? notFound();
  const set = new Map(sets.map((x) => [x.fieldId, x.stored]));
  const values = had.values.filter((v) => !set.has(v.fieldId));
  for (const [fieldId, stored] of set)
    if (stored !== undefined)
      values.push(ProjectsSql.storedValue(fieldId, stored));
  return { ...row, values: values.sort((a, b) => a.fieldId - b.fieldId) };
}

/** A stored value as the ValueSet that puts it back. */
/** A value as one string, whichever way it was written; null for none. */
function heldKey(v: Projects.ValueSet["value"]): string | null {
  if (v === null) return null;
  if ("raw" in v) return String(v.raw);
  if ("optionId" in v) return v.optionId;
  if ("optionIds" in v)
    return v.optionIds.length === 0 ? null : v.optionIds.join();
  if ("iterationId" in v) return v.iterationId;
  if ("text" in v) return v.text;
  if ("date" in v) return v.date;
  return String(v.number);
}

function valueSetOf(v: Projects.ItemValue): Projects.ValueSet["value"] {
  switch (v.kind) {
    case "text":
      return { text: v.text };
    case "number":
      return { number: v.number };
    case "date":
      return { date: v.date };
    case "option":
      return { optionId: v.optionId };
    case "options":
      return { optionIds: v.optionIds };
    case "iteration":
      return { iterationId: v.iterationId };
  }
}

/** What `fieldIds` held on `had`, and the item before it: the write's ItemBefore. */
function beforeOf(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  fieldIds: readonly number[],
): Projects.ItemBefore {
  return {
    values: fieldIds.map((fieldId) => {
      const v = had.values.find((x) => x.fieldId === fieldId);
      return { fieldId, value: v === undefined ? null : valueSetOf(v) };
    }),
    after: ProjectsSql.itemBefore(ctx.sql, had),
  };
}

/** Moves `itemId` after `after` (null: the top), checking `after` is an item here. */
function moveTo(
  ctx: ProjectContext,
  itemId: number,
  after: number | null,
): void {
  if (after !== null && ProjectsSql.selectItem(ctx.sql, after) === undefined)
    invalid(`no item ${String(after)} here`);
  if (after !== itemId)
    ProjectsSql.moveItem(ctx.sql, itemId, after ?? undefined);
}

/**
 * The item with its issue or pull request assigned as `change` says, in its Repo, as the caller. The
 * copy here takes the Repo's answer at once, so the page drawn next shows it. Whether it's open is
 * left for the Repo to tell (contentChanged), whose change of state runs the workflows.
 */
async function assigned(
  ctx: ProjectContext,
  had: Projects.ItemVal,
  readable: Readable,
  change: Projects.AssigneesChange,
): Promise<Projects.ItemVal> {
  const facts =
    Projects.contentFacts(seen(readable, had).content) ??
    invalid("only an issue or a pull request can be assigned from a Project");
  let issue: Issues.Val | undefined;
  for (const mode of ["add", "remove"] as const)
    if (change[mode].length > 0)
      issue = await ctx.ports.assign(
        facts.repoId,
        facts.number,
        change[mode],
        mode,
      );
  if (issue === undefined) return had;
  // As it is after those calls: deleted meanwhile, it's gone.
  const now = ProjectsSql.selectItem(ctx.sql, had.itemId) ?? notFound();
  const was = Projects.contentFacts(now.content) ?? notFound();
  const named = new Map(
    [...was.assignees, ...(was.author === null ? [] : [was.author])].map(
      (p) => [p.id, p],
    ),
  );
  const unnamed = issue.assignees.filter((p) => !named.has(p));
  if (unnamed.length > 0)
    for (const p of await ctx.ports.people(unnamed)) named.set(p.id, p);
  ProjectsSql.setFacts(
    ctx.sql,
    had.itemId,
    {
      ...factsNamed(
        was,
        issue,
        {
          parentTitle: was.parentTitle,
          draft: was.draft,
          linkedPulls: was.linkedPulls,
          reviewers: [],
        },
        named,
      ),
      state: was.state,
      stateReason: was.stateReason,
      merged: was.merged,
      closedAt: was.closedAt,
      reviewers: was.reviewers,
    },
    ctx.now,
  );
  return now;
}

/**
 * PATCH /items/:id: values, archived, a draft's own title and body; for githost's web, a move in the
 * same write (a board's drop), who its issue is assigned to, and `expect`. The answer says what it
 * changed, as it was.
 */
async function patchItem(
  ctx: ProjectContext,
  itemId: number,
  p: Projects.ItemPatch,
): Promise<Projects.ChangedItem> {
  const { readable } = await allowed(ctx, "write", ...askedOfItem(ctx, itemId));
  // Read after the wait, not before it: another write may have come meanwhile, and `expect` is for that.
  const found = ProjectsSql.selectItem(ctx.sql, itemId);
  let had = itemExpected(ctx, found, p.expect, readable);
  if (p.holds !== undefined) itemHolds(ctx, had, p.holds, readable);
  const fields = ProjectsSql.selectFields(ctx.sql);
  const values = [...p.values, ...p.named.map((n) => namedSetOf(fields, n))];
  const before = beforeOf(
    ctx,
    had,
    values.map((v) => v.fieldId),
  );
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  const sets = values.map((v) => {
    const field =
      byId.get(v.fieldId) ?? invalid(`no field ${String(v.fieldId)} here`);
    if (v.value === null) {
      if (!CUSTOM.has(field.dataType))
        invalid(`${field.name} comes from the issue itself: change it there`);
      return { fieldId: v.fieldId, stored: undefined };
    }
    return { fieldId: v.fieldId, stored: storedOf(ctx.sql, field, v.value) };
  });
  const drafted =
    had.content.type === "DraftIssue" ? had.content.draft : undefined;
  await requireNoKey(ctx, "this change", [
    ...sets.map((s) => ({
      where: `its ${byId.get(s.fieldId)?.name ?? "field"}`,
      now: wordsOf(s.stored),
      was: wordsIn(had, s.fieldId),
    })),
    { where: "its title", now: p.draft?.title, was: drafted?.title },
    { where: "its text", now: p.draft?.body, was: drafted?.body },
  ]);
  if (
    p.position !== null &&
    p.position.after !== null &&
    ProjectsSql.selectItem(ctx.sql, p.position.after) === undefined
  )
    invalid(`no item ${String(p.position.after)} here`);
  // Its Repo may refuse, so this comes before anything here is written.
  const people = Projects.contentFacts(had.content)?.assignees;
  if (p.assignees !== undefined)
    had = await assigned(ctx, had, readable, p.assignees);
  for (const s of sets)
    ProjectsSql.setValue(ctx.sql, itemId, s.fieldId, s.stored, ctx.now);
  if (p.archived !== null) {
    const tree: ProjectsSql.TreeChange[] = [];
    archiveByHand(ctx, had, p.archived, tree);
    ProjectsSql.addToTree(ctx.sql, tree);
  }
  if (p.draft !== null) {
    if (had.content.type !== "DraftIssue")
      invalid("only a draft's title and body are the Project's to change");
    else
      ProjectsSql.setDraft(
        ctx.sql,
        itemId,
        {
          ...had.content.draft,
          title:
            p.draft.title === null
              ? had.content.draft.title
              : checkTitle(p.draft.title),
          body:
            p.draft.body === null
              ? had.content.draft.body
              : checkBody(p.draft.body),
          assignees:
            p.draft.assignees === null
              ? had.content.draft.assignees
              : checkAssignees(p.draft.assignees),
        },
        ctx.now,
      );
  }
  if (p.position !== null) moveTo(ctx, itemId, p.position.after);
  ProjectsSql.touchItem(ctx.sql, itemId, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  if (p.archived !== null && p.archived !== (had.archivedAt !== null))
    await recount(ctx);
  let now = itemAfter(ctx, had, sets);
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  const reopen = p.reopen ?? null;
  let autoClose: Projects.AutoClose | null = null;
  let reopened: Projects.Reopened | null = null;
  if (
    reopen !== null ||
    (statusId !== undefined && sets.some((x) => x.fieldId === statusId))
  ) {
    const facts = Projects.contentFacts(had.content);
    if (facts !== undefined) {
      const status = statusIn(ctx, now.values);
      const told = await tellStatus(ctx, facts, itemId, status, {
        reopen,
        close:
          reopen === null &&
          status !== null &&
          status.optionId !== statusIn(ctx, had.values)?.optionId &&
          !facts.isPull &&
          facts.state === "open" &&
          status.optionId === autoCloseAt(ctx),
      });
      // An issue they can't read is hidden from them (seen), so nothing says it's one, or open.
      if (readable.has(facts.repoId)) ({ autoClose, reopened } = told);
      if (told.issue !== null) now = restated(ctx, now, told.issue);
    }
  }
  const item = seen(readable, now);
  return {
    ...framed(ctx, [item]),
    item,
    before:
      p.assignees === undefined ? before : { ...before, assignees: people },
    autoClose,
    reopened,
  };
}

/**
 * The item with its issue's state as this write just left it in its Repo. Its copy takes it at once, so
 * when the Repo tells it too (contentChanged) nothing has changed: no workflow answers the person's own
 * close or reopen with another Status, and the time Undo expects the item at still holds. Written
 * meanwhile, or gone, it's left for the Repo to tell.
 */
function restated(
  ctx: ProjectContext,
  now: Projects.ItemVal,
  issue: Projects.IssueState,
): Projects.ItemVal {
  const kept = ProjectsSql.selectItemRow(ctx.sql, now.itemId);
  if (kept?.content.type !== "Issue" || kept.updatedAt !== now.updatedAt)
    return now;
  const facts = { ...kept.content.facts, ...issue };
  ProjectsSql.setFacts(ctx.sql, now.itemId, facts, ctx.now);
  return { ...now, content: { type: "Issue", facts } };
}

/** The item's Status option now, by its id and name; null for none. */
function statusOf(ctx: ProjectContext, itemId: number): Projects.ItemStatus {
  return statusIn(ctx, ProjectsSql.selectItem(ctx.sql, itemId)?.values ?? []);
}

/** The Status option among `values`, by its id and name; null for none. */
function statusIn(
  ctx: ProjectContext,
  values: readonly Projects.ItemValue[],
): Projects.ItemStatus {
  const statusId = ProjectsSql.fieldNamed(ctx.sql, "Status");
  if (statusId === undefined) return null;
  const v = values.find((x) => x.fieldId === statusId);
  if (v?.kind !== "option") return null;
  const o = ProjectsSql.selectField(ctx.sql, statusId)?.options.find(
    (x) => x.id === v.optionId,
  );
  return o === undefined ? null : { optionId: o.id, name: o.name };
}

/** The Status option "Auto-close issue" closes an issue at; null when it's off or names none. */
function autoCloseAt(ctx: ProjectContext): string | null {
  const w = workflowsOf(ctx).find((x) => x.kind === "issue_auto_close");
  return w?.enabled === true ? w.optionId : null;
}

/**
 * An issue's Repo told its item's new Status, for the issue's `projectItems` (1), and, with `close`
 * or `reopen`, to close the issue or take that close back, as the person who set it: only a person's write asks (patchItem), never a
 * workflow's own Status, so closing and setting Done can't chase each other. If that call fails, the
 * write stands, and the Repo learns the Status at the issue's next change (contentChanged).
 */
async function tellStatus(
  ctx: ProjectContext,
  facts: Projects.ContentFacts,
  itemId: number,
  status: Projects.ItemStatus = statusOf(ctx, itemId),
  {
    close,
    reopen,
  }: { readonly close: boolean; readonly reopen: number | null } = {
    close: false,
    reopen: null,
  },
): Promise<Projects.StatusTold> {
  return ctx.ports
    .status(facts.repoId, facts.number, {
      projectId: projectOf(ctx).id,
      itemId,
      status,
      close,
      reopen,
    })
    .catch((error: unknown) => {
      console.error(
        failureLine(
          "project-items status failed; the Repo learns it at its next change",
          error,
        ),
      );
      return {
        autoClose: close ? "failed" : null,
        reopened: reopen === null ? null : "failed",
        issue: null,
      };
    });
}

/** tellStatus for many of one Repo's issues, in one call; failed, the write stands the same way. */
async function tellStatuses(
  ctx: ProjectContext,
  repoId: number,
  items: readonly Projects.StatusTell[],
): Promise<readonly Projects.StatusTold[]> {
  try {
    return (await ctx.ports.statuses(repoId, projectOf(ctx).id, items)).told;
  } catch (error) {
    console.error(
      failureLine(
        "project-items statuses failed; the Repo learns them at each issue's next change",
        error,
      ),
    );
    return items.map((t) => ({
      autoClose: t.close ? "failed" : null,
      reopened: t.reopen === null ? null : "failed",
      issue: null,
    }));
  }
}

/** updateProjectV2ItemPosition: after an item, or first for null. */
async function moveItem(
  ctx: ProjectContext,
  itemId: number,
  move: Projects.ItemMove,
): Promise<Projects.ChangedItem> {
  const { readable } = await allowed(ctx, "write", ...askedOfItem(ctx, itemId));
  // Read after the wait, not before it: another write may have come meanwhile, and `expect` is for that.
  const found = ProjectsSql.selectItem(ctx.sql, itemId);
  const had = itemExpected(ctx, found, move.expect, readable);
  const before = beforeOf(ctx, had, []);
  moveTo(ctx, itemId, move.after);
  ProjectsSql.touchItem(ctx.sql, itemId, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  const item = seen(readable, itemAfter(ctx, had, []));
  return {
    ...framed(ctx, [item]),
    item,
    before,
    autoClose: null,
    reopened: null,
  };
}

/**
 * deleteProjectV2Item. An issue's or pull request's Repo forgets the membership first. A
 * failure there doesn't stop the delete: the item goes all the same, and the Repo forgets it at the
 * issue's next change, when this Project answers 404 (contentChanged). It answers the item as it
 * was, as the caller may see it, so whoever deleted it can say what went without reading it first.
 */
async function deleteItem(
  ctx: ProjectContext,
  itemId: number,
): Promise<WithItem> {
  const { project, readable } = await allowed(
    ctx,
    "write",
    ...askedOfItem(ctx, itemId),
  );
  const was = withItem(ctx, itemId, readable).item;
  const content =
    ProjectsSql.selectItem(ctx.sql, itemId)?.content ?? notFound();
  const facts = Projects.contentFacts(content);
  if (facts !== undefined)
    await ctx.ports
      .leave(facts.repoId, facts.number, project.id)
      .catch((error: unknown) => {
        console.error(
          failureLine(
            "project-items leave failed; the Repo forgets it at its next change",
            error,
          ),
        );
      });
  if (!ProjectsSql.deleteItem(ctx.sql, itemId)) notFound();
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  await recount(ctx);
  return { ...framed(ctx), item: was };
}

// ---- views ----

/** Fields GitHub won't group by (docs.github.com/rest/projects/views). */
const UNGROUPABLE = new Set<Projects.FieldType>([
  "TITLE",
  "REVIEWERS",
  "LINKED_PULL_REQUESTS",
  "SUB_ISSUES_PROGRESS",
]);

/** What a new view of `layout` shows: GitHub's Title, Assignees and Status, and a board's Status columns. */
function viewDefaults(
  fields: readonly Projects.FieldVal[],
  layout: Projects.ViewLayout,
): Pick<
  Projects.ViewVal,
  | "layout"
  | "visibleFields"
  | "verticalGroupBy"
  | "sliceBy"
  | "fieldSums"
  | "roadmap"
  | "columns"
> {
  const named = (name: string) => fields.find((f) => f.name === name)?.fieldId;
  const status = named("Status");
  return {
    layout,
    visibleFields:
      layout === "roadmap"
        ? []
        : [named("Title"), named("Assignees"), status].filter(
            (id) => id !== undefined,
          ),
    verticalGroupBy: layout === "board" && status !== undefined ? [status] : [],
    sliceBy: null,
    fieldSums: Projects.SUMS_DEFAULT,
    roadmap: Projects.ROADMAP_DEFAULT,
    columns: Projects.COLUMNS_DEFAULT,
  };
}

function checkViewName(name: string): string {
  const n = name.trim();
  if (n === "") invalid("name can't be blank");
  if (n.length > Projects.MAX_VIEW_NAME)
    invalid(`name is longer than ${String(Projects.MAX_VIEW_NAME)} characters`);
  return n;
}

function checkFilter(filter: string | null): string | null {
  if (filter === null) return null;
  const f = filter.trim();
  if (f.length > Projects.MAX_FILTER)
    invalid(`filter is longer than ${String(Projects.MAX_FILTER)} characters`);
  return f === "" ? null : f;
}

/** The view's settings checked against the Project's fields: 422 naming what's wrong. */
function checkView(
  fields: readonly Projects.FieldVal[],
  v: Projects.ViewVal,
): Projects.ViewVal {
  const byId = new Map(fields.map((f) => [f.fieldId, f]));
  const field = (id: number, what: string): Projects.FieldVal =>
    byId.get(id) ?? invalid(`${what}: ${String(id)} isn't a field here`);
  for (const id of v.visibleFields) field(id, "visible_fields");
  if (new Set(v.visibleFields).size !== v.visibleFields.length)
    invalid("visible_fields names a field twice");
  for (const s of v.sortBy) field(s.fieldId, "sort_by");
  for (const [what, ids] of [
    ["group_by", v.groupBy],
    ["vertical_group_by", v.verticalGroupBy],
  ] as const) {
    if (ids.length > 1) invalid(`${what} takes at most one field`);
    for (const id of ids) {
      const f = field(id, what);
      if (UNGROUPABLE.has(f.dataType))
        invalid(`${what}: ${f.name} can't be grouped by`);
    }
  }
  for (const id of v.verticalGroupBy) {
    const f = field(id, "vertical_group_by");
    if (f.dataType !== "SINGLE_SELECT" && f.dataType !== "ITERATION")
      invalid(
        `vertical_group_by: a board's columns are a single select's or an iteration's, not ${f.name}`,
      );
  }
  const dated = (id: number | null, what: string): void => {
    if (id === null) return;
    const f = field(id, what);
    if (f.dataType !== "DATE" && f.dataType !== "ITERATION")
      invalid(`${what}: ${f.name} is no date or iteration field`);
  };
  dated(v.roadmap.startField, "roadmap.start_field");
  dated(v.roadmap.targetField, "roadmap.target_field");
  if (v.sliceBy !== null) {
    const f = field(v.sliceBy, "slice_by");
    if (UNGROUPABLE.has(f.dataType))
      invalid(`slice_by: ${f.name} can't slice a view`);
  }
  for (const id of v.fieldSums.fields) {
    const f = field(id, "field_sums");
    if (f.dataType !== "NUMBER")
      invalid(`field_sums: ${f.name} is no number field`);
  }
  const limits = Object.entries(v.columns.limits);
  if (
    limits.length > MAX_COLUMN_SETTINGS ||
    v.columns.hidden.length > MAX_COLUMN_SETTINGS
  )
    invalid(
      `columns: at most ${String(MAX_COLUMN_SETTINGS)} limits and hidden columns`,
    );
  for (const [, n] of limits)
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_COLUMN_LIMIT)
      invalid(`columns.limits: a limit is 1 to ${String(MAX_COLUMN_LIMIT)}`);
  if (v.roadmap.markers.length > MAX_MARKERS)
    invalid(`roadmap.markers: at most ${String(MAX_MARKERS)}`);
  const markerKeys = v.roadmap.markers.map((m) =>
    m.kind === "milestone" ? m.kind : m.kind + ":" + String(m.fieldId),
  );
  if (new Set(markerKeys).size !== markerKeys.length)
    invalid("roadmap.markers names a marker twice");
  for (const m of v.roadmap.markers)
    if (m.kind !== "milestone") {
      const f = field(m.fieldId, "roadmap.markers");
      if (f.dataType !== (m.kind === "date" ? "DATE" : "ITERATION"))
        invalid(`roadmap.markers: ${f.name} is no ${m.kind} field`);
    }
  return v;
}

/** The most markers a roadmap draws. */
const MAX_MARKERS = 10;
/** The most column limits, and hidden columns, a view keeps (a single select's options and "none"). */
const MAX_COLUMN_SETTINGS = 51;
const MAX_COLUMN_LIMIT = 1000;

async function views(ctx: ProjectContext): Promise<Projects.FramedViews> {
  await allowed(ctx, "read");
  return { ...framed(ctx), views: ProjectsSql.selectViews(ctx.sql) };
}

async function viewOne(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedView> {
  await allowed(ctx, "read");
  return {
    ...framed(ctx),
    view: ProjectsSql.selectView(ctx.sql, number) ?? notFound(),
  };
}

/** createProjectV2View; REST's POST …/views: a writer's. */
async function createView(
  ctx: ProjectContext,
  c: Projects.ViewCreate,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  if (ProjectsSql.countViews(ctx.sql) >= Projects.MAX_VIEWS)
    invalid(`a Project has at most ${String(Projects.MAX_VIEWS)} views`);
  if (c.layout === "roadmap" && c.visibleFields !== null)
    invalid("visible_fields is not applicable to roadmap layout views");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const defaults = viewDefaults(fields, c.layout);
  const caller = ctx.caller ?? notFound();
  const v = checkView(fields, {
    viewId: 0,
    number: 0,
    position: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    ...defaults,
    name: checkViewName(c.name),
    filter: checkFilter(c.filter),
    visibleFields: c.visibleFields ?? defaults.visibleFields,
    sortBy: c.sortBy,
    groupBy: c.groupBy,
    verticalGroupBy:
      c.verticalGroupBy.length > 0
        ? c.verticalGroupBy
        : defaults.verticalGroupBy,
    sliceBy: c.sliceBy,
    fieldSums: c.fieldSums ?? defaults.fieldSums,
    roadmap: c.roadmap ?? defaults.roadmap,
    columns: c.columns ?? defaults.columns,
    creator: caller,
  });
  const view = ProjectsSql.insertView(ctx.sql, v, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view };
}

/** updateProjectV2View, and githost's web's settings: a writer's. */
async function patchView(
  ctx: ProjectContext,
  number: number,
  p: Projects.ViewPatch,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  const layout = p.layout ?? had.layout;
  if (layout === "roadmap" && p.visibleFields !== null)
    invalid("visible_fields is not applicable to roadmap layout views");
  const fields = ProjectsSql.selectFields(ctx.sql);
  // A view made a board gets Status columns unless it has columns already, as GitHub's does.
  const columns =
    p.verticalGroupBy ??
    (layout === "board" && had.verticalGroupBy.length === 0
      ? viewDefaults(fields, "board").verticalGroupBy
      : had.verticalGroupBy);
  const v = checkView(fields, {
    ...had,
    name: p.name === null ? had.name : checkViewName(p.name),
    layout,
    filter: p.filter === null ? had.filter : checkFilter(p.filter),
    visibleFields: p.visibleFields ?? had.visibleFields,
    sortBy: p.sortBy ?? had.sortBy,
    groupBy: p.groupBy ?? had.groupBy,
    verticalGroupBy: columns,
    sliceBy: p.sliceBy === null ? had.sliceBy : p.sliceBy.field,
    fieldSums: p.fieldSums ?? had.fieldSums,
    roadmap: p.roadmap ?? had.roadmap,
    columns: p.columns ?? had.columns,
    updatedAt: ctx.now,
  });
  ProjectsSql.updateView(ctx.sql, v, ctx.now);
  if (p.after !== null) {
    const after = p.after.viewNumber;
    if (after === number) invalid("a view can't go after itself");
    if (after !== null && ProjectsSql.selectView(ctx.sql, after) === undefined)
      invalid(`after: ${String(after)} isn't a view here`);
    ProjectsSql.moveView(ctx.sql, number, after);
  }
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return {
    ...framed(ctx),
    view: p.after === null ? v : (ProjectsSql.selectView(ctx.sql, number) ?? v),
  };
}

/** Take away the retired agents' roles, each its own act by nobody, saying why. */
function sweepRetired(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  had: readonly Projects.Collaborator[],
  gone: Map<number, Gone>,
): void {
  for (const c of had) {
    const why = gone.get(c.person.id);
    if (why !== "retired" && why !== "left") continue;
    // Marked with the first of them, as the change that follows may be refused and tell nobody.
    ProjectsSql.setUnlisted(ctx.sql, ctx.now + relistIn(0));
    ProjectsAudit.act(
      ctx.storage,
      {
        actor: { by: null, through: null, login: null },
        ownerId: project.ownerId,
        now: ctx.now,
        from: {
          act: null,
          why: why === "left" ? "member-left" : "agent-retired",
        },
      },
      () => {
        ProjectsSql.setCollaborators(
          ctx.sql,
          [{ person: c.person, role: "none" }],
          ctx.now,
        );
      },
    );
    // Somebody who left can be given a role again, as anyone outside can.
    if (why === "left") gone.delete(c.person.id);
  }
}

/** One column's limit, and whether it's hidden, on a view: a writer's. */
async function patchColumn(
  ctx: ProjectContext,
  number: number,
  c: Projects.ColumnPatch,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  const limits = new Map(Object.entries(had.columns.limits));
  if (c.limit === null) limits.delete(c.key);
  else if (c.limit !== undefined) limits.set(c.key, c.limit);
  const hidden = new Set(had.columns.hidden);
  if (c.hidden === true) hidden.add(c.key);
  else if (c.hidden === false) hidden.delete(c.key);
  const v = checkView(ProjectsSql.selectFields(ctx.sql), {
    ...had,
    columns: { limits: Object.fromEntries(limits), hidden: [...hidden] },
    updatedAt: ctx.now,
  });
  ProjectsSql.updateView(ctx.sql, v, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view: v };
}

/** Why a collaborator's role gives nothing: an agent's end, or their leaving the organization or being blocked there. */
type Gone = "retired" | "revoked" | "left" | "blocked";

/**
 * Which of these people hold a role here that gives nothing: agents retired or revoked, as the directory has them
 * (one read, and none when no agent is among them), and whoever left the organization after they were given it, or
 * is blocked, as the owner's Tenant says (1). Asked before a change is written, so the answer can't fail after it.
 */
async function goneAmong(
  ctx: ProjectContext,
  people: readonly Projects.ProjectPerson[],
): Promise<Map<number, Gone>> {
  const agents = [
    ...new Set(people.filter((p) => p.type === "Bot").map((p) => p.id)),
  ];
  const ids = [...new Set(people.map((p) => p.id))];
  const [ended, agentsGone] = await Promise.all([
    ids.length === 0
      ? new Map<number, number>()
      : ctx.ports.rolesEnded(projectOf(ctx).ownerId, ids),
    agents.length === 0
      ? new Map<number, "retired" | "revoked">()
      : ctx.ports.agentsGone(agents),
  ]);
  const gone = new Map<number, Gone>();
  const given = ProjectsSql.selectRolesGiven(ctx.sql);
  for (const [id, at] of ended)
    if (at === Projects.ROLES_BLOCKED) gone.set(id, "blocked");
    else if ((given.get(id) ?? Infinity) <= at) gone.set(id, "left");
  for (const [id, how] of agentsGone) gone.set(id, how);
  return gone;
}

/** The collaborators there are to show: every one but those in `gone`. */
const collaboratorsBut = (
  ctx: ProjectContext,
  gone: ReadonlyMap<number, Gone>,
): Projects.Collaborator[] =>
  ProjectsSql.selectCollaborators(ctx.sql).filter(
    (c) => !gone.has(c.person.id),
  );

/**
 * The owner's Tenant told whose role by name `sets` changes, and what each held (1 call, none when nobody's does). It's
 * told before the change is written, and asks what they hold afterwards (rolesGiven), so nobody given a role is left
 * untold, and a change that's refused below tells nobody.
 */
async function sayChanging(
  ctx: ProjectContext,
  project: Projects.ProjectVal,
  sets: readonly Projects.CollaboratorSet[],
  had: readonly Projects.Collaborator[],
  gone: ReadonlyMap<number, Gone>,
): Promise<void> {
  if (ctx.caller === undefined) return;
  // A role that no longer counts is as good as none.
  const held = new Map(
    had.filter((c) => !gone.has(c.person.id)).map((c) => [c.person.id, c.role]),
  );
  const to = new Map(sets.map((s) => [s.person.id, s.role]));
  const were = [...to]
    .filter(([id, role]) => (held.get(id) ?? "none") !== role)
    .map(([accountId]) => ({ accountId, from: held.get(accountId) ?? null }));
  if (were.length > 0)
    await ctx.ports.rolesChanging(project.ownerId, {
      projectId: project.id,
      number: project.number,
      by: ctx.caller.id,
      were,
    });
}

/** GET /roles-given: what these accounts are given by name now, and what the Project gives besides. */
function rolesGiven(
  sql: SqlStorage,
  accountIds: readonly number[],
): Projects.RolesGiven {
  const project = ProjectsSql.selectProject(sql);
  if (project === undefined) return notFound();
  return {
    roles: ProjectsSql.selectRolesOf(sql, accountIds),
    base: project.ownerType === "Organization" ? project.baseRole : "none",
    public: project.public,
    teams: ProjectsSql.selectTeamCollaborators(sql),
  };
}

/**
 * updateProjectV2Collaborators: an admin's. Each set gives a person or an agent a role on this
 * Project, or takes it away ("none"); the answer is every collaborator after it.
 */
async function updateCollaborators(
  ctx: ProjectContext,
  sets: readonly Projects.CollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  const { project } = await allowed(ctx, "admin");
  const had = ProjectsSql.selectCollaborators(ctx.sql);
  // A retired or revoked agent is neither listed here nor given a role (githost#134). The cap already
  // left its role nothing (roleOf: its token gives no organization_projects). Retiring is never
  // undone, so a retired agent's role is deleted as the list next changes, and that stands even when
  // the change below is refused. A revoked one's is kept and only left out of the answer: restoring
  // the agent brings it back, and the directory can go on saying revoked for a while after a restore.
  // Somebody who left the organization since has their role deleted like a retired agent's; a blocked one's is kept,
  // and hidden, until they're unblocked. Every other answer leaves the gone out too (collaboratorsBut).
  const gone = await goneAmong(ctx, [
    ...had.map((c) => c.person),
    ...sets.map((x) => x.person),
  ]);
  for (const x of sets)
    if (
      x.role !== "none" &&
      gone.has(x.person.id) &&
      gone.get(x.person.id) !== "left"
    )
      invalid(
        // An admin of the Project needn't be an owner, and only owners see who is blocked.
        gone.get(x.person.id) === "blocked"
          ? `${x.person.login} can't be given a role here: an owner can say why`
          : `${x.person.login} is ${String(gone.get(x.person.id))}, so it can't be given a role`,
      );
  await alarmFirst(ctx);
  // Swept before the Tenant is told: a role given to one of the gone during that call is a new one, and stands.
  sweepRetired(ctx, project, had, gone);
  await sayChanging(
    ctx,
    project,
    sets,
    ProjectsSql.selectCollaborators(ctx.sql),
    gone,
  );
  // Counted before the change is written: a refusal leaves the collaborators as the sweep left them.
  const after = new Map(
    ProjectsSql.selectCollaborators(ctx.sql).map((c) => [c.person.id, c.role]),
  );
  for (const s of sets)
    if (s.role === "none") after.delete(s.person.id);
    else after.set(s.person.id, s.role);
  if (after.size > Projects.MAX_COLLABORATORS) {
    // Revoked agents and blocked people count, since a restore or an unblock brings them back: say so, as the
    // list doesn't show them.
    const unseen = [...after.keys()].filter((id) => gone.has(id)).length;
    invalid(
      `a Project has at most ${String(Projects.MAX_COLLABORATORS)} collaborators` +
        (unseen === 0
          ? ""
          : `, counting revoked agents and blocked people that keep their role (${String(unseen)} here)`),
    );
  }
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: projectOf(ctx).ownerId, now: ctx.now },
    () => {
      ProjectsSql.setCollaborators(ctx.sql, sets, ctx.now);
    },
  );
  await tellAll(ctx.sql, ctx.ports);
  return {
    ...framed(ctx),
    collaborators: collaboratorsBut(ctx, gone),
    teams: ProjectsSql.selectTeamCollaborators(ctx.sql),
  };
}

/** The person's own agents that this Project gives a role by name: the directory's to say (1), none when it names no agent. */
async function agentsHere(
  ctx: ProjectContext,
  personId: number,
): Promise<Projects.ProjectPerson[]> {
  const agents = ProjectsSql.selectCollaborators(ctx.sql)
    .map((c) => c.person)
    .filter((p) => p.type === "Bot");
  if (agents.length === 0) return [];
  const theirs = await ctx.ports.agentsOf(
    personId,
    agents.map((p) => p.id),
  );
  return agents.filter((p) => theirs.has(p.id));
}

/**
 * DELETE /collaborators/me: a person gives up the role they were given by name, whatever it is. What they hold as a member
 * or through a team stays, and so do the roles of their agents, unless `withAgents` gives those up too. 404 for
 * somebody who has none, who may not know there's a Project. Themselves, never a limited token (lib's actsAsPerson),
 * since only an admin can give it back. The Tenant and other owners (allowed's 4), then the directory's lists (1);
 * with agents, the directory for whose they are (1) and the Tenant, which tells each (1).
 */
async function leave(ctx: ProjectContext, withAgents: boolean): Promise<void> {
  const { project } = await allowed(ctx, "read");
  const { caller } = ctx;
  const mine = ProjectsSql.selectCollaborators(ctx.sql).find(
    (c) => c.person.id === caller?.id,
  );
  if (caller === undefined || mine === undefined) return notFound();
  if (!ctx.asPerson)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Leaving a Project is for a person signed in as themselves",
    });
  const agents = withAgents ? await agentsHere(ctx, caller.id) : [];
  const sets = [mine.person, ...agents].map((person) => ({
    person,
    role: "none" as const,
  }));
  await alarmFirst(ctx);
  // Each agent hears that its role went, as from any other change; its person did it, and is told nothing.
  if (agents.length > 0)
    await sayChanging(
      ctx,
      project,
      sets,
      ProjectsSql.selectCollaborators(ctx.sql),
      new Map(),
    );
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: project.ownerId, now: ctx.now },
    () => {
      ProjectsSql.setCollaborators(ctx.sql, sets, ctx.now);
    },
  );
  await tellAll(ctx.sql, ctx.ports);
}

/**
 * PUT /collaborators/teams: an admin's, on an organization's Project (422 else: a person has no
 * teams). Each set gives one of the organization's teams a role here, or takes it away ("none"); a
 * member of the team then holds at least that role, as a person. The web names the team from the
 * organization's own list, so an id that isn't one of its teams is one nobody is in, and grants
 * nothing. The answer is every collaborator and team after it. The Tenant (1), the directory for its
 * agents (1), then the directory's copy for the team's page (1).
 */
async function updateTeamCollaborators(
  ctx: ProjectContext,
  sets: readonly Projects.TeamCollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  const { project } = await allowed(ctx, "admin");
  if (project.ownerType !== "Organization")
    invalid("only an organization's Project gives its teams a role");
  const after = new Map(
    ProjectsSql.selectTeamCollaborators(ctx.sql).map((t) => [t.teamId, t.role]),
  );
  for (const x of sets)
    if (x.role === "none") after.delete(x.teamId);
    else after.set(x.teamId, x.role);
  if (after.size > Projects.MAX_TEAM_COLLABORATORS)
    invalid(
      `a Project gives at most ${String(Projects.MAX_TEAM_COLLABORATORS)} teams a role`,
    );
  const gone = await goneAmong(
    ctx,
    ProjectsSql.selectCollaborators(ctx.sql).map((c) => c.person),
  );
  await alarmFirst(ctx);
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: project.ownerId, now: ctx.now },
    () => {
      ProjectsSql.setTeamCollaborators(ctx.sql, sets, ctx.now);
    },
  );
  const teams = ProjectsSql.selectTeamCollaborators(ctx.sql);
  await tellAll(ctx.sql, ctx.ports);
  return {
    ...framed(ctx),
    collaborators: collaboratorsBut(ctx, gone),
    teams,
  };
}

/** GET /access: an admin's, as GitHub's Manage access is. The Tenant (1), and the directory for its agents (1). */
async function access(ctx: ProjectContext): Promise<Projects.FramedAccess> {
  const { role } = await allowed(ctx, "admin");
  const gone = await goneAmong(
    ctx,
    ProjectsSql.selectCollaborators(ctx.sql).map((c) => c.person),
  );
  return {
    ...framed(ctx),
    role,
    collaborators: collaboratorsBut(ctx, gone),
    teams: ProjectsSql.selectTeamCollaborators(ctx.sql),
  };
}

/**
 * GET /assignable: a writer's, whom its drafts may be assigned to (Projects.AssignableAnswer). The
 * Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).
 */
async function assignable(
  ctx: ProjectContext,
): Promise<Projects.AssignableAnswer> {
  const { project } = await allowed(ctx, "write");
  const ids = ProjectsSql.selectCollaborators(ctx.sql).map((c) => c.person.id);
  return {
    ownerId: project.ownerId,
    ownerType: project.ownerType,
    ids: project.ownerType === "User" ? [project.ownerId, ...ids] : ids,
  };
}

/**
 * PUT /base-role: an admin's, on an organization's Project (422 else: a person has no members).
 * What every member may do here; a collaborator's own role holds when it's higher. The Tenant
 * (1), the directory for its agents (1), then the directory's lists, which show a member the Project by it (1).
 */
async function setBaseRole(
  ctx: ProjectContext,
  base: Projects.ProjectRole | "none",
): Promise<Projects.BaseRoleSet> {
  const { project, role } = await allowed(ctx, "admin");
  if (project.ownerType !== "Organization")
    invalid("only an organization's Project has a base role");
  const gone = await goneAmong(
    ctx,
    ProjectsSql.selectCollaborators(ctx.sql).map((c) => c.person),
  );
  await alarmFirst(ctx);
  ProjectsAudit.act(
    ctx.storage,
    { actor: ctx.actor, ownerId: project.ownerId, now: ctx.now },
    () => {
      ProjectsSql.setBaseRole(ctx.sql, base, ctx.now);
    },
  );
  const listed = await tellAll(ctx.sql, ctx.ports);
  return {
    ...framed(ctx),
    listed,
    role,
    collaborators: collaboratorsBut(ctx, gone),
    teams: ProjectsSql.selectTeamCollaborators(ctx.sql),
  };
}

/** deleteProjectV2View: a writer's; the view as it was. A Project keeps at least one. */
async function deleteView(
  ctx: ProjectContext,
  number: number,
): Promise<Projects.FramedView> {
  await allowed(ctx, "write");
  const had = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  if (ProjectsSql.countViews(ctx.sql) <= 1)
    invalid("a Project keeps at least one view");
  ProjectsSql.deleteView(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return { ...framed(ctx), view: had };
}

/**
 * The open items with their values, from the copy the object keeps (selectLiveItems), for a read
 * that filters, groups, sorts by a field or sums; 422 past Projects.MAX_COPIED_ITEMS, saying so.
 */
function copied(ctx: ProjectContext): Projects.ItemVal[] {
  const open = ProjectsSql.countOpenItems(ctx.sql);
  if (open > Projects.MAX_COPIED_ITEMS) invalid(Projects.tooLarge(open));
  return ProjectsSql.selectLiveItems(ctx.sql);
}

/**
 * Whether a table read is in the Project's own order and nothing more: no filter, sort, grouping,
 * slice or summed field, saved or asked (Count only shows the counts the page already has). Its page is then read down items_open, not cut from the copy.
 */
function inOrderOnly(view: Projects.ViewVal, q: Projects.GridQuery): boolean {
  const sums = q.fieldSums ?? view.fieldSums;
  return (
    (q.layout ?? view.layout) === "table" &&
    (q.filter ?? view.filter ?? "").trim() === "" &&
    (q.sortBy ?? view.sortBy).length === 0 &&
    (q.groupBy ?? view.groupBy).length === 0 &&
    (q.sliceBy === null ? view.sliceBy : q.sliceBy.field) === null &&
    sums.fields.length === 0
  );
}

/**
 * A table in the Project's order: one page of open items down items_open (its cell's `after` a
 * keyset cursor), drawn by the grid as it draws any table, with the count kept on the Project's
 * row. Rows: the page and its values, whatever the Project's size.
 */
async function gridInOrder(
  ctx: ProjectContext,
  view: Projects.ViewVal,
  views: readonly Projects.ViewVal[],
  query: Projects.GridQuery,
): Promise<Projects.Grid> {
  const after = "cell" in query.page ? query.page.cell.after : null;
  const got = ProjectsSql.selectItems(ctx.sql, {
    archived: "no",
    first: Math.max(1, Math.min(Projects.MAX_PER_CELL, query.perCell)),
    after: after === null ? undefined : parseCursor(after),
  });
  const { project, role, readable } = await allowed(
    ctx,
    "read",
    reposOf(got.items),
    "read",
    peopleOf(got.items, [view.filter]),
  );
  const items = got.items.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [view.filter]);
  const drawn = ProjectsGrid.grid({
    project,
    fields,
    view,
    // The grid pages its one cell itself: this is that page, so it's asked from the start.
    query: { ...query, page: { groups: { after: null } } },
    items,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
    role,
    views,
  });
  const last = got.items.at(-1);
  const cellAfter = got.more && last !== undefined ? cursorOf(last) : null;
  return {
    ...drawn,
    total: got.total,
    columns: drawn.columns.map((c) => ({ ...c, count: got.total })),
    groups: drawn.groups.map((g) => ({
      ...g,
      count: got.total,
      cells: g.cells.map((c) => ({ ...c, count: got.total, after: cellAfter })),
    })),
  };
}

/**
 * The field whose columns a board's read can page down on their own (open_values): a board by one
 * single select or iteration, in the Project's order, with no filter, rows, slice or sums, its
 * columns filled. Undefined for any other, which the copy answers.
 */
function pagedColumns(
  ctx: ProjectContext,
  view: Projects.ViewVal,
  q: Projects.GridQuery,
): Projects.FieldVal | undefined {
  const fields = ProjectsSql.selectFields(ctx.sql);
  const applied = ProjectsGrid.appliedOf(view, q, fields);
  const sums = q.fieldSums ?? view.fieldSums;
  const [by, second] = applied.verticalGroupBy;
  if (
    applied.layout !== "board" ||
    (applied.filter ?? "").trim() !== "" ||
    applied.sortBy.length > 0 ||
    applied.groupBy.length > 0 ||
    second !== undefined ||
    (q.sliceBy === null ? view.sliceBy : q.sliceBy.field) !== null ||
    sums.fields.length > 0 ||
    // A cursor the copy gave counts from the column's start: the copy goes on from it.
    ("cell" in q.page && Projects.parseItemCursor(q.page.cell.after) === null)
  )
    return undefined;
  const field = fields.find((f) => f.fieldId === by);
  return field !== undefined &&
    (field.dataType === "SINGLE_SELECT" || field.dataType === "ITERATION") &&
    ProjectsSql.openValuesFilled(ctx.sql, field.fieldId)
    ? field
    : undefined;
}

/**
 * The columns a board draws cards in, at most MAX_DRAWN_COLUMNS of `columns`: "No <field>", then
 * the options in order, or the iterations running or to come, the soonest first, then those over,
 * the latest first. `by` names every one of them (fieldsNaming).
 */
function drawnFirst(
  by: Projects.FieldVal,
  columns: readonly string[],
  now: number,
): string[] {
  const its = by.iteration?.iterations ?? [];
  const over = (it: Projects.FieldIteration): boolean =>
    Date.parse(it.startDate + "T00:00:00Z") + it.duration * 86_400_000 <= now;
  const held = new Set(columns);
  return [
    "",
    ...by.options.map((o) => o.id),
    ...its.filter((it) => !over(it)).map((it) => it.id),
    ...its
      .filter(over)
      .reverse()
      .map((it) => it.id),
  ]
    .filter((value) => held.has(value))
    .slice(0, Projects.MAX_DRAWN_COLUMNS);
}

/**
 * A board in the Project's order: a page of each column (or of the one asked for) read down
 * open_values, drawn by the grid as it draws any board, with the counts kept beside them. Undefined
 * when the Project holds an item the caller can't read: redacted, it shows under "No <field>"
 * (seen), so neither these columns nor their counts are what the caller may know. Nothing here
 * awaits, so what the caller reads is checked on the very items counted and drawn.
 */
async function boardInOrder(
  ctx: ProjectContext,
  repos: readonly number[],
  number: number,
  query: Projects.GridQuery,
): Promise<{
  readonly access: Access;
  readonly board: Projects.Grid | undefined;
}> {
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number);
  const by = view === undefined ? undefined : pagedColumns(ctx, view, query);
  if (view === undefined || by === undefined)
    return { access: await allowed(ctx, "read", repos), board: undefined };
  const cell = "cell" in query.page ? query.page.cell : null;
  const hidden = new Set(view.columns.hidden);
  const keyOf = (value: string) => (value === "" ? ProjectsGrid.NONE : value);
  const columns = ProjectsSql.openColumns(ctx.sql, by.fieldId);
  // An older iteration is a column because an item has it, whether or not its cards are drawn.
  const named = ProjectsSql.fieldsNaming(
    ctx.sql,
    ProjectsSql.selectFields(ctx.sql),
    [],
    {
      fieldId: by.fieldId,
      ids: [...columns.keys()].filter((value) => value !== ""),
    },
  );
  const shown = [...columns.keys()].filter((value) =>
    cell === null ? !hidden.has(keyOf(value)) : keyOf(value) === cell.column,
  );
  const drawnColumns = new Map(
    drawnFirst(
      named.find((f) => f.fieldId === by.fieldId) ?? by,
      shown,
      ctx.now,
    ).flatMap((value) => {
      const c = columns.get(value);
      return c === undefined ? [] : [[value, c] as const];
    }),
  );
  const pages = new Map(
    [
      ...ProjectsSql.selectOpenPages(
        ctx.sql,
        by.fieldId,
        drawnColumns,
        Math.max(1, Math.min(Projects.MAX_PER_CELL, query.perCell)),
        cell === null
          ? undefined
          : (Projects.parseItemCursor(cell.after) ?? undefined),
      ),
    ].map(([value, page]) => [keyOf(value), page]),
  );
  const counts = new Map(
    [...columns].map(([value, c]) => [keyOf(value), c.count]),
  );
  const paged = [...pages.values()]
    .flatMap((c) => c.items)
    .sort((a, b) =>
      a.position === b.position ? a.itemId - b.itemId : a.position - b.position,
    );
  // Asked once the cards are known, so the same call names their people as they are now.
  const access = await allowed(ctx, "read", repos, "read", peopleOf(paged));
  const { project, role, readable } = access;
  // Asked again: an item may have come from another repository since the caller's reach was asked.
  if (!ProjectsSql.selectRepos(ctx.sql).every((id) => readable.has(id)))
    return { access, board: undefined };
  const items = paged.map((i) => seen(readable, i));
  const fields = ProjectsSql.fieldsNaming(ctx.sql, named, items);
  checkView(fields, {
    ...view,
    verticalGroupBy: query.verticalGroupBy ?? view.verticalGroupBy,
  });
  const drawn = ProjectsGrid.grid({
    project,
    fields,
    view,
    // Each cell holds its page already, so every one is asked from its start.
    query: { ...query, page: { groups: { after: null } } },
    items,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
    role,
    views,
  });
  const total = ProjectsSql.countOpenItems(ctx.sql);
  const afterOf = (key: string): string | null => {
    const page = pages.get(key);
    const last = page?.items.at(-1);
    // Counted, its cards not drawn: they're all after this.
    if (page === undefined)
      return counts.has(key) ? Projects.START_CURSOR : null;
    return page.more && last !== undefined ? cursorOf(last) : null;
  };
  const groups = drawn.groups.map((g) => ({
    ...g,
    count: total,
    cells: g.cells.map((c) => ({
      ...c,
      count: counts.get(c.column) ?? 0,
      after: afterOf(c.column),
    })),
  }));
  const board: Projects.Grid = {
    ...drawn,
    total,
    columns: drawn.columns.map((c) => ({
      ...c,
      count: counts.get(c.key) ?? 0,
    })),
    // "Load more": the one cell asked for, or no group when there's none, as the grid answers it.
    groups:
      cell === null
        ? groups
        : groups.flatMap((g) => {
            const cells = g.cells.filter((c) => c.column === cell.column);
            return g.key === cell.group && cells.length > 0
              ? [{ ...g, cells }]
              : [];
          }),
  };
  return { access, board };
}

/**
 * A board's or a table's one read (projects-grid.ts): the view, the caller's unsaved overrides, its
 * items filtered, grouped, sorted and paged in this object. The Tenant (1), whatever the items.
 */
async function grid(
  ctx: ProjectContext,
  number: number,
  query: Projects.GridQuery,
): Promise<Projects.Grid> {
  // What the caller may read, when a board's columns asked it first: asked once.
  let access: Access | undefined;
  {
    const views = ProjectsSql.selectViews(ctx.sql);
    const view = views.find((v) => v.number === number);
    if (view !== undefined && inOrderOnly(view, query))
      return gridInOrder(ctx, view, views, query);
    if (view !== undefined && pagedColumns(ctx, view, query) !== undefined) {
      const repos = ProjectsSql.selectRepos(ctx.sql);
      if (repos.length <= Projects.MAX_STANDING_REPOS) {
        const paged = await boardInOrder(ctx, repos, number, query);
        if (paged.board !== undefined) return paged.board;
        access = paged.access;
      }
    }
  }
  const live = copied(ctx);
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number) ?? notFound();
  const { project, role, readable } =
    access ??
    (await allowed(
      ctx,
      "read",
      reposOf(live),
      "read",
      peopleOf(live, [query.filter ?? view.filter]),
    ));
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [query.filter ?? view.filter]);
  // Overrides are checked as a saved view's would be: a field here, groupable, one at most.
  checkView(fields, {
    ...view,
    sortBy: query.sortBy ?? view.sortBy,
    groupBy: query.groupBy ?? view.groupBy,
    verticalGroupBy: query.verticalGroupBy ?? view.verticalGroupBy,
  });
  return ProjectsGrid.grid({
    project,
    fields,
    view,
    query,
    items,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
    role,
    views,
  });
}

/**
 * GitHub's "Export view data": every item the view shows under the query's filter, sort and slice,
 * in one group and one cell, each row with the visible fields' values, read in one call whatever the
 * items (≤ MAX_ITEMS). The fast paths of grid aren't taken: each reads a page, and this is the whole.
 * The Tenant (1), and for items from other owners the directory (1) and two more owners' Tenants (2).
 */
async function exportView(
  ctx: ProjectContext,
  number: number,
  query: Projects.GridQuery,
): Promise<Projects.Grid> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number) ?? notFound();
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [query.filter ?? view.filter]);
  checkView(fields, { ...view, sortBy: query.sortBy ?? view.sortBy });
  return ProjectsGrid.grid({
    project,
    fields,
    view,
    query: {
      ...query,
      layout: "table",
      groupBy: [],
      verticalGroupBy: [],
      page: { groups: { after: null } },
    },
    items,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
    role,
    views,
    whole: true,
  });
}

/**
 * A roadmap's one read (projects-grid.ts roadmap): the grid's, one column, with bars, spans, marker
 * dates, iterations and milestones. The Tenant (1), whatever the items.
 */
async function roadmap(
  ctx: ProjectContext,
  number: number,
  query: Projects.RoadmapQuery,
): Promise<Projects.Roadmap> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(ctx, "read", reposOf(live));
  const views = ProjectsSql.selectViews(ctx.sql);
  const view = views.find((v) => v.number === number) ?? notFound();
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [query.filter ?? view.filter]);
  // Overrides are checked as a saved view's would be: start and target date or iteration fields.
  checkView(fields, {
    ...view,
    sortBy: query.sortBy ?? view.sortBy,
    groupBy: query.groupBy ?? view.groupBy,
    verticalGroupBy: [],
    roadmap: {
      ...view.roadmap,
      startField: query.startField ?? view.roadmap.startField,
      targetField: query.targetField ?? view.roadmap.targetField,
      markers: query.markers ?? view.roadmap.markers,
    },
  });
  return ProjectsGrid.roadmap({
    project,
    fields,
    view,
    query,
    items,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
    role,
    views,
  });
}

/**
 * A view page's one read (roadmap-ux): the roadmap when the applied layout (the query's, else the
 * view's) is a roadmap, else the grid, so the web needn't know the saved layout before it reads.
 * The Tenant (1), as either.
 */
async function page(
  ctx: ProjectContext,
  number: number,
  query: Projects.RoadmapQuery,
): Promise<Projects.ViewPage> {
  const view = ProjectsSql.selectView(ctx.sql, number) ?? notFound();
  return (query.layout ?? view.layout) === "roadmap"
    ? {
        kind: "roadmap",
        roadmap: await roadmap(ctx, number, {
          ...query,
          verticalGroupBy: null,
        }),
      }
    : { kind: "grid", grid: await grid(ctx, number, query) };
}

/**
 * GitHub's view items (GET …/views/{n}/items): the view's filter, in its order, a page. A view with
 * no sort is in the Project's own order: its page is read down items_position, a page's rows and their
 * values, with a cursor on (position, id). With a filter, those rows are the ones looked at, and the
 * page holds those that match: it may hold fewer than `first`, even none, with a cursor to go on from,
 * and `counted` is false, since what matches past it isn't known. So a page reads no more than an
 * unfiltered one, however large the Project (githost#715). A sorted view is cut from the open items
 * the object keeps (selectLiveItems), read whole on the first such read of a wake: a stored order
 * would cost more than it saves (githost#715). A whole one answers once every owner has (stillChecking).
 */
async function viewItems(
  ctx: ProjectContext,
  number: number,
  q: Projects.ViewItemsQuery,
): Promise<Projects.FramedViewItems> {
  const views = ProjectsSql.selectViews(ctx.sql);
  const view =
    (number === 0 ? views[0] : views.find((v) => v.number === number)) ??
    notFound();
  if (view.sortBy.length === 0) {
    const filtered = (view.filter ?? "").trim() !== "";
    const got = ProjectsSql.selectItems(ctx.sql, {
      archived: "no",
      first: q.first,
      after: q.after === null ? undefined : parseCursor(q.after),
    });
    const asked = q.texts ? Projects.withinTextRepos(got.items) : got.items;
    const { project, readable } = await allowed(
      ctx,
      "read",
      reposOf(asked),
      q.whole ? "inOrder" : "read",
      peopleOf(asked, [view.filter]),
    );
    const kept = q.whole ? beforeUnasked(readable, asked) : asked;
    const more = got.more || kept.length < got.items.length;
    const looked = kept.map((i) => seen(readable, i));
    const fields = fieldsWith(ctx.sql, looked, [view.filter]);
    // Redacted before filtering, so a filter can't find what the caller can't read.
    const rows = filtered
      ? looked.filter(
          ProjectsFilter.compile(view.filter, {
            fields,
            callerLogin: ctx.caller?.login,
            zone: ctx.zone,
            people: readable.logins,
            now: ctx.now,
          }).match,
        )
      : looked;
    // The cursor goes on from the last item looked at, matched or not.
    const last = kept.at(-1);
    return {
      project,
      fields,
      page: {
        rows,
        total: got.total,
        after: more && last !== undefined ? cursorOf(last) : null,
      },
      unasked: kept.some((i) => isUnasked(readable, i)),
      counted: !filtered,
      view,
      views,
    };
  }
  const place = Projects.parseCheckCursor(q.after);
  const live = copied(ctx);
  const repos = reposOf(live);
  const { project, role, readable } = await allowed(
    ctx,
    "read",
    repos,
    q.whole ? "whole" : "read",
    peopleOf(live, [view.filter]),
  );
  if (q.whole) {
    const after = stillChecking(readable, repos, place);
    if (after !== undefined)
      return {
        project,
        fields: fieldsWith(ctx.sql, [], [view.filter]),
        page: { rows: [], total: 0, after },
        unasked: true,
        counted: true,
        view,
        views,
      };
  }
  // Redacted before filtering, so a filter can't find what the caller can't read.
  const items = live.map((i) => seen(readable, i));
  const fields = fieldsWith(ctx.sql, items, [view.filter]);
  const got = ProjectsGrid.viewItems(
    {
      project,
      fields,
      view,
      items,
      callerLogin: ctx.caller?.login,
      zone: ctx.zone,
      people: readable.logins,
      now: ctx.now,
      role,
      views,
    },
    { ...q, after: place.after },
  );
  return {
    project,
    fields,
    page: { rows: got.items, total: got.total, after: got.after },
    // Judged by the Project's repositories, not by what matched.
    unasked: (readable.unasked?.size ?? 0) > 0,
    counted: true,
    view,
    views,
  };
}

// ---- insights ----

/** The chart a Project shows before any of a field is saved: its items by Status, a column each. */
function defaultChart(
  fields: readonly Projects.FieldVal[],
): Projects.FieldChart & Projects.ChartNamed {
  const status = fields.find(
    (f) => f.name === "Status" && f.dataType === "SINGLE_SELECT",
  );
  return {
    kind: "field",
    number: 0,
    name: "Status",
    layout: "column",
    xField:
      (status ?? fields.find((f) => !UNGROUPABLE.has(f.dataType)))?.fieldId ??
      0,
    groupField: null,
    sumField: null,
    measure: "sum",
    filter: null,
  };
}

/** The chart over time every Project has, saved or not (GitHub's default). */
const BURN_UP: Projects.TimeChart & Projects.ChartNamed = {
  kind: "time",
  number: 0,
  name: "Burn up",
  range: "2w",
  from: null,
  to: null,
  sumField: null,
  filter: null,
};

/** A saved chart as read: a field since deleted falls back (X to the default's, the rest to none). */
function resolveChart(
  fields: readonly Projects.FieldVal[],
  c: Projects.ChartVal,
): Projects.ChartVal {
  const has = (id: number | null): boolean =>
    id !== null && fields.some((f) => f.fieldId === id);
  const sumField = has(c.sumField) ? c.sumField : null;
  if (c.kind === "time") return { ...c, sumField };
  return {
    ...c,
    xField: has(c.xField) ? c.xField : defaultChart(fields).xField,
    groupField: has(c.groupField) ? c.groupField : null,
    sumField,
  };
}

/** 422 unless X and the grouping are groupable fields here (not the same one) and the sum a number field. */
function checkDrawn(
  fields: readonly Projects.FieldVal[],
  c: Projects.ChartDrawn,
): void {
  const groupable = (id: number, what: string): void => {
    const f = fields.find((x) => x.fieldId === id);
    if (f === undefined) invalid(`${what} is not a field of this Project`);
    else if (UNGROUPABLE.has(f.dataType))
      invalid(`a chart can't put ${f.name} on ${what}`);
  };
  if (c.kind === "field") {
    groupable(c.xField, "the X axis");
    if (c.groupField !== null) {
      groupable(c.groupField, "its grouping");
      if (c.groupField === c.xField)
        invalid("a chart groups by a field other than its X axis");
    }
  }
  if (c.sumField !== null) {
    const f = fields.find((x) => x.fieldId === c.sumField);
    if (f?.dataType !== "NUMBER") invalid("a chart sums a number field");
  }
}

/** A chart to save: what it draws checked, and its name given and trimmed. */
function checkChart(
  fields: readonly Projects.FieldVal[],
  c: Projects.ChartSave,
): Projects.ChartSave {
  checkDrawn(fields, c);
  if (c.name.trim() === "") invalid("a chart has a name");
  if (c.name.length > Projects.MAX_VIEW_NAME)
    invalid("the chart's name is too long");
  return { ...c, name: c.name.trim() };
}

/**
 * GitHub's Insights (current charts): one chart drawn from this object's items (the saved chart
 * `q.chart`, the default when none is saved, the query's unsaved changes applied), and every saved
 * chart for the list. A saved one over time is the burn-up's to draw. Redacted before filtering, as a view's read is. The Tenant (1), whatever the items.
 */
async function insights(
  ctx: ProjectContext,
  q: Projects.InsightsQuery,
): Promise<Projects.Insights | Projects.Burnup> {
  const asked = ProjectsSql.selectCharts(ctx.sql).find(
    (c) => c.number === q.chart,
  );
  if (asked?.kind === "time" && q.xField === null)
    return burnup(ctx, {
      chart: asked.number,
      range: null,
      from: null,
      to: null,
      sumField: q.sumField,
      filter: q.filter,
      zone: q.zone,
    });
  const live = copied(ctx);
  const { project, role, readable } = await allowed(
    ctx,
    "read",
    reposOf(live),
    "read",
    peopleOf(live, chartFilters(ctx, q.filter)),
  );
  // One the caller can't read has no values to them: counted, it would stand under "No Status".
  const items = live
    .map((i) => seen(readable, i))
    .filter((i) => i.content.type !== "Redacted");
  const named = fieldsWith(ctx.sql, items);
  const charts = ProjectsSql.selectCharts(ctx.sql).map((c) =>
    resolveChart(named, c),
  );
  const ofField = charts.filter((c) => c.kind === "field");
  const saved =
    q.chart === null
      ? (ofField[0] ?? defaultChart(named))
      : (charts.find((c) => c.number === q.chart) ?? notFound());
  // One over time with a field put on its X axis is a column chart of the same items.
  const base: Projects.FieldChart & Projects.ChartNamed =
    saved.kind === "field"
      ? saved
      : {
          ...defaultChart(named),
          number: saved.number,
          name: saved.name,
          sumField: saved.sumField,
          filter: saved.filter,
        };
  const drawn: Projects.FieldChart & Projects.ChartNamed = {
    ...base,
    layout: q.layout ?? base.layout,
    xField: q.xField ?? base.xField,
    groupField: q.groupField === null ? base.groupField : q.groupField.field,
    sumField: q.sumField === null ? base.sumField : q.sumField.field,
    measure: q.measure ?? base.measure,
    filter: q.filter === null ? base.filter : q.filter === "" ? null : q.filter,
  };
  // With the iterations the drawn filter names by title (an older sprint's).
  const fields = ProjectsSql.fieldsTitled(ctx.sql, named, [drawn.filter]);
  checkDrawn(fields, drawn);
  return {
    project,
    fields,
    role,
    charts,
    chart: drawn,
    ...ProjectsGrid.chart({
      fields,
      chart: drawn,
      items,
      callerLogin: ctx.caller?.login,
      zone: ctx.zone,
      people: readable.logins,
      now: ctx.now,
    }),
    unread: live.length - items.length,
  };
}

/**
 * GitHub's burn-up, or a saved chart over time: the filter's items open, completed, not planned and closed over the range, as
 * projects-burnup.ts walks them back. Redacted before filtering, as insights() is. Rows read: the copy
 * of the open items (MAX_COPIED_ITEMS at most), and the changes in range, MAX_STATE_ROWS at most down
 * item_states_at. The Tenant (1), whatever the items.
 */
/** The filters a chart read may draw by: the query's, and every saved chart's, whose logins it names. */
function chartFilters(
  ctx: ProjectContext,
  filter: string | null,
): (string | null)[] {
  return [filter, ...ProjectsSql.selectCharts(ctx.sql).map((c) => c.filter)];
}

async function burnup(
  ctx: ProjectContext,
  q: Projects.BurnupQuery,
): Promise<Projects.Burnup> {
  const live = copied(ctx);
  const { project, role, readable } = await allowed(
    ctx,
    "read",
    reposOf(live),
    "read",
    peopleOf(live, chartFilters(ctx, q.filter)),
  );
  const readableItems = live
    .map((i) => seen(readable, i))
    .filter((i) => i.content.type !== "Redacted");
  const named = fieldsWith(ctx.sql, readableItems);
  const charts = ProjectsSql.selectCharts(ctx.sql).map((c) =>
    resolveChart(named, c),
  );
  const saved =
    q.chart === null
      ? BURN_UP
      : (charts.find((c) => c.number === q.chart) ?? notFound());
  // One of a field with Time put on its X axis is a burn-up of the same items.
  const base: Projects.TimeChart & Projects.ChartNamed =
    saved.kind === "time"
      ? saved
      : {
          ...BURN_UP,
          number: saved.number,
          name: saved.name,
          sumField: saved.sumField,
          filter: saved.filter,
        };
  const chart: Projects.TimeChart & Projects.ChartNamed = {
    ...base,
    ...(q.range === null ? {} : { range: q.range, from: q.from, to: q.to }),
    sumField: q.sumField === null ? base.sumField : q.sumField.field,
    filter: q.filter === null ? base.filter : q.filter === "" ? null : q.filter,
  };
  const fields = ProjectsSql.fieldsTitled(ctx.sql, named, [chart.filter]);
  checkDrawn(fields, chart);
  const { match, errors } = ProjectsFilter.compile(chart.filter ?? "", {
    fields,
    callerLogin: ctx.caller?.login,
    zone: ctx.zone,
    people: readable.logins,
    now: ctx.now,
  });
  const items = readableItems.filter(match);
  const { since, from: asked, to } = ProjectsBurnup.askedSpan(chart, ctx.now);
  // A chart of every item, counted, read by someone who reads them all, is what the log keeps: from
  // where it begins, every day is exact, and the walk reads only the changes from before it.
  const countedFrom = ProjectsSql.logFrom(ctx.sql);
  const logFrom =
    (chart.filter ?? "").trim() === "" &&
    chart.sumField === null &&
    readableItems.length === live.length
      ? countedFrom
      : undefined;
  const states =
    logFrom === undefined
      ? ProjectsSql.selectStates(ctx.sql, since, Projects.MAX_STATE_ROWS)
      : ProjectsSql.selectStatesBefore(
          ctx.sql,
          since,
          logFrom,
          Projects.MAX_STATE_ROWS,
        );
  const full = states.length >= Projects.MAX_STATE_ROWS;
  // Days before the first item have nothing to draw, so a range that reads every change starts there.
  // With more changes than it reads, that day is known only if each item's add was among them.
  const begins =
    since > 0 || (full && !ProjectsBurnup.addsRead(items, states))
      ? asked
      : Math.min(
          Math.max(asked, ProjectsBurnup.firstAdd(items, states, ctx.now)),
          to,
        );
  // Past the most read, the chart starts at the oldest change read: before it, a state is a guess.
  const oldest = full ? (states[states.length - 1]?.at ?? null) : null;
  const cut = oldest !== null && oldest > begins ? oldest : null;
  const from = cut ?? begins;
  // A custom range may end before the oldest change read: nothing in it is known.
  const unknown = from > to;
  const zone = q.zone ?? "UTC";
  const drawn =
    logFrom === undefined
      ? ProjectsBurnup.burnupPoints({
          items,
          amountOf: ProjectsGrid.amounts(chart.sumField),
          states,
          from,
          to,
          zone,
        })
      : ProjectsBurnup.loggedPoints({
          now: countsNow(items),
          logFrom,
          states: counted(items, states),
          from,
          to,
          zone,
          changesAfter: (times) => ProjectsSql.changesAfter(ctx.sql, times),
        });
  return {
    project,
    fields,
    role,
    chart,
    charts,
    step: drawn.step,
    points: unknown ? [] : drawn.points,
    from,
    to,
    historyFrom: ProjectsSql.statesFrom(ctx.sql),
    cut,
    countedFrom: countedFrom ?? null,
    // Cut short with a filter or a sum: counting every item reads only the changes from before the log.
    wholeWithout:
      cut !== null &&
      logFrom === undefined &&
      countedFrom !== undefined &&
      readableItems.length === live.length &&
      ProjectsSql.countStatesBefore(
        ctx.sql,
        since,
        countedFrom,
        Projects.MAX_STATE_ROWS,
      ) < Projects.MAX_STATE_ROWS,
    total: items.length,
    unread: live.length - readableItems.length,
    filterErrors: errors,
  };
}

/** What each state holds now, of `items`. */
function countsNow(
  items: readonly Projects.ItemVal[],
): ProjectsSql.StateCounts {
  const c: ProjectsSql.StateCounts = {
    open: 0,
    completed: 0,
    not_planned: 0,
    closed: 0,
  };
  for (const i of items)
    if (i.content.type !== "Redacted") c[Projects.itemStateOf(i.content)] += 1;
  return c;
}

/** The changes of `items` alone: an archived item's rows stay, and aren't counted. */
function counted(
  items: readonly Projects.ItemVal[],
  states: readonly ProjectsSql.StateRow[],
): ProjectsSql.StateRow[] {
  const ids = new Set(items.map((i) => i.itemId));
  return states.filter((r) => ids.has(r.item_id));
}

/** POST /charts: a writer's, as GitHub's charts are (MAX_CHARTS at most). Returns its number. */
async function createChart(
  ctx: ProjectContext,
  c: Projects.ChartSave,
): Promise<number> {
  await allowed(ctx, "write");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const save = checkChart(fields, c);
  if (ProjectsSql.countCharts(ctx.sql) >= Projects.MAX_CHARTS)
    invalid(`a Project keeps ${String(Projects.MAX_CHARTS)} charts at most`);
  const number = ProjectsSql.insertChart(ctx.sql, save, ctx.now);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return number;
}

/** PATCH /charts/:n: a writer's, its name or what it draws. */
async function patchChart(
  ctx: ProjectContext,
  number: number,
  p: Projects.ChartPatch,
): Promise<number> {
  await allowed(ctx, "write");
  const fields = ProjectsSql.selectFields(ctx.sql);
  const now =
    ProjectsSql.selectCharts(ctx.sql).find((c) => c.number === number) ??
    notFound();
  const name = p.name ?? now.name;
  ProjectsSql.updateChart(
    ctx.sql,
    number,
    checkChart(fields, {
      ...(p.drawn ?? resolveChart(fields, now)),
      name,
    }),
    ctx.now,
  );
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  return number;
}

/** DELETE /charts/:n: a writer's. */
async function deleteChart(ctx: ProjectContext, number: number): Promise<void> {
  await allowed(ctx, "write");
  if (!ProjectsSql.selectCharts(ctx.sql).some((c) => c.number === number))
    notFound();
  ProjectsSql.deleteChart(ctx.sql, number);
  ProjectsSql.touchProject(ctx.sql, ctx.now);
}

// ---- status updates ----

/** GET /status-updates: a page of them, newest first; a reader's. */
async function statusUpdates(
  ctx: ProjectContext,
  q: Projects.StatusUpdatesQuery,
): Promise<Projects.FramedStatusUpdates> {
  const { project, role } = await allowed(ctx, "read");
  const got = ProjectsSql.selectStatusUpdates(
    ctx.sql,
    q.first,
    q.after === null ? null : Number(q.after),
  );
  const last = got.updates.at(-1);
  return {
    project,
    role,
    updates: got.updates,
    // The count reads every update, so a first page that holds them all is its own count.
    total:
      q.after === null && !got.more
        ? got.updates.length
        : ProjectsSql.countStatusUpdates(ctx.sql),
    after: got.more && last !== undefined ? String(last.id) : null,
  };
}

/** What a status update must be to be kept: something said, and a start no later than its target. */
function checkStatusUpdate(
  s: Projects.StatusUpdateSave,
): Projects.StatusUpdateSave {
  const body = s.body.trim();
  if (
    s.status === null &&
    s.startDate === null &&
    s.targetDate === null &&
    body === ""
  )
    invalid("a status update says something: a status, a date or a note");
  if (
    s.startDate !== null &&
    s.targetDate !== null &&
    s.startDate > s.targetDate
  )
    invalid("a status update's start date is on or before its target date");
  return { ...s, body };
}

/** A status update written: the Project touched, and the directory told the newest as it is now (1). */
async function statusWritten(ctx: ProjectContext): Promise<void> {
  ProjectsSql.touchProject(ctx.sql, ctx.now);
  const { id } = projectOf(ctx);
  await tell(ctx.sql, () =>
    ctx.ports.indexStatus(id, ProjectsSql.newestStatus(ctx.sql), ctx.now),
  );
}

/** POST /status-updates: a writer's, as the caller. */
async function createStatusUpdate(
  ctx: ProjectContext,
  s: Projects.StatusUpdateSave,
): Promise<Projects.StatusUpdateVal> {
  await allowed(ctx, "write");
  const creator = ctx.caller ?? forbidden("Sign in to change a Project");
  await requireNoKey(ctx, "this status update", [
    { where: "its text", now: s.body },
  ]);
  const made = ProjectsSql.insertStatusUpdate(
    ctx.sql,
    checkStatusUpdate(s),
    creator,
    ctx.now,
  );
  await statusWritten(ctx);
  return made;
}

/** The update `id`, for the caller to change: its writer's, or an admin's. */
async function ownStatusUpdate(
  ctx: ProjectContext,
  id: number,
): Promise<Projects.StatusUpdateVal> {
  const { role } = await allowed(ctx, "write");
  const was = ProjectsSql.selectStatusUpdate(ctx.sql, id) ?? notFound();
  if (role !== "admin" && was.creator.id !== ctx.caller?.id)
    forbidden(
      "Only its writer or the Project's admins may change a status update",
    );
  return was;
}

/** PATCH /status-updates/:id: its writer's or an admin's; what's left out stays. */
async function patchStatusUpdate(
  ctx: ProjectContext,
  id: number,
  p: Partial<Projects.StatusUpdateSave>,
): Promise<Projects.StatusUpdateVal> {
  const was = await ownStatusUpdate(ctx, id);
  await requireNoKey(ctx, "this status update", [
    { where: "its text", now: p.body, was: was.body },
  ]);
  const saved =
    ProjectsSql.updateStatusUpdate(
      ctx.sql,
      id,
      checkStatusUpdate({
        status: p.status === undefined ? was.status : p.status,
        startDate: p.startDate === undefined ? was.startDate : p.startDate,
        targetDate: p.targetDate === undefined ? was.targetDate : p.targetDate,
        body: p.body ?? was.body,
      }),
      ctx.now,
    ) ?? notFound();
  await statusWritten(ctx);
  return saved;
}

/** DELETE /status-updates/:id: its writer's or an admin's. */
async function deleteStatusUpdate(
  ctx: ProjectContext,
  id: number,
): Promise<void> {
  await ownStatusUpdate(ctx, id);
  ProjectsSql.deleteStatusUpdate(ctx.sql, id);
  await statusWritten(ctx);
}

export type {
  Listing,
  ProjectCaller,
  ProjectContext,
  ProjectPorts,
  WithField,
  WithItem,
};
/**
 * Check the next owners of this Project's items' repositories for the caller, so the next page shows
 * their items as they answered (Projects.OWNER_ANSWER_MS). The caller must read the Project first: one
 * who can't gets its 404, and asks nobody else. Nothing it's sent picks whom to ask.
 */
async function checkOwners(
  ctx: ProjectContext,
): Promise<Projects.OwnersChecked> {
  const { project } = await allowed(ctx, "read");
  return ctx.ports.checkOwners(
    project.ownerId,
    ProjectsSql.selectRepos(ctx.sql).slice(0, Projects.MAX_STANDING_REPOS),
  );
}

export {
  refusal,
  relist,
  relistNext,
  relistFailing,
  checkOwners,
  updateTeamCollaborators,
  grid,
  access,
  assignable,
  setBaseRole,
  leave,
  rolesGiven,
  updateCollaborators,
  page,
  roadmap,
  viewItems,
  exportView,
  statusUpdates,
  createStatusUpdate,
  patchStatusUpdate,
  deleteStatusUpdate,
  createView,
  deleteView,
  patchView,
  patchColumn,
  viewOne,
  views,
  ItemConflict,
  STATUS_OPTIONS,
  addDraft,
  convertDraft,
  copy,
  template,
  texts,
  contains,
  workflows,
  patchWorkflow,
  duplicateWorkflow,
  deleteWorkflow,
  setAutoArchive,
  archiveNext,
  tellAll,
  relistLater,
  retell,
  telling,
  deleted,
  restore,
  endNow,
  endNext,
  endWhenOver,
  archiveTried,
  archiveSoon,
  createAutoAdd,
  patchAutoAdd,
  deleteAutoAdd,
  offered,
  insights,
  burnup,
  createChart,
  patchChart,
  deleteChart,
  addItem,
  addItems,
  archive,
  contentChanged,
  contentDeleted,
  held,
  create,
  createField,
  deleteField,
  deletedFields,
  restoreField,
  endField,
  fieldEndNext,
  endFieldsOver,
  deleteItem,
  field,
  fields,
  item,
  items,
  link,
  moveItem,
  patch,
  patchField,
  fieldUse,
  patchOption,
  patchItem,
  setValues,
  remove,
  setArchived,
  roleOf,
  view,
};
