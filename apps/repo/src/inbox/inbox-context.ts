// The Inbox Domain's runtime shapes (backend-types): its Context, the claims a request carried, and
// the ports through which it reaches anything outside its own storage. The contract's types are in
// inbox.ts; these are the Domain's own.
import type * as MentionsSql from "./mentions/mentions-sql.ts";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import type { Reads, StandIn } from "@githost/directory/read";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Timeline from "../tenant/timeline/timeline.ts";
import type * as Waiting from "../tenant/waiting/waiting.ts";
import type * as Inbox from "./inbox.ts";
import type * as Handed from "./slots/handed.ts";
import type * as WakeSql from "./wake/wake-sql.ts";

/** A browser's PushSubscription as a device keeps it (its keys flat). */
interface PushAddress {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** What every push says: a pointer to one subject, already in words. */
interface Push {
  /** The subject's key (the slot's), from which the push service's collapse key is made. */
  readonly key: string;
  readonly title: string;
  readonly body: string;
  /** Where the push opens: a path on githost. */
  readonly url: string;
  /** The thread it points at (0 for a test or a summary). */
  readonly threadId: number;
  /** When the change settled. */
  readonly at: number;
}

/** What one send came to. `gone`: the device unsubscribed (404/410), so its row goes. */
type PushOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "gone" }
  | { readonly kind: "retry"; readonly after: number }
  | { readonly kind: "refused"; readonly status: number };

/** The push services: exactly one subrequest a send. */
interface PushPort {
  send(address: PushAddress, push: Push, now: number): Promise<PushOutcome>;
}

/** The wake queue (githost-wake, consumed in auth): one subrequest a send. */
interface WakePort {
  send(message: Inbox.WakeMessage): Promise<void>;
}

/** The Tenant reads the Inbox makes, one subrequest each. */
interface InboxTenantPort {
  /**
   * The directory, through `r` (the unit of work's Reads): the Tenant each of these repositories is
   * in, at most 100; one it hasn't is left out.
   */
  ofRepos(
    r: Reads,
    repoIds: readonly number[],
  ): Promise<ReadonlyMap<number, number>>;
  /** Whether an agent may act, at its home Tenant; 403 `no-grant` when the home doesn't know it (fail closed). */
  standing(homeId: number, accountId: number): Promise<Reach.StandingAnswer>;
  /**
   * `POST /reach/roles` at one Tenant: each (repository, account) pair's role, for a settle turn's
   * readability and who's asking. A pair with no role is left out.
   */
  roles(tenantId: number, body: Reach.RolesBody): Promise<Reach.RolesAnswer>;
  /** `POST /waiting/closed` at a repository's Tenant, for the person `accountId`. */
  closeQuestions(
    tenantId: number,
    accountId: number,
    body: Waiting.Closed,
  ): Promise<void>;
  /** `POST /timeline/messages` at an agent's home: keep these in its agents' timelines. */
  recordMessages(
    homeId: number,
    body: Timeline.RecordBody,
  ): Promise<Timeline.RecordAnswer>;
}

/** Who stands in for a retired agent, and their Inbox: one subrequest each. */
interface HeirPort {
  /**
   * The directory's answer through `r` (standIns): the nearest active ancestor, or the person above;
   * or null.
   */
  of(r: Reads, accountId: number): Promise<StandIn | null>;
  /** Who sent a message, as the directory (through `r`) says where they stand now; null when they're gone. */
  sender(r: Reads, accountId: number): Promise<Inbox.Sender | null>;
  deliver(accountId: number, body: Inbox.ForwardedDeliveries): Promise<void>;
  message(
    accountId: number,
    body: Inbox.ForwardedMessage,
  ): Promise<Inbox.MessageAnswer>;
}

/** For a message sent while its sender's other acts are refused (held-ops.ts): one subrequest each. */
interface HeldPort {
  /**
   * The directory, through `r`: whether `recipient` answers for the live agent `agent` (its owner, or
   * up its chain).
   */
  answersFor(r: Reads, agent: number, recipient: number): Promise<boolean>;
  /** `POST /held` at the agent's own Inbox: one more held send this hour, or HttpError 429. */
  take(agent: number): Promise<void>;
}

/** The Inbox of a person this agent answers to: one subrequest. */
interface AskerPort {
  /** `POST /answered` at the person's own Inbox: they wrote to the agent, having seen what it said. */
  answered(personId: number, body: Inbox.AnsweredBody): Promise<void>;
}

