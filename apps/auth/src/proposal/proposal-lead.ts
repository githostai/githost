// What a program's start asks of the account its repository belongs to (proposal-steps.ts): its lead, made in
// one call with its budget, its access and where it runs. The start runs at the person who pressed it, and the
// owner may be an organization, so it comes on S(auth, "program") acting for them, and they're judged here as
// they stand now: themselves, or an owner of the organization, as POST /agents judges them by hand.
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { reservedAgentName, validAgentName } from "../account/names.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as PlaceOps from "../place/place-ops.ts";
import type * as Proposal from "./proposal.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** The person whose start is asking: the route takes S(auth, "program") alone, always acting for one. */
function presserOf(access: Account.ContextAccess): number {
  const { caller } = access;
  const claims = caller.kind === "claims" ? caller.opened.claims : undefined;
  if (
    claims?.kind !== "service" ||
    claims.purpose !== "program" ||
    claims.acting.kind !== "for"
  )
    throw forbidden("A program's start acts for the person who pressed it");
  return claims.acting.id;
}

/** The press's act, by the person the claim acts for: an entry never names somebody else. */
function pressOf(cause: unknown, person: number): Audit.Cause {
  const read = Audit.parseCause(cause);
  if (read === null || read.by?.id !== person)
    throw invalid("cause: the press's act, by the person it acts for");
  return { ...read, admin: false };
}

/** POST /proposals/lead's body. */
function parseLead(body: unknown, person: number): Proposal.LeadBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, budget, repoId, since } = body;
  if (
    typeof name !== "string" ||
    !validAgentName(name) ||
    reservedAgentName(name)
  )
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (!BudgetOps.isAmount(budget)) throw invalid("budget: " + BudgetOps.AMOUNT);
  if (!AccountOps.isId(repoId)) throw invalid("repoId: an id");
  if (!AccountOps.isId(since))
    throw invalid("since: when it was first asked, in epoch ms");
  if (body["place"] === undefined)
    throw invalid("place: where the lead runs, or null");
  const place = PlaceOps.parseChoice(body["place"]);
  return {
    name,
    budget,
    repoId,
    place,
    since,
    cause: pressOf(body["cause"], person),
  };
}

/** Themselves, or an owner of the organization (its Tenant says, 1). */
async function requireOwning(
  access: Account.ContextAccess,
  person: number,
): Promise<void> {
  const { entity } = access.context;
  if (entity.type === "User" && entity.accountId === person) return;
  if (entity.type === "Organization") {
    const { owners } = await AccountOps.orgStandingsOf(
      access,
      entity.accountId,
      [person],
    );
    if (owners.has(person)) return;
  }
  throw forbidden("Only an organization's owners make its agents");
}

/**
 * POST /proposals/lead: the lead, or the one an earlier try of the same start made. That one is live, was made
 * since then by the same person, and was asked for with exactly this role and budget.
 */
async function makeLead(
  sent: Account.ContextAccess,
  body: unknown,
  now: number,
): Promise<Proposal.LeadMade> {
  const person = presserOf(sent);
  const lead = parseLead(body, person);
  // What's written here joins the press's act (AuditActs.byCaller).
  const access: Account.ContextAccess = { ...sent, press: lead.cause };
  await requireOwning(access, person);
  if (lead.place !== null)
    PlaceOps.requirePlaceable(access, lead.place, person);
  const { sql, entity } = access.context;
  const asked = {
    name: lead.name,
    displayName: null,
    budget: lead.budget,
    // Its role on that one repository, and nothing else: giveRole (proposal-steps.ts) gives it.
    given: { role: "write", repos: [lead.repoId] } as const,
    mayStart: true,
    models: null,
    effort: null,
    // None chosen: it has those for all its person's agents, and more are given on its page.
    secrets: [],
  };
  const held = AgentsSql.selectLiveByName(sql, lead.name);
  let agentId: number;
  if (
    held !== undefined &&
    held.made &&
    held.revokedAt === null &&
    held.creatorId === person &&
    held.createdAt >= lead.since
  ) {
    // Another they made meanwhile.
    if (!AgentsOps.madeWith(access.context, held.accountId, asked))
      throw new HttpError({
        status: 422,
        type: "already_exists",
        message: entity.login + "/" + lead.name + " already exists",
      });
    agentId = held.accountId;
  } else {
    const made = await AgentsOps.makeOwned(
      access,
      asked,
      { creatorId: person, chain: [person], tokenId: null, tokenEnd: null },
      now,
      false,
      "person",
    );
    agentId = made.agent.accountId;
  }
  if (lead.place !== null)
    PlaceOps.choose(access.context, agentId, lead.place, person, now);
  return { agentId };
}

export { makeLead, presserOf, pressOf };
