// An account's stream started over (auth's start-over-ops.ts): its storage went back to a moment
// before, so what it said since isn't so any more. Its first batch says all of what it is now. What
// each fact replaces needs nothing here; this clears the rest, which no fact would: that it was
// retired, when it isn't now, and a goal or a spend it doesn't have now.
//
// Two things stay. When the agent's work last ended or began again (agent_grants ended_at and
// resumed_at) only moves later, so nothing from before an end comes back with it. And what this
// Tenant itself took away as it retired (its place among members and teams, its access to the
// owner's repositories, the repositories it made) isn't the account's to give back: a person does.
// A page of that access still queued takes no more of it (AccessSetOps.retiredStep). One that was
// only revoked kept its rows, and has them again with its grant.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import { storedGrant } from "../reach/reach-grant.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as IngestSql from "./ingest-sql.ts";
import type * as Ingest from "./ingest.ts";

/**
 * Refuse a first batch whose grant isn't newer than the one held: one sent before the stream started
 * over arrived after its account asked which version is held. Nothing of it is applied, and the
 * account asks again and starts over past that one (409 `grant-held`).
 */
function checkGrant(
  context: Tenant.Context,
  stream: Ingest.StreamRef,
  events: readonly (Ingest.StreamEvent | null)[],
): void {
  const said = events.findLast((e) => e?.type === "account/grant");
  if (said?.type !== "account/grant") return;
  const held = ReachSql.selectGrant(context.sql, stream.id);
  // One denied here isn't known to its account by version (startedOver).
  if (held === undefined || storedGrant(held.limits) === undefined) return;
  if (said.version > held.version) return;
  throw new HttpError({
    status: 409,
    type: "grant-held",
    message:
      "This stream starts over with the grant's version " +
      String(said.version) +
      ", and version " +
      String(held.version) +
      " is held here",
  });
}

/**
 * `stream`, an account's, has started over: in its first batch's transaction, before its events.
 * `retired`: they say it's retired.
 */
function startedOver(
  context: Tenant.Context,
  stream: Ingest.StreamRef,
  retired: boolean,
): void {
  const { sql, entity } = context;
  const { id } = stream;
  // Refused before: what stands now is said again, and one applied later would set it back.
  IngestSql.clearRejected(sql, stream);
  if (!isAgentId(id)) return;
  // One denied here (it reads as no grant) isn't known to its account by version.
  const held = ReachSql.selectGrant(sql, id);
  if (held !== undefined && storedGrant(held.limits) === undefined)
    ReachSql.rewindGrant(sql, id);
  if (retired) return;
  DirectorySql.unretireAccount(sql, id);
  ReachSql.clearRetired(sql, id);
  RetiredSql.remove(sql, id);
  if (ListingSql.select(sql, id) !== undefined)
    ListingSql.forgetTold(sql, id, Date.now());
  else {
    // Its row went as it retired: made again from what's kept here, with the counts of who made whom.
    ListingSql.fill(sql, entity.tenantId, id);
    ListingSql.recount(sql);
  }
}

export { checkGrant, startedOver };
