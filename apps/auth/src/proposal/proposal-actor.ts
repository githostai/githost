// The proposal aspect's queued work: the steps of a program's start, once its person pressed it.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as ProposalSteps from "./proposal-steps.ts";

type ProposalMessage = ProposalSteps.Message;

const proposalPolicies: Queue.Policies<ProposalMessage> = {
  "proposal/step": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A press answers once the plan is kept, and what it makes follows from here, whoever is still on the page: lost, a start would read as going on for ever. Ordered, since each step needs what the one before it made. The proposal's row holds how far it got; the receiver never throws, and queues its own successor until the start is done or stopped with its reason.",
    cost: ProposalSteps.STEP_COST,
    rows: { read: 40, written: 20 },
  },
};

async function receiveProposalMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: ProposalMessage,
): Promise<void> {
  await ProposalSteps.step(access.context, message);
}

export type { ProposalMessage as Message };
export { proposalPolicies as policies, receiveProposalMessage as receive };
