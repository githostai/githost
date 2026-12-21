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
import { DEPLOYED, type Role } from "../../config/workers.ts";
import { jsonOf, said, type CfResult, type RunOptions } from "./cf.ts";
import { holders } from "./dns.ts";
import { root } from "./images.ts";
import { deployOrder } from "./order.ts";
import { instanceNames } from "./remove.ts";
import { readServing } from "./serving.ts";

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
  readonly bindings?:
    | readonly { readonly type: string; readonly name: string }[]
    | undefined;
  readonly annotations?: Readonly<Record<string, string>> | undefined;
}

/** A quiet version's tag begins with this, so one is never taken for an instance's own code. */
const TAG = "quiet-";

/** Which of the instance's Workers are quiet now. Whatever it was moved for, a deploy would start it working again. */
export async function quietWorkers(
  prefix: string,
  run: Run,
): Promise<string[]> {
  const there = new Set((await holders(run)).map((w) => w.name));
  const serving = await Promise.all(
    DEPLOYED.map((w) => `${prefix}-${w.role}`)
      .filter((name) => there.has(name))
      .map((name) => readServing(run, name)),
  );
  return serving
    .filter((s) => s.versions.some((v) => v.tag?.startsWith(TAG) === true))
    .map((s) => s.worker);
}

const secretsOf = (v: LiveVersion): string[] =>
  (v.bindings ?? []).filter((b) => b.type === "secret_text").map((b) => b.name);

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
  // From `containers`, as the config beside it takes them: no class keeps a container it's never told to stop.
  const stops = objects.filter((c) =>
    (v.containers ?? []).some((x) => x.class_name === c),
  );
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

/** Where a Worker answers: its custom domains, and the route patterns it takes on somebody's. */
export interface Place {
  readonly domains: readonly string[];
  readonly routes: readonly string[];
}

/**
 * Write the quiet Worker's project, which `cf` builds and uploads, and answer its folder. `at` is for
 * `cf workers triggers deploy` (take-address.ts): uploading a version takes no notice of it.
 */
export function writeProject(
  prefix: string,
  role: Role,
  v: LiveVersion,
  at?: Place,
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
      at,
    }),
  );
  return dir;
}

/** What quieting an instance changed, kept so it can be undone or carried on with. */
export interface Quieted {
  readonly prefix: string;
  /** Each Worker's version before, by role. */
  readonly versions: Versions;
  /** Each Worker's quiet version, by role. */
  readonly quiet: Versions;
  /** The queues paused: those already paused before aren't here, so undoing leaves them so. */
  readonly queues: readonly {
    readonly id: string;
    readonly name: string;
    readonly retentionS: number;
  }[];
  /** When the first queue was paused (ISO). */
  readonly at: string;
}

type Versions = Readonly<Record<Role, string>>;

export interface CfPorts {
  readonly run: Run;
  readonly say: (line: string) => void;
  readonly now: () => number;
}

export interface QuietPorts extends CfPorts {
  /** Keeps what would undo it, before anything changes. Never called when there's an earlier record. */
  readonly keep: (q: Quieted) => void;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Writes a quiet Worker's project: writeProject, or a test's. */
  readonly write?: typeof writeProject | undefined;
}

export async function must(
  run: Run,
  args: string[],
  opts?: RunOptions,
): Promise<CfResult> {
  const r = await run(args, opts);
  if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
  return r;
}
export const ask = async <T>(run: Run, args: string[]): Promise<T> =>
  jsonOf<T>(await must(run, args), `cf ${args.join(" ")}`);

