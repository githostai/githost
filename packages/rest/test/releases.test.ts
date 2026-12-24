import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  beginAssetUpload,
  completeAssetUpload,
  createRelease,
  getRelease,
  listReleases,
  uploadAsset,
  uploadAssetPart,
  type AssetPartUpload,
  type AssetUpload,
} from "../src/releases.ts";
import {
  BOUNDS as NOTES_BOUNDS,
  generateNotes,
  issuesSection,
} from "../src/release-notes.ts";
import { COMMIT } from "./code-fake.ts";
import { textOf } from "../src/rendered.ts";
import { namedIn } from "@githost/repo/releases-named";
import { HEAD } from "./code-fake.ts";
import { KIOSK, MONA, ORIGIN, mona, stranger, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("releases", () => {
  void it("lists GitHub's releases, the author named, the upload_url templated", async () => {
    const { deps, counts, collabCalls } = world(stranger);
    const page = await listReleases(deps, "mona", "kiosk", { limit: 10 });
    assert.deepEqual(
      [collabCalls.at(0)?.object, collabCalls.at(0)?.path],
      ["r" + String(KIOSK), "/releases"],
    );
    const r = page.items.at(0);
    assert.equal(r?.tag_name, "v1.0.0");
    assert.equal(r.author.login, "mona");
    assert.equal(
      r.upload_url,
      ORIGIN + "/api/v3/repos/mona/kiosk/releases/1/assets{?name,label}",
    );
    assert.equal(page.next, null);
    within(counts, BOUNDS.listReleases, 3);
  });

  void it("reads one by id, by tag and the latest; one that isn't is 404", async () => {
    const { deps, counts } = world(stranger);
    for (const which of [
      { kind: "id", releaseId: 1 },
      { kind: "tag", tag: "v1.0.0" },
      { kind: "latest" },
    ] as const)
      assert.equal(
        (await getRelease(deps, "mona", "kiosk", which)).tag_name,
        "v1.0.0",
      );
    within(counts, 3 * BOUNDS.getRelease, 9);
    await assert.rejects(
      getRelease(deps, "mona", "kiosk", { kind: "id", releaseId: 99 }),
      status(404),
    );
  });

  void it("adds the notes as HTML when they're asked for, in one render", async () => {
    const { deps, counts } = world(stranger);
    const one = await getRelease(
      deps,
      "mona",
      "kiosk",
      { kind: "latest" },
      "full",
    );
    assert.equal(one.body_html, `<p>${one.body ?? ""}</p>`);
    assert.equal(counts.code, 1);
    const page = await listReleases(deps, "mona", "kiosk", {}, "full");
    assert.equal(page.items[0]?.body_html, one.body_html);
    assert.equal(
      "body_html" in
        (await getRelease(deps, "mona", "kiosk", { kind: "latest" })),
      false,
    );
  });

  void it("answers each of GitHub's media types in its forms: raw the body, html body_html alone, text body_text alone, full all three", async () => {
    const { deps } = world(stranger);
    const latest = { kind: "latest" } as const;
    const raw = await getRelease(deps, "mona", "kiosk", latest, "raw");
    const notes = raw.body ?? "";
    assert.notEqual(notes, "");
    const html = await getRelease(deps, "mona", "kiosk", latest, "html");
    assert.equal("body" in html, false);
    assert.equal(html.body_html, `<p>${notes}</p>`);
    assert.equal("body_text" in html, false);
    const text = await getRelease(deps, "mona", "kiosk", latest, "text");
    assert.equal("body" in text, false);
    assert.equal(text.body_text, notes);
    assert.equal("body_html" in text, false);
    const full = await getRelease(deps, "mona", "kiosk", latest, "full");
    assert.deepEqual(
      [full.body, full.body_text, full.body_html],
      [notes, notes, `<p>${notes}</p>`],
    );
  });

  void it("reads rendered HTML as its text: tags dropped, entities read, blocks on lines of their own", () => {
    assert.equal(
      textOf(
        "<h2>New</h2>\n<p><strong>Fast</strong> &amp; small &lt;3, &quot;it&#39;s&quot; &#x2713;</p>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>",
      ),
      'New\n\nFast & small <3, "it\'s" \u2713\n\none\n\ntwo',
    );
    // A reference no string can hold reads as U+FFFD, never a throw.
    assert.equal(textOf("<p>&#99999999;&#xD800;</p>"), "\ufffd\ufffd");
  });

  void it("writes a release's notes from what's merged since the one before, alone or as it's made", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const at = ORIGIN + "/mona/kiosk";
    const commit = (i: number): string => {
      const oid = String(i).padStart(40, "0");
      return `[${oid.slice(0, 7)}](${at}/commit/${oid})`;
    };
    const notes =
      "## What's Changed\n* Wrap the header by @mona in " +
      at +
      "/pull/7\n\n" +
      [
        "## Issues its commits name",
        "Open when these notes were written:",
        `* Header too wide in ${at}/issues/3, assigned to @mona\n` +
          `  * ${commit(1)} Narrow the header (#3), by Mona\n` +
          `  * ${commit(2)} Header: wrap long names, by Mona\n` +
          `  * ${commit(4)} Header: keep the search box (kiosk#3), by Mona\n` +
          "  * and 1 more commit",
        "Closed:",
        `* Hours are wrong in ${at}/issues/2\n` +
          `  * ${commit(5)} Right hours on Sundays, by Mona`,
      ].join("\n\n") +
      "\n\n**Full Changelog**: " +
      at +
      "/compare/v1.0.0...v2";
    assert.deepEqual(
      await generateNotes(deps, "mona", "kiosk", { tag_name: "v2" }),
      { name: "v2", body: notes },
    );
    // The fake's seven commits are one page of the two it may read.
    within(counts, NOTES_BOUNDS.generateNotes, 5);
    const asked = collabCalls.at(-1);
    assert.equal(asked?.path, "/releases/notes/pulls");
    // What the commits name here, a pull request's number too: the repository says which are issues.
    assert.deepEqual(asked.body, {
      commits: [
        HEAD,
        ...[1, 2, 3, 4, 5, 6].map((i) => String(i).padStart(40, "0")),
      ],
      issues: [3, 7, 2],
    });
    await createRelease(deps, "mona", "kiosk", {
      tag_name: "v2",
      body: "The second.",
      generate_release_notes: true,
    });
    assert.deepEqual(collabCalls.at(-1)?.body, {
      tag: "v2",
      name: "v2",
      body: "The second.\n\n" + notes,
    });
    await assert.rejects(
      generateNotes(world().deps, "mona", "kiosk", { tag_name: "v2" }),
      status(401),
    );
  });

  void it("creates from GitHub's body, refusing what it doesn't keep before any call", async () => {
    const { deps, collabCalls } = world(mona);
    const made = await createRelease(deps, "mona", "kiosk", {
      tag_name: "v1.0.0",
      name: "One",
      body: "The first.",
    });
    assert.equal(made.tag_name, "v1.0.0");
    assert.deepEqual(collabCalls.at(0)?.body, {
      tag: "v1.0.0",
      name: "One",
      body: "The first.",
    });
    const before = collabCalls.length;
    for (const body of [
      {},
      { tag_name: "" },
      { tag_name: "v2", discussion_category_name: "news" },
    ])
      await assert.rejects(
        createRelease(deps, "mona", "kiosk", body),
        status(422),
      );
    assert.equal(collabCalls.length, before);
    await assert.rejects(
      createRelease(world().deps, "mona", "kiosk", { tag_name: "v2" }),
      status(401),
    );
  });

  void it("uploads through the stream it's given, the asset named for its release's tag", async () => {
    const { deps } = world(mona);
    const asked: unknown[] = [];
    const upload: AssetUpload = (repoId, releaseId, meta) => {
      asked.push([repoId, releaseId, meta]);
      return Promise.resolve({
        repoId,
        releaseId,
        assetId: 7,
        name: meta.name,
        label: meta.label ?? null,
        contentType: meta.contentType,
        bytes: meta.bytes,
        state: "uploaded",
        uploader: { accountId: MONA, ownerId: null },
        downloads: 0,
        createdAt: 1,
        updatedAt: 1,
      });
    };
    const body = new Blob(["hello"]).stream();
    // Stored, it's answered as stored, whatever stops answering then (githost#858).
    const gone = (): Error => new Error("D1_ERROR: Network connection lost.");
    const a = await uploadAsset(
      {
        ...deps,
        get directory() {
          if (asked.length > 0) throw gone();
          return deps.directory;
        },
        get collab() {
          if (asked.length > 0) throw gone();
          return deps.collab;
        },
      },
      upload,
      "mona",
      "kiosk",
      1,
      { name: "a.txt", label: undefined, contentType: "text/plain", bytes: 5 },
      body,
    );
    assert.deepEqual(asked, [
      [
        KIOSK,
        1,
        {
          name: "a.txt",
          label: undefined,
          contentType: "text/plain",
          bytes: 5,
        },
      ],
    ]);
    assert.equal(a.name, "a.txt");
    assert.equal(
      a.browser_download_url,
      ORIGIN + "/mona/kiosk/releases/download/v1.0.0/a.txt",
    );
    for (const meta of [
      { name: undefined, label: undefined, contentType: "x", bytes: 5 },
      { name: "b", label: undefined, contentType: "x", bytes: 0 },
    ])
      await assert.rejects(
        uploadAsset(deps, upload, "mona", "kiosk", 1, meta, body),
        status(422),
      );
    assert.equal(asked.length, 1);
  });
  void it("uploads in parts: begun and completed at the Repo, each part through the stream it's given", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const begun = await beginAssetUpload(
      deps,
      "mona",
      "kiosk",
      1,
      { name: "big.bin", label: undefined },
      { size: 9 },
    );
    assert.deepEqual(
      [collabCalls.at(1)?.path, collabCalls.at(1)?.body],
      [
        "/releases/1/assets/uploads",
        {
          name: "big.bin",
          contentType: "application/octet-stream",
          bytes: 9,
        },
      ],
    );
    assert.equal(begun.asset_id, 7);
    assert.equal(begun.part_size, 64 * 1024 ** 2);
    assert.equal(begun.id, 7);
    assert.equal(begun.state, "starter");
    assert.equal(
      begun.browser_download_url,
      ORIGIN + "/mona/kiosk/releases/download/v1.0.0/big.bin",
    );
    within(counts, BOUNDS.beginAssetUpload, 4);

    const asked: unknown[] = [];
    const upload: AssetPartUpload = (repoId, assetId, n, bytes) => {
      asked.push([repoId, assetId, n, bytes]);
      return Promise.resolve({ partNumber: n, etag: "e" + String(n) });
    };
    const body = new Blob(["hello"]).stream();
    assert.deepEqual(
      await uploadAssetPart(deps, upload, "mona", "kiosk", 7, 1, 5, body),
      { part_number: 1, etag: "e1" },
    );
    assert.deepEqual(asked, [[KIOSK, 7, 1, 5]]);
    await assert.rejects(
      uploadAssetPart(deps, upload, "mona", "kiosk", 7, 10_001, 5, body),
      status(422),
    );
    await assert.rejects(
      uploadAssetPart(
        deps,
        upload,
        "mona",
        "kiosk",
        7,
        2,
        64 * 1024 ** 2 + 1,
        body,
      ),
      status(413),
    );
    assert.equal(asked.length, 1);

    const before = collabCalls.length;
    const done = await completeAssetUpload(deps, "mona", "kiosk", 7, {
      parts: [{ part_number: 1, etag: "e1" }],
    });
    assert.deepEqual(collabCalls.at(before)?.body, {
      parts: [{ partNumber: 1, etag: "e1" }],
    });
    assert.equal(done.state, "uploaded");
    for (const parts of [
      undefined,
      [],
      [{ part_number: 0, etag: "e" }],
      [{ part_number: 1 }],
    ])
      await assert.rejects(
        completeAssetUpload(deps, "mona", "kiosk", 7, { parts }),
        status(422),
      );
    for (const b of [{}, { size: 0 }, { size: 2 * 1024 ** 3 + 1 }])
      await assert.rejects(
        beginAssetUpload(
          deps,
          "mona",
          "kiosk",
          1,
          { name: "b", label: undefined },
          b,
        ),
        status(422),
      );
    await assert.rejects(
      beginAssetUpload(
        world().deps,
        "mona",
        "kiosk",
        1,
        { name: "b", label: undefined },
        { size: 1 },
      ),
      status(401),
    );
  });
});

