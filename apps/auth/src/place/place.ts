// The place aspect of the Account Domain: where an owner's agents run, as a person chose it
// (docs/contributing/runners.md, `runs-on`; projects/product requirements.md, "Where an agent runs"). The rows are
// at the owner's object, beside its computers and its agents' tree, so a start reads them all in the one
// call it makes there anyway (runner-ops.ts pickRunner).
import type * as InCodespaces from "./in-codespaces.ts";

/**
 * On one of the owner's computers, their own codespaces standing by among them, where a start waits while
 * it's off or full; in the owner's own codespaces, never on a computer of theirs or in githost's containers
 * (program#474); on githost, in its own container; or on a computer, and on githost when that's off or full,
 * settled at each start.
 */
type Place = "computer" | "codespaces" | "githost" | "computer-or-githost";

const PLACES: readonly Place[] = [
  "computer",
  "codespaces",
  "githost",
  "computer-or-githost",
];

const isPlace = (value: unknown): value is Place =>
  PLACES.some((place) => place === value);

/** What's chosen: the place, and which computer (null: any of the owner's; always null in `codespaces` and on githost). */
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
  /** How a start in the owner's codespaces stands for this agent now; null to anyone but their person. */
  readonly codespaces: InCodespaces.ForAgent | null;
}

const onComputer = (place: Place): boolean =>
  place === "computer" || place === "computer-or-githost";
const onGithost = (place: Place): boolean =>
  place === "githost" || place === "computer-or-githost";

/** Whether a runner's id is a codespace of the owner's: one of the computers "in your codespaces" allows. */
type IsCodespace = (runner: string) => boolean;

/** `below` as far as `above` allows it; all of `above` when they share nothing. */
function within(
  above: PlaceChoice,
  below: PlaceChoice,
  isCodespace: IsCodespace,
): PlaceChoice {
  // A codespace is one of its person's computers, so where either says codespaces, only those are shared:
  // the one the other names, or any where it names none.
  if (above.place === "codespaces" || below.place === "codespaces") {
    const other = above.place === "codespaces" ? below : above;
    if (other.place === "codespaces") return above;
    if (!onComputer(other.place)) return above;
    if (other.runner === null) return { place: "codespaces", runner: null };
    return isCodespace(other.runner)
      ? { place: "computer", runner: other.runner }
      : above;
  }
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
function holds(
  choices: readonly PlaceChoice[],
  isCodespace: IsCodespace,
): PlaceChoice | null {
  return choices.reduceRight<PlaceChoice | null>(
    (above, below) =>
      above === null ? below : within(above, below, isCodespace),
    null,
  );
}

/**
 * Where an agent's next start goes: the one answer, for every kind of start and every page (product
 * requirements.md, "Where an agent runs"). What a person chose; else where it last ran, so joining or removing a
 * computer never moves it; else, for one that never ran, beside the agent that starts it (on githost here; on a
 * computer or in a codespace the pick puts it there); else, or its computer removed with none left, its
 * owner's computers if there are any, and githost only if there are none. githost spends its owner's money, so an
 * agent goes there only by a person's choice, by having run there, beside its starter, which is at work there on the
 * same key and pays for it from its own budget (githost#870), or for want of any computer: an agent its
 * computer's removal left with none goes back to where it could have started when it was made, rather than
 * waiting for someone to open its page (githost#237, product-head).
 */
function nextOf(of: {
  readonly holds: PlaceChoice | null;
  /** Null: never, or only in somebody's own Claude Code, which no start can go back to. */
  readonly ran: PlaceRan | null;
  /** The agent starting it is at work in githost's container now. */
  readonly besideGithost: boolean;
  /** Whether its owner has a computer joined. */
  readonly computers: boolean;
}): PlaceChoice | typeof NO_COMPUTER {
  const { holds, ran, besideGithost, computers } = of;
  const computer: PlaceChoice = { place: "computer", runner: null };
  const githost: PlaceChoice = { place: "githost", runner: null };
  if (holds !== null)
    return holds.place === "computer" && !computers ? NO_COMPUTER : holds;
  if (ran === "githost" || (ran === null && besideGithost)) return githost;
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
