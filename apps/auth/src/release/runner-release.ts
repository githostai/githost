// The newest githost-runner, as its Homebrew formula names it (githost/githost#1177). The formula and not the
// release, because both install scripts take their version from it: a version it doesn't name yet is one nobody
// could install.
//
// Under its version the formula may say what a computer that's behind is missing, in two comment lines that
// `scripts/release/cut.ts publish` writes and carries from release to release:
//
//   # mends 0.9.11: <the last version that changed something an agent, or who asks it, would notice, and what>
//   # needed 0.9.8: <the last version nobody should stay behind, and why>
//
// Whoever can change that file can already choose what the install scripts install. What it says is shown as
// text, so it can't also send anybody elsewhere.
import { isVersion } from "@githost/lib/runner-versions";

/** A version that a computer older than it is missing something of, and what, in a sentence. */
interface Mark {
  readonly version: string;
  readonly why: string;
}

interface RunnerRelease {
  readonly version: string;
  /** The last version that changed what an agent does; undefined where the formula doesn't say. */
  readonly mends: Mark | undefined;
  /** The last version nobody should stay behind; undefined when there has been none. */
  readonly needed: Mark | undefined;
}

/** The most characters of a sentence taken; a longer one is no mark. */
const MAX_WHY = 200;
const VERSION_LINE = /^\s*version "([0-9][0-9.]*)"\s*$/m;
const CONTROL = /\p{Cc}/u;

function markOf(formula: string, word: "mends" | "needed"): Mark | undefined {
  const line = new RegExp(`^  # ${word} ([0-9][0-9.]*): (.+)$`, "m").exec(
    formula,
  );
  const version = line?.[1];
  const why = line?.[2]?.trim() ?? "";
  return isVersion(version) &&
    why !== "" &&
    why.length <= MAX_WHY &&
    !CONTROL.test(why)
    ? { version, why }
    : undefined;
}

/** What a formula says is the newest; undefined when it names no version. A mark that can't be read is left out. */
function parseFormula(formula: string): RunnerRelease | undefined {
  const text = formula.replaceAll("\r\n", "\n");
  const version = VERSION_LINE.exec(text)?.[1];
  return isVersion(version)
    ? {
        version,
        mends: markOf(text, "mends"),
        needed: markOf(text, "needed"),
      }
    : undefined;
}

function storedMark(value: unknown): Mark | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const version: unknown = Reflect.get(value, "version");
  const why: unknown = Reflect.get(value, "why");
  return isVersion(version) && typeof why === "string"
    ? { version, why }
    : undefined;
}

/** One as it's stored, in JSON; undefined when it isn't one. */
function storedRunnerRelease(value: unknown): RunnerRelease | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const version: unknown = Reflect.get(value, "version");
  return isVersion(version)
    ? {
        version,
        mends: storedMark(Reflect.get(value, "mends")),
        needed: storedMark(Reflect.get(value, "needed")),
      }
    : undefined;
}

export type { Mark, RunnerRelease };
export { MAX_WHY, parseFormula, storedRunnerRelease };
