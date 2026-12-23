// When an agent was last at work in this repository (githost/githost#907), for whoever reads an issue it's
// assigned to. An agent is asleep most of the time, so nothing is said until it's been quiet for days, and then
// how many, never the time itself: a reader can't always see what it did. What it did in other repositories
// isn't here, and isn't said.
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";

const DAY_MS = 86_400_000;

/**
 * How many days with nothing done here make an agent quiet. Of the issues of githost's own repositories on
 * 2026-12-23, those really worked on had an agent active within three hours, and most of those left behind had
 * one quiet for over five days. Two is well past the first and well short of the second.
 */
const QUIET_DAYS = 2;

/** An agent that's been quiet here for QUIET_DAYS or more, and for how many whole days. */
interface Quiet {
  readonly agentId: Repo.AccountId;
  readonly days: number;
}

/** The latest an agent can have been at work here and be quiet `now`. */
const quietSince = (now: Repo.Millis): Repo.Millis => now - QUIET_DAYS * DAY_MS;

const quietOf = (
  agentId: Repo.AccountId,
  at: Repo.Millis,
  now: Repo.Millis,
): Quiet => ({ agentId, days: Math.floor((now - at) / DAY_MS) });

/**
 * Whether an act is `agentId` at work, with a credential of its own: not githost's act in its name, not a
 * workflow's or a mod's it once set off, and not one nobody is known to have done.
 */
function atWork(
  act: Pick<Acts.Def, "accountId" | "credential" | "job" | "hook">,
  agentId: Repo.AccountId,
): boolean {
  const { kind } = act.credential;
  return (
    act.accountId === agentId &&
    act.job === null &&
    act.hook === null &&
    kind !== "job" &&
    kind !== "mod" &&
    kind !== "service" &&
    kind !== "keep" &&
    kind !== "none"
  );
}

export type { Quiet };
export { atWork, QUIET_DAYS, quietOf, quietSince };
