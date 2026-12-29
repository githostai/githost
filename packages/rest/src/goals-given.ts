// The words of the goals an agent was given, beside the acts that gave them (githost/githost#581). A timeline's acts
// come from the audit log, which never has a goal's words: they're the agent's own Account's to give, from its goal's
// history (auth's GET /goal/history), which the agent's page reads too. So auth decides who reads them, on the
// caller's own seal, and a reader it refuses sees the act alone, as the log has it.
import type * as Goal from "@githost/auth/goal";
import { HttpError } from "@githost/lib/http-error";
import type { Timeline } from "@githost/repo/tenant";

/** A goal as its reader may have it: `body`, its brief, null where it's not theirs to read, and '' where it had none. */
export interface GoalGiven extends Goal.Shown {
  /** Its act's number in the history, which never changes: `before` one more reads it again. */
  readonly place: number;
}

/** auth's GET /goal/history for the agent the timeline is of, on the caller's seal: 1 call. */
export type ReadHistory = (q: {
  readonly before: number | null;
  readonly set_at?: number;
  readonly limit: number;
}) => Promise<Goal.History>;

/** The history's largest page: a timeline's page has no more goals than that. */
const ACTS = 100;

/** Which giving of a goal an act was, by the goal's version; null for any other act, as a call or taking it away. */
function versionGiven(e: Timeline.Event): number | null {
  if (e.kind !== "act" || e.what !== "goal") return null;
  const version = e.after?.["version"];
  return typeof version === "number" && version !== e.before?.["version"]
    ? version
    : null;
}

/** What `goalsGiven` answers. */
export interface GoalsGiven {
  /** By event id. */
  readonly goals: ReadonlyMap<string, GoalGiven>;
  /** Why the words couldn't be read just now, where they couldn't; null where they were, or aren't this reader's. */
  readonly unread: string | null;
}

/**
 * The goals given on a page of one agent's timeline, 1 read, none for a page that gave none. An act
 * whose goal isn't there has no words this reader may have.
 */
export async function goalsGiven(
  read: ReadHistory,
  events: readonly Timeline.Event[],
): Promise<GoalsGiven> {
  const given = events.flatMap((e) => {
    const version = versionGiven(e);
    return version === null ? [] : [{ id: e.id, at: e.at, version }];
  });
  if (given.length === 0) return { goals: new Map(), unread: null };
  let unread: string | null = null;
  const { acts, next } = await read({
    before: null,
    set_at: Math.max(...given.map((g) => g.at)),
    limit: ACTS,
  }).catch((e: unknown) => {
    const none = { acts: [], next: null };
    // Not this reader's: the timeline is theirs still, and says only that a goal was given.
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return none;
    // The rest of the page is read already.
    if (e instanceof HttpError && e.status >= 500) {
      unread = "The goals' words couldn't be read just now. Ask again.";
      return none;
    }
    throw e;
  });
  const byVersion = new Map(
    acts.flatMap((a) =>
      a.kind === "set" && a.goal !== null
        ? [[a.version, { ...a.goal, place: a.seq }] as const]
        : [],
    ),
  );
  const goals = new Map(
    given.flatMap(({ id, version }) => {
      const goal = byVersion.get(version);
      return goal === undefined ? [] : [[id, goal] as const];
    }),
  );
  // Its history has more acts than the timeline (each time the agent said it was done), so it can end first.
  if (next !== null && goals.size < given.length)
    unread =
      "The oldest goals here are without their words: ask for a smaller page, and read on from its `next`.";
  return { goals, unread };
}
