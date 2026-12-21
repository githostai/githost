// Which queries listed in tests/system/rows-plans.json a change rewords, found from the source alone, in seconds.
// The rows suite holds every query that reads a whole table to that list by its text, and takes about 20 minutes, so
// a reworded one passed every check and turned main red (#220, 2026-12-20). A query is often built from pieces kept
// elsewhere (`WHERE ${COUNTS}`), so this looks for a piece of a listed query that the change took out of the
// source. It can't see a new query that needs listing, or a change past the 400 characters the list keeps.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const LIST = "tests/system/rows-plans.json";
/** Shorter pieces are in too many queries to say which one changed. */
const TELLING = 16;
const flat = (s: string): string => s.replace(/\s+/g, " ").trim();
/** The stretches of text between the backticks, quotes and `${…}` of a source file, comments left out. */
function pieces(source: string): Set<string> {
  return new Set(
    source
      .replace(/^\s*(?:\/?\*|\/\/).*$/gm, "")
      .split(/`|\$\{|\}|"/)
      .map(flat)
      .filter((p) => p.length >= TELLING),
  );
}

/** The listed queries holding a piece that was in `before` and isn't in `after`, each with that piece. */
export function rewordedIn(
  before: string,
  after: string,
  listed: readonly string[],
): Map<string, string> {
  const now = flat(after);
  const found = new Map<string, string>();
  for (const piece of pieces(before)) {
    const holding = listed.filter((q) => !found.has(q) && q.includes(piece));
    // Looked for last: `after` can be the whole source, and most pieces are in no listed query.
    if (holding.length > 0 && !now.includes(piece))
      for (const q of holding) found.set(q, piece);
  }
  return found;
}

/** The same for this checkout's change since `base`: undefined where git doesn't have the base. */
export function rewordedQueries(
  root: string,
  base: string,
  changed: readonly string[],
): Map<string, string> | undefined {
  const files = changed.filter((f) =>
    /^(?:apps|packages)\/[^/]+\/src\/.*\.ts$/.test(f),
  );
  if (files.length === 0 || !existsSync(join(root, LIST))) return new Map();
  const git = (...a: string[]): string =>
    execFileSync("git", a, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  let before: string;
  try {
    const from = git("merge-base", base, "HEAD").trim();
    const had = git("ls-tree", "-r", "--name-only", from, "--", ...files)
      .split("\n")
      .filter((f) => f !== "");
    before = had.map((f) => git("show", `${from}:${f}`)).join("\n");
  } catch {
    return undefined;
  }
  const { plans } = JSON.parse(readFileSync(join(root, LIST), "utf8")) as {
    plans: Record<string, string>;
  };
  const listed = Object.keys(plans);
  const read = (f: string): string =>
    existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "";
  const gone = rewordedIn(before, files.map(read).join("\n"), listed);
  if (gone.size === 0) return gone;
  // Moved to, or still in, a file the change didn't touch: then it isn't gone.
  return rewordedIn(before, everySource(root), [...gone.keys()]);
}

/** What to say when a change rewords a listed query and leaves the list as it was. */
export function rewordedProblem(
  root: string,
  base: string,
  changed: readonly string[],
): string | undefined {
  const found = rewordedQueries(root, base, changed);
  if (found === undefined || found.size === 0) return undefined;
  return [
    `error: this change rewords ${found.size === 1 ? "a query" : `${String(found.size)} queries`} that ${LIST} lists by its text, which would fail the rows suite on main.`,
    `Give the list the new words, or take the line out if the query is gone or now uses an index. \`node scripts/gate.ts --only rows\` checks it, about 20 minutes.`,
    ...[...found].map(
      ([query, piece]) => `  ${query}\n    no longer in the source: ${piece}`,
    ),
  ].join("\n");
}

function everySource(root: string): string {
  const out: string[] = [];
  for (const top of ["apps", "packages"])
    for (const name of readdirSync(join(root, top))) {
      const src = join(root, top, name, "src");
      if (!existsSync(src)) continue;
      for (const f of readdirSync(src, { recursive: true, encoding: "utf8" }))
        if (f.endsWith(".ts")) out.push(readFileSync(join(src, f), "utf8"));
    }
  return out.join("\n");
}
