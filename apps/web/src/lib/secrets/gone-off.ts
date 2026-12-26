// Of the agents that may have had a deleted secret, those whose machine went off since: named so that somebody can still ask
// them about files (githost#1072). Apart from still-running.ts, which reads them, so that it runs without a Worker.
import type * as Tenant from "@githost/repo/tenant";

export type MachineRow = Pick<
  Tenant.Listing.Listed,
  "accountId" | "login" | "machine" | "createdAt" | "run"
>;

/** An agent made after a secret was deleted never had it. Two objects' clocks say when, and they may differ a little. */
export const CLOCKS_MS = 60_000;

/**
 * Of `rows`, those that may have had what was deleted from `gone.first` on and whose machine went off since: at a
 * repository, started for it or for none that's named. Each once, without those still named (`on`).
 */
export function offOf(
  org: string,
  repoId: number | undefined,
  rows: readonly MachineRow[],
  gone: Gone,
  on: readonly string[],
): readonly string[] {
  const named = new Set(on);
  return [
    ...new Set(
      rows
        .filter(
          (r) =>
            r.machine?.state === "Shutdown" &&
            r.machine.since >= gone.first - CLOCKS_MS &&
            (r.createdAt ?? 0) <= gone.last + CLOCKS_MS &&
            (repoId === undefined || (r.machine.repoId ?? repoId) === repoId),
        )
        .map((r) => `${org}/${r.login}`),
    ),
  ].filter((login) => !named.has(login));
}

/** Whether those that went off may not all be named: there were more than one read answers, or it failed (undefined, null). */
export const offUntold = (
  gone: Gone | undefined,
  page: { readonly next: string | null } | null | undefined,
): boolean => gone !== undefined && (page ?? undefined)?.next !== null;

/** When the first and the last of the secrets the page speaks of were deleted. */
export interface Gone {
  readonly first: number;
  readonly last: number;
}
