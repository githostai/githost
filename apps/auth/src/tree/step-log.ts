// What a tree/step's failed call leaves in the log: one line with the status and the reason, since
// Workers Logs keeps only the stack of an Error logged beside a string (errorText).
import { failureLine } from "@githost/lib/failure-line";
import { HttpError, errorText } from "@githost/lib/http-error";

/**
 * A child that's gone, or that has another creator by now: a move or a retirement of its own came
 * first, and there's nothing left to tell it.
 */
const CHILD_MOVED_ON: readonly number[] = [403, 404, 410];
/** A repository deleted since: what an agent held there went with it. */
const REPO_GONE: readonly number[] = [404, 410];

/**
 * Log a call a step made and was refused: `what` it was doing, and why it failed. An answer among
 * `ordinary` is expected as a tree is taken down, so it's no error. Any other is one, a 4xx nothing
 * retries most of all: a 400 there means something wasn't handed on, and nobody else would hear.
 */
function logRefused(
  what: string,
  error: unknown,
  ordinary: readonly number[] = [],
): void {
  const line = `tree/step: ${what}: ${errorText(error)}`;
  if (error instanceof HttpError && ordinary.includes(error.status))
    console.log(line);
  else console.error(failureLine(line, error));
}

export { CHILD_MOVED_ON, REPO_GONE, logRefused };
