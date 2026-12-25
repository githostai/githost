// Where a key's or a secret's name is saved in a repository (githost#1058): what the repository tells its owner's home,
// so that after a leak an owner sees every place that saves the name in one answer. Names, never values.

/** A saved key, or a secret: Actions', Codespaces' or one environment's. */
type Kind = "key" | "actions" | "codespaces" | "environment";

interface Saved {
  readonly kind: Kind;
  readonly name: string;
  /** A saved key's number, or an environment's name; "" for the other two. */
  readonly place: string;
}

/** Every name a repository saves, as it stood when it told them. */
interface Told {
  readonly names: readonly Saved[];
  /**
   * The kinds these may not be all of: it couldn't read them, and none is here, or its environments save more than
   * MAX_ENVIRONMENT_NAMES. Empty: they're all here.
   */
  readonly missing: readonly Kind[];
}

/** GET /names, from a keys object: its saved keys, and its secrets' names. Of an organization's Actions object, those alone. */
interface InKeys {
  readonly keys: readonly { readonly number: number; readonly name: string }[];
  readonly secrets: readonly string[];
}

/** Most environments' secrets one telling carries: each environment keeps at most 100, and there may be any number. */
const MAX_ENVIRONMENT_NAMES = 300;
/** Most names in one telling: 100 each of the three others, which is all each keeps. */
const MAX_NAMES = MAX_ENVIRONMENT_NAMES + 300;

const KINDS: readonly Kind[] = ["key", "actions", "codespaces", "environment"];
const isKind = (v: unknown): v is Kind => KINDS.some((k) => k === v);

export type { InKeys, Kind, Saved, Told };
export { isKind, MAX_ENVIRONMENT_NAMES, MAX_NAMES };
