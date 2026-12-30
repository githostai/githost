// What a computer's page says of what it runs (githost#331 and #472): githost-runner's version and Claude
// Code's in its summary, and a notice when the githost-runner installed isn't the one running, or when
// Claude Code is older than githost-runner needs, or when a newer githost-runner is out (githost#1177). Pure, so its words are tested without the page.

import type * as Service from "@githost/auth/service";
import {
  CLAUDE_CODE_OLDEST,
  olderThan,
  UPDATE_AGAIN_MS,
  type RunnerUpdate,
} from "@githost/lib/runner-versions";
import { INSTALL_SCRIPT, INSTALL_WINDOWS, UPGRADE_HOMEBREW } from "./join.ts";

/** What a computer runs, as its last report said: null where it didn't. */
export interface RunnerVersions {
  readonly runnerVersion: string | null;
  readonly runnerInstalledVersion: string | null;
  readonly claudeCodeVersion: string | null;
}

/** A notice: words, a command to run on the computer, and the words after it. */
export interface VersionNotice {
  readonly lead: string;
  readonly command: string;
  readonly tail: string;
}

/** A newer githost-runner than a computer has: what it brings, and how to get it there. */
export interface UpdateNotice {
  readonly title: string;
  /** What this computer is missing, in the releases' own words, the most pressing first; none where they don't say. */
  readonly why: readonly string[];
  /** Whether it's one nobody should stay behind: only that is shown as a warning. */
  readonly needed: boolean;
  /** The commands, each for the computers it's for. */
  readonly commands: readonly {
    readonly on: string;
    readonly command: string;
  }[];
}

/**
 * Whether a newer githost-runner is out than the one on a computer. Judged by the version installed where that's
 * known, since the running one goes on as that by itself. Null where it isn't behind, or can't be told: a build of
 * somebody's own (`-dev`) is no release, so it's behind none. `os` is what the computer says it is; null where it
 * doesn't, as on Windows, so every command is given.
 */
export function updateNotice(
  v: Pick<RunnerVersions, "runnerVersion" | "runnerInstalledVersion">,
  newest: Service.RunnerRelease | null,
  os: string | null,
  /** An install script put it there, as it says of itself; undefined where it doesn't say. */
  byScript = false,
): UpdateNotice | null {
  const has = v.runnerInstalledVersion ?? v.runnerVersion;
  if (
    newest === null ||
    has === null ||
    has.includes("-") ||
    !olderThan(has, newest.version)
  )
    return null;
  // Why nobody should stay behind comes before what they'd notice.
  const missing = [newest.needed, newest.mends].filter(
    (m) => m !== null && olderThan(has, m.version),
  );
  return {
    title: `githost-runner ${newest.version} is out. This computer has ${has}.`,
    why: missing.flatMap((m) => (m === null ? [] : [m.why])),
    needed: newest.needed !== null && missing.includes(newest.needed),
    commands: [
      {
        on:
          os === "macos"
            ? "In a terminal on the Mac"
            : os === "linux"
              ? "In a terminal there"
              : "On a Mac or Linux",
        command: INSTALL_SCRIPT,
      },
      ...(byScript
        ? []
        : [{ on: "If Homebrew installed it", command: UPGRADE_HOMEBREW }]),
      ...(os === null
        ? [{ on: "On Windows, in PowerShell", command: INSTALL_WINDOWS }]
        : []),
    ],
  };
}

/** The last update, where it failed: why, in githost-runner's own sentence, and whether it's too soon to try another. */
export function failedUpdate(
  updates: readonly RunnerUpdate[],
  now: number,
): {
  readonly at: number;
  readonly why: string;
  readonly byItself: boolean;
  readonly tooSoon: boolean;
} | null {
  const last = updates[0];
  if (last?.failed === undefined) return null;
  return {
    at: last.at,
    why: last.failed.replace(/\.?$/, "."),
    byItself: last.by_itself === true,
    tooSoon: now - last.at < UPDATE_AGAIN_MS,
  };
}

/**
 * The updates that went through. A computer says what it installed before that version has run, so one counts only
 * once a githost-runner no older than it has said it's running there: `running`, as its last report said.
 */
export function madeUpdates(
  updates: readonly RunnerUpdate[],
  running: string | null,
): {
  readonly at: number;
  readonly from: string;
  readonly to: string;
  readonly byItself: boolean;
}[] {
  return updates.flatMap(({ at, from, to, by_itself }) =>
    to === undefined ||
    to === from ||
    running === null ||
    olderThan(running, to)
      ? []
      : [{ at, from, to, byItself: by_itself === true }],
  );
}

/** The summary's rows for what it runs, each only when it's known. */
export function versionRows(
  v: RunnerVersions,
): { readonly term: string; readonly value: string }[] {
  return [
    ...(v.runnerVersion !== null
      ? [{ term: "githost-runner", value: v.runnerVersion }]
      : []),
    ...(v.claudeCodeVersion !== null
      ? [{ term: "Claude Code", value: v.claudeCodeVersion }]
      : []),
  ];
}

/**
 * What the page warns of: a githost-runner installed that isn't the one running, and a Claude Code older
 * than CLAUDE_CODE_OLDEST. Nothing it can't tell from what was said. `online`: whether githost-runner is connected now.
 */
export function versionNotices(
  v: RunnerVersions,
  online: boolean,
): VersionNotice[] {
  const notices: VersionNotice[] = [];
  if (
    v.runnerInstalledVersion !== null &&
    v.runnerVersion !== null &&
    v.runnerInstalledVersion !== v.runnerVersion
  )
    notices.push(
      online
        ? {
            lead: `githost-runner ${v.runnerInstalledVersion} is installed on this computer, but ${v.runnerVersion} is still running. It goes on as the new one once no job is under way. If this stays, stop githost-runner there (Ctrl-C) and run`,
            command: "githost-runner",
            tail: "again.",
          }
        : {
            lead: `githost-runner ${v.runnerInstalledVersion} is installed on this computer, but hasn't connected yet. To start it, run`,
            command: "githost-runner",
            tail: "there.",
          },
    );
  if (
    v.claudeCodeVersion !== null &&
    olderThan(v.claudeCodeVersion, CLAUDE_CODE_OLDEST)
  )
    notices.push({
      lead: `Claude Code ${v.claudeCodeVersion} on this computer is older than githost-runner needs (${CLAUDE_CODE_OLDEST} or later), so agents may stop starting there. Run`,
      command: "claude update",
      tail: "on it.",
    });
  return notices;
}
