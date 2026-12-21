// The proposal aspect of the Account Domain: a program somebody means to start, kept at the person's own
// object (githost/program#191). A connected chat or the page writes what they asked for. Their press on the
// page freezes what it showed as a plan, and each thing the start makes is written beside it, so a
// start that stopped partway goes on from there and makes nothing twice.
//
// The words are the person's own and never rewritten; what Claude understood is kept apart from them.
import type * as Place from "../place/place.ts";

/** Most characters of the person's words, and of what Claude understood. */
const MAX_WORDS = 10_000;
const MAX_UNDERSTOOD = 4_000;
/**
 * Most proposals nobody has pressed that one person keeps. A chat is refused past it, so one in a loop can't
 * push out what the person meant to come back to; for the page's own, the oldest goes.
 */
const MAX_WAITING = 20;
/** Most unfinished starts a list answers. */
const MAX_UNFINISHED = 5;

const DAY = 24 * 60 * 60_000;
/** How long one is kept: waiting for a press, pressed and unfinished, and once it's done. */
const KEPT_WAITING = 7 * DAY;
const KEPT_PRESSED = 30 * DAY;
const KEPT_DONE = 7 * DAY;
/** How long one request may take a start's steps before another may go on with them. */
const HOLD_MS = 2 * 60_000;

type Visibility = "private" | "public";

/** The repository a proposal names; `visibility` null: the page's default, or what an existing one has. */
interface ProposalRepository {
  readonly owner: string;
  readonly name: string;
  readonly visibility: Visibility | null;
  /**
   * One they have already, for the start to add its files and lead to; false: one the start makes. The page opens on
   * "One you have" with it, and says what it would add before anything is pressed.
   */
  readonly exists: boolean;
}

/** What's asked for. Only the words are needed: the page fills in whatever is null. */
interface ProposalAsk {
  readonly words: string;
  readonly understood: string | null;
  readonly repository: ProposalRepository | null;
  readonly lead: string | null;
  /** Micro-dollars. */
  readonly budget: number | null;
}

/** What the person saw and pressed: everything the start makes, with nothing left open. */
interface ProposalPlan {
  readonly words: string;
  readonly understood: string | null;
  readonly repository: {
    readonly ownerId: number;
    readonly owner: string;
    readonly name: string;
    readonly visibility: Visibility;
    /** One they have already; null: the start makes it. */
    readonly repoId: number | null;
  };
  /** The files it writes, none of which was there when the page was drawn. */
  readonly files: readonly string[];
  readonly lead: string;
  /** Micro-dollars: the lead and everything it starts can spend no more. */
  readonly budget: number;
  readonly place: Place.Choice;
}

/** What a start has made so far, each written once. */
interface ProposalMade {
  readonly repoId?: number | undefined;
  /** The commit its files are in, or "none" where there was nothing to write. */
  readonly commit?: string | undefined;
  readonly issue?: number | undefined;
  readonly agentId?: number | undefined;
  readonly sessionId?: string | undefined;
}

interface ProposalVal extends ProposalAsk {
  readonly id: string;
  readonly client: string | null;
  /** Goes up with every change, so a press on a page drawn earlier is refused. */
  readonly version: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly plan: ProposalPlan | null;
  /**
   * When this repository was first pressed for: what a lost answer made is told from what was there before by
   * being newer. So a later press that changes only the budget, say, leaves it as it was.
   */
  readonly pressedAt: number | null;
  readonly made: ProposalMade;
  readonly doneAt: number | null;
}

/** Where one stands: waiting for its person, being started (or stopped partway), started, or run out. */
type ProposalState = "open" | "starting" | "started" | "expired";

/** A proposal as its routes answer it. */
interface ProposalView extends ProposalVal {
  readonly state: ProposalState;
}

/** Whether two plans name the same repository, made or not. */
const sameRepository = (a: ProposalPlan, b: ProposalPlan): boolean =>
  a.repository.ownerId === b.repository.ownerId &&
  a.repository.name === b.repository.name &&
  a.repository.visibility === b.repository.visibility &&
  a.repository.repoId === b.repository.repoId;

function stateOf(p: ProposalVal, now: number): ProposalState {
  if (p.doneAt !== null) return "started";
  if (p.expiresAt <= now) return "expired";
  return p.plan === null ? "open" : "starting";
}

/** PUT /proposals/:id: all of what's asked, over the version it was read at. */
interface ProposalChangeBody {
  readonly ask: ProposalAsk;
  readonly version: number;
}

/** PUT /proposals/:id/plan: the press. `version` null: the page wrote it itself, so there's none to have read. */
interface ProposalPressBody {
  readonly plan: ProposalPlan;
  readonly version: number | null;
}

/** The press's answer: with `hold`, this request takes the steps; null: another is taking them, or it's done. */
interface ProposalPressed {
  readonly proposal: ProposalView;
  readonly hold: string | null;
}

/** POST /proposals/:id/made: what the request holding it just made; `end` lets go, done or stopped partway. */
interface ProposalMadeBody {
  readonly hold: string;
  readonly made: ProposalMade;
  readonly end: "done" | "stopped" | null;
}

/** What a plan can no longer change, once the thing it describes has been made: the first part that differs. */
function frozen(
  was: ProposalPlan,
  now: ProposalPlan,
  made: ProposalMade,
): string | null {
  if (made.repoId !== undefined && !sameRepository(was, now))
    return "the repository";
  if (
    (made.commit !== undefined || made.issue !== undefined) &&
    (was.words !== now.words || was.understood !== now.understood)
  )
    return "what you said";
  if (
    made.commit !== undefined &&
    JSON.stringify(was.files) !== JSON.stringify(now.files)
  )
    return "the files";
  if (
    made.agentId !== undefined &&
    (was.lead !== now.lead || was.budget !== now.budget)
  )
    return "the lead";
  return null;
}

export type {
  ProposalRepository as Repository,
  ProposalAsk as Ask,
  ProposalPlan as Plan,
  ProposalMade as Made,
  ProposalVal as Val,
  ProposalState as State,
  ProposalView as View,
  ProposalChangeBody as ChangeBody,
  ProposalPressBody as PressBody,
  ProposalPressed as Pressed,
  ProposalMadeBody as MadeBody,
};
export {
  MAX_WORDS,
  MAX_UNDERSTOOD,
  MAX_WAITING,
  MAX_UNFINISHED,
  KEPT_WAITING,
  KEPT_PRESSED,
  KEPT_DONE,
  HOLD_MS,
  frozen,
  sameRepository,
  stateOf,
};
