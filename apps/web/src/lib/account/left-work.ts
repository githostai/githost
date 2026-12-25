// What became of the work an agent hadn't pushed when its session ended for good, by a Retire or a Stop
// (githost/githost#780, githost/program#474): one sentence for its person, from what its runner answered. Pure.
import {
  type DeletedWith,
  type FoundThere,
  lostThere,
} from "@githost/lib/codespace-deleted";
import * as Inbound from "@githost/lib/inbound";
import { inWords } from "@githost/lib/machine-unpushed";
import { counted } from "../format.ts";

/** What its runner said, from the agent's newest session once that has ended. */
export interface LeftWork {
  readonly session: string;
  readonly runner: string;
  /** It ran in a container of githost's own, which nobody opens. */
  readonly githosts: boolean;
  /** Its session is still ending in a codespace that hasn't answered, asleep perhaps: nothing is known of the work yet. */
  readonly ending: boolean;
  /** What it left there as it was retired or went on somewhere else, as auth keeps it; null for any other. */
  readonly work: Inbound.RetiredWork | null;
  /** Something couldn't be saved. */
  readonly failed: boolean;
  /** githost refused one of those for something in it that looks like a key or a secret (`refusedForKey`). */
  readonly keyed: boolean;
  /** Neither could the folder it was in, so that work may be gone. */
  readonly lost: boolean;
  /** Something was saved, on a branch. */
  readonly saved: boolean;
  /** How many files weren't saved with the rest, and are only in its folder. */
  readonly leftOut: number;
  /** How many of those, or of what couldn't be saved at all, couldn't be read: no download has them either. */
  readonly unread: number;
  /** Some of that is its repository's wiki's, whose readers never see a branch: nobody finds it unless it's said. */
  readonly wiki: boolean;
  /** Its codespace was deleted since, and what's known of what went with it; null while it stands. */
  readonly went: DeletedWith | null;
  /**
   * It ended asleep on githost's own machine, which isn't started only to end it: nobody looked at its folder, and
   * that's kept for when it starts there again (githost/githost#1042).
   */
  readonly still: boolean;
}

/**
 * The branches its runner saved to, each by its repository's `owner/name`, as its links and the check of who reads it
 * need. A kept entry's own `repo` is a folder.
 */
export const savedOn = (
  kept: readonly Inbound.KeptWork[] | null,
): readonly { readonly repo: string; readonly ref: string }[] =>
  (kept ?? []).flatMap((k) =>
    k.result === null &&
    k.ref !== null &&
    k.repository !== undefined &&
    k.repository !== null
      ? [{ repo: k.repository, ref: k.ref }]
      : [],
  );

/**
 * Whether githost refused to save this for something in it that looks like a key or a secret: push protection's own
 * words for a ref (apps/repo git-receive.ts PUSH_DECLINED), which the runner passes on as git has them.
 */
export const refusedForKey = (k: {
  readonly result: Inbound.KeptWork["result"];
  readonly notes: readonly string[];
}): boolean =>
  k.result === "failed" &&
  k.notes.some((n) =>
    n.includes("push declined due to repository rule violations"),
  );

/** How many files a runner's note says couldn't be read (`unread_in` in githostd's ended.rs). */
const unreadIn = (note: string): number =>
  Number(
    /^(\d+) file\(s\) left out, or folder\(s\), as they couldn't be read/.exec(
      note,
    )?.[1] ?? 0,
  );

