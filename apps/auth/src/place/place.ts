// The place aspect of the Account Domain: where an owner's agents run, as a person chose it
// (docs/contributing/runners.md, `runs-on`; projects/product requirements.md, "Where an agent runs"). The rows are
// at the owner's object, beside its computers and its agents' tree, so a start reads them all in the one
// call it makes there anyway (runner-ops.ts pickRunner).

/**
 * On one of the owner's computers, where a start waits while it's off or full; on githost, in its own
 * container; or on a computer, and on githost when that's off or full, settled at each start.
 */
type Place = "computer" | "codespaces" | "githost" | "computer-or-githost";

const PLACES: readonly Place[] = ["computer", "githost", "computer-or-githost"];

const isPlace = (value: unknown): value is Place =>
  PLACES.some((place) => place === value);

/** What's chosen: the place, and which computer (null: any of the owner's, or none on githost). */
interface PlaceChoice {
  readonly place: Place;
  readonly runner: string | null;
}

/** Where an agent last ran: on a computer of its owner's, or in githost's container. */
type PlaceRan = "computer" | "githost";

/** Nowhere to start: it runs on a computer, and its owner has none now. Going to githost is a person's to say. */
const NO_COMPUTER = "no-computer";

/**
 * An agent's own choice, and what holds for it once those above it are counted (null: nobody chose); and where
 * its next start goes, which is what a start asks too (nextOf).
 */
interface PlaceView {
  readonly chosen: PlaceChoice | null;
  readonly holds: PlaceChoice | null;
  readonly next: PlaceChoice | typeof NO_COMPUTER;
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

/**
 * Where an agent's next start goes: the one answer, for every kind of start and every page (product
 * requirements.md, "Where an agent runs"). What a person chose; else where it last ran, so joining or removing a
 * computer never moves it; else, for one that never ran, or whose computer was removed with none left, its
 * owner's computers if there are any, and githost only if there are none. githost spends its owner's money, so an
 * agent goes there only by a person's choice, by having run there, or for want of any computer: an agent its
 * computer's removal left with none goes back to where it could have started when it was made, rather than
 * waiting for someone to open its page (githost#237, product-head).
 */
function nextOf(of: {
  readonly holds: PlaceChoice | null;
  /** Null: never, or only in somebody's own Claude Code, which no start can go back to. */
  readonly ran: PlaceRan | null;
  /** Whether its owner has a computer joined. */
  readonly computers: boolean;
}): PlaceChoice | typeof NO_COMPUTER {
  const { holds, ran, computers } = of;
  const computer: PlaceChoice = { place: "computer", runner: null };
  const githost: PlaceChoice = { place: "githost", runner: null };
  if (holds !== null)
    return holds.place === "computer" && !computers ? NO_COMPUTER : holds;
  if (ran === "githost") return githost;
  if (computers) return computer;
  return githost;
}

export type {
  Place,
  PlaceChoice as Choice,
  PlaceRan as Ran,
  PlaceView as View,
};
export {
  PLACES,
  NO_COMPUTER,
  holds,
  isPlace as is,
  nextOf,
  onComputer,
  onGithost,
};
