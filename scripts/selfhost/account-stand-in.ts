// A Cloudflare account for the tests of a move (quiet.test.ts, take-address.test.ts): `cf`'s answers for the
// instances in it, kept as state, so a test can compare the account before and after.
import { DEPLOYED, type Role } from "../../config/workers.ts";
import type { CfResult, RunOptions } from "./cf.ts";
import type {
  LiveExport,
  LiveVersion,
  Place,
  Quieted,
  QuietPorts,
} from "./quiet.ts";

export const object = (container?: string): LiveExport => ({
  type: "durable-object",
  storage: "sqlite",
  container,
});

export const version = (
  id: string,
  over: Partial<LiveVersion> = {},
): LiveVersion => ({
  id,
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  bindings: [{ type: "secret_text", name: "S" }],
  annotations: { "workers/tag": "c0ffee" },
  ...over,
});

/** The Durable Object one running container is in. */
export const RUNNING = "a".repeat(64);

/** What can differ between an instance before and after: what each Worker serves, and where; its queues. */
export interface State {
  serving: Record<string, string>;
  domains: Record<string, string[]>;
  routes: Record<string, string[]>;
  paused: string[];
}

export interface StandIn {
  readonly state: State;
  readonly versions: Map<string, LiveVersion[]>;
  readonly classes: { script: string; class: string }[];
  /** What was done, in order: reads aren't listed. */
  readonly log: string[];
  readonly said: string[];
  readonly kept: Quieted[];
  /** Objects whose containers run. */
  running: Set<string>;
  /** A command that has this in it fails, until it's cleared. */
  failOn: string | undefined;
  /** Uploaded versions lose their secrets. */
  loseSecrets: boolean;
  /** Containers stop when asked. */
  stops: boolean;
  later: (ms: number) => void;
  readonly ports: QuietPorts & { write: NonNullable<QuietPorts["write"]> };
}

