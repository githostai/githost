// Parts of auth's one read of an agent (GET /page, @githost/auth/page) as its pages take them: the agent's
// own page (profile.ts) and one of its sessions (sessions.ts), whose header is the same.
import type * as Page from "@githost/auth/page";
import type * as Session from "@githost/auth/session";
import { HttpError } from "@githost/lib/http-error";
import type { Compact } from "../sessions";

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

/** The agent's current session: live, and not one another has renewed (that one's stopping). */
export const isCurrent = (d: Session.Detail): boolean =>
  d.state !== "ended" && d.renewedBy === null;

/** Its current session as a list says it: its state, since when, and which. */
export function compactOf(live: Session.Detail | undefined): Compact {
  if (live === undefined || live.state === "ended")
    return { state: "none", since: null, session: null };
  if (live.state === "running" && live.unheardAt !== null)
    return { state: "unheard", since: live.unheardAt, session: live.id };
  return { state: live.state, since: live.since, session: live.id };
}
