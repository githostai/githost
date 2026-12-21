// The states of an agent's machine, which is its codespace (docs/contributing/runners.md): GitHub's codespace words.
// Told on a transition only: githostd says what it knows from inside (`Available`, `ShuttingDown`),
// the engine's word that the container is gone makes it `Shutdown`, or `Failed` when nobody asked.
// `Queued`: asked for, and waiting for a place among its owner's agents running at once.

const MACHINE_STATES = [
  "Queued",
  "Starting",
  "Available",
  "ShuttingDown",
  "Shutdown",
  "Failed",
] as const;
type MachineState = (typeof MACHINE_STATES)[number];

/** The longest idle timeout a machine says, in minutes: a week. */
const MAX_IDLE_MINUTES = 7 * 24 * 60;

/**
 * How long a machine's agent has to finish once it's stopped, retired or past the month's machine time:
 * its last push, its save. The engine keeps it, and a codespace's page says when it ends.
 */
const MACHINE_FINISH_MS = 10 * 60_000;

function isMachineState(value: unknown): value is MachineState {
  return MACHINE_STATES.some((s) => s === value);
}

/** An idle timeout in whole minutes: 0 never shuts the machine for idleness. */
function isIdleMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_IDLE_MINUTES
  );
}

/**
 * An agent's session waits for a place among its owner's agents running at once: it's asked to start, or
 * asked awake, and its machine is `Queued`. One rule for its own page, its owner's lists and REST.
 */
const waitsForPlace = (
  session: string,
  machine: MachineState | null,
): boolean =>
  machine === "Queued" && (session === "starting" || session === "asleep");

export type { MachineState };
export {
  waitsForPlace,
  MACHINE_FINISH_MS,
  MACHINE_STATES,
  MAX_IDLE_MINUTES,
  isIdleMinutes,
  isMachineState,
};
