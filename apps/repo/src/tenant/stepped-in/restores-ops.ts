// A site administrator is about to put a repository or an account back as it was (api's admin-pitr.ts). The owner's
// Tenant writes it down and queues the telling before it happens (githost#766): what goes back takes its own log with
// it, and may be somebody's whole account, so nothing written there afterward could be relied on to say it.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit-acts.ts";
import type * as Tenant from "../tenant.ts";

/** What's going back, and to when: epoch ms, or null where a bookmark says it. */
interface Restore {
  readonly on: {
    readonly kind: "repository" | "account" | "agent";
    readonly id: number;
  };
  readonly to: number | null;
}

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

/** Write it down, as the administrator's act, whose owners are told as of any other. */
function asked(
  access: Tenant.ContextAccess,
  { on, to }: Restore,
  now: number,
): void {
  AuditActs.byCaller(
    access,
    now,
    () => {
      AuditSql.entry(access.context.sql, {
        what: "restore",
        who: null,
        on: on satisfies Audit.On,
        before: null,
        after: { to },
      });
    },
    undefined,
    on.kind === "repository" ? on.id : undefined,
  );
}

export type { Restore };
export { asked, parse };
