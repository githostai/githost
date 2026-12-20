// Quieting an instance, and undoing it: part of giving its address to another (docs/selfhost/backup.md).
//
// Quiet, an instance answers every request 503 and does no work of its own, and its data stays as it is
// (packages/lib/src/quiet.ts). Each Worker gets one new version, made of the classes, containers and
// compatibility settings its live version declares, so nothing about its Durable Objects changes: a class that
// went missing from an upload would lose its data, and no rollback crosses such a change.
//
// It's uploaded as a version and then deployed, never with `cf deploy`: that way the Worker's hostnames, routes,
// schedules and queue consumers aren't touched, and undoing it is deploying the version that was live before,
// which carries its own bindings and secrets.
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { STOP_HEADER } from "../../packages/lib/src/quiet-names.ts";
import { WORKERS, type Role } from "../../config/workers.ts";
import { jsonOf, said, type CfResult, type RunOptions } from "./cf.ts";
import { root } from "./images.ts";
import { deployOrder } from "./order.ts";
import { instanceNames } from "./remove.ts";

type Run = (args: string[], opts?: RunOptions) => Promise<CfResult>;

/** One of a live version's `exports`, as `cf workers versions get` lists it. */
export interface LiveExport {
  readonly type: string;
  readonly storage?: string | undefined;
  readonly state?: string | undefined;
  readonly container?: string | undefined;
}

/** What the quiet version takes from the live one. */
export interface LiveVersion {
  readonly id: string;
  readonly compatibility_date: string;
  readonly compatibility_flags?: readonly string[] | undefined;
  readonly exports?: Readonly<Record<string, LiveExport>> | undefined;
  readonly containers?:
    | readonly {
        readonly class_name: string;
        readonly name: string;
        readonly images?: Readonly<Record<string, string>> | undefined;
      }[]
    | undefined;
}

/**
 * The engine's named entrypoints its containers call out through. While quiet they exist and refuse. One an
 * older engine had and this one doesn't is missing instead, and a call to it fails, which refuses it too.
 */
export const DOORS: Partial<Record<Role, readonly string[]>> = {
  engine: [
    "EngineEgress",
    "JobEgress",
    "ContainerEgress",
    "BackupEgress",
    "RestoreEgress",
    "KeyDoor",
  ],
};

/** The Durable Object classes a version declares, by name. */
const classesOf = (v: LiveVersion): string[] =>
  Object.entries(v.exports ?? {})
    .filter(([, e]) => e.type === "durable-object")
    .map(([name]) => name)
    .sort();

/**
 * Why a quiet version of `worker` can't be made from its live one, or undefined. `account` is the classes the
 * account says the Worker has objects of: they have to be exactly those the version declares.
 */
export function quietProblem(
  worker: string,
  v: LiveVersion,
  account: readonly string[],
): string | undefined {
  for (const [name, e] of Object.entries(v.exports ?? {})) {
    if (e.type === "worker") continue;
    if (
      e.type !== "durable-object" ||
      e.storage !== "sqlite" ||
      (e.state ?? "created") !== "created"
    )
      return `${worker}: ${name} is ${JSON.stringify(e)}, which a quiet version can't carry as it is`;
    if (
      e.container !== undefined &&
      !(v.containers ?? []).some(
        (c) => c.class_name === name && c.name === e.container,
      )
    )
      return `${worker}: ${name}'s container ${e.container} isn't among its version's containers`;
  }
  const declared = classesOf(v).join(", ");
  const has = [...account].sort().join(", ");
  if (declared !== has)
    return `${worker}: its version declares ${declared === "" ? "no classes" : declared}, and the account has ${has === "" ? "none" : has}`;
  return undefined;
}

/** The quiet Worker's entry: its classes and doors by the names they have, all from packages/lib/src/quiet.ts. */
export function quietEntry(role: Role, v: LiveVersion): string {
  const all = Object.entries(v.exports ?? {});
  const objects = classesOf(v);
  const doors = new Set([
    ...all.filter(([, e]) => e.type === "worker").map(([name]) => name),
    ...(DOORS[role] ?? []),
  ]);
  doors.delete("default");
  const stops = objects.filter((c) => v.exports?.[c]?.container !== undefined);
  return [
    `import { QuietDoor, QuietObject, QuietService } from "@githost/lib/quiet";`,
    ...objects.map((c) => `export class ${c} extends QuietObject {}`),
    ...[...doors].map((d) => `export class ${d} extends QuietDoor {}`),
    "export default class extends QuietService {",
    `  stops = ${JSON.stringify(stops)};`,
    "}",
    "",
  ].join("\n");
}

