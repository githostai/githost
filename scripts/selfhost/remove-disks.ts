// Removes the saved container disks githost has forgotten from the account's Cloudflare registry:
//
//   CLOUDFLARE_ACCOUNT_ID=… node scripts/selfhost/remove-disks.ts --bucket <prefix>-folders
//   … --delete
//
// Without --delete it says what it would remove, and removes nothing.
//
// When a codespace is deleted, or a newer save takes its disk's place, githost forgets the disk at once and
// lists its id: an object at `forgotten-disks/<id>` in the instance's folders bucket, whose metadata says whose
// it was and why it's there (apps/engine/src/forgotten-disks.ts). githost has
// no Cloudflare credential to delete it with, since the narrowest one reaches every container in the
// account. So every deploy runs this as its last step (selfhost-system.ts), with the operator's own sign-in,
// and it can run by itself between deploys. A disk nobody removes goes by itself 30 days after it was saved
// or last started.
//
// It deletes what's on the list and nothing else, whatever else it finds: a disk can't be brought back, and
// one that isn't listed may be somebody's. In particular, a disk built on a listed one is left, and the
// listed one with it, and both are named. So is one whose entry doesn't say why it was let go of: a fault that
// let go of somebody's disk would look like that. It's left for whoever runs this to look into, and it comes
// off the list once Cloudflare has dropped it.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { jsonOf, realCf, said, type CfResult } from "./cf.ts";

type Run = (args: string[]) => Promise<CfResult>;

/** Why githost let go of a disk, as its entry says it (apps/engine/src/saved-disk.ts), in words. */
const WHY: ReadonlyMap<string, string> = new Map([
  ["person", "deleted by its person"],
  ["unused", "deleted once it was unused for as long as it's kept"],
  ["access", "deleted after its person's access to the repository ended"],
  ["replaced", "a newer save took its place"],
]);

/** A disk githost has forgotten. */
export interface Forgotten {
  id: string;
  /** When it was listed, in epoch milliseconds. */
  at: number;
  /** Why it was let go of, one of WHY's; undefined when its entry doesn't say, or says something else. */
  why: string | undefined;
  /** Whose it was and why, in words, as far as its entry says. */
  said: string;
}

/** One entry of the list as `cf` prints it. */
interface Entry {
  key: string;
  last_modified: string;
  custom_metadata?: Readonly<Record<string, string>> | null | undefined;
}

function forgottenOf(entry: Entry): Forgotten {
  const { codespace, owner, why, at } = entry.custom_metadata ?? {};
  const known = why === undefined ? undefined : WHY.get(why);
  return {
    id: entry.key.slice(PREFIX.length),
    at: Date.parse(entry.last_modified),
    why: known === undefined ? undefined : why,
    said: [
      codespace === undefined
        ? "its entry doesn't say which codespace's it was"
        : `codespace ${codespace}`,
      ...(owner === undefined ? [] : [`of account ${owner}`]),
      known ?? "its entry doesn't say why it was let go of",
      ...(at === undefined ? [] : [at]),
    ].join(", "),
  };
}

/** githost's list of forgotten disks: read whole, and one taken off once it's gone. */
export interface List {
  forgotten(): Promise<Forgotten[]>;
  gone(id: string): Promise<void>;
}

/** A disk that stays for now, and why. `on` is what's built on it that this run isn't removing: not listed, or listed under SETTLE_MS ago. */
export interface Held {
  id: string;
  why: string;
  on: string[];
}

export interface Removed {
  /** Cloudflare says these don't exist, and they're off the list. */
  gone: string[];
  /** Cloudflare took the deletion, and hasn't finished it. */
  going: string[];
  held: Held[];
}

/**
 * How long a disk is left alone after githost lists it. A new one takes up to a minute to be known to
 * Cloudflare's API, and until then it answers that it doesn't exist, as it does once it's gone.
 */
