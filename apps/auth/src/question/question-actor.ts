// The question aspect's queued work: what became of an agent's open questions with nobody saying (question-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as QuestionNoticeOps from "./question-notice-ops.ts";
import * as PermissionLineOps from "./permission-line-ops.ts";
import * as PermissionOps from "./permission-ops.ts";
import * as QuestionOps from "./question-ops.ts";
import * as QuestionReplyOps from "./question-reply-ops.ts";

/** Withdraw what wasn't taken and end what's over. It reads which as it runs. */
interface QuestionLook {
  readonly type: "question/look";
}

/** The person who may answer hears that the agent waits for them, or no longer does. */
interface QuestionTell extends QuestionNoticeOps.Tell {
  readonly type: "question/tell";
}

/** The person's Inbox hears how the steps nothing holds stand. */
interface QuestionLine extends PermissionLineOps.Send {
  readonly type: "question/line";
}

type QuestionMessage =
  | QuestionLook
  | QuestionTell
  | QuestionLine
  | QuestionReplyOps.KeepMessage
  | PermissionOps.SaidMessage;

const questionPolicies: Queue.Policies<QuestionMessage> = {
  "question/keep": QuestionReplyOps.keepPolicy,
  "question/said": PermissionOps.saidPolicy,
  "question/look": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Scheduled for when an answer nobody took is withdrawn, or a question its plugin never ended is over: if this is lost, what was asked and what a person wrote with their answer are kept after both have done their work, and the agent shows as waiting for somebody when it isn't. Whether an answer may be taken never rests on it.",
    cost: 0,
    // Question.MAX_OPEN and Permission.MAX_OPEN at most, each written; whoever was told, and whose Inbox has the
    // line; and its home told once that none waits.
    rows: { read: 234, written: 196 },
  },
  "question/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "An agent stands still until its person answers, and this is all that tells somebody who isn't looking; lost once it's over, their list says for good that it waits. Ensured in the step that keeps whom to tell, so a restart between them loses nothing. The receiver never throws: it says how things stand as it runs; a send that may pass later queues its own successor with backoff, and one refused for good is logged and let go. Its event is when it was to be told, so a repeat lands once.",
    cost: 1,
    rows: { read: 10, written: 8 },
  },
  "question/line": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "All that puts a step an agent asked for before its person, and all that takes it away once it's answered; lost, nobody hears of it, or their Home asks for good for something that's over. Ensured in the step that keeps how the line stands, so a restart between them loses nothing. The receiver never throws: it says how the line stands as it runs; a send that may pass later queues its own successor with backoff, and one refused for good is logged and let go. One that says it's over is let go only where there's no such Inbox. Its event is when the line came to stand so, so a repeat lands once.",
    cost: 1,
    rows: { read: 10, written: 8 },
  },
};

async function receiveQuestionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: QuestionMessage,
): Promise<void> {
  switch (message.type) {
    case "question/keep":
      return await QuestionReplyOps.send(access.context, message);
    case "question/said":
      return await PermissionOps.send(access.context, message);
    case "question/look":
      return QuestionOps.lookNow(access.context, Date.now());
    case "question/tell":
      return await QuestionNoticeOps.tell(access.context, message);
    case "question/line":
      return await PermissionLineOps.send(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { QuestionMessage as Message };
export { questionPolicies as policies, receiveQuestionMessage as receive };
