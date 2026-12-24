// Every place an account saves one name (githost#1058): what an owner with a leaked key looks through for other copies.
import type { Kind } from "../../saved-names/saved-names.ts";

interface Repository {
  readonly repoId: number;
  readonly name: string;
}

interface Place {
  readonly kind: Kind;
  /** Null: the organization's own, or the person's. */
  readonly repository: Repository | null;
  /** A saved key's, for its page. */
  readonly number: number | null;
  readonly environment: string | null;
}

/** What can't be counted as having none. */
interface Unknown {
  /** The first MAX_UNKNOWN repositories, by name, that haven't told their names yet, or couldn't tell them all. */
  readonly repositories: readonly Repository[];
  /** How many there are; null where there are more repositories than it looks through. */
  readonly total: number | null;
  /** The account's own lists that didn't answer. */
  readonly own: readonly Kind[];
}

interface Answer {
  readonly name: string;
  /** The first MAX_PLACES: the account's own, then by repository. */
  readonly places: readonly Place[];
  /** How many there are; null past what it counts. */
  readonly total: number | null;
  readonly unknown: Unknown;
}

const MAX_PLACES = 100;
const MAX_UNKNOWN = 50;
/** Most of a name's places it counts. */
const MAX_COUNTED = 1_000;
/** Most repositories it looks through for those that haven't told. */
const MAX_LOOKED = 3_000;

export type { Answer, Place, Repository, Unknown };
export { MAX_COUNTED, MAX_LOOKED, MAX_PLACES, MAX_UNKNOWN };