/** `d`, an ended session as auth lists it, or one still ending in a codespace. */
export function leftWorkOf(d: {
  readonly id: string;
  /** Claude's own id for it, once it ran. */
  readonly nativeId: string | null;
  readonly state: string;
  readonly runner: string;
  readonly place: string | null;
  readonly retiredWork: Inbound.RetiredWork | null;
  readonly kept: readonly Inbound.KeptWork[] | null;
  readonly deletedWith: DeletedWith | null;
}): LeftWork {
  const kept = d.kept ?? [];
  // A clone left alone is said only where nobody asks for it again: elsewhere it was never githost's to push.
  const failed = kept.filter(
    (k) =>
      k.result === "failed" ||
      (k.result === "skipped" && d.retiredWork === "left"),
  );
  const saved = kept.filter((k) => k.result === null && k.ref !== null);
  return {
    session: d.id,
    runner: d.runner,
    githosts: d.place === "githost",
    ending: d.state !== "ended",
    work: d.retiredWork,
    failed: failed.length > 0,
    keyed: failed.some(refusedForKey),
    lost: failed.some((k) => k.repo === Inbound.WHOLE_FOLDER),
    saved: saved.length > 0,
    leftOut: Inbound.leftOutOf(kept),
    unread: kept.flatMap((k) => k.notes).reduce((n, w) => n + unreadIn(w), 0),
    wiki: saved.some(
      (k) => k.repository?.toLowerCase().endsWith(".wiki") === true,
    ),
    went: d.deletedWith,
    still:
      d.state === "ended" &&
      d.place === "githost" &&
      d.nativeId !== null &&
      d.kept === null &&
      d.retiredWork === null &&
      d.deletedWith === null,
  };
}

/** What was found, counted: "1 commit, 3 changed files and 2 files in no repository"; "" for nothing. */
const foundWords = (f: FoundThere): string =>
  inWords(
    [
      f.commits > 0 ? counted(f.commits, "commit") : "",
      f.files > 0 ? counted(f.files, "changed file") : "",
      f.stashes > 0 ? counted(f.stashes, "stash", "stashes") : "",
      f.loose !== null && f.loose > 0
        ? `${counted(f.loose, "file")} in no repository`
        : "",
    ].filter((w) => w !== ""),
  );

/**
 * That the codespace an agent worked in was deleted, and what went with it (githost/githost#860). Everyone who may
 * read the agent's page reads this, so it counts and never names a file. A look is of the moment it was made, so it's
 * said as that; nothing is said to be safe unless githost looked everywhere, nor lost where nobody could look.
 */
export function wentWords(short: string, went: DeletedWith): string {
  const { why, found } = went;
  const deleted =
    why === "unused"
      ? `The codespace ${short} worked in slept for longer than it's kept, so it was deleted.`
      : why === "access"
        ? `The codespace ${short} worked in was deleted, because its person no longer has access to its repository.`
        : `The codespace ${short} worked in was deleted.`;
  const gone = `Anything ${short} hadn't pushed there is gone.`;
  if (found === null)
    return `${deleted} ${gone} githost couldn't look in ${short}'s folder first, so it can't say what that was.`;
  const counts = foundWords(found);
  if (counts !== "")
    return `${deleted} ${gone} When githost last looked, that was ${counts}${found.whole ? "" : ", and there may have been more: githost couldn't look everywhere"}.`;
  return found.whole
    ? `${deleted} When githost last looked, nothing ${short} had there was waiting to be pushed.`
    : `${deleted} ${gone} githost found nothing like that, but couldn't look everywhere.`;
}

/** The same of a codespace an agent was to start in and never began in: it left nothing there (githost/githost#983). */
export function wentUnbegunWords(short: string, went: DeletedWith): string {
  const deleted = `The codespace ${short} was going to start in`;
  const before = `before ${short} began there`;
  return went.why === "unused"
    ? `${deleted} slept for longer than it's kept, so it was deleted ${before}.`
    : went.why === "access"
      ? `${deleted} was deleted ${before}, because its person no longer has access to its repository.`
      : `${deleted} was deleted ${before}.`;
}

/**
 * What a live agent left in codespaces it no longer runs in (`sessions`, newest first), each codespace's newest: what
 * waits for that codespace to start, or stays there. On githost's own machine it's saved right away. What was saved, or is gone, is its session's page's to say: there
 * is nothing to do about it. One it has worked in again since has its folder back, so nothing is left there: a
 * start there that never ran changes nothing.
 *
 * And its last session's, where that saved something and the agent goes on in another place: on no page but that
 * session's own would anybody learn there's a branch, and the next end takes its place (githost/githost#237).
 *
 * And its newest session's, where that ended asleep on githost's own machine, or githost refused what it saved there:
 * its folder is still there. Once it starts again the agent is told of it, and it's no longer said here.
 */
