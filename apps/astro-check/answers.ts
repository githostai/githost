// The fields one of githost's parts reads from another's answer that the last release doesn't send. For a few minutes
// after a deploy an object still runs that release (ARCHITECTURE.md, "Old and new code side by side"), and the type says
// the field is there, so nothing else warns whoever writes the read (githost#931).
//
//   node apps/astro-check/answers.ts [--since=<commit>] [--base=<commit>] [<file> ...]
//
// Against --since; without it, the newest origin/deploy/*, which live-ops makes as each release is picked. scripts/check.ts
// names main as --base, and a change's files: what main has already is said and not failed, since it's for whoever
// brought it, and of what's only worth a look, no more than those files hold.
//
// Each `.json<T>()`, or `.json()` returned as a T, in the Workers and packages is compared with the same function's in that release: what T holds now,
// at any depth, that it didn't then. Exit 1 on
//   - a field that's new, and read as if it were always there: read the answer as Older<T, "field">
//     (packages/lib/src/older.ts), and the compiler asks what it is without it;
//   - a field that's gone, which the release's own code still reads: stop reading it in one release, sending it in the next.
// Said, and not failed: a read that's new, whose route may be one the release doesn't have, and an Older whose field that release already sends, which may go.
// It sees names, not meanings, and answers, not requests. A field that means something else now, a new kind of thing in
// a list the older code reads, a parameter that's now required or that narrows a request, and a page that promises what
// only new code does are for whoever writes and reads the change.
//
// It's in this package for TypeScript 6, whose compiler can be asked for types; 7's can't yet.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";

/** What two versions' reads come to. */
export interface Compared {
  /** Fields read now that the older version doesn't send. */
  readonly added: readonly Field[];
  /** Fields the older version reads that aren't sent now. */
  readonly removed: readonly Field[];
  /** Reads the older version has no counterpart of. */
  readonly reads: readonly string[];
  /** Fields a read lets be missing, as Older does, that the older version always sends. */
  readonly mayGo: readonly Field[];
  /** How many reads were compared. */
  readonly compared: number;
}

/** A field one version lacks: once, however many reads meet it. */
export interface Field {
  readonly name: string;
  /** Where it's declared, in the version that has it. */
  readonly declared: string;
  /** The reads that meet it, each with the field's path in the answer. */
  readonly reads: readonly string[];
}

/** One `.json<T>()`: where it is, T in words, and T. */
interface Read {
  readonly where: string;
  readonly said: string;
  readonly type: ts.Type;
}

/** A field a reader takes for granted that an answer lacks, or that it needn't have let be missing. */
interface Lack {
  readonly path: string;
  readonly symbol: ts.Symbol;
  readonly mayGo?: true | undefined;
}

interface Version {
  readonly checker: ts.TypeChecker;
  /** By file and the functions around it, in order. */
  readonly reads: ReadonlyMap<string, readonly Read[]>;
  /** The type of that name a file declares, unless it takes type parameters. */
  readonly declared: (file: string, name: string) => ts.Type | undefined;
  /** Where a node is: its file from the root, and its line. */
  readonly at: (node: ts.Node) => string;
}

/**
 * Differences left as they are on purpose, each with why: what whoever meets one sees in those minutes, and that nothing
 * is lost or let through. Said when nothing needs an entry any more, and it goes then.
 */
