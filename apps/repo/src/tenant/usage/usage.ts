// The usage aspect's contract: the payer's limits and counters. Every repository a payer pays for,
// its agents' included, is in the payer's Tenant, so admission is local and exact: Repo reserves
// before accepting a push or an upload, in one transaction that serializes the payer's concurrent
// pushes, and settles when it's done. The payer's plan arrives on Account's stream
// (`account/plan`), and its limits are worked out here from PLANS. Account
// reads usage from here for billing.
import type * as PlanConfig from "@githost/lib/plan-config";
import type * as MachineTime from "../machine-time/machine-time.ts";

/** A plan's limits, or none at all (self-host's default, with plans off). */
type Limits = PlanConfig.TenantLimits;

/** What the bytes are for, which a refusal names: every one the reservations table's CHECK admits (usage/6). */
const USES = [
  "push",
  "release-asset",
  "artifact",
  "cache-entry",
  "image",
] as const;

type Use = (typeof USES)[number];

/** A warning in an answer, at 80% and 100% of a limit. */
interface Warning {
  readonly limit: "storage" | "repos" | "ci";
  readonly level: 80 | 100;
}

interface ReserveBody {
  readonly repoId: number;
  readonly bytes: number;
  readonly use: Use;
  /** Also take a repository's slot (a create, or a transfer in). */
  readonly repo?: boolean | undefined;
  /**
   * A push that only deletes refs: never refused for storage, since it adds none and is one way to
   * free some. Whatever it stores all the same is reserved like any other bytes.
   */
  readonly deletes?: boolean | undefined;
  /**
   * A push of unknown length (sent chunked): `bytes` is a guess, not its size. Past what's left, it
   * holds what's left rather than being refused for the guess; the commit asks for the rest with the
   * size it stored, and that is refused in its true numbers.
   */
  readonly guess?: boolean | undefined;
  /**
   * With `guess`, for something nobody chose to bring (closed pull requests' commits, githost#1025): it may take the
   * payer up to where warnings start and no further, counting what others hold, so a push of theirs still goes through
   * after it. Refused where they're there already. Nothing changes for a payer without a limit.
   */
  readonly spare?: boolean | undefined;
  /**
   * What the same push already holds (its start's guess), when its commit asks for the rest: a
   * refusal then names the push's whole size and what's stored without it.
   */
  readonly along?: number | undefined;
  /**
   * What's stored will reach the Tenant in the total the repository's facts tell, so there's
   * nothing to settle: room is held only when this takes the payer past 80% of its storage.
   */
  readonly counted?: boolean | undefined;
  /**
   * For a project being fetched from GitHub: a row is held whatever its size, and past MAX_FETCHING of them the answer is
   * 409 `fetching`, so one account's hundred projects come a few at a time.
   */
  readonly fetching?: boolean | undefined;
  /**
   * With `repo`, a site administrator makes it, as a restore does: how many the account may have
   * doesn't refuse it, since that can have been set below what it had. Storage is judged as ever.
   */
  readonly restored?: boolean | undefined;
  /**
   * A create by someone other than the owner (an org's member making a repository in it): the
   * Tenant refuses, 403 `forbidden`, unless they may create here. Absent: the owner's own create.
   */
  readonly creator?: number | undefined;
  /**
   * Hold nothing: only whether `creator` or `agent` may create here, refused as a create of theirs is.
   */
  readonly judge?: boolean | undefined;
  /**
   * A create by the owner's own agent: refused unless its roles, held here at its home, and
   * the people in its chain let it make repositories (ReachOps.requireMayMake).
   */
  readonly agent?: MakingAgent | undefined;
}

/** An owner's agent making a repository: its account, and the grant version its seal names. */
interface MakingAgent {
  readonly id: number;
  readonly grantVersion: number | null;
  /** Its chain: each person in it must be one who may create here. */
  readonly chain: readonly number[];
  /** What it makes. An agent that doesn't work in all of its person's repositories makes private ones only. */
  readonly makes: Makes;
  /** The name is one that a renamed or moved repository had, and still leads to it. */
  readonly moved: boolean;
}

/** A repository that only those given a role read, one that more do, or a fork, read as its parent is. */
type Makes = "private" | "open" | "fork";