export function leftElsewhere(
  sessions: readonly Parameters<typeof leftWorkOf>[0][],
): readonly LeftWork[] {
  const last = sessions.find((d) => d.state === "ended" && d.nativeId !== null);
  return sessions
    .filter(
      (d, i) =>
        d.state === "ended" &&
        // Gone with its codespace: its session's page says so.
        d.deletedWith === null &&
        (d.retiredWork === "later" ||
          d.retiredWork === "left" ||
          (d === last &&
            (leftWorkOf(d).still ||
              (leftWorkOf(d).githosts && leftWorkOf(d).failed)) &&
            sessions.slice(0, i).every((newer) => newer.state === "ended")) ||
          (d === last && (leftWorkOf(d).saved || leftWorkOf(d).leftOut > 0))) &&
        !sessions
          .slice(0, i)
          .some(
            (newer) => newer.runner === d.runner && newer.nativeId !== null,
          ),
    )
    .map(leftWorkOf)
    .filter((w) => !(w.githosts && w.work === "later" && !w.failed));
}

/**
 * Where a revoked agent last ran, when what it hadn't pushed may still be only there: a revoke ends every save, so
 * nothing its session said of one to come holds (githost/githost#780). Null where that session's work was saved.
 */
export function leftByRevoked(
  sessions: readonly Parameters<typeof leftWorkOf>[0][],
): LeftWork | null {
  const last = sessions.find((d) => d.nativeId !== null);
  if (last === undefined) return null;
  const left = leftWorkOf(last);
  const gone =
    left.went !== null || left.work === "gone" || left.work === "none";
  return gone || (left.saved && !left.failed) ? null : left;
}

/**
 * On githost's own machine, what a retire deletes that no save and no download has: nobody has a second copy of a
 * `.env`. `copy`: how to keep one, where its machine can't be opened as it is; null where it can, and the page links it.
 */
export interface GoesWith {
  readonly lost: string;
  readonly copy: string | null;
  readonly after: string;
}

export function goesWithMachine(
  short: string,
  at: { readonly opens: boolean; readonly revoked: boolean },
): GoesWith {
  return {
    lost: "Its machine is deleted, and with it any file git ignores, such as .env.",
    copy: at.opens
      ? null
      : `To keep one, ${at.revoked ? `restore ${short} and start it` : `start ${short} again`}, then copy it from its machine.`,
    after:
      "Files it kept outside a repository can be downloaded from this page afterward.",
  };
}

/** Where an agent's session is as somebody is asked whether to stop or retire it. */
export interface EndingAt {
  /** In somebody's own Claude Code window. */
  readonly window: boolean;
  readonly session: "up" | "asleep" | "none";
  /** It runs, or last ran, on githost's own machine, whose folder goes once it's retired. Anywhere else it stays. */
  readonly githosts: boolean;
  /** Whether githost knows where it runs or last ran. */
  readonly known: boolean;
}

/**
 * What becomes of what it hadn't pushed, said before it's stopped or retired. githost saves it as a session at work ends.
 * It can't from somebody's Claude Code window, nor from a computer or codespace that's off, and it leaves an agent
 * asleep on its own machine as it is when it's stopped, and saves that when it's retired. What goes with githost's own machine is goesWithMachine's to say.
 */
