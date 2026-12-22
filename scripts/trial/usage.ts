// What one instance used at Cloudflare between two times, and what that costs before anything the plan includes.
//
//   node scripts/trial/usage.ts --host trial.example.com --prefix trial --from <ISO time> --to <ISO time>
//   … --directory   only who answered the directory's reads: its primary or a replica, and in which region
//
// It only reads. CF_ANALYTICS_TOKEN is an API token that can read the account's analytics ("Account Analytics:
// Read"); neither it nor the account's id is printed. Cloudflare's figures are a few minutes behind.
//
// The prices are docs/selfhost/deploy.md's ("Cost"), which has what this measured. It leaves out what's stored,
// which it prints apart, and the Workers' logs, which Cloudflare bills by the GB.
import { parseArgs } from "node:util";
import { jsonOf, realCf } from "../selfhost/cf.ts";
import { validHost } from "../selfhost/config.ts";
import { zoneOf, type Zone } from "../selfhost/zone.ts";

const { values: flags } = parseArgs({
  options: {
    host: { type: "string", default: "" },
    prefix: { type: "string", default: "" },
    from: { type: "string", default: "" },
    to: { type: "string", default: "" },
    directory: { type: "boolean", default: false },
  },
});
const { host, prefix, from, to } = flags;
const hours = (Date.parse(to) - Date.parse(from)) / 3_600_000;
if (!validHost(host) || prefix === "" || !(hours > 0))
  throw new Error(
    "--host <hostname> --prefix <name> --from <time> --to <time>",
  );
const token = process.env["CF_ANALYTICS_TOKEN"] ?? "";
if (token === "")
  throw new Error("CF_ANALYTICS_TOKEN: a token that reads account analytics");

const cf = realCf();
const zone = await zoneOf(host, async (name) =>
  jsonOf<Zone[]>(
    await cf.run(["zones", "list", "--name", name]),
    "cf zones list",
  ),
);
if (zone === undefined) throw new Error(`no zone holds ${host}`);
const account = zone.account.id;
cf.setAccount(account);

/** Every row of a list, a page at a time where it has pages. */
async function list<T>(what: readonly string[], paged = true): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const got = jsonOf<T[]>(
      await cf.run([
        ...what,
        ...(paged ? ["--page", String(page), "--per-page", "100"] : []),
      ]),
      `cf ${what.join(" ")}`,
    );
    rows.push(...got);
    if (!paged || got.length < 100) return rows;
  }
}
const mine = (name: string): boolean => name.startsWith(`${prefix}-`);

interface Group {
  readonly sum: Readonly<Record<string, number>>;
  readonly max: Readonly<Record<string, number>>;
  readonly dimensions: Readonly<Record<string, string>>;
}
interface Answer {
  readonly data?: { viewer: { accounts: { rows: Partial<Group>[] }[] } } | null;
  readonly errors?: readonly { message: string }[] | null;
}
const PAGE = 9999;

/** One of Cloudflare's datasets over the stretch, as its GraphQL API groups it. */
async function groups(
  set: string,
  filter: Readonly<Record<string, string | readonly string[]>>,
  ask: string,
): Promise<Group[]> {
  const where = Object.entries({
    datetime_geq: from,
    datetime_lt: to,
    ...filter,
  })
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: `query($a: string!) { viewer { accounts(filter: {accountTag: $a}) { rows: ${set}(limit: ${String(PAGE)}, filter: {${where}}) { ${ask} } } } }`,
      variables: { a: account },
    }),
  });
  const d = (await r.json()) as Answer;
  const rows = d.data?.viewer.accounts[0]?.rows;
  if (rows === undefined)
    throw new Error(
      `${set}: ${JSON.stringify(d.errors ?? r.status).replaceAll(account, "<account>")}`,
    );
  if (rows.length === PAGE) throw new Error(`${set}: more than one page`);
  return rows.map((x) => ({ sum: {}, max: {}, dimensions: {}, ...x }));
}
const total = (rows: readonly Group[], what: string): number =>
  rows.reduce((n, r) => n + (r.sum[what] ?? r.max[what] ?? 0), 0);
