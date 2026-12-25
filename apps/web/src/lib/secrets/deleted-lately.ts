// The Codespaces secrets deleted here in the last day (githost#902), so whoever is stopping the agents that may still have
// one can leave the page and come back to them. From the organization's audit log, which keeps each deletion with its
// name and when: nothing is stored for this. Its owners alone read that log; anybody else has what's said right after a
// delete. 1 call.
import type * as Audit from "@githost/lib/audit";
import { failureLine } from "@githost/lib/failure-line";
import { LOGIN_NAME, STANDARD_NAMES } from "@githost/lib/secret-names";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import type { Services } from "../services/request";
import type { Place } from "./secrets";

export interface DeletedSecret {
  readonly name: string;
  readonly at: number;
}

const DAY_MS = 24 * 60 * 60_000;
const LIMIT = 100;

/** Those of `entries` that are a deletion of `on`'s, newest first, each name once. */
export function deletionsIn(
  entries: readonly Audit.Entry[],
  on: { readonly kind: "repository" | "account"; readonly id: number },
  now: number,
): DeletedSecret[] {
  const found = new Map<string, number>();
  for (const e of entries) {
    const name = e.before?.["name"];
    if (
      e.what !== "secret" ||
      e.after !== null ||
      e.on.kind !== on.kind ||
      e.on.id !== on.id ||
      e.before?.["for"] !== "codespaces" ||
      e.at < now - DAY_MS ||
      typeof name !== "string" ||
      // Held back, no agent ever had it, and a Claude credential's agents are stopped at once.
      (e.before["where"] ?? undefined) !== undefined ||
      STANDARD_NAMES.has(name) ||
      name === LOGIN_NAME
    )
      continue;
    found.set(name, Math.max(e.at, found.get(name) ?? 0));
  }
  return [...found]
    .map(([name, at]) => ({ name, at }))
    .toSorted((a, b) => b.at - a.at);
}

/** None where it isn't the reader's to know, or it couldn't be read. */
export async function deletedLately(
  s: Services,
  { level, kind, mayChange }: Place,
): Promise<readonly DeletedSecret[]> {
  if (kind !== "codespaces" || !mayChange || level.kind === "user") return [];
  const org = level.kind === "organization" ? level : level.org;
  if (org === undefined) return [];
  try {
    const page = await onTenant(s, "tenant audit log", (on) =>
      Tenant.auditLog(
        on,
        { tenantId: org.id },
        {
          before: null,
          limit: LIMIT,
          by: null,
          what: "secret",
          why: null,
          key: null,
        },
      ),
    );
    return deletionsIn(
      page?.entries.map((l) => l.entry) ?? [],
      {
        kind: level.kind === "organization" ? "account" : "repository",
        id: level.id,
      },
      Date.now(),
    );
  } catch (error) {
    console.error(failureLine("secrets: which were deleted lately", error));
    return [];
  }
}
