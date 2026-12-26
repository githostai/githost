// The reach aspect's contract: the facts the one rule reads, and the only place membership,
// teams, the base role, direct grants and invitations are written.
// Principals are account ids. Every change to a rule input bumps the Tenant's `epoch`, so a cache
// keyed by it can never serve an older answer.
import type * as Keys from "../../keys/keys.ts";

/** A role on a repository, lowest first. */
type Role = "read" | "triage" | "write" | "maintain" | "admin";

const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

type MemberRole = "owner" | "member";

/**
 * A member's role on a team, GitHub's: a maintainer adds and removes the team's members, sets their
 * roles and renames it; deleting it and its repository grants stay the org's owners'.
 */
type TeamRole = "member" | "maintainer";

const TEAM_ROLES: readonly TeamRole[] = ["member", "maintainer"];

function isTeamRole(v: unknown): v is TeamRole {
  return typeof v === "string" && (TEAM_ROLES as readonly string[]).includes(v);
}

/** `GET /reach/role`: a principal's role on a repository, capped by every link of an agent's chain. */
interface RoleQuery {
  readonly repoId: number;
  readonly accountId: number;
  /** The agent's chain, in order, at most MAX_CHAIN ids. The answer is the lowest role over the principal and every link. */
  readonly chain: readonly number[];
  /** For an agent, its home Tenant (its owner's id, from the seal); null for a person. */
  readonly homeId: number | null;
  /**
   * The object asking, where it isn't `repoId`'s own: a wiki asks about its parent (repo/can.ts
   * grantedId), and is the one to tell when a role changes. Absent: `repoId`.
   */
  readonly asker?: number | undefined;
  /**
   * The owner of a repository that's deleted and still restorable, as its own object holds it: this
   * Tenant doesn't list one, but keeps every grant on it, so the role is what the principal would hold
   * were it live. Absent: it's live, and one not listed here gives no role.
   */
  readonly deletedOwner?: number | undefined;
}

const MAX_CHAIN = 8;

/**
 * A direct grant's narrowing, for can(): its refs or paths apply when the account's other sources
 * give less than write (gateway auth/can.ts refScopes and pathScopes). One per account, the
 * principal's first, then each chain link's; `login` is for the refusal ("builder-7's grant").
 */
interface GrantScope {
  readonly accountId: number;
  readonly login: string;
  readonly patterns: readonly string[];
}

/** An agent a required review counts another as, with its login for a refusal's words. */
interface CountsAs {
  readonly accountId: number;
  readonly login: string;
}

/** Who caps an agent's role on a repository (RoleAnswer.cappedBy), and what they hold there. */
interface CappedBy {
  readonly accountId: number;
  /** Null where the owner's Tenant doesn't know them, as somebody with nothing there. */
  readonly login: string | null;
  readonly role: Role | null;
}

interface RoleAnswer {
  readonly role: Role | null;
  /**
   * The principal and each link hold a role here: `role` isn't null. Neither counts what a public
   * repository lets anyone read, which the repository itself adds (repo/can.ts).
   */
  readonly inside: boolean;
  readonly epoch: number;
  /** Ref patterns narrowing writes; empty when no grant narrows them. */
  readonly refs: readonly GrantScope[];
  /** Folders and files narrowing writes; empty when no grant narrows them. */
  readonly paths: readonly GrantScope[];
  /** The principal has a collaborator row of its own here, so it was told of this repository by name. */
  readonly named: boolean;
  /**
   * The principal or a link of its chain is blocked by whoever this Tenant answers for (githost#363): it may read
   * what it could anyway, and write nothing.
   */
  readonly blocked: boolean;
  /**
   * The principal or a link of its chain is an agent kept out of this repository (shut_out): a no that no
   * pull request's author gets past (repo/can.ts throughPull).
   */
  readonly shutOut: boolean;
  /** An organization owns or pays for it. */
  readonly org: boolean;
  /**
   * Whom a required review counts the principal as, where that isn't itself: an agent an agent made,
   * holding no role here that somebody gave it, counts as the nearest agent above it that was given
   * one, and as the topmost agent if none was. An agent a person made counts as itself.
   */
  readonly countsAs: CountsAs | null;
  /**
   * For an agent: who in its chain holds less here than it would on its own, and so caps `role`,
   * with what they hold (null: nothing). The furthest up of equals, whom the rest inherit it from.
   * Null when nothing in the chain takes anything away.
   */
  readonly cappedBy: CappedBy | null;
  /**
   * For an agent, its standing's version at its home Tenant: read from this Tenant's own rows when
   * it's the agent's home, else from the home's `GET /reach/standings/:accountId` inside this route
   * (one Tenant → Tenant call). Null for a person. An agent whose home doesn't know it, or was told what
   * it couldn't read, isn't answered: 403 `no-grant`.
   */
  readonly version: number | null;
  /** For an agent, whether it has been revoked or retired: then nothing is done as it. False for a person. */
  readonly ended: boolean;
  /**
   * For an agent, its stop at its home while one stands (null: none, and null for a person). A
   * sealed caller carries its own; whatever acts for the agent without a seal (repo/can.ts canStill)
   * is held to this one.
   */
  readonly stopped: AgentStop | null;
  /** The principal's teams in the org that owns the repository (protection's team bypass); empty otherwise. */
  readonly teams: readonly number[];
}

/** Whether an agent may act (reach 0037): `denied` where what auth last said of it couldn't be read or applied. */
type AgentState = "live" | "ended" | "denied";

/**
 * An agent's stop, while one stands: when, and the login of who stopped it. Delivered with its standing,
 * for whatever acts for the agent on its home's word and not on a seal, which carries its own.
 */
interface AgentStop {
  readonly at: number;
  readonly by: string;
  /** Why, in the words of who stopped it ('' when none). Absent, as `top` is, off this Tenant's own row, which keeps when and who. */
  readonly why?: string;
  /** The agent, or person, it was stopped with, by login; null or absent for a stop of its own. */
  readonly top?: string | null;
}

/**
 * `GET /reach/standings/:accountId`: whether an agent homed here may act, with its stop (null: none). 404 for
 * any other account, and for an agent whose home doesn't know it may: the caller refuses it (fail closed).
 */
