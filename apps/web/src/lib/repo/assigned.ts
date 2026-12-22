// Which agents an issue's or a pull request's page says have read it or not (githost#756): those assigned it or
// asked to review it, until each says something there, when its own words take over. Pure, over what the page read.
import type { IssueEvent, User } from "../collab";

/** An agent the page asks about. */
export interface AskedOf {
  readonly login: string;
  /** The newest time it was handed it: the event's id and when. Undefined where the page doesn't hold it. */
  readonly event: { readonly id: number; readonly at: number } | undefined;
}

/** The most agents a page asks about, each a small read of its own. */
const MOST = 5;

export function assignedAgents(o: {
  /** Those assigned it, or with `review`, those asked to review it. */
  readonly assignees: readonly User[];
  readonly review?: boolean;
  readonly events: readonly IssueEvent[];
  /** What was said here, by whom and when: agents' statuses that name it, comments, reviews. */
  readonly said: readonly { readonly login: string; readonly at: number }[];
}): AskedOf[] {
  return o.assignees
    .filter((a) => a.type === "Bot")
    .flatMap((a): AskedOf[] => {
      const e = o.events.findLast((x) =>
        o.review === true
          ? x.event === "review_requested" &&
            x.requested_reviewer?.login === a.login
          : x.event === "assigned" && x.assignee?.login === a.login,
      );
      // It took it itself.
      if (e !== undefined && e.actor?.login === a.login) return [];
      const event =
        e === undefined
          ? undefined
          : { id: e.id, at: Date.parse(e.created_at) };
      return o.said.some(
        (s) => s.login === a.login && (event === undefined || s.at >= event.at),
      )
        ? []
        : [{ login: a.login, event }];
    })
    .slice(0, MOST);
}
