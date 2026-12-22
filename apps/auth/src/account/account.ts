// The Account Domain's composing aspect: the account, one object per account, addressed by the id
// the directory issued (ARCHITECTURE.md, "Who owns which data"). Users,
// organizations and agents are one Domain with a kind. An organization's membership, teams, base
// role and invitations are its Tenant's, never this Domain's.
//
// This file holds the aspect's entity types, the wire types of its routes (the contract its callers
// code against) and the Domain's Context.

import type * as Audit from "@githost/lib/audit";
import type * as Agents from "../agents/agents.ts";
import type { Reads } from "@githost/directory/d1";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Given } from "@githost/lib/agent-roles";
import type * as Budget from "../budget/budget.ts";
import type { Env } from "../cloudflare.ts";
import type * as RateLimitMemory from "../ratelimit/ratelimit-memory.ts";
import type { Caller } from "../route-guard.ts";
import type * as Session from "../session/session.ts";

/** An account's address: the id the directory issued. Its object is `"a" + accountId`. */
interface AccountRef {
  readonly accountId: number;
}

type AccountType = "User" | "Organization" | "Bot";

/** What every kind of account's Def has. Its id comes from the directory before construction. */
interface AccountDefBase extends AccountRef {
  readonly login: string;
  readonly name: string;
  readonly siteAdmin: boolean;
}

/** A person. */
interface AccountUserDef extends AccountDefBase {
  readonly type: "User";
  readonly ownerId: null;
}

/** An organization. Its membership and policy are its Tenant's. */
interface AccountOrganizationDef extends AccountDefBase {
  readonly type: "Organization";
  readonly ownerId: null;
}

/** An agent, owned by a person or an organization, fixed at creation. */
interface AccountBotDef extends AccountDefBase {
  readonly type: "Bot";
  readonly ownerId: number;
}

/** What defines an account, by its kind. */
type AccountDef = AccountUserDef | AccountOrganizationDef | AccountBotDef;

/** What every kind's Val adds to its Def. */
interface AccountValFields {
  readonly bio: string;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  /**
   * An agent made as a placeholder for an identity from before githost (POST /agents/placeholders):
   * retired from the start, and never revived or empowered. Its `createdAt` is the identity's, shown
   * only; when it was really made is its audit log's. False for everyone else.
   */
  readonly placeholder: boolean;
  /**
   * A stand-in: a person nobody signs in as, whom the site's administrators act as (githost#747). Decided as
   * the account is made and never changed after. False for everyone else.
   */
  readonly standIn: boolean;
  /**
   * The time zone a person's browser was last in as they opened a page (an IANA name): what starts for them on
   * githost's machines keeps its time by it (githost#864). Null until a page says, for everyone but a
   * person, once they're retired, and to anybody else who reads the account.
   */
  readonly zone: string | null;
}

/** The whole account: what the account itself, its person owner and an administrator see. */
type AccountVal = AccountDef & AccountValFields;

/** What anyone may see of an account. */
interface AccountPublicView {
  readonly accountId: number;
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly bio: string;
  readonly createdAt: number;
  readonly retiredAt: number | null;
  /** An agent's owner (a person or an organization); null for everyone else. */
  readonly ownerId: number | null;
  /** When the account was revoked (an agent stopped by its owner); null while it isn't. */
  readonly revokedAt: number | null;
  /** A site administrator: shown to anyone, as GitHub's `site_admin` is. A display copy, never authority. */
  readonly siteAdmin: boolean;
  /** An imported identity's placeholder (AccountValFields), so it reads as what it is. */
  readonly placeholder: boolean;
}

/**
 * POST / (construction), from auth's own create. The id and login were claimed in the directory
 * first. siteAdmin is never set at construction; the first administrator's claim sets it after.
 */
