// When this githost's administrators are told that githost-runner's signed list can't be used (githost/githost#1182):
// once for each fault while it lasts, and once when the list is right again. Pure: release-ops.ts keeps it in a
// settings row and delivers it, a page of administrators a run.
import type { Refused } from "./runner-list.ts";

/** A fault that may pass by itself, such as GitHub not answering, is told of once the list has been out this long. */
const STANDS_MS = 2 * 3_600_000;
/** The faults remembered as told: past them, no more are told until the list is right again. */
const TOLD_MOST = 20;

/** What's being told, and how far it got. */
interface Telling {
  readonly title: string;
  /** When it was decided, ms: its event, so nobody is told it twice. */
  readonly at: number;
  /** The last login told; "" before the first. */
  readonly after: string;
}

interface ListTold {
  /** When the first read since the last good one gave no list; undefined while it's right. */
  readonly since: number | undefined;
  /** The faults told of since the list was last right. */
  readonly faults: readonly string[];
  readonly telling: Telling | undefined;
}

const NOTHING_TOLD: ListTold = {
  since: undefined,
  faults: [],
  telling: undefined,
};

/** What's told once the list has been read, with `fault` where it can't be used. */
function toldAfter(
  fault: Refused | undefined,
  told: ListTold,
  now: number,
): ListTold {
  const say = (title: string): Telling => ({ title, at: now, after: "" });
  if (fault === undefined)
    return told.faults.length === 0
      ? { ...told, since: undefined }
      : {
          since: undefined,
          faults: [],
          telling: say(
            "githost can use the list of githost-runner versions again, so computers set to keep it up to date do.",
          ),
        };
  const since = told.since ?? now;
  const isDue = fault.atOnce || now - since >= STANDS_MS;
  if (
    !isDue ||
    told.faults.includes(fault.refused) ||
    told.faults.length >= TOLD_MOST
  )
    return { ...told, since };
  return {
    since,
    faults: [...told.faults, fault.refused],
    telling: say(
      `githost can't use the list of githost-runner versions: ${fault.refused}. Until it can, no computer updates githost-runner by itself.`,
    ),
  };
}

/** What `telling` becomes once the administrators up to `last` have been told; undefined: all have. */
const toldUpTo = (told: ListTold, last: string | undefined): ListTold => ({
  ...told,
  telling:
    told.telling === undefined || last === undefined
      ? undefined
      : { ...told.telling, after: last },
});

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;

/** What was told, from its stored row; nothing where there's none, or it can't be read. */
function storedTold(value: unknown): ListTold {
  const since = field(value, "since");
  const faults = field(value, "faults");
  const telling = field(value, "telling");
  const [title, at, after] = [
    field(telling, "title"),
    field(telling, "at"),
    field(telling, "after"),
  ];
  return {
    since: typeof since === "number" ? since : undefined,
    faults: Array.isArray(faults)
      ? faults.filter((f) => typeof f === "string")
      : [],
    telling:
      typeof title === "string" &&
      typeof at === "number" &&
      typeof after === "string"
        ? { title, at, after }
        : undefined,
  };
}

export type { ListTold, Telling };
export { NOTHING_TOLD, STANDS_MS, TOLD_MOST, storedTold, toldAfter, toldUpTo };
