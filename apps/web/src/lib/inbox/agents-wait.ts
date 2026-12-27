// The agents that wait on the reader by how they stand now, for Notifications' Ready for you: one that asked them
// something, one that says its goal is done, one that has stopped. It's Home's own read (../home/agents.ts), so
// the two pages can't disagree (githost#793), and nothing here can be marked read or done: it goes when the reader
// answers, or when the agent runs again.
//
// Bounds, in subrequests: 5 (whose agents 1, their words HOME_OWNERS at most, the names 1).

import type { Services } from "../services/request";
import { accountPath, answerGoalPath, sessionsPath } from "../format";
import { agentsSaid, readsOf } from "../home/agents";
import { onOf, type On } from "../account/ask-words.ts";
import { waitOf, type Wait } from "../home/led";
import { people } from "../repo/collab";

/** The most of them listed: past it, the Agents page has them all. */
const SHOWN = 20;

/** An agent waiting on the reader: Notifications' line for it. */
export interface AgentWait extends Wait {
  readonly login: string;
  readonly agentId: number;
  readonly owner: string | undefined;
  readonly href: string;
  /** The issue or pull request it asked on: the reader's Inbox says whether they've answered there. Null for anything else. */
  readonly on: On | null;
  /** Its button's words. */
  readonly button: string;
}

export interface AgentWaits {
  readonly items: readonly AgentWait[];
  /** There are more than were read, or listed. */
  readonly more: boolean;
  /** Some of them couldn't be read: the page says so, never that none waits. */
  readonly unread: boolean;
}

/** Its button, in the words a notice of the same thing uses (./subject.ts askOf), and where it goes. */
function buttonOf(w: Wait, login: string): { button: string; href: string } {
  const page = accountPath(login, "agent");
  if (w.at !== null) return { button: w.at.label, href: w.at.href };
  switch (w.act) {
    case "answer":
      return {
        button: "Answer",
        href: w.kind === "done" ? answerGoalPath(login) : `${page}#write-text`,
      };
    case "session":
      return { button: "Answer", href: `${page}#question` };
    case "fund":
      return { button: "Fund", href: sessionsPath(login, { fund: "1" }) };
    case "start":
      return {
        button: "Start it again",
        href: sessionsPath(login, { start: "1" }),
      };
    case "open":
      return { button: "Open", href: page };
  }
}

/** The agents that answer to the viewer and wait on them now. */
export async function agentsWaiting(
  s: Services,
  viewer: string | null,
): Promise<AgentWaits> {
  const said = await agentsSaid(s, await readsOf(s), viewer, SHOWN);
  const waiting = said.led.agents.flatMap((a) => {
    const w = waitOf(a);
    return w === null
      ? []
      : [
          {
            ...w,
            agentId: a.agentId,
            on:
              w.kind === "question"
                ? onOf(a.ask?.repoId ?? null, a.ask?.thing ?? null)
                : null,
          },
        ];
  });
  const who = await people(
    s,
    waiting.map((w) => w.agentId),
  );
  return {
    items: waiting.flatMap(({ agentId, ...w }): AgentWait[] => {
      const u = who(agentId);
      return u.type === "Bot"
        ? [
            {
              ...w,
              agentId,
              login: u.login,
              owner: u.agent_owner?.login,
              ...buttonOf(w, u.login),
            },
          ]
        : [];
    }),
    more: said.led.more,
    unread: said.unread,
  };
}