interface StandingAnswer {
  readonly accountId: number;
  readonly version: number;
  /** Revoked or retired. */
  readonly ended: boolean;
  readonly stopped: AgentStop | null;
  /** Who stopped it last, by login, kept once it begins again; null when it was revoked or retired. */
  readonly stoppedBy: string | null;
  /**
   * When it last began again after a stop or a revocation, as its home heard it; null if never. What
   * it set going before then stays off.
   */
  readonly resumedAt: number | null;
  /**
   * When it was retired, as its home heard it, if it might still act until then; null otherwise.
   * Retiring says its work is finished, so a run it set going before then goes on writing; a stop or
   * a revocation cuts those off, and retiring the agent after doesn't change that. Revoking it after it was retired clears this.
   */
  readonly retiredAt: number | null;
}

/** `GET /reach/key-standing`: may an agent use a repository's keys now (reach-keys-ops.ts). */
interface KeyQuery {
  readonly repoId: number;
  readonly accountId: number;
  /** The agent's owner, whose Tenant is its home. */
  readonly homeId: number;
}

/** Cut off, itself or an agent above it; stopped for now; or without access to the repository. */
type KeyRefusal = "agent" | "stopped" | "repository";

/**
 * `endedAt`: when the agent was last revoked or retired. What it was given before then isn't its any more.
 * `chain`: who is above it now, as its home keeps it (creator first): an agent gives a key only to those below it.
 */
type KeyStanding =
  | {
      readonly may: true;
      readonly endedAt: number | null;
      readonly chain: readonly number[];
    }
  | { readonly may: false; readonly why: KeyRefusal };

/** `GET /reach/account-key-standing`, at a person's or an organization's own Tenant: may an agent use its keys now. */
interface AccountKeyQuery {
  readonly accountId: number;
  readonly homeId: number;
  /** The repository the agent works in, for a key given to that; null: only what it was given by name. */
  readonly repoId: number | null;
}

/** `POST /reach/account-keys-admit`, at the agents' home, as they're about to be given a key of `accountId`'s. */
interface AccountKeysAdmit {
  readonly accountId: number;
  readonly agentIds: readonly number[];
}

interface AccountKeysAdmitted {
  readonly agentId: number;
  /** `not-theirs`: the agent is its home's, and the account neither owns it nor is above it, which is all it's told. */
  readonly grant:
    | KeyGrant
    | { readonly may: false; readonly why: "not-theirs" };
}

/** How one key an agent was given stands: its name, or null once it's gone. */
interface AgentKeyName {
  readonly agentId: number;
  readonly number: number;
  readonly name: string | null;
  readonly until: number | null;
  /** The agent asked for it, so waits to hear it has it. */
  readonly asked: boolean;
}

/** `PUT /reach/agent-key-names`, from the keys object `scope` (`r12`, `a5`). */
interface AgentKeyNames {
  readonly scope: string;
  readonly keys: readonly AgentKeyName[];
}

/** `PUT /reach/repo-keys`, from a repository's keys object: how many keys are saved in it now. */
interface RepoKeys {
  readonly repoId: number;
  readonly keys: number;
}

/** `GET /reach/key-saver`, at an agent's home: whether `above` is above it now (reach-keys-ops.ts keySaver). */
interface KeySaverQuery {
  readonly accountId: number;
  readonly above: number;
}

interface KeySaverAnswer {
  readonly above: boolean;
  /** The agent has retired: its key is given by whoever may change it (keys-ops.ts requireGiver). */
  readonly retired: boolean;
}

/** `GET /reach/key-grant`, at the agent's home: its half of that, with who is above it. */
type KeyGrant =
  | {
      readonly may: true;
      readonly chain: readonly number[];
      readonly endedAt: number | null;
    }
  | { readonly may: false; readonly why: KeyRefusal };

/** `GET /reach/agent-keys/:accountId`: every repository where the agent may have a key, and maybe others. */
interface AgentKeys {
  readonly repoIds: readonly number[];
  readonly more: boolean;
  /** The accounts whose key it was given: a person's, or its organization's. Never too few. */
  readonly accountIds: readonly number[];
  /** Whether an agent below it may have one: it can start those, and tell them what to do with it. */
  readonly below: boolean;
}

/** One repository's keys an agent has. */
interface AgentKeyRepo {
  readonly repoId: number;
  /** As `rhea/ledger`; null for one the directory doesn't have now, such as one being deleted. */
  readonly fullName: string | null;
  /**
   * Whether the reader's role there lets them take these away: a hint for a page, which the repository
   * settles when they try (an agent's own role may refuse it). Null when the repository is another
   * owner's, whose Tenant wasn't asked.
   */
  readonly mayTakeAway: boolean | null;
  /**
   * Whether the agent and everyone above it have a role there now, without which it can't use these (keyStanding).
   * It keeps them, and can use them again once it's given one. Null when the repository is another owner's.
   */
  readonly hasRole: boolean | null;
  readonly keys: readonly AgentKey[];
}

/** A person's or an organization's keys an agent was given by name, to have wherever it works. */
interface AgentKeyAccount {
  readonly accountId: number;
  /** Null for one the directory doesn't have now. */
  readonly login: string | null;
  readonly type: "User" | "Organization";
  /** Whether they're the reader's own keys, or those of an organization the reader owns here: nobody else takes them away. */
  readonly mayTakeAway: boolean;
  readonly keys: readonly AgentKey[];
}

/** The keys an agent has through the repositories it may write in. */
interface AgentKeysThrough {
  readonly keys: readonly {
    readonly number: number;
    readonly name: string;
    /** Where, as `rhea/ledger`, each with when it ends there; null: until it's taken away. */
    readonly at: readonly {
      readonly fullName: string;
      readonly until: number | null;
    }[];
  }[];
  /** Whether it may have others: the organization gave more than one answer holds. */
  readonly more: boolean;
  /** Whether the reader owns the organization, so may open its keys and take them away. */
  readonly mayTakeAway: boolean;
}

/** A key an agent was given, with who gave it by name. */
interface AgentKey extends Keys.Given {
  /** A person's login or an agent's `owner/name`; null for one the directory doesn't have now. */
  readonly givenByLogin: string | null;
}

