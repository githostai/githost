// Every key and secret saved, as the page lists it (src/lib/account/all-saved.ts): a name once, with each place under it.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  allSavedOf,
  noneSaid,
  savedKey,
  type SavedAnswer,
} from "../src/lib/account/all-saved.ts";
import { keyAt, keyLinks } from "../src/lib/paging.ts";
import {
  formatKey,
  parseKey,
} from "../../repo/src/tenant/names-kept/names-kept.ts";

const org = { kind: "organization", id: 5, login: "geo" } as const;
const none = {
  repository: null,
  number: null,
  environment: null,
  at: null,
  byId: null,
};
const orbit = { repoId: 1, name: "orbit" };
const nobody = (): undefined => undefined;
const entries: SavedAnswer["entries"] = [
  { ...none, name: "NPM_TOKEN", kind: "key", number: 4 },
  { ...none, name: "npm_token", kind: "actions", repository: orbit },
  { ...none, name: "TIDE", kind: "codespaces" },
];

void test("a name is listed once, whatever its capitals, with each place that saves it", () => {
  const all = allSavedOf(
    org,
    {
      entries,
      next: null,
      goesOn: false,
      unknown: { repositories: [orbit], total: 3, own: ["actions"] },
    },
    nobody,
  );
  deepStrictEqual(
    all.names.map((n) => [
      n.name,
      n.places.map((x) => `${x.where}: ${x.what}`),
    ]),
    [
      [
        "NPM_TOKEN",
        ["geo: saved key", "geo/orbit: Actions secret, as npm_token"],
      ],
      ["TIDE", ["geo: Codespaces secret"]],
    ],
  );
  strictEqual(all.moreUnheard, 2);
  deepStrictEqual(all.unread, ["Actions secrets"]);
});

void test("each place says when its value was saved and by whom, where that's known", () => {
  const all = allSavedOf(
    org,
    {
      entries: [
        { ...none, name: "TIDE", kind: "key", number: 4, at: 1000, byId: 7 },
        { ...none, name: "TIDE", kind: "actions", at: 2000, byId: 8 },
        { ...none, name: "TIDE", kind: "actions", repository: orbit, at: 3000 },
        { ...none, name: "TIDE", kind: "codespaces" },
      ],
      next: null,
      goesOn: false,
      unknown: { repositories: [], total: 0, own: [] },
    },
    (id) =>
      id === 7
        ? { login: "ada", byViewer: true }
        : id === 8
          ? { login: undefined, byViewer: false }
          : undefined,
  );
  deepStrictEqual(
    all.names[0]?.places.map((x) => [x.at, x.by]),
    [
      [1000, { login: "ada", byViewer: true }],
      [2000, { login: undefined, byViewer: false }],
      [3000, undefined],
      [undefined, undefined],
    ],
  );
});

void test("nothing found is a plain no only when everything has been heard from", () => {
  for (const first of [true, false])
    for (const find of ["", "NPM"]) {
      const unheard = noneSaid(find, first, false);
      strictEqual(/The places above may still have/.test(unheard), true);
      strictEqual(/The places above/.test(noneSaid(find, first, true)), false);
    }
  strictEqual(
    noneSaid("NPM", true, true),
    "No key or secret here has “NPM” in its name.",
  );
});

void test("the way back keeps each page's cursor, an environment's comma included", () => {
  const first = formatKey(["A", 1, "environment", "eu, west/é"]);
  const second = formatKey(["B", 2, "key", "7"]);
  strictEqual(savedKey(first), true);
  strictEqual(savedKey("nonsense"), false);
  const at = (path: string): URL => new URL(path, "https://githost.test");
  const page2 = keyLinks(
    at("/settings/saved"),
    { after: null, trail: [] },
    first,
  );
  const url2 = at(page2.next ?? "");
  const page3 = keyLinks(url2, keyAt(url2, savedKey), second);
  const url3 = at(page3.next ?? "");
  const got = keyAt(url3, savedKey);
  deepStrictEqual(got, { after: second, trail: [first] });
  strictEqual(keyLinks(url3, got, null).previous, page2.next);
  deepStrictEqual(parseKey(first), ["A", 1, "environment", "eu, west/é"]);
});
