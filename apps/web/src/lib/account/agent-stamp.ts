// What an open agent's page compares to know something on it has changed (agent-now.ts reads the row).
import type { Listing } from "@githost/repo/tenant";

/** What an open agent's page asks: `stamp` differs once something it shows has changed, last at `at`. */
export interface AgentNow {
  readonly stamp: string;
  readonly at: number;
}

type Listed = Listing.Listed;
type At = { readonly at: number } | null;

/** As much of a listing row as the stamp reads, so it says what moves it. */
export interface StampRow {
  readonly changedAt: number;
  readonly saidAt: number;
  readonly retiredAt: number | null;
  readonly revokedAt: number | null;
  readonly run: Listed["run"];
  readonly stop: At;
  readonly wroteBack: At;
  readonly asks: At;
  readonly incident: Pick<NonNullable<Listed["incident"]>, "cause"> | null;
  readonly held: {
    readonly state: NonNullable<Listed["held"]>["state"];
    readonly version: NonNullable<Listed["held"]>["version"];
    readonly claim: At;
    readonly lastCall: At;
  } | null;
  readonly status: { readonly id: number } | null;
  readonly spend: { readonly exhaustedAt: number | null } | null;
  readonly withMe?:
    | {
        readonly last: {
          readonly at: number;
          readonly heardAt: number | null;
        } | null;
        readonly next: At;
      }
    | undefined;
}

/** The row's state as one short text, and when the newest of it happened. Its spend is left out: it moves with every step. */
export function nowOf(row: StampRow): AgentNow {
  const { run, status, stop, incident, held, withMe } = row;
  const last = withMe?.last ?? null;
  const next = withMe?.next ?? null;
  const times = [
    row.changedAt,
    row.saidAt,
    run.since,
    run.resting,
    stop?.at,
    row.wroteBack?.at,
    row.asks?.at,
    held?.claim?.at,
    held?.lastCall?.at,
    row.spend?.exhaustedAt,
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
