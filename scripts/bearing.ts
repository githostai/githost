// The tests that bear on a change, and the files that import it, read from the imports themselves.
//
// For each changed file: the test files nearest to it by imports (those that import it, or where none does, those
// that import what does), and the tests named for its part of the code (apps/repo/src/merge/… has
// apps/repo/test/merge.test.ts and merge-path.test.ts), which often reach it over HTTP and import nothing of it.
//
// Nearest, not all: every Worker's tests reach every file of it through its entry, so following imports to the end
// reaches a median of 94 of apps/repo's 133 test files. Nearest reaches a median of 1. Where even the nearest are
// more than SHARED, the file is a helper everyone uses, and being near it says little: only the tests named for it
// run, and the types hold the rest.
//
// A test can also read files rather than import them, as one that holds an image's COPY lines to what its entry
// points import does. A test file that names a path in the repository, as a string,
// bears on that file and on everything it imports, wherever the test is in the import graph. One that names a
// folder beside itself, as `new URL("../src/", import.meta.url)`, reads what's in it, and bears on all of that:
// a check of every stylesheet or every page is near to none of them by imports.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** More nearest tests than this, and the file is shared. */
export const SHARED = 12;

/** Test files that run alone, serving nothing. */
const TEST =
  /^(?:(?:apps|packages)\/[^/]+\/test\/.*|tests\/(?:build|paths|data)\/[^/]+|brand\/test\/[^/]+|plugins\/githost\/test\/[^/]+|scripts\/[^/]+\/[^/]+)\.test\.tsx?$/;
const LEFT_OUT = new Set(["node_modules", "dist", "target"]);
const TOPS = [
  "apps",
  "packages",
  "config",
  "scripts",
  "tests",
  "brand",
  "plugins",
];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    LEFT_OUT.has(e.name) || (e.name.startsWith(".") && e.isDirectory())
      ? []
      : e.isDirectory()
        ? walk(join(dir, e.name))
        : [join(dir, e.name)],
  );
}

