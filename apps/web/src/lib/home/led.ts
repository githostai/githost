// The agents the viewer leads directly, as Home shows them, with no reads (./agents.ts reads): each with
// its newest words, the goal it was set, and why it isn't working where it has stopped.
import type { Listing } from "@githost/repo/tenant";
import { conditionOf } from "../account/condition.ts";
import type { AgentSaid } from "./agents.ts";

/**
 * What Home shows of an agent's words: their first paragraph, whole, so a long status isn't cut
 * mid-thought. One that only leads into what follows ("Who has what:") is cut back to its last
 * sentence before that; with none, it stands as written. The rest is on the agent's page.
 */
export function leadWords(text: string): string {
  const first =
    text
      .trim()
      .split(/\n\s*\n/)[0]
      ?.trim() ?? "";
  if (!first.endsWith(":")) return first;
  const end = Math.max(
    first.lastIndexOf(". "),
    first.lastIndexOf("? "),
    first.lastIndexOf("! "),
  );
  return end < 0 ? first : first.slice(0, end + 1);
}

/** The agents Home shows of those the viewer leads: the rest are on the Agents page. */
export const LED_SHOWN = 6;

/** The goal an agent was set, in the words it was set in. */
export interface LedGoal {
  readonly sentence: string;
  /** It says it's done and nobody has answered, or somebody said it is. */
  readonly state: "open" | "says_done" | "done";
}

export interface LedAgent extends AgentSaid {
  /** When it last spoke, or was made where it never has: the order they're shown in. */
  readonly saidAt: number;
  /** Null where it has none, or the viewer may not read it. */
  readonly goal: LedGoal | null;
  /** Since when it has said it can't go on without the viewer's answer (`send`'s asks); null where it hasn't. */
  readonly asksYou: number | null;
  /** It isn't working, and why: shown in place of its last words, which aren't current. */
  readonly stopped: {
    readonly why: string;
    /** Someone stopped it: a choice, and nothing gone wrong. */
    readonly chosen: boolean;
    readonly since: number | null;
  } | null;
}

/** What its session is on isn't one: its words name that issue already. */
function goalOf({ held: h }: Listing.Listed): LedGoal | null {
  return h === null || h.state === "cleared"
    ? null
    : {
        sentence: h.sentence,
        state: h.state === "says_done" || h.state === "done" ? h.state : "open",
      };
}

function stoppedOf(
  a: Listing.Listed,
  viewer: string | null,
): LedAgent["stopped"] {
  const c = conditionOf(a, viewer);
  return c.why === null || c.state === "unheard"
    ? null
    : { why: c.why, chosen: c.chosen, since: c.since };
}

/** Each owner's, as one list: whoever spoke last first, at most LED_SHOWN, and whether there are more. */
export function ledOf(
  pages: readonly Listing.Led[],
  viewer: string | null,
  viewerId: number | null = null,
): {
  readonly agents: readonly LedAgent[];
  readonly more: boolean;
} {
  const all = pages
    .flatMap((p) => p.agents)
    .map((a): LedAgent => {
      const st = a.status;
      return {
        agentId: a.accountId,
        said:
          st === null || st.text === ""
            ? null
            : { text: st.text, at: st.at, issue: st.issue },
        saidAt: a.saidAt,
        goal: goalOf(a),
        asksYou:
          viewerId !== null && a.asks?.account === viewerId ? a.asks.at : null,
        stopped: stoppedOf(a, viewer),
      };
    })
    // Those waiting for the viewer's answer first, the longest waiting first: that's what needs them.
    .sort((a, b) =>
      a.asksYou !== null || b.asksYou !== null
        ? (a.asksYou ?? Infinity) - (b.asksYou ?? Infinity)
        : a.saidAt === b.saidAt
          ? b.agentId - a.agentId
          : b.saidAt - a.saidAt,
    );
  return {
    agents: all.slice(0, LED_SHOWN),
    more: all.length > LED_SHOWN || pages.some((p) => p.more),
  };
}
