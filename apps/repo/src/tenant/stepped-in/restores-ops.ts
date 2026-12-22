// A site administrator is about to put a repository or an account back as it was (api's admin-pitr.ts). The owner's
// Tenant writes it down and queues the telling before it happens (githost#766): what goes back takes its own log with
// it, and may be somebody's whole account, so nothing written there afterward could be relied on to say it.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit-acts.ts";
import type * as Tenant from "../tenant.ts";
import type { Restore } from "./restores.ts";

/** The body of `POST /audit/restores`. 400 for anything else. */
function parse(body: Readonly<Record<string, unknown>>): Restore {
  const { kind, id, to } = body;
  if (
    (kind === "repository" || kind === "account" || kind === "agent") &&
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    (to === null || (typeof to === "number" && Number.isSafeInteger(to)))
  )
    return { on: { kind, id }, to };
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "the body is {kind: repository | account | agent, id, to}",
  });
}

/** Asked for again within this, a restore is the same one tried again: api answers 503 until the object is ready for it. */
const SAME_ASK_MS = 60 * 60_000;

/**
 * Write it down, as the administrator's act, whose owners are told as of any other. The same person asking for the
 * same moment again soon after is one ask, told once. A bookmark's moment isn't known, so each of those is its own.
 */
function asked(
  access: Tenant.ContextAccess,
  { on, to }: Restore,
  now: number,
): void {
  const before = AuditSql.last(access.context.sql, on, "restore");
  const by = Audit.actorOfClaims(access.opened?.claims).by?.id;
  if (
    to !== null &&
    before?.after?.["wasAt"] === to &&
    before.by?.id === by &&
    now - before.at < SAME_ASK_MS
  )
    return;
  AuditActs.byCaller(
    access,
    now,
    () => {
      AuditSql.entry(access.context.sql, {
        what: "restore",
        who: null,
        on: on satisfies Audit.On,
        before: null,
        after: { wasAt: to },
      });
    },
    undefined,
    on.kind === "repository" ? on.id : undefined,
  );
}

export { asked, parse };