export function endingWords(how: "stop" | "retire", at: EndingAt): string {
  if (at.window)
    return "githost can't close its Claude Code window or save from it: what it hadn't pushed stays in its folder on that computer.";
  const others =
    how === "stop"
      ? "Other files in its folder aren't saved to githost."
      : !at.known
        ? "Other files in its folder aren't saved to githost, nor are files git ignores, such as .env."
        : at.githosts
          ? ""
          : "Other files in its folder aren't saved to githost, and stay there.";
  if (at.session === "asleep") {
    if (!at.githosts)
      return `It's resting. If its computer or codespace is on, what it hadn't pushed from its repositories is saved to githost; otherwise that stays in its folder there. ${others}`;
    if (how === "stop")
      return "It's resting, so nothing is pushed now. Its folder is kept on githost's machine as it is, and what it hadn't pushed is there when it's started again.";
  }
  return `${at.session === "none" ? "Any session it's running" : "Its session"} ends, after saving what it hadn't pushed from its repositories. ${others}`.trimEnd();
}

/**
 * What retiring a revoked agent does with what it hadn't pushed, for the question before it: it has no access left to
 * push with. On githost's own machine its person gets it to download (githost/githost#846); anywhere else it stays in
 * its folder, `on` that computer or codespace where the reader may know it. `left` null: there's nothing left there.
 */
export function retiringRevokedWords(
  short: string,
  left: LeftWork | null,
  on: string | null,
): string {
  if (left === null) return `Nothing ${short} did is waiting to be saved.`;
  return left.githosts
    ? `${short} was revoked and can't push, so githost puts its unpushed files on this page for you to download.`
    : `${short} was revoked and can't push, so its unpushed files stay in its folder ${on === null ? "where it ran" : `on ${on}`}.`;
}

export interface LeftWorkSaid {
  readonly line: string;
  /** What the link to its session says there is to read; null for none. */
  readonly more: string | null;
  /** Its person may lose work unless they act, or has already. */
  readonly warn: boolean;
}

const SAVED = (whose: string, wiki: boolean): LeftWorkSaid => ({
  line: `What ${whose} hadn't pushed is saved${wiki ? ", with changes to the wiki that aren't published" : ""}.`,
  more: "See where",
  warn: false,
});

/**
 * The sentence, and whether its session's page says more: which repositories, and why. `on`: the computer or
 * codespace by name, where the reader may know it. `whose`: whose work it was, where that isn't the agent's last
 * session. `retired`: it's its retired agent's. `short`: the agent's name. Null where there's nothing to say.
 */
