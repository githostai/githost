import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { KEEP_MS, keepOldScripts, LIST, readList } from "./old-scripts.ts";

const HOST = "githost.example";
const DAY = 24 * 60 * 60 * 1000;

/** A build with these scripts, each holding its own name. */
const build = (t: TestContext, names: string[]): string => {
  const assets = mkdtempSync(join(tmpdir(), "githost-old-scripts-"));
  t.after(() => rmSync(assets, { recursive: true, force: true }));
  mkdirSync(join(assets, "_astro"));
  for (const n of names) writeFileSync(join(assets, "_astro", n), n);
  return assets;
};
const scripts = (assets: string): string[] =>
  readdirSync(join(assets, "_astro")).sort();

/** The site as it serves one upload's files. */
const serving =
  (assets: string) =>
  (url: string): Promise<Response> => {
    const { host, pathname } = new URL(url);
    assert.equal(host, HOST);
    const file = join(assets, pathname);
    return Promise.resolve(
      existsSync(file)
        ? new Response(readFileSync(file))
        : new Response("no such page", { status: 404 }),
    );
  };

/** Deploys a build over what's live, and answers what was said. */
const deploy = async (
  assets: string,
  get: (url: string) => Promise<Response>,
  now: number,
): Promise<string[]> => {
  const said: string[] = [];
  await keepOldScripts(assets, HOST, { say: (l) => said.push(l), now, get });
  return said;
};

void test("a page open across several deploys still finds its scripts, until a week after they were last used", async (t) => {
  const first = build(t, ["page.a.js", "terminal.a.js"]);
  await deploy(first, serving(build(t, [])), 0);
  const second = build(t, ["page.a.js", "terminal.b.js"]);
  await deploy(second, serving(first), DAY);
  assert.deepEqual(scripts(second), [
    "page.a.js",
    "terminal.a.js",
    "terminal.b.js",
  ]);
  assert.equal(
    readFileSync(join(second, "_astro/terminal.a.js"), "utf8"),
    "terminal.a.js",
  );
  const third = build(t, ["page.c.js", "terminal.c.js"]);
  await deploy(third, serving(second), 2 * DAY);
  assert.deepEqual(scripts(third), [
    "page.a.js",
    "page.c.js",
    "terminal.a.js",
    "terminal.b.js",
    "terminal.c.js",
  ]);
  // terminal.a was last a version's own on day 1, and the other two on day 2.
  const fourth = build(t, ["page.c.js", "terminal.c.js"]);
  await deploy(fourth, serving(third), DAY + KEEP_MS);
  assert.deepEqual(scripts(fourth), [
    "page.a.js",
    "page.c.js",
    "terminal.b.js",
    "terminal.c.js",
  ]);
});

void test("a script that a later version uses again is its own, and is kept anew after it", async (t) => {
  const first = build(t, ["page.a.js"]);
  await deploy(first, serving(build(t, [])), 0);
  const second = build(t, ["page.b.js"]);
  await deploy(second, serving(first), DAY);
  const back = build(t, ["page.a.js"]);
  await deploy(back, serving(second), 6 * DAY);
  const last = build(t, ["page.c.js"]);
  await deploy(last, serving(back), 9 * DAY);
  assert.deepEqual(readList(readFileSync(join(last, LIST), "utf8")), {
    own: ["page.c.js"],
    kept: { "page.a.js": 9 * DAY, "page.b.js": 6 * DAY },
  });
});

void test("the same build deployed again keeps the same scripts, and doesn't take them for its own", async (t) => {
  const first = build(t, ["page.a.js"]);
  await deploy(first, serving(build(t, [])), 0);
  const second = build(t, ["page.b.js"]);
  await deploy(second, serving(first), DAY);
  await deploy(second, serving(second), 2 * DAY);
  assert.deepEqual(readList(readFileSync(join(second, LIST), "utf8")), {
    own: ["page.b.js"],
    kept: { "page.a.js": DAY },
  });
});

void test("a site that can't be read, or has no list, never stops a deploy, and the next one has a list to read", async (t) => {
  const answers: [string, () => Promise<Response>, RegExp][] = [
    [
      "no list yet",
      () => Promise.resolve(new Response("", { status: 404 })),
      /^ {2}web: the live version has no list/,
    ],
    [
      "an error",
      () => Promise.resolve(new Response("", { status: 503 })),
      /^ {2}!! .*HTTP 503/,
    ],
    [
      "nobody there",
      () => Promise.reject(new Error("refused")),
      /^ {2}!! .*refused/,
    ],
    [
      "a page",
      () => Promise.resolve(new Response("<html>")),
      /^ {2}!! .*isn't a list/,
    ],
  ];
  for (const [what, get, line] of answers) {
    const assets = build(t, ["page.a.js"]);
    const said = await deploy(assets, get, DAY);
    assert.equal(said.length, 1, what);
    assert.match(said[0] ?? "", line, what);
    assert.deepEqual(
      readList(readFileSync(join(assets, LIST), "utf8")),
      { own: ["page.a.js"], kept: {} },
      what,
    );
  }
});

void test("a script that can't be fetched is named and left out of the list", async (t) => {
  const first = build(t, ["page.a.js", "terminal.a.js"]);
  await deploy(first, serving(build(t, [])), 0);
  rmSync(join(first, "_astro/terminal.a.js"));
  const second = build(t, ["page.b.js"]);
  const said = await deploy(second, serving(first), DAY);
  assert.match(said.at(-1) ?? "", /^ {2}!! .*left out: terminal\.a\.js$/);
  assert.deepEqual(readList(readFileSync(join(second, LIST), "utf8")), {
    own: ["page.b.js"],
    kept: { "page.a.js": DAY },
  });
});

void test("a name that isn't one file's is never made a path", () => {
  assert.deepEqual(
    readList(
      JSON.stringify({
        own: ["../sw.js", "a/b.js", "..", ".x", "ok.a-_1.js", 3],
        kept: { "../../x": 1, "fine.js": 2, "odd.js": "2" },
      }),
    ),
    { own: ["ok.a-_1.js"], kept: { "fine.js": 2 } },
  );
});
