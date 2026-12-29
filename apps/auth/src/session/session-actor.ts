// The session aspect's queued work: telling the agent's owner the computer its live session is on
// (session/listed), as that changes, so pick counts it. One message at a time per agent, under
// SessionState's listed mark (session-ops.ts recompact), which
// stays set until the owner has the generation told (session-ops.ts tellListed). And telling the
// agent's own Inbox that its goal or role was set anew (session/line), after the request that set
// it, so the request's calls stay its own. And the stop of a revoked or retired agent's session, to its
// runner (session/stop), and the folder of an ended session asked for there: a retired agent's to reclaim, a live
// one's to save what it left (session/retire).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as Budget from "../budget/budget.ts";
import * as OwedOps from "./owed-ops.ts";
import type * as Session from "./session.ts";
import * as SessionOps from "./session-ops.ts";
import * as TellingOps from "./telling-ops.ts";

/** Tell the owner the computer the agent's live session is on as it stands when this runs; `attempt`: failures before it. */
interface SessionListedMessage {
  readonly type: "session/listed";
  readonly attempt?: number | undefined;
}

/** Tell the agent's home what its runner's moves did since it was last told (session-ops.ts tellMoved). */
interface SessionToldMessage {
  readonly type: "session/told";
}

/** Tell the agent's Inbox its goal or role was set anew; `attempt`: failures before it. */
interface SessionLineMessage {
  readonly type: "session/line";
  readonly line: Session.Line;
  readonly attempt?: number | undefined;
}

/**
 * Tell its runner to stop a session whose agent was revoked or retired, by the login `by` (absent: a
 * cascade's); `attempt`: failures before it.
 */
interface SessionStopMessage {
  readonly type: "session/stop";
  readonly session: string;
  readonly by?: string | undefined;
  readonly attempt?: number | undefined;
}

/**
 * Tell the agent's Inbox its session slept at `at`, or ended (`ended`), or was started again after a
 * stop (`again`); `attempt`: failures before it.
 */
interface SessionAsleepMessage {
  readonly type: "session/asleep";
  readonly session: string;
  readonly at: number;
  readonly again?: true | undefined;
  readonly ended?: true | undefined;
  readonly attempt?: number | undefined;
}

/**
 * Tell the agent's Inbox that another session went on from this one at `at` (githost#742). `since`: that
 * one knows nothing of what this one took in from then on, so it's given again. `to`: that one has this
 * one's conversation, and is asked about what this one took in. `attempt`: failures before it.
 */
interface SessionLeftMessage {
  readonly type: "session/left";
  readonly session: string;
  readonly at: number;
  readonly next: { readonly since: number } | { readonly to: string };
  readonly attempt?: number | undefined;
}

/**
 * Tell the agent's Inbox why a message to it would wait now, as of `at` (githost#200): a key of the
 * causes table, or null when what's sent is taken up. `attempt`: failures before it.
 */
interface SessionWaitsMessage {
  readonly type: "session/waits";
  readonly waits: string | null;
  /** The person's machine it's held on, for what holds it on them. */
  readonly on?: { readonly machine: string; readonly personId: number };
  readonly at: number;
  readonly attempt?: number | undefined;
}

/** Copy whether someone has stopped the agent into the directory (githost#200). `attempt`: failures before it. */
interface SessionStopMarkMessage {
  readonly type: "session/stop-mark";
  readonly stopped: boolean;
  readonly at: number;
  readonly attempt?: number | undefined;
}

/** Wake a session that slept on its owner's Claude limit, now that it's reset; `attempt`: failures before it. */
interface SessionWaitedMessage {
  readonly type: "session/waited";
  readonly session: string;
  readonly attempt?: number | undefined;
}

/** Something woke a session asleep on a computer that's offline: it has waited long enough for it, and may move. */
interface SessionMoveMessage {
  readonly type: "session/move";
  readonly session: string;
}

/** The try githost was going to make at `at` to wake a session, refused before, may not have come: say so. */
interface SessionStillRefusedMessage {
  readonly type: "session/still-refused";
  readonly session: string;
  readonly at: number;
}

/**
 * Wake a session its machine stopped under, in the middle of its turn, to carry on, unless something
 * holds the agent; `how`: what its runner said; `attempt`: failures before it.
 */
interface SessionCutMessage {
  readonly type: "session/cut";
  readonly session: string;
  readonly how: string;
  readonly attempt?: number | undefined;
}

