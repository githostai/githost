// What a start does, given the agent's live session: the rows of "What starting an agent does"
// (docs/contributing/runners.md), in the order they're asked. Nothing here reads, writes or waits, so which row wins
// where two fit is tested by itself (test/starting.test.ts, githost#857). session-ops.ts does what's decided.
//
// - `byHand` is asked first, and only for a start somebody made themselves (startSession). What it settles goes on
//   as a start with `fresh`. The very same start asked again is answered before it (startedAgain).
// - `decide` is asked for every start (startAs): a mod's, an assignment's, a message's and a program's too.
// - `lookAgain` is asked once a runner is picked, which takes a while: whether the session is still the one that was
//   decided about. Changed by then, the start is refused, and what it would do now isn't followed.

import * as Machine from "../machine/machine.ts";
import * as Runner from "../runner/runner.ts";
import * as Session from "./session.ts";

/** What of a live session decides what a start does. */
type Stands = Pick<
  Session.Val,
  | "id"
  | "state"
  | "since"
  | "runner"
  | "place"
  | "guide"
  | "model"
  | "effort"
  | "nativeId"
  | "stopCause"
  | "wakeRefused"
  | "waitsUntil"
  | "failedTurn"
  | "offlineAt"
>;

/** Why a start is refused, for how the agent's live session stands. */
type Refusal =
  /** It renews a session, and there's none. */
  | "no-session"
  /** It renews one on somebody's own machine. */
  | "on-machine"
  /** A message to the agent began it, and it has come up. */
  | "begun-by-message"
  /** It's asleep, and the start names somewhere else. */
  | "stays-where-it-is"
  | "busy";

interface Refused {
  readonly does: "refuses";
  readonly why: Refusal;
}

/** What only a start by hand does; undefined: what any start does. */
type ByHand<S> =
  /** Takes the place of the one a message began. */
  | { readonly does: "replaces"; readonly live: S }
  /** Renews it with a new conversation; `asleep`: only while it sleeps. */
  | {
      readonly does: "begins-afresh";
      readonly live: S;
      readonly asleep: boolean;
    }
  | Refused;

type Decision<S> =
  /** Begins one. `over`: asleep in a window on somebody's own machine, which it takes over from. */
  | { readonly does: "starts"; readonly over: S | undefined }
  /**
   * Renews it where it is; `resumes`: with the same conversation. `stays`: a place chosen for the agent since isn't
   * passed over, so the start is refused where that's another.
   */
  | {
      readonly does: "renews";
      readonly live: S;
      readonly resumes: boolean;
      readonly stays: boolean;
    }
  /** Wakes it where it is, with what the start says. */
  | { readonly does: "goes-on"; readonly live: S }
  /** Waits for its computer, and moves once that has been away long enough. */
  | { readonly does: "waits"; readonly live: S }
  /** Leaves its computer, which is offline, and starts elsewhere. */
  | { readonly does: "moves"; readonly live: S }
  /** Leaves its codespace, if the pick says its person stopped that one. */
  | { readonly does: "leaves-codespace"; readonly live: S }
  /** Refused, as its computer has only just gone offline and something new to do can't be held with it. */
  | { readonly does: "refuses-to-wait"; readonly live: S }
  | Refused;

/** It turns on whether its computer is offline still, which only that computer's queue can say (shortOf, 1 call). */
interface AsksComputer<S> {
  readonly does: "asks-computer";
  readonly live: S;
  readonly offline: Decision<S>;
  readonly online: Decision<S>;
}

/** How a lost computer's queue words why its sessions are asleep (repo's link-actor.ts lostWhy). */
const LOST_WHY = /^machine-lost: (.+) went offline$/;
/** Why a session is asleep on a computer its person stopped, by name (repo's link-actor.ts stoppedWhy). */
const STOPPED_WHY = /^(.+) was stopped by its person$/;

/**
 * How long an agent waits for its computer, from when it went offline, before anything that wakes it
 * starts it somewhere else: most of these gaps are a closed lid or a dropped network, and a move begins a new
 * conversation (githost#237, product-head). A person's start that names another place doesn't wait.
 */
const LOST_WAIT_MS = 15 * 60_000;

/**
 * When `lost`, asleep on a computer that's offline, may be moved: counted from when the computer left, which is what its
 * page says, and not from when githost gave the session up some minutes later (githost#926).
 */
const movesAt = (lost: Pick<Stands, "offlineAt" | "since">): number =>
  (lost.offlineAt ?? lost.since) + LOST_WAIT_MS;

/** The computer a session is asleep on for being offline, lost or stopped by its person, by name. */
function goneComputer(
  session: Pick<Stands, "wakeRefused">,
): string | undefined {
  const why = session.wakeRefused ?? "";
  return (LOST_WHY.exec(why) ?? STOPPED_WHY.exec(why))?.[1];
}

type Sleeps = Pick<Stands, "state" | "runner" | "wakeRefused">;