/** auth, asked to start an agent somebody wrote to: one queue send. */
interface StartsPort {
  send(message: Inbound.MessageStartMessage): Promise<void>;
}

/** The repositories whose comments mentioned the agent: one subrequest each. */
interface InboxRepoPort {
  /** `POST /mentions/heard` at one repository: the agent heard these comments that mentioned it. */
  mentionsHeard(
    repoId: number,
    heard: readonly MentionsSql.Heard[],
  ): Promise<void>;
}

/**
 * What the Inbox reaches outside its storage. The Worker wires the real ones; tests give fakes. Kept
 * past a unit of work, so it holds no Reads: a method that reads the directory takes the unit's.
 */
/** A runner's queue, asked whether a session the Inbox holds asleep runs again (githost#229). */
interface RunnerPort {
  /** The session's state on `runner`'s queue (`running`, `asleep`, …), or undefined where it has none. 1 call. */
  sessionState(runner: string, session: string): Promise<string | undefined>;
}

interface InboxPorts {
  /** The clock every time the Domain writes comes from. */
  readonly now: () => number;
  readonly push: PushPort;
  readonly wake: WakePort;
  readonly tenant: InboxTenantPort;
  readonly heir: HeirPort;
  readonly held: HeldPort;
  readonly asker: AskerPort;
  readonly starts: StartsPort;
  readonly repo: InboxRepoPort;
  readonly runner: RunnerPort;
}

/**
 * What the Domain keeps between units of work: what every aspect's ops read and write. Never a
 * directory Reads, which would carry one unit's session into the next.
 */
interface InboxKept {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The entity row, read once; its writes (made, retired) update it here too. */
  entity: Inbox.Val;
  /**
   * The chain the agent last called with, as written (chain-sql.ts hear), in
   * memory only: a call that brings the same writes nothing and reads nothing for them.
   */
  chainHeard?: string | undefined;
  /** Set while a queue message runs (lib/queue.ts). */
  activeStream: AbortController | undefined;
  /**
   * When this object's last open channel last closed, in memory only (docs/contributing/events.md: presence is
   * never a row). Undefined after an eviction, which takes longer idle than a long-poll's gap.
   */
  channelClosedAt?: number | undefined;
  /**
   * How many times running the judgment has found the agent still listening and judged "gone" again
   * later (wake-ops.ts GONE_STEPS_MS), in memory only: reset when it listens anew, or is told gone.
   */
  goneChecks?: number | undefined;
  /**
   * When the last wait that carries questions closed, and whose it was (word-ops.ts), in memory only:
   * undefined after an eviction, when it isn't known.
   */
  waited?: { readonly waiter: string; readonly at: number } | undefined;
  /** Word of an answer that a next wait still hears, in memory only: an answer nobody takes is withdrawn. */
  word?: { readonly waiter: string; readonly until: number } | undefined;
  /**
   * Whether each session a credential has named here ended (wake-sql.ts ended_sessions), in memory
   * once looked up: a session's later takes and acknowledgments read no row for it.
   */
  ended?: Map<string, boolean> | undefined;
  /**
   * The session githost last called asleep (wake-sql.ts asleep_session), in memory once read: null for
   * none, undefined before it's read.
   */
  asleepSession?: WakeSql.AsleepSession | null | undefined;
  /** What a session was handed and hasn't acknowledged, in memory (slots/handed.ts). */
  handed?: readonly Handed.Line[] | undefined;
  /** Reassigned on every init, so a test's fakes reach a cached context. */
  ports: InboxPorts;
}

/**
 * One unit of work's context (a fetch, an actor-queue message, a channel's close): the kept state,
 * and the unit's one directory Reads (packages/directory d1.ts), made as it starts and never kept
 * past it.
 */
interface InboxContext extends InboxKept {
  readonly directory: Reads;
}

/** A Context and the claims the request carried (undefined: anonymous, or queued work). */
interface InboxContextAccess {
  readonly context: InboxContext;
  readonly opened: OpenedClaims | undefined;
  /** What the caller's token may see (null: everything; always null for service claims). */
  readonly scope: Inbox.Scope | null;
}

export type {
  HeirPort,
  HeldPort,
  InboxRepoPort,
  RunnerPort,
  StartsPort,
  InboxContext as Context,
  InboxKept as Kept,
  InboxContextAccess as ContextAccess,
  InboxPorts as Ports,
  InboxTenantPort as TenantPort,
  Push,
  PushAddress,
  PushOutcome,
  PushPort,
  WakePort,
};