/** Wake a session to look at its goal again, at the time its rest asked for; `attempt`: failures before it. */
interface SessionRestedMessage {
  readonly type: "session/rested";
  readonly session: string;
  /** The rest's own lookAt, so one asked for before a newer rest wakes nothing. */
  readonly wakeAt: number;
  readonly attempt?: number | undefined;
}

/**
 * Ask the runner of an ended session for its agent's folder there: a retired agent's is reclaimed once its work is kept,
 * and what a live one left there as it went on somewhere else is saved (githost#780); `attempt`: failures before it.
 */
interface SessionRetireMessage {
  readonly type: "session/retire";
  readonly session: string;
  readonly by?: string | undefined;
  /** Asks nothing: the hour its work had to be saved in is up (SessionOps.askFolder). */
  readonly over?: boolean | undefined;
  /** Asked again after a try that couldn't save it all (askSaved). */
  readonly again?: boolean | undefined;
  readonly attempt?: number | undefined;
}

/**
 * Prepare a start or recast: read its role's guide, then queue a start's job on its runner
 * (SessionPrepare holds what's left); `attempt`: failures before it.
 */
interface SessionPrepareMessage {
  readonly type: "session/prepare";
  readonly session: string;
  readonly attempt?: number | undefined;
}

/**
 * Look again at a session marked unheard at `at`: still so, whoever answers for it hears; `attempt`:
 * failures before it.
 */
interface SessionUnheardMessage {
  readonly type: "session/unheard";
  readonly session: string;
  readonly at: number;
  readonly attempt?: number | undefined;
}

/**
 * Tell `to` how what they have to put right about the agent stands (owed-ops.ts); `attempt`: failures before it.
 */
interface SessionOwedMessage {
  readonly type: "session/owed";
  readonly to: number;
  readonly attempt?: number | undefined;
}

/** Say again a line about the agent that didn't arrive (TellingOps.tellAboutAgain). */
interface SessionAboutMessage {
  readonly type: "session/about";
  readonly about: Session.About;
}

/**
 * Look at the agent's Remote Control link: the down one that began at `since`, once it has lasted, or,
 * null, whether the one its person was told of is over (SessionOps.tellLink). `attempt`: failures before it.
 */
interface SessionLinkMessage {
  readonly type: "session/link";
  readonly since: number | null;
  readonly attempt?: number | undefined;
}

/**
 * Look at a session that nothing took for while it was still coming up, or that was woken for something
 * (SessionOps.lookAfterWake), once it's had COMING_UP_MS (SessionOps.lookUnheard). `wake`: when what waits for it was said to, or null for a turn its plugin
 * never reported.
 */
interface SessionComingUpMessage {
  readonly type: "session/coming-up";
  readonly session: string;
  readonly wake: number | null;
}

/**
 * Tell its home a session is between turns once that has lasted, so lists say it's resting
 * (SessionOps.tellResting). One waits for a session at most: when it's due is read from the session.
 */
interface SessionRestingMessage {
  readonly type: "session/resting";
  readonly session: string;
}

type SessionMessage =
  | SessionRestingMessage
  | SessionPrepareMessage
  | SessionUnheardMessage
  | SessionOwedMessage
  | SessionLinkMessage
  | SessionComingUpMessage
  | SessionListedMessage
  | SessionToldMessage
  | SessionLineMessage
  | SessionAboutMessage
  | SessionAsleepMessage
  | SessionLeftMessage
  | SessionWaitsMessage
  | SessionStopMarkMessage
  | SessionStopMessage
  | SessionWaitedMessage
  | SessionMoveMessage
  | SessionStillRefusedMessage
  | SessionCutMessage
  | SessionRestedMessage
  | SessionRetireMessage;

/** A wake from the queue (wakeFromQueue): the budget it spends from, asked and passed on, and the wake. */
const WAKE_COST = Budget.MAX_PASSES + 1;

/** What a start asks once its guide is read, as session/prepare lists it. */
const START_COST = 1 + 3 + 2 + 2 + 1 + 1;

