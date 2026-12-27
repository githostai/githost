// Taking back what a whole team hasn't spent (githost#1139): what the walk's parts say to each other
// (gather-ops.ts). Its top is the agent whose one budget they all spend from afterward.
import type * as Audit from "@githost/lib/audit";

/** Who pressed: always a person. */
interface GatherBy {
  readonly id: number;
  readonly login: string;
  /** Let in as a site administrator alone, who may fund anybody's agent. */
  readonly admin: boolean;
}

/** POST /budget/gather, the top to an agent under it: give back what's left of your own budget. */
interface GatherTakeBody {
  /** The top, and whose it is: an agent of the same owner's takes the top's judgment of who pressed. */
  readonly root: { readonly id: number; readonly ownerId: number | null };
  readonly by: GatherBy;
  /** When they pressed: a budget a person gives an agent after that stays. */
  readonly at: number;
  /** Name the agents you made past this one. */
  readonly after: number;
  readonly cause: Audit.Cause | null;
}

/** Its answer. */
interface GatherTaken {
  readonly login: string;
  /** `coming`: it has none of its own now, and money it gave back is still on its way. */
  readonly state: "took" | "coming" | "kept";
  /** A page of the agents it made, by id; none while it's `coming`. */
  readonly made: readonly number[];
  /** While it's `coming`: whom some is on its way to, a page of them. */
  readonly sending: readonly number[];
  /**
   * Who its books still count as holding some it gave: of the page it made, and with the last, those it
   * didn't make or that moved away. It hasn't come back from them, or they're only being made.
   */
  readonly out: readonly GatherOut[];
  /** Where the next page begins; null when that was the last. */
  readonly next: number | null;
}

/** An agent some was handed to, and how much. */
interface GatherOut {
  readonly id: number;
  readonly microUsd: number;
}

/** POST /budget/gathered, the top to an agent under it: they all spend from the top's now. */
interface GatheredBody {
  readonly root: { readonly id: number; readonly login: string };
  /** The person who pressed. */
  readonly by: number;
  /** What there is to share; null: no number to say. */
  readonly left: number | null;
  /** When it was set: told again, it's the same news. */
  readonly at: number;
}

/** The walk, at the top. */
interface GatherWalk {
  readonly rev: number;
  readonly phase: "take" | "tell" | "short";
  readonly more: number;
  readonly by: GatherBy;
  readonly at: number;
  readonly cause: Audit.Cause | null;
  readonly toldLeft: number | null;
  readonly toldAt: number | null;
  /** Whoever pressed has a notice that it's taking long. */
  readonly late: boolean;
}

/** An agent the walk knows of. */
interface GatherMember {
  readonly memberId: number;
  readonly state: "ask" | "took" | "kept";
  readonly after: number;
  readonly attempt: number;
  readonly again: number;
  readonly login: string | null;
}

/** An agent that didn't answer, so the number can't be set yet. */
interface GatherSilent {
  readonly id: number;
  /** Null: it has never answered this walk. */
  readonly login: string | null;
  readonly why: string;
}

/** What the number was set without: how much, of how many agents, and one of them by name. */
interface GatherMissing {
  readonly microUsd: number;
  readonly agents: number;
  readonly login: string | null;
}

/** How far it has got, in GET /budget. Until it's done, the budget is more than was asked for. */
interface GatherView {
  /** What they may spend once it's done, in micro-dollars. */
  readonly more: number;
  readonly by: string;
  readonly at: number;
  /** Agents found so far, and of those, how many still have something to give back. */
  readonly agents: number;
  readonly waiting: number;
  /** How many keep a budget of their own. */
  readonly kept: number;
  /** The first of those that didn't answer: each is asked again by itself. */
  readonly silent: readonly GatherSilent[];
}

/** Agents one step asks, or tells: one call each. */
const STEP_PAGE = 8;
/** Agents an agent names at a time. */
const MADE_PAGE = 50;
/** Agents that didn't answer a view names. */
const SILENT_PAGE = 5;

export { MADE_PAGE, SILENT_PAGE, STEP_PAGE };
export type {
  GatherBy as By,
  GatheredBody as ToldBody,
  GatherMember as Member,
  GatherMissing as Missing,
  GatherOut as Out,
  GatherSilent as Silent,
  GatherTakeBody as TakeBody,
  GatherTaken as Taken,
  GatherView as View,
  GatherWalk as Walk,
};
