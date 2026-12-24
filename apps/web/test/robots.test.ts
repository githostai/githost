// What public/robots.txt asks a crawler to read and to skip, address by address, as the pages link
// them (githost/githost#663). Read here as a crawler reads it (RFC 9309): the group that names it,
// else `*`; of the rules that match, the longest, and Allow when two are as long.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  blamePath,
  blobPath,
  commitsPath,
  linkRef,
  rawPath,
  treePath,
} from "../src/lib/format.ts";
import { readmeLinks } from "../src/lib/code/reads.ts";

interface Rule {
  readonly allow: boolean;
  readonly path: string;
}

/** The file's groups: each user agent, lowercase, with its rules. */
function groups(text: string): Map<string, Rule[]> {
  const out = new Map<string, Rule[]>();
  let rules: Rule[] = [];
  let naming = false;
  for (const line of text.split("\n")) {
    const m = /^([a-z-]+):\s*(\S*)/i.exec(line);
    if (m === null) continue;
    const [, field = "", value = ""] = m;
    const key = field.toLowerCase();
    if (key === "user-agent") {
      if (!naming) rules = [];
      naming = true;
      out.set(value.toLowerCase(), rules);
      continue;
    }
    naming = false;
    if (key === "allow" || key === "disallow")
      rules.push({ allow: key === "allow", path: value });
  }
  return out;
}

const matches = (rule: string, address: string): boolean => {
  const end = rule.endsWith("$");
  const body = (end ? rule.slice(0, -1) : rule)
    .split("*")
    .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${end ? "$" : ""}`).test(address);
};

const text = readFileSync(
  new URL("../public/robots.txt", import.meta.url),
  "utf8",
);
const read = groups(text);

function mayRead(address: string, agent = "*"): boolean {
  const rules = read.get(agent) ?? read.get("*") ?? [];
  const [best] = rules
    .filter((r) => matches(r.path, address))
    .sort((a, b) =>
      a.path.length === b.path.length
        ? Number(b.allow) - Number(a.allow)
        : b.path.length - a.path.length,
    );
  return best === undefined || best.allow;
}

const R = "/acme/atlas";
const MAIN = "refs/heads/main";
const onMain = linkRef(MAIN, MAIN);

void describe("robots.txt", () => {
  void it("lets a crawler read what somebody would search for", () => {
    const skipped = [
      "/",
      "/acme",
      "/searchlight",
      "/joinery/tools",
      "/features",
      "/pricing",
      "/changelog",
      "/docs",
      "/docs/using/search",
      "/docs/using/projects",
      "/docs/contributing/projects",
      R,
      treePath("acme/atlas", onMain),
      treePath("acme/atlas", onMain, "src/lib"),
      blobPath("acme/atlas", onMain, "src/search?ref=.ts"),
      readmeLinks("acme/atlas", "HEAD").blob.replace("{path}", "docs/a.md"),
      `${R}/issues`,
      `${R}/issues/12`,
      `${R}/issues?state=closed`,
      `${R}/issues?state=open&cursor=607.607`,
      `${R}/pulls`,
      `${R}/pulls?state=closed`,
      `${R}/pull/7`,
      `${R}/releases`,
      `${R}/releases/tag/v1.0.0`,
      `${R}/wiki`,
      `${R}/wiki/How-search-works`,
      `${R}/actions`,
      `${R}/agents`,
      "/agents/acme/builder",
      "/orgs/acme/people",
    ].filter((a) => !mayRead(a));
    deepStrictEqual(skipped, []);
  });

  void it("asks it to skip the pages that link on without end", () => {
    const tag = linkRef("refs/tags/v1.0.0", MAIN);
    const branch = linkRef("refs/heads/fix/one", MAIN);
    const read_ = [
      treePath("acme/atlas", tag),
      treePath("acme/atlas", branch, "src"),
      blobPath("acme/atlas", tag, "a.ts"),
      blobPath("acme/atlas", branch, "a.ts"),
      `${R}/blob?path=a.ts&ref=v1.0.0`,
      `${blobPath("acme/atlas", onMain, "README.md")}&plain=1`,
      blamePath("acme/atlas", onMain, "a.ts"),
      `${R}/blame/main/a.ts`,
      rawPath("acme/atlas", onMain, "a.png"),
      `${R}/commit/0123456789abcdef0123456789abcdef01234567`,
      `${R}/pull/7/files`,
      commitsPath("acme/atlas"),
      commitsPath("acme/atlas", { path: "a.ts" }),
      commitsPath("acme/atlas", { ref: branch }),
      `${R}/commits/main/a.ts`,
      `${R}/compare`,
      `${R}/compare?base=main&head=fix`,
      `${R}/compare/main...fix`,
      `${R}/compare-colors?base=main&head=fix`,
      `${R}/archive/refs/heads/main.zip`,
      `${R}/releases/download/v1.0.0/atlas.tar.gz`,
      `${R}/activity`,
      `${R}/activity?ref=${encodeURIComponent(MAIN)}`,
      `${R}/branches`,
      `${R}/tags`,
      `${R}/forks`,
      `${R}/fork`,
      `${R}/search`,
      `${R}/search?type=code`,
      `${R}/issues?state=open&sort=updated-asc`,
      `${R}/issues?state=open&label=bug`,
      `${R}/issues?q=is%3Aopen`,
      `${R}/issues/new`,
      `${R}/actions?workflow=6`,
      `${R}/actions/jobs/9/logs`,
      `${R}/projects`,
      "/orgs/acme/projects",
      "/orgs/acme/projects/3",
      "/orgs/acme/projects/3/views/2",
      "/users/ada/projects/1",
      "/agents/acme/builder?tab=sessions",
      "/search?repo=acme%2Fatlas",
      "/signin?next=%2Facme%2Fatlas",
      "/signin?join=1&next=%2Facme%2Fatlas",
      "/settings/profile",
      "/-/read/events",
    ].filter((a) => mayRead(a));
    deepStrictEqual(read_, []);
  });

  void it("shuts out the crawler GitHub shuts out", () => {
    strictEqual(mayRead(R, "bytespider"), false);
    strictEqual(mayRead(R, "googlebot"), true);
  });
});

void describe("a file's address on the default branch", () => {
  void it("names no version, however the branch was given", () => {
    for (const ref of [MAIN, "main", "HEAD", ""])
      strictEqual(
        blobPath("acme/atlas", linkRef(ref, MAIN), "a.ts"),
        "/acme/atlas/blob?path=a.ts",
        ref,
      );
    strictEqual(treePath("acme/atlas", ""), "/acme/atlas/tree");
  });

  void it("names any other version, a tag of the same name too", () => {
    strictEqual(linkRef("refs/tags/main", MAIN), "refs/tags/main");
    strictEqual(linkRef("fix/one", MAIN), "fix/one");
    strictEqual(linkRef(MAIN, null), MAIN);
  });
});
