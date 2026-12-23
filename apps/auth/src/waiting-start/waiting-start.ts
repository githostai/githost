// The waiting-start aspect's types (githost#870): a message or an assignment that asked for an agent's start while
// there was nowhere for the agent to run.
import type * as Inbound from "@githost/lib/inbound";

/** What asked: tried again, it's sent to the githost-mod-start queue as it came. */
type Start = Inbound.AssignStartMessage | Inbound.MessageStartMessage;

type StartKind = Start["kind"];

/** One that waits, as the agent itself keeps it, and says it on its page. */
interface WaitsHere {
  readonly kind: StartKind;
  readonly key: string;
  /** When it was written or assigned. */
  readonly at: number;
}

/** An agent that starts by itself once there's a way to run it, as its owner's pages name it. */
interface Waiting {
  readonly agentId: number;
  readonly login: string;
  /** Who wrote to it, or assigned it. */
  readonly by: { readonly id: number; readonly login: string };
  readonly at: number;
  /** The issue or pull request it was assigned; null for a message. */
  readonly on: {
    readonly repo: string;
    readonly number: number;
    readonly pull: boolean;
  } | null;
}

/** GET /waiting-starts: the longest waiting first, and how many there are in all. */
interface WaitingList {
  readonly total: number;
  readonly starts: readonly Waiting[];
}

/** The most GET /waiting-starts names. */
const MAX_NAMED = 20;

export type { Start, StartKind as Kind, Waiting as Val, WaitingList as List };
export type { WaitsHere as Here };
export { MAX_NAMED };
