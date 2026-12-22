// The stop aspect's queued work, all of it for stopping an agent with everyone under it: the top's
// walk (stop/step), what an agent under it tells the top (stop/told), and an agent going on once it's
// started again (stop/resume).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as StopWalkOps from "./stop-walk-ops.ts";

/** Ask the next agents that are due, at the top. */
interface StopStepMessage {
  readonly type: "stop/step";
}

/** Tell the top how this agent stands, or of an agent it made. */
interface StopToldMessage extends StopWalkOps.Told {
  readonly type: "stop/told";
}

/** Started again: the session its stop ended goes on, or its Inbox judges what waited. */
interface StopResumeMessage {
  readonly type: "stop/resume";
  readonly root: number;
  /** The session its stop ended at work; null when it wasn't working. */
  readonly session: string | null;
  /** Failures before it. */
  readonly attempt: number;
}

type StopMessage = StopStepMessage | StopToldMessage | StopResumeMessage;

const stopPolicies: Queue.Policies<StopMessage> = {
  "stop/step": {
    kind: "must-not-be-lost",
    ifStuck: "running",
    why: "An agent the walk hasn't asked goes on working and spending after someone stopped everyone, or stays stopped after they were started again: nothing else carries the walk. Queued because a tree is too wide for a request, and an agent that doesn't answer is asked again with backoff. The receiver never throws, and queues its own successor while any agent waits.",
    cost: StopWalkOps.STEP_COST,
    // Each of the agents it asks may name a page of those it made, a row and two index entries each.
    rows: { read: 2400, written: 1900 },
  },
  "stop/told": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The top says who is still stopping from what each agent told it, so one lost would show an agent as stopping for good; and an agent whose making was under way would go on under a stopped maker. The receiver never throws: a failure queues its own successor with backoff, and one refused for good is let go.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "stop/resume": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "An agent that was working would stay quiet after it was started again, with nobody told. Queued so starting them again waits on no agent's start, and because its old session may still be ending. The receiver never throws: a failure queues its own successor with backoff, and after the last the top is told why.",
    // A start on someone's behalf, as a message after a cancel makes (POST /session/wake-check), and
    // the top told of a refusal.
    cost: 16,
    rows: { read: 60, written: 40 },
  },
};

async function receiveStopMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: StopMessage,
): Promise<void> {
  switch (message.type) {
    case "stop/step":
      return await StopWalkOps.step(access.context);
    case "stop/told": {
      const { type: _type, ...told } = message;
      return await StopWalkOps.tell(access.context, told);
    }
    case "stop/resume":
      return await StopWalkOps.resume(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { StopMessage as Message };
export { stopPolicies as policies, receiveStopMessage as receive };
