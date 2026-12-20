// Quieting an instance and undoing it, against a stand-in for `cf`: what's asked first, what's kept before
// anything changes, the order, and that it stops rather than go on with a container running.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKERS, type Role } from "../../config/workers.ts";
import type { CfResult } from "./cf.ts";
import { root } from "./images.ts";
import {
  DOORS,
  quiet,
  quietEntry,
  quietProblem,
  unquiet,
  type LiveExport,
  type LiveVersion,
  type Quieted,
} from "./quiet.ts";

const object = (container?: string): LiveExport => ({
  type: "durable-object",
  storage: "sqlite",
  container,
});
const version = (
  id: string,
  exports: Record<string, LiveExport> = {},
  containers: LiveVersion["containers"] = [],
): LiveVersion => ({
  id,
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  exports,
  containers,
});
const job = { class_name: "JobDomain", name: "old-job", images: {} };

void test("the quiet entry has every class and door, and names the classes with containers", () => {
  const entry = quietEntry(
    "engine",
    version("e", { JobDomain: object("old-job"), Plain: object() }, [job]),
  );
  for (const line of [
    "export class JobDomain extends QuietObject {}",
    "export class Plain extends QuietObject {}",
    "export class JobEgress extends QuietDoor {}",
    'stops = ["JobDomain"];',
  ])
    assert.ok(entry.includes(line), line);
  assert.match(
    quietEntry("repo", version("r", { Beacon: { type: "worker" } })),
    /export class Beacon extends QuietDoor/,
  );
});

void test("the doors are the engine's own, but local development's", () => {
  const source = readFileSync(join(root, "apps/engine/src/index.ts"), "utf8");
  const named = [
    ...source.matchAll(/export class (\w+) extends WorkerEntrypoint/g),
  ].map((m) => String(m[1]));
  assert.deepEqual(
    [...(DOORS.engine ?? []), "AgentContainerDoor"].sort(),
    named.sort(),
  );
});

void test("a class the account and the version disagree on refuses", () => {
  const v = version("v", { A: object(), B: object() });
  assert.equal(quietProblem("w", v, ["B", "A"]), undefined);
  assert.match(quietProblem("w", v, ["A"]) ?? "", /declares A, B.*has A$/);
  assert.match(quietProblem("w", v, ["A", "B", "C"]) ?? "", /has A, B, C$/);
  for (const e of [
    { type: "workflow" },
    { type: "durable-object", storage: "legacy-kv" },
    { type: "durable-object", state: "deleted" },
    object("old-job"),
  ])
    assert.ok(quietProblem("w", version("v", { A: e }), ["A"]) !== undefined);
});