const ON_PURPOSE: readonly {
  readonly field: string;
  /** The file it's declared in. */
  readonly declared: string;
  readonly why: string;
}[] = [
  {
    field: "away",
    declared: "apps/repo/src/tenant/listing/listing.ts",
    why: "61 always sends it, and its own reader let it be missing for 60 alone, by hand and not as Older: nothing to fill in, and this goes once 62 is the last release (githost#931)",
  },
  {
    field: "offline",
    declared: "apps/repo/src/tenant/listing/listing.ts",
    why: "61 always sends it, and its own reader let it be missing for 60 alone, by hand and not as Older: nothing to fill in, and this goes once 62 is the last release (githost#931)",
  },
  {
    field: "file",
    declared: "apps/hooks/src/contract.ts",
    why: "the hooks Worker fills in the one file's name for a run that an older repository began (githost#573)",
  },
  {
    field: "registration",
    declared: "apps/repo/src/pushhooks/pushhooks.ts",
    why: "git's older service would judge a push in a form this version's repository can't take: the push is refused, and nothing goes in unjudged (githost#573)",
  },
  {
    field: "code",
    declared: "apps/repo/src/pushhooks/pushhooks.ts",
    why: "git's older service would judge a push in a form this version's repository can't take: the push is refused, and nothing goes in unjudged (githost#573)",
  },
  {
    field: "tree",
    declared: "apps/hooks/src/types.ts",
    why: "an older web's Mods page, and REST's list of mods, fail until the web is updated, and nothing is changed by it (githost#573)",
  },
  {
    field: "module",
    declared: "apps/hooks/src/types.ts",
    why: "an older web's Mods page, and REST's list of mods, fail until the web is updated, and nothing is changed by it (githost#573)",
  },
  {
    field: "permissions",
    declared: "apps/hooks/src/types.ts",
    why: "an older web's Mods page, and REST's list of mods, fail until the web is updated, and nothing is changed by it (githost#573)",
  },
  {
    field: "hint",
    declared: "apps/repo/src/repo/path-gate.ts",
    why: "git's older service only carries a push's limits back to the repository that gave them, and one that gave none asks for none: no push is refused for it (githost#1011)",
  },
  {
    field: "offline",
    declared: "apps/repo/src/tenant/listing/listing.ts",
    why: "deploy 61 always sends it: only its own read of GET /agents/said lets it be missing, for the release before that (githost#931)",
  },
  {
    field: "away",
    declared: "apps/repo/src/tenant/listing/listing.ts",
    why: "deploy 61 always sends it: only its own read of GET /agents/said lets it be missing, for the release before that (githost#931)",
  },
];

const GROUPS = ["apps", "packages"];
const LEFT_OUT = new Set(["node_modules", "test", "dist"]);
const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  exactOptionalPropertyTypes: true,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  lib: ["lib.esnext.d.ts", "lib.webworker.d.ts"],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (LEFT_OUT.has(e.name)) return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** The packages under `root` by name: where each is, and what it exports. */
function packagesOf(
  root: string,
): Map<string, { dir: string; exports: ReadonlyMap<string, string> }> {
  const found = new Map<
    string,
    { dir: string; exports: ReadonlyMap<string, string> }
  >();
  for (const group of GROUPS.filter((g) => existsSync(join(root, g))))
    for (const name of readdirSync(join(root, group))) {
      const dir = join(root, group, name);
      if (!existsSync(join(dir, "package.json"))) continue;
      const said: unknown = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      );
      const called: unknown = Reflect.get(Object(said), "name");
      const exported: unknown = Reflect.get(Object(said), "exports");
      if (typeof called !== "string") continue;
      found.set(called, {
        dir,
        exports: new Map(
          Object.entries(Object(exported) as Record<string, unknown>).flatMap(
            ([k, v]) => (typeof v === "string" ? [[k, v] as const] : []),
          ),
        ),
      });
    }
  return found;
}

/** The file `path` ("./x") of a package is, by its exports, a pattern's among them. */
function exportOf(
  exports: ReadonlyMap<string, string>,
  path: string,
): string | undefined {
  const exact = exports.get(path);
  if (exact !== undefined) return exact;
  for (const [key, to] of exports) {
    const [before, after] = key.split("*");
    if (
      before !== undefined &&
      after !== undefined &&
      path.startsWith(before) &&
      path.endsWith(after)
    )
      return to.replace(
        "*",
        path.slice(before.length, path.length - after.length),
      );
  }
  return undefined;
}

