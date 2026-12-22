// Deletes old container images from the account's Cloudflare registry, so it doesn't grow with every build:
//
//   node scripts/selfhost/prune-images.ts            lists what it would delete, and deletes nothing
//   node scripts/selfhost/prune-images.ts --delete   deletes it
//
// The registry is the account's, shared by every instance in it, so what's in use is read across the whole
// account. A tag of githost's own (`githost-<key>:src-<hash>`, images.ts) stays while its image is any of:
//
//   - named by a version a Worker serves, or by one of its newest KEEP_VERSIONS;
//   - run by a container now;
//   - what a saved container disk (a snapshot) was made from: the disk holds only what changed since, and
//     can't start once its image is gone;
//   - made in the last KEEP_DAYS, since a deploy may be about to use it.
//
// A deletion can't be undone, so if any of those can't be read whole, nothing is deleted. Any other tag or
// repository in the registry is left alone. Don't run it with --delete while a deploy is running.
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { jsonOf, realCf, said, type CfResult } from "./cf.ts";
import { registry, type RegistryClient } from "./images.ts";
import type { LiveContainer } from "./keep-live.ts";

/** How many of each Worker's newest versions keep their images. Deploys only go forward (upgrading.md). */
export const KEEP_VERSIONS = 10;
/** How long an image is kept after it's made, whether or not anything uses it: a deploy can wait days for it. */
export const KEEP_DAYS = 7;

/**
 * How long to wait between reading the running containers and the saved disks. A new disk takes up to a
 * minute to be listed, so one whose container stopped just before the first read is there by the second.
 */
const SAVED_MS = 2 * 60 * 1000;

const REGISTRY = "registry.cloudflare.com";
const DAY_MS = 24 * 60 * 60 * 1000;
/** The most items a page of these lists holds. */
const PAGE = 100;

type Run = (args: string[]) => Promise<CfResult>;

/** A tag, and the image it names. */
export interface TaggedImage {
  repo: string;
  tag: string;
  digest: string;
}

/** Is this one of githost's own image tags (images.ts imageTag, and onBase for a stage on a moving base)? */
export function isOurs(repo: string, tag: string): boolean {
  return (
    /^githost-[a-z0-9-]+$/.test(repo) &&
    /^src-[0-9a-f]{24}(-[0-9a-f]{12})?$/.test(tag)
  );
}

/** The digest an image reference pins. A reference without one can't be compared, so it stops the run. */
export function digestOf(ref: string): string {
  const digest = /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];
  if (digest === undefined)
    throw new Error(`${ref} names no digest, so what it uses can't be told`);
  return digest;
}

async function ask<T>(run: Run, args: string[]): Promise<[T, CfResult]> {
  const r = await run(args);
  if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
  return [jsonOf<T>(r, `cf ${args.join(" ")}`), r];
}

/** What cf says of the page it printed, on stderr. Without it there's no telling whether there are more. */
function pageInfo(r: CfResult, args: string[]): Record<string, unknown> {
  const line = /^result_info: (\{.*\})$/m.exec(r.stderr)?.[1];
  if (line === undefined)
    throw new Error(`cf ${args.join(" ")} didn't say whether it was the last`);
  return JSON.parse(line) as Record<string, unknown>;
}

/** Every item of a list paged by token. */
async function byToken<T>(run: Run, args: string[]): Promise<T[]> {
  const all: T[] = [];
  let token: string | undefined;
  do {
    const page = [
      ...args,
      "--per-page",
      String(PAGE),
      ...(token === undefined ? [] : ["--page-token", token]),
    ];
    const [items, r] = await ask<T[]>(run, page);
    all.push(...items);
    const next = pageInfo(r, page).next_page_token;
    token = typeof next === "string" && next !== "" ? next : undefined;
  } while (token !== undefined);
  return all;
}

/** Every Worker in the account, by name. */
async function workers(run: Run): Promise<string[]> {
  const all: string[] = [];
  for (let page = 1; ; page++) {
    const args = [
      ...["workers", "list", "--per-page", String(PAGE)],
      ...["--page", String(page)],
    ];
    const [items, r] = await ask<{ name: string }[]>(run, args);
    all.push(...items.map((w) => w.name));
    const total = pageInfo(r, args).total_count;
    if (typeof total !== "number")
      throw new Error("cf workers list didn't say how many Workers there are");
    if (all.length >= total) return all;
    if (items.length === 0)
      throw new Error(`cf workers list gave ${all.length} of ${total} Workers`);
  }
}

