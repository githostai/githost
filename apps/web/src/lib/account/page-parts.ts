// Parts of auth's one read of an agent (GET /page, @githost/auth/page) as its pages take them: the agent's
// own page (profile.ts) and one of its sessions (sessions.ts), whose header is the same.
import * as Ending from "@githost/auth/ending";
import type * as Page from "@githost/auth/page";
import type * as Session from "@githost/auth/session";
import { HttpError } from "@githost/lib/http-error";
import type { Compact, RestartFailed } from "../sessions";

/** One part of auth's page read, or null where it refuses the viewer that part (or it wasn't asked). */
export const partOrNull = <T>(p: Page.Part<T> | null): T | null =>
  p === null || "refused" in p ? null : p.value;

/** One part the page can't be without: refused, the page is refused as that part's route would be. */
export const partOrThrow = <T>(p: Page.Part<T>): T => {
  if ("refused" in p)
    throw new HttpError({ status: p.refused, message: "Not Found" });
  return p.value;
};

/** The display name, where it says more than the login does. */
export const shownName = (name: string, login: string): string | null =>
  name !== "" && name !== login && !login.endsWith(`/${name}`) ? name : null;

/**
 * The agent's current session: live, and not one that's stopping because another renewed it. Where that other one never
 * started, the renewed one is put back to work, and is the agent's again (githost#981).
 */
export const isCurrent = (d: Session.Detail): boolean =>
  d.state !== "ended" && (d.renewedBy === null || d.state !== "stopping");

/**
 * The restart that failed and left this session the agent's own, while nothing sent to it gets through: one from before it
 * stopped hearing says nothing of now.
 */
export function restartFailedOf(d: Session.Detail): RestartFailed | null {
  const ended = d.renewedBy?.ended ?? null;
  return ended === null ||
    d.state !== "running" ||
    d.unheardAt === null ||
    ended.at < d.unheardAt
    ? null
    : { at: ended.at, why: ended.why, place: d.place, runner: d.runner };
}

/**
 * The restart that ended its old session and then couldn't start the new one, which leaves the agent with none: `newest`
 * is its newest session.
 */
export function restartEndedOf(newest: Session.Detail): RestartFailed | null {
  if (
    newest.state !== "ended" ||
    newest.endedAt === null ||
    newest.renews === null
  )
    return null;
  const e = Ending.endingOf({
    state: "ended",
    endedWhy: newest.endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
    exhausted: false,
    by: null,
    place: newest.place,
    cause: newest.stopCause,
  });
  return e?.cause !== "start-failed"
    ? null
    : {
        at: newest.endedAt,
        why: e.detail ?? "",
        place: newest.place,
        runner: newest.runner,
      };
}

/** Its current session as a list says it: its state, since when, and which. */
export function compactOf(live: Session.Detail | undefined): Compact {
  if (live === undefined || live.state === "ended")
    return { state: "none", since: null, session: null };
  if (live.state === "running" && live.unheardAt !== null)
    return { state: "unheard", since: live.unheardAt, session: live.id };
  return { state: live.state, since: live.since, session: live.id };
}

/** The ids a session names: who started it, set its goal, ended it, woke it, and renewed it. */
export const sessionIds = (d: Session.Detail): number[] => [
  d.startedBy,
  d.goalSetBy,
  ...(d.endedBy === null ? [] : [d.endedBy]),
  ...(d.wokenBy === null ? [] : [d.wokenBy]),
  ...(d.renewedBy === null ? [] : [d.renewedBy.startedBy]),
];