/** The version at `root`, its own packages read from there and anyone else's from `installed`. */
function versionAt(root: string, installed: string): Version {
  const packages = packagesOf(root);
  const files = [...packages.values()]
    .map((p) => join(p.dir, "src"))
    .filter((d) => existsSync(d))
    .flatMap(sources)
    .filter((f) => /\.json[<(]/.test(readFileSync(f, "utf8")));
  const host = ts.createCompilerHost(OPTIONS);
  host.resolveModuleNameLiterals = (names, from) =>
    names.map(({ text }) => {
      const [, name, path] = /^(@githost\/[^/]+)(\/.*)?$/.exec(text) ?? [];
      const own = name === undefined ? undefined : packages.get(name);
      if (own !== undefined) {
        const to = exportOf(own.exports, `.${path ?? ""}`);
        return {
          resolvedModule:
            to === undefined
              ? undefined
              : {
                  resolvedFileName: join(own.dir, to),
                  extension: to.endsWith(".tsx")
                    ? ts.Extension.Tsx
                    : ts.Extension.Ts,
                  isExternalLibraryImport: false,
                },
        };
      }
      const at = text.startsWith(".")
        ? from
        : join(installed, relative(root, from));
      return ts.resolveModuleName(text, at, OPTIONS, host);
    });
  const program = ts.createProgram(files, OPTIONS, host);
  const checker = program.getTypeChecker();
  const reads = new Map<string, Read[]>();
  const at = (n: ts.Node): string => {
    const source = n.getSourceFile();
    const { line } = source.getLineAndCharacterOfPosition(n.getStart());
    return `${relative(root, source.fileName)}:${String(line + 1)}`;
  };
  for (const path of files) {
    const source = program.getSourceFile(path);
    if (source === undefined) continue;
    const file = relative(root, path);
    const visit = (n: ts.Node, around: string): void => {
      // By functions alone: a read that's given a name (`const reach = await …`) is still the same read.
      const name = functionNamed(n);
      const within =
        name === undefined
          ? around
          : around === ""
            ? name
            : `${around}.${name}`;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "json" &&
        // Response.json(x) writes one.
        n.arguments.length === 0
      ) {
        // Without a T, it's what the function it's returned from says.
        const [asked] = n.typeArguments ?? [];
        const type =
          asked === undefined
            ? checker.getAwaitedType(checker.getTypeAtLocation(n))
            : checker.getTypeFromTypeNode(asked);
        if (type !== undefined && !isOpen(type)) {
          const key = `${file} ${within}`;
          const had = reads.get(key) ?? [];
          had.push({
            where: `${at(n)} ${within}`.trimEnd(),
            said: checker.typeToString(type),
            type,
          });
          reads.set(key, had);
        }
      }
      ts.forEachChild(n, (c) => {
        visit(c, within);
      });
    };
    visit(source, "");
  }
  return {
    checker,
    at,
    declared: (file, name) => {
      const found = program
        .getSourceFile(join(root, file))
        ?.statements.find(
          (s): s is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
            (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) &&
            s.name.text === name,
        );
      return found === undefined || found.typeParameters !== undefined
        ? undefined
        : checker.getTypeAtLocation(found);
    },
    reads,
  };
}

/** The name of the function `n` is or holds, if it is one with a name. */
function functionNamed(n: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))
    return n.name?.getText();
  if (!ts.isVariableDeclaration(n) && !ts.isPropertyAssignment(n))
    return undefined;
  const is = n.initializer;
  return is !== undefined &&
    (ts.isArrowFunction(is) || ts.isFunctionExpression(is))
    ? n.name.getText()
    : undefined;
}

/** The older version's counterparts of one function's reads: the same type as written first, then by order. */
function counterparts(
  now: readonly Read[],
  then: readonly Read[],
): (Read | undefined)[] {
  const left = [...then];
  const same = now.map((r) => {
    const i = left.findIndex((o) => o.said === r.said);
    return i < 0 ? undefined : left.splice(i, 1)[0];
  });
  return same.map((o) => o ?? left.shift());
}

const partsOf = (t: ts.Type): readonly ts.Type[] =>
  t.isUnion() ? t.types : [t];
const has = (t: ts.Type, flags: ts.TypeFlags): boolean =>
  (t.flags & flags) !== 0;
const isObject = (t: ts.Type): boolean =>
  has(t, ts.TypeFlags.Object | ts.TypeFlags.Intersection);
const isOpen = (t: ts.Type): boolean =>
  has(t, ts.TypeFlags.Any | ts.TypeFlags.Unknown);
const isLiteral = (t: ts.Type): boolean =>
  partsOf(t).every(
    (p) =>
      p.isStringLiteral() ||
      p.isNumberLiteral() ||
      has(p, ts.TypeFlags.BooleanLiteral),
  );
/** Whether `p`, of type `t`, may be left out. */
const isLoose = (p: ts.Symbol, t: ts.Type): boolean =>
  (p.flags & ts.SymbolFlags.Optional) !== 0 ||
  partsOf(t).some((x) => has(x, ts.TypeFlags.Undefined));

