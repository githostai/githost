// The question aspect's queued work: what became of an agent's open questions with nobody saying (question-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as QuestionOps from "./question-ops.ts";

/** Withdraw what wasn't taken and end what's over. It reads which as it runs. */
interface QuestionLook {
  readonly type: "question/look";
}

const questionPolicies: Queue.Policies<QuestionLook> = {
  "question/look": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Scheduled for when an answer nobody took is withdrawn, or a question its plugin never ended is over: if this is lost, what was asked and what a person wrote with their answer are kept after both have done their work, and the agent shows as waiting for somebody when it isn't. Whether an answer may be taken never rests on it.",
    cost: 0,
    // Question.MAX_OPEN at most, each written; and its home told once that none waits.
    rows: { read: 120, written: 80 },
  },
};

function receiveQuestionMessage(
  access: Queue.ReceiveAccess<Account.Context>,
): void {
  QuestionOps.lookNow(access.context, Date.now());
}

export type { QuestionLook as Message };
export { questionPolicies as policies, receiveQuestionMessage as receive };
