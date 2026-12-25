// Every place an account saves one name (githost#1058): what an owner with a leaked key looks through for other copies.
import type { Change, Kind } from "../../saved-names/saved-names.ts";

interface Repository {
  readonly repoId: number;
  readonly name: string;
}

interface Place extends Change {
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

/** One name saved in one place. */
interface Entry extends Place {
  readonly name: string;
}

/** A page of every name the account and its repositories save (githost#1072), in the order of `Key`. */
interface List {
  readonly entries: readonly Entry[];
  /** Where the next page starts; null: this is the last. A search's page may be short, or empty, with one after it. */
  readonly next: string | null;
  /** Whether the next page starts with more places for the last name here. */
  readonly goesOn: boolean;
  readonly unknown: Unknown;
}

/** Where an entry stands: its name whatever its capitals, then its repository (0: the account's own), kind and place. */
type Key = readonly [name: string, repoId: number, kind: string, place: string];

/** Capitals as SQLite's NOCASE folds them, A to Z alone: the order of the names' index. */
const folded = (name: string): string =>
  name.replaceAll(/[A-Z]/g, (c) => c.toLowerCase());

/** The order the index has them in. */
function compare(a: Key, b: Key): number {
  const x = [folded(a[0]), a[1], a[2], a[3]] as const;
  const y = [folded(b[0]), b[1], b[2], b[3]] as const;
  for (const [i, v] of x.entries()) {
    const w = y[i];
    if (w !== undefined && v !== w) return v < w ? -1 : 1;
  }
  return 0;
}

/** With no comma in it, so a page's address can hold several (apps/web/src/lib/paging.ts). */
const formatKey = (key: Key): string => encodeURIComponent(JSON.stringify(key));

/** A `next` as it came back; undefined where it isn't one. */
function parseKey(raw: string): Key | undefined {
  let v: unknown;
  try {
    v = JSON.parse(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
  if (!Array.isArray(v) || v.length !== 4) return undefined;
  const [name, repoId, kind, place] = v as readonly unknown[];
  return typeof name === "string" &&
    typeof repoId === "number" &&
    Number.isSafeInteger(repoId) &&
    typeof kind === "string" &&
    typeof place === "string"
    ? [name, repoId, kind, place]
    : undefined;
}

/** Entries on one page. */
const MAX_LISTED = 100;
/** Names a page looks through for those a search asks for. */
const MAX_SEARCHED = 3_000;
const MAX_PLACES = 100;
const MAX_UNKNOWN = 50;
/** Most of a name's places it counts. */
const MAX_COUNTED = 1_000;
/** Most repositories it looks through for those that haven't told. */
const MAX_LOOKED = 3_000;

export type { Answer, Entry, Key, List, Place, Repository, Unknown };
export {
  compare,
  folded,
  formatKey,
  MAX_COUNTED,
  MAX_LISTED,
  MAX_LOOKED,
  MAX_PLACES,
  MAX_SEARCHED,
  MAX_UNKNOWN,
  parseKey,
};
