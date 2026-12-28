// Whether what an account already has under a prefix's names is githost's, asked before an install uses those names
// or a removal deletes them. Everything a deploy makes is found again by name alone, so a bucket somebody had
// already was taken over in silence: written into, given githost's clean-up rules, and deleted with the instance.
//
// What tells them apart is a database holding githost's own tables:
// - A deploy runs the databases' migrations before it uploads the first Worker, so nothing of githost's is in a
//   bucket or a namespace until such a database is there.
// - A removal deletes the databases last (remove.ts), so one that broke off still has them.
// With one there, all of it is that githost's, and a deploy goes on as it always has. With none, whatever holds
// something is taken for somebody else's. A first install that broke off left only empty things, which hold nothing.
import { said, type CfResult } from "./cf.ts";
import {
  instanceNames,
  listAll,
  LISTINGS,
  parse,
  type Kind,
} from "./remove.ts";

type Run = (args: string[]) => Promise<CfResult>;

/** Something under one of the prefix's names that isn't known to be githost's. */
export interface Taken {
  readonly kind: Kind;
  readonly name: string;
  /** What it holds, to follow its name. */
  readonly holds: string;
}

/**
 * Tables each database has from its first migration on, by its name after the prefix: with all of them, it's githost's.
 * taken.test.ts holds these to the migrations.
 */
export const MARKS: Readonly<Record<string, readonly string[]>> = {
  directory: ["account_tenants", "repo_tenants", "id_blocks"],
  signin: ["identities", "device_grants", "invites"],
  facts: ["repo_facts", "repo_recency", "account_reach"],
};

/** The most a listing is asked for: past it, it's "or more". */
const PAGE = 1000;

const count = (n: number, one: string, many: string): string =>
  n === 1
    ? `1 ${one}`
    : `${n.toLocaleString("en-US")}${n >= PAGE ? " or more" : ""} ${many}`;

/** The first few, so whoever's they are knows them. */
const such = (names: readonly string[]): string =>
  `, such as ${names.slice(0, 3).join(", ")}`;

async function rows(
  run: Run,
  args: string[],
  what: string,
): Promise<Record<string, unknown>[]> {
  const r = await run(args);
  if (r.code !== 0) throw new Error(`${what}: ${said(r).trim()}`);
  return parse(r, what) as Record<string, unknown>[];
}

/** What `bucket` holds, in words, or undefined when it's empty. */
export async function filesIn(
  run: Run,
  bucket: string,
): Promise<string | undefined> {
  const keys = (
    await rows(
      run,
      [
        ...["r2", "objects", "list", "--bucket-name", bucket],
        ...["--per-page", String(PAGE)],
      ],
      `${bucket}'s objects`,
    )
  ).map((o) => String(o["key"]));
  return keys.length === 0
    ? undefined
    : count(keys.length, "file", "files") + such(keys);
}

/** The messages waiting in a queue. */
async function backlog(run: Run, id: string, name: string): Promise<number> {
  const what = `${name}'s messages`;
  const r = await run(["queues", "metrics", "get", id]);
  if (r.code !== 0) throw new Error(`${what}: ${said(r).trim()}`);
  const n = Number(
    (parse(r, what) as Record<string, unknown>)["backlog_count"],
  );
  if (!Number.isFinite(n))
    throw new Error(`${what}: cf answered with no backlog_count`);
  return n;
}

/** The tables somebody made in a database: not SQLite's, Cloudflare's or the migrations' own. */
async function tablesIn(run: Run, id: string, name: string): Promise<string[]> {
  const [answer] = await rows(
    run,
    [
      ...["d1", "query", id, "--sql"],
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ],
    `${name}'s tables`,
  );
  const found = answer?.["results"];
  if (!Array.isArray(found))
    throw new Error(`${name}'s tables: cf answered with no results`);
  return (found as Record<string, unknown>[])
    .map((t) => String(t["name"]))
    .filter((t) => !/^(?:sqlite_|_cf_)|^d1_migrations$/.test(t));
}

