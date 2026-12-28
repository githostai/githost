// `pnpm selfhost --remove`: take an instance down whole. It removes the Workers (their custom domains
// and DNS records go with them), container applications, queues, D1 databases, KV namespaces, R2
// buckets (emptied first) and the R2 API token: everything the deploy makes, named by its prefix.
// Without `--confirm <prefix>` it only lists them. All the instance's data goes with it, and nothing
// brings it back, so the confirmation names the prefix again.
//
// It deletes only the names a deploy makes (instanceNames), so nothing it doesn't know can go. Any other
// name under `<prefix>-` is listed and left in place: another instance's, whose prefix begins with this
// one's (`gh-test-web` beside `gh`), or something the account has under that name.
//
// Whether those names are a githost's at all is asked before this (taken.ts).
//
// The container images stay: they're the account's, shared by every instance in it.
import { RESOURCES } from "../../config/all-resources.ts";
import { WORKERS } from "../../config/workers.ts";
import { said, type CfResult } from "./cf.ts";

/** Everything a deploy makes for `prefix`, by kind. */
export interface Names {
  Worker: string[];
  "container application": string[];
  queue: string[];
  database: string[];
  "KV namespace": string[];
  bucket: string[];
  "API token": string[];
}
export type Kind = keyof Names;

/**
 * The bucket of the whole-site backups githost no longer makes, kept until it's deleted by hand:
 * removing an instance never touches it, though the prefix `githost` would match it.
 */
const ACCOUNT_BUCKETS: ReadonlySet<string> = new Set(["githost-backups"]);

/** The names a deploy with `prefix` gives what it makes (selfhost-system.ts's `rn`, workerName). */
export function instanceNames(prefix: string): Names {
  const rn = (n: string) =>
    n.startsWith("githost-") ? `${prefix}-${n.slice(8)}` : n;
  const all = WORKERS.map((w) => RESOURCES[w.role]("production"));
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  return {
    // The last is a trial's sign-in provider (scripts/trial/up.ts), which comes down with its instance.
    Worker: [
      ...WORKERS.map((w) => `${prefix}-${w.role}`),
      `${prefix}-signin`,
    ].sort(),
    "container application": uniq(
      all.flatMap((r) => r.containers.map((c) => rn(c.name))),
    ),
    queue: uniq(
      all.flatMap((r) => [
        ...r.queues.producers.map((q) => rn(q.queue)),
        ...r.queues.consumers.flatMap((q) => [
          rn(q.queue),
          ...(q.deadLetterQueue !== undefined ? [rn(q.deadLetterQueue)] : []),
        ]),
      ]),
    ),
    database: uniq(all.flatMap((r) => r.d1.map((d) => rn(d.name)))),
    "KV namespace": uniq(all.flatMap((r) => r.kv.map((k) => rn(k.name)))),
    bucket: uniq(all.flatMap((r) => r.r2.map((b) => rn(b.name)))),
    // selfhost-system.ts: the packs bucket's S3 token, `<packs bucket>-s3`.
    "API token": [`${rn("githost-packs")}-s3`],
  };
}

export interface Listing {
  list: string[];
  /** The flags for page `n`, `last` the last name before it; without it, one answer has all of them. */
  page?: (n: number, last: string | undefined) => string[];
  name: string;
  id: string;
  del: string[];
  /** A token that may list everything else may not list this: left unread, and said so. */
  optional?: true;
}
/** Pages by number, `size` rows to each. */
const numbered =
  (size: number) =>
  (n: number): string[] => ["--page", String(n), "--per-page", String(size)];
