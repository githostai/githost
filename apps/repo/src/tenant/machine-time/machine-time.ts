// The machine-time aspect's contract: what a payer's cloud machines (agents', codespaces' and workflow jobs') cost
// this month, at an hourly rate for each size, and the most they may (program requirements.md,
// section 3, "Machine time githost pays for has its own monthly limit"). Money is whole micro-dollars.
import type { AgentSize } from "@githost/lib/agent-size";
import type { PlanLimit } from "@githost/lib/http-error";

/** Who runs on a machine: an agent, or a person in a codespace of their own, by its name. */
type MachineUser =
  | { readonly agentId: number }
  | { readonly codespace: string };

/** A machine as its place is asked for: whose it is, and the size it starts at. */
type Machine = MachineUser & { readonly size: AgentSize };

/** A stretch a machine ran, charged with its minutes and once by their key. Times are ms. */
type MachineStretch = Machine & {
  readonly runnerId: string;
  readonly from: number;
  readonly to: number;
  /** The machine is gone: nothing more of it counts. */
  readonly end: boolean;
};

/** What a workflow's finished job used, charged with its minutes and once by their key. */
interface MachineJob {
  readonly repoId: number;
  /** The workflow's file, and its name as this job's run had it. */
  readonly path: string;
  readonly name: string;
  readonly size: AgentSize;
  readonly ms: number;
}

/** What an hour of each size costs, micro-dollars. */
type MachineRates = Readonly<Record<AgentSize, number>>;

/** A limit, the site's or the account's own; null for none. */
interface MachineLimitSet {
  readonly limitMicros: number | null;
}

interface MachineTimeState {
  /** The month, "YYYY-MM" in UTC. */
  readonly period: string;
  /** When the next month starts, ms. */
  readonly endsAt: number;
  /** What holds: the lower of the two below, or null when neither is set. */
  readonly limitMicros: number | null;
  /** The one whoever runs this githost set. */
  readonly siteLimitMicros: number | null;
  /** The one the account's person, or its organization's owners, set. */
  readonly ownLimitMicros: number | null;
  /** This month's: agents' and codespaces' with what's running now, workflows' with each job as it ends. */
  readonly usedMicros: number;
  /** How many agents' and codespaces' machines are running. */
  readonly running: number;
  readonly rates: MachineRates;
}

/** Why no machine of the payer's may start now: the sentence, and what a page says it from. */
interface MachineRefused {
  readonly message: string;
  /** It lifts as the month turns, but for one of $0, which is still reached then: its `until` is null. */
  readonly limit: PlanLimit;
}

/** `GET /usage/machines`: the month, and whether a start would be refused now; null: it wouldn't. */
interface MachineTimeNow extends MachineTimeState {
  readonly refused: MachineRefused | null;
}

/** What one workflow used this month. */
interface MachineWorkflow {
  readonly repoId: number;
  /** Its repository's name; null once the account doesn't have it. */
  readonly repo: string | null;
  readonly path: string;
  readonly name: string;
  readonly jobs: number;
  readonly ms: number;
}

/** `GET /usage/machines/workflow`: what one workflow used this month. */
interface MachineWorkflowUse {
  readonly jobs: number;
  readonly ms: number;
  readonly micros: number;
}

/** What one agent, one codespace of a person's own, or one workflow used this month. */
type MachineUsed = (MachineUser | MachineWorkflow) & {
  readonly micros: number;
};

/** The month, with who used the most, most first. */
interface MachineTimeMost extends MachineTimeState {
  readonly most: readonly MachineUsed[];
  /** More used some than `most` lists. */
  readonly more: boolean;
}

export type {
  MachineJob as Job,
  Machine,
  MachineLimitSet as LimitSet,
  MachineRates as Rates,
  MachineTimeMost as Most,
  MachineTimeNow as Now,
  MachineRefused as Refused,
  MachineStretch as Stretch,
  MachineUser as User,
  MachineTimeState as State,
  MachineUsed as Used,
  MachineWorkflowUse as WorkflowUse,
};