/**
 * What the account has under `prefix`'s names that holds something and isn't a githost's; empty when a githost is
 * there. `kinds` leaves out what the caller doesn't use.
 */
export async function takenNames(prefix: string, run: Run): Promise<Taken[]> {
  const names = instanceNames(prefix);
  const listings = LISTINGS(prefix);
  const has = async (kind: Kind) =>
    (await listAll(run, listings[kind])).filter((r) =>
      names[kind].includes(r.name),
    );
  const taken: Taken[] = [];
  for (const d of await has("database")) {
    const tables = await tablesIn(run, d.id, d.name);
    const marks = MARKS[d.name.slice(prefix.length + 1)] ?? [];
    if (marks.length > 0 && marks.every((t) => tables.includes(t))) return [];
    if (tables.length > 0)
      taken.push({
        kind: "database",
        name: d.name,
        holds: `holds ${count(tables.length, "table", "tables")}${such(tables)}`,
      });
  }
  // Each kind at once, since every `cf` call starts a process of its own.
  const rest = await Promise.all([
    ...(["Worker", "container application"] as const).map(async (kind) =>
      (await has(kind)).map(({ name }): Taken => ({
        kind,
        name,
        holds: "is deployed",
      })),
    ),
    has("queue").then((qs) => eachOf(qs, (q) => queueTaken(run, q))),
    has("KV namespace").then((ns) => eachOf(ns, (n) => keysTaken(run, n))),
    has("bucket").then((bs) =>
      eachOf(bs, async ({ name }) => {
        const files = await filesIn(run, name);
        return files === undefined
          ? undefined
          : { kind: "bucket", name, holds: `holds ${files}` };
      }),
    ),
  ]);
  return [...taken, ...rest.flat()];
}

type Found = Awaited<ReturnType<typeof listAll>>[number];

/** What `ask` says of each, one after another, less those that hold nothing. */
async function eachOf(
  found: readonly Found[],
  ask: (f: Found) => Promise<Taken | undefined>,
): Promise<Taken[]> {
  const out: Taken[] = [];
  for (const f of found) {
    const t = await ask(f);
    if (t !== undefined) out.push(t);
  }
  return out;
}

/** A queue of a first install's has nobody at either end until the Workers are up, and no messages. */
async function queueTaken(
  run: Run,
  { id, name, row }: Found,
): Promise<Taken | undefined> {
  const ends =
    Number(row["producers_total_count"] ?? 0) +
    Number(row["consumers_total_count"] ?? 0);
  if (ends > 0)
    return { kind: "queue", name, holds: "something sends to or reads" };
  const waiting = await backlog(run, id, name);
  return waiting === 0
    ? undefined
    : {
        kind: "queue",
        name,
        holds: `has ${waiting === 1 ? "1 message" : `${waiting.toLocaleString("en-US")} messages`} waiting`,
      };
}

async function keysTaken(
  run: Run,
  { id, name }: Found,
): Promise<Taken | undefined> {
  const keys = (
    await rows(
      run,
      [
        ...["kv", "keys", "list", "--namespace-id", id],
        ...["--limit", String(PAGE)],
      ],
      `${name}'s keys`,
    )
  ).map((k) => String(k["name"]));
  return keys.length === 0
    ? undefined
    : {
        kind: "KV namespace",
        name,
        holds: `holds ${count(keys.length, "key", "keys")}${such(keys)}`,
      };
}

/** `--include a,b`: what the person says to use, or delete, though githost doesn't know it. */
export const included = (flag: string | undefined): ReadonlySet<string> =>
  new Set(
    (flag ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter((n) => n !== ""),
  );

/** Each of `taken` on a line of its own, indented. */
export const takenLines = (taken: readonly Taken[]): string =>
  taken.map((t) => `  ${t.kind} ${t.name}, which ${t.holds}`).join("\n");

/** The flag that takes in all of `taken`, one name each: two kinds can share one. */
export const includeFlag = (taken: readonly Taken[]): string =>
  `--include ${[...new Set(taken.map((t) => t.name))].join(",")}`;
