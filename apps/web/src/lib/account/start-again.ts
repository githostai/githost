// Starting an agent again, from its page, the page of its saved keys, or the list of those that have
// stopped (githost#675): one press takes off a stop that stands on it, then brings it back. auth decides
// who may do each.
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { agentAct } from "./profile";

/** What bringing it back takes. */
export interface Again {
  /** A stop stands on it, which is taken off first. */
  readonly stopped: boolean;
  /**
   * Its last session ended (`start`), or is asleep after something stopped it (`wake`); null where githost
   * never ran it, so there's nothing here to start.
   */
  readonly by: "start" | "wake" | null;
}

export interface StartedAgain {
  readonly started: boolean;
  /** What happened, for the page's flash. */
  readonly text: string;
}

/**
 * Start `login` again. A refusal before anything changed throws (HttpError) for the page to say; a start
 * refused once its stop is off answers what stands: it can run now, and why it didn't start.
 * Bounds, in subrequests: 2 for each of the two acts (lib/account/profile.ts agentAct).
 */
export async function startAgain(
  s: Services,
  login: string,
  how: Again,
): Promise<StartedAgain> {
  const short = login.slice(login.indexOf("/") + 1);
  if (how.stopped) await agentAct(s, login, { kind: "lift" });
  if (how.by === null)
    return {
      started: true,
      text: `${short} isn't stopped any more, and can act on githost again. githost never ran it, so start it where it runs.`,
    };
  try {
    await agentAct(
      s,
      login,
      how.by === "wake"
        ? { kind: "wake" }
        : {
            kind: "start",
            runner: null,
            goal: null,
            message: null,
            model: undefined,
            effort: undefined,
          },
    );
  } catch (e) {
    if (!how.stopped || !(e instanceof HttpError) || e.status >= 500) throw e;
    return {
      started: false,
      text: `${short} isn't stopped any more, so a message can start it, but it didn't start now: ${e.message}.`,
    };
  }
  return {
    started: true,
    text: `${short} is starting again, from where it was.`,
  };
}
