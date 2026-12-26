// The goals aspect's wire types: which issue or pull request here is an agent's goal (githost#1131), as its account
// tells it.

/** The goal, where it's an issue or pull request here. */
interface GoalOn {
  readonly number: number;
  readonly setBy: number;
  /** The person above whoever set it, where that's an agent; null for a person's own. */
  readonly setByPerson: number | null;
}

/** POST /goals's body, from auth acting for the agent, which is the claim's and never the body's. */
interface GoalTold {
  readonly ownerId: number;
  /** The agent's chain as auth holds it, its creator first: canNow judges its reach with it. */
  readonly chain: readonly number[];
  /** Null: its goal is nothing here any more. */
  readonly goal: GoalOn | null;
  /** When auth told it: an older telling that comes later changes nothing. */
  readonly at: number;
}

/** Its answer, for auth alone: false where the goal isn't here, or the agent can't read it now. Nobody else hears which. */
interface GoalKept {
  readonly accepted: boolean;
}

/** An agent whose goal an issue or pull request here is. */
interface GoalHeld extends Omit<GoalOn, "number"> {
  readonly agentId: number;
  readonly ownerId: number;
}

export type {
  GoalHeld as Held,
  GoalKept as Kept,
  GoalOn as On,
  GoalTold as Told,
};
