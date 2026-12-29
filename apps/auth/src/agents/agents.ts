// The agents and tree aspects' wire types: an owner's agents, kept in the owner's own object, and
// who made whom. An owned agent has no directory row: its name is UNIQUE among the owner's live
// agents, and its id comes from a block the owner takes from the directory.

import type { OrgsWithoutOwner } from "@githost/directory/org-owners";
import { EFFORTS, isModelName } from "@githost/lib/agent-model";
import type { Given } from "@githost/lib/agent-roles";
import { MAX_LIMIT_MODELS } from "@githost/lib/start-limits";
import { utf8Length } from "@githost/lib/bytes";
import {
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  TOKEN_PERMISSIONS,
} from "@githost/lib/claims";
import type * as Audit from "@githost/lib/audit";
import type * as Budget from "../budget/budget.ts";
import type * as Credential from "../credential/credential.ts";
import type * as Session from "../session/session.ts";
import type * as Stop from "../stop/stop.ts";

/** GET /agents/:name's answer: the live agent `owner/name` names. */
interface AgentsKey {
  readonly accountId: number;
  readonly ownerId: number;
  /** The name within its owner. */
  readonly name: string;
  /** `owner/name`, as mentions and URLs write it. */
  readonly login: string;
  readonly revoked: boolean;
}

/** The models an agent may start agents on, by exact name, and the most effort; null: any. */
interface AgentsLimits {
  readonly models: readonly string[] | null;
  readonly effort: string | null;
}

/**
 * What an agent's own Account keeps of what it may do. Which repositories it works in, and as what, its
 * roles say, at each one's owner's (githost#734). `version` goes up whenever something is taken from the
 * agent (a token revoked, a stop, an end), and auth delivers it to the agent's home Tenant before that
 * answers, so a seal with an older version is refused on its next request (401 `grant-stale`).
 */
interface AgentsStanding extends AgentsLimits {
  readonly version: number;
  /** Whether it may make and start agents (githost#530), for itself alone. */
  readonly mayStart: boolean;
}

/** GET and PUT /starts: whether the agent may start agents, and on what. */
type AgentsStarts = Omit<AgentsStanding, "version">;

/** GET /starts as auth reads another agent's: `halted`, it's stopped, retired or revoked, so it does nothing now. */
type AgentsStartsNow = AgentsStarts & { readonly halted: boolean };

/** PUT /starts' body: what's left out stays as it is. */
interface AgentsStartsBody {
  readonly mayStart?: boolean | undefined;
  readonly models?: readonly string[] | null | undefined;
  readonly effort?: string | null | undefined;
}

/**
 * How many owners' repositories one making may name (githost#648): each owner's Tenant is asked twice, to
 * check and then to give, so this bounds the making's calls.
 */
const MAX_NAMED_OWNERS = 2;

/** POST /agents: a new agent of the owner this object is, made by the caller. */
interface AgentsCreateBody {
  /** The name within its owner (`owner/name`'s second part). */
  readonly name: string;
  /** Its display name; null: the name. */
  readonly displayName: string | null;
  /**
   * What it may spend, in micro-dollars; null: no limit of its own. Out of its creator's headroom when
   * an agent makes it (required when that agent has a budget).
   */
  readonly budget: number | null;
  /**
   * The role it's given, and where: null, nowhere, by a person; what its maker has, by an agent, which
   * never gives more than it has either way.
   */
  readonly given: Given | null;
  /** What it may start agents on: within its maker's, by an agent, and its maker's where null. */
  readonly models: readonly string[] | null;
  readonly effort: string | null;
  /**
   * Whether it may make and start agents (githost#530): on unless the maker says off. An agent's
   * maker is always on, since it couldn't make otherwise, so this never gives more than it has.
   */
  readonly mayStart: boolean;
  /**
   * Which of its person's Codespaces secrets it's given, by name, beside those for all their agents
   * (githost#159); an agent gives only what it uses itself. None for an organization's agent, whose secrets
   * follow its repositories.
   */
  readonly secrets: readonly string[];
  /**
   * False: make it with no token, for a caller that starts it and has nobody to show one to
   * (githost/program#191). Its session gets a credential of its own.
   */
  readonly firstToken?: false | undefined;
  /**
   * It's started next, on this runner (null: none named): 422 where that start would have nowhere to go, and
   * nothing is made (program#492).
   */
  readonly start?: { readonly runner: string | null } | undefined;
}

