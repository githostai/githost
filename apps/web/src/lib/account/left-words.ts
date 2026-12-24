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

/** Whether the rest of its clone is on githost, and only some files aren't (githostd's `leave_downloads`, githost#876). */
const isLeftOut = (l: LeftRow): boolean =>
  l.why !== null &&
  /^\d+ file(s|\(s\))? (in it (was|were) too large to save|left out)/.test(
    l.why,
  );

/**
 * Whether its machine never answered (auth's UNANSWERED_WHY, githost/githost#1036): nobody knows then whether anything
 * was still to save.
 */
const isUnanswered = (l: LeftRow): boolean =>
  l.why === "its machine didn't answer";

/** Why it isn't on githost, a sentence of its own; null for what the title says already. */
function leftWhy(l: LeftRow): string | null {
  if (l.why === null || l.folder === NO_REPOSITORY || isUnanswered(l))
    return null;
  if (isLeftOut(l)) return l.why.replace(/[.\s]+$/, "") + ".";
  // githost's own answer, where git's words wrap it: "… (http status 403: <answer> (<what the agent might do>))".
  const answer = /\(http status \d+: ([^()]+)/.exec(l.why)?.[1] ?? l.why;
  const why = answer
    .replace(/^githost refused the push to \S+:(\s|$)/, "")
    .replace(/[.\s]+$/, "");
  return why === ""
    ? "githost refused the push, and didn't say why."
    : "It wasn't pushed: " + why + ".";
}

/** What its download lacks, to be read before it's pressed (githost#1023); null where it's whole. */
function leftMissing(l: LeftRow): string | null {
  if (l.missing === null) return null;
  const { files, names, folders } = l.missing;
  if (files === 0 && !folders)
    return "This download may not be complete. A note in it, Not here.txt, names what it lacks.";
  const more = files - names.length;
  const which =
    names.length === 0
      ? ""
      : ": " +
        names.join(", ") +
        (more === 0 ? "" : ` and ${more.toLocaleString("en-US")} more`);
  return (
    "This download isn't complete." +
    (files === 0
      ? ""
      : files === 1
        ? ` 1 file couldn't be read, so it's missing or cut short${which}.`
        : ` ${files.toLocaleString("en-US")} files couldn't be read, so they're missing or cut short${which}.`) +
    (folders
      ? " Some folders couldn't be looked in, so what was in them isn't here."
      : "")
  );
}

/** What its reader can do with it, or who can; null while githost hasn't found out who. */
function leftSays(l: LeftRow): string | null {
  if (isUnanswered(l) && l.bytes === null)
    return (
      "githost asks its machine again each day for a week after it's retired." +
      (l.may ? " The folder is kept until you delete it." : "")
    );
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
      ? "githost saves only what's in a repository."
      : rows.every(isUnanswered)
        ? "Its machine didn't answer, so what it hadn't pushed may still be only there."
        : rows.every((l) => l.folder === NO_REPOSITORY || isLeftOut(l))
          ? "Some of its files couldn't be saved to githost."
          : "What it hadn't pushed couldn't be saved to githost.") +
    (have === 0
      ? ""
      : have === rows.length
        ? rows.every((l) => l.folder === NO_REPOSITORY || isLeftOut(l))
          ? " You can download them here."
          : " You can download it here."
        : " You can download some of it here.")
  );
}

/** What deleting one asks, and its button: a clone's work, or only the files that aren't on githost. */
function leftDeleting(l: LeftRow): {
  readonly ask: string;
  readonly act: string;
} {
  if (l.folder === NO_REPOSITORY)
    return {
      ask: "Delete its files in no repository?",
      act: "Delete its files for good",
    };
  return isLeftOut(l)
    ? {
        ask: `Delete its files left out of ${leftTitle(l)}?`,
        act: "Delete its files for good",
      }
    : {
        ask: `Delete its work for ${leftTitle(l)}?`,
        act: "Delete its work for good",
      };
}

export {
  isLeftOut,
  leftDeleting,
  leftLead,
  leftMissing,
  leftSays,
  leftSize,
  leftTitle,
  leftWhy,
};