export const LISTINGS = (prefix: string): Record<Kind, Listing> => ({
  Worker: {
    list: ["workers", "list"],
    page: numbered(100),
    name: "name",
    id: "name",
    del: [
      "workers",
      "delete",
      "--delete-with-references",
      "--delete-containers",
      "--force",
    ],
  },
  "container application": {
    list: ["containers", "applications", "list"],
    name: "name",
    id: "id",
    del: ["containers", "applications", "delete", "--force"],
  },
  queue: {
    list: ["queues", "list"],
    page: numbered(100),
    name: "queue_name",
    id: "queue_id",
    del: ["queues", "delete", "--force"],
  },
  database: {
    list: ["d1", "list"],
    page: numbered(100),
    name: "name",
    id: "uuid",
    del: ["d1", "delete", "--force"],
  },
  "KV namespace": {
    list: ["kv", "namespaces", "list"],
    page: numbered(100),
    name: "title",
    id: "id",
    del: ["kv", "namespaces", "delete", "--force"],
  },
  bucket: {
    list: ["r2", "buckets", "list", "--name-contains", `${prefix}-`],
    page: (_, last) => [
      ...["--per-page", "1000"],
      ...(last === undefined ? [] : ["--start-after", last]),
    ],
    name: "name",
    id: "name",
    del: ["r2", "buckets", "delete", "--force"],
  },
  "API token": {
    list: ["accounts", "tokens", "list"],
    page: numbered(50),
    name: "name",
    id: "id",
    del: ["accounts", "tokens", "delete", "--force"],
    optional: true,
  },
});
/**
 * Deleted in this order: a Worker first, since a queue it consumes or a class it binds holds the rest. The databases
 * last, once nothing else is left: they're what says the rest is a githost's (taken.ts), so a removal that broke off
 * can be run again.
 */
const ORDER: Kind[] = [
  "Worker",
  "container application",
  "queue",
  "KV namespace",
  "bucket",
  "API token",
  "database",
];

type Row = Record<string, unknown>;
type Run = (args: string[]) => Promise<CfResult>;

