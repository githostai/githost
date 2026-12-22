// How a retired agent's download reads in its row (left.ts, githost#780). Pure.
import type * as Left from "@githost/auth/left";
import { NO_REPOSITORY } from "@githost/lib/inbound";
import { bytes } from "../format.ts";

type LeftRow = Left.View;

/** What one is, as its row leads with it. */
function leftTitle(l: LeftRow): string {
  if (l.hidden) return "A repository you can't see";
  if (l.folder === NO_REPOSITORY) return "Files in no repository";
  if (l.repository !== null) return l.repository;
  return l.folder === "." ? "Everything in its folder" : l.folder;
}

/** "12 files, 3.4 MB", its size alone where only commits are in it, or null where there's no download. */
const leftSize = (l: LeftRow): string | null =>
  l.bytes === null || l.files === null
    ? null
    : (l.files === 0
        ? ""
        : l.files === 1
          ? "1 file, "
          : l.files.toLocaleString("en-US") + " files, ") + bytes(l.bytes);

/** Why it isn't on githost, a sentence of its own; null for what the title says already. */
function leftWhy(l: LeftRow): string | null {
  if (l.why === null || l.folder === NO_REPOSITORY) return null;
  // githost's own answer, where git's words wrap it: "… (http status 403: <answer> (<what the agent might do>))".
  const answer = /\(http status \d+: ([^()]+)/.exec(l.why)?.[1] ?? l.why;
  const why = answer
    .replace(/^githost refused the push to \S+:(\s|$)/, "")
    .replace(/[.\s]+$/, "");
  return why === ""
    ? "githost refused the push, and didn't say why."
    : "It wasn't pushed: " + why + ".";
}

/** What its reader can do with it, or who can; null while githost hasn't found out who. */
function leftSays(l: LeftRow): string | null {
  if (l.bytes === null)
    return l.may
      ? "githost couldn't make a download of it. It's kept until you delete it."
      : "githost couldn't make a download of it.";
  if (l.may) return null;
  return l.who === null ? null : l.who + " can download it.";
}

export type { LeftRow };
/** Above the rows, why they're there, and whether their reader can have them. */
function leftLead(rows: readonly LeftRow[]): string {
  const have = rows.filter((l) => l.may && l.bytes !== null).length;
  return (
    (rows.every((l) => l.folder === NO_REPOSITORY)
      ? "Files it kept in no repository weren't saved to githost."
      : "What it hadn't pushed couldn't be saved to githost.") +
    (have === 0
      ? ""
      : have === rows.length
        ? rows.every((l) => l.folder === NO_REPOSITORY)
          ? " You can download them here."
          : " You can download it here."
        : " You can download some of it here.")
  );
}

/**
 * Beside what became of the work it hadn't pushed: "It left 3 files in no repository." Null where there are none, or
 * where some work in a repository couldn't be saved either, since the list then leads with that.
 */
function leftLoose(rows: readonly LeftRow[]): string | null {
  const [loose] = rows;
  if (loose === undefined || rows.some((l) => l.folder !== NO_REPOSITORY))
    return null;
  const n = loose.files;
  return `It left ${n === null ? "files" : n === 1 ? "1 file" : `${n.toLocaleString("en-US")} files`} in no repository.`;
}

export { leftLoose, leftLead, leftSays, leftSize, leftTitle, leftWhy };