/** Whether `p` is always sent as it's declared, whatever the read it's in allows (an Older lets it be missing). */
function isSent(checker: ts.TypeChecker, p: ts.Symbol): boolean {
  const [declared] = p.declarations ?? [];
  return (
    declared !== undefined &&
    ts.isPropertySignature(declared) &&
    declared.questionToken === undefined &&
    declared.type !== undefined &&
    !partsOf(checker.getTypeFromTypeNode(declared.type)).some((t) =>
      has(t, ts.TypeFlags.Undefined),
    )
  );
}

/**
 * The fields `reader` takes for granted that `answer` lacks. `by`: who is newer. A newer reader has to cope with every
 * answer the older code gives, so also with a field that may be left out there. An older reader can't know a new kind
 * of answer, so it's held only to the kinds it knows.
 */
function lacking(
  [readBy, reader]: readonly [ts.TypeChecker, ts.Type],
  [sentBy, answer]: readonly [ts.TypeChecker, ts.Type],
  by: "newer" | "older",
): Lack[] {
  const names = (c: ts.TypeChecker, t: ts.Type): string[] =>
    c.getPropertiesOfType(t).map((p) => p.name);
  const missing = (lacks: readonly Lack[]): number =>
    lacks.filter((l) => l.mayGo !== true).length;
  const either = (
    r: ts.Type,
    a: ts.Type,
    path: string,
    seen: ReadonlySet<string>,
  ): Lack[] => {
    if (isOpen(r) || isOpen(a)) return [];
    const kinds = partsOf(r).filter(isObject);
    const answers = partsOf(a).filter(isObject);
    const out = new Map<string, Lack>();
    for (const one of by === "newer" ? answers : kinds) {
      // What it's read as, of a union: a member that takes it whole, which may be the last release's shape kept beside
      // the new one; else the pair that shares the most names, then that lacks the fewest.
      let best: readonly Lack[] = [];
      let rank: readonly number[] = [];
      for (const other of by === "newer" ? kinds : answers) {
        const [as, sent] = by === "newer" ? [other, one] : [one, other];
        const lacks = both(as, sent, path, seen);
        if (lacks === undefined) continue;
        const has = new Set(names(sentBy, sent));
        const shared = names(readBy, as).filter((n) => has.has(n)).length;
        const lacked = missing(lacks);
        const its = [shared > 0 && lacked === 0 ? 1 : 0, shared, -lacked];
        const [at] = its.flatMap((n, k) => (n === rank[k] ? [] : [k]));
        if (at !== undefined && (its[at] ?? 0) > (rank[at] ?? -Infinity)) {
          best = lacks;
          rank = its;
        }
      }
      // A kind that's no longer answered isn't missed.
      if (by === "older" && rank[1] === 0 && kinds.length > 1) continue;
      for (const lack of best) out.set(lack.path, lack);
    }
    return [...out.values()];
  };
  /** Undefined: `a` can't be read as `r` at all, another member of the union's. */
  const both = (
    r: ts.Type,
    a: ts.Type,
    path: string,
    seen: ReadonlySet<string>,
  ): Lack[] | undefined => {
    // A type that holds itself, such as a tree's node.
    const pair = `${String(Reflect.get(r, "id"))}:${String(Reflect.get(a, "id"))}`;
    if (seen.has(pair)) return [];
    const within = new Set(seen).add(pair);
    const lists = [
      readBy.isArrayType(r) || readBy.isTupleType(r),
      sentBy.isArrayType(a) || sentBy.isTupleType(a),
    ];
    if (lists[0] !== lists[1]) return undefined;
    if (lists[0] === true) {
      const of = sentBy.getTypeArguments(a as ts.TypeReference);
      return readBy.getTypeArguments(r as ts.TypeReference).flatMap((t, i) => {
        const its = of[i];
        return its === undefined ? [] : either(t, its, `${path}[]`, within);
      });
    }
    if (r.getCallSignatures().length > 0) return [];
    const out: Lack[] = [];
    const [keyed] = sentBy.getIndexInfosOfType(a);
    for (const p of readBy.getPropertiesOfType(r)) {
      const type = readBy.getTypeOfSymbol(p);
      const field = path === "" ? p.name : `${path}.${p.name}`;
      const its = sentBy.getPropertyOfType(a, p.name);
      if (its === undefined) {
        if (!isLoose(p, type) && keyed === undefined)
          out.push({ path: field, symbol: p });
        continue;
      }
      const sent = sentBy.getTypeOfSymbol(its);
      if (
        by === "newer" &&
        isLoose(p, type) &&
        isSent(readBy, p) &&
        isSent(sentBy, its)
      )
        out.push({ path: field, symbol: p, mayGo: true });
      if (isLiteral(type) && isLiteral(sent)) {
        const may = new Set(partsOf(type).map((t) => readBy.typeToString(t)));
        if (!partsOf(sent).some((t) => may.has(sentBy.typeToString(t))))
          return undefined;
      }
      if (
        by === "newer" &&
        !isLoose(p, type) &&
        isLoose(its, sent) &&
        !isSent(sentBy, its)
      )
        out.push({ path: field, symbol: p });
      out.push(...either(type, sent, field, within));
    }
    const [read] = readBy.getIndexInfosOfType(r);
    if (read !== undefined && keyed !== undefined)
      out.push(...either(read.type, keyed.type, `${path}[]`, within));
    return out;
  };
  return either(reader, answer, "", new Set());
}

