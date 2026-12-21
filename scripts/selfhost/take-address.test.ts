// Moving an address between two instances of a stand-in account: that it ends where it should, that a stop
// anywhere can be carried on from or undone, and that nothing starts while something stands in the way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apexOwner, DEPLOYED } from "../../config/workers.ts";
import {
  domainsOf,
  giveDomains,
  RUNNING,
  standIn,
  type StandIn,
} from "./account-stand-in.ts";
import { quietWorkers } from "./quiet.ts";
import {
  ASKED,
  moveNotes,
  moveProblems,
  takeAddress,
  undoTakeAddress,
  waitingToBePublic,
  type Move,
  type MoveOf,
  type MovePorts,
} from "./take-address.ts";

const ADDRESS = "git.example.com";
const OWN = "restored.example.com";
const M: MoveOf = {
  address: ADDRESS,
  own: OWN,
  from: "old",
  to: "new",
  zone: "example.com",
  commit: "c0ffee",
  namespace: "3001",
};

/** The two instances, and the ports of a move between them. `new` is deployed as a deploy would leave it. */
function two(): {
  a: StandIn;
  ports: MovePorts;
  file: { move: Move | undefined };
  hosts: string[];
} {
  const a = standIn({ old: ADDRESS, new: OWN });
  const file: { move: Move | undefined } = { move: undefined };
  const hosts: string[] = [];
  const ports: MovePorts = {
    ...a.ports,
    load: () => file.move,
    save: (m) => {
      file.move = structuredClone(m);
    },
    deploy: () => {
      a.log.push("deploy");
      for (const { role, apex } of DEPLOYED) {
        const me = `new-${role}`;
        const wants = (apex ?? []).map((p) => ADDRESS + p);
        for (const [w, has] of Object.entries(a.state.routes))
          if (w !== me && has.some((r) => wants.includes(r)))
            return Promise.resolve(1);
        a.state.serving[me] = `${me}-1`;
        if (wants.length > 0) a.state.routes[me] = wants;
        if (domainsOf(role, ADDRESS).length > 0)
          giveDomains(a.state, me, domainsOf(role, ADDRESS));
        if (a.failOn === `deploy ${role}`) return Promise.resolve(1);
      }
      return Promise.resolve(0);
    },
    setOwn: (h) => void hosts.push(h),
    signIn: () => Promise.resolve({ name: "user", ok: true, detail: "200" }),
    api: () => Promise.resolve(undefined),
  };
  return { a, ports, file, hosts };
}

/** What the old instance is, wherever the new one stands. */
const old = ({ state }: StandIn) =>
  structuredClone({
    of: Object.fromEntries(
      DEPLOYED.map(({ role }) => [
        role,
        [
          state.serving[`old-${role}`],
          state.domains[`old-${role}`],
          state.routes[`old-${role}`],
        ],
      ]),
    ),
    paused: state.paused.filter((q) => q.startsWith("old-")),
  });

void test("the address moves: the old instance is quiet and off it, the new one has all of it", async () => {
  const { a, ports, file } = two();
  a.running.add(RUNNING);
  assert.deepEqual(await moveProblems(M, ports), []);
  await takeAddress(M, ports);
  assert.equal(file.move?.stage, "moved");
  for (const { role, apex } of DEPLOYED) {
    assert.match(a.state.serving[`old-${role}`] ?? "", /quiet/);
    assert.deepEqual(a.state.domains[`old-${role}`], []);
    assert.deepEqual(a.state.domains[`new-${role}`], domainsOf(role, ADDRESS));
    assert.deepEqual(
      a.state.routes[`new-${role}`],
      (apex ?? []).map((p) => ADDRESS + p),
    );
  }
  // Quiet before anything moves, and stopped at the address while it was still the old instance's.
  assert.ok(
    a.log.indexOf(`stop JobDomain/${RUNNING} at ${ADDRESS}`) <
      a.log.findIndex((l) => l.includes("parked")),
  );
  await assert.rejects(takeAddress(M, ports), /has git.example.com already/);
});