/** POST /repositories' answer: those named that it wasn't given after all. */
type AgentsNamedView = Pick<AgentsCreatedWithoutToken, "notGiven">;

/** POST /agents' answer where no first token was asked for. */
interface AgentsCreatedWithoutToken {
  readonly agent: AgentsKey;
  /** Who made it, up to the root: its creator first. */
  readonly chain: readonly number[];
  /**
   * The repositories its person named that it wasn't given, though they could have been when asked just
   * before (githost#648): given from the repository's Access page; "all" when that's what was named. Empty
   * nearly always.
   */
  readonly notGiven: Given["repos"];
}

/** POST /agents' answer: the agent, and its first token, shown once. */
interface AgentsCreated extends AgentsCreatedWithoutToken {
  readonly token: Credential.TokenCreated;
}

/**
 * POST /agents/placeholders: at an organization, a placeholder agent for an identity from before
 * githost (an import's author). Made already retired, with no credential, role or budget.
 */
interface AgentsPlaceholderBody {
  /** Its name within the organization, as an agent's (reserved names refused). */
  readonly name: string;
  /** The identity's own creation, shown as the agent's: not ahead of now. Null: now. */
  readonly createdAt: number | null;
}

/** POST /agents/placeholders' answer: the placeholder, and whether this call made it. */
interface AgentsPlaceholderMade {
  readonly agent: AgentsKey;
  /** False when a placeholder of that name was there already (the call is idempotent). */
  readonly created: boolean;
}

/** POST /agents/by-admin, at the owner (S(api, admin)): an agent a site administrator makes for them. */
interface AgentsAdminCreateBody {
  readonly name: string;
  readonly displayName: string | null;
  /** Whether to make its first token (shown once). */
  readonly token: boolean;
}

/** POST /agents/by-admin's answer: the agent, and its token when asked for. */
interface AgentsAdminMade {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated | null;
}

/** An agent in its owner's list (GET /agents). */
interface AgentsListed {
  readonly key: AgentsKey;
  readonly displayName: string;
  readonly createdAt: number;
  /** Who made it: a person, or another of this owner's agents. */
  readonly creatorId: number | null;
  /** An org's agent that's stopped, as TreeStopped: the person its chain starts from is no longer a member. */
  readonly creatorLeft: boolean;
  readonly session: Session.Compact;
  readonly usage: Session.Listed | null;
  /** Null with `spendWithheld`: the reader doesn't read its statuses, so not what it spends either. */
  readonly budget: Budget.State | null;
  readonly spendWithheld: boolean;
  /** It can't run now, and that's all this reader is told: neither why nor since when. */
  readonly unavailable: boolean;
  /** What its live session is on (goalKey), or null. */
  readonly goal: string | null;
  /** The stop that stands on it, or null. */
  readonly stop: Session.ListedStop | null;
  /** Whom it can't go on without, and since when, between turns or asleep; null otherwise, and where the reader isn't told why it waits. */
  readonly asks: { readonly account: number; readonly at: number } | null;
  /** When its run, stop or budget's state last changed (0: not since it was listed). */
  readonly changedAt: number;
  /** Suspended for a cause its owner can undo (a stop, a spent budget): its home Tenant's listing says. */
  readonly readyForYou: boolean;
  /** Its creator chain inside this owner, root first, itself last: the tree's order and a cursor. */
  readonly path: string;
  /** How many agents are above it here (0: made by the owner, or a person of the org). */
  readonly depth: number;
  /** How many live agents it made. */
  readonly created: number;
}

/**
 * An agent in a tree (GET /agents?tree=1): how far below its root, how many it made, and what its
 * live session is on (`owner/name#12`; null for nothing). The goal names a
 * repository the viewer may not read: whoever shows it drops those first (mcp's agents does).
 */
interface AgentsInTree extends AgentsListed {
  readonly depth: number;
  readonly children: number;
  readonly goal: string | null;
  /**
   * Whether the caller may start it (StopOps.standingOf, judged once for the page): its person
   * owner; an owner of its organization, signed in; a member heading its chain; an agent above it.
   * A site administrator's isn't counted here. Its start may still be refused, as when a stop only
   * someone else may lift stands, or an agent that may not start agents (githost#530).
   */
  readonly mayStart: boolean;
}

