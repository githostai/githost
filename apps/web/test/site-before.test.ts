// Where a pull request's newest commit was put online before its merge (lib/site-before.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitsToAsk, siteBefore } from "../src/lib/site-before.ts";
import { onSite } from "../src/lib/went-out.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const one = {
  sha: HEAD,
  environment: "preview-7",
  state: "success" as const,
  environmentUrl: "https://pr-7.shop.example/boats",
  logUrl: "https://githost.example/ada/shop/actions/runs/3/job/7",
  production: false,
  createdAt: 100,
  updatedAt: 160,
  said: { accountId: 12, ownerId: 3 },
};

void test("one that's online opens at its address, and says who reported it and when", () => {
  assert.deepEqual(siteBefore([one], HEAD), {
    places: [
      {
        environment: "preview-7",
        now: "live",
        open: {
          href: "https://pr-7.shop.example/boats",
          host: "pr-7.shop.example",
        },
        log: "https://githost.example/ada/shop/actions/runs/3/job/7",
        by: 12,
        at: 160,
      },
    ],
    earlier: undefined,
  });
});

void test("a workflow's job is the workflow's word, and nobody's name", () => {
  assert.equal(
    siteBefore([{ ...one, said: "workflow" as const }], HEAD)?.places[0]?.by,
    "workflow",
  );
});

void test("nobody is named where it isn't known who reported it", () => {
  const place = siteBefore([{ ...one, said: undefined }], HEAD)?.places[0];
  assert.equal(place?.by, undefined);
  assert.equal(place?.open?.host, "pr-7.shop.example");
});

void test("a log kept anywhere but here says where", () => {
  const here = "https://githost.example";
  assert.equal(onSite(one.logUrl, here), "");
  assert.equal(
    onSite("https://githost.example@logs.example/3", here),
    " on logs.example",
  );
});

void test("nothing is said where nothing was reported, or where it went nowhere to open", () => {
  assert.equal(siteBefore([], HEAD), undefined);
  for (const environmentUrl of ["", "javascript:alert(1)", "ftp://x.example"])
    assert.equal(siteBefore([{ ...one, environmentUrl }], HEAD), undefined);
});

void test("the site named is the one the link opens, whatever stands before it in the address", () => {
  assert.equal(
    siteBefore(
      [{ ...one, environmentUrl: "https://githost.ai@elsewhere.example/" }],
      HEAD,
    )?.places[0]?.open?.host,
    "elsewhere.example",
  );
});

void test("only what still stands there has a link", () => {
  for (const [state, now] of [
    [undefined, "waits"],
    ["in_progress", "going"],
    ["failure", "failed"],
    ["error", "failed"],
    ["inactive", "over"],
  ] as const) {
    const said = siteBefore([{ ...one, state }], HEAD)?.places[0];
    assert.equal(said?.now, now);
    assert.equal(said.open, undefined, now);
  }
});

void test("a place is said once, as its newest stands, so an earlier success doesn't stand in for it", () => {
  assert.deepEqual(
    siteBefore(
      [
        { ...one, state: "in_progress" },
        { ...one, environment: "Preview-7" },
        { ...one, environment: "storybook" },
      ],
      HEAD,
    )?.places.map((p) => [p.environment, p.now]),
    [
      ["storybook", "live"],
      ["preview-7", "going"],
    ],
  );
});

void test("an earlier commit's preview is never offered: it's named, where the newest has none", () => {
  const old = { ...one, sha: OLD };
  assert.deepEqual(siteBefore([old], HEAD), { places: [], earlier: OLD });
  // Replaced since by another branch's, it was online all the same.
  assert.equal(siteBefore([{ ...old, state: "inactive" }], HEAD)?.earlier, OLD);
  // The newest is on its way: that says it.
  const both = siteBefore([{ ...one, state: "in_progress" }, old], HEAD);
  assert.ok(both !== undefined);
  assert.deepEqual(
    both.places.map((p) => [p.now, p.open]),
    [["going", undefined]],
  );
  assert.equal(both.earlier, undefined);
  // One that never was online, or gave no address, is nothing to miss.
  for (const never of [
    { ...old, state: "failure" as const },
    { ...old, environmentUrl: "" },
  ])
    assert.equal(siteBefore([never], HEAD), undefined);
});

void test("ten commits at most are asked about, the newest first and each once", () => {
  assert.deepEqual(commitsToAsk(HEAD, [OLD, HEAD, OLD]), [HEAD, OLD]);
  assert.equal(
    commitsToAsk(
      HEAD,
      Array.from({ length: 40 }, (_, i) => String(i).padStart(40, "0")),
    ).length,
    10,
  );
});
