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
import type { KeysPlace } from "./keys-place.ts";

export type SavedAnswer = Awaited<ReturnType<typeof Tenant.accountKeys.names>>;

/** One name, whatever its capitals, and each place that saves it. */
export interface SavedName {
  readonly name: string;
  readonly places: readonly NamedPlace[];
}

export interface AllSaved extends Unheard {
  readonly names: readonly SavedName[];
  /** Where the next page starts; null: this is the last. */
  readonly next: string | null;
  /** Whether the next page has more places for the last name here. */
  readonly goesOn: boolean;
}

/** A page's cursor: a name and where it is, as names-kept.ts writes it (percent-encoded, so without a comma). */
export const savedKey = (k: string): boolean =>
  /^%5B[A-Za-z0-9%_.!~*'()-]{1,2000}$/.test(k);

/** The pages back that an address keeps: each of its cursors has a name in it, and an address has a limit. */
export const SAVED_TRAIL = 30;

/** An answer as the page says it. */
export function allSavedOf(p: KeysPlace, a: SavedAnswer): AllSaved {
  const names: { name: string; places: NamedPlace[] }[] = [];
  for (const e of a.entries) {
    const last = names.at(-1);
    const place = namedPlace(p, e);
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