/** GET /agents?tree=1: a page of a tree, depth first by name. */
interface AgentsTreePage {
  readonly agents: readonly AgentsInTree[];
  /** The cursor to pass as `after` for the next page; null: the last. */
  readonly next: string | null;
  /** How many revoked ones were left out, 100 for that many or more: on the first page of those that can work. */
  readonly revoked?: number | undefined;
}

/** GET /agents?after=&limit=&creator=&state=: a page by name. */
interface AgentsPage {
  readonly agents: readonly AgentsListed[];
  /** The name to pass as `after` for the next page; null: the last. */
  readonly next: string | null;
  /** How many the whole list has: of the state or the creator asked for, or all of them. */
  readonly total: number;
  /** How many of the owner's can work, and how many are revoked. Only where a state was asked for. */
  readonly counts?:
    | { readonly active: number; readonly revoked: number }
    | undefined;
}

/** GET /tree/named?part=&limit=: the owner's agents with that anywhere in their name, revoked ones too. */
interface AgentsNamed {
  /** The name itself first, then those that start so; of each, those that can work before the revoked. */
  readonly agents: readonly AgentsListed[];
  /** How many there are, those past the limit included. */
  readonly total: number;
  /** How many of the owner's it looked through, where that isn't all of them; null: all. */
  readonly within: number | null;
}

/** A cascade under way: a retirement moving its children up and handing its work back, or a revocation. */
type TreeCascade =
  | {
      readonly kind: "retire";
      readonly startedAt: number;
      readonly phase: "children" | "work";
      readonly childrenMoved: number;
      readonly itemsHanded: number;
    }
  | {
      readonly kind: "revoke";
      readonly startedAt: number;
      readonly revoked: number;
    };

/**
 * Why an agent is stopped. Someone stopped it: it may only save its work until it's started
 * again (src/stop/). Or its creator left: an organization's agent does at most what each of its
 * chain may there, so when the person its chain starts from leaves, it can do nothing, and the
 * organization stops it (SessionOps.stopCreatorLeft) until an owner adopts it or starts it again. Until
 * that stop is here, the organization's Tenant is asked.
 */
type TreeStopped =
  | {
      readonly reason: "stopped";
      readonly at: number;
      readonly by: string;
      /** What they stopped it as, which says who may start it again. */
      readonly rank: Stop.Rank;
      /** Absent with `whyWithheld`, where the reader's token doesn't read what's said of an agent's work (session/reading.ts), here and in `stops`. */
      readonly why?: string | undefined;
      readonly whyWithheld?: true | undefined;
      /** Every stop that stands on it: its own first, then each it's under with others (githost#428). */
      readonly stops: readonly (Omit<Stop.Said, "why"> & {
        readonly why?: string | undefined;
        readonly whyWithheld?: true | undefined;
      })[];
    }
  | {
      readonly reason: "creator_left";
      readonly orgId: number;
    }
  /**
   * It can't be reached now, and that's all a reader who only sees it in its owner's list is told: who stopped it, when and why are for
   * whoever may read its sessions. The why is free text, written for the people who run the agent.
   */
  | { readonly reason: "unavailable" };

/**
 * That the agent was retired: when, and who did it by login as it was then (null: auth did, for
 * nobody named). `returned` is what its budget had left, given back when it retired: to its creator
 * when that's an agent, whose budget holds it again; when a person made it, it's simply not spent. Null when it had
 * no budget. Its ledger's `return` row says the same.
 */
interface TreeRetired {
  readonly at: number;
  readonly by: string | null;
  readonly returned: number | null;
}

/** Most secrets named as an agent is made: all an account keeps (apps/repo codespaces.ts MAX_SECRETS). */
const MAX_NAMED_SECRETS = 100;

/**
 * GET /tree, at the agent's object: its place in its tree, by id (a front resolves logins and
 * repository names in one bulk read each). `stopped` says who and why to those and to an owner of its organization; to anyone else, `unavailable`.
 */
interface AgentsTree {
  readonly accountId: number;
  readonly creatorId: number | null;
  /** Creator first, up to the root. */
  readonly chain: readonly number[];
  /** Its owner, a person or an organization. */
  readonly ownerId: number;
  readonly retired: TreeRetired | null;
  /** When it was revoked; null: it isn't. Absent, as `stopped` is, for whoever doesn't see it among its owner's agents. */
  readonly revokedAt?: number | null | undefined;
  readonly cascade: TreeCascade | null;
  /** Absent for whoever doesn't see it among its owner's agents, stopped or not. Null: it isn't. */
  readonly stopped?: TreeStopped | null | undefined;
}