/** A package's `exports` as far as this reads them: a path, or the first path under its conditions. */
function target(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v !== "object" || v === null) return undefined;
  for (const inner of Object.values(v)) {
    const found = target(inner);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Who imports each file, by path from the root. A deleted file is here too, under the path its importers name. */
interface Importers {
  /** Every import: whose types a change can break. */
  all: Map<string, Set<string>>;
  /** Without the type-only ones, which run nothing: whose behavior it can. */
  run: Map<string, Set<string>>;
}

const IMPORT =
  /\b(?:from|import)\s*\(?\s*["']([^"']+)["']|new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url/g;
const TYPE_ONLY =
  /\b(?:import|export)\s+type\b[^"';]*?\sfrom\s+["'][^"']+["']/g;

function readImporters(root: string): Importers {
  const files = TOPS.flatMap((t) => walk(join(root, t)));
  const there = new Set(files);
  const packages = new Map<string, { dir: string; exports: unknown }>();
  for (const top of ["apps", "packages"])
    for (const leaf of readdirSync(join(root, top))) {
      const at = join(root, top, leaf, "package.json");
      if (!existsSync(at)) continue;
      const json = JSON.parse(readFileSync(at, "utf8")) as {
        name: string;
        exports?: unknown;
      };
      packages.set(json.name, { dir: dirname(at), exports: json.exports });
    }
  const inPackage = (specifier: string): string | undefined => {
    const m = /^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/.exec(specifier);
    const p = packages.get(m?.[1] ?? "");
    if (p === undefined) return undefined;
    const sub = `.${m?.[2] ?? ""}`;
    if (typeof p.exports !== "object" || p.exports === null) {
      const only = target(p.exports);
      return only === undefined ? undefined : resolve(p.dir, only);
    }
    for (const [key, v] of Object.entries(p.exports)) {
      const to = target(v);
      if (to === undefined) continue;
      if (key === sub) return resolve(p.dir, to);
      const [head, tail] = key.split("*");
      if (
        tail !== undefined &&
        head !== undefined &&
        sub.startsWith(head) &&
        sub.endsWith(tail)
      )
        return resolve(
          p.dir,
          to.replace("*", sub.slice(head.length, sub.length - tail.length)),
        );
    }
    return undefined;
  };
  const reading = (from: string, text: string): Set<string> => {
    const to = new Set<string>();
    for (const [, named, beside] of text.matchAll(IMPORT)) {
      const specifier = named ?? beside ?? "";
      let at: string | undefined;
      if (specifier.startsWith(".")) {
        const p = resolve(dirname(from), specifier.replace(/\?.*$/, ""));
        at =
          [p, `${p}.ts`, `${p}.tsx`, join(p, "index.ts")].find((c) =>
            there.has(c),
          ) ?? (/\.[a-z]+$/.test(p) ? p : `${p}.ts`);
      } else at = inPackage(specifier);
      if (at !== undefined) to.add(relative(root, at));
    }
    return to;
  };
  const out: Importers = { all: new Map(), run: new Map() };
  for (const from of files) {
    if (!/\.(?:tsx?|astro)$/.test(from)) continue;
    const text = readFileSync(from, "utf8");
    for (const [by, read] of [
      [out.all, text],
      [out.run, text.replace(TYPE_ONLY, "")],
    ] as const)
      for (const to of reading(from, read))
        by.set(to, (by.get(to) ?? new Set()).add(relative(root, from)));
  }
  return out;
}

const read = new Map<string, Importers>();
function importers(root: string): Importers {
  const known = read.get(root) ?? readImporters(root);
  read.set(root, known);
  return known;
}

/**
 * The files that import any of `files`, directly or through others: whose types a change can break. A type
 * reaches past its own importer through every signature that names it: #204's claim type changed in auth,
 * auth's client passed it on, and apps/web's caller broke on main with no package of its typechecked.
 */
export function importersOf(root: string, files: readonly string[]): string[] {
  const by = importers(root).all;
  const seen = new Set<string>();
  for (let level = [...files]; level.length > 0;) {
    const next: string[] = [];
    for (const f of level)
      for (const i of by.get(f) ?? [])
        if (!seen.has(i)) {
          seen.add(i);
          next.push(i);
        }
    level = next;
  }
  return [...seen];
}

/** The test files nearest to `file` by imports: itself, or the first found going out from it. */
function nearest(by: Map<string, Set<string>>, file: string): string[] {
  if (TEST.test(file)) return [file];
  const seen = new Set([file]);
  for (let level = [file]; level.length > 0;) {
    const next: string[] = [];
    for (const f of level)
      for (const i of by.get(f) ?? [])
        if (!seen.has(i)) {
          seen.add(i);
          next.push(i);
        }
    const found = next.filter((f) => TEST.test(f));
    if (found.length > 0) return found;
    level = next;
  }
  return [];
}

/** The test files named for a source file's part of its package: src/merge/… has test/merge.test.ts, merge-path.test.ts. */
export function named(file: string, tests: readonly string[]): string[] {
  const m = /^((?:apps|packages)\/[^/]+)\/src\/([^/.]+)/.exec(file);
  if (m === null) return [];
  const [, home = "", part = ""] = m;
  return tests.filter((t) => {
    if (!t.startsWith(`${home}/test/`)) return false;
    const name = t.slice(t.lastIndexOf("/") + 1);
    return name.startsWith(`${part}.`) || name.startsWith(`${part}-`);
  });
}

/** A path in the repository, named whole in a string. */
const NAMED_PATH =
  /["'`]((?:apps|packages|config|scripts|tests|brand|plugins|crates)\/[\w./@[\]-]+\.[a-zA-Z]+)["'`]/g;

/** A folder beside a test, which it reads: the URL ends in a slash. */
const NAMED_FOLDER =
  /new URL\(\s*["'](\.[^"']*\/)["']\s*,\s*import\.meta\.url/g;

/** The tests that read a folder any of `files` is in. */
function readingFolders(
  root: string,
  tests: readonly string[],
  files: readonly string[],
): string[] {
  return tests.filter((test) =>
    [...readFileSync(join(root, test), "utf8").matchAll(NAMED_FOLDER)].some(
      ([, folder = ""]) => {
        const at = join(dirname(test), folder);
        return files.some((f) => f.startsWith(at));
      },
    ),
  );
}

/** What each file imports, from who imports it. */
function importsOf(by: Map<string, Set<string>>): Map<string, Set<string>> {
  const imports = new Map<string, Set<string>>();
  for (const [to, froms] of by)
    for (const from of froms)
      imports.set(from, (imports.get(from) ?? new Set()).add(to));
  return imports;
}

/** The paths in the repository that `file` names, itself left out. */
const namedIn = (root: string, file: string): string[] =>
  [...readFileSync(join(root, file), "utf8").matchAll(NAMED_PATH)]
    .map((m) => m[1] ?? "")
    .filter((f) => f !== file && existsSync(join(root, f)));

/**
 * Each test file that names paths in the repository, with those files and all that they import. Only tests that
 * name a file run for it this way, so a test that names a shared entry runs for everything under that entry.
 *
 * A script that a test names reads the files it names, in turn: scripts/mod-types.ts makes a file from
 * apps/hooks/src/mods.ts and every type in it, so a type-only import counts there.
 */
function readersOf(
  root: string,
  tests: readonly string[],
  by: Importers,
): Map<string, Set<string>> {
  const running = importsOf(by.run);
  const typed = importsOf(by.all);
  const out = new Map<string, Set<string>>();
  for (const test of tests) {
    const named = namedIn(root, test);
    if (named.length === 0) continue;
    const reach = new Set<string>();
    const visit = (f: string, imports: Map<string, Set<string>>): void => {
      if (reach.has(f)) return;
      reach.add(f);
      for (const next of imports.get(f) ?? []) visit(next, imports);
    };
    // What a script names first: a file it reaches by its types has more under it than one reached by running.
    for (const f of named)
      if (/^scripts\/[^/]+\.ts$/.test(f))
        for (const read of namedIn(root, f)) visit(read, typed);
    for (const f of named) visit(f, running);
    out.set(test, reach);
  }
  return out;
}

/** The tests a change to `files` should run, and the shared files whose own tests were too many to say anything. */
export function bearing(
  root: string,
  files: readonly string[],
): { run: string[]; shared: { file: string; reached: number }[] } {
  const graph = importers(root);
  const by = graph.run;
  const tests = TOPS.flatMap((t) => walk(join(root, t)))
    .map((f) => relative(root, f))
    .filter((f) => TEST.test(f));
  const run = new Set<string>();
  const shared: { file: string; reached: number }[] = [];
  for (const file of files) {
    const near = nearest(by, file);
    if (near.length > SHARED) shared.push({ file, reached: near.length });
    else for (const t of near) run.add(t);
    if (/\.(?:tsx?|sql)$/.test(file))
      for (const t of named(file, tests)) run.add(t);
  }
  for (const [test, reach] of readersOf(root, tests, graph))
    if (files.some((f) => reach.has(f))) run.add(test);
  for (const test of readingFolders(root, tests, files)) run.add(test);
  return { run: [...run].sort(), shared };
}

/** A file that a test pool's config names, beside itself or up from it. */
const CONFIG_NAMES = /["'](\.{1,2}\/[\w./-]+\.ts)["']/g;

/**
 * The packages whose every test in the Workers pool runs on one of `files`: the pool's config, the tests' own entry
 * and set-up that the config names, and the test files those import. No test imports them, so no import leads from
 * them to a test: a change to auth's stand-ins for the other Workers ran none of the tests that call them (#1205).
 * Only what's under a `test/` counts. A Worker's own source is under its entry too, and `bearing` picks for that.
 */
export function poolsOn(root: string, files: readonly string[]): string[] {
  const imports = importsOf(importers(root).run);
  const helps = (f: string): boolean => f.includes("/test/") && !TEST.test(f);
  return ["apps", "packages"]
    .flatMap((top) => readdirSync(join(root, top)).map((p) => `${top}/${p}`))
    .filter((dir) => {
      const config = `${dir}/vitest.config.ts`;
      if (!existsSync(join(root, config))) return false;
      const reach = new Set([config]);
      const visit = (f: string): void => {
        if (reach.has(f) || !helps(f)) return;
        reach.add(f);
        for (const next of imports.get(f) ?? []) visit(next);
      };
      const text = readFileSync(join(root, config), "utf8");
      for (const [, path = ""] of text.matchAll(CONFIG_NAMES))
        visit(join(dir, path));
      return files.some((f) => reach.has(f));
    });
}

/**
 * The files of the suites among `files`: they serve githost, or help what does, so a change's check holds their types
 * and never runs them. Three web tests landed on a check that said "passed", and had never run (githost#1122, 2026-12-26).
 */
export function unrun(files: readonly string[]): string[] {
  return files.filter(
    (f) => /^tests\/.*(?<!\.d)\.tsx?$/.test(f) && !TEST.test(f),
  );
}

/**
 * The suites that build an image and run its own tests in it, among those a change reaches. Outside the image cargo passes
 * over those tests as "ignored", in the middle of a green log: a runner image that didn't work landed so (2026-12-28).
 */
export function imageSuites(
  files: readonly string[],
): ("job-image" | "codespace")[] {
  const suites: ("job-image" | "codespace")[] = [];
  if (
    files.some((f) =>
      /^crates\/runner\/(?:Dockerfile$|src\/|tests\/(?:Dockerfile$|image|e2e\.rs$))/.test(
        f,
      ),
    )
  )
    suites.push("job-image");
  // What the agents' image alone holds: its Dockerfile, and the scripts and settings it copies in.
  if (
    files.some((f) =>
      /^crates\/githostd\/(?:Dockerfile$|[^/]+\.sh$|browsers\/(?!.*\.test\.ts$))/.test(
        f,
      ),
    )
  )
    suites.push("codespace");
  return suites;
}

/**
 * Whether a change can move the rows a use reads or writes: the code and migrations of the Workers whose Domains keep
 * them. Their own tests don't count rows, so `gate.ts --only rows-quick` runs beside the check for these.
 */
export function rowsReached(files: readonly string[]): boolean {
  return files.some((f) =>
    /^apps\/(?:auth|engine|mcp|repo)\/(?:src|migrations)\/.*\.(?:ts|sql)$/.test(
      f,
    ),
  );
}

/** A typed client of one Worker's object, which other Workers call it through. */
const CLIENT = /^(apps\/[^/]+)\/src\/.*-client\.ts$/;

/**
 * The other apps whose code runs a client among `files`, itself or through others, each with those clients. What such
 * an app's tests hold is what its routes answer, asked over HTTP with a stand-in for the other Worker, so no import
 * leads from the client to them: auth's codespace client read a field that api's stand-in left out, and 11 of
 * api's tests failed on main past every check (githost#904).
 */
export function callersOf(
  root: string,
  files: readonly string[],
): Map<string, string[]> {
  const by = importers(root).run;
  const callers = new Map<string, string[]>();
  for (const file of files) {
    const own = CLIENT.exec(file)?.[1];
    if (own === undefined) continue;
    const apps = new Set<string>();
    const seen = new Set([file]);
    for (let level = [file]; level.length > 0;) {
      const next: string[] = [];
      for (const f of level)
        for (const i of by.get(f) ?? [])
          if (!seen.has(i)) {
            seen.add(i);
            next.push(i);
            const app = /^(apps\/[^/]+)\/src\//.exec(i)?.[1];
            if (app !== undefined && app !== own) apps.add(app);
          }
      level = next;
    }
    for (const app of apps)
      callers.set(app, [...(callers.get(app) ?? []), file]);
  }
  return callers;
}

/** Where the web's pages are: tests/web/pages.json names them from here. */
const PAGES = "apps/web/src/pages/";
/** More pages than this, and a change is to what every page shares: the whole web suite runs. */
export const MANY_PAGES = 40;

/**
 * The web pages a change reaches by imports, as tests/web/pages.json names them, for the web checks that
 * request them; `whole` when it should run them all: a change to the web's own code that reaches no page
 * (its middleware, its entry) or more than MANY_PAGES of them (a layout), or to auth's, which decides what every
 * signed-in page may do and which no page imports: the web Worker reaches it over a service binding
 * (access-set's refusal in goal-ops broke three pages, and no import led there).
 */
export function pagesReached(
  root: string,
  files: readonly string[],
): { pages: string[]; whole: boolean } {
  const by = importers(root).all;
  const pages = new Set<string>();
  let whole = false;
  for (const file of files) {
    const reached = new Set<string>();
    const seen = new Set([file]);
    for (let level = [file]; level.length > 0;) {
      const next: string[] = [];
      for (const f of level) {
        if (f.startsWith(PAGES)) reached.add(f.slice(PAGES.length));
        for (const i of by.get(f) ?? [])
          if (!seen.has(i)) {
            seen.add(i);
            next.push(i);
          }
      }
      level = next;
    }
    const ownCode =
      file.startsWith("apps/web/src/") && /\.(?:tsx?|astro|css)$/.test(file);
    const authCode = file.startsWith("apps/auth/src/") && file.endsWith(".ts");
    if (
      authCode ||
      reached.size > MANY_PAGES ||
      (ownCode && reached.size === 0)
    )
      whole = true;
    for (const p of reached) pages.add(p);
  }
  return { pages: [...pages].sort(), whole };
}
