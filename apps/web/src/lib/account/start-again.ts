// Starting an agent again, from its page, the page of its saved keys, or the list of those that have
// stopped (githost#675): one press takes off a stop that stands on it, then brings it back. auth decides
// who may do each.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { agentAct, type Acted } from "./profile";
import { claudeHere, startedWords } from "./start";
import { agentNamed } from "./sessions";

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
      text: `${short} isn't stopped anymore, and can act on githost again. It hasn't run on githost yet.`,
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
      text: `${short} isn't stopped anymore, so a message can start it, but it didn't start now: ${e.message}.`,
    };
  }
  return {
    started: true,
    text: `${short} is starting again.`,
  };
}

/**
 * Start `login`, asleep on a computer that went offline, somewhere else now, in place of when it would move by
 * itself: where auth would put it then, which refuses (HttpError) where that's nowhere. Its session there, and
 * what's said of it. Bounds: 2 subrequests.
 */
export async function moveNow(
  s: Services,
  login: string,
): Promise<{ readonly session: string | null; readonly said: string }> {
  const r = await agentAct(s, login, {
    kind: "start",
    runner: null,
    wait: false,
    goal: null,
    message: null,
    model: undefined,
    effort: undefined,
  });
  return {
    session: r.session,
    said: startedWords(login.slice(login.indexOf("/") + 1), r),
  };
}

/**
 * Start `login` on githost now, in place of the start that waits for room on the computer its conversation is on: that
 * start is taken back first, so it can't begin later, once githost has a Claude credential to run it on. Where it is
 * now, or why not: it still waits, or its wait is over and it didn't start here. Bounds: 6 subrequests.
 */
export async function onGithostNow(
  s: Services,
  login: string,
): Promise<
  | {
      readonly started: true;
      readonly session: string | null;
      readonly said: string;
    }
  | { readonly started: false; readonly why: string }
> {
  const short = login.slice(login.indexOf("/") + 1);
  const agent = await agentNamed(s, login);
  const claude = await claudeHere(s, agent.ownerId, agent.id);
  if (claude?.credential?.state === "none" || claude?.containers === false)
    return {
      started: false,
      why: `${short} still waits where it is: there's no Claude credential on githost for it to run on`,
    };
  if (claude?.credential?.state === "not-chosen")
    return {
      started: false,
      why: `${short} still waits where it is: it isn't one of the agents that may use ${claude.credential.secret}`,
    };
  await agentAct(s, login, { kind: "end" });
  let r: Acted;
  try {
    r = await agentAct(s, login, {
      kind: "start",
      runner: "githost",
      goal: null,
      message: null,
      model: undefined,
      effort: undefined,
    });
  } catch (e) {
    // Its wait is over by now, so nothing starts it but another press.
    if (e instanceof HttpError && e.status < 500)
      return {
        started: false,
        why: `${short} isn't waiting for its computer anymore, but it didn't start on githost: ${e.message}. Start it again from here`,
      };
    console.error(
      failureLine("a waiting start taken back, and githost's not answered", e),
    );
    return {
      started: false,
      why: `${short} isn't waiting for its computer anymore, and githost didn't say whether it started here. If it isn't running in a minute, start it again from here`,
    };
  }
  return { started: true, session: r.session, said: startedWords(short, r) };
}
