// What an open agent's page compares to know something on it has changed (agent-now.ts reads the row).
import type { Listing } from "@githost/repo/tenant";

/** What an open agent's page asks: `stamp` differs once something it shows has changed, last at `at`. */
export interface AgentNow {
  readonly stamp: string;
  readonly at: number;
}

/** The row's state as one short text, and when the newest of it happened. Its spend is left out: it moves with every step. */
export function nowOf(row: Listing.Listed): AgentNow {
  const { run, status, stop, incident, held, withMe } = row;
  const last = withMe?.last ?? null;
  const next = withMe?.next ?? null;
  const times = [
    row.changedAt,
    row.saidAt,
    run.since,
    run.resting,
    stop?.at,
    held?.claim?.at,
    held?.lastCall?.at,
    row.budgetSpentAt,
    row.retiredAt,
    row.revokedAt,
    last?.at,
    last?.heardAt,
    next?.at,
  ];
  return {
    stamp: [
      ...times,
      run.state,
      run.session,
      status?.id,
      incident?.cause,
      held?.state,
      held?.version,
    ]
      .map((x) => x ?? "")
      .join(","),
    at: Math.max(0, ...times.map((t) => t ?? 0)),
  };
}
