// The routes an older version's parts still ask for that a newer one no longer answers. A Durable Object keeps
// its old code for minutes after a deploy, so an old one asks a new one, and a renamed route is a 404 both ways
// round (ARCHITECTURE.md, "Old and new code side by side"). Serving a deploy partway doesn't show it: there
// every object of one Worker changes together.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const TABLES = [
  ":(glob)apps/*/src/routes.ts",
  ":(glob)apps/*/src/**/*-routes.ts",
];
const CODE = [":(glob)apps/*/src/**/*.ts", ":(glob)packages/*/src/**/*.ts"];

/** What `git grep` finds, each match's file and text; none is no failure. */
function grep(
  root: string,
  commit: string,
  args: readonly string[],
  where: readonly string[],
): { readonly file: string; readonly text: string }[] {
  let out: string;
  try {
    out = execFileSync("git", ["grep", "-z", ...args, commit, "--", ...where], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
  } catch (e) {
    if (e instanceof Error && Reflect.get(e, "status") === 1) return [];
    throw e;
  }
  return out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [name = "", ...text] = l.split("\0");
      return { file: name.slice(commit.length + 1), text: text.join("\0") };
    });
}

/** Each Worker's routes at a commit, as "<app>: <method> <path>": a table names its method just above its path. */
function routesAt(root: string, commit: string): Set<string> {
  const out = new Set<string>();
  const method = new Map<string, string>();
  for (const { file, text } of grep(
    root,
    commit,
    ["-E", '^ +(method|path): "'],
    TABLES,
  )) {
    const app = file.split("/")[1] ?? "";
    const [, field, value] = /(method|path): "([^"]*)"/.exec(text) ?? [];
    if (value === undefined) continue;
    if (field === "method") method.set(file, value);
    else out.add(`${app}: ${method.get(file) ?? ""} ${value}`);
  }
  return out;
}

/** What a caller writes of a path: up to its first parameter ("/reach/grants/" + id, or `/reach/grants/${id}`). */
const written = (path: string): string => path.replace(/:.*$/, "");

/**
 * Each route `from` answers that `to` doesn't, where `from`'s own code asks for it: keep the route for a release
 * more, since until every object has moved an old one is refused. One that nothing in `from` asks for is free to go.
 */
export function goneSince(root: string, from: string, to: string): string[] {
  const now = routesAt(root, to);
  const gone = [...routesAt(root, from)].filter((r) => !now.has(r));
  if (gone.length === 0) return [];
  // The strings of the older code that hold a path, but for the tables, and what a comment or a switch says of one.
  const strings = grep(root, from, ["-E", "[\"'`]/[a-z]"], CODE).filter(
    ({ file, text }) =>
      !/routes\.ts$/.test(file) && !/^\s*(\/\/|\*|\/\*|case )/.test(text),
  );
  return gone.flatMap((r) => {
    const path = r.split(" ")[2] ?? "";
    const ask = written(path);
    const by = strings.find(({ text }) =>
      ['"', "'", "`"].some((q) => {
        const at = text.indexOf(q + ask);
        if (at < 0) return false;
        const next = text.slice(at + 1 + ask.length, at + 3 + ask.length);
        return ask === path ? /^["'`?]/.test(next) : /^(["'`]|\$\{)/.test(next);
      }),
    );
    return by === undefined ? [] : [`${r}, which ${by.file} asks for`];
  });
}

/**
 * Each route `to` answers that `from` doesn't. A new object that asks an old one for it gets a 404 for those
 * minutes, which is fine for a new feature, and refuses what used to work where something old now rests on it.
 */
export function newSince(root: string, from: string, to: string): string[] {
  const had = routesAt(root, from);
  return [...routesAt(root, to)].filter((r) => !had.has(r));
}

// `node tests/upgrade/routes.ts <the commit an instance runs>`, on its own, before a deploy: seconds, not the whole test.
if (import.meta.main) {
  const root = resolve(import.meta.dirname, "../..");
  const id = (rev: string): string =>
    execFileSync("git", ["rev-parse", "--verify", `${rev}^{commit}`], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  const [from, to = "HEAD"] = process.argv.slice(2);
  if (from === undefined)
    throw new Error("usage: node tests/upgrade/routes.ts <from> [<to>]");
  const list = (what: string, routes: readonly string[]): void => {
    console.log(`${what}: ${String(routes.length)}`);
    for (const r of routes) console.log(`  ${r}`);
  };
  list(
    "Gone, and the older code asks for it (was it renamed?)",
    goneSince(root, id(from), id(to)),
  );
  list(
    "New (does something that already worked now ask for it?)",
    newSince(root, id(from), id(to)),
  );
}