/** POST /retire, at the agent's object. */
interface TreeRetireBody {
  /** Why, as the owner's notice and the hand-back's record say it. */
  readonly reason: string | null;
}

/** POST /retire's answer: whether the agent was retired before this call, so a repeat can say so. */
interface TreeRetireAnswer {
  readonly already: boolean;
}

/** POST /tree/rechain, at a child whose creator retired or handed it on: it moves to `to`, heading `chain`. */
interface TreeRechainBody {
  readonly to: number;
  /** The new creator first, up to the root: the retired creator's own chain. */
  readonly chain: readonly number[];
  /** Why it moves, for the child's record of it; absent: its creator retired. */
  readonly move?: TreeRechainMove | undefined;
}

/** POST /tree/rechain's answer: whether the child moved is still working (neither retired nor revoked). */
interface TreeRechainAnswer {
  readonly live: boolean;
}

/**
 * POST /tree/below, at an agent somebody took over, from one below it: what stopped there as its chain came to be
 * headed by another person.
 */
interface TreeBelowBody {
  /** Whoever headed their chain before, who's told. */
  readonly to: number;
  readonly login: string;
  /** It had a session, which stopped. */
  readonly stopped: boolean;
  /** Its Remote Control, on that person's Claude sign-in, went off. */
  readonly remote: boolean;
  readonly at: number;
}

/** A child's move other than by its creator's retirement, as the child records it (TreeRechainBody). */
interface TreeRechainMove {
  readonly kind: TreeMoveKind;
  /** Who reassigned it; null: not known. */
  readonly byId: number | null;
  /** Its creator until now. */
  readonly from: number;
  /** The act that moved it, which its audit entries for the move are part of; null: not known. */
  readonly cause: Audit.Cause | null;
}

/** PUT /creator, at the agent's object: adopt it. The adopter is the caller, named again. */
interface TreeCreatorBody {
  readonly creatorId: number;
}

/** PUT /creator's answer: the agent's new creator, the chain it now heads, and its tokens that ended with it. */
interface TreeAdopted {
  readonly accountId: number;
  readonly creatorId: number;
  readonly chain: readonly number[];
  /**
   * Its personal tokens that ended as another person took it over: all but those that person made. Newest first; none
   * asked again, or where the same person was at the top already.
   */
  readonly endedTokens: readonly TreeEndedToken[];
}

/** A personal token of an agent's that a takeover ended. */
interface TreeEndedToken {
  readonly name: string;
  /** Who made it; null: nobody named. */
  readonly madeBy: number | null;
  readonly lastUsedAt: number | null;
}

/**
 * Why a child moves to another creator: absent, its creator retired and it moves up; "reassigned", its
 * creator handed it to another of its own agents.
 */
type TreeMoveKind = "reassigned";

/** POST /tree/children/:id/reassign, at a creator: the child is to answer to `to`, another of its own. */
interface TreeReassignBody {
  readonly to: number;
}

/** POST /tree/children/:id/reassign's answer (202): the child, and the creator it moves to. */
interface TreeReassigned {
  readonly agent: number;
  readonly to: number;
}

/** POST /tree/children, at the creator's object. */
interface TreeChildBody {
  readonly childId: number;
  /** The creator's personal token that made it, recorded with it; null: none did (or it moved). */
  readonly tokenId: string | null;
  /** It moved here and now answers to this account; nothing else is recorded. */
  readonly arrived?: true | undefined;
}

/**
 * POST /tree/making, at the agent making another, before the child's Account exists: `childId`, what
 * it's to start agents on, and the budget it's to have out of the maker's (micro-dollars; null: none).
 */
interface TreeMakingBody {
  readonly childId: number;
  /** As asked; null: the maker's own. */
  readonly models: readonly string[] | null;
  readonly effort: string | null;
  readonly budget: number | null;
  /** The maker's own token making it; null: none did. */
  readonly tokenId: string | null;
}

/** POST /tree/making's answer: what the child is constructed with. */
interface TreeMaking {
  /** The child's chain: the maker first, up to the root. */
  readonly chain: readonly number[];
  /** What the child may start agents on: what was asked, or the maker's own. */
  readonly models: readonly string[] | null;
  readonly effort: string | null;
  /** The budget the maker spends from, which the child's comes out of, or which it spends from too. */
  readonly budgetId: number;
  /** Where the maker's token came from, which the child's first token comes from too; null: nowhere else. */
  readonly origin: Credential.Origin | null;
  /** When the maker's token ends, as it stands now: the child's first token ends by then; null: never. */
  readonly tokenEndsAt: number | null;
}