interface Version {
  id: string;
  containers?: LiveContainer[] | undefined;
}

/** The images a Worker's served and newest versions name. */
async function pinnedBy(run: Run, worker: string): Promise<string[]> {
  const of = ["--worker", worker];
  const [{ deployments }] = await ask<{
    deployments: { versions: { version_id: string }[] }[];
  }>(run, ["workers", "deployments", "list", ...of]);
  const [versions] = await ask<Version[]>(run, [
    ...["workers", "versions", "list", ...of],
    ...["--per-page", String(KEEP_VERSIONS)],
  ]);
  // The newest deployment is first. One made long ago can serve a version no longer among the newest.
  for (const { version_id } of deployments[0]?.versions ?? [])
    if (!versions.some((v) => v.id === version_id)) {
      const [served] = await ask<Version>(run, [
        ...["workers", "versions", "get", version_id, ...of],
      ]);
      versions.push(served);
    }
  return versions.flatMap((v) =>
    (v.containers ?? []).flatMap((c) => Object.values(c.images ?? {})),
  );
}

/** The images in use: what Workers' versions and running containers name, and what saved disks were made from. */
export interface InUse {
  refs: Set<string>;
  disks: Set<string>;
}

/**
 * Every image in use anywhere in the account. Throws if any of it can't be read. `saved`
 * waits until a disk saved before now is listed (SAVED_MS).
 */
export async function imagesInUse(
  run: Run,
  saved: () => Promise<unknown>,
): Promise<InUse> {
  const refs = new Set<string>();
  const disks = new Set<string>();
  const add = (ref: string) => {
    digestOf(ref);
    refs.add(ref);
  };
  for (const w of await workers(run))
    for (const ref of await pinnedBy(run, w)) add(ref);
  // A Worker without containers names none, but githost's name some. None at all means cf left them out.
  if (refs.size === 0)
    throw new Error(
      "no Worker in the account names an image, so what's in use can't be told",
    );
  const [apps] = await ask<{ id: string }[]>(run, [
    ...["containers", "applications", "list"],
  ]);
  for (const { id } of apps)
    for (const { image } of await byToken<{ image: string }>(run, [
      ...["containers", "applications", "instances", "list"],
      ...["--application-id", id, "--state", "active"],
    ]))
      add(image);
  await saved();
  for (const s of await byToken<{ image_digest: string }>(run, [
    ...["containers", "snapshots", "list"],
  ])) {
    if (!/^sha256:[0-9a-f]{64}$/.test(s.image_digest))
      throw new Error("a saved disk doesn't say which image it was made from");
    disks.add(s.image_digest);
  }
  return { refs, disks };
}

/** Run `f` over `items`, a few at once. */
async function each<T>(items: T[], f: (item: T) => Promise<void>) {
  const left = [...items];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let x = left.shift(); x !== undefined; x = left.shift()) await f(x);
    }),
  );
}

/** Every githost tag there is, with the image it names. */
export async function tagged(
  reg: Pick<RegistryClient, "manifest">,
  account: string,
  tags: { repo: string; tag: string }[],
): Promise<TaggedImage[]> {
  const all: TaggedImage[] = [];
  await each(
    tags.filter((t) => isOurs(t.repo, t.tag)),
    async ({ repo, tag }) => {
      const m = await reg.manifest(`${account}/${repo}`, tag);
      if (m !== null) all.push({ repo, tag, digest: m.digest });
    },
  );
  return all.sort((a, b) =>
    `${a.repo}:${a.tag}`.localeCompare(`${b.repo}:${b.tag}`),
  );
}

/**
 * What's in use that no tag names. Its tag moved on, or its image is gone already, or the lists name images
 * differently and everything would look unused: missing() tells the first from the others. A disk doesn't say its repository, so it may be another program's.
 */
export function untagged(
  used: InUse,
  images: TaggedImage[],
): { refs: string[]; disks: string[] } {
  const digests = new Set(images.map((t) => t.digest));
  const repos = new Set(images.map((t) => t.repo));
  return {
    refs: [...used.refs]
      .filter((r) => !digests.has(digestOf(r)))
      .map((r) => r.slice(r.lastIndexOf("/") + 1))
      .filter((r) => repos.has(r.slice(0, r.indexOf("@")))),
    disks: [...used.disks].filter((d) => !digests.has(d)),
  };
}