/**
 * `GET /reach/agent-keys/:accountId/uses`: the keys an agent has, read from each repository, and each person or
 * organization that gave it one by name, as it is now; and those its organization gave to a repository it may write in
 * (`through`), which it has only while working there.
 * It doesn't say whether the agent may use them this moment: a stopped one may not, and has them again
 * once it's started. Where it has no role in a repository, `hasRole` says so.
 */
interface AgentKeyUses {
  /** Those with any, all on the first page: empty on a later one. */
  readonly accounts: readonly AgentKeyAccount[];
  /** Whether it may have been given a key by more people or organizations than the page asks; false on a later one. */
  readonly moreAccounts: boolean;
  /**
   * What the agent's organization gave the repositories the agent may write in, which it has only while it works
   * there: those the reader may read, all on the first page. Null for a person's agent, on a later page, and where
   * the organization's keys couldn't be asked.
   */
  readonly through: AgentKeysThrough | null;
  /** Those with any; a page may have none and still have a `next`. */
  readonly repos: readonly AgentKeyRepo[];
  /** The `after` of the next page; null: that's all. */
  readonly next: number | null;
}

/** One use somebody gave, with the login it's now called by (null for the workflows, the mirror, or one that's gone). */
interface KeyUseGiven extends Keys.GivenUse {
  readonly userLogin: string | null;
}

/** What somebody saved and gave in one repository. */
interface KeysByRepo {
  readonly repoId: number;
  /** `rhea/ledger`; null when the directory hasn't it now. */
  readonly fullName: string | null;
  readonly saved: readonly Keys.SavedKey[];
  readonly uses: readonly KeyUseGiven[];
}

/** `GET /reach/keys-by/:accountId`: the keys somebody saved here and the uses they gave, as they stand now. */
interface KeysBy {
  /** Those with any; a page may have none and still have a `next`. */
  readonly repos: readonly KeysByRepo[];
  /** The `after` of the next page; null: that's all. */
  readonly next: string | null;
}

/** `POST /reach/members/which`: which of these accounts are the org's members, and which its owners. */
interface WhichBody {
  /** At most MAX_WHICH; more is refused with 422, never truncated. */
  readonly ids: readonly number[];
}

const MAX_WHICH = 100;
/** Teams `POST /reach/teams/which` looks at a repository for: as many as one request for a review names. */
const MAX_OPENS = 15;

/** The most teams one `/reach/teams/expand` expands (more is 422): main's MAX_TEAMS. A write's parse keeps its first ones. */
const MAX_MENTION_TEAMS = 10;
/** The most members one answer carries; `next` leads to the rest. */
const MAX_TEAM_MENTION_PAGE = 100;

/**
 * `POST /reach/roles`: who can do what on which of this Tenant's repositories, for an Inbox's settle
 * turn (who's asking). At most MAX_ROLES_REPOS repositories and MAX_ROLES_ACCOUNTS
 * accounts; more is 422, never truncated.
 */
interface RolesBody {
  readonly repos: readonly number[];
  readonly accounts: readonly number[];
  /**
   * Only the pairs where the account may be assigned work (main's collaborators): never an
   * organization; one who writes, or a member who reads, a public repository's openness aside.
   */
  readonly assignable?: boolean | undefined;
  /** Only the pairs whose account is a person or an agent (an organization is never asked anything). */
  readonly people?: boolean | undefined;
  /**
   * Roles held by a grant, a membership or a team only, not a public repository's openness: who is
   * a collaborator, as GitHub's `GET /repos/:o/:r/collaborators/:username` asks.
   */
  readonly granted?: boolean | undefined;
  /** Each pair's writes too: the branches and paths its direct grant keeps it to. */
  readonly limits?: boolean | undefined;
  /**
   * Each account's role as `GET /reach/role` gives it: the lowest over it and its chain (`chains`),
   * so an agent's is no more than its person's. A public repository's openness isn't counted.
   */
  readonly judged?: boolean | undefined;
  /**
   * The chains of agents among `accounts`, where the caller knows them: an agent another agent made
   * acts with its maker's role, and its home may be elsewhere. This Tenant's own record of one wins.
   */
  readonly chains?:
    | readonly {
        readonly accountId: number;
        readonly chain: readonly number[];
      }[]
    | undefined;
}

const MAX_ROLES_REPOS = 20;

/** The `chains` of an agent and each account above it, of `line`: the agent, then its chain in order. */
const chainsOf = (line: readonly number[]): NonNullable<RolesBody["chains"]> =>
  line
    .slice(0, -1)
    .map((accountId, i) => ({ accountId, chain: line.slice(i + 1) }));

/**
 * `POST /reach/access/:repoId` (api `acceptance`): direct grants for accounts whose home is
 * this Tenant (the org's own agents), at once, in one transaction: no invitations and no word to a
 * home elsewhere. At most MAX_BULK_GRANTS; more is 422, never truncated. Idempotent.
 */
interface BulkAccessBody {
  readonly grants: readonly {
    readonly id: number;
    readonly role: "admin" | "write" | "read";
  }[];
}

const MAX_BULK_GRANTS = 100;

/**
 * `POST /reach/named` (auth `named`, on the seal of a person whose agent it is, or of an owner of the
 * organization whose it is): the repositories here to give it at `role`, or "all" of this owner's (githost#648).
 * `agentId` null asks which couldn't be, before the agent is made, and writes nothing. `making`: the agent is
 * being made with them, which tells it nothing; false for one that's made already, which hears of its new role.
 * At most MAX_BULK_GRANTS. `checkFor`, while only asking: the agent it's asked for, where that's made already, so
 * what keeps that one out is said too (githost#898).
 */
interface NamedBody {
  readonly repos: readonly number[] | "all";
  readonly role: Role;
  readonly agentId: number | null;
  readonly making: boolean;
  readonly checkFor?: number | undefined;
}

/**
 * Those that can't be given, or weren't: `not-found` where the person can't read it, as for one that isn't
 * here at all; `not-admin` where they read it, on this credential, and neither administer it nor write there
 * (githost#648); `removed` where an administrator took this agent off it, and `admin-set` where one set its role; `too-many` where they've brought as
 * many agents there as one person may; `org-no` where it's an organization's private repository and the
 * organization doesn't let people bring their own agents.
 */
/** Why a named repository isn't given (NamedAnswer). */
type NamedRefusal =
  | "not-found"
  | "not-admin"
  | "removed"
  | "admin-set"
  | "too-many"
  | "org-no";

