// The keys a person or an organization keeps for their agents (githost/githost#757), as their own Tenant answers
// them: the keys object's own answer (keys/keys.ts), and beside each agent and repository what only a Tenant knows.
import type * as Keys from "../../keys/keys.ts";
import type { RepoKeys } from "../reach/reach.ts";

/** Another key of the same name, by its id's two parts: `r12` or `a5`, and its number there. */
interface OtherKey {
  readonly scope: string;
  readonly number: number;
}

/** An agent that has the key. */
interface User extends Keys.UserView {
  /** Whether it can use no key now: stopped, cut off or retired. Null when its home wasn't asked. */
  readonly stopped: boolean | null;
  /** The nearer keys of this name it was given, or last started with, which it uses in place of this one where each is its key. */
  readonly instead: readonly OtherKey[];
}

/** A repository that has the key. */
interface Repository extends Keys.RepoView {
  /** Whether it's still the organization's: once it isn't, no use there is allowed. */
  readonly ours: boolean;
  /** How many agents may write there now, by the rows here. Null past what one answer counts. */
  readonly agents: number | null;
}

interface Row extends Omit<Keys.Row, "users" | "repositories"> {
  readonly users: readonly User[];
  /** The first LISTED it was given to, those where the most agents may write first. */
  readonly repositories: readonly Repository[];
  /** How many it was given to in all, and in how many of those at least one agent may write now. */
  readonly repositoryCount: number;
  readonly openCount: number;
}

interface View extends Omit<Keys.View, "users" | "repositories"> {
  readonly users: readonly User[];
  readonly repositories: readonly Repository[];
}

/** An ask for a key here, waiting or over (Keys.AskAnswer), with who has the key. */
interface AskAnswer extends Omit<Keys.AskAnswer, "key"> {
  readonly key: View | null;
}

/** The repositories here that keep keys of their own, which aren't in this list. */
interface Keeping {
  /** The first MAX_KEEPING by name, and how many keys each has, as it last said. */
  readonly repositories: readonly RepoKeys[];
  /** How many more there are; null past what one answer counts. */
  readonly more: number | null;
}

interface Answer {
  readonly canSave: boolean;
  readonly keys: readonly Row[];
  readonly keeping: Keeping;
}

/** POST /reach/key-names, to an agent's home: agents and a key's name, and what each has of that name. */
interface NamesAsk {
  readonly agentId: number;
  readonly name: string;
}

interface NamesAnswer extends NamesAsk {
  readonly stopped: boolean;
  readonly keys: readonly OtherKey[];
}

/** How many of a key's repositories the list names; the key's own page has them all. */
const LISTED = 3;
/** Most asked about in one NamesAsk list. */
const MAX_NAMES = 300;
/** Most homes one answer asks: an agent of another says nothing of `instead`, and null of `stopped`. */
const MAX_HOMES = 5;
/** Most repositories one answer counts the agents of. */
const MAX_COUNTED = 100;
/** Most repositories with keys of their own one answer names: the first by name, of the MAX_KEEPING_READ it reads. */
const MAX_KEEPING = 50;
/** Most of those it reads. Past them it can't say how many more there are, nor that it named the first of all. */
const MAX_KEEPING_READ = 500;

export type {
  Answer,
  AskAnswer,
  Keeping,
  NamesAnswer,
  NamesAsk,
  OtherKey,
  Repository,
  Row,
  User,
  View,
};
export {
  LISTED,
  MAX_COUNTED,
  MAX_HOMES,
  MAX_KEEPING,
  MAX_KEEPING_READ,
  MAX_NAMES,
};