/**
 * `live`, when it's asleep because its computer went offline (repo's link-actor.ts lostWhy), on a computer
 * githost runs and not someone's own machine; else undefined. Whether that computer is still gone is
 * its queue's to say (shortOf), since one that came back leaves the words in place.
 */
function lostAsleep<S extends Sleeps>(live: S | undefined): S | undefined {
  return live !== undefined &&
    live.state === "asleep" &&
    !Machine.onMachine(live.runner) &&
    LOST_WHY.test(live.wakeRefused ?? "")
    ? live
    : undefined;
}

/**
 * `live`, when lostAsleep has it or when its person stopped githost-runner on its computer (link-actor.ts
 * stoppedWhy). Nothing moves the second by itself, since its person meant it to stop there: only a start that
 * says where else (githost#237).
 */
function goneAsleep<S extends Sleeps>(live: S | undefined): S | undefined {
  return live !== undefined &&
    live.state === "asleep" &&
    !Machine.onMachine(live.runner) &&
    goneComputer(live) !== undefined
    ? live
    : undefined;
}

/**
 * Asleep on a person's own machine: its window went quiet, which may be its plugin gone or only a
 * window between turns, still taking deliveries. One rule reads it (githost#725): windows settle among
 * themselves, and nothing nobody pressed for takes one over. So another window of the agent's at work
 * (a person's start, or a left window's `come_back`) takes over from it, and its own person typing there
 * takes it back (#315); a goal set or an assignment leaves it be and is heard there.
 */
const asleepOnMachine = (session: Pick<Stands, "state" | "runner">): boolean =>
  session.state === "asleep" && Machine.onMachine(session.runner);

/** Whether a start that names `runner`, or nowhere, leaves a session where it is. */
const startsHere = (
  live: Pick<Stands, "runner" | "place">,
  runner: string | null,
): boolean =>
  runner === null ||
  runner === live.runner ||
  (runner === Runner.CONTAINER_RUNNER && live.place === "githost") ||
  (runner === Runner.CODESPACES_RUNNER && live.place === "codespace");

/**
 * Whether a start asks for something a sleeping session's wake can't change about what it runs as. Naming what it has
 * asks for nothing: the Start form sends the model chosen for the agent, touched or not.
 */
function asksAnother(
  live: Pick<Stands, "guide" | "model" | "effort">,
  body: Session.StartBody,
): boolean {
  const { role } = body;
  const sameRole =
    role === undefined ||
    (role === null
      ? live.guide === null
      : live.guide?.role === role.role && live.guide.program === role.program);
  return (
    !sameRole ||
    (typeof body.model === "string" && body.model !== live.model) ||
    (typeof body.effort === "string" && body.effort !== live.effort) ||
    body.repos !== undefined ||
    body.size !== undefined ||
    body.image !== undefined ||
    body.remoteControl !== undefined
  );
}

const refuses = (why: Refusal): Refused => ({ does: "refuses", why });

/**
 * What a start somebody made themselves does that no other start does. `begunByMessage` and `takenOver` read the
 * agent's rows, so each is asked only where it decides.
 */
function byHand<S extends Stands>(
  live: S | undefined,
  body: Session.StartBody,
  is: {
    /** A message to an agent that had never run began it, and it's still on that. */
    readonly begunByMessage: (live: S) => boolean;
    /** Somebody else has taken the agent over since it began. */
    readonly takenOver: (live: S) => boolean;
  },
): ByHand<S> | undefined {
  if (live === undefined) return undefined;
  // Written to and then started, nothing has run yet: this start takes that one's place, with what it asks.
  // The message waits in the agent's Inbox, so the new session reads it too.
  if (!body.fresh && is.begunByMessage(live))
    return live.state === "starting"
      ? { does: "replaces", live }
      : refuses("begun-by-message");
  if (Machine.onMachine(live.runner)) return undefined;
  // Taken over while it slept: it begins afresh where it is, with what this start says (renewTakenOver).
  if (
    live.state === "asleep" &&
    goneAsleep(live) === undefined &&
    is.takenOver(live)
  )
    return { does: "begins-afresh", live, asleep: true };
  // Its model isn't there, and this start names another: woken, or up as it is (githost#915), it would ask for the
  // same one again.
  if (
    typeof body.model === "string" &&
    ((Session.stoppedAsleep(live) && live.stopCause === "no-model") ||
      live.failedTurn?.cause === "no-model")
  )
    return { does: "begins-afresh", live, asleep: live.state === "asleep" };
  return undefined;
}

