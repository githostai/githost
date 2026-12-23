import type { MachineMemory } from "./machine-view";

/** Said under this much left. Typing slows once under about 100 MB is left, and one more build can take 400. */
const SAY_UNDER_MB = 400;

/** What the largest size has, about: past this there's no larger one to choose. */
const LARGEST_MB = 12_000;

/**
 * What a page goes on saying of memory, told `next`. Once said, it stays until the machine says nothing more (it does
 * under 600 MB), so a build that comes and goes doesn't make the line do the same.
 */
export const stillLittle = (
  had: MachineMemory | null,
  next: MachineMemory | null,
): MachineMemory | null =>
  next !== null && (had !== null || next.left < SAY_UNDER_MB) ? next : null;

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;

/** What uses the most, in two parts around its program's name. */
export function mostWords({
  agent,
  used,
}: NonNullable<MachineMemory["most"]>): {
  readonly before: string;
  readonly after: string;
} {
  return agent === null
    ? { before: "", after: ` uses the most, ${gb(used)}.` }
    : {
        before: `${agent.split("/").at(-1) ?? agent} uses the most, ${gb(used)}, and the largest part is `,
        after: ".",
      };
}

export const hasLargerSize = ({ total }: MachineMemory): boolean =>
  total < LARGEST_MB;
