// Makes apps/web/public/mods.d.ts: what a repository's mods, in `.githost/mods/`, are written against, in one file
// anyone can save beside it (docs/using/mods.md, "Types").
//
//   node scripts/mod-types.ts           writes it
//   node scripts/mod-types.ts --check   says whether it's what the code makes now (apps/hooks/test/mods.test.ts)
//
// The source is apps/hooks/src/mods.ts with everything it names. tsc writes the declarations; this joins
// them into one module. A function here stands only for what it answers, so `ReturnType<typeof issueShape>`
// becomes that shape, spelled out; a shape with a name is called by it wherever it appears whole; and
// what nothing exported names is left out. So the file is short enough to read.
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(ROOT, "apps/web/public/mods.d.ts");
const ENTRY = "apps/hooks/src/mods.ts";
const SHAPES = "packages/github-shapes/src";

/** One declaration: its name, its text without `export declare`, and the comment above it. */
interface Declared {
  readonly name: string;
  readonly kind: "type" | "interface";
  readonly head: string;
  readonly body: string;
  readonly doc: string;
}

/** Every declaration file tsc makes of the entry, its neighbors and the shapes. */
function emitted(): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "mod-types-"));
  try {
    const files = [
      ENTRY,
      "apps/hooks/src/types.ts",
      "packages/lib/src/causes.ts",
      "packages/lib/src/git-identity.ts",
      ...readdirSync(join(ROOT, SHAPES)).map((f) => join(SHAPES, f)),
    ];
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: join(ROOT, "tsconfig.base.json"),
        compilerOptions: {
          target: "es2024",
          module: "esnext",
          moduleResolution: "bundler",
          lib: ["es2024"],
          types: ["node"],
          typeRoots: [join(ROOT, "node_modules/@types")],
          noEmit: false,
          composite: false,
          incremental: false,
          declaration: true,
          emitDeclarationOnly: true,
          allowImportingTsExtensions: true,
          rootDir: ROOT,
          outDir: join(dir, "out"),
        },
        files: files.map((f) => join(ROOT, f)),
      }),
    );
    const r = spawnSync(
      join(ROOT, "node_modules/.bin/tsc"),
      ["-p", join(dir, "tsconfig.json")],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(`tsc: ${r.stdout}${r.stderr}`);
    return new Map(
      files.map((f) => [
        f,
        readFileSync(join(dir, "out", f.replace(/\.ts$/, ".d.ts")), "utf8"),
      ]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Where the bracket opened at `i` closes, or the statement from `i` ends: strings and comments skipped. */
function endOf(s: string, i: number, stop: (c: string) => boolean): number {
  let depth = 0;
  for (let at = i; at < s.length; at++) {
    const c = s.charAt(at);
    if (c === '"' || c === "'" || c === "`") {
      for (at++; s.charAt(at) !== c; at++) if (s.charAt(at) === "\\") at++;
    } else if (c === "/" && s.charAt(at + 1) === "*") {
      at = s.indexOf("*/", at) + 1;
    } else if (depth === 0 && stop(c)) return at;
    else if ("{([".includes(c)) depth++;
    else if ("})]".includes(c)) {
      depth--;
      if (depth === 0 && stop("")) return at + 1;
    }
  }
  return s.length;
}

const STATEMENT =
  /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?(?:export )?(?:declare )?(type|interface|function|const) (\w+)/y;

/** The declarations of one file; a function as the type of what it answers, a const as its type. */
function declarationsOf(text: string): Declared[] {
  const out: Declared[] = [];
  let i = 0;
  while (i < text.length) {
    STATEMENT.lastIndex = i;
    const m = STATEMENT.exec(text);
    if (m === null) {
      // An import, a re-export, a blank or a comment another follows: past its end.
      const blank = /\s+|\/\/[^\n]*\n?|\/\*[\s\S]*?\*\//y;
      blank.lastIndex = i;
      const b = blank.exec(text);
      i = b === null ? endOf(text, i, (c) => c === ";") + 1 : blank.lastIndex;
      continue;
    }
    const [, doc = "", kind = "", name = ""] = m;
    const from = STATEMENT.lastIndex;
    if (kind === "interface") {
      const open = endOf(text, from, (c) => c === "{");
      const end = endOf(text, open, (c) => c === "");
      out.push({
        name,
        kind,
        head: text.slice(from, open),
        body: text.slice(open, end),
        doc,
      });
      i = end;
      continue;
    }
    const end = endOf(text, from, (c) => c === ";");
    const said = text.slice(from, end);
    // `type A<T> = …`, `const A: …`, `function f<T>(…): …`
    const sign =
      kind === "type"
        ? endOf(said, 0, (c) => c === "=")
        : endOf(said, 0, (c) => c === ":");
    const generic = kind === "function" && said.trimStart().startsWith("<");
    let body = said.slice(sign + 1).trim();
    // `const f: (…) => Answer`, as a function is.
    if (kind === "const" && body.startsWith("("))
      body = body
        .slice(
          body.indexOf(
            "=>",
            endOf(body, 0, (c) => c === ""),
          ) + 2,
        )
        .trim();
    if (!generic)
      out.push({
        name,
        kind: "type",
        head: kind === "type" ? said.slice(0, sign) : "",
        body,
        doc: kind === "type" ? doc : "",
      });
    i = end + 1;
  }
  return out;
}

/** `s` with each run of space as one, and each comment as it was, on lines of its own. */
const spaced = (s: string): string =>
  s
    .split(/(\/\*[\s\S]*?\*\/)/)
    .map((x) => (x.startsWith("/*") ? `\n${x}\n` : x.replace(/\s+/g, " ")))
    .join("");
/** Every name but a property's own, which a colon or a question mark follows. */
const NAMES = /\b[A-Za-z_]\w*\b(?!\??:)/g;

function make(): string {
  const all = new Map<string, Declared>();
  const own: string[] = [];
  for (const [file, text] of emitted())
    for (const d of declarationsOf(text)) {
      const was = all.get(d.name);
      if (was !== undefined && spaced(was.body) !== spaced(d.body)) {
        // Two files' own helpers may share a name; one that's reached may not, checked below.
        all.set(d.name, { ...d, body: "AMBIGUOUS" });
        continue;
      }
      all.set(d.name, d);
      if (file === ENTRY) own.push(d.name);
    }
  const settled = (s: string): string =>
    s
      .replace(/ReturnType<typeof (\w+)>/g, "$1")
      .replace(/\(typeof (\w+)\)/g, "$1")
      .replace(/typeof (\w+)/g, "$1")
      .replace(/import\("[^"]+"\)\./g, "");
  for (const [k, d] of all)
    all.set(k, { ...d, head: settled(d.head), body: settled(d.body) });

  // `StatusFacts["state"]` is that field's own type: what a shape is made from isn't the hook's.
  const fieldOf = (whole: string, of: string, field: string): string => {
    const d = all.get(of);
    if (d?.kind !== "interface" || !of.endsWith("Facts")) return whole;
    const at = new RegExp(`[{;/]\\s*(?:readonly )?${field}\\??: `).exec(d.body);
    if (at === null) return whole;
    const from = at.index + at[0].length;
    return d.body.slice(
      from,
      endOf(d.body, from, (c) => c === ";"),
    );
  };
  for (const [k, d] of all)
    all.set(k, {
      ...d,
      body: d.body.replace(/\b(\w+)\["(\w+)"\]/g, fieldOf),
    });

  // Reached from what the entry declares.
  const reached = new Set<string>();
  const walk = (name: string, by = "a mod"): void => {
    const d = all.get(name);
    if (d === undefined || reached.has(name)) return;
    if (d.body === "AMBIGUOUS")
      throw new Error(`two types are named ${name}, which ${by} names`);
    reached.add(name);
    const code = (d.head + d.body).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [n] of code.matchAll(NAMES)) if (n !== name) walk(n, name);
  };
  for (const n of own) walk(n);

  // `type Issue = issueShape` is one shape with two names, or more by way of another function: it's
  // called by the one written to be read. A function's shape with no other name is capitalized.
  const alias = new Map<string, string>();
  const shapeOf = new Map<string, string>();
  const isName = (d: Declared | undefined): d is Declared =>
    d?.kind === "type" && d.head.trim() === "" && /^[a-z]\w*$/.test(d.body);
  for (const n of reached) {
    if (/^[a-z]/.test(n)) continue;
    for (
      let d = all.get(n);
      isName(d) && all.has(d.body);
      d = all.get(d.body)
    ) {
      if (!alias.has(d.body)) alias.set(d.body, n);
      shapeOf.set(n, d.body);
    }
  }
  const made = new Set<string>();
  for (const n of reached)
    if (/^[a-z]/.test(n) && !alias.has(n)) {
      const read = n.charAt(0).toUpperCase() + n.slice(1);
      if (all.has(read))
        throw new Error(`${n} can't be called ${read}: that's another type`);
      alias.set(n, read);
      shapeOf.set(read, n);
      const d = all.get(n);
      if (d !== undefined) all.set(read, { ...d, name: read });
      reached.add(read);
      made.add(read);
    }
  const renamed = (s: string): string =>
    s.replace(NAMES, (n) => alias.get(n) ?? n);
  let parts = [...reached].flatMap((n) => {
    const d = all.get(n);
    if (d === undefined || alias.has(n)) return [];
    const shape = all.get(shapeOf.get(n) ?? "");
    return [
      { ...d, head: renamed(d.head), body: renamed(shape?.body ?? d.body) },
    ];
  });

  // A named shape that appears whole in another is called by its name there.
  const whole = parts
    .filter(
      (d) =>
        d.kind === "type" && d.body.startsWith("{") && d.head.trim() === "",
    )
    .map((d) => ({ name: d.name, text: spaced(d.body) }))
    .filter((d) => d.text.length > 60)
    // Two with one shape: the one written to be read has it, and the other is that one.
    .filter((d, _, every) => {
      const same = every.filter((x) => x.text === d.text);
      return d === (same.find((x) => !made.has(x.name)) ?? same[0]);
    })
    .sort((a, b) => b.text.length - a.text.length);
  parts = parts.map((d) => {
    let body = spaced(d.body);
    for (const w of whole)
      if (w.name !== d.name) body = body.split(w.text).join(w.name);
    return { ...d, body };
  });
  // Named that way, some are no longer reached by anything; none is worth a second pass.
  const lines = parts.map(
    (d) =>
      `${d.doc}export ${d.kind} ${d.name}${d.head}${d.kind === "type" ? " = " : ""}${d.body}${d.kind === "type" ? ";" : ""}`,
  );
  // An issue of githost's own program means nothing to whoever reads this.
  const said = lines.join("\n").replace(/ \([a-z]+#\d+\)/g, "");
  return `// What githost gives a repository's mods, in .githost/mods/: every event, and what a hook can do.
// Save it beside them, as .githost/mods/githost.d.ts, and write in each:
//
//   import type { Register } from "./githost.d.ts";
//   export const register: Register = (on) => { … };
//
// Made from githost's own code by scripts/mod-types.ts. https://githost.ai/docs/using/mods
${said}
`;
}

/** As oxfmt writes it. */
function formatted(text: string): string {
  const r = spawnSync(
    join(ROOT, "node_modules/.bin/oxfmt"),
    ["--stdin-filepath", "mods.d.ts"],
    { input: text, encoding: "utf8", cwd: ROOT, maxBuffer: 1 << 26 },
  );
  if (r.status !== 0) throw new Error(`oxfmt: ${r.stderr}`);
  return r.stdout;
}

const now = formatted(make());
if (process.argv.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== now) {
    console.error(
      "apps/web/public/mods.d.ts isn't what the code makes now: node scripts/mod-types.ts",
    );
    process.exit(1);
  }
} else writeFileSync(OUT, now);
