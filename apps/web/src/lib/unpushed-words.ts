// What a codespace's unpushed work is, in the words its delete question says (githost/program#474). Somebody
// deletes on these, so anything githost couldn't look at is said, and "nothing" only when it looked everywhere.
// The server draws them from what's stored; the browser again, from a fresh look, for one that's awake.
import {
  cloneAgent,
  hasWork,
  type MachineUnpushed,
  nothingUnpushed,
  type UnpushedClone,
  unpushedCounts,
} from "@githost/lib/machine-unpushed";
import { plural } from "./format.ts";

export const NOT_LOOKED =
  "githost hasn't been able to look, so there may be work here that's saved nowhere else.";

export const ALL_PUSHED = "Everything in its repositories is pushed.";

/** As a list under "Never pushed" says it, or as a sentence by itself. */
type Said = "listed" | "alone";

/**
 * A list's head for it, with whose folder it's in: two agents may each have a clone of the same repository, and their
 * lines would read as one said twice. One with no repository to name is named by its path, which says whose it is.
 */
function headOf(c: UnpushedClone): string {
  const agent = cloneAgent(c);
  return c.repository === null || agent === undefined
    ? (c.repository ?? c.path)
    : `${c.repository}, in ${agent}'s folder`;
}

const cloneLine = (c: UnpushedClone, as: Said): string =>
  as === "listed"
    ? `${headOf(c)}: ${unpushedCounts(c)}.`
    : `In ${c.repository ?? c.path}, ${unpushedCounts(c)} ${c.commits + c.files + c.stashes === 1 ? "was" : "were"} never pushed.`;

/** Whether any work was found, so the lines go under "Never pushed"; without, nobody knows of any. */
export const foundWork = (u: MachineUnpushed | null): boolean =>
  u !== null && (u.more > 0 || u.clones.some(hasWork));

/** A line for each repository with work, then what githost couldn't tell. Never empty. */
export function unpushedLines(
  u: MachineUnpushed,
  as: Said = "listed",
): readonly string[] {
  if (nothingUnpushed(u)) return [ALL_PUSHED];
  const found = u.clones.filter(hasWork).map((c) => cloneLine(c, as));
  if (u.more > 0)
    found.push(
      `${plural(u.more, "more repository", "more repositories")}${as === "listed" ? "" : ` ${u.more === 1 ? "has" : "have"} work that was never pushed`}.`,
    );
  // One too big to compare, with nothing counted, wasn't really looked at.
  const unseen =
    u.unread + u.clones.filter((c) => c.unsure && !hasWork(c)).length;
  const lines = [...found];
  if (unseen > 0)
    lines.push(
      found.length > 0
        ? `githost couldn't look in ${String(unseen)} more.`
        : `githost couldn't look in ${plural(unseen, "repository", "repositories")}, so there may be work there that's saved nowhere else.`,
    );
  if (u.cut)
    lines.push(
      found.length > 0 || unseen > 0
        ? "githost couldn't look everywhere, so there may be more."
        : "githost couldn't look everywhere, so there may be work here that's saved nowhere else.",
    );
  return lines;
}
