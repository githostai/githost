// A deploy's first minutes, for the upgrade test (run.ts): Cloudflare lets a busy Durable Object keep its old
// code until it next goes idle, so for about five minutes some of a Worker's objects run the older version and
// others the newer, and they call each other (ARCHITECTURE.md, "Old and new code side by side").
//
// `mixed` makes one build of each Worker that holds both versions' code and exports each object class from
// whichever of the two a mix says. A request from outside reaches the newer code first, as most do in a deploy.
//
// For some seconds the other way round is met too: a Worker still on the older version calls objects that have moved
// already. `behind` makes that one: every Worker's own code older, and every object newer. On deploy 60 it was two
// pushes to a repository with a mod, which no mix had tried (githost#931).
//
// What can go wrong is between two classes, one older and one newer, so what `mixes` covers is every ordered
// pair of them: each class is on the older version in its own HALF of the RUNS mixes. No class's mixes hold all
// of another's, so for any two there's a mix with the first older and the second newer, and one the other way
// round. That takes 6 runs for up to 20 classes, where one class at a time takes two for each.
//
// Not covered: two objects of one class on different versions (two repositories in a fork network), and a
// container on the older image.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { WorkerSpec } from "../../config/workers.ts";

const RUNS = 6;
const HALF = 3;

/** Every way to choose `size` of the numbers from `from` up to RUNS. */
function choices(size: number, from = 0): number[][] {
  if (size === 0) return [[]];
  const all: number[][] = [];
  for (let n = from; n < RUNS; n++)
    for (const rest of choices(size - 1, n + 1)) all.push([n, ...rest]);
  return all;
}

/** The classes on the older version in each run, for every ordered pair of `classes` to meet. */
export function mixes(classes: readonly string[]): ReadonlySet<string>[] {
  const runs = choices(HALF);
  if (classes.length > runs.length)
    throw new Error(
      `${String(classes.length)} object classes, and ${String(RUNS)} runs cover ${String(runs.length)}: raise RUNS`,
    );
  return Array.from(
    { length: RUNS },
    (_, run) =>
      new Set(classes.filter((_c, i) => runs[i]?.includes(run) === true)),
  );
}

/** What this reads and writes of a Worker's built configuration. */
interface Built {
  readonly env?: Readonly<Record<string, unknown>>;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly manifest: {
    readonly mainModule: string;
    readonly modules: Readonly<Record<string, unknown>>;
  };
}

const OUTPUT = ".cloudflare/output/v1/workers/default";
const configOf = (build: string, worker: WorkerSpec): string =>
  join(build, worker.dir, OUTPUT, "worker.config.json");
/** Which of the two builds. */
type Version = "older" | "newer";
const readConfig = (build: string, worker: WorkerSpec): Built =>
  JSON.parse(readFileSync(configOf(build, worker), "utf8")) as Built;

/** The object classes both builds have: one that only the newer has holds nothing yet, and nothing older calls it. */
export function sharedClasses(
  older: string,
  newer: string,
  workers: readonly WorkerSpec[],
): string[] {
  return workers.flatMap((w) => {
    if (!existsSync(configOf(older, w))) return [];
    const had = readConfig(older, w).exports ?? {};
    const has = readConfig(newer, w).exports ?? {};
    return w.defines.filter((name) => name in had && name in has);
  });
}

/** In `dir`, the newer build with the classes `old` exported from the older one. */
export function mixed({
  older,
  newer,
  dir,
  old,
  workers,
}: {
  readonly older: string;
  readonly newer: string;
  readonly dir: string;
  readonly old: ReadonlySet<string>;
  readonly workers: readonly WorkerSpec[];
}): void {
  cpSync(newer, dir, { recursive: true });
  for (const worker of workers) {
    const from = worker.defines.filter((name) => old.has(name));
    if (from.length > 0)
      bothIn({ older, newer, dir, worker, most: "newer", from });
  }
}

/** In `dir`, the newer build with every Worker's own code the older one's, and every object class the newer's. */
export function behind({
  older,
  newer,
  dir,
  workers,
}: {
  readonly older: string;
  readonly newer: string;
  readonly dir: string;
  readonly workers: readonly WorkerSpec[];
}): void {
  cpSync(newer, dir, { recursive: true });
  for (const worker of workers) {
    // One the older version hasn't got: nothing of that version calls it.
    if (!existsSync(configOf(older, worker))) continue;
    if (worker.defines.length > 0) {
      const from = worker.defines;
      bothIn({ older, newer, dir, worker, most: "older", from });
      continue;
    }
    // Whole, with its own assets.
    rmSync(join(dir, worker.dir), { recursive: true });
    cpSync(join(older, worker.dir), join(dir, worker.dir), { recursive: true });
  }
}

/** One Worker of `dir` holding both versions' code: what it exports is `most`'s, but for `from`, the other's. */
function bothIn({
  older,
  newer,
  dir,
  worker,
  most,
  from,
}: {
  readonly older: string;
  readonly newer: string;
  readonly dir: string;
  readonly worker: WorkerSpec;
  readonly most: Version;
  readonly from: readonly string[];
}): void {
  const [was, now] = [readConfig(older, worker), readConfig(newer, worker)];
  const bundle = join(dir, worker.dir, OUTPUT, "bundle");
  rmSync(bundle, { recursive: true });
  mkdirSync(bundle);
  const modules: Record<string, unknown> = { "index.js": { type: "esm" } };
  for (const [version, build, config] of [
    ["older", older, was],
    ["newer", newer, now],
  ] as const) {
    cpSync(join(build, worker.dir, OUTPUT, "bundle"), join(bundle, version), {
      recursive: true,
    });
    for (const [name, module] of Object.entries(config.manifest.modules))
      modules[`${version}/${name}`] = module;
  }
  const main = {
    older: JSON.stringify(`./older/${was.manifest.mainModule}`),
    newer: JSON.stringify(`./newer/${now.manifest.mainModule}`),
  };
  // A name exported by itself is the one a caller gets, over the same name in `export *`.
  writeFileSync(
    join(bundle, "index.js"),
    [
      `export * from ${main[most]};`,
      `export { default } from ${main[most]};`,
      `export { ${from.join(", ")} } from ${main[most === "newer" ? "older" : "newer"]};`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    configOf(dir, worker),
    JSON.stringify({
      ...now,
      // Code on the older version keeps what it was bound to, and one environment serves both here.
      env: { ...was.env, ...now.env },
      manifest: { ...now.manifest, mainModule: "index.js", modules },
    }),
  );
}
