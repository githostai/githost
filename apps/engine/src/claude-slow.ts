// Where an agent's wait for Claude goes (githost#939): one log line for a call Claude refused or never answered,
// was slow to begin answering, or was long in writing, so a slow answer can be explained afterwards. It holds the agent, the model, the
// times and the counts, and nothing that was said. A call that went as calls usually do logs nothing.
import type * as ClaudeUsage from "./claude-usage.ts";

/** An answer that began later than this waited: Claude was busy, or read a long conversation afresh. */
const BEGAN_MS = 10_000;
/** One that ended later than this was long in the writing, the thinking nobody sees among it. */
const ENDED_MS = 60_000;

/**
 * The most of a model's or an effort's name that's logged. Both are as the request says them, so either could be any
 * text of any length: a real name is far shorter than this.
 */
const NAME_MOST = 100;

/** One message call: when it came, and how long after that each thing happened. */
interface Timed {
  readonly agent: number;
  /** The call's id, as its spending is told under (agent-egress.ts). */
  readonly call: string;
  readonly model: string | null;
  readonly effort: string | null;
  /**
   * Claude's answer's status: 429 and 529 are a limit reached and Claude being busy, which Claude Code tries again.
   * undefined: no answer came, as when the connection broke.
   */
  readonly status: number | undefined;
  /** Until githost said it may spend, which is githost's own part of the wait. */
  readonly allowedMs: number;
  /** Until Claude's answer began: its first bytes, which a long think comes after. undefined: none came. */
  readonly beganMs: number | undefined;
  /** Until it ended, or was cut off. */
  readonly endedMs: number;
  /** False: it was cut off, as when the agent was stopped. */
  readonly whole: boolean;
  /** What it used, where the answer said. */
  readonly used: ClaudeUsage.Used | undefined;
}

/** The line for a call worth one, as it's logged; undefined for any other. */
function lineOf(t: Timed): string | undefined {
  const { used, ...rest } = t;
  const event =
    t.status === undefined || t.beganMs === undefined
      ? "claude-unanswered"
      : t.status >= 400
        ? "claude-refused"
        : t.beganMs >= BEGAN_MS || t.endedMs >= ENDED_MS
          ? "claude-slow"
          : undefined;
  if (event === undefined) return undefined;
  return JSON.stringify({
    event,
    ...rest,
    model: t.model?.slice(0, NAME_MOST) ?? null,
    effort: t.effort?.slice(0, NAME_MOST) ?? null,
    ...(used === undefined
      ? {}
      : {
          // Read afresh, whether or not it's kept for next time, and read from what was kept.
          read: used.input + used.cacheCreation,
          cached: used.cacheRead,
          written: used.output,
        }),
  });
}

export type { Timed };
export { BEGAN_MS, ENDED_MS, NAME_MOST, lineOf };
