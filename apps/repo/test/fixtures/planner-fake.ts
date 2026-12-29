// The engine's planner, for tests of what the Repo does with its answers. The real one
// (crates/workflow, in the engine's Worker) has its own tests, and tests/system runs both together.
// A workflow here is JSON: what it's said to plan to. It's read as YAML, of which JSON is a part, so a
// real workflow file plans too: its `on:` (a name, a list, or a map's keys, and a pull's `types`) says
// when it starts, and its jobs, whatever they say, are plain ones (`build` when there are none). So
// one file serves both this and what the Repo reads of `on:` itself (ci-triggers.ts). The turns are
// the real one's in the small: a job is ready once those it needs are over, skipped when one didn't
// succeed unless it's `always`.
import type * as Plan from "@githost/engine/plan";
import { parse } from "yaml";
import type * as PlanPort from "../../src/repo/plan-port.ts";

/** The real one's marks for what a run has only once it's made (plan.rs RUN_ID, RUN_NUMBER). */
const RUN_ID = "\u{e000}run_id\u{e000}";
const RUN_NUMBER = "\u{e000}run_number\u{e000}";

interface FakeJob {
  readonly needs?: readonly string[];
  /** A matrix of these values, as jobs `id (v)`; "late": made of the first need's `values` output. */
  readonly matrix?: readonly string[] | "late";
  readonly failFast?: boolean;
  readonly always?: boolean;
  /** Its `if` skips it, for this reason. */
  readonly skips?: string;
  readonly concurrency?: Plan.Group;
  readonly continues?: boolean;
  readonly secrets?: readonly string[];
  readonly allSecrets?: boolean;
  /** The size its `runs-on` names. */
  readonly instance?: Plan.Instance;
  /** `runs-on: self-hosted`: what it asks of a computer. */
  readonly computer?: Plan.Computer;
  /** Where it deploys. */
  readonly environment?: Pick<Plan.Deploys, "name" | "deployment">;
  readonly permissions?: { readonly [scope: string]: string };
  /** It calls the reusable workflow at this path, passing these of its secrets on: the called name, then its own. */
  readonly uses?: string;
  readonly pass?: { readonly [called: string]: string } | "inherit";
  readonly with?: Plan.JsonObject;
}

interface FakeWorkflow {
  readonly name?: string;
  /** The events that start it; every one when left out. A real file's name or map is read too. */
  readonly on?:
    | readonly string[]
    | string
    | { readonly [event: string]: unknown };
  /** It can't run, and why. */
  readonly error?: string;
  readonly concurrency?: Plan.Group;
  readonly jobs?: { readonly [id: string]: FakeJob };
}

/** A workflow file that plans to `w`. */
const workflow = (
  w: FakeWorkflow,
  path = ".github/workflows/ci.yml",
): { readonly path: string; readonly content: string } => ({
  path,
  content: JSON.stringify(w),
});

const made = (id: string, j: FakeJob, values: readonly string[]): Plan.Job[] =>
  values.map((v) => ({
    ...jobOf(id, j),
    key: `${id} (${v})`,
    name: `${id} (${v})`,
    matrix: { v },
    late: false,
  }));

const jobOf = (id: string, j: FakeJob): Plan.Job => ({
  id,
  key: id,
  name: id,
  needs: j.needs ?? [],
  permissions: j.permissions ?? { contents: "read" },
  matrix: {},
  strategy: j.matrix === undefined ? {} : { "fail-fast": j.failFast ?? true },
  late: j.matrix === "late" || j.uses !== undefined,
  ...(j.computer === undefined ? {} : { own: true }),
});

/** A call's jobs, keyed and named under the calling job's (plan.rs in_call), without its cap on permissions. */
const callOf = (id: string, j: FakeJob, called: FakeWorkflow): Plan.Job[] => {
  const call: Plan.Call = {
    via: id,
    key: id,
    name: id,
    path: j.uses ?? "",
    inputs: j.with ?? {},
    inherit: j.pass === "inherit",
    secrets: j.pass === undefined || j.pass === "inherit" ? {} : j.pass,
  };
  return Object.entries(called.jobs ?? {})
    .flatMap(([of, x]) =>
      Array.isArray(x.matrix)
        ? made(of, x, x.matrix as string[])
        : [jobOf(of, x)],
    )
    .map((m) => within(call, m));
};

const within = (call: Plan.Call, j: Plan.Job): Plan.Job => ({
  ...j,
  key: `${call.key} / ${j.key}`,
  name: `${call.name} / ${j.name}`,
  call,
});

/** A workflow file's content, JSON or YAML; anything but a map can't be planned. */
function read(content: string): FakeWorkflow {
  const w: unknown = parse(content);
  if (typeof w !== "object" || w === null || Array.isArray(w))
    throw new Error("not a workflow");
  return w;
}

/** The events `on:` names, as GitHub reads it: one, a list, or a map's keys; undefined: every one. */
function eventsOf(on: FakeWorkflow["on"]): readonly string[] | undefined {
  if (on === undefined) return undefined;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on as readonly string[];
  return Object.keys(on);
}

