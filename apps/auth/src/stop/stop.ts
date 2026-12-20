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
}

/** A stop: when, by whom, and why in their words ('' when they gave none). */
interface StopMark {
  readonly at: number;
  readonly by: StopStanding;
  readonly why: string;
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
}

/** Most characters of a stop's why. */
const MAX_WHY = 500;

/** GET /stop/standing's answer: may this agent use its saved keys now, as its own account has it. */
type StopKeyStanding =
  | { readonly may: true }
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
  StopSaid as Said,
  StopStanding as Standing,
};