/**
 * Whether an organization lets people who can write to its private repositories bring their own agents there
 * (githost#648), with how many such agents it has now: `count` up to the bound, `more` past it, and `people`
 * saying whose they are, so an owner sees what saying no would end.
 */
interface WritersBringAnswer {
  readonly allowed: boolean;
  readonly brought: {
    readonly count: number;
    readonly more: boolean;
    readonly people: readonly {
      readonly accountId: number;
      readonly agents: number;
      readonly agentIds: readonly number[];
    }[];
  };
}

/**
 * The members who have nothing here but the base role, so lose all of it when it goes (githost#1063), and where it's
 * worked out, those whose only roles are on public repositories, who lose every other one just the same: `count` of them,
 * among the first members looked at (`more`: there are others past those), and the first few by id.
 */
interface BaseOnlyAnswer {
  readonly count: number;
  readonly more: boolean;
  readonly accountIds: readonly number[];
  /** The members looked at who have something else, so keep that and lose the rest. */
  readonly keep: number;
  /** Who of those loses which repositories, the most first; null where there are too many to work out. */
  readonly losses: BaseLosses | null;
}

/** What members who keep something lose with the base role: of the organization's repositories that aren't public. */
interface BaseLosses {
  /** How many repositories aren't public: with none, nobody loses anything. */
  readonly repositories: number;
  /** How many people lose some, and the first of them. */
  readonly count: number;
  readonly people: readonly {
    readonly accountId: number;
    readonly count: number;
    /** The first few by name. */
    readonly names: readonly string[];
    /** Those that aren't public which a team or somebody gave them. */
    readonly keeps: {
      readonly count: number;
      readonly names: readonly string[];
    };
  }[];
  /** The agents who lose one with their person, the first few by id; null where it can't be said of every one. */
  readonly agents: {
    readonly count: number;
    readonly accountIds: readonly number[];
  } | null;
}

interface NamedAnswer {
  readonly refused: readonly {
    readonly repoId: number;
    readonly why: NamedRefusal;
  }[];
}
const MAX_ROLES_ACCOUNTS = 64;

/** Each (repository, account) pair with a role by the one rule; a pair without one is left out. */
interface RolesAnswer {
  readonly roles: readonly {
    readonly repoId: number;
    readonly accountId: number;
    readonly role: Role;
    /**
     * With `limits`: the patterns its direct grant keeps its writes to (null: every branch, every
     * path). Null too where something else gives it write, since grants add.
     */
    readonly refs?: readonly string[] | null | undefined;
    readonly paths?: readonly string[] | null | undefined;
  }[];
}

/** `GET /reach/mentioned`: an agent a comment on `repoId` names, with its chain as its Account has it. */
interface MentionedQuery {
  readonly repoId: number;
  readonly agentId: number;
  /** At most MAX_CHAIN links, its creator first. */
  readonly chain: readonly number[];
}

interface MentionedAnswer {
  /** The viewer reads the repository. */
  readonly reads: boolean;
  /** The viewer reads it, and the agent was given a role on it: never which role. */
  readonly works: boolean;
  /** The viewer writes there, so its words start the turns of an agent that works there. */
  readonly writes: boolean;
  /**
   * The agent sleeps on a computer that's offline: by name only to whoever is told it (Listing.offlineHeardBy). For
   * the front to pass on to those who may read its sessions, which its Account says. Null too for another owner's
   * agent, whose own Tenant is the one that knows.
   */
  readonly offline: { readonly computer: string | null } | null;
}

/**
 * `POST /reach/teams/which`: at most MAX_WHICH team slugs, or team ids (a pull request's requested
 * teams, named for its readers); more is 422, never truncated. With `opens`, a repository the caller can open (404
 * otherwise): only the teams that can open it too, as GET /reach/assignable offers them for a review. At most
 * MAX_OPENS then, a review request's own limit.
 */
type TeamsWhichBody = TeamsAsked & { readonly opens?: number | undefined };
/** Teams by slug, or by id. */
type TeamsAsked =
  | { readonly slugs: readonly string[] }
  | { readonly ids: readonly number[] };

/** The teams among those asked that this org has; an unknown slug or id is left out. */
interface TeamsWhichAnswer {
  readonly teams: readonly {
    readonly slug: string;
    readonly teamId: number;
    readonly name: string;
  }[];
}

/**
 * `POST /reach/teams/expand`: whom at most MAX_MENTION_TEAMS teams, by slug, hold between them, a
 * page at a time (notify telling a text's team mentions): someone on two of them is there once.
 */
type TeamsExpandBody = (
  | {
      readonly slugs: readonly string[];
      /** Who wrote the mention: the teams expand only for the org's member. */
      readonly actorId: number;
    }
  /** By id: an environment's reviewers, whom its administrator chose, so nobody's membership is asked. */
  | { readonly ids: readonly number[] }
) & {
  /** The last page's `next`; absent for the first. */
  readonly after?: number | undefined;
};

interface TeamsExpandAnswer {
  /** Account ids, ascending, at most MAX_TEAM_MENTION_PAGE. */
  readonly members: readonly number[];
  /** Ask again with this `after` for the rest; null at the end. */
  readonly next: number | null;
}

interface WhichAnswer {
  readonly members: readonly number[];
  readonly owners: readonly number[];
  /**
   * How the principal asking stands here, as the Tenant judged it inside (an agent through its
   * grant and its owner, #64): null for a service caller. An outsider is answered 404 before this.
   */
  readonly caller: "owner" | "member" | null;
}

/** What goes with an account that leaves: each counted to 100, and whether there's more. */
interface Leaving {
  /** The agents below it that hold anything here. */
  readonly agents: number;
  readonly more: boolean;
  /** The repositories a person was given by name, and the first of their names; none for an agent. */
  readonly repositories: {
    readonly count: number;
    readonly more: boolean;
    readonly names: readonly string[];
  };
}

interface MemberPut {
  readonly role: MemberRole;
}

/** `PUT /reach/public-members/:accountId`: whether the caller's own membership shows to strangers. */
interface PublicPut {
  readonly public: boolean;
}

/** `GET /reach/public-members/:accountId`: whether that account's membership here is public. */
interface PublicAnswer {
  readonly public: boolean;
}

