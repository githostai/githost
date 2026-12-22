// "In your codespaces" (program#474): which of a person's own codespaces a start goes to, and how such a start
// stands now. The start's pick (runner-ops.ts) and the pages that say it beforehand both ask here.
import type { MachineState } from "@githost/lib/machine-state";

/** A codespace of its person's, as this weighs it. One their access has ended to isn't among them. */
interface Candidate {
  readonly id: string;
  /** Its address, for a link to its page. */
  readonly name: string;
  readonly displayName: string;
  /** Whether its person said agents may work there: it still stands while asleep. */
  readonly standingBy: boolean;
  /** Whether Claude is signed in there, as it last said; null: it hasn't said. */
  readonly signedIn: boolean | null;
  readonly state: MachineState;
  readonly capacity: number;
  /** Its person's agents running, starting or waking there, which take its places. Those asleep take none. */
  readonly live: number;
  /** All of their agents there, asleep ones included. */
  readonly placed: number;
}

type At = Pick<Candidate, "id" | "name" | "displayName">;

/** Why a start would wait where it goes: for one there to finish, or for its person. */
type Waits = "full" | "sign-in" | "not-standing-by";

/**
 * How a start in their codespaces stands. `ready`: it starts, in `at` as things are now, which wakes for it
 * where `wakes`. `full` and `sign-in`: it waits in `at`. `not-standing-by`: agents may work in none of them, and
 * `at` is one its person could let them work in. `none`: they have no codespaces.
 */
type InCodespaces =
  | { readonly state: "ready"; readonly wakes: boolean; readonly at: At }
  | { readonly state: Waits; readonly at: At }
  | { readonly state: "none" };

/** The same for one agent, which goes back to the codespace its conversation is in. */
type ForAgent = InCodespaces & {
  /** It goes back to where its last conversation is. */
  readonly back: boolean;
  /** Its last conversation is in this one, where its person has stopped agents: a start of theirs leaves it. */
  readonly left: At | null;
};

const atOf = ({ id, name, displayName }: Candidate): At => ({
  id,
  name,
  displayName,
});

/** Its machine is up, or on its way: a start there waits for no wake. */
const isUp = (c: Candidate): boolean =>
  c.state === "Available" || c.state === "Starting" || c.state === "Queued";

const roomIn = (c: Candidate): number => c.capacity - c.live;

/** What a start there would wait for; undefined: nothing. */
function waitsIn(c: Candidate): Waits | undefined {
  if (!c.standingBy) return "not-standing-by";
  if (c.signedIn === false) return "sign-in";
  return roomIn(c) <= 0 ? "full" : undefined;
}

/** Ids of the codespaces someone stopped, for a start their person doesn't make: it would wait there for them. */
type Stopped = ReadonlySet<string>;

/** Their own start: it brings up one they stopped as it does one asleep. */
const NONE_STOPPED: Stopped = new Set();

/** Lower goes first: what starts now, then what waits for an agent to finish, then what waits for a person. */
const rankOf = (c: Candidate, stopped: Stopped): number => {
  const waits = waitsIn(c);
  if (stopped.has(c.id) && (waits === undefined || waits === "full")) return 3;
  // One that hasn't said is likely new and not signed in to, so it comes after those that have.
  if (waits === undefined) return c.signedIn === true ? 0 : 1;
  return waits === "full" ? 2 : waits === "sign-in" ? 4 : 5;
};

/** The first a start goes to: by rank, up before asleep, the most room and the fewest asleep there, so agents spread; then the lower id. */
const first = (
  codespaces: readonly Candidate[],
  stopped: Stopped,
): Candidate | undefined =>
  codespaces.toSorted(
    (x, y) =>
      [
        rankOf(x, stopped) - rankOf(y, stopped),
        Number(isUp(y)) - Number(isUp(x)),
        roomIn(y) - roomIn(x),
        x.placed - y.placed,
      ].find((by) => by !== 0) ?? (x.id < y.id ? -1 : 1),
  )[0];

function standsAt(c: Candidate): InCodespaces {
  const waits = waitsIn(c);
  return waits === undefined
    ? { state: "ready", wakes: !isUp(c), at: atOf(c) }
    : { state: waits, at: atOf(c) };
}

/** How a start of an agent that never ran in one stands. */
function standing(
  codespaces: readonly Candidate[],
  stopped: Stopped = NONE_STOPPED,
): InCodespaces {
  const to = first(codespaces, stopped);
  return to === undefined ? { state: "none" } : standsAt(to);
}

/**
 * Where a start of an agent whose conversation is on runner `conversation` goes. Back to its codespace, where
 * its folder and conversation are, while agents may work there. Where its person has stopped them, a start they
 * make themselves (`asked`) leaves it for another; anything else that reaches the agent waits there, since
 * nobody but its person undoes their stop, or begins its work again somewhere else.
 */
function forAgent(
  codespaces: readonly Candidate[],
  conversation: string | null,
  asked: boolean,
  stopped: Stopped = NONE_STOPPED,
): ForAgent {
  const own = codespaces.find((c) => c.id === conversation);
  if (own === undefined)
    return { ...standing(codespaces, stopped), back: false, left: null };
  if (own.standingBy || !asked)
    return { ...standsAt(own), back: true, left: null };
  return { ...standing(codespaces, stopped), back: false, left: atOf(own) };
}

export type { At, Candidate, ForAgent, InCodespaces as Standing, Waits };
export { forAgent, standing };
