// A status is just text (lib/status-refs.ts): what it names is linked as a comment's is, and
// nothing that only looks like a reference is.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closingOf,
  shortRef,
  statusLinks,
  statusParts,
  statusRefs,
  type RefNow,
  type RefsNow,
} from "../src/lib/status-refs.ts";

void test("links owner/name#12, #12 in the indexed issue's repository, and @mentions", () => {
  assert.deepEqual(
    statusParts(
      "On #9 with @githost/lead and @mona, then githost/program#344.",
      "githost/githost",
    ),
    [
      { text: "On " },
      { text: "#9", href: "/githost/githost/issues/9" },
      { text: " with " },
      { text: "@githost/lead", href: "/agents/githost/lead" },
      { text: " and " },
      { text: "@mona", href: "/mona" },
      { text: ", then " },
      { text: "githost/program#344", href: "/githost/program/issues/344" },
      { text: "." },
    ],
  );
});

void test("leaves #12 alone without a repository, and what's inside a word, a path, a URL or an address", () => {
  const text = "#9 in C#, a/b/c#4, https://x.dev/a#3 and mona@example.com";
  assert.deepEqual(statusParts(text), [{ text }]);
});

void test("a #12 alone after another repository's issue stays words: which repository it's in isn't known", () => {
  assert.deepEqual(
    statusParts("On githost/program#344, then #9.", "githost/program"),
    [
      { text: "On " },
      { text: "githost/program#344", href: "/githost/program/issues/344" },
      { text: ", then #9." },
    ],
  );
});

const now = (title: string, rest: Partial<RefNow> = {}): RefNow => ({
  repo: "ada/maps",
  title,
  isPull: false,
  state: "open",
  ...rest,
});

void test("what's hidden and what isn't there read alike: words, and no row", () => {
  const said = {
    text: "ada/secret#1 and ada/maps#99, after ada/maps#2",
    issue: null,
  };
  const links: RefsNow = new Map([
    ["ada/secret#1", null],
    ["ada/maps#99", null],
    ["ada/maps#2", now("Draw the roads", { isPull: true, state: "merged" })],
  ]);
  assert.deepEqual(statusParts(said.text, null, links), [
    { text: "ada/secret#1 and ada/maps#99, after " },
    { text: "ada/maps#2", href: "/ada/maps/issues/2" },
  ]);
  assert.deepEqual(statusLinks(said, links), [
    {
      href: "/ada/maps/issues/2",
      repo: "ada/maps",
      short: "#2",
      now: now("Draw the roads", { isPull: true, state: "merged" }),
    },
  ]);
});

void test("each is listed once, the issue it's indexed by too when its words don't name it, by the repository's name now", () => {
  const said = {
    text: "ada/old#2, and Ada/Old#2 again",
    issue: { repo: "ada/maps", number: 5 },
  };
  assert.equal(statusRefs(said).length, 2);
  assert.deepEqual(
    statusLinks(
      said,
      new Map([
        ["ada/old#2", now("Draw the roads")],
        ["ada/maps#5", now("Roads")],
      ]),
    ).map((l) => [l.href, l.repo + l.short]),
    [
      ["/ada/maps/issues/2", "ada/maps#2"],
      ["/ada/maps/issues/5", "ada/maps#5"],
    ],
  );
  // Not looked up: the words link it, so only the one they don't name has a row.
  assert.deepEqual(
    statusLinks(said, new Map()).map((l) => [l.repo + l.short, l.now]),
    [["ada/maps#5", null]],
  );
});

void test("a repository's own page shortens its own references, and no other's", () => {
  assert.equal(shortRef("ada/maps#12", "Ada/Maps"), "#12");
  assert.equal(shortRef("ada/maps-old#12", "ada/maps"), "ada/maps-old#12");
  assert.equal(shortRef("bo/tiles#3", "ada/maps"), "bo/tiles#3");
  assert.equal(shortRef("#12", "ada/maps"), "#12");
  assert.equal(shortRef("ada/maps#12", undefined), "ada/maps#12");
});

void test("a folded status lists only what the words in view name, and a #12 there keeps its repository", () => {
  const said = {
    text: "On #1. Later, ada/maps#2.",
    issue: { repo: "ada/maps", number: 1 },
  };
  const links = new Map([
    ["ada/maps#1", now("Draw the roads")],
    ["ada/maps#2", now("Name the rivers")],
  ]);
  const short = (inView?: string) =>
    statusLinks(said, links, inView).map((l) => l.short);
  assert.deepEqual(short(), ["#1", "#2"]);
  assert.deepEqual(short("On #1."), ["#1"]);
  // Not even the one it's indexed by, where the words in view don't name it.
  assert.deepEqual(short("Later."), []);
});

void test("Done can close the issue a goal is, where it's open and the reader may, and names whoever else has it", () => {
  const may = { ...now("Draw the roads"), mayClose: true as const };
  const links = new Map([
    ["ada/maps#1", may],
    ["ada/maps#2", { ...may, goalOf: ["ada/scout", "ada/Tiler"] }],
    ["ada/maps#3", now("Not theirs to close")],
  ]);
  const of = (sentence: string, number?: number) =>
    closingOf(
      {
        sentence,
        issue: number === undefined ? undefined : { repo: "ada/maps", number },
      },
      links,
      "ada/tiler",
    );
  assert.deepEqual(of("Ada/Maps#1"), {
    issue: "ada/maps#1",
    title: "Draw the roads",
    alsoOf: [],
  });
  assert.deepEqual(of("", 1), {
    issue: "ada/maps#1",
    title: "Draw the roads",
    alsoOf: [],
  });
  assert.deepEqual(of("ada/maps#2")?.alsoOf, ["ada/scout"]);
  // Said in other words, the goal may be one part of its issue.
  assert.equal(of("Only the ring road", 1), undefined);
  assert.equal(of("ada/maps#3"), undefined);
  assert.equal(of("ada/maps#4"), undefined);
});
