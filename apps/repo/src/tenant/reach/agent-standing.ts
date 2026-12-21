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

/**
 * The same from an `account/grant` event, as auth said it until githost#734: for the minutes of the deploy
 * that brings this, while repo is new and auth isn't (githost#369 takes it out). A grant of nothing is an
 * end, and an agent's first gave it its roles: the role that permits no more than it did, so one that wrote
 * issues alone doesn't push. With no grant it's given none, and its owner gives it one.
 */
function standingOfGrant(
  v: Readonly<Record<string, unknown>>,
): ReturnType<typeof standingOf> {
  const { grant } = v;
  if (grant !== null && !(isObject(grant) && isObject(grant.scopes)))
    return standingOf({ ...v, state: undefined });
  const scopes: object = grant === null ? {} : (grant.scopes as object);
  const repos = grant === null ? "all" : grant.repos;
  const nothing =
    grant !== null &&
    Object.keys(scopes).length === 0 &&
    Array.isArray(repos) &&
    repos.length === 0;
  const writes = (name: string): boolean =>
    Reflect.get(scopes, name) === "write";
  return standingOf({
    ...v,
    state: nothing ? "ended" : "live",
    given:
      v.version !== 0 || nothing || grant === null
        ? null
        : {
            role: writes("administration")
              ? "admin"
              : writes("contents")
                ? "write"
                : writes("issues") && writes("pull_requests")
                  ? "triage"
                  : "read",
            repos,
          },
  });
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

export {
  AGENT_ENDED,
  agentEnded,
  isCutOff,
  noStanding,
  standingOf,
  standingOfGrant,
};
