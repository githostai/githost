// What's known to be in an agent's folder on a machine, and nowhere else (githost/githost#778): a sentence
// each, for its row and for the question before it's deleted. Files git ignores aren't looked for, so where nothing was
// found it says that too: a row never says that everything is saved.
import type {
  AgentFolder,
  AgentFolders,
  LooseFiles,
} from "@githost/lib/agent-folders";
import {
  inWords,
  nothingUnpushed,
  type UnpushedClone,
} from "@githost/lib/machine-unpushed";
import { counted, plural } from "./format.ts";
import { unpushedLines } from "./unpushed-words.ts";

/** Whose machine it is: a codespace, by name and whether it's running, or a person's own computer. */
export type FolderOn =
  | { readonly codespace: string; readonly up: boolean }
  | "computer";

/** With what the look leaves out, or it would read as "everything is saved". */
const NOTHING_FOUND =
  "Nothing found that's only here. githost doesn't look for files git ignores.";

/** An agent as its person calls it: `scout` of `ada/scout`. */
export const shortAgent = (login: string): string =>
  login.slice(login.lastIndexOf("/") + 1);

/** The few that are named, and how many more there are. */
const namesOf = ({ files, named }: LooseFiles): string =>
  files > named.length
    ? `${named.join(", ")} and ${String(files - named.length)} more`
    : inWords(named);

/**
 * The files found in agents' folders that are in no repository, a line for each folder, for the question before the
 * whole machine is deleted. Only what was found: a folder whose agent has a session there wasn't looked in.
 */
export const looseThere = (said: AgentFolders | null): readonly string[] =>
  (said?.folders ?? []).flatMap(({ agent, loose }) =>
    loose === null || loose.files === 0
      ? []
      : [
          `In ${shortAgent(agent)}'s folder, ${loose.whole ? "" : "at least "}${counted(loose.files, "file")}${loose.named.length === 0 ? "" : `: ${namesOf(loose)}`}.`,
        ],
  );

function looseLine(found: LooseFiles): string | null {
  const { files, named, whole } = found;
  if (files === 0)
    return whole ? null : "githost couldn't look everywhere in it.";
  return `${whole ? "" : "At least "}${counted(files, "file")} found that ${files === 1 ? "is" : "are"} saved nowhere else${named.length === 0 ? "" : `: ${namesOf(found)}`}.`;
}

/** Whether nobody could look in it, so nothing is known of what's there. */
export const notLooked = (f: AgentFolder): boolean =>
  f.loose === null && f.unpushed === null;

/** Whether deleting a retired agent's folder could lose work: some was found only there, or nobody could look for it all. */
export const mayLoseWork = (f: AgentFolder): boolean =>
  f.retired && !f.session && foundThere(f);

/** Whether some work was found only there, or nobody could look for it all. */
function foundThere(f: AgentFolder): boolean {
  const { loose, unpushed: u } = onlyThere(f);
  if (loose === null || loose.files > 0 || !loose.whole || u === null)
    return true;
  return !nothingUnpushed(u);
}

/**
 * Whose folders on a computer may have work that's saved nowhere else, for the question before the computer is removed:
 * none where nothing was found. Undefined where that isn't known: nobody was told, or a session there hasn't ended.
 */
export function workLeftBy(
  looked:
    | { readonly folders: readonly AgentFolder[]; readonly more: number }
    | undefined,
): readonly string[] | undefined {
  if (looked === undefined || looked.more > 0) return undefined;
  if (looked.folders.some((f) => f.session)) return undefined;
  return looked.folders.filter(foundThere).map((f) => f.agent);
}

/** Work that was saved on githost as the agent ended: still in its folder, but no longer only there. */
export interface SavedWork {
  /** The repository it's in, `owner/name`; null where it isn't known, and then its path in the folder. */
  readonly repository: string | null;
  readonly path: string;
  readonly branch: string;
}

const clonesOf = (f: AgentFolder): readonly UnpushedClone[] =>
  f.unpushed?.clones ?? [];

