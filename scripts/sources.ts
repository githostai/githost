// githost's own code is TypeScript, never JavaScript (the owner's rule): scripts, tests, gates and
// tools as much as the application. Node runs .ts directly and packages are modules by default, so
// no file needs .js, .mjs or .cjs, and none needs .mts or .cts either. And the TypeScript is held
// to its checks: no double cast through unknown, and no comment
// that turns a lint rule or the compiler off. scripts/gate.ts runs `checkSources` first, beside the
// machine-paths check (scripts/paths.ts). There is no list of exceptions: a file that seems to
// need JavaScript, a double cast or a disabled check is a question for the program, not an entry
// here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What a refused file looks like: JavaScript, or TypeScript with a module-kind prefix. */
export const REFUSED = /\.(?:js|mjs|cjs|jsx|mts|cts)$/;

/** Why `path` may not be tracked, or null. Dependencies (node_modules) are not ours. */
export function sourceRefusal(path: string): string | null {
  if (!REFUSED.test(path) || path.split("/").includes("node_modules"))
    return null;
  return /\.(?:mts|cts)$/.test(path)
    ? "a .mts or .cts: plain .ts only"
    : "JavaScript: write it in TypeScript (.ts)";
}

/** What runs in a Worker, and so logs to Workers Logs: not a script, nor a test. */
const DEPLOYED = /^(?:apps|packages)\/[^/]+\/src\//;

/** Files whose text is code the checks below read: TypeScript, and Astro's frontmatter and scripts. */
const CODE = /\.(?:ts|tsx|astro)$/;

/**
 * What a line may not say, and why. Written so this file doesn't say them: the patterns are split
 * where the refused text is joined.
 */
const REFUSED_TEXT: readonly (readonly [RegExp, string])[] = [
  [
    /\bas\s+unknown\s+as\b/,
    "a double cast through unknown: narrow the value, or change the type",
  ],
  [
    /\b(?:eslint|oxlint)-(?:disable|enable)\b/,
    "a lint directive: fix what the rule names, or take the rule up with the program",
  ],
  [
    /@ts-(?:ignore|expect-error|nocheck)\b/,
    "a compiler directive: fix the type error",
  ],
  [
    /[A-Za-z0-9)}>]’/,
    "a curly apostrophe: write ' (curly quotation marks around somebody's words are fine)",
  ],
  [
    /^(?:<{7}|>{7}) /m,
    "a merge left unfinished: keep the lines you want, and take the markers out",
  ],
  [
    /\bAstro\.slots\.has\(/,
    "Astro.slots.has is true for a slot that comes out empty: ask filled(Astro.slots, name) (apps/web/src/lib/slots.ts)",
  ],
];

/** The end of what opens at `from` (a bracket or a quote), past its close; the text's end where it never closes. */
function closeOf(text: string, from: number): number {
  const open = text.charAt(from);
  if (open === '"' || open === "'") {
    for (let i = from + 1; i < text.length; i++)
      if (text[i] === "\\") i++;
      else if (text[i] === open) return i + 1;
    return text.length;
  }
  const inTemplate = open === "`";
  for (let i = from + 1; i < text.length; i++) {
    const c = text.charAt(i);
    if (inTemplate) {
      if (c === "\\") i++;
      else if (c === "`") return i + 1;
      else if (c === "$" && text[i + 1] === "{") i = closeOf(text, i + 1) - 1;
    } else if (/[)\]}]/.test(c)) return i + 1;
    else if (/["'`([{]/.test(c)) i = closeOf(text, i) - 1;
  }
  return text.length;
}

/** `code` without the words in its strings: a template keeps what its `${…}` hold. */
function withoutWords(code: string): string {
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === '"' || c === "'") i = closeOf(code, i) - 1;
    else if (c === "`") {
      const end = closeOf(code, i);
      for (let j = i + 1; j < end - 1; j++)
        if (code[j] === "\\") j++;
        else if (code[j] === "$" && code[j + 1] === "{") {
          const past = closeOf(code, j + 1);
          out += " " + withoutWords(code.slice(j + 2, past - 1)) + " ";
          j = past - 1;
        }
      i = end - 1;
    } else out += c;
  }
  return out;
}

/** What puts an error into words a log may keep (packages/lib/src/failure-line.ts). */
const IN_WORDS = /\b(?:failureLine|errorText|wordsShown)\(/g;
/** The names a file gives what it catches: `catch (e)`, `.catch((e: unknown) =>`. */
const CAUGHT = /\bcatch\s*\(\s*(\w+)|\.catch\(\s*(?:async\s*)?\(?\s*(\w+)/g;

/**
 * Where `text` hands console an error it caught, as it is or as its own message, at which offsets. Workers Logs
 * drops the reason of the first, and the second may hold a key or somebody's words (githost#1050).
 */
function loggedRaw(text: string): number[] {
  const names = new Set(
    [...text.matchAll(CAUGHT)].flatMap((m) => m[1] ?? m[2] ?? []),
  );
  const raw = new RegExp(
    String.raw`(?<![\w.])(?:${[...names, "error", "err"].join("|")})\b(?!\s*(?:instanceof\b|:|\.(?:status|type|code|name)\b))|\.(?:reason|thrown)\b(?=\s*(?:,|\)|$))`,
  );
  const found: number[] = [];
  for (const m of text.matchAll(
    /\bconsole\.(?:error|warn|log|info|debug)\(/g,
  )) {
    const from = m.index + m[0].length - 1;
    let args = text.slice(from + 1, closeOf(text, from) - 1);
    for (;;) {
      const at = args.search(IN_WORDS);
      if (at === -1) break;
      args =
        args.slice(0, at) +
        '""' +
        args.slice(closeOf(args, args.indexOf("(", at)));
    }
    if (raw.test(withoutWords(args))) found.push(m.index);
  }
  return found;
}

/**
 * Each refusal in `text` (a code file's): `line: why`, 1-based, by line. The whole text is searched,
 * not line by line, so a cast the formatter wraps (`as unknown` at one line's end, `as T` on the
 * next) is found too; it is reported at the line where it starts. `deployed`: it's what a Worker runs, whose log
 * is kept.
 */
export function textRefusals(text: string, deployed = false): string[] {
  const found: { line: number; order: number; why: string }[] = [];
  REFUSED_TEXT.forEach(([re, why], order) => {
    for (const m of text.matchAll(new RegExp(re.source, `g${re.flags}`)))
      found.push({
        line: text.slice(0, m.index).split("\n").length,
        order,
        why,
      });
  });
  for (const at of deployed ? loggedRaw(text) : [])
    found.push({
      line: text.slice(0, at).split("\n").length,
      order: REFUSED_TEXT.length,
      why: 'a caught error logged as it is: console.error(failureLine("what it was doing", error)), from @githost/lib/failure-line',
    });
  return found
    .sort((a, b) => (a.line !== b.line ? a.line - b.line : a.order - b.order))
    .map((f) => `${f.line}: ${f.why}`);
}

/** Every tracked file at `root` that must be TypeScript and isn't, or says what TypeScript here may not: `path: why` or `path:line: why`. Empty: clean. */
export function checkSources(root: string): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);
  const out: string[] = [];
  for (const p of tracked) {
    if (p.split("/").includes("node_modules")) continue;
    const why = sourceRefusal(p);
    if (why !== null) out.push(`${p}: ${why}`);
    else if (CODE.test(p))
      for (const r of textRefusals(
        readFileSync(join(root, p), "utf8"),
        DEPLOYED.test(p),
      ))
        out.push(`${p}:${r}`);
  }
  return out;
}