/** What any start does, once whoever makes it may, and the agent has a budget to run on (requireRunnable). */
function decide<S extends Stands>(
  live: S | undefined,
  body: Session.StartBody,
  now: number,
  /** Its budget was spent, and whoever starts it has just given it more (budget/starts). */
  funded = false,
): Decision<S> | AsksComputer<S> {
  if (body.fresh) {
    // Any live session, one still starting too: one whose runner never answered is renewed, not
    // left stuck (a plain start over it is busy). Its queue ends its start in the fresh job's place.
    if (live === undefined) return refuses("no-session");
    if (Machine.onMachine(live.runner)) return refuses("on-machine");
    // Restarted: it ends, and goes on with the same conversation. Not one that hasn't begun any.
    return {
      does: "renews",
      live,
      resumes: body.resume && live.nativeId !== null,
      stays: false,
    };
  }
  if (live === undefined || asleepOnMachine(live))
    return { does: "starts", over: live };
  // Asleep only for want of budget, and funded since (requireRunnable refused it otherwise): it's
  // woken where it stopped, with its memory, rather than refused as busy (githost#126).
  // Asleep only for want of a Claude secret or sign-in that works: the same, once its owner keeps one
  // it can use. Until then the pick refuses, saying which to choose.
  // Stopped by anything else, such as a turn Claude refused or a Claude Code that kept crashing: the same, as its
  // page's Wake does (githost#240, #821). Its computer gone, or its codespace and the start names somewhere else,
  // what's below decides where it goes.
  if (
    Session.waitsOnBudget(live) ||
    Session.waitsOnKey(live) ||
    // One that spent its budget and fell asleep was stopped by that too, though no wake has been refused yet to say so.
    ((Session.stoppedAsleep(live) ||
      (funded && live.state === "asleep" && live.waitsUntil === null)) &&
      goneAsleep(live) === undefined &&
      (live.place !== "codespace" || startsHere(live, body.runner)))
  ) {
    if (!startsHere(live, body.runner)) return refuses("stays-where-it-is");
    // A wake can't change what it runs as, so it's restarted as the start asks, with its conversation (githost#1185).
    return asksAnother(live, body)
      ? { does: "renews", live, resumes: live.nativeId !== null, stays: true }
      : { does: "goes-on", live };
  }
  // It leaves a codespace its person stopped, as it leaves a computer that's gone: the pick refuses any other.
  const otherwise: Decision<S> =
    live.state === "asleep" &&
    live.place === "codespace" &&
    body.runner !== null
      ? { does: "leaves-codespace", live }
      : refuses("busy");
  // Named nowhere else, it waits for its computer first, as anything else that wakes it does.
  const waits = body.runner === null && body.wait !== false;
  // Stopped by its person, it waits there however long that is, unless a start says where else, or not to wait.
  const gone = waits ? lostAsleep(live) : goneAsleep(live);
  if (gone === undefined) return otherwise;
  return {
    does: "asks-computer",
    live,
    offline:
      waits && now < movesAt(live)
        ? // Something new to do can't be held with it, so that's refused, saying how to have it now.
          body.goal !== null || body.message !== null
          ? { does: "refuses-to-wait", live }
          : { does: "waits", live }
        : { does: "moves", live },
    online: otherwise,
  };
}

/** What a start goes ahead with, still as decided: `over`, a window it takes over from; `leaves`, one it moves off. */
interface GoesAhead<S> {
  readonly does: "goes-ahead";
  readonly over: S | undefined;
  readonly leaves: S | undefined;
}

/** Whether `live`, the agent's session now, is still what was decided about, or a start would do something else to it. */
function lookAgain<S extends Pick<Stands, "id" | "state" | "runner">>(
  was: {
    /** The one it renews. */
    readonly renewed: S | undefined;
    /** The one it moves off, a computer or a codespace. */
    readonly movesFrom: S | undefined;
    /** The one a message began, whose place it takes, by its id. */
    readonly first: string | undefined;
    /** It renews it only while it sleeps. */
    readonly asleep: boolean;
  },
  live: S | undefined,
): GoesAhead<S> | Refused {
  // Come up meanwhile, it may have the message already: nobody asked to renew one that's at work.
  // Nor is one that another start put in its place.
  if (was.first !== undefined) {
    if (live?.id !== was.first) return refuses("busy");
    if (live.state !== "starting") return refuses("begun-by-message");
  }
  const over = live !== undefined && asleepOnMachine(live) ? live : undefined;
  const leaves =
    live !== undefined &&
    was.movesFrom !== undefined &&
    live.id === was.movesFrom.id &&
    live.state === "asleep" &&
    live.runner === was.movesFrom.runner
      ? live
      : undefined;
  const same =
    was.renewed === undefined
      ? live === (over ?? leaves)
      : live?.id === was.renewed.id;
  if (!same || (was.asleep && live?.state !== "asleep")) return refuses("busy");
  return { does: "goes-ahead", over, leaves };
}

export type { AsksComputer, ByHand, Decision, GoesAhead, Refusal, Refused };
export {
  LOST_WAIT_MS,
  LOST_WHY,
  STOPPED_WHY,
  asleepOnMachine,
  byHand,
  decide,
  goneAsleep,
  goneComputer,
  lookAgain,
  lostAsleep,
  movesAt,
  startsHere,
};
