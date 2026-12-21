// What a credential with no account may use of the API in an hour: a CI job's token
// (ci-job-rate-ops.ts) and a mod's run (pushhooks-calls-ops.ts). auth counts an account's; these two are
// the repository's own to count. The arithmetic alone: each caller reads and writes its own rows.
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";

/** What one may use: requests an hour, of each of core and graphql, and an account's write limits. */
interface TokenLimits {
  readonly perHour: number;
  readonly writesPerMinute: number;
  readonly writesPerHour: number;
}

/** What's been used of this hour and this minute. */
interface TokenUse {
  /** The hour's end, epoch seconds. */
  readonly reset: number;
  readonly core: number;
  readonly graphql: number;
  readonly writes: number;
  /** The minute's end, epoch seconds. */
  readonly minuteReset: number;
  readonly minuteWrites: number;
}

/** A request to charge, or one already served whose cost was known only at its end (`late`). */
interface TokenCharge {
  readonly meter: Rate.Meter;
  readonly late: boolean;
}

/** A charge's answer, and the use to keep; undefined when it changed nothing. */
interface TokenCharged {
  readonly state: Rate.State;
  readonly next: TokenUse | undefined;
}

const HOUR_S = 3600;
const MINUTE_S = 60;

function parseTokenCharge(body: unknown): TokenCharge {
  const contract = (): never => {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Expected {meter: {resource, cost, write, conditional}, late?}",
    });
  };
  if (typeof body !== "object" || body === null) return contract();
  const meter: unknown = Reflect.get(body, "meter");
  if (typeof meter !== "object" || meter === null) return contract();
  const resource: unknown = Reflect.get(meter, "resource");
  const cost: unknown = Reflect.get(meter, "cost");
  const write: unknown = Reflect.get(meter, "write");
  const conditional: unknown = Reflect.get(meter, "conditional");
  if (
    (resource !== "core" && resource !== "graphql") ||
    typeof cost !== "number" ||
    !Number.isSafeInteger(cost) ||
    cost < 0 ||
    typeof write !== "boolean" ||
    typeof conditional !== "boolean"
  )
    return contract();
  return {
    meter: { resource, cost, write, conditional },
    late: Reflect.get(body, "late") === true,
  };
}

/** `row` at `nowS`, its hour and minute begun afresh where they've ended. */
function useAt(row: TokenUse | undefined, nowS: number): TokenUse {
  const hour =
    row !== undefined && row.reset > nowS
      ? row
      : {
          reset: nowS + HOUR_S,
          core: 0,
          graphql: 0,
          writes: 0,
          minuteReset: 0,
          minuteWrites: 0,
        };
  return hour.minuteReset > nowS
    ? hour
    : { ...hour, minuteReset: nowS + MINUTE_S, minuteWrites: 0 };
}

/**
 * Charge a request against `row`, the use as stored. A refused request changes nothing; a late charge
 * is never refused.
 */
function chargeToken(
  row: TokenUse | undefined,
  { meter, late }: TokenCharge,
  limits: TokenLimits,
  nowS: number,
): TokenCharged {
  const use = useAt(row, nowS);
  const bucket = (used: number, reset: number): Rate.Bucket => ({
    limit: limits.perHour,
    used,
    remaining: Math.max(0, limits.perHour - used),
    reset,
  });
  const state = (
    v: TokenUse,
    refused: Rate.State["refused"],
    retryAfter: number,
  ): Rate.State => ({
    core: bucket(v.core, v.reset),
    graphql: bucket(v.graphql, v.reset),
    web: { limit: 0, used: 0, remaining: 0, reset: v.reset },
    resource: meter.resource,
    refused,
    retryAfter,
  });
  const refuse = (
    why: "primary" | "secondary",
    until: number,
  ): TokenCharged => ({
    state: state(use, why, until - nowS),
    next: undefined,
  });
  const used = meter.resource === "graphql" ? use.graphql : use.core;
  if (!late) {
    // As an account's: a conditional request is free until it answers, yet refused once nothing
    // remains, and GET /rate_limit (free, not conditional) never is.
    if (
      meter.conditional
        ? used >= limits.perHour
        : used + meter.cost > limits.perHour
    )
      return refuse("primary", use.reset);
    if (meter.write && use.minuteWrites >= limits.writesPerMinute)
      return refuse("secondary", use.minuteReset);
    if (meter.write && use.writes >= limits.writesPerHour)
      return refuse("secondary", use.reset);
  }
  const write = meter.write && !late ? 1 : 0;
  if (meter.cost === 0 && write === 0)
    return { state: state(use, null, 0), next: undefined };
  const next: TokenUse = {
    ...use,
    core: use.core + (meter.resource === "graphql" ? 0 : meter.cost),
    graphql: use.graphql + (meter.resource === "graphql" ? meter.cost : 0),
    writes: use.writes + write,
    minuteWrites: use.minuteWrites + write,
  };
  return { state: state(next, null, 0), next };
}

export type { TokenCharge as Charge, TokenLimits as Limits, TokenUse as Use };
export { parseTokenCharge as parse, chargeToken as charge };
