import { type Cause, causeOfWire } from "./causes.ts";
import { failedWhy } from "./failed-turn.ts";

/**
 * How a running session's last turn ended, where Claude refused it (githost#915), as githost-runner says it
 * (`failed_turn`, beside the session in POST /api/runner/report). The session is up, so whoever is at its computer
 * keeps it, and it does nothing until something begins another turn. What passes by itself, such as a usage limit,
 * isn't said here: the session sleeps for that.
 */
interface SessionFailedTurn {
  readonly cause: Cause;
  /** Why, as a session asleep for it says it: `its last turn failed: …`, in githost's own sentences (failed-turn.ts). */
  readonly why: string;
  /** When the turn ended, ms, by the runner's clock: it tells one failure from the next. */
  readonly at: number;
}

const MAX_WHY = 500;

/** The failure `v` says; undefined for what isn't one, which is never refused. */
function sessionFailedTurnOf(v: unknown): SessionFailedTurn | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const cause = causeOfWire(Reflect.get(v, "cause"));
  const why: unknown = Reflect.get(v, "why");
  const at: unknown = Reflect.get(v, "at");
  return typeof why === "string" &&
    why.startsWith("its last turn failed: ") &&
    typeof at === "number" &&
    Number.isSafeInteger(at) &&
    at > 0
    ? {
        cause: cause ?? "turn-refused",
        why: failedWhy(why.slice(0, MAX_WHY)),
        at,
      }
    : undefined;
}

/** A failure as a row keeps it, its JSON; null for none, or for what doesn't read. */
function sessionFailedTurnOfRow(text: string | null): SessionFailedTurn | null {
  return text === null ? null : (sessionFailedTurnOf(JSON.parse(text)) ?? null);
}

export { type SessionFailedTurn, sessionFailedTurnOf, sessionFailedTurnOfRow };
