// The places aspect's logic, run inside the payer's Tenant. Synchronous SQL with no await, so two
// holders asking at once are answered one after the other and never both given the last place.
//
// Who gets a free place: whoever has waited longest, holder by holder. One that's given places goes
// to the back of the line for the rest it wants, so a repository with a 256-job matrix takes turns
// with another that wants one. Places kept for those ahead in line aren't kept for long: they're
// told, at most TELL of them at a time, and one that doesn't ask within ANSWER_MS is passed over.
// Every ask tells the next ones, so a free place finds its way down the line however long it is.
import type { SqlStorage } from "@cloudflare/workers-types";
import { countItems } from "@githost/lib/row-meter-part";
import * as PlacesSql from "./places-sql.ts";
import type * as Places from "./places.ts";

/** How many of each kind run at once for a payer, unless the operator says otherwise. */
const DEFAULT_PLACES = 20;
/** How long a place is good for: a holder renews well within it. */
const LEASE_MS = 15 * 60_000;
/** A holder that hasn't asked in this long no longer waits. */
const QUIET_MS = LEASE_MS;
/** How many are told when places are free. */
const TELL = 2;
/** How long one that was told has before others go ahead of it. A session asks once a minute. */
const ANSWER_MS = 90_000;
/** The most names in one ask, its two lists together: past what a repository may have active. */
const MAX_NAMES = 2000;
/** The longest name, and holder. */
const MAX_NAME = 64;
/** The most places the operator may give one payer. */
const MAX_PLACES = 10_000;
/** The most places that ran out one call removes; what's left goes in the next (`lapse`). */
const LAPSE = 10;
/** The most quiet waits one call removes, the quietest first, and as many that let their turn pass. */
const QUIET = 20;
/**
 * How far down the line an ask reads. One further back waits its turn: those ahead are told first, a few
 * at a time, and it moves up as they're answered, or leave the line ANSWER_MS after they're told and
 * don't ask.
 */
const AHEAD = 100;

const KINDS: readonly Places.Kind[] = ["job", "session"];

const placesOf = (sql: SqlStorage, kind: Places.Kind): number =>
  PlacesSql.selectLimit(sql, kind) ?? DEFAULT_PLACES;

/**
 * Places that ran out go, at most LAPSE of them: the holders whose places went, and whether more wait
 * to go. Every place that goes, other than one given back in an ask, goes here, so what counts by a
 * session's place (machine-time-ops.ts) hears of each. In the caller's transaction.
 */
function lapse(
  sql: SqlStorage,
  kind: Places.Kind,
  now: number,
): { readonly gone: readonly string[]; readonly more: boolean } {
  const gone = PlacesSql.dropLapsed(sql, kind, now, LAPSE);
  return { gone: [...new Set(gone)], more: gone.length === LAPSE };
}

/**
 * Answer an ask, who to tell that a place is free, and the holders whose places went (`lapse`'s, and
 * the asker's own when it gives back its place in its own name). In the caller's transaction.
 */
function ask(
  sql: SqlStorage,
  body: Places.Ask,
  now: number,
): {
  readonly answer: Places.Answer;
  readonly tell: readonly string[];
  readonly gone: readonly string[];
  readonly more: boolean;
} {
  const { kind, holder } = body;
  // Each name it sends (at most MAX_NAMES) is an item: read, held and kept.
  countItems(body.holds.length + body.wants.length);
  const lapsed = lapse(sql, kind, now);
  PlacesSql.dropQuiet(sql, kind, now - QUIET_MS, QUIET);
  PlacesSql.dropPassed(sql, kind, now - ANSWER_MS, QUIET);
  const places = placesOf(sql, kind);
  const until = now + LEASE_MS;
  const had = new Set(PlacesSql.selectHeld(sql, kind, holder));
  const holds = new Set(body.holds);
  const wants = [...new Set(body.wants)].filter((n) => !holds.has(n));
  // An ask whose answer was lost: what it was given then is still its own.
  const kept = wants.filter((n) => had.has(n));
  const more = wants.filter((n) => !had.has(n));
  const since = PlacesSql.selectWait(sql, kind, holder)?.since ?? now;
  const ahead = PlacesSql.wantedBefore(sql, {
    kind,
    holder,
    since,
    told: now - ANSWER_MS,
    ahead: AHEAD,
  });
  const free =
    ahead === undefined
      ? 0
      : places -
        PlacesSql.countTaken(sql, kind, holder) -
        holds.size -
        kept.length -
        ahead;
  const taken = more.slice(0, Math.max(0, free));
  const granted = wants.filter((n) => had.has(n) || taken.includes(n));
  const held = [...holds, ...granted];
  PlacesSql.putHeld(sql, kind, holder, held, until);
  const gaveBack = had.has(holder) && !held.includes(holder);
  const left = more.length - taken.length;
  if (left === 0) PlacesSql.dropWait(sql, kind, holder);
  else
    PlacesSql.putWait(sql, {
      kind,
      holder,
      wanted: left,
      since: taken.length > 0 ? now : since,
      askedAt: now,
    });
  const all = PlacesSql.countTaken(sql, kind, null);
  // The asker has just heard: what's free now is for those ahead of it, or for anyone.
  const tell =
    places > all ? PlacesSql.takeUntold(sql, kind, TELL, holder, now) : [];
  return {
    answer: { granted, places, taken: all, until },
    tell,
    gone: gaveBack ? [...lapsed.gone, holder] : lapsed.gone,
    more: lapsed.more,
  };
}

/** The operator's number for a kind, and who to tell now that it may be higher. */
function set(
  sql: SqlStorage,
  body: Places.Set,
  now: number,
): readonly string[] {
  PlacesSql.putLimit(sql, body);
  return placesOf(sql, body.kind) > PlacesSql.countTaken(sql, body.kind, null)
    ? PlacesSql.takeUntold(sql, body.kind, TELL, null, now)
    : [];
}

/** Both kinds as they stand. */
function state(sql: SqlStorage, now: number): Places.State {
  const of = (kind: Places.Kind) => {
    PlacesSql.dropQuiet(sql, kind, now - QUIET_MS, QUIET);
    PlacesSql.dropPassed(sql, kind, now - ANSWER_MS, QUIET);
    return {
      places: placesOf(sql, kind),
      taken: PlacesSql.countTaken(sql, kind, null),
      waiting: PlacesSql.countWaiting(sql, kind),
    };
  };
  return { job: of("job"), session: of("session") };
}

export {
  AHEAD,
  ANSWER_MS,
  DEFAULT_PLACES,
  KINDS,
  LAPSE,
  LEASE_MS,
  MAX_NAME,
  MAX_NAMES,
  MAX_PLACES,
  QUIET,
  QUIET_MS,
  TELL,
  ask,
  lapse,
  set,
  state,
};
