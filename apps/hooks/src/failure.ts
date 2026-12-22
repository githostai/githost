// What a hook's run is said to have died of, when the runtime's own words don't say it for a person.

/** What the runtime throws when an isolate has had its `cpuMs`. */
const CPU_SPENT = /exceeded CPU time limit/i;
/** What it throws when one went past the memory Cloudflare allows any isolate, which nothing here can lower. */
const MEMORY_SPENT = /exceeded memory limit/i;

/** Why a call that threw `e` came to nothing, for its run's message: one allowed `cpuMs` of CPU. */
export function saidOf(e: unknown, cpuMs: number): string {
  const said = e instanceof Error ? e.message : String(e);
  // It ran, and may have written something first: "couldn't run" would say otherwise.
  if (CPU_SPENT.test(said))
    return `used more than ${String(cpuMs)} ms of CPU`;
  if (MEMORY_SPENT.test(said)) return "ran out of memory, at 128 MB";
  // Its own full stop goes: a sentence follows it.
  return `couldn't run: ${said.replace(/\.$/, "")}`;
}