/** 403 `over-limit` refuses, with the readable text (it names the largest repositories). */
interface ReserveAnswer {
  /** Empty: nothing is held, and nothing is to be settled (only with ReserveBody.counted or judge). */
  readonly reservationId: string;
  /** What's held: `bytes`, or for a guess, what was left. */
  readonly bytes: number;
  readonly warnings: readonly Warning[];
  /** What a push says while the payer's stored bytes are past 80% of its plan, whole. */
  readonly notice?: string | undefined;
}

/**
 * What a repository stores that its payer pays for, whole, and when that last changed at the
 * repository: a total told late, older than the last one heard, changes nothing.
 */
interface Stored {
  readonly bytes: number;
  readonly at: number;
}

/**
 * What a repository tells its payer's counters: its stored total, a reservation settled, a slot
 * counted or released, or that it's gone from here.
 */
interface SettleBody {
  readonly repoId: number;
  /** Names a change of `repos` that no reservation holds: a repeat of it is a no-op. */
  readonly id?: string | undefined;
  /** The reservation it settles, which no other settle names: gone already, this is a repeat. */
  readonly reservationId?: string | undefined;
  /** All it stores now. Absent: unchanged. */
  readonly stored?: Stored | undefined;
  /** -1 releases the repository's slot (a delete, a transfer out). Its bytes still count. */
  readonly repos?: -1 | 0 | 1 | undefined;
  /** The repository is gone from here (a purge, a transfer out): all it still counts goes too. */
  readonly gone?: true | undefined;
}

/**
 * The images the payer or its agents have in the comments of someone else's public repository: their
 * total now, so a repeat is a no-op. 0 once they're deleted or the repository is purged.
 */
interface ImagesBody {
  readonly repoId: number;
  readonly bytes: number;
  /** The upload's reservation this counts, released with it. */
  readonly reservationId?: string | undefined;
}

/** May a new CI dispatch start? 403 `over-limit` refuses, past the plan's minutes or the month's limit on machines. */
interface CiAdmitBody {
  readonly repoId: number;
}

interface CiAdmitAnswer {
  readonly warnings: readonly Warning[];
}

/** A CI charge, applied once per key, in the monthly period it was incurred ("2026-12"). */
interface CiChargeBody {
  readonly chargeKey: string;
  readonly period: string;
  readonly seconds: number;
  /** A cloud machine's: the stretch it ran, charged in money too (machine-time). */
  readonly machine?: MachineTime.Stretch | undefined;
  /** A workflow's job on one of githost's machines: charged in money too (machine-time). */
  readonly workflow?: MachineTime.Job | undefined;
}

/** Engine time per push, recorded for the operator, never limited. */
interface EngineBody {
  readonly id: string;
  readonly seconds: number;
}

interface Counters {
  readonly storageBytes: number;
  readonly reservedBytes: number;
  readonly repoCount: number;
  /** This period's CI seconds. */
  readonly ciSeconds: number;
  readonly period: string;
  readonly engineSeconds: number;
}

/**
 * `GET /usage/deletion`: what deleting an organization stops, for its owners' confirmation
 * (githost/githost#362). Every number is exact.
 */
interface DeletionFacts {
  readonly repositories: number;
  /** Those that aren't public, whose private forks go with it. */
  readonly notPublic: number;
  /** Its live agents, and those with a session open. */
  readonly agents: number;
  readonly working: number;
  /** Those stopping now, their work being pushed. */
  readonly stopping: number;
  /** Its agents' budget not yet spent, micro-dollars. */
  readonly budgetLeft: number;
}

interface UsageAnswer {
  readonly limits: Limits;
  readonly usage: Counters;
  readonly warnings: readonly Warning[];
}

export type {
  Makes,
  Stored,
  Limits,
  Use,
  Warning,
  ReserveBody,
  MakingAgent,
  ReserveAnswer,
  SettleBody,
  ImagesBody,
  CiAdmitBody,
  CiAdmitAnswer,
  CiChargeBody,
  DeletionFacts,
  EngineBody,
  Counters,
  UsageAnswer,
};

/** The most projects that come to one account from GitHub at once: each has a machine to itself. */
const MAX_FETCHING = 3;

export { MAX_FETCHING, USES };
