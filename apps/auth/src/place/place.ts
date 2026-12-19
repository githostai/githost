// The place aspect of the Account Domain: where an owner's agents run, as a person chose it
// (MECHANISMS.md §8, `runs-on`; projects/product requirements.md, "Where an agent runs"). The rows are
// at the owner's object, beside its computers and its agents' tree, so a start reads them all in the one
// call it makes there anyway (runner-ops.ts pickRunner).

/**
 * On one of the owner's computers, where a start waits while it's off or full; on githost, in its own
 * container; or on a computer, and on githost when that's off or full, settled at each start.
 */
type Place = "computer" | "githost" | "computer-or-githost";

const PLACES: readonly Place[] = ["computer", "githost", "computer-or-githost"];

const isPlace = (value: unknown): value is Place =>
  PLACES.some((place) => place === value);

/** What's chosen: the place, and which computer (null: any of the owner's, or none on githost). */
interface PlaceChoice {
  readonly place: Place;
  readonly runner: string | null;
}

/** An agent's own choice, and what holds for it once those above it are counted. Null: nobody chose. */
interface PlaceView {
  readonly chosen: PlaceChoice | null;
  readonly holds: PlaceChoice | null;
}

const onComputer = (place: Place): boolean => place !== "githost";
const onGithost = (place: Place): boolean => place !== "computer";

/** `below` as far as `above` allows it; all of `above` when they share nothing. */
function within(above: PlaceChoice, below: PlaceChoice): PlaceChoice {
  const computer = onComputer(above.place) && onComputer(below.place);
  const githost = onGithost(above.place) && onGithost(below.place);
  if (!computer && !githost) return above;
  if (!computer) return { place: "githost", runner: null };
  return {
    place: githost ? "computer-or-githost" : "computer",
    // A computer named above is the only one its agents below it may use.
    runner: above.runner ?? below.runner,
  };
}

/**
 * What holds for an agent, from its own choice and those of the agents above it, the agent's first: an
 * agent runs only where the one that started it may, so "on my computer" holds for everyone below it.
 */
function holds(choices: readonly PlaceChoice[]): PlaceChoice | null {
  return choices.reduceRight<PlaceChoice | null>(
    (above, below) => (above === null ? below : within(above, below)),
    null,
  );
}

export type { Place, PlaceChoice as Choice, PlaceView as View };
export { PLACES, holds, isPlace as is, onComputer, onGithost };