const sessionPolicies: Queue.Policies<SessionMessage> = {
  "session/resting": {
    kind: "may-be-dropped",
    why: "Ensured for most of a minute after a turn ends, one a session at most, to tell the agent's home it's between turns. Dropped, its lists go on saying Working until the session sleeps or ends: wrong for a while, and nothing stranded. Its own page says it regardless, from the session. It reads when the rest began from the session, waits again if that hasn't lasted, and changes nothing when a turn or a state change came between.",
    cost: 0,
    // The agent's state and open session read; the mark and the home's stream record written.
    rows: { read: 8, written: 4 },
  },
  "session/unheard": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "An agent that runs but takes none of its messages looks at work on every page, and only this tells anyone otherwise: lost, it can sit so for good. Scheduled for a while after the mark, so a session that was only slow to listen says nothing. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. What it owes is kept once for the mark, so a repeat says nothing more.",
    cost: 1,
    // The session and its stop are read again once whoever hears of it is known, then what they're owed: 9, for an
    // agent stopped before. Its role's guide is read with its session each time (3), a line owed for an earlier mark
    // reads the session once more (1), and work waiting in its queue is looked through for the same message (2).
    rows: { read: 15, written: 4 },
  },
  "session/owed": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "An agent that can't go on is one account's to put right, and this line is all that tells them; lost once it's over, it asks for good for what nobody has to do. Ensured in the step that writes what it's about, so a restart between them loses nothing. The receiver never throws: it says how things stand as it runs, so a try again can't bring old news; a send that may pass later queues its own successor with backoff, and one refused for good is logged and let go. Its event is when it went wrong, so a repeat lands once.",
    cost: 3,
    rows: { read: 14, written: 6 },
  },
  "session/about": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A line about the agent that its Inbox or its people's didn't take when it was said, such as that it stopped because its repository was deleted. Nothing else says it, so lost, nobody hears. The receiver never throws: a send that may pass later queues its own successor with backoff, for an hour, after which it's old news; one refused for good is logged and let go. Its event is when it was said, so a repeat lands once.",
    cost: 1,
    // The message itself, or its successor queued.
    rows: { read: 5, written: 5 },
  },
  "session/link": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A person who works with an agent in the Claude app can't see that its link is down until they try it, and only this tells them. Lost, they aren't told; or, once told, the line stays when the link is back. Scheduled for a while after the link went down, so one that comes back by itself says nothing. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. Its event is the link's own time, so a repeat lands once.",
    cost: 1,
    // The open session, the agent's state and stop read; the told mark, or a successor, written.
    rows: { read: 6, written: 4 },
  },
  "session/coming-up": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Nothing took what was sent to a session that had only just come up, and it's looked at once it has had a minute. For a turn its plugin never reported, or the last message sent to it, nothing else may look again: lost, an agent whose plugin never reaches githost looks at work on every page. It reads the session as it stands and marks it only if nothing has taken for it since, so a repeat changes nothing.",
    // Whether its computer is offline.
    cost: 1,
    // The open session and the agent's state read; the mark, its home's record and session/unheard written.
    rows: { read: 26, written: 10 },
  },
  "session/prepare": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A start answers once its session is recorded, and only this reads its guide and queues its runner's job: if it's lost, the session stays starting for good and the agent never runs. Queued because a program's engine may take minutes to read a guide, longer than a request should wait, and so a failed read or enqueue is tried again with backoff. The receiver never throws: a try that may pass later queues its own successor, and one refused for good, or still failing after ten minutes, ends the start as failed, so none is left starting.",
    // A role's guide read (2), then what follows it. For a start (START_COST): what its maker runs on (1), the repository
    // chosen where it named none (3), its devcontainer (2), its wiki (2) and its job (1), and its stop where it ended
    // meanwhile (1). For a role changed as the agent sleeps, its wake.
    cost: 2 + Math.max(START_COST, WAKE_COST),
    rows: { read: 30, written: 7 },
  },
  "session/listed": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Pick counts the agent on the computer it was last told, and nothing else tells it if this is lost: an agent whose last change was its end would count there for good. So the mark stays set until the owner has the generation told. Queued because a failed push is tried again with backoff. The receiver never throws: a failed or overtaken push queues its own successor.",
    cost: 1,
    rows: { read: 40, written: 10 },
  },
  "session/told": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Ensured with a runner's move, one at a time per agent, to tell its home's lists, REST's run and Home what the move did. Lost, they'd say what the agent last did before it until its next change: a session that ended would show as working. It carries nothing, since the moved sessions are marked untold on their rows and the next telling of any kind (this, or a change that tells in place) tells them, each end once; so a repeat tells nothing new. The receiver writes in one transaction and never calls out or throws.",
    cost: 0,
    // The open session, the untold ends, the state row, what stops it, and the home's stream record:
    // measured at 18 and 3 (5 with the delivery queued), and 24 and 7 telling an end and a start
    // (session.test, "what a move writes"). An end also tells the budget above it (budget/told, and
    // the ledger's due) and, after a stop, the stop's roots: 9 written, measured by the system suite
    // (deploy 46's run). That work was the move request's before the pass took it.
    // One more read looks for a step the agent asked about and went on without (githost#918), and one for a
    // question of its own that can still be answered late (githost#1004).
    // Once its session is over, whether a message starts it is judged, from a fixed few of its sessions, and its Inbox
    // told (session/waits): 32 read and 13 written at most (session.test, "tells an end within its rows").
    rows: { read: 36, written: 13 },
  },
  "session/line": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The line is how a running agent hears its goal or role changed, and how an asleep one's Inbox may wake it; nothing sends it again if this is lost. Queued so PUT /session/goal and /session/role make no call for it, and so a failed send is tried again with backoff. The receiver never throws: a send that may pass later (a 5xx, 408, 429, or no answer) queues its own successor; one refused for good is logged and let go. Its event id makes a repeat land once.",
    cost: 1,
    // The message itself, or its successor queued: the line goes to the agent's Inbox.
    rows: { read: 5, written: 5 },
  },
  "session/asleep": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued with a session's move to asleep or to its end, or with the end of a stop that held it asleep: only this tells the agent's Inbox that the take its plugin held is dead, so the Inbox judges what waits and asks for a wake. Lost, a message handed to that take waits for good and nothing wakes the agent (githost#279). The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. The Inbox takes a repeat as one.",
    cost: 1,
    // The message itself, or its successor queued, and the look at who wrote to it (goal/over): 2 read, 2 written.
    rows: { read: 8, written: 7 },
  },
  "session/left": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued with a start that goes on from another session (githost#742): only this tells the agent's Inbox what that one took in and this one can't know of. Lost, what the agent was asked on a computer that went offline is never said to it again. Queued the other way round when that start failed and the session goes on after all: lost, the Inbox refuses the session at work, and nothing sent to the agent reaches it (githost#1018). The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. The Inbox takes a repeat as one.",
    cost: 1,
    // The message itself, or its successor queued; tried again, the sessions it's about too.
    rows: { read: 20, written: 5 },
  },
  "session/waits": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued when why a message to the agent would wait changes (recompact, githost#200): only this tells its Inbox, which says it to whoever writes to the agent. Lost, writers are told a stale reason until the next change. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good is logged and let go. The Inbox keeps the newest by `at`, so a late repeat changes nothing.",
    cost: 1,
    // The message itself, or its successor queued.
    rows: { read: 5, written: 5 },
  },
  "session/stop-mark": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued when someone stops the agent or starts it again (recompact, githost#200): only this copies it into the directory, which a comment that mentions the agent reads to say it won't be read yet. Lost, commenters are told a stale reason until the next stop or start. The receiver never throws: a write that may pass later queues its own successor with backoff. The directory keeps the newest by `at`, so a late repeat changes nothing.",
    cost: 1,
    // The message itself, or its successor queued.
    rows: { read: 5, written: 5 },
  },
  "session/stop": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "Queued with whatever ends the agent's work, for its session and any that one was renewing (askToStop): it's what makes sure the runner hears, so if this is lost the session may go on working and spending on its computer, cut off from githost. The receiver never throws: a failed send queues its own successor with backoff until the session has ended.",
    // Its runner told; and past its hour, who above it should hear looked up, or its person told.
    cost: 2,
    // Most runs read the session and queue the next look. One that ends an overdue session writes its
    // end and what its home is told.
    rows: { read: 80, written: 40 },
  },
  "session/waited": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Scheduled for when its owner's Claude limit resets: an agent asleep on it is woken only by this, since its Inbox's wakes are held until then. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good ends the wait.",
    cost: WAKE_COST,
    // The session, stop and budget read, and the wake's mark written; or, the budget spent, the wait
    // ended, the hold and what its home is told.
    rows: { read: 45, written: 10 },
  },
  "session/move": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Scheduled for when an agent something woke has waited long enough for its computer: the wake it has is held there until the computer is back, so without this it stays put for as long as that takes. A send that fails throws, and is tried again.",
    cost: 1,
    // Its session read; the wake is sent on.
    rows: { read: 6, written: 0 },
  },
  "session/still-refused": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Scheduled for just after githost's next try at waking an agent, while whoever answers for it is told nothing. Where no try comes (what waited was read, say), nothing else tells them, and its page goes on from an old time. The receiver never throws, and does nothing where a newer try has been said.",
    cost: 0,
    // Its session read; or what it's owed and what its home is told written.
    rows: { read: 20, written: 10 },
  },
  "session/cut": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued as a session its machine stopped under goes to sleep: nothing new waits for it, so nothing else wakes it, and its person sees an agent asleep mid-task. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good is let go.",
    cost: WAKE_COST,
    // Its session, stop, goal and budget read, the wake's mark written, and a successor queued; or the
    // hold, as session/waited's.
    rows: { read: 45, written: 12 },
  },
  "session/rested": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued with the line that asks an agent to look at its goal again (goal/look): asleep, it takes no line, and only this starts it. The receiver never throws: a wake that may pass later queues its own successor with backoff; one refused for good is let go.",
    cost: WAKE_COST,
    // As session/waited's, and its rest read.
    rows: { read: 45, written: 10 },
  },
  "session/retire": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Queued with an agent's retire, or its start somewhere else, for a machine that has a folder of its: nothing else tells its runner, so if this is lost the folder stays there for good, or what it hadn't pushed isn't saved. The receiver never throws: a send that may pass later queues its own successor with backoff; one refused for good (the runner removed, say) is logged and let go.",
    // The job, or what became of the work told to the agent.
    cost: 2,
    rows: { read: 20, written: 4 },
  },
};

