// Whether an agent may act, read: off its Account's stream (account/standing), and from this Tenant's own
// row. What it may do where is its roles' to say. Anything off its shape is "denied": the event keeps its
// version and the agent is refused, never left with what stood before (fail closed).
import { type Given, isRole } from "@githost/lib/agent-roles";
import { MAX_GRANT_REPOS } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject, isStr } from "../tenant-parse.ts";
import type * as Reach from "./reach.ts";

/** Most characters of a stop's why (auth's Stop.MAX_WHY). */
const MAX_STOP_WHY = 500;

/** An agent's stop from JSON: null for none, undefined when `v` is neither. */
function stopOf(v: unknown): Reach.AgentStop | null | undefined {
  if (v === null) return null;
  if (!(isObject(v) && isInt(v.at) && isStr(v.by) && v.by !== ""))
    return undefined;
  // A why past MAX_STOP_WHY is cut, never the event's refusal: it's words for the page alone.
  return {
    at: v.at,
    by: v.by,
    ...(isStr(v.why) ? { why: v.why.slice(0, MAX_STOP_WHY) } : {}),
    ...(isStr(v.top) && v.top !== "" ? { top: v.top } : {}),
  };
}

const isIdList = (v: unknown): v is readonly number[] =>
  Array.isArray(v) &&
  v.length <= MAX_GRANT_REPOS &&
  v.every((id) => isInt(id) && id > 0);

/** What an agent is given as it's made, from JSON: null for nothing, undefined when `v` is neither. */
function givenOf(v: unknown): Given | null | undefined {
  if (v === null || v === undefined) return null;
  if (!isObject(v) || !isRole(v.role)) return undefined;
  const { repos } = v;
  return repos === "all" || isIdList(repos)
    ? { role: v.role, repos }
    : undefined;
}

/** An `account/standing` event's facts, each off its shape making the agent denied. */
function standingOf(v: Readonly<Record<string, unknown>>): {
  readonly state: Reach.AgentState;
  readonly stopped: Reach.AgentStop | null;
  readonly given: Given | null;
} {
  const stopped = stopOf(v.stopped);
  const given = givenOf(v.given);
  return {
    state:
      (v.state === "live" || v.state === "ended") &&
      stopped !== undefined &&
      given !== undefined
        ? v.state
        : "denied",
    stopped: stopped ?? null,
    given: given ?? null,
  };
}

/** May the agent do nothing but save its work: stopped, revoked, retired or denied. */
function isCutOff(held: {
  readonly state: Reach.AgentState;
  readonly stopped: Reach.AgentStop | null;
}): boolean {
  return held.stopped !== null || held.state !== "live";
}

/**
 * 403 `no-grant`: the agent's home doesn't know that it may act. auth says so of every agent at its
 * construction, so a missing row is refused, never read as leave to act (fail closed). Every Domain that
 * acts for an agent refuses with this one error.
 */
function noStanding(): never {
  throw new HttpError({
    status: 403,
    type: "no-grant",
    message:
      "Whether this agent may act hasn't reached its home yet, so it may do nothing: retry shortly, or ask its owner to stop it and start it again",
  });
}

/** 403: the agent has been revoked or retired, so nothing is done as it. */
function agentEnded(): never {
  throw new HttpError({
    status: 403,
    type: "forbidden",
    code: "agent_ended",
    message: AGENT_ENDED,
  });
}

const AGENT_ENDED =
  "this agent was revoked or retired, so it does nothing more";

export { AGENT_ENDED, agentEnded, isCutOff, noStanding, standingOf };
