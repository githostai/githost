// How an agent stands, from its owner's listing row: for the tree (./team.ts) and Home (../home/led.ts).
// No reads, so a test runs it as it is.
import type { Listing } from "@githost/repo/tenant";
import { waitsForPlace } from "@githost/lib/machine-state";
import { causeWords } from "@githost/auth/cause-words";
import { lasting, whoDid } from "../format.ts";
import { UNHEARD } from "./agent-state.ts";
import { isHeldStart } from "./spoke-words.ts";
import type { ShownCompact } from "./people-index.ts";

/** How an agent stands, in one word, and whether that's something to look at. */
export interface Condition {
  /**
   * The session state StateLabel shows, "stopped" for an agent that can't act, or "away" for one that waits for its
   * computer, which is offline: it goes on by itself, and nobody has to put anything right (githost#944).
   */
  readonly state: ShownCompact["state"] | "stopped" | "waiting" | "away";
  /** The word, where it isn't StateLabel's own. */
  readonly label: string | null;
  /** Why, lower case for a page to start a sentence with (so never with a login, which is written as it is), where it's gone wrong; where someone stopped it, who ("by you", "by ines") and their reason, for a page to put after its own word for stopped. Null otherwise. */
  readonly why: string | null;
  /** Someone stopped it: a state they chose, with who and why, and nothing gone wrong. */
  readonly chosen: boolean;
  readonly since: number | null;
  /** Its newest session, live or not; null for none. */
  readonly session: string | null;
}

/**
 * What its row says it's doing, in a list's terms: `waiting` for a place among its owner's agents running
 * at once (githost#452), and between turns at rest as an asleep one is, whatever its machine is doing
 * (githost#470). A start held on a codespace or computer waits too, asleep or starting (githost#763).
 */
export function runShown(
  a: Pick<Listing.Listed, "run" | "machine" | "asks">,
): Listing.RunState | "waiting" {
  if (a.asks !== null && isHeldStart(a.asks)) return "waiting";
  if (waitsForPlace(a.run.state, a.machine?.state ?? null)) return "waiting";
  return a.run.resting === null ? a.run.state : "asleep";
}

/** An agent's state, with why where something's wrong or someone stopped it; `viewer` reads their own stop as "you". */
export function conditionOf(
  a: Listing.Listed,
  viewer: string | null,
): Condition {
  const { since, session } = a.run;
  // All this viewer is told, whatever holds it.
  if (a.unavailable)
    return {
      state: "unavailable",
      label: null,
      why: null,
      chosen: false,
      since: null,
      session: null,
    };
  if (a.creatorLeft)
    return {
      state: "stopped",
      label: "Stopped",
      why: "the person it worked for left the organization",
      chosen: false,
      since: null,
      session,
    };
  // A stop that stands on it, as the owner's list keeps it (who, when, and why in their words).
  if (a.stop !== null)
    return {
      state: "stopped",
      label: "Stopped",
      why:
        a.stop.why === undefined
          ? `by ${whoDid(a.stop.by, viewer)}`
          : `by ${whoDid(a.stop.by, viewer)}: ${a.stop.why}`,
      chosen: true,
      since: a.stop.at,
      session,
    };
  const exhaustedAt = a.spend?.exhaustedAt ?? null;
  if (exhaustedAt !== null)
    return {
      state: "exhausted",
      label: null,
      why: "its budget is spent",
      chosen: false,
      since: exhaustedAt,
      session,
    };
  if (a.incident !== null)
    return {
      state: "stopped",
      label: "Stopped",
      why: causeWords(
        a.incident.cause,
        a.incident.until,
        a.run.state === "asleep",
      ),
      chosen: false,
      since: a.incident.since,
      session,
    };
  if (a.offline !== null)
    return {
      state: "away",
      label: null,
      // Its name is told to whose it is (githost#994).
      why:
        a.offline.computer === null
          ? "its computer is offline, and it goes on when that's back"
          : `its computer, ${a.offline.computer}, is offline, and it goes on when ${a.offline.computer} is back`,
      chosen: false,
      since: a.offline.since,
      session,
    };
  const shown = runShown(a);
  return {
    // An ended session is no live one.
    state: shown === "ended" ? "none" : shown,
    label: null,
    // After its name, as a sentence: "lead isn't getting messages" (agent-state.ts UNHEARD).
    why: a.run.state === "unheard" ? "isn't getting messages" : null,
    chosen: false,
    since:
      shown === "waiting"
        ? a.asks !== null && isHeldStart(a.asks)
          ? a.asks.at
          : (a.machine?.since ?? since)
        : (a.run.resting ?? since),
    session,
  };
}

/** What keeps it from working or hearing, in a few words for beside its name; null while nothing does. */
export function troubleWords(
  c: Pick<Condition, "state" | "since" | "chosen">,
  now = Date.now(),
): string | null {
  if (c.state === "unheard")
    return c.since === null ? UNHEARD : `${UNHEARD} ${lasting(c.since, now)}`;
  if (c.state === "exhausted") return "Out of budget";
  if (c.state !== "stopped") return null;
  return c.chosen ? "Stopped" : "Can't go on";
}
