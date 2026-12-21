// A program's start (githost/program#191): its steps run from its person's Account, on that object's own
// queue, after the press's request has gone. So nothing here carries the person's seal: auth's own claim,
// S(auth, "program") acting for them, asks on their behalf. Each route that takes it names it in its table,
// and judges the person by their account as it stands now: what they couldn't do by hand, it can't either.
import * as Audit from "@githost/lib/audit";
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isAgentId } from "@githost/directory/read";
import type { Action } from "./actions.ts";
import {
  can,
  canNow,
  type Answer as CanAnswer,
  type Params as CanParams,
} from "./can.ts";
import type * as Repo from "./repo.ts";

/** The person whose program's start is asking; undefined for any other caller. */
function programPerson(opened: OpenedClaims | undefined): number | undefined {
  if (
    opened?.iss !== "auth" ||
    opened.claims.kind !== "service" ||
    opened.claims.purpose !== "program"
  )
    return undefined;
  const { acting } = opened.claims;
  if (acting.kind !== "for" || isAgentId(acting.id))
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message: "A program's start acts for the person who pressed it",
    });
  return acting.id;
}

/**
 * The press's act, which each step's audit entry joins, from the body's `cause`: refused unless it's by the
 * person the claim acts for, so an entry never names somebody else.
 */
function programCause(cause: unknown, person: number): Audit.Cause {
  const read = Audit.parseCause(cause);
  if (read === null || read.by?.id !== person)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "cause must be the press's act, by the person it acts for",
    });
  // Never as a site administrator: a start does only what its person may.
  return { ...read, admin: false };
}

/** can(), for a route a program's start may call too: its person as they stand now, else the caller. */
function canOrProgram(
  access: Repo.ContextAccess,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  const { claims, iss } = access;
  const person =
    claims === undefined || iss === undefined
      ? undefined
      : programPerson({ claims, iss });
  return person === undefined
    ? can(access, action, params)
    : canNow(access, { accountId: person, ownerId: null }, action, params);
}

export { canOrProgram, programCause, programPerson };