/** `cf`'s JSON, past any line it prints first (a page's `result_info:`). */
export function parse(r: CfResult, what: string): unknown {
  const at = r.stdout.search(/^[[{]/m);
  try {
    return JSON.parse(at < 0 ? r.stdout : r.stdout.slice(at));
  } catch {
    throw new Error(
      `${what}: \`cf\` printed something that isn't JSON:\n${r.stdout.slice(0, 300)}`,
    );
  }
}

export async function listAll(
  run: Run,
  l: Listing,
): Promise<{ name: string; id: string; row: Row }[]> {
  // Until a page brings nothing new, not until a short one: how many a page holds is Cloudflare's to say.
  const found = new Map<string, { name: string; id: string; row: Row }>();
  let last: string | undefined;
  for (let n = 1; ; n++) {
    const r = await run([...l.list, ...(l.page?.(n, last) ?? [])]);
    if (r.code !== 0)
      throw new Error(`cf ${l.list.join(" ")}: ${said(r).trim()}`);
    const got = parse(r, `cf ${l.list.join(" ")}`) as
      | Row[]
      | { buckets: Row[] };
    const before = found.size;
    for (const row of Array.isArray(got) ? got : got.buckets) {
      last = String(row[l.name]);
      const id = String(row[l.id]);
      found.set(id, { name: last, id, row });
    }
    if (l.page === undefined || found.size === before)
      return [...found.values()];
  }
}

export interface RemovePorts {
  run: Run;
  say: (line: string) => void;
  /** What a bucket holds, to say beside its name in the list (taken.ts filesIn). */
  holds?: ((bucket: string) => Promise<string | undefined>) | undefined;
}

export interface Removal {
  /** The instance's names still there afterwards (all of them, when only listing). */
  left: string[];
  /** Other names starting with `<prefix>-`: listed, left in place. */
  others: string[];
  /** Kinds the token couldn't list (an optional listing refused), each with why: neither read nor removed. */
  unread: string[];
}

/** List what an instance has, and with `remove`, delete it. */
export async function removeInstance(
  prefix: string,
  remove: boolean,
  { run, say, holds }: RemovePorts,
): Promise<Removal> {
  const names = instanceNames(prefix);
  const listings = LISTINGS(prefix);
  const find = async (k: Kind) => {
    const rows = await listAll(run, listings[k]);
    return {
      ours: rows.filter((r) => names[k].includes(r.name)),
      others: rows.filter(
        (r) =>
          r.name.startsWith(`${prefix}-`) &&
          !names[k].includes(r.name) &&
          !(k === "bucket" && ACCOUNT_BUCKETS.has(r.name)),
      ),
    };
  };

  if (remove) {
    // Cloudflare won't delete a Worker that consumes a queue, so the consumers go first.
    for (const q of (await find("queue")).ours) {
      const r = await run(["queues", "consumers", "list", "--queue-id", q.id]);
      if (r.code !== 0)
        throw new Error(`${q.name}'s consumers: ${said(r).trim()}`);
      for (const c of parse(r, `${q.name}'s consumers`) as Row[]) {
        const d = await run([
          "queues",
          "consumers",
          "delete",
          "--queue-id",
          q.id,
          String(c["consumer_id"]),
          "--force",
        ]);
        if (d.code !== 0)
          say(`  refused ${q.name}'s consumer: ${firstLine(d)}`);
      }
    }
    // R2 refuses to delete a bucket that holds anything: empty each, a thousand keys at a time.
    for (const b of (await find("bucket")).ours) {
      let gone = 0;
      for (;;) {
        const r = await run([
          "r2",
          "objects",
          "list",
          "--bucket-name",
          b.name,
          "--per-page",
          "1000",
        ]);
        if (r.code !== 0)
          throw new Error(`${b.name}'s objects: ${said(r).trim()}`);
        const keys = (parse(r, `${b.name}'s objects`) as Row[]).map((o) =>
          String(o["key"]),
        );
        if (keys.length === 0) break;
        const d = await run([
          "r2",
          "objects",
          "bulk-delete",
          "--bucket-name",
          b.name,
          "--body",
          JSON.stringify(keys),
          "--force",
        ]);
        if (d.code !== 0)
          throw new Error(`emptying ${b.name}: ${said(d).trim()}`);
        gone += keys.length;
      }
      say(`  emptied bucket ${b.name}${gone > 0 ? `: ${gone} objects` : ""}`);
    }
  }

  const left: string[] = [];
  const others: string[] = [];
  const unread: string[] = [];
  for (const k of ORDER) {
    let found: Awaited<ReturnType<typeof find>>;
    try {
      found = await find(k);
    } catch (e) {
      if (listings[k].optional !== true) throw e;
      unread.push(
        `${k}s (${/\b403\b/.test((e as Error).message) ? "the token may not list them" : ((e as Error).message.split("\n")[0] ?? "")})`,
      );
      continue;
    }
    // A Worker another still binds is refused at first, so what's left is tried again.
    const wait = k === "database" && left.length > 0;
    for (
      let round = 0;
      remove && !wait && round < 3 && found.ours.length > 0;
      round++
    ) {
      for (const x of found.ours) {
        const r = await run([...listings[k].del, x.id]);
        say(
          `  ${r.code === 0 ? "deleted" : "refused"} ${k} ${x.name}${r.code === 0 ? "" : `: ${firstLine(r)}`}`,
        );
      }
      found = await find(k);
    }
    left.push(...found.ours.map((x) => x.name));
    others.push(...found.others.map((x) => `${k} ${x.name}`));
    if (!remove) {
      const lines: string[] = [];
      for (const { name } of found.ours) {
        const files = k === "bucket" ? await holds?.(name) : undefined;
        lines.push(files === undefined ? name : `${name} (${files})`);
      }
      say(
        `  ${k}: ${lines.length === 0 ? "none" : lines.sort().join(k === "bucket" ? "; " : ", ")}`,
      );
    }
  }
  return { left, others, unread };
}

const firstLine = (r: CfResult): string =>
  said(r)
    .trim()
    .split("\n")
    .find((l) => /\w/.test(l) && !/^[┌└]/.test(l.trim())) ?? "";
