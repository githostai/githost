// Every key and secret an account and its repositories save, by name (githost#1072): one list for somebody who has a name,
// or part of one, and not which of the four kinds it is. Names only. The read is all-saved-read.ts; this is what the page
// makes of its answer.
import type * as Tenant from "@githost/repo/tenant";
import {
  namedPlace,
  unheardOf,
  type NamedPlace,
  type Unheard,
} from "./also-saved.ts";
import type { SavedBy, Savers } from "../saved-by.ts";
import type { KeysPlace } from "./keys-place.ts";

export type SavedAnswer = Awaited<ReturnType<typeof Tenant.accountKeys.names>>;

/** A place that saves it, and when its value was last saved there: after a leak, what tells an old copy from the new one. */
export interface SavedPlace extends NamedPlace {
  /** undefined: not known. */
  readonly at: number | undefined;
  readonly by: SavedBy | undefined;
}

/** One name, whatever its capitals, and each place that saves it. */
export interface SavedName {
  readonly name: string;
  readonly places: readonly SavedPlace[];
}

export interface AllSaved extends Unheard {
  readonly names: readonly SavedName[];
  /** Where the next page starts; null: this is the last. */
  readonly next: string | null;
  /** Whether the next page has more places for the last name here. */
  readonly goesOn: boolean;
}

/** A page's cursor: a name and where it is, as names-kept.ts writes it (percent-encoded, so without a comma, and nine
 * characters for one of an environment's in many scripts). */
export const savedKey = (k: string): boolean =>
  /^%5B[A-Za-z0-9%_.!~*'()-]{1,4000}$/.test(k);

/** The pages back that an address keeps: each of its cursors has a name in it, and an address has a limit. */
export const SAVED_TRAIL = 30;

/**
 * What a last page with no names on it says. `heard`: every list was read and every repository has told; without that, a
 * plain "no" would stand under the places it isn't known of, and somebody with a leaked key would take it.
 */
export const noneSaid = (
  find: string,
  first: boolean,
  heard: boolean,
): string => {
  if (!heard)
    return find === ""
      ? `githost has no ${first ? "" : "more "}names. The places above may still have some.`
      : `None of the ${first ? "" : "other "}names githost has includes “${find}”. The places above may still have it.`;
  if (find === "")
    return first ? "No keys or secrets are saved yet." : "No more names.";
  return first
    ? `No key or secret here has “${find}” in its name.`
    : `That was the last of them. Nothing more has “${find}” in its name.`;
};

/** An answer as the page says it; `by` names who saved each. */
export function allSavedOf(p: KeysPlace, a: SavedAnswer, by: Savers): AllSaved {
  const names: { name: string; places: SavedPlace[] }[] = [];
  for (const e of a.entries) {
    const last = names.at(-1);
    const place = {
      ...namedPlace(p, e),
      at: e.at ?? undefined,
      by: by(e.byId),
    };
    if (last?.name.toUpperCase() !== e.name.toUpperCase())
      names.push({ name: e.name, places: [place] });
    else
      last.places.push(
        e.name === last.name
          ? place
          : { ...place, what: `${place.what}, as ${e.name}` },
      );
  }
  return {
    names,
    next: a.next,
    goesOn: a.goesOn,
    ...unheardOf(p, a.unknown),
  };
}
