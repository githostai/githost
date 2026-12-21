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
  isVersion,
  olderThan,
  versionsOf,
  type RunnerVersions,
};