const by = (r: Group, what: string): string => r.dimensions[what] ?? "";

const databases = (
  await list<{ uuid: string; name: string }>(["d1", "list"])
).filter((d) => mine(d.name));

if (flags.directory) {
  const directory = databases.find((d) => d.name === `${prefix}-directory`);
  if (directory === undefined) throw new Error(`no ${prefix}-directory`);
  for (const r of await groups(
    "d1AnalyticsAdaptiveGroups",
    { databaseId: directory.uuid },
    "sum { readQueries writeQueries } dimensions { databaseRole servedByRegion }",
  ))
    console.log(
      `${by(r, "servedByRegion")} ${by(r, "databaseRole")}: ${String(r.sum["readQueries"])} reads, ${String(r.sum["writeQueries"])} writes`,
    );
  process.exit(0);
}

const objects = (
  await list<{ id: string; name: string; script?: string | undefined }>([
    ...["durable-objects", "namespaces", "list"],
  ])
).filter((n) => mine(n.script ?? ""));
const queues = (
  await list<{ queue_id: string; queue_name: string }>(["queues", "list"])
).filter((q) => mine(q.queue_name));
const kv = (
  await list<{ id: string; title: string }>(["kv", "namespaces", "list"])
).filter((n) => mine(n.title));
// Listed as plain hex. The analytics name them as dashed UUIDs, and asked for the plain form answer nothing at all.
const containers = (
  await list<{ id: string; name: string }>(
    ["containers", "applications", "list"],
    false,
  )
)
  .filter((c) => mine(c.name))
  .map(({ id, name }) => ({
    name,
    id: id
      .replaceAll("-", "")
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
  }));

const inObjects = { namespaceId_in: objects.map((n) => n.id) };
const workers = await groups(
  "workersInvocationsAdaptive",
  { scriptName_like: `${prefix}-%` },
  "sum { requests cpuTimeUs } max { memoryUsageBytes } dimensions { scriptName eventType status }",
);
const calls = await groups(
  "durableObjectsInvocationsAdaptiveGroups",
  inObjects,
  "sum { requests }",
);
const periodic = await groups(
  "durableObjectsPeriodicGroups",
  inObjects,
  "sum { duration rowsRead rowsWritten } dimensions { namespaceId }",
);
const objectBytes = await groups(
  "durableObjectsSqlStorageGroups",
  inObjects,
  "max { storedBytes } dimensions { namespaceId }",
);
const d1 = await groups(
  "d1AnalyticsAdaptiveGroups",
  { databaseId_in: databases.map((d) => d.uuid) },
  "sum { rowsRead rowsWritten }",
);
const r2 = await groups(
  "r2OperationsAdaptiveGroups",
  { bucketName_like: `${prefix}-%` },
  "sum { requests } dimensions { actionType }",
);
const r2Bytes = await groups(
  "r2StorageAdaptiveGroups",
  { bucketName_like: `${prefix}-%` },
  "max { payloadSize } dimensions { bucketName }",
);
const queueOps = await groups(
  "queueMessageOperationsAdaptiveGroups",
  { queueId_in: queues.map((q) => q.queue_id) },
  "sum { billableOperations }",
);
const kvOps = await groups(
  "kvOperationsAdaptiveGroups",
  { namespaceId_in: kv.map((n) => n.id) },
  "sum { requests } dimensions { actionType }",
);
const boxes = await groups(
  "containersUsageAdaptiveGroups",
  { applicationId_in: containers.map((c) => c.id) },
  "sum { allocatedMemory allocatedDisk cpuTimeSec } dimensions { applicationId }",
);

/** R2's two prices; deletes and aborts are free. */
const classA = /^(Put|Copy|Create|Complete|Upload|List)/;
const free = /^(Delete|Abort)/;
const action = (r: Group): string => by(r, "actionType");
const classB = (r: Group): boolean =>
  !classA.test(action(r)) && !free.test(action(r));
