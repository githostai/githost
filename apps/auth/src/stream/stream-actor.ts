// The stream aspect's queued work: delivering the Account stream when a request's own delivery
// left something (a failed call, or more than one batch). One waiting covers every event recorded
// before it runs (stream-ops.ts scheduleDelivery).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as StartOverOps from "./start-over-ops.ts";
import * as StreamOps from "./stream-ops.ts";

/** Deliver what the home Tenant hasn't acked; `attempt` counts the failures before it. */
interface StreamDeliverMessage {
  readonly type: "stream/deliver";
  readonly attempt: number;
}

/** Start the stream over, unless its epoch is past `after`; `attempt` counts the tries before it. */
interface StreamStartOverMessage {
  readonly type: "stream/start-over";
  readonly after: number;
  readonly attempt: number;
}

type StreamMessage = StreamDeliverMessage | StreamStartOverMessage;

const streamPolicies: Queue.Policies<StreamMessage> = {
  "stream/deliver": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The events wait in StreamEvent until acked, and nothing else delivers them if this is lost. Queued because a delivery that failed is retried later, with backoff. The receiver never throws: a failed call queues its own successor.",
    cost: 1,
    rows: { read: 30, written: 9 },
  },
  "stream/start-over": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Until it runs, the home drops what this account says as heard already. Queued because the home may not be reached at once. The receiver never throws: a failed call queues its own successor.",
    cost: 2,
    rows: { read: 120, written: 90 },
  },
};

async function receiveStreamMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: StreamMessage,
): Promise<void> {
  switch (message.type) {
    case "stream/deliver":
      return await StreamOps.deliverQueued(access.context, message.attempt);
    case "stream/start-over":
      return await StartOverOps.startOverQueued(
        access.context,
        message.after,
        message.attempt,
      );
  }
}

export type { StreamMessage as Message };
export { streamPolicies as policies, receiveStreamMessage as receive };