/**
 * Whether a pull's (pull_request's or pull_request_target's) or release's action is one of the `types` its `on:` names, as filter.rs judges:
 * a pull's opened, synchronize and reopened when it names none, and every release type (a release
 * without an action starts nothing). Anything else fires.
 */
function typeFires(on: FakeWorkflow["on"], e: Plan.Event): boolean {
  if (
    e.event !== "pull_request" &&
    e.event !== "pull_request_target" &&
    e.event !== "release"
  )
    return true;
  const f =
    typeof on === "object" && !Array.isArray(on)
      ? (on as { readonly [event: string]: unknown })[e.event]
      : undefined;
  const types =
    typeof f === "object" && f !== null && "types" in f
      ? (f as { readonly types: unknown }).types
      : undefined;
  if (e.event === "release")
    return (
      e.action !== undefined &&
      (!Array.isArray(types) || types.includes(e.action))
    );
  const action = e.pr?.action ?? "synchronize";
  return Array.isArray(types)
    ? types.includes(action)
    : ["opened", "synchronize", "reopened"].includes(action);
}

function start(i: Plan.Start): Plan.Started {
  const runs = i.files.flatMap((f): Plan.Run[] => {
    const w = read(f.content);
    const fires =
      i.only === undefined
        ? (eventsOf(w.on)?.includes(i.event.event) ?? true) &&
          typeFires(w.on, i.event)
        : i.only.includes(f.path);
    if (!fires) return [];
    return [
      {
        path: f.path,
        name: w.name ?? "CI",
        ...(w.error === undefined ? {} : { error: w.error }),
        ...(w.concurrency === undefined ? {} : { concurrency: w.concurrency }),
        title: "a subject",
        github: {
          repository: i.event.repo,
          sha: i.event.sha,
          ref: i.event.ref,
          actor: i.event.actor,
          server_url: i.event.serverUrl ?? "",
          run_id: RUN_ID,
          run_number: RUN_NUMBER,
          run_attempt: String(i.event.runAttempt ?? 1),
          // GitHub's webhook body, for an event the Repo judged itself (plan.rs lays it over).
          ...(i.event.payload === undefined ? {} : { event: i.event.payload }),
        },
        inputs: i.event.inputs ?? {},
        jobs: Object.entries(w.jobs ?? { build: {} }).flatMap(([id, j]) =>
          Array.isArray(j.matrix)
            ? made(id, j, j.matrix as string[])
            : [jobOf(id, j)],
        ),
        calls: Object.values(w.jobs ?? {}).flatMap((j) => j.uses ?? []),
      },
    ];
  });
  const others = i.files
    .filter((f) => !runs.some((r) => r.path === f.path))
    .map((f) => ({
      path: f.path,
      name: read(f.content).name ?? f.path,
    }));
  return { needsChanged: false, runs, others };
}

