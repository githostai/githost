// Stopping an agent with everyone under it (githost#428): what the walk's parts say to each other. The
// agent it began at, or the person whose agents they all are, is its top, and keeps the list
// (stop-walk-ops.ts).
import type * as Audit from "@githost/lib/audit";
import type { Place } from "../session/ending.ts";
import type * as Stop from "./stop.ts";

/** Which way the walk is going: stopping them, or starting them again. */
type Going = "stop" | "start";

/**
 * How an agent the walk reached stands: `stopping` while its session ends; `stopped`; `started`, no
 * longer under this stop, though a stop of its own may hold it still (`own`); `spared`, another
 * owner's, which whoever pressed may not stop, or not start again.
 */
type State = "stopping" | "stopped" | "started" | "spared";

/** How an agent stands, as it tells the top. */
interface Stands {
  readonly login: string;
  readonly state: State;
  /** Where its session is ending, and since when; null unless it's stopping. */
  readonly ending: {
    readonly since: number;
    readonly place: Place;
  } | null;
  /** It was working when the stop reached it, and carries on once started again. */
  readonly working: boolean;
  /** It was working outside githost, which can't stop it there. */
  readonly outside: boolean;
  /** A stop of its own, which starting the others again leaves. */
  readonly own: { readonly by: string; readonly at: number } | null;
  /** Why it couldn't carry on once started again; null when nothing kept it. */
  readonly refused: string | null;
}

/** The top, as those under it are told of it. */
interface Root extends Stop.Root {
  /** Whose it is: an agent of the same owner's takes the top's judgment, and any other judges for itself. */
  readonly ownerId: number;
}

/** POST /stop/tree, the top to an agent under it: be stopped, and name the agents you made past `after`. */
interface ReachBody {
  readonly root: Root;
  readonly mark: Stop.Mark;
  /** Who pressed, and as what at the top. */
  readonly asked: Stop.Standing;
  readonly after: number;
  readonly cause: Audit.Cause | null;
}

/** Its answer: how it stands, and a page of the agents it made. */
interface Reached {
  readonly stands: Stands;
  readonly made: readonly number[];
  /** Where the next page begins; null when that was the last. */
  readonly next: number | null;
}

/** POST /stop/tree/lift, the top to an agent under it: take this stop off. */
interface LiftBody {
  readonly root: Root;
  readonly asked: Stop.Standing;
  readonly cause: Audit.Cause | null;
}

/** POST /stop/told, an agent to the top: how it stands now, or an agent it made that has just been constructed. */
type ToldBody =
  | { readonly kind: "stands"; readonly stands: Stands }
  | {
      readonly kind: "made";
      readonly childId: number;
      /** It moved here from another maker. */
      readonly arrived: boolean;
    };

/** The last such stop from here. */
interface Walk {
  readonly going: Going;
  readonly rev: number;
  readonly mark: Stop.Mark;
  readonly asked: Stop.Standing;
  /** When they pressed. */
  readonly askedAt: number;
  readonly cause: Audit.Cause | null;
}

/** An agent the walk knows of. */
interface Member {
  readonly memberId: number;
  readonly seq: number;
  readonly waiting: boolean;
  readonly after: number;
  readonly attempt: number;
  /** Why the last try to reach it failed; null when none did since it last answered. */
  readonly failed: string | null;
  /** Null until it has answered. */
  readonly stands: Stands | null;
}

/** How many agents stand how, the top among them. */
interface Counts {
  readonly agents: number;
  /** Not reached yet, in the way the walk is going. */
  readonly waiting: number;
  readonly stopping: number;
  readonly stopped: number;
  readonly started: number;
  /** Of those it stopped, how many were working, and carry on once started again. */
  readonly working: number;
  readonly outside: number;
  /** With a stop of their own, which starting the others leaves. */
  readonly own: number;
  readonly refused: number;
  readonly spared: number;
}

/** GET /stop/tree's answer: the stop, and a page of its agents in the order they were found. */
interface View {
  readonly going: Going;
  readonly at: number;
  readonly by: string;
  readonly why: string;
  /** Who started them again, and when; null while they're stopped. */
  readonly started: { readonly by: string; readonly at: number } | null;
  /** Every agent has answered, and no session is still ending. */
  readonly done: boolean;
  readonly counts: Counts;
  readonly agents: readonly Member[];
  readonly next: number | null;
}

/** The agents GET /stop/tree lists: `open`, those a person may have to do something about; or all. */
type Which = "open" | "all";

/** Agents one step asks: one call each. */
const STEP_PAGE = 8;
/** Agents an agent names at a time. */
const MADE_PAGE = 50;
/** Agents a page of the view holds. */
const VIEW_PAGE = 50;

export { MADE_PAGE, STEP_PAGE, VIEW_PAGE };
export type {
  Counts,
  Going,
  LiftBody,
  Member,
  ReachBody,
  Root,
  Reached,
  Stands,
  State,
  ToldBody,
  View,
  Walk,
  Which,
};