const M = 1e6;
const GiB = 2 ** 30;
/** What, how much, its unit, and dollars for one of them. */
const lines: readonly (readonly [string, number, string, number])[] = [
  ["Worker requests", total(workers, "requests") / M, "M", 0.3],
  ["Worker CPU", total(workers, "cpuTimeUs") / 1000 / M, "M ms", 0.02],
  ["DO requests", total(calls, "requests") / M, "M", 0.15],
  ["DO duration", total(periodic, "duration") / M, "M GB-s", 12.5],
  ["DO rows read", total(periodic, "rowsRead") / M, "M", 0.001],
  ["DO rows written", total(periodic, "rowsWritten") / M, "M", 1],
  ["D1 rows read", total(d1, "rowsRead") / M, "M", 0.001],
  ["D1 rows written", total(d1, "rowsWritten") / M, "M", 1],
  [
    "R2 Class A",
    total(
      r2.filter((r) => classA.test(action(r))),
      "requests",
    ) / M,
    "M",
    4.5,
  ],
  ["R2 Class B", total(r2.filter(classB), "requests") / M, "M", 0.36],
  ["Queue operations", total(queueOps, "billableOperations") / M, "M", 0.4],
  [
    "KV reads",
    total(
      kvOps.filter((r) => action(r) === "read"),
      "requests",
    ) / M,
    "M",
    0.5,
  ],
  [
    "KV writes, lists, deletes",
    total(
      kvOps.filter((r) => action(r) !== "read"),
      "requests",
    ) / M,
    "M",
    5,
  ],
  [
    "Container memory",
    total(boxes, "allocatedMemory") / GiB / 3600,
    "GiB-h",
    0.009,
  ],
  ["Container CPU", total(boxes, "cpuTimeSec") / 60, "vCPU-min", 0.0012],
  [
    "Container disk",
    total(boxes, "allocatedDisk") / 1e9 / 3600,
    "GB-h",
    0.000252,
  ],
];

console.log(`${host}, ${from} to ${to} (${hours.toFixed(1)} h)\n`);
let sum = 0;
for (const [what, n, unit, price] of lines) {
  sum += n * price;
  console.log(
    `${what.padEnd(26)}${n.toPrecision(4).padStart(12)} ${unit.padEnd(9)} $${(n * price).toFixed(5)}`,
  );
}
console.log(
  `\nIn all $${sum.toFixed(4)}, before what the plan includes; at this rate all month, $${((sum * 730) / hours).toFixed(2)}`,
);
console.log(
  `Stored at most: ${(total(objectBytes, "storedBytes") / M).toFixed(1)} MB in Durable Objects, ${(total(r2Bytes, "payloadSize") / M).toFixed(1)} MB in R2`,
);
console.log("\nBy Worker:");
for (const r of workers)
  console.log(
    `  ${by(r, "scriptName")} ${by(r, "eventType")} ${by(r, "status")}: ${String(r.sum["requests"])} requests, ${((r.sum["cpuTimeUs"] ?? 0) / 1000).toFixed(0)} ms, at most ${((r.max["memoryUsageBytes"] ?? 0) / M).toFixed(0)} MB`,
  );
console.log("By Durable Object class:");
for (const r of periodic)
  console.log(
    `  ${objects.find((o) => o.id === by(r, "namespaceId"))?.name ?? "?"}: ${(r.sum["duration"] ?? 0).toFixed(0)} GB-s, ${String(r.sum["rowsRead"])} read, ${String(r.sum["rowsWritten"])} written`,
  );
console.log("By container:");
for (const r of boxes)
  console.log(
    `  ${containers.find((c) => c.id === by(r, "applicationId"))?.name ?? "?"}: ${((r.sum["allocatedMemory"] ?? 0) / GiB / 3600).toFixed(2)} GiB-h, ${(r.sum["cpuTimeSec"] ?? 0).toFixed(0)} vCPU-s`,
  );
