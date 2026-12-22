// The stop aspect's types: an agent's stop, at its own object. It applies to the agent, so it holds
// for every token of its own, with a session or without one, until someone who may lifts it.

/**
 * What someone stops or starts an agent as, weakest first: an agent above it in its chain; a person
 * who may run it (its person owner, one in its chain, a site administrator); an owner of the
 * organization that owns it.
 */
type StopRank = "agent" | "person" | "owner";

/** Who acts on an agent, and as what. */
interface StopStanding {
  readonly id: number;
  readonly login: string;
  readonly rank: StopRank;
  /** They're found to be one as a site administrator, who may stop anyone's. */
  readonly admin?: true | undefined;
}

/** A stop: when, by whom, and why in their words ('' when they gave none). */
interface StopMark {
  readonly at: number;
  readonly by: StopStanding;
  readonly why: string;
}

/** The agent a stop of everyone under it began at, or the person whose agents they all are. */
interface StopRoot {
  readonly id: number;
  /** As it was then. */
  readonly login: string;
}

/**
 * A stop this agent is under with the agents around it (githost#428), beside its own: starting them
 * again takes this one alone.
 */
interface StopTreeMark extends StopMark {
  readonly root: StopRoot;
  /** The session it ended at work, which goes on once this is lifted; null when it wasn't working. */
  readonly resume: string | null;
  /** It was working outside githost, where this can't stop it. */
  readonly outside: boolean;
}

/** A stop as the agent's seal, its home Tenant and its page have it. */
interface StopFact {
  readonly at: number;
  /** The login of who stopped it, as it was then. */
  readonly by: string;
}

/** A stop as whoever stops the agent is answered, and its page has it: with why. */
interface StopSaid extends StopFact {
  readonly why: string;
  /** The login of the agent, or person, it was stopped with (githost#428); null for a stop of its own. */
  readonly top: string | null;
}

/** Most characters of a stop's why. */
const MAX_WHY = 500;

/** GET /stop/standing's answer: may this agent use its saved keys now, as its own account has it. */
type StopKeyStanding =
  | {
      readonly may: true;
      /** Its owner, whose Tenant is its home: whom an account's keys object asks about it (githost#757). */
      readonly homeId: number;
    }
  | {
      readonly may: false;
      /** `agent`: revoked or retired. `stopped`: stopped, until it's started again. */
      readonly why: "agent" | "stopped";
    };

/**
 * The why of the stop an organization's agent is given when the person at the top of its chain leaves
 * the organization: by the organization, as an owner (SessionOps.stopCreatorLeft).
 */
const CREATOR_LEFT_WHY = "the person it worked for left the organization";

export { CREATOR_LEFT_WHY, MAX_WHY };
export type {
  StopFact as Fact,
  StopKeyStanding as KeyStanding,
  StopMark as Mark,
  StopRank as Rank,
  StopRoot as Root,
  StopTreeMark as TreeMark,
  StopSaid as Said,
  StopStanding as Standing,
};
