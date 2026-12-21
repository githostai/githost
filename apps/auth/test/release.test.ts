// Which releases a githost doesn't have, and which of those are urgent for it (src/release/release.ts); and that
// this repository's own list and its changelog agree.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { newerThan, parseReleases } from "../src/release/release.ts";

const at = (version: string, since?: string) => ({
  version,
  date: "2027-01-31",
  changes: `What ${version} changes.`,
  before: undefined,
  security: since === undefined ? undefined : { since },
});
const root = new URL("../../../", import.meta.url);
const read = (path: string): string =>
  readFileSync(new URL(path, root), "utf8");

void describe("the releases a githost doesn't have", () => {
  const published = [
    at("1.3.0", "1.1.0"),
    at("1.2.0"),
    at("1.1.0"),
    at("1.0.0"),
  ];
  const urgent = (own: readonly ReturnType<typeof at>[]) =>
    newerThan(own, published).map((r) => [r.version, r.urgent]);

  void it("are the ones its own list doesn't name, urgent when it runs the fault they fix", () => {
    assert.deepEqual(urgent(published), []);
    assert.deepEqual(urgent(published.slice(1)), [["1.3.0", true]]);
    assert.deepEqual(urgent(published.slice(3)), [
      ["1.3.0", false],
      ["1.2.0", false],
      ["1.1.0", false],
    ]);
  });

  void it("are all of them before the first release, and a fault may be there already", () => {
    assert.deepEqual(urgent([]).slice(0, 2), [
      ["1.3.0", true],
      ["1.2.0", false],
    ]);
  });
});

void describe("reading a list of releases", () => {
  void it("leaves out what it can't read, and ignores what a later format adds", () => {
    const [first, ...rest] =
      parseReleases({
        format: 9,
        releases: [
          { ...at("1.2.0"), security: null, later: true },
          { version: "<b>1.1</b>", date: "2027-01-01", changes: "" },
          "1.0.0",
        ],
      }) ?? [];
    assert.equal(first?.version, "1.2.0");
    assert.equal(first.security, undefined);
    assert.deepEqual(rest, []);
    for (const no of [undefined, null, [], "x", { releases: {} }])
      assert.equal(parseReleases(no), undefined);
  });

  void it("takes a fault that doesn't say when it started as one from the beginning", () => {
    const [r] =
      parseReleases({
        releases: [{ ...at("1.3.0"), security: true }],
      }) ?? [];
    assert.ok(r !== undefined);
    assert.equal(newerThan([at("1.0.0")], [r])[0]?.urgent, true);
  });
});

void describe("releases.json", () => {
  const listed: unknown = JSON.parse(read("releases.json"));
  const releases = parseReleases(listed) ?? [];

  void it("reads whole, newest first, each naming a release it has as a fault's start", () => {
    const raw: unknown = Reflect.get(Object(listed), "releases");
    assert.ok(Array.isArray(raw));
    assert.equal(releases.length, raw.length);
    const number = (v: string) =>
      v.split(".").reduce((n, part) => n * 10_000 + Number(part), 0);
    releases.forEach((r, i) => {
      const older = releases[i + 1];
      if (older !== undefined)
        assert.ok(number(r.version) > number(older.version), r.version);
      if (r.security !== undefined)
        assert.ok(
          releases.slice(i + 1).some((o) => o.version === r.security?.since),
          `${r.version}: the fault's first release is in the list`,
        );
    });
  });

  void it("lists each release the changelog has, and no other", () => {
    const headed = [
      ...read("CHANGELOG.md").matchAll(/^## (\d+(?:\.\d+){1,2})\b/gm),
    ].map((m) => m[1]);
    assert.deepEqual(
      releases.map((r) => r.version),
      headed,
    );
  });
});
