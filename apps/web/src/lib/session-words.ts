// What a session's title says it was for, shared by its page and the agent's list of sessions.
import { cutTo } from "@githost/auth/ending";
import { saidWithStart } from "@githost/lib/start-words";
import { goalWords } from "./goal.ts";
import type { AgentSession } from "./sessions.ts";

/** The most of its first words a session's title takes: the conversation has them whole. */
const TITLE_WORDS = 120;

/**
 * What a session was for, where it has no goal of its own: the first line it was started with, whether the title
 * is those words, quoted (`said`), or, where there were none or they aren't the reader's to see, whose conversation
 * it was. Never "no goal": a goal is its agent's (auth goal/goal.ts), which may well have one.
 */
export function sessionWords(
  s: Pick<AgentSession, "goal" | "message">,
  short: string,
): { readonly words: string; readonly said: boolean } {
  if (s.goal !== null) return { words: goalWords(s.goal), said: false };
  const line = (s.message === null ? "" : saidWithStart(s.message))
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  return line === undefined
    ? { words: `A conversation with ${short}`, said: false }
    : { words: cutTo(line, TITLE_WORDS), said: true };
}

/** Whether a session has used any tokens: a turn Claude refused is reported too, and used none. */
export function usedTokens<
  U extends {
    models: readonly { uncached: number; cached: number; output: number }[];
  },
>(usage: U | null): usage is U {
  return (
    usage !== null &&
    usage.models.some((m) => m.uncached + m.cached + m.output > 0)
  );
}