/** An account with an instance per prefix, each at its address. */
export function standIn(instances: Readonly<Record<string, string>>): StandIn {
  let clock = Date.parse("2026-12-20T00:00:00Z");
  let uploads = 0;
  const a: StandIn = {
    state: { serving: {}, domains: {}, routes: {}, paused: [] },
    versions: new Map(),
    classes: [],
    log: [],
    said: [],
    kept: [],
    running: new Set(),
    failOn: undefined,
    loseSecrets: false,
    stops: true,
    later: (ms) => {
      clock += ms;
    },
    ports: {
      run: (args, opts) => Promise.resolve(run(args, opts)),
      say: (line) => void a.said.push(line),
      now: () => clock,
      keep: (q) => {
        a.kept.push(q);
        a.log.push("kept");
      },
      fetch: (url, init) => {
        const named = new Headers(init.headers).get("x-quiet-stop");
        if (named !== null) {
          a.log.push(`stop ${named} at ${new URL(url).host}`);
          if (a.stops) a.running.delete(named.split("/")[1] ?? "");
        }
        return Promise.resolve(new Response(null, { status: statusAt(url) }));
      },
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      write: (prefix, role, v, at) => JSON.stringify({ prefix, role, v, at }),
    },
  };
  for (const [prefix, host] of Object.entries(instances)) {
    for (const { role, apex } of DEPLOYED) {
      const worker = `${prefix}-${role}`;
      const engine = role === "engine";
      a.versions.set(worker, [
        version(
          `${worker}-1`,
          engine
            ? {
                exports: { JobDomain: object(`${prefix}-job`) },
                containers: [
                  { class_name: "JobDomain", name: `${prefix}-job` },
                ],
              }
            : {},
        ),
      ]);
      if (engine) a.classes.push({ script: worker, class: "JobDomain" });
      a.state.serving[worker] = `${worker}-1`;
      a.state.domains[worker] = domainsOf(role, host);
      a.state.routes[worker] = (apex ?? []).map((p) => host + p);
    }
  }

  /** What an address answers: 503 from a quiet Worker, 200 from any other, and 530 with none there. */
  const statusAt = (url: string): number => {
    const { host, pathname } = new URL(url);
    const matches = (pattern: string) =>
      pattern.endsWith("*")
        ? (host + pathname).startsWith(pattern.slice(0, -1))
        : pattern === host + pathname;
    const worker =
      Object.keys(a.state.routes).find((w) =>
        (a.state.routes[w] ?? []).some(matches),
      ) ??
      Object.keys(a.state.domains).find((w) =>
        (a.state.domains[w] ?? []).includes(host),
      );
    if (worker === undefined) return 530;
    return a.state.serving[worker]?.includes("quiet") === true ? 503 : 200;
  };

  const run = (args: string[], opts: RunOptions = {}): CfResult => {
    const line = args.join(" ");
    if (a.failOn !== undefined && line.includes(a.failOn))
      return { code: 1, stdout: "", stderr: "[10000] refused" };
    return {
      code: 0,
      stdout: JSON.stringify(answer(args, opts)),
      stderr: "",
    };
  };
  const answer = (args: string[], opts: RunOptions): unknown => {
    const after = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const worker = after("--worker");
    const project = () =>
      JSON.parse(opts.cwd ?? "{}") as {
        prefix: string;
        role: Role;
        v: LiveVersion;
        at?: Place;
      };
    const { state } = a;
    switch (args.slice(0, 3).join(" ")) {
      case "durable-objects namespaces list":
        return a.classes;
      case "workers deployments list":
        return {
          deployments: [
            {
              versions: [
                { version_id: state.serving[worker], percentage: 100 },
              ],
            },
          ],
        };
      case "workers versions get":
        return a.versions.get(worker)?.find((v) => v.id === args[3]);
      case "workers versions list":
        return a.versions.get(worker);
      case "workers versions create": {
        const { prefix, role, v } = project();
        uploads += 1;
        a.versions.get(`${prefix}-${role}`)?.unshift({
          ...v,
          id: `${prefix}-${role}-quiet-${String(uploads)}`,
          bindings: a.loseSecrets ? [] : v.bindings,
          annotations: { "workers/tag": after("--tag") },
        });
        return {};
      }
      case "workers deployments create": {
        const [to] = JSON.parse(after("--versions")) as {
          version_id: string;
        }[];
        state.serving[worker] = to?.version_id ?? "";
        a.log.push(`${worker} serves ${to?.version_id ?? ""}`);
        return {};
      }
      case "workers triggers deploy": {
        const { prefix, role, at = { domains: [], routes: [] } } = project();
        const me = `${prefix}-${role}`;
        for (const [w, has] of Object.entries(state.routes))
          if (w !== me && has.some((r) => at.routes.includes(r)))
            throw new Error(`a route of ${me}'s is already ${w}'s`);
        if (at.routes.length > 0) state.routes[me] = [...at.routes];
        if (at.domains.length > 0) giveDomains(state, me, at.domains);
        a.log.push(`${me} is at ${[...at.domains, ...at.routes].join(" ")}`);
        return {};
      }
      case "containers applications list":
        return Object.keys(instances).map((p) => ({
          id: `${p}-app`,
          name: `${p}-job`,
        }));
      case "containers applications instances":
        return [...a.running].map((id) => ({ id }));
    }
    switch (args.slice(0, 2).join(" ")) {
      case "workers list":
        return Object.entries(state.domains).map(([name, has]) => ({
          name,
          references: { domains: has.map((hostname) => ({ hostname })) },
        }));
      case "queues list":
        return Object.keys(instances).flatMap((p) =>
          ["wake", "dead"].map((q) => ({
            queue_id: `${p}-${q}-id`,
            queue_name: `${p}-${q}`,
            settings: {
              message_retention_period: 60,
              delivery_paused: state.paused.includes(`${p}-${q}-id`),
            },
          })),
        );
      case "queues edit": {
        const id = args[2] ?? "";
        const held = after("--settings-delivery-paused") === "true";
        state.paused = state.paused.filter((q) => q !== id);
        if (held) state.paused.push(id);
        a.log.push(`${id} ${held ? "paused" : "delivers"}`);
        return {};
      }
      default:
        throw new Error(`the stand-in doesn't know cf ${args.join(" ")}`);
    }
  };
  return a;
}

export const domainsOf = (role: Role, host: string): string[] =>
  role === "web"
    ? [host, `www.${host}`]
    : role === "api" || role === "mcp"
      ? [`${role}.${host}`]
      : [];

/** `worker` has exactly these hostnames, taken from whoever did. */
export function giveDomains(
  state: State,
  worker: string,
  domains: readonly string[],
): void {
  for (const [w, has] of Object.entries(state.domains))
    state.domains[w] = has.filter((h) => !domains.includes(h));
  state.domains[worker] = [...domains];
}
