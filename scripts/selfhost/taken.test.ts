import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { RESOURCES } from "../../config/all-resources.ts";
import { WORKERS } from "../../config/workers.ts";
import {
  accountServer,
  type Account,
  type AccountServer,
} from "./account-server.ts";
import { root } from "./images.ts";
import { MARKS } from "./taken.ts";

void test("each database's marks are tables it has from its first migration to its last", () => {
  const seen: string[] = [];
  for (const w of WORKERS)
    for (const d of RESOURCES[w.role]("production").d1) {
      const name = d.name.replace(/^githost-/, "");
      seen.push(name);
      const marks = MARKS[name] ?? [];
      assert.ok(marks.length > 0, `${name} has no marks (taken.ts MARKS)`);
      const dir = resolve(root, w.dir, d.migrationsDir);
      const db = new DatabaseSync(":memory:");
      for (const f of readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        db.exec(readFileSync(join(dir, f), "utf8"));
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((t) => String(t["name"]));
        for (const m of marks)
          assert.ok(tables.includes(m), `${name} has no ${m} after ${f}`);
      }
    }
  assert.deepEqual(seen.sort(), Object.keys(MARKS).sort());
});

/** `pnpm selfhost` whole, with the real `cf`, on the account `a`. */
async function selfhost(a: AccountServer, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "selfhost-taken-"));
  writeFileSync(
    join(dir, "githost-auth.prod.env"),
    "GITHUB_CLIENT_ID=Iv1.test\nGITHUB_CLIENT_SECRET=a-test-secret\n",
  );
  writeFileSync(join(dir, "config.jsonc"), "{}");
  const child = spawn(
    process.execPath,
    [
      join(root, "scripts/selfhost-system.ts"),
      ...["--host", "git.example.com", "--prefix", "gh"],
      ...["--config", join(dir, "config.jsonc"), "--secrets-dir", dir],
      ...args,
    ],
    { cwd: root, env: { ...process.env, XDG_CONFIG_HOME: dir, ...a.env } },
  );
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (out += d.toString()));
  const code = await new Promise((done) => child.on("close", done));
  rmSync(dir, { recursive: true, force: true });
  return { code, out };
}

/** A run on an account with `has` in it. */
async function on(has: Partial<Account>, ...args: string[]) {
  // An install that gets past the check stops once it has its databases and buckets, which is as far as these look.
  const a = await accountServer("example.com", has, [
    "POST /storage/kv/namespaces",
  ]);
  try {
    return { ...(await selfhost(a, ...args)), a };
  } finally {
    await a.close();
  }
}

/** A githost's databases, as each run's own. */
const githosts = () => ({
  "gh-directory": [...(MARKS["directory"] ?? []), "repos"],
});
const REMOVE = ["--remove", "--confirm", "gh"];

// Each run starts `cf` some tens of times, so they go at once.
void describe(
  "an account that has something under the prefix's names",
  { concurrency: 4 },
  () => {
    void test("a first install says everything that's taken, and changes nothing", async () => {
      const { code, out, a } = await on({
        workers: ["gh-web", "my-site"],
        databases: { "gh-signin": ["customers"], "gh-facts": [] },
        buckets: {
          "gh-packs": ["photos/cat.jpg", "tmp/draft.txt"],
          // Enough others with the prefix in their names that a page of buckets ends before it.
          ...Object.fromEntries(
            Array.from({ length: 25 }, (_, i) => [`a-gh-${String(i)}`, []]),
          ),
        },
        namespaces: { "gh-reads": ["a-key"] },
        queues: {
          "gh-dead": { ends: 1, waiting: 0 },
          "gh-pack-jobs": { ends: 0, waiting: 3 },
        },
      });
      assert.equal(code, 1, out);
      assert.deepEqual(a.changes, []);
      for (const line of [
        "Worker gh-web, which is deployed",
        "database gh-signin, which holds 1 table, such as customers",
        "bucket gh-packs, which holds 2 files, such as photos/cat.jpg, tmp/draft.txt",
        "KV namespace gh-reads, which holds 1 key, such as a-key",
        "queue gh-dead, which something sends to or reads",
        "queue gh-pack-jobs, which has 3 messages waiting",
      ])
        assert.ok(out.includes(line), `no "${line}" in:\n${out}`);
      assert.ok(!/my-site|gh-facts/.test(out), out);
    });

    void test("one that broke off before its Workers were up goes on, with what it had made", async () => {
      const { out, a } = await on({
        databases: { "gh-signin": [], "gh-directory": [] },
        buckets: { "gh-packs": [] },
        queues: { "gh-dead": { ends: 0, waiting: 0 } },
      });
      assert.ok(out.includes("gh-packs: exists"), out);
      assert.ok(out.includes("created R2 gh-transcripts"), out);
      assert.ok("gh-facts" in a.account.databases, out);
    });

    void test("a deploy of a githost that's there goes on, whatever its buckets hold", async () => {
      const { out } = await on({
        databases: githosts(),
        buckets: { "gh-packs": ["r1/1.pack"] },
      });
      assert.ok(out.includes("gh-packs: exists"), out);
    });

    void test("--include lets an install have what it names, and nothing it doesn't", async () => {
      const has = () => ({
        buckets: { "gh-packs": ["a"], "gh-transcripts": ["b"] },
      });
      const [some, all] = await Promise.all([
        on(has(), "--include", "gh-packs"),
        on(has(), "--include", "gh-packs,gh-transcripts"),
      ]);
      assert.deepEqual(some.a.changes, []);
      assert.ok(some.out.includes("--include gh-packs,gh-transcripts"));
      assert.ok(all.out.includes("gh-packs: exists"), all.out);
    });

    void test("a removal with no githost there deletes nothing it isn't told to by name", async () => {
      const has = () => ({
        workers: ["gh-web"],
        buckets: { "gh-packs": ["photos/cat.jpg"], "gh-transcripts": [] },
      });
      const [stopped, told] = await Promise.all([
        on(has(), ...REMOVE),
        on(has(), ...REMOVE, "--include", "gh-web,gh-packs"),
      ]);
      assert.equal(stopped.code, 1, stopped.out);
      assert.deepEqual(stopped.a.changes, []);
      assert.ok(
        stopped.out.includes("--confirm gh --include gh-web,gh-packs"),
        stopped.out,
      );
      assert.equal(told.code, 0, `${told.out}\n${told.a.unknown.join("\n")}`);
      assert.deepEqual(told.a.account.buckets, {});
      assert.deepEqual(told.a.account.workers, []);
    });

    void test("a githost's removal lists what its buckets hold, and then needs only its prefix", async () => {
      const has = () => ({
        databases: githosts(),
        buckets: { "gh-packs": ["r1/1.pack", "r1/1.idx"] },
      });
      const [listed, removed] = await Promise.all([
        on(has(), "--remove"),
        on(has(), ...REMOVE),
      ]);
      assert.equal(listed.code, 0, listed.out);
      assert.deepEqual(listed.a.changes, []);
      assert.ok(
        listed.out.includes("gh-packs (2 files, such as r1/1.pack, r1/1.idx)"),
        listed.out,
      );
      assert.ok(!listed.out.includes("--include"), listed.out);
      assert.equal(removed.code, 0, removed.out);
      assert.deepEqual(removed.a.account.buckets, {});
      assert.deepEqual(removed.a.account.databases, {});
      assert.equal(
        removed.a.changes.at(-1),
        "DELETE /d1/database/gh-directory",
      );
    });
  },
);
