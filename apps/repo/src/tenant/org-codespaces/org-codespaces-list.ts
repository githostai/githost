// The codespaces an organization's owners see: those on its private and internal repositories, and those
// given any of its secrets. A copy each one's Account keeps told, with nothing in it that opens one.
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { isMachineState, type MachineState } from "@githost/lib/machine-state";
import { isInt, isObject } from "../tenant-parse.ts";

/** What git said of its clone, and when it looked. */
interface CodespaceGit {
  readonly ahead: number;
  readonly uncommitted: boolean;
  readonly at: number;
}

/** What its Account tells of one: `PUT /codespaces/list/:accountId/:codespaceId`. */
interface CodespaceTold {
  readonly seq: number;
  /** The organization's repository it's on. */
  readonly repoId: number;
  readonly size: AgentSize;
  readonly state: MachineState;
  /** Since when: for one asleep, when it went to sleep. */
  readonly stateAt: number;
  readonly madeAt: number;
  /** When it last came up. */
  readonly usedAt: number;
  /** Null: nobody has looked, so there may be work that was never pushed. */
  readonly git: CodespaceGit | null;
  /** The names of the organization's secrets it was given. */
  readonly secrets: readonly string[];
  /**
   * Since when its person may not use codespaces here, as their Account last heard: it no longer opens
   * for them, and goes 7 days after. Null while they may.
   */
  readonly accessEndedAt: number | null;
}

/** One, as the Tenant keeps it. */
interface CodespaceRow extends CodespaceTold {
  readonly id: number;
  readonly accountId: number;
  readonly codespaceId: string;
}

/** One, as an owner reads it. */
interface CodespaceEntry extends Omit<CodespaceRow, "codespaceId" | "seq"> {
  /** Whether its person may use codespaces there, asked as this was read. */
  readonly access: boolean;
}

interface CodespaceEntries {
  readonly codespaces: readonly CodespaceEntry[];
  readonly total: number;
  readonly next: string | null;
}

/** What `GET /codespaces/list` is asked: everyone's, or one person's. */
interface CodespaceQuery {
  readonly accountId: number | null;
  readonly after: CodespaceAfter | null;
  readonly limit: number;
}

/** Where a page starts: past this one. */
interface CodespaceAfter {
  readonly usedAt: number;
  readonly id: number;
}

/** What an owner's stop answers: the claim that stops this one alone, and whose Account takes it. */
interface CodespaceStop {
  readonly accountId: number;
  readonly codespaceId: string;
  readonly claim: string;
  readonly codespace: CodespaceEntry;
}

/** Most secrets one is given: GitHub's 100 for an organization, and room. */
const MAX_SECRETS = 200;
const isCount = (v: unknown): v is number => isInt(v) && v >= 0;

/** Undefined for a body that isn't one. */
function parseTold(v: unknown): CodespaceTold | undefined {
  if (!isObject(v)) return undefined;
  const { seq, repoId, size, state, stateAt, madeAt, usedAt, git, secrets } = v;
  // Absent from a word an Account sent before it said so: as null.
  const accessEndedAt = v["accessEndedAt"] ?? null;
  if (
    !isCount(seq) ||
    !isCount(repoId) ||
    !isAgentSize(size) ||
    !isMachineState(state) ||
    !isCount(stateAt) ||
    !isCount(madeAt) ||
    !isCount(usedAt) ||
    !Array.isArray(secrets) ||
    secrets.length > MAX_SECRETS ||
    !secrets.every(
      (s): s is string => typeof s === "string" && s.length <= 255,
    ) ||
    (accessEndedAt !== null && !isCount(accessEndedAt))
  )
    return undefined;
  const base = {
    seq,
    repoId,
    size,
    state,
    stateAt,
    madeAt,
    usedAt,
    secrets,
    accessEndedAt,
  };
  if (git === null) return { ...base, git };
  return isObject(git) &&
    isCount(git.ahead) &&
    typeof git.uncommitted === "boolean" &&
    isCount(git.at)
    ? {
        ...base,
        git: { ahead: git.ahead, uncommitted: git.uncommitted, at: git.at },
      }
    : undefined;
}

const cursorOf = (last: CodespaceAfter): string =>
  String(last.usedAt) + "." + String(last.id);

/** Undefined for text that's no cursor. */
function parseCursor(text: string): CodespaceAfter | undefined {
  const m = /^(\d{1,16})\.(\d{1,15})$/.exec(text);
  return m === null ? undefined : { usedAt: Number(m[1]), id: Number(m[2]) };
}

export type {
  CodespaceAfter as After,
  CodespaceEntries as Entries,
  CodespaceEntry as Entry,
  CodespaceQuery as Query,
  CodespaceRow as Row,
  CodespaceStop as Stop,
  CodespaceTold as Told,
};
export { cursorOf, parseCursor, parseTold };