void test("undone, the old instance is as it was, and the new one is quiet with no part of the address", async () => {
  const { a, ports, file, hosts } = two();
  const before = old(a);
  await takeAddress(M, ports);
  await undoTakeAddress(M, ports);
  assert.deepEqual(old(a), before);
  assert.equal(file.move?.stage, "undone");
  assert.deepEqual(hosts, [OWN]);
  for (const { role } of DEPLOYED) {
    assert.match(a.state.serving[`new-${role}`] ?? "", /quiet/);
    assert.ok(
      ![
        ...(a.state.domains[`new-${role}`] ?? []),
        ...(a.state.routes[`new-${role}`] ?? []),
      ].some((x) => x.includes(ADDRESS)),
    );
  }
});

void test("a stop anywhere can be carried on from, and undone", async () => {
  for (const failOn of [
    "deployments create --worker old-auth",
    "triggers deploy",
    "deploy auth",
    "deploy web",
  ]) {
    const on = two();
    on.a.failOn = failOn;
    await assert.rejects(takeAddress(M, on.ports), Error, failOn);
    on.a.failOn = undefined;
    await takeAddress(M, on.ports);
    assert.equal(on.file.move?.stage, "moved", failOn);

    const back = two();
    const before = old(back.a);
    back.a.failOn = failOn;
    await assert.rejects(takeAddress(M, back.ports), Error, failOn);
    back.a.failOn = undefined;
    await undoTakeAddress(M, back.ports);
    assert.deepEqual(old(back.a), before, failOn);
  }
});

void test("an undo that stops can be run again, and can't be moved on from", async () => {
  for (const failOn of [
    "deployments create --worker new-auth",
    "triggers deploy",
    "deployments create --worker old-auth",
  ]) {
    const { a, ports } = two();
    const before = old(a);
    await takeAddress(M, ports);
    a.failOn = failOn;
    await assert.rejects(undoTakeAddress(M, ports), Error, failOn);
    a.failOn = undefined;
    await assert.rejects(takeAddress(M, ports), /being undone/);
    await undoTakeAddress(M, ports);
    assert.deepEqual(old(a), before, failOn);
  }
});

void test("undoing a move that only quieted the old instance leaves the new one working", async () => {
  const { a, ports } = two();
  a.failOn = "deployments create --worker old-engine";
  await assert.rejects(takeAddress(M, ports));
  a.failOn = undefined;
  await undoTakeAddress(M, ports);
  assert.equal(a.state.serving["new-web"], "new-web-1");
  assert.deepEqual(a.state.domains["new-web"], [OWN, `www.${OWN}`]);
});

void test("a move in the middle leaves the old instance known to be quiet, and an undone one only the new", async () => {
  const { a, ports } = two();
  assert.deepEqual(await quietWorkers("old", ports.run), []);
  assert.deepEqual(await quietWorkers("nobody", ports.run), []);
  a.failOn = "deployments create --worker old-auth";
  await assert.rejects(takeAddress(M, ports));
  const some = await quietWorkers("old", ports.run);
  assert.ok(some.length > 0 && some.length < DEPLOYED.length);
  a.failOn = undefined;
  await takeAddress(M, ports);
  assert.equal((await quietWorkers("old", ports.run)).length, DEPLOYED.length);
  assert.deepEqual(await quietWorkers("new", ports.run), []);
  await undoTakeAddress(M, ports);
  assert.deepEqual(await quietWorkers("old", ports.run), []);
  assert.equal((await quietWorkers("new", ports.run)).length, DEPLOYED.length);
});

void test("every Worker with a path of its own on the host is asked there", () => {
  const owners = ASKED.filter((url) => url.startsWith("https://*/")).map(
    (url) => apexOwner(url.slice("https://*".length)),
  );
  for (const { role, apex } of DEPLOYED)
    if (apex !== undefined) assert.ok(owners.includes(role), role);
});