/**
 * Of `refs` (untagged's), those the registry no longer has. A tag can move on to a newer image while something
 * still uses the one it named: the registry keeps that one under its digest, and nothing here deletes it, since
 * only tags are deleted. One that isn't there under its digest either is gone, or was never named that way.
 */
export async function missing(
  reg: Pick<RegistryClient, "manifest">,
  account: string,
  refs: string[],
): Promise<string[]> {
  const there = new Set<string>();
  await each(refs, async (ref) => {
    const repo = ref.slice(0, ref.indexOf("@"));
    const m = await reg.manifest(`${account}/${repo}`, digestOf(ref));
    if (m !== null) there.add(ref);
  });
  return refs.filter((ref) => !there.has(ref));
}

/** Of `images`, those nothing uses that are older than KEEP_DAYS. */
export async function prunable(
  reg: Pick<RegistryClient, "created">,
  account: string,
  images: TaggedImage[],
  used: InUse,
  now: number,
): Promise<TaggedImage[]> {
  const digests = new Set([...[...used.refs].map(digestOf), ...used.disks]);
  const old = new Set<TaggedImage>();
  await each(
    images.filter((t) => !digests.has(t.digest)),
    async (t) => {
      const made = await reg.created(`${account}/${t.repo}`, t.tag);
      // An image that doesn't say when it was made may be new.
      if (made !== undefined && now - made >= KEEP_DAYS * DAY_MS) old.add(t);
    },
  );
  return images.filter((t) => old.has(t));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { delete: { type: "boolean", default: false } },
  });
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (account === undefined || account === "")
    throw new Error("set CLOUDFLARE_ACCOUNT_ID to the account's id");
  const cf = realCf({ accountId: account });
  const run: Run = (args) => cf.run(args);

  const [listed] = await ask<{ name: string; tags: string[] }[]>(run, [
    ...["containers", "images", "list"],
  ]);
  const tags = listed.flatMap((r) =>
    r.tags.map((tag) => ({ repo: r.name, tag })),
  );
  const [creds] = await ask<{ username?: string; password: string }>(run, [
    ...["containers", "registries", "credentials", "generate", REGISTRY],
    ...["--expiration-minutes", "60", "--permissions", "pull"],
  ]);
  const reg = registry(`https://${REGISTRY}`, {
    auth: { basic: `${creds.username ?? "v1"}:${creds.password}` },
  });
  // What's in use is read after the tags, so an image that came into use meanwhile counts.
  const used = await imagesInUse(run, () => sleep(SAVED_MS));
  const ours = await tagged(reg, account, tags);
  const lost = untagged(used, ours);
  for (const d of lost.disks)
    console.log(`a saved disk was made from ${d}, which no githost tag names`);
  const gone = await missing(reg, account, lost.refs);
  for (const ref of lost.refs)
    console.log(
      gone.includes(ref)
        ? `${ref} is in use, and the registry doesn't have it`
        : `${ref} is in use, and its tag names a newer image now: it's kept`,
    );
  if (gone.length > 0 && values.delete)
    throw new Error(
      "nothing was deleted: find out why the registry doesn't have those first",
    );
  const old = await prunable(reg, account, ours, used, Date.now());

  for (const repo of [...new Set(ours.map((t) => t.repo))].sort()) {
    const all = ours.filter((t) => t.repo === repo).length;
    const go = old.filter((t) => t.repo === repo).length;
    console.log(`${repo}: ${all} tags, ${go} to delete, ${all - go} kept`);
  }
  for (const t of old) {
    const name = `${t.repo}:${t.tag}`;
    if (!values.delete) {
      console.log(`would delete ${name}`);
      continue;
    }
    const args = ["containers", "images", "delete", name, "--force"];
    const r = await run(args);
    if (r.code !== 0) throw new Error(`cf ${args.join(" ")}: ${said(r)}`);
    console.log(`deleted ${name}`);
  }
  if (!values.delete && old.length > 0)
    console.log("Nothing was deleted. Run again with --delete to delete them.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
