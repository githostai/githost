// Which issue or pull request here is an agent's goal, told by the agent's account and kept so that a comment there
// reaches it (githost#1131): a person answers whoever they gave the work to, and doesn't know that a goal and an
// assignment are two things. A comment then asks nobody: hearUnnamed (issues-ops.ts) reads the row.
//
// - Only auth tells it, acting for the agent, and only what the agent can read here is kept, as for its spend
//   (spend-ops.ts): a goal's words are somebody's own, and could name a stranger's issue.
// - Who may wake the agent is judged as they comment, never here, and its Inbox asks again whether it may read this
//   repository, so a row left from before either lost their access wakes nobody.
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import type * as Repo from "../repo/repo.ts";
import * as SpendOps from "../spend/spend-ops.ts";
import * as GoalsSql from "./goals-sql.ts";
import type * as Goals from "./goals.ts";

const field = (from: unknown, name: string): unknown =>
  typeof from === "object" && from !== null
    ? Reflect.get(from, name)
    : undefined;

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function parseOn(value: unknown): Goals.On | undefined {
  const number = field(value, "number");
  const setBy = field(value, "setBy");
  const setByPerson = field(value, "setByPerson");
  return isId(number) &&
    isId(setBy) &&
    (setByPerson === null || isId(setByPerson))
    ? { number, setBy, setByPerson }
    : undefined;
}

/** POST /goals's body, or undefined when it isn't one. */
function parseTold(body: unknown): Goals.Told | undefined {
  const ownerId = field(body, "ownerId");
  const chain = field(body, "chain");
  const at = field(body, "at");
  const given = field(body, "goal");
  const goal = given === null ? null : parseOn(given);
  return isId(ownerId) &&
    isId(at) &&
    goal !== undefined &&
    Array.isArray(chain) &&
    chain.length <= MAX_CLAIMS_CHAIN &&
    chain.every(isId)
    ? { ownerId, chain, goal, at }
    : undefined;
}

/** POST /goals: keep what the claim's agent has as its goal here, and say to auth whether it was kept. */
async function tell(
  access: Repo.ContextAccess,
  told: Goals.Told,
): Promise<Goals.Kept> {
  const agentId = SpendOps.agentOf(access);
  const { goal } = told;
  const reads =
    goal !== null &&
    (await SpendOps.readsIssue(access, agentId, {
      issue: { number: goal.number },
      ownerId: told.ownerId,
      chain: told.chain,
    })) !== undefined;
  GoalsSql.put(
    access.context.sql,
    agentId,
    reads ? told : { ...told, goal: null },
  );
  return { accepted: goal === null || reads };
}

export { parseTold, tell };