type AccountCreateBody =
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "User";
      readonly name: string;
      /** The profile's bio from the start (a site administrator's); "" when absent. */
      readonly bio?: string | undefined;
      /** The site administrator who made it; absent when the person joined. */
      readonly madeBy?: number | undefined;
      /** A stand-in (AccountValFields); only a site administrator makes one. */
      readonly standIn?: boolean | undefined;
    }
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "Organization";
      readonly name: string;
      /** Its description from the start; "" when absent. */
      readonly bio?: string | undefined;
      /**
       * The person creating it, who becomes its owner as its Tenant is constructed; null for one
       * with no owner yet: the built-in acceptance org, or one a site administrator makes
       * (its owners are added after it). auth decides; only auth constructs.
       */
      readonly firstOwner: number | null;
    }
  | {
      readonly accountId: number;
      readonly login: string;
      readonly type: "Bot";
      readonly name: string;
      readonly ownerId: number;
      /** What it's given at its home, delivered there at version 0; null: nothing. */
      readonly given: Given | null;
      /** What it may start agents on; null: any. */
      readonly models: readonly string[] | null;
      readonly effort: string | null;
      /** Whether it may make and start agents (githost#530). */
      readonly mayStart: boolean;
      /** Who made it: its person owner, or another of the owner's agents. */
      readonly creatorId: number;
      /** Its chain, creator first, up to the root (at most lib's MAX_CLAIMS_CHAIN). */
      readonly chain: readonly number[];
      /** The budget it starts with, in micro-dollars; null or absent: none. */
      readonly budget?: number | null | undefined;
      /** The budget it spends from without one of its own: its maker's, when an agent made it. */
      readonly budgetId?: number | undefined;
      /** A placeholder's (its owner's POST /agents/placeholders): nothing given, no budget, retired at once. */
      readonly placeholder?: AccountPlaceholder | undefined;
    };

/** How a placeholder is made: the identity's own time, shown, and who really made it, recorded. */
interface AccountPlaceholder {
  /** The identity's creation, shown as the account's: never after it was really made. */
  readonly createdAt: number;
  /** Who made it: an owner of its organization, or one of its agents that may start agents. */
  readonly by: number;
}

/** PATCH /: the fields a profile change may name; an absent one is unchanged. */
interface AccountProfileChange {
  readonly name?: string | undefined;
  readonly bio?: string | undefined;
}

/** GET /: everything for the account itself, its person owner or an administrator; else the public view. */
type AccountView = AccountVal | AccountPublicView;

/**
 * GET /whoami: the caller's own account, its current session and its budget, in one answer from the
 * one object that holds all three (mcp's whoami tool). Only the account itself asks it.
 */
interface AccountWhoAmI {
  readonly account: AccountVal;
  /** An agent's current session; null for a person, or an agent with none. */
  readonly session: Session.View | null;
  /** An agent's budget; null for a person. */
  readonly budget: Budget.State | null;
  /**
   * Whether an agent may start agents, and on what, so it sees the wall before it meets it. Null for a
   * person.
   */
  readonly starts: Agents.Starts | null;
}

/**
 * The Domain's loaded state, kept on the object across requests (backend-types): what outlives a
 * unit of work, so never a Reads.
 */
interface AccountKept {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** This object's name, `a<accountId>`, from its row: the runtime may start it without one. */
  readonly selfName: string;
  /** The account row: every write that changes it reassigns it. */
  entity: AccountVal;
  /** The queued message running now, if any (lib's actor queue). */
  activeStream: AbortController | undefined;
  /** The rate limits' buckets, leases and caps, held for this wake (ratelimit-memory.ts). */
  readonly rate: RateLimitMemory.Memory;
}

/**
 * The Domain's state for one unit of work (a fetch, or an actor-queue message): what every aspect's
 * ops read and write. The kept state, and the unit's one Reads of each D1 database
 * (packages/directory d1.ts), made where the unit starts (AccountDomain), passed down, and never
 * kept past it.
 */
interface AccountContext extends AccountKept {
  /** The unit's one Reads of the directory. */
  readonly directory: Reads;
  /** The unit's one Reads of the sign-in database. */
  readonly signin: Reads;
}

