// Why a codespace was deleted, said once by auth as it takes the codespace's row, and carried as it was
// said to the instance's list of saved disks to remove (the engine's forgotten-disks.ts). A disk listed
// for a deletion that doesn't say why isn't removed without somebody looking, so nothing on the way fills
// one in.
//
// And what went with it, for each agent that had a folder there (githost/githost#860): its page and the agent itself say
// so. Only numbers: a page of the agent's is read by people who may not open its person's codespace.
import type { AgentFolders } from "./agent-folders.ts";
import { hasWork, type MachineUnpushed } from "./machine-unpushed.ts";

/**
 * `person`: its person deleted it. `unused`: it slept past the time it's kept for, which its person sets.
 * `access`: its person's access to its repository ended, and so did the time it was kept for after.
 */
type DeletedWhy = "person" | "unused" | "access";

/** What a body or a stored row says of it, or undefined where it says none of these. */
function deletedWhyOf(value: unknown): DeletedWhy | undefined {
  return value === "person" || value === "unused" || value === "access"
    ? value
    : undefined;
}

/** What the last look at an agent's folder found there that was saved nowhere else. All zero: nothing was. */
interface FoundThere {
  /** When it was looked at, ms. What the agent did after that isn't counted. */
  readonly lookedAt: number;
  readonly commits: number;
  /** Changed, new or gone since the last commit, in a repository. */
  readonly files: number;
  readonly stashes: number;
  /** Files in no repository; null: nobody could look for those. */
  readonly loose: number | null;
  /** It looked everywhere in the folder, so there was no more. */
  readonly whole: boolean;
}

/** A codespace deleted with an agent's folder in it. */
interface DeletedWith {
  /** Null: whoever deleted it didn't say. */
  readonly why: DeletedWhy | null;
  /** When, ms. */
  readonly at: number;
  /** Null: nobody could look in the folder, so nothing is known of what was there. */
  readonly found: FoundThere | null;
}

/**
 * What a codespace's last report says `agent` (`owner/name`) had there and nowhere else. A folder whose agent has a
 * session isn't looked in by itself, but its clones are in the whole codespace's look, by where they are. `now`: a
 * look of the whole codespace as it was deleted. It's the newest, so it goes first, unless it had no room for every
 * clone and the folder was looked in by itself.
 */
function foundThere(
  agent: string,
  folders: AgentFolders | undefined,
  unpushed: MachineUnpushed | null,
  now?: MachineUnpushed,
): FoundThere | null {
  const name = agent.toLowerCase();
  const folder = folders?.folders.find((f) => f.agent.toLowerCase() === name);
  const kept = folder?.unpushed ?? null;
  const own = now === undefined || now.more > 0 ? kept : null;
  const look = own ?? now ?? unpushed;
  if (look === null) return null;
  const clones = look.clones
    .filter(
      (c) => own !== null || c.path.toLowerCase().includes(`/agents/${name}/`),
    )
    .filter((c) => c.saved === undefined && (hasWork(c) || c.unsure));
  const sum = (of: "commits" | "files" | "stashes"): number =>
    clones.reduce((n, c) => n + c[of], 0);
  const loose = folder?.loose ?? null;
  return {
    lookedAt: own === null || folder === undefined ? look.at : folder.looked_at,
    commits: sum("commits"),
    files: sum("files"),
    stashes: sum("stashes"),
    loose: loose?.files ?? null,
    whole:
      loose?.whole === true &&
      look.more === 0 &&
      look.unread === 0 &&
      !look.cut &&
      !clones.some((c) => c.unsure),
  };
}

/** Whether something it found was saved nowhere else. */
const lostThere = (found: FoundThere | null): boolean =>
  found !== null &&
  found.commits + found.files + found.stashes + (found.loose ?? 0) > 0;

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function foundOf(v: unknown): FoundThere | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const lookedAt: unknown = Reflect.get(v, "lookedAt");
  const commits: unknown = Reflect.get(v, "commits");
  const files: unknown = Reflect.get(v, "files");
  const stashes: unknown = Reflect.get(v, "stashes");
  const loose: unknown = Reflect.get(v, "loose");
  const whole: unknown = Reflect.get(v, "whole");
  return isCount(lookedAt) &&
    isCount(commits) &&
    isCount(files) &&
    isCount(stashes) &&
    (loose === null || isCount(loose)) &&
    typeof whole === "boolean"
    ? { lookedAt, commits, files, stashes, loose, whole }
    : undefined;
}

/** What a message or a stored row says of it. What was found and can't be read here is as if nobody had looked. */
function deletedWithOf(v: unknown): DeletedWith | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const at: unknown = Reflect.get(v, "at");
  if (!isCount(at)) return undefined;
  return {
    why: deletedWhyOf(Reflect.get(v, "why")) ?? null,
    at,
    found: foundOf(Reflect.get(v, "found")) ?? null,
  };
}

export type { DeletedWhy, DeletedWith, FoundThere };
export { deletedWhyOf, deletedWithOf, foundThere, lostThere };
