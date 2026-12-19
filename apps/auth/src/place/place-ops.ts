// Where an owner's agents run, read and chosen at the owner's object. The start reads it in
// runner-ops.ts pickRunner.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as Place from "./place.ts";
import * as PlaceSql from "./place-sql.ts";

/** Most characters of a runner's id. */
const MAX_RUNNER_ID = 64;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** PUT /places/:agentId's body: {place, runner}, or null to take the choice back. */
function parseChoice(body: unknown): Place.Choice | null {
  if (body === null) return null;
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object or null");
  const { place, runner } = body;
  if (!Place.is(place))
    throw invalid("place: one of " + Place.PLACES.join(", "));
  if (
    runner !== null &&
    (typeof runner !== "string" ||
      runner === "" ||
      runner.length > MAX_RUNNER_ID)
  )
    throw invalid("runner: null or a runner's id");
  if (runner !== null && place === "githost")
    throw invalid("runner: an agent on githost runs on no computer");
  return { place, runner };
}

/** One of this owner's agents, made and not revoked; 404 otherwise. */
function requireOwned(context: Account.Context, agentId: number): void {
  const agent = AgentsSql.selectOwned(context.sql, agentId);
  if (agent === undefined || !agent.made || agent.revokedAt !== null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
}

function viewOf(context: Account.Context, agentId: number): Place.View {
  return {
    chosen: PlaceSql.select(context.sql, agentId) ?? null,
    holds: Place.holds(PlaceSql.selectUp(context.sql, agentId)),
  };
}

/** GET /places/:agentId: what's chosen for an agent, and what holds for it. The owner's members (1 call). */
async function getPlace(
  access: Account.ContextAccess,
  agentId: number,
): Promise<Place.View> {
  await RunnerOps.requireRole(access, "member");
  requireOwned(access.context, agentId);
  return viewOf(access.context, agentId);
}

/**
 * PUT /places/:agentId: choose where an agent runs. A person's to say, as a computer is (RunnerOps): it
 * decides whose machine the work is on and whose money it spends. Read at each start, so a session that
 * runs stays where it is.
 */
async function setPlace(
  access: Account.ContextAccess,
  agentId: number,
  choice: Place.Choice | null,
  now: number,
): Promise<Place.View> {
  const by = await RunnerOps.requireRole(access, "owner");
  const { context } = access;
  requireOwned(context, agentId);
  if (choice !== null && choice.runner !== null)
    RunnerOps.requireComputer(context, choice.runner);
  context.storage.transactionSync(() =>
    PlaceSql.set(context.sql, agentId, choice, { id: by, at: now }),
  );
  return viewOf(context, agentId);
}

export { getPlace as get, parseChoice, setPlace as set };
