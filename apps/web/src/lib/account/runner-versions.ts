// What a computer's page says of what it runs (githost#331 and #472): githost-runner's version and Claude
// Code's in its summary, and a notice when the githost-runner installed isn't the one running, or when
// Claude Code is older than githost-runner needs. Pure, so its words are tested without the page.

import { CLAUDE_CODE_OLDEST, olderThan } from "@githost/lib/runner-versions";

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
 * than CLAUDE_CODE_OLDEST. Nothing it can't tell from what was said.
 */
export function versionNotices(v: RunnerVersions): VersionNotice[] {
  const notices: VersionNotice[] = [];
  if (
    v.runnerInstalledVersion !== null &&
    v.runnerVersion !== null &&
    v.runnerInstalledVersion !== v.runnerVersion
  )
    notices.push({
      lead: `githost-runner ${v.runnerInstalledVersion} is installed on this computer, but ${v.runnerVersion} is still running. It goes on as the new one once no job is under way. If this stays, stop githost-runner there (Ctrl-C) and run`,
      command: "githost-runner run",
      tail: "again.",
    });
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
