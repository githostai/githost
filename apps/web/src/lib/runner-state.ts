// A computer's state in one word, for its row and its own page.
import type { CannotStart } from "@githost/lib/cannot-start";

interface Said {
  readonly online: boolean;
  readonly cannotStart: CannotStart | null;
  readonly claudeSignedIn: boolean | null;
}

/**
 * How a runner stands, by what somebody can do with it (states.ts `runner`): off, what stops every agent from
 * starting there, no Claude Code sign-in found, full, or standing by.
 */
export const runnerState = (
  r: Said,
  full = false,
): string =>
  !r.online
    ? "offline"
    : (r.cannotStart ??
      (r.claudeSignedIn === false ? "no-sign-in" : full ? "full" : "online"));
