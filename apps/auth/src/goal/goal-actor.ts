// The goal aspect's queued work: telling a supervisor that the agent says its goal is done, or that
// their call on it was overruled (goal/message), after the request that did it; and telling the repository of the
// issue that's its goal (goal-issue-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as AskerToldOps from "./asker-told-ops.ts";
import type * as Goal from "./goal.ts";
import * as GoalIssueOps from "./goal-issue-ops.ts";
import * as GoalOps from "./goal-ops.ts";
import * as GoalToldOps from "./goal-told-ops.ts";

/** Tell `to` something `from` did about this agent's goal; `attempt`: failures before it. */
interface GoalMessage {
  readonly type: "goal/message";
  /** The message's id in their Inbox: a repeat lands once. */
  readonly id: string;
  readonly to: number;
  readonly from: number;
  readonly at: number;
  readonly text: string;
  /** Its last status, added where who it's for may read that as it's sent (githost#1157). */
  readonly said?: string | undefined;
  /** It comes with what begins their next turn, and begins none. */
  readonly waits?: true | undefined;
  readonly attempt?: number | undefined;
}

/**
 * `to` called this agent's goal: what they'd been told of it by then is read, and what it had written to them on
 * the goal's issue, and done answers what it had asked them there, so all of it leaves what's ready for them.
 * Also sent, with no issue, where it was retired before they could, or they merged what shows it done and may never have
 * opened that issue (githost#1038): only what they'd been told is read.
 */
interface GoalAnswered {
  readonly type: "goal/answered";
  readonly to: number;
  /** Null for a goal that names none. */
  readonly issue: Goal.Issue | null;
  /** When they called it: what's written after that stands. */
  readonly at: number;
  /** They called it not yet, which leaves a question standing. */
  readonly notYet?: true | undefined;
  readonly attempt?: number | undefined;
}

/** Ask the agent to look at its goal again, at the time its rest stops counting. */
interface GoalLook {
  readonly type: "goal/look";
  readonly session: string;
  /** The rest's lookAt, so one queued for a rest since replaced says nothing. */
  readonly at: number;
}

/** The agent may have stopped, and agents wrote to it by name: tell them if it has (asker-told-ops.ts, githost#1198). */
interface GoalOver {
  readonly type: "goal/over";
}

/** Tell `to`, an agent that wrote to this one at `asked`, that it stopped at `at`; `how`, in words that follow its login. */
interface GoalOverTell {
  readonly type: "goal/over-tell";
  readonly to: number;
  readonly asked: number;
  readonly at: number;
  readonly how: string;
  /** As its GoalAsker row has it. */
  readonly waits?: true | undefined;
  readonly attempt?: number | undefined;
}

/** Tell its home the goals it was given before the act `before` and by `until` (null: all by now); `attempt`: failures before it. */
interface GoalTellAgain {
  readonly type: "goal/tell-again";
  readonly before: number | null;
  readonly until: number | null;
  readonly attempt?: number | undefined;
}

type Message =
  | GoalAnswered
  | GoalIssueOps.Message
  | GoalMessage
  | GoalLook
  | GoalOver
  | GoalOverTell
  | GoalTellAgain;

const goalPolicies: Queue.Policies<Message> = {
  "goal/answered": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "That the agent says its goal is done, and a question on the goal's issue, stand until whoever they were put to answers, and calling the goal answers them: lost, they ask for good about work that's over. Queued so the call never waits on, or fails for, their Inbox. Never throws: a try that may pass later queues its own successor. A repeat finds nothing left to settle.",
    cost: 2,
    // Nothing of its own, or its successor queued: the directory names the repository, and the Inbox keeps the question.
    rows: { read: 5, written: 5 },
  },
  "goal/issue": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Only this tells an issue's repository that the issue is the agent's goal: lost, what whoever set the goal answers there never wakes the agent, or goes on waking it for work it has left. Queued so setting a goal waits on no repository, and one waiting takes in the changes after it. It reads the goal as it is when it runs, so a repeat says the same.",
    cost: GoalIssueOps.ISSUE_COST,
    // The goal, its account, its chain and what was told last; then what's told now.
    rows: { read: 20, written: 6 },
  },
  "goal/look": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Scheduled for when an agent's last word to another agent, or a command it left running, stops counting as waiting: nothing else looks at an agent that rested on it, so if this is lost it rests, its goal unmet, until something else happens to wake it. The receiver makes no call: it queues the line and the wake, which have their own tries.",
    cost: 0,
    rows: { read: 20, written: 10 },
  },
  "goal/message": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "An agent that says its goal is done waits on its supervisor, and only this tells them: lost, both wait for good. Queued so the claim and the call make no call for it, and so a failed send is tried again with backoff. The receiver never throws: a send that may pass later queues its own successor; one refused for good is logged and let go. Its id makes a repeat land once.",
    cost: 2,
    // The message itself, or its successor queued: the word goes to its reader's Inbox.
    rows: { read: 5, written: 5 },
  },
  "goal/over": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "An agent that asked another and rests is woken by nothing when that one finishes without answering it, and only this look finds that it has: lost, the asker sleeps on. Scheduled a moment after each turn's end while anyone who asked is kept. It makes no call. Run again, it finds nobody left to tell.",
    cost: 0,
    // Its session, goal, budget and marks, and the askers taken out, each a message of its own.
    rows: { read: 40, written: 35 },
  },
  "goal/over-tell": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Only this tells an agent that the one it asked has stopped: lost, the asker sleeps on with its goal open. One for each, so one that can't be reached holds up no other. The receiver never throws: a failed call queues its own successor. Its message's id makes a repeat land once.",
    cost: 2,
    rows: { read: 5, written: 5 },
  },
  "goal/tell-again": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Search finds an agent's earlier goals in its home's copy, and only this fills one that lacks them, or puts right one from after a moment the account went back to. Queued because an agent may have had more goals than one call carries, and its home may not be reached at once. The receiver never throws: a failed call queues its own successor. A page told twice changes nothing.",
    cost: 1,
    // A page of 50 goals, and what was said and answered on each.
    rows: { read: 2_000, written: 5 },
  },
};

async function receiveGoalMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: Message,
): Promise<void> {
  if (message.type === "goal/tell-again")
    await GoalToldOps.tellAgain(access.context, message);
  else if (message.type === "goal/look")
    GoalOps.lookAgain(access.context, message);
  else if (message.type === "goal/over")
    AskerToldOps.over(access.context, Date.now());
  else if (message.type === "goal/over-tell")
    await AskerToldOps.tell(access.context, message);
  else if (message.type === "goal/issue")
    await GoalIssueOps.tell(access.context);
  else if (message.type === "goal/answered")
    await GoalOps.tellAnswered(access.context, message);
  else await GoalOps.tellMessage(access.context, message);
}

export type {
  GoalAnswered,
  GoalLook,
  GoalMessage,
  GoalOver,
  GoalOverTell,
  GoalTellAgain,
  Message,
};
export { goalPolicies as policies, receiveGoalMessage as receive };