/**
 * What the older version answers `read` with: the type of the same name as it declares it, which is what its own code
 * sends. Its read of it may let a field be missing for the sake of the version before that.
 */
function answered(was: Version, is: Version, read: Read, old: Read): ts.Type {
  const symbol = read.type.aliasSymbol ?? read.type.getSymbol();
  const [node] = symbol?.declarations ?? [];
  if (symbol === undefined || node === undefined) return old.type;
  const place = is.at(node);
  return (
    was.declared(place.slice(0, place.lastIndexOf(":")), symbol.name) ??
    old.type
  );
}

/** The version at `now` beside the older one at `then`; `installed`: a checkout with its dependencies. */
export function compared(
  then: string,
  now: string,
  installed: string = now,
): Compared {
  const [was, is] = [then, now].map((r) =>
    versionAt(resolve(r), resolve(installed)),
  );
  if (was === undefined || is === undefined) throw new Error("two versions");
  const added = new Map<string, Field>();
  const removed = new Map<string, Field>();
  const mayGo = new Map<string, Field>();
  const reads: string[] = [];
  let count = 0;
  const note = (
    into: Map<string, Field>,
    where: string,
    of: Version,
    lacks: readonly Lack[],
  ): void => {
    for (const { path, symbol } of lacks) {
      const [node] = symbol.declarations ?? [];
      const declared = node === undefined ? where : of.at(node);
      const key = `${declared} ${symbol.name}`;
      const read = `${where}: ${path}`;
      into.set(key, {
        name: symbol.name,
        declared,
        reads: [...(into.get(key)?.reads ?? []), read],
      });
    }
  };
  for (const [key, all] of is.reads) {
    const before = counterparts(all, was.reads.get(key) ?? []);
    for (const [i, read] of all.entries()) {
      const old = before[i];
      if (old === undefined) {
        reads.push(read.where);
        continue;
      }
      count++;
      const newer = [is.checker, read.type] as const;
      const older = [was.checker, old.type] as const;
      const sent = [was.checker, answered(was, is, read, old)] as const;
      const lacks = lacking(newer, sent, "newer");
      note(
        added,
        read.where,
        is,
        lacks.filter((l) => l.mayGo !== true),
      );
      note(
        mayGo,
        read.where,
        is,
        lacks.filter((l) => l.mayGo === true),
      );
      note(removed, read.where, was, lacking(older, newer, "older"));
    }
  }
  return {
    added: [...added.values()],
    removed: [...removed.values()],
    reads,
    mayGo: [...mayGo.values()],
    compared: count,
  };
}

