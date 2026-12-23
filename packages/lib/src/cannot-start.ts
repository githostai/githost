/** What stops every agent from starting on a computer now, as its githost-runner says it (`Runner::cannot_start`). */

const CANNOT_START = [
  /**
   * Claude Code can't be used: it isn't there, is too old, or refuses to start by its person's own settings. Which one
   * is in the computer's `conditions`.
   */
  "claude-missing",
  /** Claude Code doesn't trust the agents' folder. */
  "not-trusted",
  /** Claude Code's own sign-in is open at the terminal, and githost-runner waits for it. */
  "signing-in",
] as const;
type CannotStart = (typeof CANNOT_START)[number];

/** `value` as one of them; null for anything else, so a word this githost doesn't know is no word. */
function cannotStartOf(value: unknown): CannotStart | null {
  return CANNOT_START.find((why) => why === value) ?? null;
}

export { CANNOT_START, cannotStartOf };
export type { CannotStart };