async function receiveSessionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: SessionMessage,
): Promise<void> {
  switch (message.type) {
    case "session/resting":
      SessionOps.tellResting(access.context, message, Date.now());
      return;
    case "session/prepare":
      return await SessionOps.tellPrepare(access.context, message);
    case "session/unheard":
      return await SessionOps.tellUnheard(access.context, message);
    case "session/owed":
      return await OwedOps.tell(
        access.context,
        message.to,
        message.attempt ?? 0,
      );
    case "session/about":
      return await TellingOps.tellAboutAgain(access.context, message.about);
    case "session/link":
      return await SessionOps.tellLink(access.context, message);
    case "session/coming-up":
      return await SessionOps.lookUnheard(access.context, message, Date.now());
    case "session/listed":
      return await SessionOps.tellListed(access.context, message.attempt ?? 0);
    case "session/told":
      SessionOps.tellMoved(access.context, Date.now());
      return;
    case "session/line":
      return await TellingOps.tellLine(
        access.context,
        message.line,
        message.attempt ?? 0,
      );
    case "session/asleep":
      return await SessionOps.tellAsleep(access.context, message);
    case "session/left":
      return await SessionOps.tellLeft(access.context, message);
    case "session/waits":
      return await SessionOps.tellWaits(access.context, message);
    case "session/stop-mark":
      return await SessionOps.markStopped(access.context, message);
    case "session/stop":
      return await SessionOps.tellStop(access.context, message);
    case "session/waited":
      return await SessionOps.tellWaited(access.context, message);
    case "session/move":
      return await SessionOps.askMove(access.context, message);
    case "session/still-refused":
      SessionOps.stillRefused(access.context, message);
      return;
    case "session/cut":
      return await SessionOps.tellCut(access.context, message);
    case "session/rested":
      return await SessionOps.tellRested(access.context, message);
    case "session/retire":
      return await SessionOps.tellRetire(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  SessionMessage as Message,
  SessionRestingMessage as RestingMessage,
  SessionPrepareMessage as PrepareMessage,
  SessionListedMessage as ListedMessage,
  SessionToldMessage as ToldMessage,
  SessionLineMessage as LineMessage,
  SessionAsleepMessage as AsleepMessage,
  SessionWaitsMessage as WaitsMessage,
  SessionStopMarkMessage as StopMarkMessage,
  SessionStopMessage as StopMessage,
  SessionUnheardMessage as UnheardMessage,
  SessionLinkMessage as LinkMessage,
  SessionComingUpMessage as ComingUpMessage,
  SessionWaitedMessage as WaitedMessage,
  SessionCutMessage as CutMessage,
  SessionRestedMessage as RestedMessage,
  SessionRetireMessage as RetireMessage,
};
export { sessionPolicies as policies, receiveSessionMessage as receive };