void describe("the issues commits name", () => {
  const named = (message: string, parents: readonly string[] = ["p"]) => [
    ...namedIn([{ message, parents }], "githost", "githost").keys(),
  ];

  void it("reads #n, and this repository's name in front of it, whatever its case", () => {
    assert.deepEqual(named("Fix login (#12)"), [12]);
    assert.deepEqual(named("#12, #13 and #12 again"), [12, 13]);
    assert.deepEqual(named("githost#14: words"), [14]);
    assert.deepEqual(named("GitHost/githost#15"), [15]);
  });

  void it("leaves another repository's, and what only looks like one", () => {
    assert.deepEqual(named("program#191 and other/githost#5"), []);
    assert.deepEqual(named("mona/githost.old#5, a/githost/githost#5"), []);
    assert.deepEqual(named("https://x.test/a#12 &#39; C#7 `#8` #0 #9a"), []);
    assert.deepEqual(named("```\n#12\n```\n"), []);
  });

  void it("counts a merge only for what no other commit names", () => {
    const own = { message: "Fix (#1)", parents: ["a"] };
    const merge = { message: "Merge #1 and #2", parents: ["a", "b"] };
    assert.deepEqual(
      [...namedIn([merge, own], "githost", "githost")],
      [
        [1, [own]],
        [2, [merge]],
      ],
    );
  });

  void it("folds a long list, and says work that landed twice once", () => {
    const issue = (number: number) => ({
      number,
      title: `Issue ${String(number)}`,
      state: number > 4 ? ("open" as const) : ("closed" as const),
      assignees: [],
    });
    const commit = (oid: string, message: string) => ({
      ...COMMIT,
      oid: oid.repeat(40),
      message,
    });
    const named = new Map([
      [12, [commit("a", "Again"), commit("b", "Again"), commit("c", "Once")]],
    ]);
    const section = (n: number, total = n) =>
      issuesSection(
        {
          items: Array.from({ length: n }, (_, i) => issue(n - i)),
          total,
        },
        named,
        "https://x.test/a/b",
        String,
      ) ?? "";
    assert.match(
      section(12),
      /^## Issues its commits name\n\n<details><summary>12 issues, 8 open when these notes were written<\/summary>\n\nOpen when [\s\S]+\n\n<\/details>$/,
    );
    assert.match(
      section(12),
      /\/issues\/12\n {2}\* \[aaaaaaa\]\(\S+\) Again, by Mona\n {2}\* and 1 more commit\n\* /,
    );
    assert.ok(!section(10).includes("<details>"));
    // Past the most that are listed, all are closed: an assignee's open one is never among them.
    assert.match(
      section(12, 15),
      /\n\nAnd 3 more closed issues\.\n\n<\/details>$/,
    );
  });
});
