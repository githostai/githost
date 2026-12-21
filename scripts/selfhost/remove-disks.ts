// Removes the saved container disks githost has forgotten from the account's Cloudflare registry:
//
//   GITHOST_ADMIN_TOKEN=… node scripts/selfhost/remove-disks.ts --origin https://githost.example.com
//   … --delete
//
// Without --delete it says what it would remove, and removes nothing.
//
// When a codespace is deleted, githost forgets its disk at once and puts the disk's id on a list. githost
// has no Cloudflare credential to delete it with, since the narrowest one reaches every container in the
// account. So this runs beside a deploy, or on a schedule, with the operator's own sign-in. A disk nobody
// removes goes by itself 30 days after it was saved or last started.
//
// It deletes what's on the list and nothing else, whatever else it finds: a disk can't be brought back, and
// one that isn't listed may be somebody's. In particular, a disk built on a listed one is left, and the
// listed one with it, and both are named.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { jsonOf, realCf, said, type CfResult } from "./cf.ts";

type Run = (args: string[]) => Promise<CfResult>;

/** A disk githost has forgotten, and when, in epoch milliseconds. */
export interface Forgotten {
  id: string;
  at: number;
}

/** What githost is asked: the forgotten disks, whole, and to take some off its list. */
export interface Githost {
  forgotten(): Promise<Forgotten[]>;
  gone(ids: string[]): Promise<void>;
}

/** A disk that stays for now, and why. `on` is what's built on it that githost hasn't listed. */
export interface Held {
  id: string;
  why: string;
  on: string[];
}

export interface Removed {
  /** Cloudflare says these don't exist, and githost has been told. */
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
/** The most ids githost gives or takes in one call. */
const PAGE = 1000;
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

/** The disks to remove, in order: those githost forgot at least SETTLE_MS ago. */
export async function toRemove(
  run: Run,
  githost: Pick<Githost, "forgotten">,
  now: number,
): Promise<string[]> {
  const ids = new Set<string>();
  for (const { id, at } of await githost.forgotten()) {
    if (!UUID.test(id)) throw new Error(`githost lists ${id}, which is no id`);
    if (now - at >= SETTLE_MS) ids.add(id);
  }
  return ids.size === 0 ? [] : newestFirst([...ids], await parents(run));
}

/**
 * Remove `ids`, going over what's left again while anything still moves: Cloudflare may take a deletion
 * and finish it later, and only then can the one under it go.
 */
export async function remove(
  run: Run,
  githost: Pick<Githost, "gone">,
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
    const now: string[] = [];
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
        now.push(id);
        going.delete(id);
        moved = true;
        continue;
      }
      held.push({
        id,
        why: why?.error ?? said(r),
        on: (why?.children ?? []).filter((c) => !listed.has(c)),
      });
    }
    for (let i = 0; i < now.length; i += PAGE)
      await githost.gone(now.slice(i, i + PAGE));
    gone.push(...now);
    const done = new Set(now);
    left = left.filter((id) => !done.has(id));
  }
  return { gone, going: [...going], held };
}

/** githost at `origin`, asked as a site administrator. */
export function githostAt(
  origin: string,
  token: string,
  ask: typeof fetch = fetch,
): Githost {
  const base = `${origin.replace(/\/+$/, "")}/api/admin/forgotten-disks`;
  const headers = { authorization: `Bearer ${token}` };
  const must = async (r: Response, what: string) => {
    if (!r.ok)
      throw new Error(`${what}: ${String(r.status)} ${await r.text()}`);
    return r;
  };
  return {
    forgotten: async () => {
      const all: Forgotten[] = [];
      for (let cursor: string | null = ""; cursor !== null;) {
        const at: string =
          cursor === "" ? "" : `?cursor=${encodeURIComponent(cursor)}`;
        const r = await must(
          await ask(`${base}${at}`, { headers }),
          "githost's forgotten disks",
        );
        const page = (await r.json()) as {
          disks: Forgotten[];
          next: string | null;
        };
        all.push(...page.disks);
        cursor = page.next;
      }
      return all;
    },
    gone: async (ids) => {
      await must(
        await ask(`${base}/gone`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ gone: ids }),
        }),
        "telling githost which disks are gone",
      );
    },
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      origin: { type: "string" },
      delete: { type: "boolean", default: false },
    },
  });
  const token = process.env.GITHOST_ADMIN_TOKEN ?? "";
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if (values.origin === undefined || token === "" || account === "")
    throw new Error(
      "usage: CLOUDFLARE_ACCOUNT_ID=… GITHOST_ADMIN_TOKEN=… node scripts/selfhost/remove-disks.ts --origin <url> [--delete]",
    );
  const cf = realCf({ accountId: account });
  const run: Run = (args) => cf.run(args);
  const githost = githostAt(values.origin, token);
  const ids = await toRemove(run, githost, Date.now());
  if (!values.delete) {
    for (const id of ids) console.log(`would remove ${id}`);
    console.log(
      ids.length === 0
        ? "No forgotten disk to remove."
        : "Nothing was removed. Run again with --delete to remove them.",
    );
    return;
  }
  const { gone, going, held } = await remove(run, githost, ids);
  console.log(
    `${gone.length} removed, ${going.length} still being removed, ${held.length} left`,
  );
  for (const { id, why, on } of held) {
    console.log(`left ${id}: ${why}`);
    for (const c of on)
      console.log(`  ${c} is built on it, and githost hasn't listed that one`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