/**
 * A membership. PUT on an account that isn't a member yet invites it (GitHub's semantics): the
 * answer is `pending` until the invitee accepts; on a member it changes the role (`active`).
 */
interface Member {
  readonly accountId: number;
  readonly role: MemberRole;
  readonly state: "active" | "pending";
}

interface BasePut {
  readonly base: Role | null;
}

interface TeamPut {
  readonly slug: string;
  readonly name: string;
}

interface Team extends TeamPut {
  readonly teamId: number;
  /** How many members it has. */
  readonly members: number;
}

interface GrantPut {
  readonly role: Role;
  /** Ref patterns the grant's writes are limited to; null: every ref. */
  readonly refs: readonly string[] | null;
  /** Folders and files the grant's writes are limited to; null: every path. */
  readonly paths: readonly string[] | null;
}

/**
 * A change to a direct grant, or an invitation to one. A limit left out stays as it is (the grant's
 * or the pending invitation's; none on a new one), so changing a role never lifts a limit by
 * saying nothing of it: null lifts it.
 */
interface GrantChange {
  readonly role: Role;
  readonly refs?: readonly string[] | null | undefined;
  readonly paths?: readonly string[] | null | undefined;
  /**
   * The grant whoever is changing it was looking at, null for none. With it, what they left alone
   * stays as it's stored, and what someone else has changed since is refused (409
   * `access-changed`), so an old page can't undo a limit set after it opened.
   */
  readonly was?: GrantPut | null | undefined;
}

type InvitationKind = "org" | "repo";

/** `POST /reach/invitations`: an invitation, its limits left out as GrantChange has them. */
interface InvitationAsk extends Omit<InvitationCreate, "refs" | "paths"> {
  readonly refs?: readonly string[] | null | undefined;
  readonly paths?: readonly string[] | null | undefined;
}