/** Every row of a listing that comes in numbered pages. */
export async function pages<T>(run: Run, args: string[]): Promise<T[]> {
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

/** The id of the one version `worker` serves. */
async function servedId(run: Run, worker: string): Promise<string> {
  const { deployments = [] } = await ask<{
    deployments?: { versions: { version_id: string }[] }[];
  }>(run, ["workers", "deployments", "list", "--worker", worker]);
  const versions = deployments[0]?.versions ?? [];
  const [only] = versions;
  if (only === undefined || versions.length !== 1)
    throw new Error(
      `${worker} serves ${String(versions.length)} versions, not one`,
    );
  return only.version_id;
}

const versionOf = (run: Run, worker: string, id: string) =>
  ask<LiveVersion>(run, ["workers", "versions", "get", id, "--worker", worker]);

/** The one version `worker` serves. */
export const liveVersion = async (
  run: Run,
  worker: string,
): Promise<LiveVersion> => versionOf(run, worker, await servedId(run, worker));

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

/** Hold a queue's messages, or deliver them to its consumer. */
const pause = (run: Run, id: string, paused: boolean): Promise<CfResult> =>
  must(run, [
    ...["queues", "edit", id, "--settings-delivery-paused", String(paused)],
  ]);

/**
 * Refuse when a Worker of `q`'s serves neither its quiet version nor the one before: somebody has deployed
 * since, and the version before could be older code over newer tables.
 */
async function sameStill(run: Run, q: Quieted): Promise<void> {
  const moved: string[] = [];
  for (const { role } of DEPLOYED) {
    const worker = `${q.prefix}-${role}`;
    const id = await servedId(run, worker);
    if (id !== q.versions[role] && id !== q.quiet[role])
      moved.push(`${worker} serves ${id}`);
  }
  if (moved.length > 0)
    throw new Error(
      `${q.prefix} was deployed after it was quieted, so its earlier versions may not fit its data:\n  ${moved.join("\n  ")}`,
    );
}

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

/** The objects of one of `engine`'s versions whose containers run, as `<class>/<id>`: up to a hundred of each class. */
export async function runningContainers(
  run: Run,
  engine: LiveVersion,
): Promise<string[]> {
  const apps = await ask<{ id: string; name: string }[]>(run, [
    ...["containers", "applications", "list"],
  ]);
  const each = (engine.containers ?? []).map(async (c) => {
    const app = apps.find((a) => a.name === c.name);
    if (app === undefined)
      throw new Error(`no container application ${c.name}`);
    const rows = await ask<{ id: string }[]>(run, [
      ...["containers", "applications", "instances", "list"],
      ...["--application-id", app.id, "--state", "active"],
    ]);
    return rows.map(({ id }) => {
      // The quiet Worker wakes an object by this id, and takes no other shape.
      if (!/^[0-9a-f]{64}$/.test(id))
        throw new Error(
          `${c.name} lists a container as ${id}, not by its object's id, so nothing could stop it`,
        );
      return `${c.class_name}/${id}`;
    });
  });
  return (await Promise.all(each)).flat();
}

/** What a look at an instance found: all that quieting it needs to know. It changes nothing. */
export interface Examined {
  readonly live: ReadonlyMap<Role, LiveVersion>;
  readonly queues: readonly Queue[];
  /** Its running containers, as `<class>/<id>`. */
  readonly running: readonly string[];
}

/** Whether the instance `prefix` can be quieted. Throws with every reason it can't. */
export async function examine(prefix: string, run: Run): Promise<Examined> {
  const [namespaces, queues, versions] = await Promise.all([
    pages<{ script?: string; class?: string }>(run, [
      ...["durable-objects", "namespaces", "list"],
    ]),
    pages<Queue>(run, ["queues", "list"]),
    Promise.all(DEPLOYED.map((w) => liveVersion(run, `${prefix}-${w.role}`))),
  ]);
  const live = new Map<Role, LiveVersion>();
  const problems: string[] = [];
  for (const [i, v] of versions.entries()) {
    const { role } = DEPLOYED[i]!;
    const worker = `${prefix}-${role}`;
    live.set(role, v);
    if (v.annotations?.["workers/tag"]?.startsWith(TAG) === true)
      problems.push(
        `${worker} is quiet already, and there's no record here of what it served before`,
      );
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
  const ours = instanceNames(prefix).queue;
  return {
    live,
    queues: queues.filter((q) => ours.includes(q.queue_name)),
    running: await runningContainers(run, live.get("engine")!),
  };
}

/** Upload a quiet version of each Worker. They serve nothing yet. Answers their ids. */
async function upload(
  prefix: string,
  live: ReadonlyMap<Role, LiveVersion>,
  ports: QuietPorts,
): Promise<Versions> {
  const { run, now } = ports;
  const write = ports.write ?? writeProject;
  const tag = TAG + String(now());
  const ids: Partial<Record<Role, string>> = {};
  for (const [role, v] of live) {
    const worker = `${prefix}-${role}`;
    await must(
      run,
      ["workers", "versions", "create", "--mode", "production", "--tag", tag],
      { cwd: write(prefix, role, v) },
    );
    const listed = (
      await ask<LiveVersion[]>(run, [
        ...["workers", "versions", "list", "--worker", worker],
      ])
    ).find((x) => x.annotations?.["workers/tag"] === tag);
    if (listed === undefined)
      throw new Error(`${worker}: its quiet version isn't listed`);
    // A deploy that keeps a Worker's secrets takes them from the version uploaded last, which is now this one.
    const has = new Set(secretsOf(await versionOf(run, worker, listed.id)));
    const lost = secretsOf(v).filter((name) => !has.has(name));
    if (lost.length > 0)
      throw new Error(
        `${worker}: its quiet version lost its secrets ${lost.join(", ")}, and the next deploy would take them from it. Nothing has changed for anyone; deploy ${prefix} from its secrets folder before anything else.`,
      );
    ids[role] = listed.id;
  }
  return ids as Versions;
}

/** How long with none stopping before the containers that still run are given up on. */
const STOP_MS = 10 * 60_000;
const LOOK_AGAIN_MS = 10_000;
/** Between an empty list and the one that confirms it: a new container can take seconds to be listed. */
const SURE_MS = 30_000;
/** How many containers are asked to stop at once, and how long each has to answer. */
const AT_ONCE = 8;
const ANSWER_MS = 20_000;

/** Stop every container of `engine`'s, asking at `host`, which the quiet web Worker answers. */
async function stopContainers(
  host: string,
  engine: LiveVersion,
  { run, say, now, fetch, sleep }: QuietPorts,
): Promise<void> {
  let until = now() + STOP_MS;
  let before: readonly string[] = [];
  for (let empty = 0; ;) {
    const running = await runningContainers(run, engine);
    if (running.length === 0) {
      empty += 1;
      if (empty === 2) break;
      await sleep(SURE_MS);
      continue;
    }
    empty = 0;
    if (before.some((named) => !running.includes(named)))
      until = now() + STOP_MS;
    before = running;
    if (now() >= until)
      throw new Error(
        `${String(running.length)} containers still run: ${running.slice(0, 5).join(", ")}`,
      );
    say(`  stopping ${String(running.length)} containers`);
    for (let i = 0; i < running.length; i += AT_ONCE)
      await Promise.all(
        running.slice(i, i + AT_ONCE).map((named) =>
          fetch(`https://${host}/`, {
            headers: { [STOP_HEADER]: named },
            signal: AbortSignal.timeout(ANSWER_MS),
          }).catch((e: unknown) => {
            say(`  ${named}: ${(e as Error).message}; it's asked again`);
          }),
        ),
      );
    await sleep(LOOK_AGAIN_MS);
  }
  say("  no container runs");
}

/**
 * Quiet the instance `prefix`, which answers at `host`. Everything that could refuse it is asked, built and
 * uploaded before anything changes. If it stops partway, give it the record it kept (`earlier`) to carry on:
 * looked at afresh, a half-quiet instance would be taken for the one to go back to.
 */
export async function quiet(
  prefix: string,
  host: string,
  ports: QuietPorts,
  earlier?: Quieted,
): Promise<Quieted> {
  const { run, say, now, keep } = ports;
  let q: Quieted;
  if (earlier === undefined) {
    const { live, queues } = await examine(prefix, run);
    const ids = await upload(prefix, live, ports);
    say("  every quiet version is uploaded, and none is live yet");
    q = {
      prefix,
      versions: Object.fromEntries(
        [...live].map(([role, v]) => [role, v.id]),
      ) as Versions,
      quiet: ids,
      queues: queues
        .filter((x) => x.settings?.delivery_paused !== true)
        .map((x) => ({
          id: x.queue_id,
          name: x.queue_name,
          retentionS: x.settings?.message_retention_period ?? RETENTION_S,
        })),
      at: new Date(now()).toISOString(),
    };
    keep(q);
  } else {
    await sameStill(run, earlier);
    q = earlier;
  }

  await Promise.all(q.queues.map((x) => pause(run, x.id, true)));
  say(`  ${String(q.queues.length)} queues paused`);
  // Who calls before who's called, so nothing that still works meets a Worker that doesn't.
  for (const role of deployOrder().reverse()) {
    await serve(run, `${prefix}-${role}`, q.quiet[role]);
    say(`  ${prefix}-${role} is quiet`);
  }
  await stopContainers(
    host,
    await versionOf(run, `${prefix}-engine`, q.versions.engine),
    ports,
  );
  return q;
}

/** Deliver what `q`'s paused queues hold, and say what they'll have dropped by now. */
export async function unpause(
  q: Quieted,
  { run, say, now }: CfPorts,
): Promise<void> {
  const heldS = (now() - Date.parse(q.at)) / 1000;
  await Promise.all(q.queues.map((x) => pause(run, x.id, false)));
  for (const queue of q.queues)
    if (heldS > queue.retentionS)
      say(
        `  !! ${queue.name} was paused for longer than it keeps messages: those that waited from before are gone`,
      );
  say(`  ${String(q.queues.length)} queues deliver again`);
}

/** Undo `quiet`: every Worker back on the version it had, then its queues. It can be run again. */
export async function unquiet(q: Quieted, ports: CfPorts): Promise<void> {
  const { run, say } = ports;
  await sameStill(run, q);
  // Who's called before who calls.
  for (const role of deployOrder()) {
    await serve(run, `${q.prefix}-${role}`, q.versions[role]);
    say(`  ${q.prefix}-${role} is on ${q.versions[role]} again`);
  }
  await unpause(q, ports);
}