export const SETTLE_MS = 10 * 60 * 1000;
/** Where the list is in its bucket (apps/engine/src/forgotten-disks.ts). */
const PREFIX = "forgotten-disks/";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Cloudflare's own reason for refusing, from what `cf` printed: `[1000] {"error": …, "details": …}`. */
export function refusal(
  r: CfResult,
): { error: string; children: string[] } | undefined {
  const line = /\[\d+\] (\{.*\})\s*$/m.exec(said(r))?.[1];
  if (line === undefined) return undefined;
  try {
    const { error, details } = JSON.parse(line) as {
      error?: unknown;
      details?: { child_ids?: unknown } | null;
    };
    if (typeof error !== "string") return undefined;
    const ids = details?.child_ids;
    return {
      error,
      children: Array.isArray(ids)
        ? ids.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

/** Every saved disk in the account, by id, with the one it was built on. */
export async function parents(run: Run): Promise<Map<string, string | null>> {
  const all = new Map<string, string | null>();
  let token: string | undefined;
  do {
    const args = [
      ...["containers", "snapshots", "list", "--per-page", "100"],
      ...(token === undefined ? [] : ["--page-token", token]),
    ];
    const r = await run(args);
    if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
    for (const s of jsonOf<{ id: string; parent_snapshot_id: string | null }[]>(
      r,
      `cf ${args.join(" ")}`,
    ))
      all.set(s.id, s.parent_snapshot_id);
    const info = /^result_info: (\{.*\})$/m.exec(r.stderr)?.[1];
    if (info === undefined)
      throw new Error("cf didn't say whether there are more saved disks");
    const next = (JSON.parse(info) as { next_page_token?: unknown })
      .next_page_token;
    token = typeof next === "string" && next !== "" ? next : undefined;
  } while (token !== undefined);
  return all;
}

/** `ids`, each before the one it was built on, since Cloudflare refuses a disk while another stands on it. */
export function newestFirst(
  ids: string[],
  on: ReadonlyMap<string, string | null>,
): string[] {
  const depth = (id: string): number => {
    const seen = new Set<string>();
    for (
      let at: string | null | undefined = id;
      typeof at === "string" && !seen.has(at);
      at = on.get(at)
    )
      seen.add(at);
    return seen.size;
  };
  return ids
    .map((id) => ({ id, depth: depth(id) }))
    .sort((a, b) => b.depth - a.depth)
    .map((x) => x.id);
}

/** What a run does with the disks githost forgot at least SETTLE_MS ago. */
export interface Plan {
  /** To remove, in order. */
  ids: string[];
  /** Left, since their entries don't say why they were let go of. */
  unsaid: string[];
  /** These entries don't say either, and Cloudflare has no such disk any more: only the entry is left to go. */
  lapsed: string[];
}

export async function planOf(
  run: Run,
  forgotten: readonly Forgotten[],
  now: number,
): Promise<Plan> {
  const settled = forgotten.filter(({ id, at }) => {
    if (!UUID.test(id)) throw new Error(`the list has ${id}, which is no id`);
    return now - at >= SETTLE_MS;
  });
  if (settled.length === 0) return { ids: [], unsaid: [], lapsed: [] };
  const there = await parents(run);
  const said = settled.filter(({ why }) => why !== undefined);
  const unsaid = settled
    .filter(({ why }) => why === undefined)
    .map(({ id }) => id);
  return {
    ids: newestFirst(
      said.map(({ id }) => id),
      there,
    ),
    unsaid: unsaid.filter((id) => there.has(id)),
    lapsed: unsaid.filter((id) => !there.has(id)),
  };
}

/**
 * Remove `ids`, going over what's left again while anything still moves: Cloudflare may take a deletion
 * and finish it later, and only then can the one under it go.
 */
export async function remove(
  run: Run,
  list: Pick<List, "gone">,
  ids: string[],
): Promise<Removed> {
  const listed = new Set(ids);
  const gone: string[] = [];
  const going = new Set<string>();
  let held: Held[] = [];
  let left = ids;
  for (let moved = true; moved && left.length > 0;) {
    moved = false;
    held = [];
    const done = new Set<string>();
    for (const id of left) {
      const r = await run([
        ...["containers", "snapshots", "delete", id, "--force"],
      ]);
      if (r.code === 0) {
        // Deleted, or still being deleted: cf doesn't say which. The next pass asks again.
        if (!going.has(id)) moved = true;
        going.add(id);
        continue;
      }
      const why = refusal(r);
      if (why?.error === "SNAPSHOT_NOT_FOUND") {
        await list.gone(id);
        gone.push(id);
        done.add(id);
        going.delete(id);
        moved = true;
        continue;
      }
      going.delete(id);
      held.push({
        id,
        why: why?.error ?? said(r),
        on: (why?.children ?? []).filter((c) => !listed.has(c)),
      });
    }
    left = left.filter((id) => !done.has(id));
  }
  return { gone, going: [...going], held };
}

/** The list in `bucket`. */
export function listIn(run: Run, bucket: string): List {
  const inBucket = ["--bucket-name", bucket];
  return {
    // cf says a page is the last by saying nothing, so this reads on from the last key until none is left.
    forgotten: async () => {
      const all: Forgotten[] = [];
      for (let after = ""; ;) {
        const args = [
          ...["r2", "objects", "list", ...inBucket, "--prefix", PREFIX],
          ...(after === "" ? [] : ["--start-after", after]),
        ];
        const r = await run(args);
        if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
        const page = jsonOf<Entry[]>(r, `cf ${args.join(" ")}`);
        const last = page.at(-1)?.key;
        if (last === undefined) return all;
        if (last <= after) throw new Error(`cf lists ${bucket} out of order`);
        after = last;
        for (const entry of page) {
          const one = forgottenOf(entry);
          if (Number.isNaN(one.at))
            throw new Error(`cf doesn't say when ${entry.key} was listed`);
          all.push(one);
        }
      }
    },
    gone: async (id) => {
      const args = [
        ...["r2", "objects", "delete", `${PREFIX}${id}`, ...inBucket],
        "--force",
      ];
      const r = await run(args);
      // 10007: it's off the list already.
      if (r.code !== 0 && !said(r).includes("[10007]"))
        throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
    },
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      bucket: { type: "string" },
      delete: { type: "boolean", default: false },
    },
  });
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if (values.bucket === undefined || account === "")
    throw new Error(
      "usage: CLOUDFLARE_ACCOUNT_ID=… node scripts/selfhost/remove-disks.ts --bucket <prefix>-folders [--delete]",
    );
  const cf = realCf({ accountId: account });
  const run: Run = (args) => cf.run(args);
  const list = listIn(run, values.bucket);
  const now = Date.now();
  const listed = await list.forgotten();
  const plan = await planOf(run, listed, now);
  // A disk listed under SETTLE_MS ago stays this run. Said, so a list that's only settling doesn't read as empty.
  const settling = new Set(
    listed.filter(({ at }) => now - at < SETTLE_MS).map(({ id }) => id),
  ).size;
  const later =
    settling === 0
      ? ""
      : ` ${settling} listed under ${SETTLE_MS / 60_000} minutes ago, removable after that.`;
  if (!values.delete) {
    const say = sayOf(listed);
    for (const id of plan.ids) console.log(`would remove ${say(id)}`);
    for (const id of plan.unsaid) console.log(`would leave ${say(id)}`);
    console.log(
      (plan.ids.length === 0
        ? "No forgotten disk to remove now."
        : "Nothing was removed. Run again with --delete to remove them.") +
        later,
    );
    return;
  }
  for (const line of await carryOut(run, list, listed, plan)) console.log(line);
  if (later !== "") console.log(later.trim());
}

/** A disk by its id, with whose it was and why it was let go of. */
function sayOf(listed: readonly Forgotten[]): (id: string) => string {
  const said = new Map(listed.map((f) => [f.id, f.said]));
  return (id) => `${id} (${said.get(id) ?? "not listed"})`;
}

/** Do what `plan` says, and say what came of it, a line each. */
async function carryOut(
  run: Run,
  list: Pick<List, "gone">,
  listed: readonly Forgotten[],
  { ids, unsaid, lapsed }: Plan,
): Promise<string[]> {
  const { gone, going, held } = await remove(run, list, ids);
  for (const id of lapsed) await list.gone(id);
  const say = sayOf(listed);
  return [
    `${gone.length} removed, ${going.length} still being removed, ${held.length + unsaid.length} left.`,
    // By name: once it's removed it's off the list, and this is all that says which it was.
    ...gone.map((id) => `removed ${say(id)}`),
    ...lapsed.map(
      (id) => `off the list, as Cloudflare has dropped it ${say(id)}`,
    ),
    ...going.map((id) => `still being removed ${say(id)}`),
    ...unsaid.map(
      (id) =>
        `left ${say(id)}: look into it, since a fault may have let go of it`,
    ),
    ...held.flatMap(({ id, why, on }) => [
      `left ${say(id)}: ${why}`,
      ...on.map(
        (c) =>
          `  ${c} is built on it, and isn't ready to remove, or githost hasn't listed it`,
      ),
    ]),
  ];
}

/**
 * Remove what githost has forgotten, as a deploy's last step, and say what came of it. It never throws:
 * the deploy is done by then, and what's left stays listed for the next one.
 */
export async function removeForgotten(
  run: Run,
  bucket: string,
  now: number,
): Promise<string[]> {
  try {
    const list = listIn(run, bucket);
    const listed = await list.forgotten();
    const plan = await planOf(run, listed, now);
    return plan.ids.length + plan.unsaid.length + plan.lapsed.length === 0
      ? ["none to remove"]
      : await carryOut(run, list, listed, plan);
  } catch (error) {
    return [
      `not finished: ${error instanceof Error ? error.message : String(error)}`,
      "what's left stays on the list, and the next deploy goes on with it",
    ];
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
