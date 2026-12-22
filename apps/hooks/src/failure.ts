// What a hook's run is said to have died of, when the runtime's own words don't say it for a person.

/** What the runtime throws when an isolate has had its `cpuMs`. */
const CPU_SPENT = /exceeded CPU time limit/i;

/** Why a call that threw `e` came to nothing, for its run's message: one allowed `cpuMs` of CPU. */
export function saidOf(e: unknown, cpuMs: number): string {
  const said = e instanceof Error ? e.message : String(e);
  // It ran, and may have written something first: "couldn't run" would say otherwise.
  return CPU_SPENT.test(said)
    ? `used more than its ${String(cpuMs)} ms of CPU`
    : `couldn't run: ${said}`;
}