/** An account with the instance `old`, whose `cf` answers as Cloudflare's does. */
function account(over: { stops?: boolean; failOn?: string } = {}) {
  const log: string[] = [];
  const live: Partial<Record<Role, LiveVersion>> = {
    engine: version("engine-1", { JobDomain: object("old-job") }, [job]),
  };
  const of = (worker: string) => {
    const role = worker.slice("old-".length) as Role;
    return live[role] ?? version(`${role}-1`);
  };
  let tag = "";
  let clock = Date.parse("2026-12-20T00:00:00Z");
  let running = ["a".repeat(64)];
  const kept: Quieted[] = [];
  const answer = (args: string[]): unknown => {
    const after = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const worker = after("--worker");
    switch (args.slice(0, 3).join(" ")) {
      case "durable-objects namespaces list":
        return [
          { script: "old-engine", class: "JobDomain" },
          { script: "other-engine", class: "Theirs" },
        ];
      case "workers deployments list":
        return {
          deployments: [{ versions: [{ version_id: of(worker).id }] }],
        };
      case "workers versions get":
        return of(worker);
      case "workers versions create":
        tag = after("--tag");
        return {};
      case "workers versions list":
        return [
          { id: "elsewhere", annotations: {} },
          { id: `${worker}-quiet`, annotations: { "workers/tag": tag } },
        ];
      case "workers deployments create":
        assert.equal(after("--durable-objects-code-update-mode"), "immediate");
        log.push(
          `${worker} → ${(JSON.parse(after("--versions")) as { version_id: string }[])[0]?.version_id ?? ""}`,
        );
        return {};
      case "containers applications list":
        return [{ id: "app", name: "old-job" }];
      case "containers applications instances":
        return running.map((id) => ({ id }));
      default:
        if (args[0] === "queues" && args[1] === "list")
          return [
            {
              queue_id: "q1",
              queue_name: "old-wake",
              settings: { message_retention_period: 60 },
            },
            {
              queue_id: "q2",
              queue_name: "old-dead",
              settings: { delivery_paused: true },
            },
            { queue_id: "q3", queue_name: "other-wake" },
          ];
        if (args[0] === "queues" && args[1] === "edit") {
          log.push(
            `${args[2] ?? ""} ${after("--settings-delivery-paused") === "true" ? "paused" : "delivers"}`,
          );
          return {};
        }
        throw new Error(`unexpected cf ${args.join(" ")}`);
    }
  };
  const run = (args: string[]): Promise<CfResult> =>
    Promise.resolve(
      over.failOn !== undefined && args.join(" ").includes(over.failOn)
        ? { code: 1, stdout: "", stderr: "[10000] refused" }
        : { code: 0, stdout: JSON.stringify(answer(args)), stderr: "" },
    );
  const said: string[] = [];
  const ports = {
    run,
    say: (line: string) => void said.push(line),
    now: () => clock,
    keep: (q: Quieted) => {
      kept.push(q);
      log.push("kept");
    },
    fetch: (url: string, init: RequestInit) => {
      const named = new Headers(init.headers).get("x-quiet-stop");
      log.push(`stop ${url} ${named ?? ""}`);
      if (over.stops !== false) running = [];
      return Promise.resolve(new Response(null, { status: 503 }));
    },
    sleep: (ms: number) => {
      clock += ms;
      return Promise.resolve();
    },
    write: () => "/quiet",
  };
  return {
    log,
    said,
    kept,
    ports,
    live,
    later: (ms: number) => {
      clock += ms;
    },
  };
}

void test("quiets: what undoes it is kept first, queues, callers before called, then containers", async () => {
  const a = account();
  const q = await quiet("old", "git.example.com", a.ports);
  assert.deepEqual(a.kept, [q]);
  assert.equal(Object.keys(q.versions).length, WORKERS.length);
  assert.equal(q.versions.engine, "engine-1");
  assert.deepEqual(a.log.slice(0, 2), ["kept", "q1 paused"]);
  const served = a.log.filter((l) => l.includes("→"));
  assert.equal(served.length, WORKERS.length);
  assert.ok(
    served.indexOf("old-web → old-web-quiet") <
      served.indexOf("old-repo → old-repo-quiet"),
  );
  assert.equal(
    a.log.at(-1),
    `stop https://git.example.com/ JobDomain/${"a".repeat(64)}`,
  );
});

void test("nothing changes when a class differs or an upload fails", async () => {
  const differs = account();
  differs.live.repo = version("repo-1", { Gone: object() });
  await assert.rejects(quiet("old", "h", differs.ports), /old-repo.*Gone/);
  const fails = account({ failOn: "versions create" });
  await assert.rejects(quiet("old", "h", fails.ports), /refused/);
  assert.deepEqual([differs.log, fails.log], [[], []]);
});

void test("a container that won't stop stops the move, and it can still be undone", async () => {
  const a = account({ stops: false });
  await assert.rejects(quiet("old", "h", a.ports), /still run: JobDomain/);
  assert.equal(a.kept.length, 1);
});

void test("undo puts every version back, then only the queues it paused, and says what they lost", async () => {
  const a = account();
  const q = await quiet("old", "h", a.ports);
  a.log.length = 0;
  a.later(61_000);
  await unquiet(q, a.ports);
  assert.equal(a.log.length, WORKERS.length + 1);
  assert.ok(a.log.includes("old-engine → engine-1"));
  assert.ok(
    a.log.indexOf("old-repo → repo-1") < a.log.indexOf("old-web → web-1"),
  );
  assert.equal(a.log.at(-1), "q1 delivers");
  assert.ok(a.said.some((l) => l.includes("old-wake was paused for longer")));
});

void test("undo with a version missing changes nothing after it", async () => {
  const a = account();
  await assert.rejects(
    unquiet(
      { prefix: "old", versions: {}, queues: [], at: "2026-12-20T00:00:00Z" },
      a.ports,
    ),
    /no version is kept/,
  );
  assert.deepEqual(a.log, []);
});