/** Write the quiet Worker's project, which `cf` builds and uploads, and answer its folder. */
export function writeProject(
  prefix: string,
  role: Role,
  v: LiveVersion,
): string {
  // cf finds its config through a package's own dependencies: the smallest Worker's.
  const like = join(root, "apps/hooks");
  const dir = join(root, ".cloudflare", `${prefix}-${role}-quiet`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(
    join(import.meta.dirname, "quiet", "cloudflare.config.ts"),
    join(dir, "cloudflare.config.ts"),
  );
  cpSync(join(like, "wrangler.config.ts"), join(dir, "wrangler.config.ts"));
  symlinkSync(join(like, "node_modules"), join(dir, "node_modules"));
  const { dependencies, devDependencies } = JSON.parse(
    readFileSync(join(like, "package.json"), "utf8"),
  ) as { dependencies?: object; devDependencies?: object };
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: `${prefix}-${role}-quiet`,
      private: true,
      type: "module",
      dependencies,
      devDependencies,
    }),
  );
  writeFileSync(join(dir, "index.ts"), quietEntry(role, v));
  writeFileSync(
    join(dir, "live.json"),
    JSON.stringify({
      name: `${prefix}-${role}`,
      // web has the address, and the containers' objects are engine's, which has none.
      ...(role === "web" ? { containers: `${prefix}-engine` } : {}),
      version: v,
    }),
  );
  return dir;
}

/** What quieting an instance changed, kept so it can be undone. */
export interface Quieted {
  readonly prefix: string;
  /** Each Worker's version before, by role. */
  readonly versions: Readonly<Partial<Record<Role, string>>>;
  /** The queues paused: those already paused before aren't here, so undoing leaves them so. */
  readonly queues: readonly {
    readonly id: string;
    readonly name: string;
    readonly retentionS: number;
  }[];
  /** When the first queue was paused (ISO). */
  readonly at: string;
}

export interface QuietPorts {
  readonly run: Run;
  readonly say: (line: string) => void;
  /** Keeps what would undo it, before anything changes. */
  readonly keep: (q: Quieted) => void;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Writes a quiet Worker's project: writeProject, or a test's. */
  readonly write?:
    | ((prefix: string, role: Role, v: LiveVersion) => string)
    | undefined;
}

async function must(
  run: Run,
  args: string[],
  opts?: RunOptions,
): Promise<CfResult> {
  const r = await run(args, opts);
  if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
  return r;
}
const ask = async <T>(run: Run, args: string[]): Promise<T> =>
  jsonOf<T>(await must(run, args), `cf ${args.join(" ")}`);

/** Every row of a listing that comes in numbered pages. */
async function pages<T>(run: Run, args: string[]): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await ask<T[]>(run, [
      ...args,
      ...["--page", String(page), "--per-page", "100"],
    ]);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

/** The one version `worker` serves. */
async function liveVersion(run: Run, worker: string): Promise<LiveVersion> {
  const { deployments = [] } = await ask<{
    deployments?: { versions: { version_id: string }[] }[];
  }>(run, ["workers", "deployments", "list", "--worker", worker]);
  const versions = deployments[0]?.versions ?? [];
  const [only] = versions;
  if (only === undefined || versions.length !== 1)
    throw new Error(
      `${worker} serves ${String(versions.length)} versions, not one`,
    );
  return await ask<LiveVersion>(run, [
    ...["workers", "versions", "get", only.version_id, "--worker", worker],
  ]);
}

/** Send all of `worker`'s traffic to `version`, and its objects at once: some hold work that waits for nothing. */
const serve = (run: Run, worker: string, version: string): Promise<CfResult> =>
  must(run, [
    ...["workers", "deployments", "create", "--worker", worker],
    ...["--strategy", "percentage"],
    ...[
      "--versions",
      JSON.stringify([{ version_id: version, percentage: 100 }]),
    ],
    ...["--durable-objects-code-update-mode", "immediate"],
  ]);

/** Deliver `queue`'s messages to its consumer, or hold them. */
const pause = (run: Run, id: string, paused: boolean): Promise<CfResult> =>
  must(run, [
    ...["queues", "edit", id, "--settings-delivery-paused", String(paused)],
  ]);

interface Queue {
  readonly queue_id: string;
  readonly queue_name: string;
  readonly settings?:
    | {
        readonly delivery_paused?: boolean | undefined;
        readonly message_retention_period?: number | undefined;
      }
    | undefined;
}

/** A queue's retention where Cloudflare doesn't say: its default, 4 days. */
const RETENTION_S = 345_600;

/** How long a container has to stop before the move stops instead. */
const STOP_MS = 10 * 60_000;
const ASK_AGAIN_MS = 10_000;

/** The objects of `prefix`'s engine whose containers run, as `<class>/<id>`. */
export async function runningContainers(
  run: Run,
  prefix: string,
  engine: LiveVersion,
): Promise<string[]> {
  const apps = await ask<{ id: string; name: string }[]>(run, [
    ...["containers", "applications", "list"],
  ]);
  const running: string[] = [];
  for (const c of engine.containers ?? []) {
    const app = apps.find((a) => a.name === c.name);
    if (app === undefined)
      throw new Error(`${prefix}: no container application ${c.name}`);
    // The first hundred of each: what's left is there the next time round.
    const rows = await ask<{ id: string }[]>(run, [
      ...["containers", "applications", "instances", "list"],
      ...["--application-id", app.id, "--state", "active"],
    ]);
    for (const { id } of rows) running.push(`${c.class_name}/${id}`);
  }
  return running;
}