function step(i: Plan.Step): Plan.Stepped {
  const w = read(i.source);
  const called = new Map(
    (i.calls ?? []).flatMap((f) =>
      "why" in f ? [] : [[f.path, read(f.content)] as const],
    ),
  );
  const unread = new Map(
    (i.calls ?? []).flatMap((f) =>
      "why" in f ? [[f.path, f.why] as const] : [],
    ),
  );
  const jobs = i.jobs.map((j) => ({ ...j }));
  const out = {
    expand: [] as { key: string; jobs: Plan.Job[] }[],
    end: [] as {
      key: string;
      conclusion: "failure" | "cancelled" | "skipped";
      error?: string;
    }[],
    ready: [] as Plan.Ready[],
    cancel: [] as string[],
  };
  const result = (j: Plan.JobNow) =>
    j.conclusion === "failure" && j.continues === true
      ? "success"
      : j.conclusion;
  const sibling = (j: Plan.JobNow) =>
    j.strategy["fail-fast"] === true &&
    jobs.some(
      (q) =>
        q.id === j.id &&
        q.call?.key === j.call?.key &&
        q.key !== j.key &&
        q.state === "done" &&
        result(q) === "failure",
    );
  for (let changed = true; changed;) {
    changed = false;
    for (let n = 0; n < jobs.length; n++) {
      const j = jobs[n];
      if (j === undefined || j.state !== "waiting") continue;
      const file = j.call === undefined ? w : called.get(j.call.path);
      const def = file?.jobs?.[j.id] ?? {};
      const named = (q: Plan.JobNow): string =>
        q.call?.key === j.call?.key ? q.id : (q.call?.via ?? "");
      const needs = jobs.filter((q) => def.needs?.includes(named(q)) === true);
      const end = (
        conclusion: "cancelled" | "skipped",
        error?: string,
      ): void => {
        jobs[n] = { ...j, state: "done", conclusion };
        out.end.push({
          key: j.key,
          conclusion,
          ...(error === undefined ? {} : { error }),
        });
        changed = true;
      };
      if (i.cancelled || sibling(j)) end("cancelled");
      else if (unread.has(j.call?.path ?? "")) {
        jobs[n] = { ...j, state: "done", conclusion: "failure" };
        out.end.push({
          key: j.key,
          conclusion: "failure",
          error: unread.get(j.call?.path ?? "") ?? "",
        });
        changed = true;
      } else if (needs.some((q) => q.state !== "done")) continue;
      else if (
        def.always !== true &&
        needs.some((q) => result(q) !== "success")
      )
        end("skipped");
      else if (def.skips !== undefined) end("skipped", def.skips);
      else if (unread.has(def.uses ?? "")) {
        jobs[n] = { ...j, state: "done", conclusion: "failure" };
        out.end.push({
          key: j.key,
          conclusion: "failure",
          error: unread.get(def.uses ?? "") ?? "",
        });
        changed = true;
      } else if (j.late) {
        const values = JSON.parse(
          needs[0]?.outputs["values"] ?? "[]",
        ) as string[];
        const { call } = j;
        const its =
          def.uses !== undefined
            ? callOf(j.id, def, called.get(def.uses) ?? {})
            : made(j.id, def, values).map((m) =>
                call === undefined ? m : within(call, m),
              );
        out.expand.push({ key: j.key, jobs: its });
        jobs.splice(
          n,
          1,
          ...its.map((m): Plan.JobNow => ({
            ...m,
            state: "waiting",
            conclusion: null,
            continues: false,
            outputs: {},
          })),
        );
        changed = true;
        n--;
      } else {
        jobs[n] = { ...j, state: "active" };
        out.ready.push({
          key: j.key,
          needs: Object.fromEntries(
            (def.needs ?? []).map((id) => {
              const its = needs.filter((q) => named(q) === id);
              return [
                id,
                {
                  result:
                    its.map(result).find((r) => r !== "success") ?? "success",
                  outputs: Object.assign(
                    {},
                    ...its.map((q) => q.outputs),
                  ) as Plan.JsonObject,
                },
              ];
            }),
          ),
          ...(def.concurrency === undefined
            ? {}
            : { concurrency: def.concurrency }),
          continues: def.continues ?? false,
          secrets: (def.secrets ?? []).flatMap((name) =>
            j.call === undefined || j.call.inherit
              ? [name]
              : (j.call.secrets[name] ?? []),
          ),
          allSecrets: def.allSecrets ?? false,
          ...(def.instance === undefined ? {} : { instance: def.instance }),
          ...(def.computer === undefined ? {} : { computer: def.computer }),
          ...(def.environment === undefined
            ? {}
            : {
                environment: {
                  ...def.environment,
                  secrets: def.secrets ?? [],
                  allSecrets: def.allSecrets ?? false,
                },
              }),
        });
      }
    }
  }
  out.cancel = jobs
    .filter((j) => j.state === "active" && sibling(j))
    .map((j) => j.key);
  return out;
}

/** It plans JSON workflows; `asked` keeps what it was asked, and `down` fails every call. */
const fakePlanner = (log: {
  readonly asked: (Plan.Start | Plan.Step)[];
  readonly down: () => boolean;
  /** The workflows on github.com, by `uses`; one it hasn't isn't there. */
  readonly elsewhere: ReadonlyMap<
    string,
    { readonly commit: string; readonly content: string }
  >;
  readonly reads: string[][];
  readonly elsewhereDown: () => boolean;
  /** What another repository here answers. */
  readonly lent: PlanPort.Port["lent"];
}): PlanPort.Port => {
  const answer = <I extends Plan.Start | Plan.Step, T>(
    i: I,
    plan: (i: I) => T,
  ): Promise<Plan.Planned<T>> => {
    log.asked.push(i);
    if (log.down()) return Promise.reject(new Error("the planner is down"));
    try {
      return Promise.resolve({ ok: plan(i) });
    } catch (e) {
      return Promise.resolve({ error: String(e) });
    }
  };
  return {
    start: (i) => answer(i, start),
    step: (i) => answer(i, step),
    lent: log.lent,
    called: ({ uses }) => {
      log.reads.push([...uses]);
      if (log.down() || log.elsewhereDown())
        return Promise.reject(new Error("github.com is down"));
      return Promise.resolve({
        files: uses.map((u) => {
          const f = log.elsewhere.get(u);
          return f === undefined
            ? { uses: u, why: u + " isn't there" }
            : { uses: u, ...f };
        }),
      });
    },
  };
};

/** A planner for tests that start no run. */
const NO_PLANNER: PlanPort.Port = {
  start: () => Promise.reject(new Error("no planner in this test")),
  step: () => Promise.reject(new Error("no planner in this test")),
  lent: () => Promise.reject(new Error("no planner in this test")),
  called: () => Promise.reject(new Error("no planner in this test")),
};

export type { FakeJob, FakeWorkflow };
export { NO_PLANNER, fakePlanner, workflow };