/** The newest release's branch, as live-ops names each: origin/deploy/58, then 58.1. */
function lastRelease(root: string): string | undefined {
  // A clone that hasn't heard of the newest would name what that release already sends. CI's clone is shallow, and has none.
  if ((process.env.CI ?? "") === "")
    spawnSync(
      "git",
      [
        "fetch",
        "-q",
        "origin",
        "+refs/heads/deploy/*:refs/remotes/origin/deploy/*",
      ],
      { cwd: root, timeout: 20_000 },
    );
  const [newest] = execFileSync(
    "git",
    [
      "for-each-ref",
      "--sort=-v:refname",
      "--count=1",
      "--format=%(refname:short)",
      // Its number alone: an old clone may still hold a deploy/ branch by another name, which would sort above every release.
      "refs/remotes/origin/deploy/[0-9]*",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((l) => l !== "");
  return newest;
}

function main(): number {
  const root = resolve(import.meta.dirname, "../..");
  const { values, positionals } = parseArgs({
    options: { since: { type: "string" }, base: { type: "string" } },
    allowPositionals: true,
  });
  const release = values.since ?? lastRelease(root);
  if (release === undefined) {
    console.log(
      "answers: NOT compared: this clone has no origin/deploy/ branch to say what the last release is",
    );
    return 0;
  }
  const made = mkdtempSync(join(tmpdir(), "githost-answers-"));
  const treeOf = (commit: string, name: string): string => {
    const dir = join(made, name);
    mkdirSync(dir);
    const tar = execFileSync("git", ["archive", commit, ...GROUPS], {
      cwd: root,
      maxBuffer: 1 << 30,
    });
    execFileSync("tar", ["-x", "-C", dir], { input: tar });
    return dir;
  };
  try {
    const then = treeOf(release, "then");
    const found = compared(then, root);
    const keyOf = (f: Field): string =>
      `${f.name} ${f.declared.slice(0, f.declared.indexOf(":"))}`;
    const differs = found.added.length + found.removed.length > 0;
    const main =
      differs && values.base !== undefined
        ? compared(then, treeOf(values.base, "base"), root)
        : undefined;
    const mains = {
      added: new Set(main?.added.map(keyOf)),
      removed: new Set(main?.removed.map(keyOf)),
    };
    // A line starts with its file.
    const asked = new Set(positionals);
    const counts = (line: string): boolean =>
      asked.size === 0 || asked.has(line.slice(0, line.indexOf(":")));
    const say = (what: string, lines: readonly string[]): void => {
      if (lines.length > 0) console.log(`${what}\n  ${lines.join("\n  ")}`);
    };
    const MOST = 5;
    const purposeOf = (f: Field) =>
      ON_PURPOSE.find(
        (p) => p.field === f.name && f.declared.startsWith(`${p.declared}:`),
      );
    const fields = (all: readonly Field[]): string[] =>
      all.map(({ name, declared, reads }) => {
        const more = reads.length - MOST;
        return [
          `${name}, declared at ${declared} and read at`,
          ...reads.slice(0, MOST),
          ...(more > 0 ? [`and ${String(more)} more`] : []),
        ].join("\n      ");
      });
    const mine = (kind: "added" | "removed"): Field[] =>
      found[kind].filter(
        (f) => purposeOf(f) === undefined && !mains[kind].has(keyOf(f)),
      );
    const added = fields(mine("added"));
    const removed = fields(mine("removed"));
    say(
      `New since ${release}, and read as if always there. For a few minutes after a deploy an object still answers without it: read the answer as Older<T, "field"> (packages/lib/src/older.ts), and say what it is without it.`,
      added,
    );
    say(
      `Not sent any more, and ${release}'s own code still reads it. Go on sending it for one more release.`,
      removed,
    );
    if (added.length + removed.length > 0)
      console.log(
        "Meant to be so? Say why in ON_PURPOSE, in apps/astro-check/answers.ts.",
      );
    say(
      `LOOK: new reads. If the route is new too, an object on ${release} answers 404: what does whoever asked see then?`,
      found.reads.filter(counts),
    );
    say(
      `LOOK: ${release} sends these, so once nothing older runs, the Older that lets each be missing may go, with what fills it in.`,
      fields(
        found.mayGo.filter((f) => counts(f.declared) || f.reads.some(counts)),
      ),
    );
    say(
      `LOOK: on main already, so not this change's, and for whoever brought each to mend:`,
      (["added", "removed"] as const).flatMap((kind) =>
        found[kind]
          .filter(
            (f) => purposeOf(f) === undefined && mains[kind].has(keyOf(f)),
          )
          .map((f) => `${f.name}, declared at ${f.declared}`),
      ),
    );
    const met = new Set([...found.added, ...found.removed].map(purposeOf));
    say(
      `LOOK: nothing differs from ${release} here any more, so these may leave ON_PURPOSE in apps/astro-check/answers.ts.`,
      ON_PURPOSE.filter((p) => !met.has(p)).map(
        (p) => `${p.field}, declared in ${p.declared}`,
      ),
    );
    const failed = added.length + removed.length;
    console.log(
      `answers: ${String(found.compared)} reads compared with ${release}'s: ${failed === 0 ? "nothing to mend" : `${String(failed)} field${failed === 1 ? "" : "s"} to mend`}`,
    );
    return failed === 0 ? 0 : 1;
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exitCode = main();
