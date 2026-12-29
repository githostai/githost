// The browser suite holds what opening a page writes to a list (tests/web/writes.ts). It's long and seldom run, so how
// it reads a write is tried here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LISTED, unlisted, written } from "../../../tests/web/writes.ts";

const page = "/ada/atlas/issues/12";

void test("a write that's listed for its request passes", () => {
  assert.deepEqual(
    unlisted([
      {
        page,
        by: "RepoDomain GET /issues/12/page",
        tables: ["issue_types_held", "issue_types_read"],
        unnamed: 0,
      },
      {
        page,
        by: "AccountDomain POST /verify/front",
        tables: ["Token.lastUsedAt"],
        unnamed: 0,
      },
    ]),
    [],
  );
});

void test("one that isn't is named once, with the page, though its request may write something else", () => {
  const by = (n: number): string => `RepoDomain GET /issues/${String(n)}/page`;
  assert.deepEqual(
    unlisted([
      { page, by: by(12), tables: ["issue_types_held", "issues"], unnamed: 0 },
      {
        page: "/ada/atlas/issues/7",
        by: by(7),
        tables: ["issues"],
        unnamed: 0,
      },
    ]),
    [
      `opening ${page}: RepoDomain GET /issues/N/page writes issues, which tests/web/writes.ts doesn't list`,
    ],
  );
});

void test("a request is its whole path: one below a listed one isn't listed", () => {
  assert.equal(
    unlisted([
      {
        page,
        by: "RepoDomain GET /settings",
        tables: ["CredentialUsed"],
        unnamed: 0,
      },
    ]).length,
    1,
  );
});

void test("a statement's table is read from it, and a key's write is itself", () => {
  assert.deepEqual(
    [
      "INSERT INTO marks (thing, at) VALUES (?, ?)",
      "INSERT OR IGNORE INTO marks (thing) VALUES (?)",
      "UPDATE threads SET unread = 0",
      "DELETE FROM code_front",
      "WITH x AS (SELECT 1) UPDATE reviews SET at = 1",
      "kv.put",
    ].flatMap(written),
    ["marks", "marks", "threads", "code_front", "reviews", "kv.put"],
  );
});

void test("where a table holds who may do what, the columns are named, so its other columns aren't listed", () => {
  assert.deepEqual(
    [
      "UPDATE access SET creator_path = ? WHERE repo_id = ? AND creator_path IS NULL",
      "UPDATE repo SET name = ?, settings = json_set(settings, '$.a, b', json(?)), version = MAX(version, ?) + 1 WHERE wiki_of = ?",
      "UPDATE access SET role = (SELECT r.role FROM roles r WHERE r.id = ?), at = ? RETURNING role",
      "INSERT INTO access (role) VALUES (?) ON CONFLICT (repo_id) DO UPDATE SET role = excluded.role",
      "DELETE FROM Token WHERE tokenId = ?",
    ].map(written),
    [
      ["access.creator_path"],
      ["repo.name", "repo.settings", "repo.version"],
      ["access.role", "access.at"],
      ["access", "access.role"],
      ["Token"],
    ],
  );
  const by = "TenantDomain GET /reach/role";
  assert.equal(
    unlisted([{ page, by, tables: ["access.role"], unnamed: 0 }]).length,
    1,
  );
});

void test("rows written that the trace doesn't name fail too", () => {
  assert.deepEqual(
    unlisted([
      { page, by: "InboxDomain POST /visit", tables: ["marks"], unnamed: 2 },
    ]),
    [
      `opening ${page}: InboxDomain POST /visit writes 2 rows the trace doesn't name, which tests/web/writes.ts doesn't list`,
    ],
  );
});

void test("each request is listed once, with a reason", () => {
  assert.equal(new Set(LISTED.map((l) => l.by)).size, LISTED.length);
  for (const l of LISTED) assert.ok(l.why !== "" && l.tables.length > 0, l.by);
});
