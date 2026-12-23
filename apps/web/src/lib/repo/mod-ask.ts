// Asking an agent for a mod, from a repository's Mods page (githost#881): New issue, filled in with what was said.
import { newIssuePath } from "../format.ts";

/** The most that can be said there: it travels in the link to New issue. */
export const ASKED_MOST = 1000;
const TITLE_MOST = 80;

/** What was said as an issue's title: its first line, cut at a word. */
function titleOf(words: string): string {
  const line = words.split("\n", 1)[0]?.trim() ?? "";
  if (line.length <= TITLE_MOST) return line.replace(/\.$/, "");
  return `${line.slice(0, TITLE_MOST).replace(/\s+\S*$/, "")}…`;
}

/** New issue in `repo`, filled in to ask `agent` for the mod described in `words`; `origin` is this githost's. */
export function askForMod(
  repo: string,
  words: string,
  agent: string,
  origin: string,
): string {
  const said = words.trim().slice(0, ASKED_MOST);
  const body = [
    said,
    `Please write this as a mod: one new file in .githost/mods/, with the mods that are here already left as they are. How mods work: ${origin}/docs/using/mods`,
    "If it needs something this repository doesn't have yet, such as a label, make that too.",
    "Open a pull request, and say in it what the mod will write or start, when it won't, and that whoever merges it answers for what the mod does.",
  ].join("\n\n");
  return `${newIssuePath(repo)}?${new URLSearchParams({ title: titleOf(said), body, assignees: agent })}`;
}
