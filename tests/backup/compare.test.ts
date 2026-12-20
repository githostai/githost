// `node --test tests/backup/compare.test.ts`: a backup compared with one of the instance it was
// restored onto (scripts/backup-compare.ts): nothing said of a copy that has it all, and a line for each
// thing lost or changed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { localPath } from "../../scripts/backup.ts";
import { compareBackups } from "../../scripts/backup-compare.ts";

const root = mkdtempSync(join(tmpdir(), "compare-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** One commit, packed: its oid and its pack. */
const { oid, pack } = ((): { oid: string; pack: Buffer } => {
  const dir = join(root, "source");
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=mona", "-c", "user.email=mona@example.com", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  mkdirSync(dir);
  git("init", "--quiet");
  writeFileSync(join(dir, "README.md"), "# Kept\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Kept");
  git("repack", "-adq");
  const packs = join(dir, ".git", "objects", "pack");
  const file = readdirSync(packs).find((f) => f.endsWith(".pack"));
  assert.ok(file !== undefined);
  return {
    oid: git("rev-parse", "HEAD"),
    pack: readFileSync(join(packs, file)),
  };
})();

interface Told {
  /** The account ids here: each instance gives its own. */
  readonly id?: number;
  readonly refs?: Readonly<Record<string, string>>;
  readonly issues?: number;
  /** The first issue's title; its labels. */
  readonly title?: string;
  readonly labels?: readonly string[];
  /** Tables left out of the export whole. */
  readonly without?: readonly string[];
  /** The folder as it's brought without its packs. */
  readonly packless?: boolean;
  readonly said?: string;
  readonly option?: string;
  readonly bytes?: Buffer;
  readonly grant?: string;
  readonly access?: string;
  readonly statuses?: number;
  /** How many times mona's audit log has its one entry, which names mona under `id`. */
  readonly audit?: number;
  readonly claimer?: string;
  readonly join?: string;
  /** Deleted, and how long it could still be undeleted; and when the backup was taken. */
  readonly deleted?: { readonly by: string; readonly left_ms: number };
  readonly at?: number;
}

const PACK = "packs/{key}/1-x.pack";

/** A backup's folder, as `pnpm backup backup` leaves one: an agent, a repository, a Project, statuses. */
function backup(name: string, told: Told = {}): string {
  const dir = join(root, name);
  const put = (path: string, text: string | Buffer): string => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    return createHash("sha256").update(text).digest("hex");
  };
  const lines = (...xs: unknown[]): string =>
    xs.map((x) => JSON.stringify(x) + "\n").join("");
  const id = told.id ?? 5;
  put(
    "accounts.jsonl",
    lines(
      { format: 1, signin: { join: told.join ?? "open" } },
      { id, login: "mona", type: "User", teams: [] },
      {
        id: id + 1,
        login: "mona/scout",
        type: "Bot",
        owner: "mona",
        grant: { repos: [told.grant ?? "mona/web"] },
      },
      { id: 1, login: "acceptance", type: "Organization" },
      ...(told.claimer === undefined
        ? []
        : [{ id: 9, login: told.claimer, type: "User" }]),
    ),
  );
  const refs = lines(
    { columns: ["name", "oid", "peeled"] },
    ...Object.entries(told.refs ?? { "refs/heads/main": oid }).map(
      ([ref, at]) => [ref, at, null],
    ),
  );
  const people = lines(
    { columns: ["id", "login"] },
    [id, "mona"],
    [id + 1, "mona/scout"],
  );
  const tables: Record<string, { text: string; ids: object }> = {
    refs: { text: refs, ids: {} },
    issues: {
      text: lines(
        { columns: ["number", "title", "author_id"] },
        ...Array.from({ length: told.issues ?? 2 }, (_, i) => [
          i + 1,
          i === 0 ? (told.title ?? "Kept") : `Issue ${String(i + 1)}`,
          id,
        ]),
      ),
      ids: { author_id: "account" },
    },
    labels: {
      text: lines(
        { columns: ["name", "color"] },
        ...(told.labels ?? ["bug", "docs"]).map((l) => [l, "d73a4a"]),
      ),
      ids: {},
    },
    packs: { text: lines({ columns: ["key"] }, ["r1/1-x.pack"]), ids: {} },
    people: { text: people, ids: {} },
  };
  for (const t of told.without ?? []) delete tables[t];
  const grants = JSON.stringify({ direct: [["scout", told.access ?? "read"]] });
  const bytes = told.bytes ?? pack;
  const repo = (path: string): string => "mona/web/" + path;
  const kept = (
    at: (path: string) => string,
    of: Record<string, { text: string; ids: object }>,
    repoId?: number,
    more: object = {},
  ): Record<string, { rows: number; sha256: string }> => {
    put(
      at("manifest.json"),
      JSON.stringify({
        ...more,
        repo: { id: repoId },
        tables: Object.entries(of).map(([table, { text, ids }]) => ({
          name: table,
          ids,
          ...(JSON.parse(text.slice(0, text.indexOf("\n"))) as object),
        })),
      }),
    );
    return Object.fromEntries(
      Object.entries(of).map(([table, { text }]) => [
        table,
        {
          rows: text.split("\n").length - 2,
          sha256: put(at(`tables/${table}.jsonl`), text),
        },
      ]),
    );
  };
  const contents = {
    tables: kept(repo, tables, id * 100, {
      exported_at: new Date(told.at ?? 0).toISOString(),
      deleted: told.deleted ?? null,
    }),
    objects: [
      {
        path: PACK,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    ],
    grants: { sha256: put(repo("grants.json"), grants) },
    complete: true,
  };
  if (told.packless !== true) put(repo(localPath(PACK)), bytes);
  put(repo("contents.json"), JSON.stringify(contents));
  const project = (path: string): string => "_projects/mona/1/" + path;
  put(
    project("contents.json"),
    JSON.stringify({
      tables: kept(project, {
        project: {
          text: lines({ columns: ["id", "title", "creator"] }, [
            id,
            "Launch",
            JSON.stringify({ id, login: "mona" }),
          ]),
          ids: {},
        },
        items: {
          text: lines({ columns: ["item", "repo_id", "number"] }, [
            "a",
            id * 100,
            1,
          ]),
          ids: { repo_id: "repo" },
        },
        field_options: {
          text: lines({ columns: ["name"] }, [told.option ?? "Doing"]),
          ids: {},
        },
        repositories: {
          text: lines({ columns: ["id", "full_name"] }, [id * 100, "mona/web"]),
          ids: {},
        },
        people: { text: people, ids: {} },
      }),
      objects: [],
    }),
  );
  const said = lines(
    ...Array.from({ length: told.statuses ?? 4 }, (_, i) => ({
      id: id + i,
      by: "mona/scout",
      text: i === 0 ? (told.said ?? "Starting") : `Step ${String(i)}`,
      at: i,
      issue: { number: 1, repository: { repoId: id * 100, name: "mona/web" } },
      copies: [],
    })),
  );
  put(
    "_statuses/contents.json",
    JSON.stringify({
      tables: {
        mona: {
          rows: told.statuses ?? 4,
          sha256: put("_statuses/tables/mona.jsonl", said),
        },
      },
      objects: [],
    }),
  );
  const line =
    JSON.stringify({
      seq: 1,
      entry: {
        at: 10,
        what: "role",
        by: { id: told.id ?? 1 },
        from: { why: "repository-made" },
      },
      named: { account: { [String(told.id ?? 1)]: "mona" } },
    }) + "\n";
  const logged = line.repeat(told.audit ?? 1);
  put("_audit/tables/mona.jsonl", logged);
  put(
    "_audit/contents.json",
    JSON.stringify({
      tables:
        logged === ""
          ? {}
          : {
              mona: {
                rows: told.audit ?? 1,
                sha256: createHash("sha256").update(logged).digest("hex"),
              },
            },
      objects: [],
    }),
  );
  put(
    "backup.json",
    JSON.stringify({ done: ["mona/web"], failed: [], projects: ["mona/1"] }),
  );
  return dir;
}

const was = backup("was");

void test("says nothing differs when the copy has it all, under its own ids and beside its own claimer, not yet open to join", async () => {
  // More rows than the backup had: a restore writes some of its own.
  const r = await compareBackups(
    was,
    backup("same", {
      id: 50,
      issues: 3,
      statuses: 5,
      // Its own entry besides: a restore writes some.
      audit: 2,
      claimer: "claimer",
      join: "invite",
    }),
  );
  assert.deepEqual(r, {
    accounts: 2,
    repositories: 1,
    refs: 1,
    projects: 1,
    statuses: 4,
    // Refs, issues, labels; the Project, its item and its option; statuses.
    rows: 1 + 2 + 2 + 3 + 4,
    audit: 1,
    differs: [],
    extra: ["claimer"],
    notCompared: r.notCompared,
  });
  // It says what it leaves out: ids and visibility, and the two tables it doesn't read by row.
  assert.deepEqual(
    r.notCompared.map((l) => l.slice(0, l.indexOf(":"))),
    [
      "the ids each instance gives, the former ids a restore keeps beside an account, and who may see a restored repository or Project",
      "packs",
      "people",
    ],
  );
});

void test("says each thing the copy lost or has otherwise", async () => {
  const other = "1".repeat(40);
  const r = await compareBackups(
    was,
    backup("other", {
      refs: { "refs/heads/main": other, "refs/heads/new": oid },
      issues: 1,
      grant: "*",
      access: "admin",
      statuses: 3,
      audit: 0,
      join: "domains",
    }),
  );
  const [git, ...rest] = [...r.differs].sort((a, b) =>
    a.includes("fsck") ? -1 : b.includes("fsck") ? 1 : 0,
  );
  // main names a commit no pack has.
  assert.match(git ?? "", /^mona\/web: git fsck: /);
  assert.deepEqual(rest, [
    "signing in: join differs",
    "mona/scout: grant differs",
    `mona/web: refs/heads/main is ${other}, not ${oid}`,
    "mona/web: refs/heads/new wasn't in the backup",
    "mona/web: who has access differs",
    "mona/web: refs: oid differs in 1 of 1 rows",
    "mona/web: issues: 1 of 2 rows aren't there",
    "mona: statuses: 1 of 4 rows aren't there",
    "mona: audit log has 0 of 1 entries 1970-01-01T00:00:00.010Z role by mona, repository-made",
  ]);
});

void test("finds a pack git can't read, though its checksum is the export's", async () => {
  const bytes = Buffer.from(pack);
  bytes.writeUInt8(bytes.readUInt8(20) ^ 0xff, 20);
  const r = await compareBackups(was, backup("damaged", { bytes }));
  assert.equal(r.differs.length, 1);
  assert.match(r.differs[0] ?? "", /^mona\/web: git fsck: /);
});

void test("says what isn't there at all", async () => {
  const gone = join(root, "gone");
  cpSync(backup("whole"), gone, { recursive: true });
  rmSync(join(gone, "_projects"), { recursive: true });
  writeFileSync(
    join(gone, "backup.json"),
    JSON.stringify({ done: [], failed: [{ repo: "x" }], projects: [] }),
  );
  const r = await compareBackups(was, gone);
  assert.deepEqual(r.differs, [
    "gone isn't whole: 1 failed when it was taken (its backup.json)",
    "mona/web: not there",
    "Project mona/1: not there",
  ]);
});

void test("names the table and column of a value that changed, and never the value", async () => {
  const r = await compareBackups(
    was,
    backup("changed", {
      id: 70,
      title: "Secret",
      said: "Other",
      option: "Done",
    }),
  );
  assert.deepEqual(r.differs, [
    "mona/web: issues: title differs in 1 of 2 rows",
    "Project mona/1: field_options: 1 of 1 rows aren't there",
    "mona: statuses: text differs in 1 of 4 rows",
  ]);
});

void test("names a row that's gone and a table left out, though another row took its place", async () => {
  const r = await compareBackups(
    was,
    backup("lost", { labels: ["bug", "new", "newer"], without: ["issues"] }),
  );
  assert.deepEqual(r.differs, [
    "mona/web: issues: 2 of 2 rows aren't there",
    "mona/web: labels: 1 of 2 rows aren't there",
  ]);
});

void test("says git's check didn't run on a folder brought without its packs", async () => {
  const r = await compareBackups(was, backup("packless", { packless: true }));
  assert.deepEqual(r.differs, []);
  assert.match(r.notCompared.at(-1) ?? "", /^the git data of 1 repositories: /);
});

void test("a deleted repository is deleted there too, by the same person, with no more or less time left than has passed", async () => {
  const by = "mona";
  const gone = backup("deleted", { deleted: { by, left_ms: 9_000 } });
  const differs = async (
    name: string,
    told: Told,
  ): Promise<readonly string[]> =>
    (await compareBackups(gone, backup(name, { at: 4_000, ...told }))).differs;
  assert.deepEqual(
    await differs("deleted-same", { deleted: { by, left_ms: 7_000 } }),
    [],
  );
  assert.deepEqual(await differs("deleted-back", {}), [
    "mona/web: it isn't deleted, and was in the backup",
  ]);
  for (const left_ms of [10_000, 4_000])
    assert.deepEqual(
      await differs(`deleted-${String(left_ms)}`, {
        deleted: { by: "ada", left_ms },
      }),
      [
        "mona/web: deleted by ada, not mona",
        `mona/web: it can be undeleted for ${String(left_ms)} ms more, and had 9000 ms left 4000 ms earlier`,
      ],
    );
  assert.deepEqual((await compareBackups(was, gone)).differs, [
    "mona/web: it's deleted, and wasn't in the backup",
  ]);
});
