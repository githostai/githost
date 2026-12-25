// Where a key's or a secret's name is saved in a repository (githost#1058): what the repository tells its owner's home,
// so that after a leak an owner sees every place that saves the name in one answer. Names, never values.

/** A saved key, or a secret: Actions', Codespaces' or one environment's. */
type Kind = "key" | "actions" | "codespaces" | "environment";

/** When its value was last saved, and by whom (githost#1072); null where that isn't known. */
interface Change {
  readonly at: number | null;
  readonly byId: number | null;
}

interface Saved extends Change {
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
  /** The last change of each: a key's or a secret's, by its name. */
  readonly changes: readonly (Change & {
    readonly of: "key" | "secret";
    readonly name: string;
  })[];
}

const UNKNOWN: Change = { at: null, byId: null };

/** The last change of one of what a keys object names. */
function changeOf(
  { changes }: InKeys,
  of: "key" | "secret",
  name: string,
): Change {
  const c = changes.find((x) => x.of === of && x.name === name);
  return c === undefined ? UNKNOWN : { at: c.at, byId: c.byId };
}

/** Most environments' secrets one telling carries: each environment keeps at most 100, and there may be any number. */
const MAX_ENVIRONMENT_NAMES = 300;
/** Most names in one telling: 100 each of the three others, which is all each keeps. */
const MAX_NAMES = MAX_ENVIRONMENT_NAMES + 300;

const KINDS: readonly Kind[] = ["key", "actions", "codespaces", "environment"];
const isKind = (v: unknown): v is Kind => KINDS.some((k) => k === v);

export type { Change, InKeys, Kind, Saved, Told };
export { changeOf, isKind, MAX_ENVIRONMENT_NAMES, MAX_NAMES };
