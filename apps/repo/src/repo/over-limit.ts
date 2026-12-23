// A payer's plan refusing new storage or a repository (tenant-port.ts), as the error a route throws:
// the Tenant's words, and the numbers the API answers as `plan_limit`.
import { HttpError } from "@githost/lib/http-error";
import type * as MachineTime from "../tenant/machine-time/machine-time.ts";
import type * as TenantPort from "./tenant-port.ts";

function overLimit(held: TenantPort.OverLimit): HttpError {
  return new HttpError({
    status: 403,
    type: "over-limit",
    message: held.message,
    planLimit: held.limit,
  });
}

/**
 * The refusal for someone reading plain words with no `hint` beside them (git's `remote:` lines, a
 * check's summary): where to raise the plan comes last. Whoever reads them may not be who pays, and a person's own
 * page is at the same address for everybody, so it says whose it is.
 */
function overLimitWords(
  held: Pick<TenantPort.OverLimit, "message" | "limit">,
): string {
  const { limit } = held;
  if (limit === undefined || limit.page === null) return held.message;
  const at = limit.code === "machine_time_limit" ? "#machines" : "";
  return (
    held.message + " Billing, for " + limit.account + ": " + limit.page + at
  );
}

/** What a workflow job that a limit for the month keeps from starting says, as its check shows it. */
const atLimit = (
  held: Pick<TenantPort.OverLimit, "message" | "limit"> | MachineTime.Refused,
): { readonly title: string; readonly why: string } => ({
  title:
    held.limit?.code === "machine_time_limit"
      ? "Not started: this month's machine limit is reached"
      : "Not started: CI minutes used up",
  why: overLimitWords(held),
});

export { atLimit, overLimit, overLimitWords };
