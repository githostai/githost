// The machine-time aspect's contract: what a payer's cloud machines (agents' and codespaces') cost
// this month, at an hourly rate for each size, and the most they may (program requirements.md,
// section 3, "Machine time githost pays for has its own monthly limit"). Money is whole micro-dollars.
import type { AgentSize } from "@githost/lib/agent-size";

/** A machine as its place is asked for: whose it is, and the size it starts at. */
interface Machine {
  readonly agentId: number;
  readonly size: AgentSize;
}

/** A stretch a machine ran, charged with its minutes and once by their key. Times are ms. */
interface MachineStretch extends Machine {
  readonly runnerId: string;
  readonly from: number;
  readonly to: number;
  /** The machine is gone: nothing more of it counts. */
  readonly end: boolean;
}

/** What an hour of each size costs, micro-dollars. */
type MachineRates = Readonly<Record<AgentSize, number>>;

/** The limit an administrator sets; null for none. */
interface MachineLimitSet {
  readonly limitMicros: number | null;
}

interface MachineTimeState {
  /** The month, "YYYY-MM" in UTC. */
  readonly period: string;
  /** When the next month starts, ms. */
  readonly endsAt: number;
  readonly limitMicros: number | null;
  /** This month's, what's running now included. */
  readonly usedMicros: number;
  /** How many machines are running. */
  readonly running: number;
  readonly rates: MachineRates;
}

export type {
  Machine,
  MachineLimitSet as LimitSet,
  MachineRates as Rates,
  MachineStretch as Stretch,
  MachineTimeState as State,
};