/** The Context, and who is calling (route-guard.ts): what a route's ops take. */
interface AccountContextAccess {
  readonly context: AccountContext;
  readonly caller: Caller;
  /** The request's id, carried into the seals it signs. */
  readonly rid: string;
  /**
   * Who the caller is to this agent, as another object said it during this request, by question
   * (AccountOps.askOnce). Only a read that judges several things at once sets it (GET /page): a
   * change judges with an answer of its own.
   */
  readonly asked?: Map<string, Promise<unknown>>;
  /** The press a program's start follows from, where that start is the caller: what it changes joins that act. */
  readonly press?: Audit.Cause | undefined;
  /** How the caller was let in, and why they came: noted by AccountOps.letInAsAdmin, read as an act is written. */
  readonly admitted: Audit.Admitted;
}

/** Whether this account is a site administrator: PUT /site-admin's body. */
interface AccountSiteAdmin {
  readonly siteAdmin: boolean;
}

/** GET /site-admin: whether this account is a site administrator (auth's own check). */
interface AccountSiteAdminView extends AccountSiteAdmin {
  /**
   * Whether what they made as one still stands on them: an administrator, their account live, and with
   * `?token=` that token of theirs live too.
   */
  readonly acts: boolean;
}

/** POST /site-admin/tokens: a token an administrator made for a stand-in, for their own audit log. */
interface AccountStandInToken {
  readonly accountId: number;
  readonly login: string;
  readonly tokenId: string;
  readonly expiresAt: number | null;
  readonly cause: Audit.Cause;
}

/** The SQL row: siteAdmin as 0 or 1. */
type AccountRow = {
  readonly accountId: number;
  readonly login: string;
  readonly type: AccountType;
  readonly name: string;
  readonly bio: string;
  readonly siteAdmin: number;
  readonly ownerId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly placeholder: number;
  readonly standIn: number;
  readonly zone: string | null;
};

function fromAccountRow(row: AccountRow): AccountVal {
  const base = {
    accountId: row.accountId,
    login: row.login,
    name: row.name,
    bio: row.bio,
    siteAdmin: row.siteAdmin !== 0,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    retiredAt: row.retiredAt,
    placeholder: row.placeholder !== 0,
    standIn: row.standIn !== 0,
    zone: row.zone,
  };
  // The table's CHECK ties ownerId to Bot; a row that breaks it is a bug, not a kind.
  if (row.type === "Bot" && row.ownerId !== null)
    return { ...base, type: "Bot", ownerId: row.ownerId };
  if (row.type !== "Bot" && row.ownerId === null)
    return { ...base, type: row.type, ownerId: null };
  throw new Error("account: a row whose owner doesn't match its kind");
}

/** The prefix of an Account object's name, and of its entry in a seal's `aud`. */
const ACCOUNT_NAME_PREFIX = "a";

/** The object name (and `aud` entry) of the account `ref`. */
function accountObjectName(ref: AccountRef): string {
  return ACCOUNT_NAME_PREFIX + String(ref.accountId);
}

/** The most characters of a profile's name and bio (main's). */
const MAX_NAME = 200;
const MAX_BIO = 160;

export type {
  AccountRow as Row,
  AccountRef as Ref,
  AccountType as Type,
  AccountDef as Def,
  AccountUserDef as UserDef,
  AccountOrganizationDef as OrganizationDef,
  AccountBotDef as BotDef,
  AccountValFields as ValFields,
  AccountVal as Val,
  AccountPublicView as PublicView,
  AccountCreateBody as CreateBody,
  AccountPlaceholder as Placeholder,
  AccountProfileChange as ProfileChange,
  AccountView as View,
  AccountWhoAmI as WhoAmI,
  AccountContext as Context,
  AccountKept as Kept,
  AccountContextAccess as ContextAccess,
  AccountSiteAdmin as SiteAdmin,
  AccountSiteAdminView as SiteAdminView,
  AccountStandInToken as StandInToken,
};
export {
  fromAccountRow as fromRow,
  ACCOUNT_NAME_PREFIX as NAME_PREFIX,
  accountObjectName as objectName,
  MAX_NAME,
  MAX_BIO,
};
