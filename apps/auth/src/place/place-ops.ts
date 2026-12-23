// Where an owner's agents run, read and chosen at the owner's object. The start reads it in
// runner-ops.ts pickRunner.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CodespaceOps from "../codespace/codespace-ops.ts";
import type * as Runner from "../runner/runner.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as InCodespaces from "./in-codespaces.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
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
  if (runner !== null && place === "codespaces")
    throw invalid(
      'runner: "codespaces" is any of them; for one, use "computer" and its id',
    );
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

/** What's chosen, and where the next start goes, which takes where the agent last ran (its own record, 1). */
async function viewOf(
  access: Account.ContextAccess,
  agentId: number,
): Promise<Place.View> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["auth"],
    acting: { for: agentId },
    rid: access.rid,
  });
  let ran: Runner.LastRan | null = null;
  try {
    ({ ran } = await SessionClient.getLastRan(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: agentId },
    ));
  } catch (error) {
    // No record of its own yet: it never ran.
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
  const { holds, next } = RunnerOps.nextPlace(context, agentId, ran, null);
  return {
    chosen: PlaceSql.select(context.sql, agentId) ?? null,
    holds,
    next,
    // Which codespaces they have is their person's alone to read.
    codespaces: CodespaceOps.seesCodespaces(access)
      ? InCodespaces.forAgent(
          RunnerOps.codespacesOf(context),
          ran?.runner ?? null,
          true,
        )
      : null,
  };
}

/** GET /places/:agentId: what's chosen for an agent, what holds for it, and where its next start goes. The owner's members (2 calls). */
async function getPlace(
  access: Account.ContextAccess,
  agentId: number,
): Promise<Place.View> {
  await RunnerOps.requireRole(access, "member");
  requireOwned(access.context, agentId);
  return await viewOf(access, agentId);
}

/** Whether `by` may have an agent of this owner run there: a computer named is one of its own (RunnerOps). */
function requirePlaceable(
  { context }: Pick<Account.ContextAccess, "context">,
  choice: Place.Choice,
  by: number,
): void {
  if (choice.place === "codespaces" && context.entity.type !== "User")
    throw invalid(
      "place: codespaces are a person's own, and an organization's agents don't run in them",
    );
  if (choice.runner !== null)
    RunnerOps.requirePlaceable(context, choice.runner, by);
}

/** The choice, kept; whoever calls judged `by` and the place first. */
function choose(
  context: Account.Context,
  agentId: number,
  choice: Place.Choice | null,
  by: number,
  now: number,
): void {
  context.storage.transactionSync(() => {
    PlaceSql.set(context.sql, agentId, choice, { id: by, at: now });
    // There may be somewhere for it to run now.
    WaitingStartQueue.look(context.sql);
  });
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
  if (choice !== null) requirePlaceable(access, choice, by);
  choose(context, agentId, choice, by, now);
  return await viewOf(access, agentId);
}

export {
  choose,
  getPlace as get,
  parseChoice,
  requirePlaceable,
  setPlace as set,
};
