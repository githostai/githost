// The tests that quote words a change removes.
//
// A test that reaches a Worker over HTTP imports nothing of what answers it, so no import leads from a refusal's sentence
// to the test that expects it (scripts/bearing.ts). #870 reworded two of auth's refusals, its checks passed, and two of
// auth's tests then failed on main and on the deploy's candidate (2026-12-22). Of 250 changes before that, about one in
// fifteen removed words a test quotes, nearly always in one to three files.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What a change took out of the sources and put in, as text. */
export interface Reworded {
  removed: string;
  added: string;
}

/** A string or a regular expression on one line. */
const QUOTES =
  /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n]|\\.)*)`|\/((?:[^/\\\n]|\\.)+)\//g;
/** Three words with spaces between: fewer is a name or a path, which half the tests may share. */
const WORDS = /[\p{L}\d'’]+[,:;.]? [\p{L}\d'’]+[,:;.]? [\p{L}\d'’]+/u;

const unescaped = (s: string): string => s.replace(/\\(.)/g, "$1");

/** The sentences, or parts of one, that a test quotes. */
export function quotedIn(test: string): string[] {
  return [...test.matchAll(QUOTES)]
    .map((m) => unescaped(m[1] ?? m[2] ?? m[3] ?? m[4] ?? ""))
    .filter((s) => WORDS.test(s));
}

/** A diff's lines, comments aside, with a sentence split over `"…" + "…"` put back together. */
export function reworded(diff: string): Reworded {
  const lines = diff.split("\n");
  const of = (sign: "-" | "+"): string =>
    unescaped(
      lines
        .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
        .map((l) => l.slice(1))
        .filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l))
        .join("\n")
        .replace(/["'`]\s*\+\s*["'`]/g, ""),
    );
  return { removed: of("-"), added: of("+") };
}

/** Whether a test quotes words the change removed and didn't put back. */
export const quotes = (test: string, { removed, added }: Reworded): boolean =>
  quotedIn(test).some((s) => removed.includes(s) && !added.includes(s));

/** The test files, and the suites' own files, that quote what this checkout removes since `base`. None when git can't say. */
export function quoting(root: string, base: string): string[] {
  const git = (...a: string[]): string =>
    execFileSync("git", a, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  let words: Reworded;
  try {
    const from = git("merge-base", base, "HEAD").trim();
    words = reworded(
      git("diff", "-U0", from, "--", "apps/*/src/*", "packages/*/src/*"),
    );
  } catch {
    return [];
  }
  if (words.removed === "") return [];
  return globSync(["{apps,packages}/*/test/**/*.test.ts", "tests/*/*.ts"], {
    cwd: root,
  })
    .filter((t) => quotes(readFileSync(join(root, t), "utf8"), words))
    .sort();
}
