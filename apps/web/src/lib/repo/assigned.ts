// Which of an issue's assignees its page says whether they've read it (githost#756): the agents, until each
// says it's on the issue, when its own words take over (./on-it.ts). Pure, over what the page read.
import type { IssueEvent, User } from "../collab";

/** An agent the page asks about. */
export interface AskedOf {
  readonly login: string;
  /** Its newest assignment: the event's id and when. Undefined where the page doesn't hold it. */
  readonly event: { readonly id: number; readonly at: number } | undefined;
}

/** The most agents a page asks about, each a small read of its own. */
const MOST = 5;

export function assignedAgents(o: {
  readonly assignees: readonly User[];
  readonly events: readonly IssueEvent[];
  /** Each agent's newest word on the issue. */
  readonly said: readonly { readonly login: string; readonly at: number }[];
}): AskedOf[] {
  return o.assignees
    .filter((a) => a.type === "Bot")
    .flatMap((a): AskedOf[] => {
      const e = o.events.findLast(
        (x) => x.event === "assigned" && x.assignee?.login === a.login,
      );
      // It took it itself.
      if (e !== undefined && e.actor?.login === a.login) return [];
      const event =
        e === undefined
          ? undefined
          : { id: e.id, at: Date.parse(e.created_at) };
      const word = o.said.find((s) => s.login === a.login);
      if (word !== undefined && (event === undefined || word.at >= event.at))
        return [];
      return [{ login: a.login, event }];
    })
    .slice(0, MOST);
}