void test("a path that answers otherwise than at the new instance's own address stops the move from passing", async () => {
  const { ports, file } = two();
  const lost: MovePorts = {
    ...ports,
    fetch: (url, init) =>
      url === `https://${ADDRESS}/mcp`
        ? Promise.resolve(new Response(null, { status: 404 }))
        : ports.fetch(url, init),
  };
  const said: string[] = [];
  await assert.rejects(
    takeAddress(M, { ...lost, say: (l) => said.push(l) }),
    /not all of git\.example\.com answers/,
  );
  assert.ok(
    said.some((l) => l.includes("/mcp answers 404, not 200")),
    said.join("\n"),
  );
  assert.equal(file.move?.stage, "moving");
  await takeAddress(M, ports);
  assert.equal(file.move.stage, "moved");
});

void test("what stands in the way is said, all of it, and nothing changes", async () => {
  const { a, ports } = two();
  giveDomains(a.state, "shop", [`api.${ADDRESS}`]);
  a.state.serving["new-repo"] = "new-repo-0";
  a.versions.get("new-repo")?.push({
    ...a.versions.get("new-repo")![0]!,
    id: "new-repo-0",
    annotations: { "workers/tag": "0ldc0de" },
  });
  a.versions.set("new-web", [
    {
      ...a.versions.get("new-web")![0]!,
      bindings: [
        {
          type: "ratelimit",
          name: "AnonLimiter",
          ...{ namespace_id: "3101" },
        },
      ],
    },
  ]);
  for (const prefix of ["old", "new"]) {
    const v = a.versions.get(`${prefix}-engine`)![0]!;
    a.versions.set(`${prefix}-engine`, [
      {
        ...v,
        exports: {
          BackupDomain: {
            type: "durable-object",
            storage: "sqlite",
            container: `${prefix}-job`,
          },
        },
        containers: [{ class_name: "BackupDomain", name: `${prefix}-job` }],
      },
    ]);
  }
  for (const c of a.classes) c.class = "BackupDomain";
  a.running.add(RUNNING);
  const problems = (await moveProblems(M, ports)).join("\n");
  for (const why of [
    /api\.git\.example\.com is shop's, not old-api's/,
    /new-repo serves new-repo-0, uploaded from 0ldc0de/,
    /give --namespace 3101/,
    /old is being backed up/,
    /new is being backed up/,
  ])
    assert.match(problems, why);
  assert.deepEqual(a.log, []);
});

void test("every address the move will expect to answer has to work at the new instance first", async () => {
  const { a, ports } = two();
  const broken: MovePorts = {
    ...ports,
    fetch: (url, init) =>
      url === `https://${OWN}/mcp`
        ? Promise.reject(new Error("connection refused"))
        : url === `https://api.${OWN}/api/v3/meta`
          ? Promise.resolve(new Response(null, { status: 502 }))
          : ports.fetch(url, init),
  };
  const problems = (await moveProblems(M, broken)).join("\n");
  assert.match(
    problems,
    /https:\/\/restored\.example\.com\/mcp answers no answer \(connection refused\)/,
  );
  assert.match(
    problems,
    /https:\/\/api\.restored\.example\.com\/api\/v3\/meta answers 502/,
  );
  assert.deepEqual(a.log, []);
});

void test("the repositories still waiting to be made public are named", async () => {
  const api = (path: string) =>
    Promise.resolve(
      path === "/api/admin/restore"
        ? { wasPublic: ["acme/open", "acme/waiting"] }
        : { private: path.endsWith("waiting") },
    );
  const waiting = await waitingToBePublic(api);
  assert.deepEqual(waiting, ["acme/waiting"]);
  assert.match(moveNotes(M, waiting).join("\n"), /acme\/waiting/);
  assert.equal(
    await waitingToBePublic(() => Promise.resolve(undefined)),
    undefined,
  );
});
