// Quieting an instance and undoing it, against a stand-in account: what's asked first, what's kept before
// anything changes, the order, that a second run still knows the way back, and that it stops rather than go on
// with a container running.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEPLOYED } from "../../config/workers.ts";
import {
  object,
  RUNNING,
  standIn,
  version,
  type StandIn,
} from "./account-stand-in.ts";
import { root } from "./images.ts";
import { DOORS, quiet, quietEntry, quietProblem, unquiet } from "./quiet.ts";

const HOST = "git.example.com";
const account = (): StandIn => standIn({ old: HOST, other: "other.example" });
const job = { class_name: "JobDomain", name: "old-job", images: {} };

void test("the quiet entry has every class and door, and names the classes with containers", () => {
  const entry = quietEntry(
    "engine",
    version("e", {
      exports: { JobDomain: object("old-job"), Plain: object() },
      containers: [job],
    }),
  );
  for (const line of [
    "export class JobDomain extends QuietObject {}",
    "export class Plain extends QuietObject {}",
    "export class JobEgress extends QuietDoor {}",
    'stops = ["JobDomain"];',
  ])
    assert.ok(entry.includes(line), line);
  assert.match(
    quietEntry(
      "repo",
      version("r", { exports: { Beacon: { type: "worker" } } }),
    ),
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
  const v = version("v", { exports: { A: object(), B: object() } });
  assert.equal(quietProblem("w", v, ["B", "A"]), undefined);
  assert.match(quietProblem("w", v, ["A"]) ?? "", /declares A, B.*has A$/);
  assert.match(quietProblem("w", v, ["A", "B", "C"]) ?? "", /has A, B, C$/);
  for (const e of [
    { type: "workflow" },
    { type: "durable-object", storage: "legacy-kv" },
    { type: "durable-object", state: "deleted" },
    object("old-job"),
  ])
    assert.ok(
      quietProblem("w", version("v", { exports: { A: e } }), ["A"]) !==
        undefined,
    );
});

void test("quiets: what undoes it is kept first, queues, callers before called, then containers", async () => {
  const a = account();
  a.running.add(RUNNING);
  const q = await quiet("old", HOST, a.ports);
  assert.deepEqual(a.kept, [q]);
  assert.equal(q.versions.engine, "old-engine-1");
  assert.deepEqual(a.log.slice(0, 3), [
    "kept",
    "old-wake-id paused",
    "old-dead-id paused",
  ]);
  const served = a.log.filter((l) => l.includes(" serves "));
  assert.equal(served.length, DEPLOYED.length);
  const at = (worker: string) =>
    served.findIndex((l) => l.startsWith(`${worker} `));
  assert.ok(
    at("old-web") < at("old-repo") && at("old-repo") < at("old-engine"),
  );
  assert.equal(a.log.at(-1), `stop JobDomain/${RUNNING} at ${HOST}`);
  assert.equal(a.state.serving["other-web"], "other-web-1");
});

void test("nothing changes when it's refused before it begins", async () => {
  const refuses = async (change: (a: StandIn) => void, why: RegExp) => {
    const a = account();
    change(a);
    await assert.rejects(quiet("old", HOST, a.ports), why);
    assert.deepEqual(a.log, []);
  };
  await refuses(
    (a) => a.classes.push({ script: "old-repo", class: "Gone" }),
    /old-repo.*Gone/,
  );
  await refuses((a) => {
    a.failOn = "versions create";
  }, /refused/);
  await refuses((a) => {
    a.loseSecrets = true;
  }, /lost its secrets S/);
  await refuses(
    (a) => a.running.add("2f1c0c1e-0000-4000-8000-000000000000"),
    /not by its object's id/,
  );
});

void test("a container listed late is stopped too", async () => {
  const a = account();
  const sleep = a.ports.sleep;
  let slept = 0;
  await quiet("old", HOST, {
    ...a.ports,
    sleep: (ms) => {
      slept += 1;
      if (slept === 1) a.running.add(RUNNING);
      return sleep(ms);
    },
  });
  assert.equal(a.running.size, 0);
});

void test("a container that won't stop stops the move, and it can still be undone", async () => {
  const a = account();
  const before = structuredClone(a.state);
  a.running.add(RUNNING);
  a.stops = false;
  await assert.rejects(quiet("old", HOST, a.ports), /still run: JobDomain/);
  await unquiet(a.kept[0]!, a.ports);
  assert.deepEqual(a.state, before);
});

void test("stopped halfway, run again and undone, everything is as it was", async () => {
  const a = account();
  a.state.paused.push("old-dead-id");
  const before = structuredClone(a.state);
  a.failOn = "deployments create --worker old-repo";
  await assert.rejects(quiet("old", HOST, a.ports), /refused/);
  a.failOn = undefined;
  // Looked at afresh, it would be taken for what to go back to.
  await assert.rejects(quiet("old", HOST, a.ports), /quiet already/);
  const q = await quiet("old", HOST, a.ports, a.kept[0]);
  assert.equal(a.kept.length, 1);
  assert.ok(
    DEPLOYED.every((w) => /quiet/.test(a.state.serving[`old-${w.role}`] ?? "")),
  );
  await unquiet(q, a.ports);
  assert.deepEqual(a.state, before);
});

void test("undo says what its queues dropped, and leaves one it didn't pause", async () => {
  const a = account();
  a.state.paused.push("old-dead-id");
  const q = await quiet("old", HOST, a.ports);
  a.later(61_000);
  await unquiet(q, a.ports);
  assert.deepEqual(a.state.paused, ["old-dead-id"]);
  assert.ok(a.said.some((l) => l.includes("old-wake was paused for longer")));
});

void test("a deploy since it was quieted is never undone or carried on over", async () => {
  const a = account();
  const q = await quiet("old", HOST, a.ports);
  a.state.serving["old-repo"] = "old-repo-2";
  a.log.length = 0;
  await assert.rejects(unquiet(q, a.ports), /old-repo serves old-repo-2/);
  await assert.rejects(quiet("old", HOST, a.ports, q), /was deployed after/);
  assert.deepEqual(a.log, []);
});