interface InvitationCreate {
  readonly kind: InvitationKind;
  /** The repository, for a repository invitation; null for an org's. */
  readonly repoId: number | null;
  readonly inviteeId: number;
  /** A repository role, or for an org invitation, "member" or "owner" as the role's rank. */
  readonly role: Role | MemberRole;
  /**
   * A repository invitation's narrowing, which the grant takes on accepting (main's `ref_patterns`
   * and `paths`): null for every ref and every path, and always for an org invitation.
   */
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

interface Invitation extends InvitationCreate {
  readonly inviteId: number;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * One way someone holds a role on a repository, as its people page names it (main's, and the
 * collaborators list's `sources`): `owner` (the repository's owner, or the person of an agent that
 * owns it), `org` (a member of the owning org: its owners admin, the rest the base role), `team`
 * (one of the org's teams granted it, by slug), `direct` (a grant to the account).
 */
interface Source {
  /**
   * `all`: an agent given "all of <owner>'s repositories" at a role (docs/contributing/access.md).
   */
  readonly kind: "owner" | "org" | "team" | "direct" | "all";
  /** The team's slug, for `team` only. */
  readonly team?: string;
  /** For `org` only: they own it. A member's base role can be Admin too, so the role doesn't say. */
  readonly owns?: true;
  readonly role: Role;
}

/** The owner's agent that made a repository, and what it still is to that agent (githost#883). */
interface MadeBy {
  readonly agentId: number;
  /**
   * Still the agent's own: in a person's account, until a person gives anybody a role there. Meanwhile it isn't
   * one of the person's private repositories to the others (it can't call their workflows).
   */
  readonly own: boolean;
  /** Its maker may still delete it: while it's its own, and never again once it was revoked or it was deleted. */
  readonly mayDelete: boolean;
}

/** `GET /reach/repos/:repoId/made`: the owner's agent that made it, or null. */
interface MadeAnswer {
  readonly made: MadeBy | null;
}

/**
 * Someone holding a role on a repository: the highest its sources give, at most what `limitedBy`
 * leaves an agent (null: none at all, as GET /reach/role and a write have it), and each source,
 * highest first.
 */
interface Person {
  readonly accountId: number;
  readonly role: Role | null;
  readonly sources: readonly Source[];
  /**
   * For an agent: the person or agent that made it. Absent for a person, where no one here knows, and
   * on a trimmed page: it's for the owning organization's people and those who can write here, who work
   * beside the agent, not for someone outside who only reads.
   */
  readonly maker?: number;
  /** An agent of this owner's that made the repository. Absent otherwise, and on a trimmed page. */
  readonly madeIt?: true;
  /**
   * For an agent: whose role here it's held to, the person at the top of its chain. Where no one here
   * knows the chain, its owner, which may be an organization: the directory says which. Absent for a
   * person, and on a trimmed page.
   */
  readonly person?: number;
  /**
   * For an agent its own person brought here, writing and not administering (githost#648): who. It
   * counts as them in reviews and is held to what they may do here. Absent otherwise, and on a trimmed page.
   */
  readonly broughtBy?: number;
  /** A direct grant's narrowing, if it has one (null: every ref, every path). */
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /**
   * For an agent: what its owner, or an agent above it, takes away (main's `limited_by`). An agent
   * acts with at most their roles here (GET /reach/role's chain), so when one ranks below the
   * agent's role, who it is and their role (null: no role at all). Null when nothing is taken away,
   * for a person, and on a trimmed page, which hides the org's roles and so the owner's.
   */
  readonly limitedBy: LimitedBy | null;
  /**
   * For an agent of this owner's: it has retired, and its last session is still ending and saving what it
   * hadn't pushed, for which it keeps the role until then (githost#780). Absent otherwise, and on a trimmed page.
   */
  readonly saving?: true;
  /**
   * For an organization's agent: the team it's in with the highest role here, where that's above
   * the agent's own. A team's role doesn't reach an agent, so the page can say why it has less.
   */
  readonly teamAbove?: { readonly team: string; readonly role: Role };
}

/** Who caps an agent's role on a repository, and to what (null: no role). */
interface LimitedBy {
  readonly accountId: number;
  readonly role: Role | null;
}

/**
 * Whose roles a people page lists (GitHub's collaborators `affiliation`): `all`, `direct` (direct
 * grants and the owner), or `outside` (direct grants to people outside the owning org).
 */
type Affiliation = "all" | "direct" | "outside";

/** `GET /reach/approvers`: the people who administer a repository, by id; at most MAX_APPROVERS. */
interface ApproversAnswer {
  readonly ids: readonly number[];
}

/** A team that can be asked to review. */
interface AskableTeam {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
}

/** `GET /reach/assignable`: who an issue or pull request may be assigned to, by id. */
interface AssignableAnswer {
  /** By id; at most 500, with `readers`. */
  readonly ids: readonly number[];
  /** Whoever else has a role, by id: they can be asked to review. None unless asked for (`?reviews=1`), or below triage. */
  readonly readers: readonly number[];
  /** The org's teams that can open it, for a reader inside the org. None unless asked for (`?reviews=1`). */
  readonly teams: readonly AskableTeam[];
  /** The scan stopped at a bound (500 kept, or 2,000 ranked) with candidates left. */
  readonly more: boolean;
}

/** An agent with "all of" the owner's repositories that's kept out of this one. */
interface ShutOut {
  readonly accountId: number;
  readonly maker: number;
  readonly person?: number;
}

/** `GET /reach/people`: a page by login, case-insensitive. */
interface PeopleAnswer {
  readonly people: readonly Person[];
  /**
   * For the repository's administrators, the agents of this page that would act with their maker's
   * role here but are shut out (DELETE /reach/access), with who made each and the person at the top
   * of its chain, where this Tenant knows it: PUT lets one back in.
   */
  readonly shutOut: readonly ShutOut[];
  /** The cursor after this page; null at the end. A page may be short, or empty, with more to come. */
  readonly next: string | null;
  /**
   * The reader is outside the owning org and can't write: roles through the org and its teams
   * aren't shown (only direct grants and the owner), as main's people page and GitHub's list do.
   */
  readonly trimmed: boolean;
  /**
   * With `affiliation=direct`: where the reader's own role comes from, highest first, since the list leaves out
   * whoever isn't added directly. Absent on this read's other lists, which have the reader's own row.
   */
  readonly you?: readonly Source[];
  /** With `affiliation=direct`, for the repository's administrators: who gets in, or may soon, without being on that list. */
  readonly beside?: Beside;
}

/** Who a repository's list of those added directly leaves out, that its administrators should know of. */
interface Beside {
  /** Its live invitations, not accepted yet: of its newest BESIDE_LOOKED. */
  readonly invited: number;
  /** An agent has a role on every repository of the owner's, this one included. */
  readonly everywhere: boolean;
}

/** An agent that loses what it has as "all of" is taken from one above it. */
interface Loser {
  readonly accountId: number;
  /** Null where this Tenant doesn't know it: another owner's agent. */
  readonly login: string | null;
  /** The role it has on every repository here itself, which goes; null for none. */
  readonly role: Role | null;
  /** The repositories it has a role on by itself that it loses, counted to 100. */
  readonly repositories: number;
}

/** What goes and what stays when "all of" is taken from an agent, by repository, each named without its owner. */
interface LosingBy {
  /** Where this page's agents lose a role of their own: the most agents first, LOSING_NAMED of them at most. */
  readonly loses: readonly { readonly name: string; readonly agents: number }[];
  /** How many more such repositories there are. */
  readonly more: number;
  /** Where the agent itself keeps the role it was given there, by name. */
  readonly keeps: readonly string[];
  /** Whether it keeps more than are named. */
  readonly keepsMore: boolean;
}

/** `GET /reach/agents/:accountId/all/losing`: an agent's "all of" here, and who below loses what with it. */
interface LosingAnswer {
  /** Null, as `givenAt`, where it has none: then nobody loses anything. */
  readonly role: Role | null;
  readonly givenAt: number | null;
  readonly agents: readonly Loser[];
  /** The cursor after this page; null at the end. A page may be short, or empty, with more to come. */
  readonly next: string | null;
  /**
   * By repository, for whoever owns them, on the first page: an agent above isn't told names, since one below it may
   * work where it can't read. Null otherwise.
   */
  readonly by: LosingBy | null;
  /** False while some agent's makers aren't known here, so there may be one below that this doesn't name. */
  readonly known: boolean;
}

/** `GET /reach/everywhere`: the agents with a role on every repository here, highest role first, then by login. */
interface EverywhereAnswer {
  readonly agents: readonly {
    readonly accountId: number;
    readonly login: string | null;
    readonly role: Role;
    /** Who made it, a person or an agent; null where this Tenant doesn't know. */
    readonly maker: {
      readonly accountId: number;
      readonly login: string | null;
    } | null;
    readonly givenAt: number;
  }[];
  /** How many there are, on every page. */
  readonly total: number;
  readonly next: string | null;
}

/** The refusals reach's writes make, as HttpError `type`s. */
type Refusal =
  | "last-owner"
  | "has-owner"
  | "owners-changed"
  | "not-a-user"
  | "not-a-member"
  | "not-the-invitee"
  | "invitation-expired"
  | "chain-too-long"
  | "too-many-ids"
  | "too-many-slugs"
  | "too-many-pairs";

/** `GET /reach/members`: a page after an account id. */
interface PageQuery {
  readonly after: number;
  /** 1–100. */
  readonly limit: number;
  /** Items to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** A page of who has access to a repository: of one the directory says is deleted, for a site administrator's export. */
interface AccessPageQuery extends PageQuery {
  readonly deleted?: boolean | undefined;
}

/** `GET /reach/members`: a page after an account id; with `role`, only owners or only members. */
interface MembersQuery extends PageQuery {
  readonly role: MemberRole | null;
  /**
   * `login`: by login, case-insensitive, resuming after `cursor` (GitHub's order for an org's
   * people); absent or `id`: by account id after `after`.
   */
  readonly sort?: "id" | "login";
  readonly cursor?: string | null;
}

/**
 * A member as the members list answers it: an active member, and whether its membership is public
 * (GitHub's: shown to strangers, set by that member alone; private until they make it public).
 */
interface ListedMember extends Member {
  readonly public: boolean;
}

interface MembersAnswer {
  readonly members: readonly ListedMember[];
  /** By id: the next page's `after`; null at the end, and when sorted by login. */
  readonly next: number | null;
  /** By login: the next page's `cursor`; null at the end, and when sorted by id. */
  readonly cursor: string | null;
  /** How many members the org has in all, of the role asked if one was. */
  readonly total: number;
}

interface TeamsAnswer {
  readonly teams: readonly Team[];
  readonly next: number | null;
  /** How many teams the org has. */
  readonly total: number;
}

interface PeopleQuery {
  readonly repoId: number;
  readonly affiliation: Affiliation;
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
  /** People to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/**
 * `GET /reach/people/by-role`: Members' groups, highest role first, people before agents. Without
 * `role`, each group's first rows; with it, that group alone, a page after `after`.
 */
interface PeopleByRoleQuery {
  readonly repoId: number;
  /** One group (null: those an agent's owner or chain caps to nothing); absent: every group. */
  readonly role?: Role | null | undefined;
  /** A group's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100: a group's page, when `role` is given. */
  readonly limit: number;
  /** Only logins with this in them, in any case; absent: everyone. */
  readonly find?: string | undefined;
  /** Only agents with a role on every repository of the owner's (a source of kind `all`). */
  readonly everywhere?: boolean | undefined;
  /** A ref, whole (`refs/heads/main`): how many of those who can write here can write to it is said (`writers`). */
  readonly ref?: string | undefined;
  /** Only those who can write to `ref`. */
  readonly writesRef?: boolean | undefined;
}

/** One of Members' groups: a role, its people as they act here, and the cursor for more of them. */
interface PeopleGroup {
  readonly role: Role | null;
  readonly people: readonly Person[];
  /** For more of this group, as `after` with its `role`; null when there are no more. */
  readonly next: string | null;
  /** How many are in the group; null when this read didn't look at all of them. */
  readonly total: number | null;
}

interface PeopleByRoleAnswer {
  /** Highest role first; a group with nobody in it, and nothing to follow, is left out. */
  readonly groups: readonly PeopleGroup[];
  /** How many of them are here by a role on every repository of the owner's; null where they weren't all read. */
  readonly everywhere: number | null;
  /**
   * Of those who can write here, how many can write to `ref`, and how many only elsewhere: their limit on refs leaves it
   * out, or one on an agent above them does. A rule on the branch isn't counted: it asks the same of them all. Absent
   * without `ref`, where they weren't all read, and on a trimmed page.
   */
  readonly writers?:
    | { readonly ref: number; readonly elsewhere: number }
    | undefined;
  /** As PeopleAnswer's, for the people this read looked at. */
  readonly shutOut: readonly ShutOut[];
  readonly trimmed: boolean;
  /** Where the reader's own role comes from, highest first: their row may be past what's shown. Absent with no role. */
  readonly you?: readonly Source[];
}

/** `GET /reach/users`: the Users list, a page at a time by login. */
interface UsersQuery {
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
}

/**
 * Where someone stands in the Tenant itself, apart from repositories: its `person` (a person's
 * Tenant), an `agent` of the Tenant's account (an agent's owner is the person, or the org), or an
 * org's `owner` or `member`. Null for someone here only by grants.
 */
type Standing = "person" | "agent" | "owner" | "member";

/** One row of the Users list. */
interface User {
  readonly accountId: number;
  readonly standing: Standing | null;
  /**
   * The role held on every repository here: admin for the person and an org's owner, the base role
   * for an org's member, an agent's role on "all of" them where it was given one, else null.
   */
  readonly all: Role | null;
  /**
   * Up to USERS_REPOS repositories where a direct grant (or a person's team) gives more than `all`, highest role
   * first, then by id; only ones the viewer can see, unless the viewer is an owner.
   */
  readonly repos: readonly { readonly repoId: number; readonly role: Role }[];
  /** Whether more such repositories follow. */
  readonly more: boolean;
}

interface UsersAnswer {
  readonly users: readonly User[];
  /** The next page's `after`; null at the end. A page may be short, even empty, with more to follow. */
  readonly next: string | null;
}

/**
 * `GET /reach/invitations`'s filters: only an org's (`kind: "org"`) or repositories' (`"repo"`),
 * and only one repository's; absent, every invitation the viewer may see.
 */
interface InvitationsQuery {
  readonly kind?: "org" | "repo";
  readonly repoId?: number;
}

/** An invitation as GET /reach/invitations lists it: whether the viewer may answer it. */
interface InvitationListed extends Invitation {
  /**
   * The viewer accepts or declines it: the invitee itself, the person who owns an invited agent, or
   * an owner of the organization that owns it.
   */
  readonly answerable: boolean;
  /**
   * For an invited agent, in one repository's list as its admins read it: the role there of the person it works for,
   * from every source, which holds it once it's accepted (githost#825); null, none, a public repository's read left out,
   * since an agent works only where its person has a role. Left out where nobody can say who that person is.
   */
  readonly personRole?: Role | null | undefined;
}

/** Most organizations owning invited agents that one GET /reach/invitations asks about (1 each). */
const MAX_OWNING_ORGS_ASKED = 4;

interface InvitationsAnswer {
  /** The first 100 by id the viewer may see. */
  readonly invitations: readonly InvitationListed[];
  /** Whether more the viewer may see follow (the list isn't paged: answer or withdraw some). */
  readonly more: boolean;
  /**
   * Whether some invited agents' organizations went unasked (past MAX_OWNING_ORGS_ASKED, or past
   * the directory's lookup): an owner of one of those may be missing its agents' invitations here.
   */
  readonly omitted: boolean;
  /**
   * Whether the viewer administers what was asked: an owner (on a token and grant for every
   * repository), or with `repoId`, that repository's admin. A repository's own list is its admins'
   * (docs/api/v3.md, `members:admin`), so REST answers anyone else 404, as for a name that isn't.
   */
  readonly administers: boolean;
}

/** `POST /reach/teams`: a new team; the Tenant picks its id. */
interface TeamCreate {
  readonly slug: string;
  readonly name: string;
}

/** One of a team's members and its role there (a type, so a SQL row can be one). */
type TeamMember = {
  readonly accountId: number;
  readonly role: TeamRole;
};

/** `PUT /reach/teams/:teamId/members/:accountId`: the role to set; none adds a member, or keeps the role it has. */
interface TeamMemberPut {
  readonly role?: TeamRole;
}

/** `GET /reach/teams/:teamId/members` (`?role=` keeps those with it): the page's ids, and each with its role. */
interface TeamMembersAnswer {
  readonly accountIds: readonly number[];
  readonly members: readonly TeamMember[];
  readonly next: number | null;
}

/**
 * `GET /reach/teams/by-slug/:slug`: the team, and whether `?account=` is on it and as what (null
 * when not asked; `role` null too when it isn't on it).
 */
interface TeamNamedAnswer {
  readonly team: Team;
  readonly onTeam: boolean | null;
  readonly role: TeamRole | null;
}

/**
 * `GET /reach/repos/:repoId/grants`: a repository's direct grants as they hold now, for its export: each
 * role as withdrawal marks leave it, and a row they withdraw left out.
 */
interface GrantsAnswer {
  readonly grants: readonly (GrantPut & {
    readonly accountId: number;
    /**
     * The first agent of the tree that gave it (access.giver_root), where an agent did; null when a
     * person did. A restore gives it back, or the agent would count as itself in a required review.
     */
    readonly giverRoot: number | null;
  })[];
  /** The last account's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** `GET /reach/repos/:repoId/shut-out`: the agents kept out of a repository, for its export. */
interface ShutOutAnswer {
  readonly accountIds: readonly number[];
  /** The last account's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** `GET /reach/repos/:repoId/returning`: who gets access back when a deleted repository is restored. */
interface ReturningAnswer {
  /** Those with a role on it alone, people before agents. */
  readonly accounts: readonly {
    readonly accountId: number;
    readonly role: Role;
  }[];
  readonly teams: readonly {
    readonly slug: string;
    readonly name: string;
    readonly role: Role;
  }[];
  /** What every member of its organization has on each of its repositories; null for none, or a person's. */
  readonly base: Role | null;
  /** How many agents reach it by a role on all of the owner's repositories. */
  readonly all: number;
  /** How many invitations to it can still be accepted once it's back. */
  readonly invited: number;
  /** There's more of one of these than is said here. */
  readonly more: boolean;
}

/** `GET /reach/repos/:repoId/teams`: the teams granted a repository, and their roles. */
interface RepoTeamsAnswer {
  readonly teams: readonly (Team & { readonly role: Role })[];
  /** The last team's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** A repository a team is granted, with the facts GitHub's repository shape needs. */
type TeamRepo = {
  readonly repoId: number;
  readonly name: string;
  readonly visibility: string;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
  readonly role: Role;
};

/** `GET /reach/team-slugs/:slug/repos`: a team's repositories by id, and its role on each. */
interface TeamReposAnswer {
  readonly repos: readonly TeamRepo[];
  /** The last repository's id when another page may follow (`after`), else null. */
  readonly next: number | null;
}

/** A CountsAs as kept or sent (JSON, parsed); null where it isn't one: the account itself. */
function countsAsOf(v: unknown): CountsAs | null {
  return typeof v === "object" &&
    v !== null &&
    "accountId" in v &&
    typeof v.accountId === "number" &&
    "login" in v &&
    typeof v.login === "string"
    ? { accountId: v.accountId, login: v.login }
    : null;
}

/** The account a required review counts `accountId` as. */
const countedAs = (
  accountId: number,
  countsAs: CountsAs | null | undefined,
): number => countsAs?.accountId ?? accountId;

export type {
  EverywhereAnswer,
  LosingAnswer,
  LosingBy,
  MadeAnswer,
  MadeBy,
  AgentKey,
  AgentKeyAccount,
  AgentKeyUses,
  AgentKeysThrough,
  AgentKeyRepo,
  KeysBy,
  KeysByRepo,
  KeyUseGiven,
  AccountKeyQuery,
  AccountKeysAdmit,
  AccountKeysAdmitted,
  AgentKeyName,
  AgentKeyNames,
  RepoKeys,
  KeyGrant,
  KeyQuery,
  AgentKeys,
  KeyRefusal,
  KeyStanding,
  KeySaverQuery,
  KeySaverAnswer,
  TeamRepo,
  TeamReposAnswer,
  MembersQuery,
  TeamCreate,
  TeamMember,
  TeamMemberPut,
  TeamMembersAnswer,
  TeamNamedAnswer,
  TeamRole,
  RepoTeamsAnswer,
  PageQuery,
  AccessPageQuery,
  MembersAnswer,
  TeamsAnswer,
  PeopleQuery,
  PeopleByRoleQuery,
  PeopleGroup,
  UsersQuery,
  Standing,
  User,
  UsersAnswer,
  InvitationsQuery,
  InvitationsAnswer,
  InvitationListed,
  Role,
  MemberRole,
  RoleQuery,
  CappedBy,
  CountsAs,
  RoleAnswer,
  GrantScope,
  AgentState,
  AgentStop,
  StandingAnswer,
  WhichBody,
  Leaving,
  WhichAnswer,
  TeamsWhichBody,
  TeamsAsked,
  TeamsWhichAnswer,
  TeamsExpandBody,
  TeamsExpandAnswer,
  RolesBody,
  RolesAnswer,
  MentionedQuery,
  MentionedAnswer,
  BulkAccessBody,
  NamedAnswer,
  NamedRefusal,
  WritersBringAnswer,
  BaseOnlyAnswer,
  BaseLosses,
  NamedBody,
  MemberPut,
  Member,
  ListedMember,
  PublicPut,
  PublicAnswer,
  BasePut,
  TeamPut,
  Team,
  GrantPut,
  GrantsAnswer,
  ReturningAnswer,
  ShutOutAnswer,
  GrantChange,
  InvitationKind,
  InvitationAsk,
  InvitationCreate,
  Invitation,
  Source,
  Affiliation,
  LimitedBy,
  ShutOut,
  Person,
  Beside,
  PeopleAnswer,
  PeopleByRoleAnswer,
  ApproversAnswer,
  AskableTeam,
  AssignableAnswer,
  Refusal,
};
export {
  countedAs,
  countsAsOf,
  MAX_MENTION_TEAMS,
  MAX_TEAM_MENTION_PAGE,
  MAX_BULK_GRANTS,
  MAX_CHAIN,
  MAX_ROLES_ACCOUNTS,
  MAX_ROLES_REPOS,
  chainsOf,
  MAX_OPENS,
  MAX_WHICH,
  MAX_OWNING_ORGS_ASKED,
  ROLES,
  isRole,
  TEAM_ROLES,
  isTeamRole,
};
