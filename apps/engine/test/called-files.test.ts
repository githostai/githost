// A run's calls of workflows on github.com (src/called-files.ts), against answers shaped as github.com's
// are: which commit a ref names, what can't be had is said, and only what's to be tried again throws.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readCalled } from "../src/called-files.ts";
import { MAX_CALLED } from "../src/routes.ts";

const FILE = ".github/workflows/build.yml";
const USES = "docs/shared/" + FILE;
const oid = (c: string) => c.repeat(40);
const line = (s: string) => (s.length + 5).toString(16).padStart(4, "0") + s;
const REFS =
  line(oid("a") + " refs/heads/v1") +
  "\n" +
  line(oid("b") + " refs/tags/v1 peeled:" + oid("c")) +
  "\n" +
  line(oid("d") + " refs/tags/v1.2") +
  "\n" +
  line(oid("e") + " refs/heads/main") +
  "\n0000";

/** github.com with one repository, docs/shared, and what was asked of it. */
function github(over: Readonly<Record<string, Response>> = {}) {
  const asked: string[] = [];
  const send: Parameters<typeof readCalled>[1] = (url, init) => {
    asked.push(init.method + " " + url);
    assert.equal(init.redirect, "manual");
    const special = over[url];
    if (special !== undefined) return Promise.resolve(special);
    if (url === "https://github.com/docs/shared.git/git-upload-pack")
      return Promise.resolve(new Response(REFS));
    if (url.startsWith("https://raw.githubusercontent.com/docs/shared/"))
      return Promise.resolve(
        url.endsWith("/" + FILE)
          ? new Response("on: workflow_call\n")
          : new Response("404: Not Found", { status: 404 }),
      );
    return Promise.resolve(new Response("", { status: 401 }));
  };
  const one = async (uses: string) =>
    (await readCalled({ uses: [uses] }, send)).files[0];
  return { asked, send, one };
}

void describe("a called workflow on github.com", () => {
  void it("is read at the commit its ref names: an annotated tag's before a branch's", async () => {
    const { asked, one } = github();
    assert.deepEqual(await one(USES + "@v1"), {
      uses: USES + "@v1",
      commit: oid("c"),
      content: "on: workflow_call\n",
    });
    assert.deepEqual(asked, [
      "POST https://github.com/docs/shared.git/git-upload-pack",
      "GET https://raw.githubusercontent.com/docs/shared/" +
        oid("c") +
        "/" +
        FILE,
    ]);
    assert.equal(
      Reflect.get(Object(await one(USES + "@main")), "commit"),
      oid("e"),
    );
  });

  void it("is read at a commit without asking for the refs", async () => {
    const { asked, one } = github();
    assert.equal(
      Reflect.get(Object(await one(USES + "@" + oid("9"))), "commit"),
      oid("9"),
    );
    assert.equal(asked.length, 1);
  });

  void it("that can't be had says why", async () => {
    const why = async (uses: string, over = {}) =>
      String(Reflect.get(Object(await github(over).one(uses)), "why"));
    // `v1.2` is there, and `v1.` isn't it.
    assert.match(await why(USES + "@v1."), /no tag or branch v1\./);
    assert.match(
      await why("nobody/none/" + FILE + "@v1"),
      /no public repository nobody\/none/,
    );
    assert.match(
      await why("docs/shared/.github/workflows/other.yml@v1"),
      /has no \.github\/workflows\/other\.yml at v1/,
    );
    const git = "https://github.com/docs/shared.git/git-upload-pack";
    assert.match(
      await why(USES + "@v1", {
        [git]: new Response(null, { status: 301, headers: { location: "x" } }),
      }),
      /has another name/,
    );
    assert.match(
      await why(USES + "@v1", { [git]: new Response("x".repeat(600_000)) }),
      /over 512 KiB/,
    );
  });

  void it("is tried again when github.com doesn't answer", async () => {
    const git = "https://github.com/docs/shared.git/git-upload-pack";
    for (const status of [429, 500, 503])
      await assert.rejects(
        github({ [git]: new Response("", { status }) }).one(USES + "@v1"),
        { status: 502 },
      );
    await assert.rejects(
      readCalled({ uses: [USES + "@v1"] }, () =>
        Promise.reject(new TypeError("no route")),
      ),
      { status: 502 },
    );
  });

  void it("asks for nothing but workflow files, a bounded number of them, and one it can't ask for holds up no other", async () => {
    const { asked, one, send } = github();
    for (const uses of [
      "docs/shared/README.md@v1",
      "docs/../" + FILE + "@v1",
      "../shared/" + FILE + "@v1",
      USES + "@a/../b",
      USES + "@v1\nref-prefix refs/pull/",
      "docs/shared/.github/workflows/a%2f..yml@v1",
      "docs/shared/.github/workflows/my build.yml@v1",
    ])
      assert.match(
        String(Reflect.get(Object(await one(uses)), "why")),
        /can't be read from github\.com/,
        uses,
      );
    await assert.rejects(
      readCalled({ uses: Array(MAX_CALLED + 1).fill(USES + "@v1") }, send),
      { status: 400 },
    );
    assert.deepEqual(asked, []);
    const { files } = await readCalled(
      { uses: ["docs/shared/.github/workflows/my build.yml@v1", USES + "@v1"] },
      send,
    );
    assert.deepEqual(
      files.map((f) => "commit" in f),
      [false, true],
    );
  });
});
