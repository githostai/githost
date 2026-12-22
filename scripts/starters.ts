// What a new repository can start with: writes packages/rest/src/starters/licenses.json and
// gitignores.json from the collections GitHub's own lists come from. Run it to take their latest:
//
//   git clone --depth 1 https://github.com/github/choosealicense.com <dir>/licenses
//   git clone --depth 1 https://github.com/github/gitignore <dir>/gitignores
//   node scripts/starters.ts <dir>
//
// The .gitignore templates are CC0; the license texts are their authors' own, to be copied as they are.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The licenses GitHub offers a new repository, of the more it can recognize. */
const OFFERED = [
  "agpl-3.0",
  "apache-2.0",
  "bsd-2-clause",
  "bsd-3-clause",
  "bsl-1.0",
  "cc0-1.0",
  "epl-2.0",
  "gpl-2.0",
  "gpl-3.0",
  "lgpl-2.1",
  "mit",
  "mpl-2.0",
  "unlicense",
];

const from = process.argv[2];
if (from === undefined)
  throw new Error("usage: node scripts/starters.ts <dir>");
const out = join(import.meta.dirname, "../packages/rest/src/starters");

const commitOf = (dir: string): string =>
  execFileSync("git", ["-C", dir, "log", "-1", "--format=%H"], {
    encoding: "utf8",
  }).trim();

/** A front matter's `name: value`. */
function field(head: string, name: string): string {
  const line = head.split("\n").find((l) => l.startsWith(name + ":"));
  if (line === undefined) throw new Error("no " + name);
  return line
    .slice(name.length + 1)
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2");
}

/** A front matter's list under `name:`. */
function list(head: string, name: string): string[] {
  const lines = head.split("\n");
  const at = lines.indexOf(name + ":");
  if (lines.includes(name + ": []")) return [];
  if (at === -1) throw new Error("no " + name);
  const items: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith("  - ")) break;
    items.push(l.slice(4).trim());
  }
  return items;
}

const licensesDir = join(from, "licenses");
const licenses = OFFERED.map((key) => {
  const text = readFileSync(
    join(licensesDir, "_licenses", key + ".txt"),
    "utf8",
  );
  const parts = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text);
  const [head, body] = [parts?.[1], parts?.[2]];
  if (head === undefined || body === undefined)
    throw new Error(key + " has no front matter");
  return {
    key,
    name: field(head, "title"),
    spdx_id: field(head, "spdx-id"),
    featured: /^featured: true$/m.test(head),
    description: field(head, "description"),
    implementation: field(head, "how"),
    permissions: list(head, "permissions"),
    conditions: list(head, "conditions"),
    limitations: list(head, "limitations"),
    body,
  };
});

const gitignoresDir = join(from, "gitignores");
const templates = Object.fromEntries(
  readdirSync(gitignoresDir)
    .filter((f) => f.endsWith(".gitignore") && f !== ".gitignore")
    .map((f) => f.slice(0, -".gitignore".length))
    .toSorted()
    // One that is a link to another's holds that one's text.
    .map((name) => [
      name,
      readFileSync(join(gitignoresDir, name + ".gitignore"), "utf8"),
    ]),
);

const write = (name: string, value: object): void =>
  writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n");
write("licenses.json", {
  source: "https://github.com/github/choosealicense.com",
  commit: commitOf(licensesDir),
  licenses,
});
write("gitignores.json", {
  source: "https://github.com/github/gitignore",
  commit: commitOf(gitignoresDir),
  templates,
});
