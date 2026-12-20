// Home's row for each of the viewer's computers that waits for their answer on its agents' transcripts
// (githost#241), from one read of their Account's computers (./read.ts readComputers). The answer is on
// the computer's own page, which says what's sent and who reads it before they choose, so Home only
// says which computers wait, and links there.

/** The computers Home names; past them, Settings › Runners has the rest. */
export const COMPUTERS_SHOWN = 3;

/** A computer that waits for the viewer's answer, as Home shows it. */
export interface ComputerWaiting {
  readonly name: string;
  /** Its page, where they answer. */
  readonly href: string;
}

/** What waits: the first few, oldest asked first, and how many more. */
export interface ComputersWaiting {
  readonly shown: readonly ComputerWaiting[];
  readonly more: number;
}

/** Home's rows of the computers waiting, in the order given. */
export function computersOf(
  waiting: readonly { readonly machineId: string; readonly name: string }[],
): ComputersWaiting {
  return {
    shown: waiting.slice(0, COMPUTERS_SHOWN).map((m) => ({
      name: m.name,
      href: `/settings/runners/computers/${encodeURIComponent(m.machineId)}`,
    })),
    more: Math.max(0, waiting.length - COMPUTERS_SHOWN),
  };
}