export function leftWorkWords(
  left: LeftWork,
  on: string | null,
  whose: "it" | "an earlier session" = "it",
  retired = false,
  short = "it",
): LeftWorkSaid | null {
  // Before anything its session said of a save: nothing is in that folder anymore. What was saved first stays saved.
  if (left.went !== null) {
    const { found } = left.went;
    if (found !== null && found.whole && !lostThere(found))
      return left.saved ? SAVED(whose, left.wiki) : null;
    if (found === null && left.saved && !left.failed)
      return SAVED(whose, left.wiki);
    return { line: wentWords(short, left.went), more: null, warn: true };
  }
  const where =
    on ?? (left.githosts ? "githost's own machine" : "where it ran");
  // Only a codespace's save waits, and its name alone doesn't say it's one.
  const codespace = on === null ? "its codespace" : `the codespace ${on}`;
  const why = "See what, and why";
  // True of one that's up and answers in seconds, and of one asleep.
  if (left.ending)
    return {
      line: `What ${whose} hadn't pushed isn't saved yet. If ${codespace} is asleep, that's done when it next starts.`,
      more: null,
      warn: false,
    };
  if (left.work === "gone")
    return {
      line: `${on ?? "Its codespace"} was deleted before what ${whose} hadn't pushed was saved.`,
      more: null,
      warn: true,
    };
  if (left.work === "none")
    return {
      line: `Its folder was gone before what ${whose} hadn't pushed could be saved.`,
      more: null,
      warn: true,
    };
  if (left.work === "later")
    return left.failed
      ? {
          line: `What ${whose} hadn't pushed couldn't be saved yet. It's in its folder ${on !== null ? `on ${on}` : left.githosts ? "on githost's own machine" : "in its codespace"}, and githost tries again.`,
          more: why,
          warn: true,
        }
      : {
          line: left.githosts
            ? `What ${whose} hadn't pushed is being saved.`
            : `What ${whose} hadn't pushed is saved nowhere but in ${codespace}. githost saves it when ${on ?? "that"} next starts.`,
          more: null,
          warn: false,
        };
  if (left.lost)
    return {
      line: `What ${whose} hadn't pushed couldn't be saved, and may be lost.`,
      more: why,
      warn: true,
    };
  // On githost's own machine a retired agent's folder goes with its last download, and the downloads themselves are
  // on its page for whoever may have them (LeftWork.astro). So this says only what stays true once they're gone.
  if (retired && left.githosts && (left.failed || left.work === "left"))
    return {
      line: `What ${whose} hadn't pushed couldn't be saved to githost${left.keyed ? ", because something in it looks like a key or a secret" : ""}.`,
      more: why,
      warn: false,
    };
  // The folder is kept for its next start there, whose first words name what's in it (githostd's kept bundles).
  if (left.failed && left.githosts && left.work === null)
    return {
      line: `What ${whose} hadn't pushed couldn't be saved to githost${left.keyed ? ", because something in it looks like a key or a secret" : ""}. It's still in its folder on githost's own machine, and ${short} is told so when ${short} next starts.`,
      more: why,
      warn: true,
    };
  if (left.failed || left.work === "left")
    return {
      line: `What ${whose} hadn't pushed couldn't be saved to githost${left.keyed ? ", because something in it looks like a key or a secret" : ""}. It's only in its folder ${where === "where it ran" ? where : `on ${where}`}.`,
      more: why,
      warn: true,
    };
  // "Anything": nobody has looked. Retired, its page says what became of it from what the retire found.
  if (left.still)
    return retired
      ? null
      : {
          line: `Anything ${short} hadn't pushed is still in its folder on githost's own machine, for when ${short} starts there again. If ${short} is retired, that's saved to githost.`,
          more: null,
          warn: false,
        };
  if (left.leftOut === 0) return left.saved ? SAVED(whose, left.wiki) : null;
  // On githost's own machine what's too large can be downloaded, and is no longer counted here: the rest couldn't be read.
  const rest =
    retired && left.githosts
      ? `${counted(left.leftOut, "file")} couldn't be read, and went with its machine.`
      : `${counted(left.leftOut, "file")} couldn't be saved, and ${left.leftOut === 1 ? "is" : "are"} only in its folder ${where === "where it ran" ? where : `on ${where}`}.`;
  const saved = left.saved ? `${SAVED(whose, left.wiki).line} ` : "";
  return { line: saved + rest, more: "See which", warn: true };
}

/**
 * The files of one repository that weren't saved with the rest, and which: "1 file couldn't be saved, and is only
 * in its folder on laptop. Over 90 MB each: recording.bin". `on`: its computer by name; null where the reader may not
 * know it. `named`: whether this reader may read the files' names. Null for none. Which is in the runner's notes, after "file(s) left out," (githostd's ended.rs).
 */
export function leftOutWords(
  k: Pick<Inbound.KeptWork, "leftOut" | "notes">,
  on: string | null,
  named: boolean,
): string | null {
  const count = k.leftOut ?? 0;
  if (count === 0) return null;
  const which = (named ? k.notes : []).flatMap((n) => {
    const [, why] = n.split(/\bfile\(s\) left out, (?:or folder\(s\), as )?/);
    return why === undefined || why === ""
      ? []
      : [
          (count === 1
            ? why
                .replace("they couldn't be read", "it couldn't be read")
                .replace("read, and go with", "read, and goes with")
            : why
          ).replace(/^./, (first) => first.toUpperCase()),
        ];
  });
  // What can't be read isn't in the folder githost saves of its own machine either.
  const goes = k.notes.some((n) => n.includes("and go with the machine"));
  return [
    goes
      ? `${counted(count, "file")} couldn't be saved`
      : `${counted(count, "file")} couldn't be saved, and ${count === 1 ? "is" : "are"} only in its folder${on === null ? "" : ` on ${on}`}`,
    ...which,
  ].join(". ");
}
