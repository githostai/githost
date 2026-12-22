// The folders that agents have on a person's computer or in their codespace, those left by agents that ended
// included (githost/githost#778). githost deletes none by itself, so its person is shown what's in each. In a codespace
// they can delete a retired agent's, as they saw it: `looked_at` goes back with the delete, which is refused where
// anything has changed since. Its fields are named as githostd sends them, so what's kept reads again as what arrived.
import { type MachineUnpushed, machineUnpushedOf } from "./machine-unpushed.ts";

/** Files in no repository, so saved nowhere else. */
interface LooseFiles {
  /** How many were found. */
  readonly files: number;
  /** A few of them by name, newest first. Private to the machine's person. */
  readonly named: readonly string[];
  /** Whether it looked everywhere in the folder. Never proof there are no more: files git ignores aren't counted. */
  readonly whole: boolean;
}

interface AgentFolder {
  /** The agent's `owner/name`, which is never given to another. */
  readonly agent: string;
  /** Where it is on that machine; null for anyone but its person. */
  readonly path: string | null;
  readonly bytes: number;
  /** When the agent's last session there ended, ms; null while it has one. */
  readonly last_used_at: number | null;
  /** When it was looked at, ms, by the machine's own clock. */
  readonly looked_at: number;
  /** The agent has a session there, so nobody looks in it until the whole machine sleeps. */
  readonly session: boolean;
  readonly retired: boolean;
  /** Null: nobody could look, or whoever asks isn't its person. */
  readonly loose: LooseFiles | null;
  /** What its clones never pushed; null as `loose`. */
  readonly unpushed: MachineUnpushed | null;
}

interface AgentFolders {
  readonly folders: readonly AgentFolder[];
  /** How many more there are. */
  readonly more: number;
}

/** As githostd bounds them, and held to here: whoever's machine it is decides what it says. */
const MAX_FOLDERS = 20;
const MAX_NAMED = 3;
const MAX_NAME = 200;
/** A Linux path's own limit. */
const MAX_PATH = 4096;

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function looseOf(v: unknown): LooseFiles | null {
  if (typeof v !== "object" || v === null) return null;
  const files: unknown = Reflect.get(v, "files");
  const named: unknown = Reflect.get(v, "named");
  const whole: unknown = Reflect.get(v, "whole");
  if (!isCount(files) || !Array.isArray(named) || typeof whole !== "boolean")
    return null;
  return {
    files,
    named: named
      .filter((n) => typeof n === "string")
      .slice(0, MAX_NAMED)
      .map((n) => n.slice(0, MAX_NAME)),
    whole,
  };
}

function folderOf(v: unknown): AgentFolder | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const agent: unknown = Reflect.get(v, "agent");
  const path: unknown = Reflect.get(v, "path");
  const bytes: unknown = Reflect.get(v, "bytes");
  const last_used_at: unknown = Reflect.get(v, "last_used_at");
  const looked_at: unknown = Reflect.get(v, "looked_at");
  if (
    typeof agent !== "string" ||
    agent.length > MAX_NAME ||
    !/^[^/\s]+\/[^/\s]+$/.test(agent) ||
    !isCount(bytes) ||
    !isCount(looked_at)
  )
    return undefined;
  return {
    agent,
    path: typeof path === "string" && path.length <= MAX_PATH ? path : null,
    bytes,
    last_used_at: isCount(last_used_at) ? last_used_at : null,
    looked_at,
    session: Reflect.get(v, "session") === true,
    retired: Reflect.get(v, "retired") === true,
    loose: looseOf(Reflect.get(v, "loose")),
    unpushed: machineUnpushedOf(Reflect.get(v, "unpushed")) ?? null,
  };
}

/**
 * What a machine said, or as it was kept; undefined for anything that isn't a report. A folder that can't be read
 * here, and those past MAX_FOLDERS, are `more`: never nothing. What couldn't be read inside one is null, as where
 * nobody looked.
 */
function agentFoldersOf(v: unknown): AgentFolders | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const said: unknown = Reflect.get(v, "folders");
  const more: unknown = Reflect.get(v, "more");
  if (!Array.isArray(said) || !isCount(more)) return undefined;
  const folders = said
    .slice(0, MAX_FOLDERS)
    .map(folderOf)
    .filter((f) => f !== undefined);
  return { folders, more: more + said.length - folders.length };
}

export type { AgentFolder, AgentFolders, LooseFiles };
export { agentFoldersOf };
