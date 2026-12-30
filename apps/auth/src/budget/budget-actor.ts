// The budget aspect's queued work: money on its way to another budget, what a budget that couldn't be
// reached is owed, who's told that one is running low, spent, changed or raised, and closing the days
// gone by.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as Budget from "./budget.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as GatherOps from "./gather-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";

type BudgetMessage =
  | Budget.CloseMessage
  | Budget.GatherMessage
  | Budget.LandMessage
  | Budget.LowMessage
  | Budget.RaisedMessage
  | Budget.SpendMessage
  | Budget.SpentMessage
  | Budget.StartsMessage
  | Budget.TellMessage
  | Budget.ToldMessage;

const budgetPolicies: Queue.Policies<BudgetMessage> = {
  "budget/land": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "Money that left one budget and hasn't reached the other: lost, it's in neither. Queued in the transaction that took it out. Landing is by the entry's id, so a retry counts once. The receiver never throws, and queues itself again until it lands.",
    cost: Budget.MAX_PASSES,
    rows: { read: 20, written: 4 },
  },
  "budget/gather": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "A person said the most a whole team may still spend, and it holds only once this has asked them all: until then they can spend what they could before. Queued because a team is too wide for a request, and money it gives back lands from each agent's own queue. The receiver never throws, and queues its own successor until everyone has given back and heard.",
    cost: GatherOps.STEP_COST,
    // Each of the agents it asks may name a page of those it made, a row and three index entries each, or
    // those of a page that some is still out to, which are asked again.
    rows: { read: 3600, written: 2400 },
  },
  "budget/spend": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "What a call to Claude cost, when the agent's budget wasn't set up as it ended: lost, it was spent by nobody. Each call counts once, by its id. The receiver never throws: a failure queues itself again for two days.",
    cost: Budget.MAX_PASSES,
    rows: { read: 30, written: 11 },
  },
  "budget/low": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Nothing says it again before the money is gone, or, once it's spent, again at all. Queued because it asks each account above in turn, and the spend that found it low makes no call for it. The receiver never throws: a call that fails queues its own successor, and an account that can't be reached is passed over in the end.",
    cost: 3,
    rows: { read: 20, written: 4 },
  },
  "budget/spent": {
    kind: "may-be-dropped",
    why: "The issue's repository hears that the budget was used up, for its hooks: a courtesy, since whoever can fund it is told by budget/low. Queued so a spend answers without waiting on the repository. It throws on a failure, so the queue tries it again.",
    cost: 2,
    rows: { read: 20, written: 4 },
  },
  "budget/raised": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A raise is all that wakes the agents that the spent budget stopped; nothing else tells them. Queued because they may be many: a page at a time, each its own message, of 8 (budget-spend-ops.ts RAISED_PAGE), one call each, after asking how the budget this one spends from stands, when its own was taken away. The receiver never throws: the next page doesn't wait for those that didn't answer, who are asked again, up to an hour apart, until they do or the budget is spent again.",
    cost: 8 + Budget.MAX_PASSES,
    rows: { read: 20, written: 4 },
  },
  "budget/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A fund, set or lowering is told to the agent only by this, and a plugin stopped on its own count goes on only when it hears it. Queued so the act answers without waiting on the agent's Inbox. The receiver never throws: a tell that isn't answered queues itself again, up to an hour apart, until it is.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "budget/starts": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Money given with a start to follow wakes nobody by itself, so where that start is refused or never comes, only this has the agent told. Queued for a minute later; the start it waits for looks for it here. Local SQL only.",
    cost: 0,
    rows: { read: 20, written: 4 },
  },
  "budget/told": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "The only way the owner's listing hears what an agent at rest spent last, or that its budget ran out, and what sends a budget above the spends it couldn't be told of: lost, the mark that one is queued keeps the next from being. The receiver never throws: a budget that can't be read is asked again in five minutes.",
    cost: Budget.MAX_PASSES + BudgetSpendOps.MAX_USED_BUDGETS,
    rows: { read: 40, written: 14 },
  },
  "budget/close": {
    kind: "may-be-dropped",
    why: "Days gone by are closed into an entry each, and the oldest day no spend can still come into is carried, so a wake reads only the days still open. Dropped, the next spend queues it again. Local SQL only.",
    cost: 0,
    // One day's entries of one budget, each read and added to four carried sums: 105 R / 29 W for a day
    // of six (spend.test.ts), about 17 R / 5 W an entry. This holds a day of 100.
    rows: { read: 1_800, written: 520 },
  },
};

async function receiveBudgetMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: BudgetMessage,
): Promise<void> {
  const { context } = access;
  switch (message.type) {
    case "budget/land":
      return await BudgetMoneyOps.receiveLand(context, message);
    case "budget/gather":
      return await GatherOps.step(context);
    case "budget/spend":
      return BudgetSpendOps.receiveSpend(context, message);
    case "budget/low":
      return await BudgetLowOps.tellLow(context, message);
    case "budget/spent":
      return await BudgetLowOps.tellSpent(context, message);
    case "budget/raised":
      return await BudgetSpendOps.tellRaised(context, message);
    case "budget/tell":
      return await BudgetOps.receiveTell(context, message);
    case "budget/starts":
      return BudgetOps.receiveStarts(context, message);
    case "budget/told":
      return await BudgetToldOps.tell(context);
    case "budget/close":
      return BudgetSpendOps.receiveClose(context);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { BudgetMessage as Message };
export { budgetPolicies as policies, receiveBudgetMessage as receive };