/**
 * PUT /agents/listed, at the owner: the agent's row in its owner's list as of `at` (its clock):
 * revoked or live, retired (which frees its name for good), and its creator (a retirement above it
 * moves it up).
 */
interface TreeListedMark {
  readonly revoked: boolean;
  readonly retired: boolean;
  readonly creatorId: number;
  readonly at: number;
}

/** PUT /agents/listed's answer: whether the mark was newer than the last, and applied. */
interface TreeListedMarked {
  readonly applied: boolean;
}

/** POST /restore's answer: the agent, and its new token, shown once. */
interface TreeRestored {
  readonly agent: AgentsKey;
  /** Null for a site administrator who doesn't make its tokens: its person, or an owner of its organization, does. */
  readonly token: Credential.TokenCreated | null;
}

/** POST /tokens/replace's answer: the agent, and the one token it now has, shown once. */
interface AgentsReplaced {
  readonly agent: AgentsKey;
  readonly token: Credential.TokenCreated;
}

/** POST /revoke's answer: the cascade is a saga; this says it started. */
interface TreeRevoked {
  readonly accountId: number;
  readonly revokedAt: number;
  /** The organizations this leaves with no owner who can act: a person's; null for an agent, which owns none. */
  readonly withoutOwner: OrgsWithoutOwner | null;
}

/** A token's ref pattern or path entry, at most this many characters (lib's byte caps are larger). */
const MAX_GRANT_ENTRY = 256;
/** A path entry, in UTF-8 bytes, at most (lib's MAX_PATH). */
const MAX_PATH = 400;

const TOKEN_NAMES: ReadonlySet<string> = new Set(TOKEN_PERMISSIONS);

/** Why `text` can't ride in a seal (a control character, half a surrogate pair), or null. */
function unsealable(text: string): string | null {
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 0x20 || text.charCodeAt(i) === 0x7f)
      return "has a control character";
  // JSON would carry half a pair as a six-byte escape, past what the seal's bound allows a byte.
  if (/\p{Cs}/u.test(text)) return "has half of a surrogate pair";
  return null;
}

/**
 * A token's ref patterns, or the refusal's words: at most MAX_GRANT_REFS, each 1 to
 * MAX_GRANT_ENTRY bytes of UTF-8 (lib's seal counts bytes), sealable.
 */
function readRefs(value: unknown, field: string): string[] | string {
  const bad = field + ": null or at most " + MAX_GRANT_REFS + " ref patterns";
  if (!Array.isArray(value) || value.length > MAX_GRANT_REFS) return bad;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") return bad;
    if (v.length === 0 || utf8Length(v) > MAX_GRANT_ENTRY)
      return field + ": each 1 to " + MAX_GRANT_ENTRY + " bytes";
    const why = unsealable(v);
    if (why !== null) return field + ": " + JSON.stringify(v) + " " + why;
    out.push(v);
  }
  return out;
}

/**
 * A token's paths, or the refusal's words: 1 to MAX_GRANT_PATHS folders ("docs/") or
 * files ("AGENTS.md"), each 1 to MAX_PATH bytes, relative, with no wildcard and no empty, . or ..
 * segment. Repo's path matching assumes this shape.
 */
function readPaths(value: unknown, field: string): string[] | string {
  const bad =
    field +
    ": null, or 1 to " +
    MAX_GRANT_PATHS +
    ' folders ("docs/") or files ("AGENTS.md"), with no wildcards';
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_GRANT_PATHS
  )
    return bad;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string") return bad;
    const why = pathWhy(v);
    if (why !== null) return field + ": " + JSON.stringify(v) + " " + why;
    out.push(v);
  }
  return out;
}

/** Why `e` isn't a path entry, or null. */
function pathWhy(e: string): string | null {
  if (e.length === 0 || utf8Length(e) > MAX_PATH)
    return "must be 1 to " + MAX_PATH + " bytes of UTF-8";
  if (e.startsWith("/"))
    return "is relative to the repository's root: no leading slash";
  if (/[*?[\]\\]/.test(e)) return "has a wildcard; name the folder instead";
  const why = unsealable(e);
  if (why !== null) return why;
  const parts = (e.endsWith("/") ? e.slice(0, -1) : e).split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".."))
    return "has an empty, . or .. segment";
  return null;
}

