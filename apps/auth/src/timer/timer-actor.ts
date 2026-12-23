// The timer aspect's queued work: looking at an agent's timers when one is due (timer-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as TimerOps from "./timer-ops.ts";

/** Say what's due. It reads which as it runs, so one asked for a timer since deleted says nothing. */
interface TimerLook {
  readonly type: "timer/look";
}

const timerPolicies: Queue.Policies<TimerLook> = {
  "timer/look": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Scheduled for when an agent's own timer is due: Claude Code's went with its process as the agent slept, so if this is lost, what the agent told its person it would do doesn't happen and nobody hears. It makes no call: it queues each timer's message, which has its own tries.",
    cost: 0,
    // Every timer the agent has (50 at most), each said: its row, and its message queued.
    rows: { read: 120, written: 160 },
  },
};

function receiveTimerMessage(
  access: Queue.ReceiveAccess<Account.Context>,
): void {
  TimerOps.look(access.context, Date.now());
}

export type { TimerLook as Message };
export { timerPolicies as policies, receiveTimerMessage as receive };
