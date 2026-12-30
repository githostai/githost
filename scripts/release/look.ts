#!/usr/bin/env node
// Whether what GitHub offers as githost-runner is what the signed list says (docs/contributing/runners.md, "Making a
// release"). It changes nothing.
//
//   node scripts/release/look.ts <public key> <the lowest number the list may have>
//
// Exits 0 when all of it is as listed, 1 with a line for each difference, and 2 when it couldn't look: that isn't "all
// is well". GH_TOKEN, if it's set, is only for GitHub's API, which answers an address 60 times an hour without one.
import type { RunnerList } from "../../apps/auth/src/release/runner-list.ts";
import { formulaSum, readList } from "./list.ts";

const RAW = "https://raw.githubusercontent.com/githostai";
const RELEASES =
  "https://api.github.com/repos/githostai/githost/releases?per_page=100";
/** The newest 300 releases are read, and of the listed ones only the newest are held to their files, so that none is
 *  called gone for having fallen off the last page. */
const PAGES = [1, 2, 3];
const HELD = 50;
/** githost's own copy of its source, which GitHub's `main` is made from. */
const OURS = "https://githost.ai/api/v3/repos/githost/githost/contents";
const INSTALL = ["scripts/release/install.sh", "scripts/release/install.ps1"];
const TIMEOUT_MS = 20_000;

/** A release as GitHub's API has it. */
export interface Offered {
  readonly tag_name: string;
  readonly draft: boolean;
  readonly assets: readonly {
    readonly name: string;
    readonly digest: string | null;
  }[];
}

/** What GitHub offers, and each install script there beside ours. */
export interface Seen {
  readonly releases: readonly Offered[];
  readonly formula: string;
  readonly scripts: readonly {
    readonly path: string;
    readonly github: string;
    readonly ours: string;
  }[];
}

const TAG = /^runner-v(\d+)\.(\d+)\.(\d+)$/;

/** A plain version as one number, so that two can be compared. */
function order(version: string): number {
  const [a = 0, b = 0, c = 0] = version.split(".").map(Number);
  return (a * 1e6 + b) * 1e6 + c;
}

/** What's offered and isn't what the list says, a sentence each. */
export function differences(list: RunnerList, seen: Seen): string[] {
  const said: string[] = [];
  // Releases from before the list aren't on it. Nothing leads anybody to one but the formula, which is held below.
  const first = Math.min(...list.versions.map((v) => order(v.version)));
  const out = new Map(
    seen.releases.filter((r) => !r.draft).map((r) => [r.tag_name, r]),
  );
  for (const tag of out.keys()) {
    if (!tag.startsWith("runner-")) continue;
    const version = TAG.test(tag) ? tag.slice("runner-v".length) : undefined;
    if (
      version === undefined ||
      (order(version) >= first &&
        !list.versions.some((v) => v.version === version))
    )
      said.push(`The release ${tag} is out and isn't on the list.`);
  }
  const newest = list.versions
    .toSorted((a, b) => order(b.version) - order(a.version))
    .slice(0, HELD);
  for (const listed of newest) {
    const release = out.get(`runner-v${listed.version}`);
    if (release === undefined) {
      said.push(`${listed.version} is on the list and its release is gone.`);
      continue;
    }
    for (const [name, sum] of Object.entries(listed.files)) {
      const there = release.assets.find((a) => a.name === name);
      if (there?.digest !== `sha256:${sum}`)
        said.push(
          `${name} is ${there === undefined ? "gone from its release" : "not the file that was listed"}.`,
        );
    }
  }
  const named = /^ {2}version "([^"]*)"$/m.exec(seen.formula)?.[1] ?? "nothing";
  const entry = list.versions.find((v) => v.version === named);
  if (entry === undefined)
    said.push(`The formula installs ${named}, which isn't on the list.`);
  else {
    if (entry.formula !== formulaSum(seen.formula))
      said.push(`The formula for ${named} isn't the one that was listed.`);
    if (entry.takenBack)
      said.push(`The formula installs ${named}, which was taken back.`);
  }
  for (const { path, github, ours } of seen.scripts)
    if (github !== ours) said.push(`${path} on GitHub isn't githost's own.`);
  return said;
}

async function read(url: string, token?: string): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "User-Agent": "githost",
      // A file's own text from githost's API; everything else here answers as it would without it.
      Accept: url.startsWith(OURS) ? "application/vnd.github.raw+json" : "*/*",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
  });
  if (response.status !== 200)
    throw new Error(`${url} answered ${String(response.status)}`);
  return response.text();
}

async function look(open: string, floor: number): Promise<string[]> {
  const token = process.env["GH_TOKEN"];
  const [file, releases, formula, ...scripts] = await Promise.all([
    read(`${RAW}/homebrew-tap/HEAD/runner-versions.txt`),
    Promise.all(
      PAGES.map((page) =>
        read(
          `${RELEASES}&page=${String(page)}`,
          token === "" ? undefined : token,
        ),
      ),
    ),
    read(`${RAW}/homebrew-tap/HEAD/Formula/githost-runner.rb`),
    ...INSTALL.map(async (path) => ({
      path,
      github: await read(`${RAW}/githost/main/${path}`),
      ours: await read(`${OURS}/${path}`),
    })),
  ]);
  const list = await readList(file, open);
  const older =
    list.number < floor
      ? [
          `The list on GitHub is number ${String(list.number)}, and number ${String(floor)} has been out.`,
        ]
      : [];
  return [
    ...older,
    ...differences(list, {
      releases: releases.flatMap((page) => JSON.parse(page) as Offered[]),
      formula,
      scripts,
    }),
  ];
}

if (import.meta.main) {
  const [open = "", floor = ""] = process.argv.slice(2);
  try {
    if (open === "" || !/^[1-9]\d*$/.test(floor))
      throw new Error("look.ts <public key> <lowest number>");
    const said = await look(open, Number(floor));
    for (const line of said) console.log(line);
    if (said.length === 0) console.log("All of it is as listed.");
    process.exitCode = said.length === 0 ? 0 : 1;
  } catch (error) {
    console.log(
      `Couldn't look: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
  }
}