const savedIn = (f: AgentFolder): readonly SavedWork[] =>
  clonesOf(f).flatMap(({ saved, repository, path }) =>
    saved === undefined
      ? []
      : [{ repository, path, branch: saved.replace(/^refs\/heads\//, "") }],
  );

/** The folder with what's saved elsewhere left out, for a page that says where that is by itself. */
const onlyThere = (f: AgentFolder): AgentFolder =>
  f.unpushed === null
    ? f
    : {
        ...f,
        unpushed: {
          ...f.unpushed,
          clones: clonesOf(f).filter((c) => c.saved === undefined),
        },
      };

/** What's only there, that nothing was found, or why nobody knows. Never empty. */
export function folderLines(f: AgentFolder, on: FolderOn): readonly string[] {
  const agent = shortAgent(f.agent);
  if (f.session)
    return [
      f.retired
        ? on !== "computer" && on.up
          ? "githost is about to look in it."
          : on === "computer"
            ? "githost looks in it the next time githost-runner starts."
            : `githost saves what ${agent} hadn't pushed, and looks in its folder, the next time ${on.codespace} starts.`
        : `${agent} still has a session there, so githost hasn't looked.`,
    ];
  if (notLooked(f))
    return [
      "githost couldn't look in it, so it may have work that's saved nowhere else.",
    ];
  const lines: string[] = [];
  const left = onlyThere(f).unpushed;
  if (left === null) lines.push("githost couldn't look in its repositories.");
  else if (!nothingUnpushed(left))
    lines.push(unpushedLines(left, "alone").join(" "));
  const loose =
    f.loose === null
      ? "githost couldn't look for files outside its repositories."
      : looseLine(f.loose);
  if (loose !== null) lines.push(loose);
  // Last: the warning mark stands beside the first line, and this is work that's safe.
  for (const s of savedIn(f))
    lines.push(
      `What it hadn't pushed to ${s.repository ?? s.path} is saved there, on ${s.branch}.`,
    );
  return lines.length > 0 ? lines : [NOTHING_FOUND];
}

/** What the workspace says over a folder an agent left, open there. */
export interface LeftThere {
  /** All of what was only there, in one line. */
  readonly summary: string;
  /** What `folderLines` says of it, but the files in `loose` and what's in `saved`. */
  readonly lines: readonly string[];
  /** Files in no repository, by where they are in the folder: each can be opened. Null for none. */
  readonly loose: LooseFiles | null;
  readonly saved: readonly SavedWork[];
}

function summaryOf(f: AgentFolder): string {
  if (notLooked(f)) return "githost couldn't look in it";
  const clones = clonesOf(f);
  const sum = (of: (c: UnpushedClone) => number): number =>
    clones.reduce((n, c) => n + of(c), 0);
  const [commits, stashes] = [sum((c) => c.commits), sum((c) => c.stashes)];
  const files = sum((c) => c.files) + (f.loose?.files ?? 0);
  const { unpushed: u, loose } = f;
  const all =
    u !== null &&
    loose !== null &&
    loose.whole &&
    !u.cut &&
    u.more + u.unread === 0 &&
    !clones.some((c) => c.unsure);
  const parts = [
    commits > 0 ? counted(commits, "commit") : "",
    files > 0 ? counted(files, "file") : "",
    stashes > 0 ? counted(stashes, "stash", "stashes") : "",
  ].filter((p) => p !== "");
  if (parts.length === 0)
    return all
      ? "Nothing was found only here when githost last looked"
      : "githost couldn't look everywhere in it";
  return `${all ? "" : "At least "}${inWords(parts)} ${commits + files + stashes === 1 ? "was" : "were"} saved nowhere else when githost last looked`;
}

export function leftThere(f: AgentFolder, on: FolderOn): LeftThere {
  const only = onlyThere(f);
  const loose = f.loose !== null && f.loose.files > 0 ? f.loose : null;
  const said = loose === null ? null : looseLine(loose);
  return {
    summary: summaryOf(only),
    lines: folderLines(only, on).filter((l) => l !== said),
    loose,
    saved: savedIn(f),
  };
}

/** "2 more folders", for those past what a report names; null for none. */
export const moreFolders = (more: number): string | null =>
  more === 0 ? null : `And ${plural(more, "more folder")}.`;
