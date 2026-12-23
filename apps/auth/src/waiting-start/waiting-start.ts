// The waiting-start aspect's types (githost#870): a message, an assignment or somebody pressing Start that
// asked for an agent's start while there was nowhere for the agent to run.
import type * as Inbound from "@githost/lib/inbound";
import type * as Session from "../session/session.ts";

/** What asked: tried again, it's sent to the githost-mod-start queue as it came. */
type Start =
  | Inbound.AskedStartMessage
  | Inbound.AssignStartMessage
  | Inbound.MessageStartMessage;

type StartKind = Start["kind"];

/** What somebody pressed Start with, as the agent keeps it while it waits. */
interface AskedStart {
  readonly by: Inbound.ModStartPerson;
  readonly at: number;
  readonly body: Session.StartBody;
  /** A program's start (Session.ProgramStart): its id, which is answered the session once there is one. */
  readonly program?: string | undefined;
}

/** One that waits, as the agent itself keeps it, and says it on its page. */
interface WaitsHere {
  readonly kind: StartKind;
  readonly key: string;
  /** When it was written, assigned or pressed. */
  readonly at: number;
}

/** An agent that starts by itself once there's a way to run it, as its owner's pages name it. */
interface Waiting {
  readonly agentId: number;
  readonly login: string;
  /** Who wrote to it, assigned it, or pressed Start. */
  readonly by: { readonly id: number; readonly login: string };
  readonly at: number;
  /** The issue or pull request it was assigned, or Start was pressed on; null without one. */
  readonly on: {
    readonly repo: string;
    readonly number: number;
    /** Assigned a pull request. A start by hand doesn't say which it is, and says false. */
    readonly pull: boolean;
  } | null;
}

/** GET /waiting-starts: the longest waiting first, and how many there are in all. */
interface WaitingList {
  readonly total: number;
  readonly starts: readonly Waiting[];
}

/** What an organization's owners were last told of its agents that wait (waiting-start-line-ops.ts). */
interface WaitingLine {
  readonly title: string;
  readonly url: string;
  /** When it was said, and which saying it is. */
  readonly at: number;
  /** Nothing waits any more. */
  readonly over: boolean;
  /** When every owner had heard that an agent waits; undefined until they have. */
  readonly heardAt: number | undefined;
}

/** GET /waiting-starts/told: whether the owners of the organization have heard that agents of its wait. */
interface WaitingTold {
  readonly told: boolean;
}

/** The most GET /waiting-starts names. */
const MAX_NAMED = 20;

export type { AskedStart as Asked };
export type { Start, StartKind as Kind, Waiting as Val, WaitingList as List };
export type { WaitsHere as Here, WaitingLine as Line, WaitingTold as Told };
export { MAX_NAMED };
