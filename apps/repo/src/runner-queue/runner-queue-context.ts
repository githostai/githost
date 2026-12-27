// The RunnerQueue Domain's state for one invocation (backend-types), and its ports: what it reaches
// outside its own storage. Kept apart from the contract (runner-queue.ts), which callers import.
import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import type * as MachineTime from "../tenant/machine-time/machine-time.ts";
import type * as Places from "../tenant/places/places.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type { AgentImage } from "@githost/lib/agent-image";
import type { AgentSize } from "@githost/lib/agent-size";
import type { Cause } from "@githost/lib/causes";
import type { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import type * as KeyPlace from "@githost/lib/key-place";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as RunnerQueue from "./runner-queue.ts";
import type * as HeldSql from "./held/held-sql.ts";

/** Whose a machine githost runs is: an agent's, or a person's own codespace, by its name. */
type RunnerQueueMachineUser =
  | { readonly agentId: number }
  | {
      readonly codespace: string;
      /** Idle this long, it sleeps. */
      readonly idleMinutes: number;
    };

/** The runner whose container is wanted, and whose it is. */
type RunnerQueueBoot = RunnerQueueMachineUser & {
  readonly runnerId: string;
  readonly ownerId: number;
  /** A boot's: the size the container starts at next; absent, the engine keeps what it has. */
  readonly size?: AgentSize | undefined;
  /** A boot's: the image the container starts with next; absent, the engine keeps what it has. */
  readonly image?: AgentImage | undefined;
  /** A codespace's boot: its person pressed start and waits for it, so a stop they asked for before is off. */
  readonly pressed?: true | undefined;
  /** A codespace's forget: it's deleted. The engine forgets none without. */
  readonly deleted?: true | undefined;
  /** Why it was, as auth said: its disk isn't removed without. */
  readonly why?: DeletedWhy | undefined;
};

/**
 * How asking went: it's up or starting; not now, so ask again; or never, so don't. An `error` is
 * shown to the person whose agent it is.
 */
type RunnerQueueBooted =
  /** `error`: how the container before this one failed, when it did: it may again. */
  | {
      readonly kind: "up";
      readonly error: string | null;
      /** This start called off a stop, so the machine that was up never went down. */
      readonly stays?: true | undefined;
    }
  | {
      readonly kind: "retry" | "refused";
      readonly error: string;
      /** Why, as a key of lib's causes table, where the engine named one. */
      readonly cause?: Cause | undefined;
      /** Its agent is retired and its saved folder deleted, which is done only once there's nothing in it to save. */
      readonly forgotten?: true | undefined;
    };

/** Its container has ended for good. `ran`: the end of its run, when nobody has said it yet. */
interface RunnerQueueForgotten {
  readonly ran: RunnerQueue.Ran | undefined;
}

/**
 * What the queue reaches outside itself, each one subrequest. The Worker wires them from env
 * (runner-queue-ports.ts); a test sets fakes before the first call.
 */
interface RunnerQueuePorts {
  /** Have this runner's container up. It answers, and never throws. */
  boot(runner: RunnerQueueBoot): Promise<RunnerQueueBooted>;
  /** End its container for good and delete its saved folder; undefined: the engine didn't take it. Never throws. */
  forget(runner: RunnerQueueBoot): Promise<RunnerQueueForgotten | undefined>;
  /**
   * A download of what a retired agent's machine couldn't save, by name: the engine's answer, its bytes as they come
   * or 404 (githost#780). auth decided who may have it before it asked.
   */
  left(runner: RunnerQueueBoot, name: string): Promise<Response>;
  /** Delete one, or with no name all of them; the engine's answer. */
  dropLeft(
    runner: RunnerQueueBoot,
    name: string | undefined,
  ): Promise<Response>;
  /** Have a codespace that's up go by its new idle limit; whether the engine took it. Never throws. */
  idle(runner: RunnerQueueBoot): Promise<boolean>;
  /**
   * A person in this runner's machine (program#394): `request` carried to its ContainerDomain's
   * `/machine/<op>` under repo's seal for whose it is (`user`: the agent, or the codespace's person), its
   * answer as it comes (a shell's is a WebSocket). auth decided who may before it asked. One call.
   */
  machine(
    runner: { readonly runnerId: string; readonly user: number },
    op: string,
    request: Request,
  ): Promise<Response>;
  /** One sendBatch to githost-session-moved (at most 100 messages). */
  sendMoves(messages: readonly Inbound.SessionMovedMessage[]): Promise<void>;
  /** One send of a disk message to githost-session-moved. */
  sendDisk(message: Inbound.RunnerDiskMessage): Promise<void>;
  /** One send of its machine's transition, or of whom a codespace holds, to githost-session-moved. */
  sendMachine(
    message:
      | Inbound.RunnerMachineMessage
      | Inbound.RunnerCodespaceMessage
      | Inbound.RunnerCodespaceHeldMessage
      | Inbound.RunnerCodespaceUnsavedMessage,
  ): Promise<void>;
  /** One send of a computer's socket opening or closing to githost-session-moved. */
  sendLink(message: Inbound.RunnerLinkMessage): Promise<void>;
  /** One send of what a computer says of itself to githost-session-moved. */
  sendSaid(message: Inbound.RunnerSaidMessage): Promise<void>;
  /** One sendBatch to githost-session-moved of a lost computer's being back, to the agents it stopped (≤ 100). */
  sendBacks(messages: readonly Inbound.RunnerBackMessage[]): Promise<void>;
  /** Held starts' asks, or their clears, to their agents' Accounts (held/): one sendBatch. */
  sendHelds(messages: readonly Inbound.RunnerHeldMessage[]): Promise<void>;
  /** Whether starts that waited for a computer are still wanted, asked of their agents' Accounts: one sendBatch (≤ 100). */
  sendStands(messages: readonly Inbound.RunnerStandsMessage[]): Promise<void>;
  /** One send of a remove job's answer to githost-session-moved. */
  sendAnswer(
    message: Inbound.RunnerRemovedMessage | Inbound.RunnerKeyMessage,
  ): Promise<void>;
  /** Note at the keys object that has it whether a key given to `agentId` is set in its machine; null: it is. */
  keyThere(
    key: KeyPlace.Id,
    agentId: number,
    notSet: Inbound.KeyNotSet | null,
  ): Promise<void>;
  /** Tell the repository `repoId`, whose workflows `computer` runs, what its owner calls it now. */
  tellName(
    repoId: number,
    computer: Pick<RunnerQueue.Val, "runnerId" | "ownerId" | "name">,
  ): Promise<void>;
  /** Which of `ids` are owners of the organization `orgId` (its Tenant's members/which). */
  orgOwners(orgId: number, ids: readonly number[]): Promise<readonly number[]>;
  /**
   * Whether the payer `tenantId` may start `runnerId`'s container: null, or the Tenant's 403
   * `over-limit` (its usage/minutes/admit), whose words and `planLimit` say why. The Tenant tells the
   * runner when it may (POST /limit/lifted). No answer is no refusal: it never throws.
   */
  admitMinutes(tenantId: number, runnerId: string): Promise<HttpError | null>;
  /**
   * The container `holder`'s place among the payer's agents running at once (its Tenant's places, kind
   * "session"): `holds` it already, `wants` one. undefined when the Tenant doesn't answer. Never throws.
   */
  askPlace(
    tenantId: number,
    holder: string,
    ask: {
      readonly holds: boolean;
      readonly wants: boolean;
      /** Its machine, whose time counts while it has the place. */
      readonly machine: MachineTime.Machine;
    },
  ): Promise<Places.Answer | undefined>;
  /** Charge the payer `tenantId` minutes, once by the charge's key (its Tenant's usage/ci/charge). */
  chargeMinutes(tenantId: number, body: Usage.CiChargeBody): Promise<void>;
}

/**
 * What the runner's reports said since this object started, held in memory rather than written
 * (the wiki's What-githost-may-cost, rule 3: presence lives in memory, and a report that changes nothing writes nothing).
 * A container's reports keep the object in memory while it's alive, so what's here is current then. A
 * computer on a socket reports every few minutes when idle, and this object sleeps between. What's stored
 * is what's read once the object is gone, and is written when it would mislead (sessions-ops.ts noteHeard).
 */
interface RunnerQueueHeard {
  /** When the runner last reported, ms. */
  readonly at: number;
  readonly diskFree: number | null;
  readonly folders: readonly RunnerQueue.Folder[];
  /** The stored disk free and folders, as last written. */
  readonly storedDiskFree: number | null;
  readonly storedFolders: ReadonlyMap<string, number>;
}

/**
 * The last reconcile that moved nothing (sessions-ops.ts reconcile): the sessions the report said, the
 * answer, and the database's count of changed rows then (SQLite's total_changes, which reading costs
 * nothing). While neither has changed, the same report gets the same answer and reads nothing.
 */
interface RunnerQueueReconciled {
  readonly said: string;
  readonly changes: number;
  readonly answer: RunnerQueue.ReportAnswer;
}

interface RunnerQueueContext {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The runner row, with what it was heard to say since (`heard`) in place of what's stored. */
  entity: RunnerQueue.Val;
  /** Its reports since this object started; undefined before the first. */
  heard: RunnerQueueHeard | undefined;
  /** The last reconcile that moved nothing, since this object started. */
  reconciled: RunnerQueueReconciled | undefined;
  /** How many places were taken when last counted, and SQLite's total_changes then (said/said-actor.ts). */
  places: { readonly taken: number; readonly changes: number } | undefined;
  /** When this object started, ms: a runner not heard since may yet be in touch. */
  readonly startedAt: number;
  /** The actor queue's running message's abort (lib/queue.ts). */
  activeStream: AbortController | undefined;
  readonly ports: RunnerQueuePorts;
  /** Starts held on the runner's person, as this object knows them (held/). */
  readonly held: RunnerQueueHeld;
}

/** What the held aspect keeps in memory between requests, so a runner whose hold didn't change reads nothing. */
interface RunnerQueueHeld {
  /** What holds its starts, as held_state has it; undefined until first read. Only held/ writes it. */
  reason: HeldSql.RunnerReason | null | undefined;
  /** Whether a start waited for room when last looked, and SQLite's total_changes then. */
  full: { readonly waits: boolean; readonly changes: number } | undefined;
  /** A start was held or released since the send was last queued. */
  untold: boolean;
  /** Whether a limit for the month keeps a codespace asleep, as held_state has it; undefined until first read. */
  limited: boolean | null | undefined;
  /**
   * Whether its Tenant is asked that: `look` where a start may be held and nobody has asked, `asking` while the
   * question is queued, which what's to be told of the starts waits for.
   */
  limit: "look" | "asking" | "none";
  /** How many times the limit was lifted since this object started: an answer asked for before one is out of date. */
  lifts: number;
  /** When the runner last called its queue itself, ms: it's in touch then, whatever its socket. */
  runnerAt: number;
}

interface RunnerQueueContextAccess {
  readonly context: RunnerQueueContext;
  readonly opened: OpenedClaims | undefined;
}

export type {
  RunnerQueueBoot as Boot,
  RunnerQueueBooted as Booted,
  RunnerQueueForgotten as Forgotten,
  RunnerQueueContext as Context,
  RunnerQueueHeld as Held,
  RunnerQueueContextAccess as ContextAccess,
  RunnerQueueHeard as Heard,
  RunnerQueueReconciled as Reconciled,
  RunnerQueueMachineUser as MachineUser,
  RunnerQueuePorts as Ports,
};