/**
 * Quiet the instance `prefix`, which answers at `host`. Everything that could refuse it is asked, built and
 * uploaded before anything changes. Throws when it can't finish: what `keep` was given then undoes it.
 */
export async function quiet(
  prefix: string,
  host: string,
  ports: QuietPorts,
): Promise<Quieted> {
  const { run, say, now } = ports;
  const write = ports.write ?? writeProject;
  const live = new Map<Role, LiveVersion>();
  const namespaces = await pages<{ script?: string; class?: string }>(run, [
    ...["durable-objects", "namespaces", "list"],
  ]);
  const problems: string[] = [];
  for (const { role } of WORKERS) {
    const worker = `${prefix}-${role}`;
    const v = await liveVersion(run, worker);
    live.set(role, v);
    const problem = quietProblem(
      worker,
      v,
      namespaces
        .filter((n) => n.script === worker)
        .map((n) => n.class ?? "a class with no name"),
    );
    if (problem !== undefined) problems.push(problem);
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));

  // Uploaded, and serving nothing yet.
  const tag = `quiet-${String(now())}`;
  const uploaded = new Map<Role, string>();
  for (const [role, v] of live) {
    const worker = `${prefix}-${role}`;
    await must(
      run,
      ["workers", "versions", "create", "--mode", "production", "--tag", tag],
      { cwd: write(prefix, role, v) },
    );
    const mine = (
      await ask<{ id: string; annotations?: Record<string, string> }[]>(run, [
        ...["workers", "versions", "list", "--worker", worker],
      ])
    ).find((x) => x.annotations?.["workers/tag"] === tag);
    if (mine === undefined)
      throw new Error(`${worker}: its quiet version isn't listed`);
    uploaded.set(role, mine.id);
  }
  say(`  ${String(uploaded.size)} quiet versions uploaded, none live yet`);

  const ours = instanceNames(prefix).queue;
  const queues = (await pages<Queue>(run, ["queues", "list"]))
    .filter((q) => ours.includes(q.queue_name))
    .filter((q) => q.settings?.delivery_paused !== true);
  const quieted: Quieted = {
    prefix,
    versions: Object.fromEntries([...live].map(([role, v]) => [role, v.id])),
    queues: queues.map((q) => ({
      id: q.queue_id,
      name: q.queue_name,
      retentionS: q.settings?.message_retention_period ?? RETENTION_S,
    })),
    at: new Date(now()).toISOString(),
  };
  ports.keep(quieted);
  for (const q of quieted.queues) await pause(run, q.id, true);
  say(`  ${String(quieted.queues.length)} queues paused`);

  // Who calls before who's called, so nothing that still works meets a Worker that doesn't.
  for (const role of deployOrder().reverse()) {
    await serve(run, `${prefix}-${role}`, uploaded.get(role)!);
    say(`  ${prefix}-${role} is quiet`);
  }

  const until = now() + STOP_MS;
  for (;;) {
    const running = await runningContainers(run, prefix, live.get("engine")!);
    if (running.length === 0) break;
    if (now() >= until)
      throw new Error(
        `${String(running.length)} of ${prefix}'s containers still run: ${running.slice(0, 5).join(", ")}`,
      );
    say(`  stopping ${String(running.length)} containers`);
    for (const named of running)
      await ports
        .fetch(`https://${host}/`, { headers: { [STOP_HEADER]: named } })
        .catch((e: unknown) => {
          say(`  ${named}: ${(e as Error).message}; asked again`);
        });
    await ports.sleep(ASK_AGAIN_MS);
  }
  say("  no container runs");
  return quieted;
}

/** Undo `quiet`: every Worker back on the version it had, then its queues. It can be run again. */
export async function unquiet(
  q: Quieted,
  {
    run,
    say,
    now,
  }: { run: Run; say: (line: string) => void; now: () => number },
): Promise<void> {
  // Who's called before who calls.
  for (const role of deployOrder()) {
    const version = q.versions[role];
    if (version === undefined)
      throw new Error(`no version is kept for ${q.prefix}-${role}`);
    await serve(run, `${q.prefix}-${role}`, version);
    say(`  ${q.prefix}-${role} is on ${version} again`);
  }
  const heldS = (now() - Date.parse(q.at)) / 1000;
  for (const queue of q.queues) {
    await pause(run, queue.id, false);
    if (heldS > queue.retentionS)
      say(
        `  !! ${queue.name} was paused for longer than it keeps messages: those that waited from before are gone`,
      );
  }
  say(`  ${String(q.queues.length)} queues deliver again`);
}
