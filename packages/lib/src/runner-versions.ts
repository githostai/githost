// What a computer runs, as githostd reports it (`versions` on POST /api/runner/report, githost#331 and
// #472): the githost-runner running, the one installed at the path it was run as, and Claude Code.
// The runner's wire, its queue and the computer's page all read them through here.

/**
 * The oldest Claude Code githost-runner starts agents on: githostd's `OLDEST` in claude_code.rs, which a Rust
 * test keeps equal to this. Older, and agents may stop starting there.
 */
const CLAUDE_CODE_OLDEST = "2.1.348";

/** A version as a report may say it: short, starting with a digit. Anything else is dropped. */
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,39}$/;

/** What a computer runs, each undefined where it didn't say, or said something that isn't a version. */
interface RunnerVersions {
  /** The githost-runner version running. */
  readonly running?: string | undefined;
  /** The version installed at the path it was run as, which it goes on as between jobs. */
  readonly installed?: string | undefined;
  /** Claude Code's version on it. */
  readonly claude?: string | undefined;
  /** It can update itself when its person asks on its page; absent, it can't, as one from before githost#1177. */
  readonly updates?: boolean | undefined;
}

/**
 * How a computer's update went, asked for on its page or made by itself (githost#1182): `to` a version, or `failed`
 * with why. Named as the computer says it: api reads it, then its queue, then its queue's row, all with `updateOf`.
 */
interface RunnerUpdate {
  /** When it ended, ms, by the clock of whoever says it. */
  readonly at: number;
  readonly from: string;
  readonly to?: string | undefined;
  readonly failed?: string | undefined;
  /** Nobody pressed anything: its page has it keep itself up to date. Absent, its person asked. */
  readonly by_itself?: true | undefined;
}

const MAX_FAILED = 300;

/**
 * After an update that failed, how long before a computer tries another when asked: githost-runner's own UPDATE_AGAIN,
 * which ignores one asked sooner without a word. So its queue refuses that one, and its page doesn't offer it.
 */
const UPDATE_AGAIN_MS = 5 * 60_000;

/** A report's `update`, or undefined for anything that isn't one. */
function updateOf(value: unknown): RunnerUpdate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const said = new Map<string, unknown>(Object.entries(value));
  const [at, from, to, failed] = ["at", "from", "to", "failed"].map((k) =>
    said.get(k),
  );
  if (typeof at !== "number" || !Number.isSafeInteger(at) || !isVersion(from))
    return undefined;
  const how =
    said.get("by_itself") === true ? { by_itself: true as const } : {};
  if (isVersion(to)) return { at, from, to, ...how };
  return typeof failed === "string" && failed !== ""
    ? { at, from, failed: failed.slice(0, MAX_FAILED), ...how }
    : undefined;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

/** A report's `versions`: each field kept only when it's a version; anything else is none. */
function versionsOf(value: unknown): RunnerVersions | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const said = new Map(Object.entries(value));
  const one = (key: string): string | undefined => {
    const v: unknown = said.get(key);
    return isVersion(v) ? v : undefined;
  };
  return {
    running: one("running"),
    installed: one("installed"),
    claude: one("claude"),
    updates: said.get("updates") === true ? true : undefined,
  };
}

/** A version's leading dot-separated numbers ("2.1.348-dev" is 2, 1, 348); undefined with none. */
function partsOf(version: string): number[] | undefined {
  const lead = /^\d+(?:\.\d+)*/.exec(version.trim());
  return lead === null ? undefined : lead[0].split(".").map(Number);
}

/**
 * Whether `version` is older than `oldest`, by their numbers part by part (2.1.348 < 2.1.1000), a
 * missing part counting as 0. A suffix ("-dev", " (Claude Code)") is ignored. Not a version: false.
 */
function olderThan(version: string, oldest: string): boolean {
  const a = partsOf(version);
  const b = partsOf(oldest);
  if (a === undefined || b === undefined) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

export {
  CLAUDE_CODE_OLDEST,
  UPDATE_AGAIN_MS,
  isVersion,
  olderThan,
  versionsOf,
  updateOf,
  type RunnerUpdate,
  type RunnerVersions,
};
