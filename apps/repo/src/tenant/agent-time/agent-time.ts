// What an owner's agents used besides model calls (githost#456): how long their machines were up on
// githost, waiting included, and the CI of the runs they set going. Hours and minutes, not money.

import type * as Spent from "../spent/spent.ts";

/** `POST /usage/agents/:agentId/ci`: a finished run attempt's CI, for the agent that set it going. */
interface AgentCiBody {
  /** The attempt's, as its payer's charge has it: applied once here too, apart from that charge. */
  readonly chargeKey: string;
  readonly seconds: number;
}

/** An amount of each kind. */
interface AgentTimeAmount {
  /** On githost's machines: a person's own computer or codespace counts nothing. */
  readonly machineMs: number;
  readonly ciSeconds: number;
}

/** `GET /usage/agents/:agentId/time`: totals over its budget, or over what it itself spends from another's. */
interface AgentTime extends AgentTimeAmount {
  /** The part of it that's the agent's own: the rest is of agents below it. */
  readonly own: AgentTimeAmount;
  /** When counting began, where agents were at work before it; null: nothing is left out. */
  readonly countedSince: number | null;
  /** With `spent_since`: what the agents below it spent since then, as the page that lists them counts it (githost#388). */
  readonly below?: Spent.Below | undefined;
}

/** Which of an agent's totals: its budget's, or its own out of the budget it spends from. */
type AgentTimeOver = "budget" | "self";

export type {
  AgentTimeAmount as Amount,
  AgentCiBody as CiBody,
  AgentTime as Val,
  AgentTimeOver as Over,
};
