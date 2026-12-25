// What an open agent's page compares to know something on it has changed (agent-now.ts reads the row).
import type * as Session from "@githost/auth/session";
import type { Listing } from "@githost/repo/tenant";

/** What an open agent's page asks: `stamp` differs once something it shows has changed, last at `at`. */
export interface AgentNow {
  readonly stamp: string;
  readonly at: number;
  /** Since when a question in its session has waited; null for none. One that ends leaves no time behind it in `at`. */
  readonly asking: number | null;
  /** What it has said back to the messages asked about (answers.ts answersStamp); null for none asked about. */
  readonly answers: string | null;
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
  /** Its machine at githost: its page says while one is still on after its session ended (githost#1081). */
  readonly machine: Pick<NonNullable<Listed["machine"]>, "state"> | null;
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

/** As much of its session as the stamp reads: the turn it's in or between, which its home hears of only later (githost#470). */
export interface StampSession {
  readonly state: Session.Detail["state"];
  readonly asking: { readonly since: number } | null;
  readonly usage: Pick<
    NonNullable<Session.Detail["usage"]>,
    "activity" | "activitySince"
  > | null;
}

/**
 * The row's state as one short text, with its session's where there is one the reader may read, and when the
 * newest of it happened. Its spend is left out: it moves with every step.
 */
export function nowOf(
  row: StampRow,
  session: StampSession | undefined,
): Omit<AgentNow, "answers"> {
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
    session?.usage?.activitySince,
    session?.asking?.since,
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
      session?.state,
      session?.usage?.activity,
      row.machine?.state,
    ]
      .map((x) => x ?? "")
      .join(","),
    at: Math.max(0, ...times.map((t) => t ?? 0)),
    asking: session?.asking?.since ?? null,
  };
}

/**
 * Whether a page just loaded is behind what `now` says, with no stamp yet to compare: something happened after
 * `since`, or the question its header was drawn with (`asking`) isn't the one that's open. An answer loads the page
 * again, and the agent may take that answer while the page is being read (githost/githost#841).
 */
export const behind = (
  now: Pick<AgentNow, "at" | "asking">,
  shown: { readonly since: number; readonly asking: number | null },
): boolean => now.at > shown.since || now.asking !== shown.asking;
