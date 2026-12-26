// The proposal aspect of the Account Domain: a program somebody means to start, kept at the person's own
// object (githost/program#191). A connected chat or the page writes what they asked for. Their press freezes
// what they were shown as a plan, and the start's steps run from here, on this object's own queue
// (proposal-steps.ts), whoever is still looking. Each thing made is written beside the plan, so a start
// goes on from where it got to and makes nothing twice.
//
// The words are the person's own and never rewritten; what Claude understood is kept apart from them.
import type * as Audit from "@githost/lib/audit";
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
    /** The name githost made up from the words and found taken: it chose `name` in its place (githost#1093). */
    readonly insteadOf?: string | undefined;
  };
  /** The files it writes, none of which was there when the page was drawn. */
  readonly files: readonly string[];
  readonly lead: string;
  /** Micro-dollars: the lead and everything it starts can spend no more. */
  readonly budget: number;
  /** Null: nowhere yet, so the lead begins on the first way its person sets up, which may be any (githost#870). */
  readonly place: Place.Choice | null;
}

/** What a start has made so far, each written once. */
interface ProposalMade {
  readonly repoId?: number | undefined;
  /** Its files go by pull request: the default branch takes changes no other way. */
  readonly byPull?: true | undefined;
  /** That pull request. The start waits until it's merged. */
  readonly pull?: number | undefined;
  /** The commit its files are in, or "none" where there was nothing to write. */
  readonly commit?: string | undefined;
  readonly issue?: number | undefined;
  readonly agentId?: number | undefined;
  /** The lead has its role on the repository. */
  readonly role?: true | undefined;
  /** The issue is assigned to the lead, so what its person writes there is for the lead (githost#1106). */
  readonly assigned?: true | undefined;
  /** Its lead's first; null: that start waits for somewhere to run, and the lead begins by itself (githost#870). */
  readonly sessionId?: string | null | undefined;
}

/**
 * What a stop is about, so the page puts the reason beside the field that fixes it. `closed`: the pull request with its
 * files was closed unmerged. `unread`: that pull request can't be read as its person, which says nothing of how it stands.
 */
type ProposalStoppedAt =
  | "name"
  | "lead"
  | "files"
  | "closed"
  | "unread"
  | "form";

/** Why a start stopped partway, in words for its person. Pressing again goes on from there. */
interface ProposalStopped {
  readonly at: ProposalStoppedAt;
  readonly why: string;
}

/**
 * A step asked for and not yet answered: what it would make, when it was first asked, and on which press. The
 * repository is asked for on that press each time, so the one it made is told by it.
 */
interface ProposalTrying {
  readonly what: string;
  readonly at: number;
  readonly cause: Audit.Cause;
}

/** What the steps need beside the plan: the press they follow from, and the one under way. */
interface ProposalStart {
  readonly cause: Audit.Cause;
  readonly trying: ProposalTrying | null;
}

interface ProposalVal extends ProposalAsk {
  readonly id: string;
  readonly client: string | null;
  /** Goes up with every change, so a press on a page drawn earlier is refused. */
  readonly version: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly plan: ProposalPlan | null;
  readonly pressedAt: number | null;
  readonly made: ProposalMade;
  /** Null while its steps go on, and before a press. */
  readonly stopped: ProposalStopped | null;
  readonly doneAt: number | null;
}

/** Where one stands: waiting for its person, being started, stopped partway, started, or run out. */
type ProposalState = "open" | "starting" | "stopped" | "started" | "expired";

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

/** Whether a start waits for somebody to merge its files. */
const waitsForPull = ({ made }: Pick<ProposalVal, "made">): boolean =>
  made.pull !== undefined && made.commit === undefined;

function stateOf(p: ProposalVal, now: number): ProposalState {
  if (p.doneAt !== null) return "started";
  if (p.expiresAt <= now) return "expired";
  if (p.plan === null) return "open";
  return p.stopped === null ? "starting" : "stopped";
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

/** POST /proposals/lead: the lead a start asks its repository's owner for. */
interface ProposalLeadBody {
  readonly name: string;
  /** Micro-dollars. */
  readonly budget: number;
  /** The one repository it may work in. */
  readonly repoId: number;
  readonly place: Place.Choice | null;
  /** When this start first asked, in epoch ms: an agent like it made since then is its own, answered again. */
  readonly since: number;
  readonly cause: Audit.Cause;
}

interface ProposalLeadMade {
  readonly agentId: number;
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
    (made.commit !== undefined ||
      made.pull !== undefined ||
      made.issue !== undefined) &&
    (was.words !== now.words || was.understood !== now.understood)
  )
    return "what you said";
  if (
    (made.commit !== undefined || made.pull !== undefined) &&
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
  ProposalStopped as Stopped,
  ProposalStoppedAt as StoppedAt,
  ProposalTrying as Trying,
  ProposalStart as Start,
  ProposalLeadBody as LeadBody,
  ProposalLeadMade as LeadMade,
};
export {
  MAX_WORDS,
  MAX_UNDERSTOOD,
  MAX_WAITING,
  MAX_UNFINISHED,
  KEPT_WAITING,
  KEPT_PRESSED,
  KEPT_DONE,
  frozen,
  stateOf,
  waitsForPull,
};