/** A token's permission names to read or write, or the refusal's words. */
function readScopes(
  value: unknown,
  field: string,
): Record<string, "read" | "write"> | string {
  const bad = field + ": permission names to read or write";
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return bad;
  const levels: Record<string, "read" | "write"> = {};
  const entries: [string, unknown][] = Object.entries(value);
  for (const [name, level] of entries) {
    if (!TOKEN_NAMES.has(name) || (level !== "read" && level !== "write"))
      return bad;
    levels[name] = level;
  }
  return levels;
}

/** The models one limit names, or the refusal's words: null for any. */
function readModels(
  value: unknown,
): readonly string[] | null | { why: string } {
  if (value === null) return null;
  return Array.isArray(value) &&
    value.length <= MAX_LIMIT_MODELS &&
    value.every(isModelName)
    ? [...new Set(value)]
    : {
        why:
          "models: null for any, or at most " +
          String(MAX_LIMIT_MODELS) +
          ' models by name, such as ["claude-sonnet-5-5"]',
      };
}

/** A most effort, or the refusal's words: null for any. */
function readEffort(value: unknown): string | null | { why: string } {
  if (value === null) return null;
  return typeof value === "string" && EFFORTS.includes(value)
    ? value
    : { why: "effort: null for any, or one of " + EFFORTS.join(", ") };
}

/** What became of someone's standing in an organization: they left it, or an owner became a member. */
type AgentsStandingLost = "left" | "demoted";

/**
 * POST /agents/member-left and /agents/owner-demoted, and what their walks ask each agent: who lost
 * their standing, and when (the organization's Tenant's clock). The path says which standing, so an
 * Account on older code refuses one it doesn't know rather than take a demotion for a leaving.
 */
interface AgentsMemberLeftBody {
  readonly memberId: number;
  readonly at: number;
}

/**
 * At the organization: `agentId` was being made while the walk for `memberId`'s change of standing at
 * `at` ran, so it's asked by itself; `tell`: the owners were told what stopped without it.
 */
interface AgentsMadeMessage {
  readonly type: "agents/made";
  readonly agentId: number;
  readonly lost: AgentsStandingLost;
  readonly memberId: number;
  readonly at: number;
  readonly tell: boolean;
}

export type {
  AgentsMemberLeftBody as MemberLeftBody,
  AgentsStandingLost as StandingLost,
  AgentsKey as Key,
  AgentsLimits as Limits,
  AgentsStanding as Standing,
  AgentsStarts as Starts,
  AgentsStartsNow as StartsNow,
  AgentsStartsBody as StartsBody,
  AgentsNamedView as NamedView,
  AgentsTree as Tree,
  TreeCascade as Cascade,
  TreeStopped as Stopped,
  TreeRetired as Retired,
  AgentsCreateBody as CreateBody,
  AgentsCreatedWithoutToken as CreatedWithoutToken,
  AgentsCreated as Created,
  AgentsPlaceholderBody as PlaceholderBody,
  AgentsPlaceholderMade as PlaceholderMade,
  AgentsAdminCreateBody as AdminCreateBody,
  AgentsAdminMade as AdminMade,
  AgentsListed as Listed,
  AgentsNamed as Named,
  AgentsPage as Page,
  AgentsInTree as InTree,
  AgentsTreePage as TreePage,
  TreeRetireBody as RetireBody,
  TreeRetireAnswer as RetireAnswer,
  TreeCreatorBody as CreatorBody,
  TreeAdopted as Adopted,
  AgentsMadeMessage as MadeMessage,
  TreeEndedToken as EndedToken,
  TreeChildBody as ChildBody,
  TreeMoveKind as MoveKind,
  TreeRechainMove as RechainMove,
  TreeReassignBody as ReassignBody,
  TreeReassigned as Reassigned,
  TreeMakingBody as MakingBody,
  TreeMaking as Making,
  TreeRevoked as Revoked,
  TreeRestored as Restored,
  AgentsReplaced as Replaced,
  TreeListedMark as ListedMark,
  TreeRechainBody as RechainBody,
  TreeRechainAnswer as RechainAnswer,
  TreeBelowBody as BelowBody,
  TreeListedMarked as ListedMarked,
};
export {
  MAX_NAMED_OWNERS,
  MAX_NAMED_SECRETS,
  readEffort,
  readModels,
  readPaths,
  readRefs,
  readScopes,
};
