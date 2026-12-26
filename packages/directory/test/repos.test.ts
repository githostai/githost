import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  clearOrgDeleted,
  createAccount,
  markOrgDeleted,
  putAgent,
  takeIdBlock,
} from "../src/accounts.ts";
import { Conflict, Refused, query, reads, type Writer } from "../src/d1.ts";
import {
  AGENT_IDS,
  accountByLogin,
  accountsByIds,
  agentsByIdsQuery,
  agentsByLogins,
  deletedOrgByLogin,
  deletedRepos,
  deletedReposQuery,
  exportAccounts,
  heldNames,
  instanceRepos,
  ownerRepos,
  isWikiNamed,
  batch,
  movedFromQuery,
  repoByName,
  repoByNameQuery,
  reposByIdsQuery,
  restorableRepoByName,
  restorableReposByIdsQuery,
  tenantsOf,
} from "../src/read.ts";
import {
  SWEEP_AFTER_MS,
  SWEEP_ROWS,
  claimRepo,
  claimWiki,
  finishRepos,
  markDeleted,
  markDeleting,
  moveRepo,
  releaseRepo,
  renameRepo,
  restoreRepo,
  settleRepo,
  sweep,
  takenRepo,
  unmarkDeleting,
  unsettledRepos,
  wikiOf,
  type UnsettledRepo,
} from "../src/repos.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

async function fresh(): Promise<{ d1: SqliteD1; w: Writer; octo: number }> {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  const w = { reads: reads(d1), expected: DIRECTORY_MIGRATIONS };
  const { id } = await createAccount(w, { login: "octo", type: "User" });
  return { d1, w, octo: id };
}

const count = (d1: SqliteD1, sql: string): number => {
  const [row] = d1.db.prepare(sql).all();
  return Number(row?.n);
};

/** A ready repository's id. */
async function ready(
  w: Writer,
  ownerId: number,
  name: string,
): Promise<number> {
  const made = await claimRepo(w, { ownerId, name });
  assert.ok("id" in made);
  assert.equal(await settleRepo(w, made.id), true);
  return made.id;
}

void describe("repositories' writes", () => {
  void it("claims pending with the owner's tenant, readable once settled", async () => {
    const { w, octo } = await fresh();
    const made = await claimRepo(w, { ownerId: octo, name: "Cat" });
    assert.ok("id" in made);
    assert.equal(made.tenant, octo);
    assert.equal(
      await repoByName(w.reads, "octo", "cat"),
      undefined,
      "pending",
    );
    assert.equal(await settleRepo(w, made.id), true);
    assert.equal(
      await settleRepo(w, made.id),
      false,
      "a repeat changes nothing",
    );
    assert.equal((await repoByName(w.reads, "octo", "CAT"))?.id, made.id);
    const t = await tenantsOf(w.reads, [], [made.id]);
    assert.deepEqual([...t.repos], [[made.id, octo]]);
  });

  void it("refuses a taken name whole, and one of two claims at a name", async () => {
    const { d1, w, octo } = await fresh();
    await ready(w, octo, "cat");
    await assert.rejects(
      claimRepo(w, { ownerId: octo, name: "CAT" }),
      (e) => e instanceof Conflict && e.on === "repos.owner_id, repos.name_lc",
    );
    const out = await Promise.allSettled([
      claimRepo(w, { ownerId: octo, name: "dog" }),
      claimRepo(w, { ownerId: octo, name: "Dog" }),
    ]);
    assert.deepEqual(
      out.map((o) => o.status),
      ["fulfilled", "rejected"],
    );
    assert.equal(count(d1, "SELECT count(*) AS n FROM repos"), 2);
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM repo_tenants"),
      2,
      "nothing half-written",
    );
  });

  void it("refuses past the plan's limit and for no owner, writing nothing", async () => {
    const { d1, w, octo } = await fresh();
    await ready(w, octo, "one");
    assert.deepEqual(
      await claimRepo(w, { ownerId: octo, name: "two", max: 1 }),
      {
        error: "limit",
      },
    );
    assert.deepEqual(await claimRepo(w, { ownerId: 999, name: "two" }), {
      error: "no owner",
    });
    assert.equal(count(d1, "SELECT count(*) AS n FROM repos"), 1);
  });

  void it("renames with a redirect the reads follow, and a create at the old name ends it", async () => {
    const { d1, w, octo } = await fresh();
    const id = await ready(w, octo, "kitten");
    assert.equal(await renameRepo(w, id, "Cat"), true);
    assert.equal(
      await renameRepo(w, id, "Cat"),
      false,
      "a repeat changes nothing",
    );
    const old = await repoByName(w.reads, "octo", "kitten");
    assert.deepEqual([old?.id, old?.name, old?.redirected], [id, "Cat", true]);

    // A refused claim leaves the redirect, and so does one given back: the old name leads where it did.
    await claimRepo(w, { ownerId: octo, name: "kitten", max: 1 });
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 1);
    const refused = await claimRepo(w, { ownerId: octo, name: "kitten" });
    assert.ok("id" in refused);
    assert.equal((await repoByName(w.reads, "octo", "kitten"))?.id, id);
    assert.equal(await releaseRepo(w, refused.id), true);
    assert.equal((await repoByName(w.reads, "octo", "kitten"))?.id, id);

    // One that's made ends it.
    const newer = await ready(w, octo, "Kitten");
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 0);
    assert.equal((await repoByName(w.reads, "octo", "kitten"))?.id, newer);
  });

  void it("deletes by id: release frees the name and leaves a newer repository alone", async () => {
    const { d1, w, octo } = await fresh();
    const id = await ready(w, octo, "cat");
    await renameRepo(w, id, "dog");
    assert.equal(
      await releaseRepo(w, id),
      false,
      "a ready repository isn't released",
    );
    assert.equal(await markDeleting(w, id), true);
    assert.equal(await markDeleting(w, id), false);
    assert.equal(await unmarkDeleting(w, id), true);
    assert.equal(await unmarkDeleting(w, id), false);
    assert.equal(await markDeleting(w, id), true);
    assert.equal(await releaseRepo(w, id), true);
    assert.equal(await releaseRepo(w, id), false, "a repeat changes nothing");
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 0);
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_tenants"), 0);
    const newer = await ready(w, octo, "dog");
    assert.notEqual(newer, id);
    assert.equal(await releaseRepo(w, id), false);
    assert.equal((await repoByName(w.reads, "octo", "dog"))?.id, newer);
  });

  void it("moves a repository to another owner and tenant, leaving a redirect", async () => {
    const { w, octo } = await fresh();
    const acme = await createAccount(w, {
      login: "acme",
      type: "Organization",
    });
    const id = await ready(w, octo, "cat");
    assert.equal(await moveRepo(w, id, acme.id, acme.tenant), true);
    assert.equal(
      await moveRepo(w, id, acme.id, acme.tenant),
      false,
      "a repeat changes nothing",
    );
    const moved = await repoByName(w.reads, "acme", "cat");
    assert.equal(moved?.id, id);
    assert.equal((await repoByName(w.reads, "octo", "cat"))?.owner, "acme");
    const [from] = await batch(w.reads, [movedFromQuery([id])]);
    assert.deepEqual(
      from.map((m) => m.ownerId),
      [octo],
    );
    assert.deepEqual(
      [...(await tenantsOf(w.reads, [], [id])).repos],
      [[id, acme.id]],
    );
    await assert.rejects(
      moveRepo(w, id, 999, 999),
      (e) => e instanceof Refused && e.reason === "stale",
    );
    const other = await ready(w, octo, "cat");
    await assert.rejects(moveRepo(w, other, acme.id, acme.tenant), Conflict);
  });
});

void describe("the sweep", () => {
  void it("finishes at most SWEEP_ROWS rows past SWEEP_AFTER_MS, oldest first", async () => {
    const { d1, w, octo } = await fresh();
    const t0 = 1_000_000;
    const ids: number[] = [];
    for (let i = 0; i < SWEEP_ROWS + 3; i++) {
      const made = await claimRepo(
        w,
        { ownerId: octo, name: "p" + String(i) },
        t0 + i,
      );
      assert.ok("id" in made);
      ids.push(made.id);
    }
    const doomed = await ready(w, octo, "doomed");
    await markDeleting(w, doomed, t0 - 1);
    const fresher = await claimRepo(
      w,
      { ownerId: octo, name: "fresh" },
      t0 + SWEEP_AFTER_MS,
    );
    assert.ok("id" in fresher);

    const now = t0 + SWEEP_AFTER_MS + 100;
    const rows = await unsettledRepos(w.reads, now);
    assert.equal(rows.length, SWEEP_ROWS);
    assert.equal(
      rows[0]?.id,
      doomed,
      "deleting rows aren't starved by pending ones",
    );
    assert.ok(rows.every((r) => r.id !== fresher.id));

    const seen: UnsettledRepo[] = [];
    const out = await sweep(
      w,
      {
        initialized: (r) => {
          seen.push(r);
          return Promise.resolve(r.id % 2 === 0);
        },
        deleteRepo: (r) => {
          seen.push(r);
          return Promise.resolve("deleted");
        },
      },
      now,
    );
    assert.equal(seen.length, SWEEP_ROWS, "one call a row, no more");
    assert.equal(out.settled + out.released, SWEEP_ROWS);
    assert.equal(out.left, 0);
    assert.equal(
      count(d1, "SELECT count(*) AS n FROM repos WHERE id = " + String(doomed)),
      0,
    );
    const left = await unsettledRepos(w.reads, now);
    assert.deepEqual(
      left.map((r) => r.id),
      ids.slice(SWEEP_ROWS - 1),
    );
  });

  void it("ends the old address at the name of one it makes ready, leaves it for one it gives back, and ends none twice", async () => {
    const { d1, w, octo } = await fresh();
    const moved = await ready(w, octo, "first");
    const claims: number[] = [];
    for (const name of ["second", "third"]) {
      await renameRepo(w, moved, name);
      const made = await claimRepo(w, {
        ownerId: octo,
        name: name === "second" ? "first" : "second",
      });
      assert.ok("id" in made);
      claims.push(made.id);
    }
    const [settled = 0, released = 0] = claims;
    await finishRepos(w, [settled], [released]);
    assert.equal((await repoByName(w.reads, "octo", "first"))?.id, settled);
    assert.equal((await repoByName(w.reads, "octo", "second"))?.id, moved);

    // Settled again, late, an old address since left at its name stays.
    d1.db.exec(
      "INSERT INTO repo_redirects (owner_id, name_lc, repo_id, at) VALUES (" +
        String(octo) +
        ", 'first', " +
        String(moved) +
        ", 1)",
    );
    await finishRepos(w, [settled], []);
    assert.equal(await settleRepo(w, settled), false);
    assert.equal(count(d1, "SELECT count(*) AS n FROM repo_redirects"), 2);
  });

  void it("leaves a busy delete, and settles nothing a request already finished", async () => {
    const { w, octo } = await fresh();
    const id = await ready(w, octo, "busy");
    await markDeleting(w, id, 0);
    const out = await sweep(
      w,
      {
        initialized: () => Promise.resolve(true),
        deleteRepo: () => Promise.resolve("busy"),
      },
      SWEEP_AFTER_MS + 1,
    );
    assert.deepEqual(out, { settled: 0, released: 0, left: 1 });
    // A late release after the request made it ready again changes nothing.
    await unmarkDeleting(w, id);
    await finishRepos(w, [], [id]);
    assert.equal((await repoByName(w.reads, "octo", "busy"))?.id, id);
  });
});

void describe("deleted repositories (the restore window)", () => {
  void it("hides a deleted one from every read but its owner's list, holds its name, and restores it", async () => {
    const { w, octo } = await fresh();
    const id = await ready(w, octo, "cat");
    // Deleted by its owner: the list names them by login, joined in its one query.
    assert.equal(await markDeleted(w, id, 1000, octo), true);
    assert.equal(
      await markDeleted(w, id, 2000, 78),
      false,
      "a repeat keeps the first time and deleter",
    );
    assert.equal(await repoByName(w.reads, "octo", "cat"), undefined);
    assert.deepEqual((await ownerRepos(w.reads, octo, "", 10)).items, []);
    await assert.rejects(
      claimRepo(w, { ownerId: octo, name: "Cat" }),
      (e) => e instanceof Conflict,
    );
    assert.deepEqual(await takenRepo(w.reads, octo, "CAT"), {
      id,
      state: "deleted",
      at: 1000,
      tenant: octo,
    });
    assert.equal(await takenRepo(w.reads, octo, "dog"), undefined);
    await ready(w, octo, "cat-2");
    assert.deepEqual(
      await heldNames(w.reads, octo, ["Cat", "cat-2", "cat-3"]),
      new Set(["cat", "cat-2"]),
      "a deleted one holds its name as a live one does",
    );
    assert.deepEqual(
      await heldNames(w.reads, 78, ["cat"]),
      new Set(),
      "another owner's hold nothing here",
    );
    const listed = await deletedRepos(w.reads, octo, undefined, 10);
    assert.deepEqual(listed.items, [
      {
        id,
        ownerId: octo,
        name: "cat",
        createdAt: listed.items[0]?.createdAt,
        deletedAt: 1000,
        deletedBy: octo,
        deletedByLogin: "octo",
      },
    ]);
    assert.equal(listed.next, undefined);
    assert.equal(await restoreRepo(w, id), true);
    assert.equal(await restoreRepo(w, id), false, "a repeat changes nothing");
    assert.equal((await repoByName(w.reads, "octo", "cat"))?.id, id);
    assert.deepEqual(
      (await deletedRepos(w.reads, octo, undefined, 10)).items,
      [],
    );
    // Deleted again, by no one this time: the restore cleared the first deleter.
    await markDeleted(w, id, 3000);
    assert.equal(
      (await deletedRepos(w.reads, octo, undefined, 10)).items[0]?.deletedBy,
      null,
    );
  });

  void it("is in the instance's list for a backup, which finds it by name and id and knows it's deleted", async () => {
    const { d1, w, octo } = await fresh();
    const cat = await ready(w, octo, "cat");
    const dog = await ready(w, octo, "dog");
    await markDeleted(w, cat, 1000, octo);
    const { items } = await instanceRepos(w.reads, 0, 10);
    assert.deepEqual(
      items.map((r) => [r.fullName, r.deletedAt]),
      [
        ["octo/cat", 1000],
        ["octo/dog", null],
      ],
    );
    const found = async (name: string) => {
      const r = await restorableRepoByName(w.reads, "octo", name);
      return r === undefined ? undefined : [r.repo.id, r.deleted];
    };
    assert.deepEqual(await found("CAT"), [cat, true]);
    assert.deepEqual(await found("dog"), [dog, false]);
    assert.equal(await found("bird"), undefined);
    const ids = async (q: typeof reposByIdsQuery) =>
      new Set((await query(w.reads, q([cat, dog]))).map((r) => r.id));
    assert.deepEqual(await ids(restorableReposByIdsQuery), new Set([cat, dog]));
    assert.deepEqual(await ids(reposByIdsQuery), new Set([dog]));
    // Being deleted for good, it's nobody's to find.
    d1.db.prepare("UPDATE repos SET state = 'deleting' WHERE id = ?").run(cat);
    assert.equal(await found("cat"), undefined);
  });

  void it("takes a repository's wiki with it, and lists the repository alone", async () => {
    const { w, octo } = await fresh();
    const id = await ready(w, octo, "cat");
    const claim = await claimWiki(w, id);
    assert.ok(claim !== undefined);
    const wiki = claim.id;
    await settleRepo(w, wiki);
    assert.equal(await markDeleted(w, id, 1000, octo), true);
    assert.equal(await repoByName(w.reads, "octo", "cat.wiki"), undefined);
    assert.deepEqual(
      (await deletedRepos(w.reads, octo, undefined, 10)).items.map((r) => r.id),
      [id],
    );
    assert.equal(await restoreRepo(w, id), true);
    assert.equal((await repoByName(w.reads, "octo", "cat.wiki"))?.id, wiki);
  });

  void it("doesn't count deleted ones against the plan, and the sweep leaves them alone", async () => {
    const { w, octo } = await fresh();
    const id = await ready(w, octo, "one");
    await markDeleted(w, id, 1);
    const two = await claimRepo(w, { ownerId: octo, name: "two", max: 1 });
    assert.ok("id" in two, "a deleted repository frees its slot");
    await settleRepo(w, two.id);
    assert.deepEqual(await unsettledRepos(w.reads, 10 * SWEEP_AFTER_MS), []);
  });

  void it("releases a deleted one by id (the purge), freeing its name", async () => {
    const { d1, w, octo } = await fresh();
    const id = await ready(w, octo, "cat");
    await markDeleted(w, id);
    assert.equal(await releaseRepo(w, id), true);
    assert.equal(count(d1, "SELECT count(*) AS n FROM repos"), 0);
    const again = await claimRepo(w, { ownerId: octo, name: "cat" });
    assert.ok("id" in again);
    assert.ok(again.id > id, "ids are never reused");
  });

  void it("names whoever deleted a repository, a person or an agent", async () => {
    const { d1, w, octo } = await fresh();
    d1.db
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .run(AGENT_IDS + 3, octo);
    const mine = await ready(w, octo, "mine");
    const its = await ready(w, octo, "its");
    await markDeleted(w, mine, 5, octo);
    await markDeleted(w, its, 7, AGENT_IDS + 3);
    const page = await deletedRepos(w.reads, octo, undefined, 10);
    assert.deepEqual(
      page.items.map((r) => [r.name, r.deletedByLogin]),
      [
        ["its", "octo/scout"],
        ["mine", "octo"],
      ],
    );
  });

  void it("pages the deleted list newest first by (at, id), on its own index", async () => {
    const { d1, w, octo } = await fresh();
    const ids: number[] = [];
    for (const name of ["a", "b", "c"]) ids.push(await ready(w, octo, name));
    await markDeleted(w, ids[0] ?? 0, 5);
    await markDeleted(w, ids[1] ?? 0, 7);
    await markDeleted(w, ids[2] ?? 0, 7);
    const first = await deletedRepos(w.reads, octo, undefined, 2);
    assert.deepEqual(
      first.items.map((r) => r.name),
      ["c", "b"],
    );
    const second = await deletedRepos(w.reads, octo, first.next, 2);
    assert.deepEqual(
      second.items.map((r) => r.name),
      ["a"],
    );
    assert.equal(second.next, undefined);
    const q = deletedReposQuery(octo, undefined, 2);
    const plan = d1.db
      .prepare("EXPLAIN QUERY PLAN " + q.sql)
      .all(...(q.params as (string | number)[]))
      .map((row) => String(row["detail"]))
      .join("; ");
    assert.match(plan, /repos_deleted/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  });

  void it("walks repos_unsettled for the sweep, never a deleted row", async () => {
    const { d1 } = await fresh();
    const plan = d1.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM repos WHERE state = 'pending' AND state IN ('pending', 'deleting') AND at < 5 ORDER BY at",
      )
      .all()
      .map((row) => String(row["detail"]))
      .join("; ");
    assert.match(plan, /repos_unsettled/);
  });
});

void describe("wikis (program#395)", () => {
  void it("claims a repository's wiki as <name>.wiki, its owner's and payer's, found by name once settled", async () => {
    const { d1, w, octo } = await fresh();
    const parent = await ready(w, octo, "notes");
    const wiki = await claimWiki(w, parent);
    assert.ok(wiki !== undefined);
    assert.equal(wiki.name, "notes.wiki");
    assert.equal(wiki.tenant, octo);
    assert.equal(await repoByName(w.reads, "octo", "notes.wiki"), undefined);
    assert.equal(await settleRepo(w, wiki.id), true);
    assert.equal(
      (await repoByName(w.reads, "octo", "notes.wiki"))?.id,
      wiki.id,
    );
    const row = await wikiOf(w.reads, parent);
    assert.deepEqual([row?.id, row?.state], [wiki.id, "ready"]);
    // A wiki isn't one of the owner's repositories: the count is the parent alone.
    assert.equal(
      count(d1, "SELECT n FROM repo_counts WHERE owner_id = " + String(octo)),
      1,
    );
    await assert.rejects(claimWiki(w, parent), Conflict);
    // A wiki has no wiki, and a repository not ready has none yet.
    assert.equal(await claimWiki(w, wiki.id), undefined);
  });

  void it("tells a wiki's name from an ordinary repository's that ends the same, by an old name too", async () => {
    const { w, octo } = await fresh();
    const parent = await ready(w, octo, "notes");
    const wiki = await claimWiki(w, parent);
    assert.ok(wiki !== undefined);
    await settleRepo(w, wiki.id);
    await ready(w, octo, "older.wiki");
    assert.equal(await isWikiNamed(w.reads, "Octo", "Notes.wiki"), true);
    assert.equal(await isWikiNamed(w.reads, "octo", "notes"), false);
    assert.equal(await isWikiNamed(w.reads, "octo", "older.wiki"), false);
    assert.equal(await isWikiNamed(w.reads, "octo", "none.wiki"), false);
    assert.equal(await renameRepo(w, parent, "journal"), true);
    assert.equal(await isWikiNamed(w.reads, "octo", "notes.wiki"), true);
  });

  void it("renames and moves the wiki with its parent, in the same batch", async () => {
    const { w, octo } = await fresh();
    const { id: hubot } = await createAccount(w, {
      login: "hubot",
      type: "User",
    });
    const parent = await ready(w, octo, "notes");
    const wiki = await claimWiki(w, parent);
    assert.ok(wiki !== undefined);
    await settleRepo(w, wiki.id);
    assert.equal(await renameRepo(w, parent, "journal"), true);
    assert.equal(
      (await repoByName(w.reads, "octo", "journal.wiki"))?.id,
      wiki.id,
    );
    // The old name redirects, as the parent's does.
    assert.equal(
      (await repoByName(w.reads, "octo", "notes.wiki"))?.id,
      wiki.id,
    );
    assert.equal(await moveRepo(w, parent, hubot, hubot), true);
    const moved = await repoByName(w.reads, "hubot", "journal.wiki");
    assert.equal(moved?.id, wiki.id);
    assert.equal(
      (await tenantsOf(w.reads, [], [wiki.id])).repos.get(wiki.id),
      hubot,
    );
  });
});

void describe("a deleted organization (githost/githost#362)", () => {
  void it("resolves to nothing by login or repository until it's restored, keeps its name, and still names itself by id", async () => {
    const { w, octo } = await fresh();
    const { id: harbor } = await createAccount(w, {
      login: "harbor",
      type: "Organization",
      creatorId: octo,
    });
    const dock = await ready(w, harbor, "dock");
    const mine = await ready(w, octo, "mine");
    const block = await takeIdBlock(w, harbor);
    assert.ok(block !== undefined);
    await putAgent(w, { id: block.first, ownerId: harbor, name: "mate" });
    const listed = async () => (await exportAccounts(w.reads)).items.length;
    assert.equal(await listed(), 3);
    const r = w.reads;
    const mark = { at: 1_000, by: octo, until: 91_000 };
    assert.equal(await markOrgDeleted(w, harbor, mark), true);
    // The same again changes nothing; a later deletion's replaces one never cleared.
    assert.equal(await markOrgDeleted(w, harbor, mark), false);
    assert.equal(
      await markOrgDeleted(w, harbor, { ...mark, at: 500, until: 90_500 }),
      true,
    );
    assert.equal(await markOrgDeleted(w, harbor, mark), true);
    assert.equal((await agentsByLogins(r, ["harbor/mate"])).size, 0);
    // By its id it's still named, and says its organization is deleted.
    const mate = async () =>
      (await query(r, agentsByIdsQuery([block.first])))[0]?.owner_deleted_at;
    assert.equal(await mate(), 1_000);
    assert.equal(await accountByLogin(r, "Harbor"), undefined);
    assert.equal(await repoByName(r, "harbor", "dock"), undefined);
    assert.equal(
      (await query(r, reposByIdsQuery([dock, mine]))).map((x) => x.id).join(),
      String(mine),
    );
    assert.deepEqual((await ownerRepos(r, harbor, "", 10)).items, []);
    // Nor does the list of accounts have it or its agents. The administrator's list of repositories has its, with
    // when it was deleted, so that they can be checked while there's time to mend a loss.
    assert.deepEqual(
      (await exportAccounts(r)).items.map((x) => x.login),
      ["octo"],
    );
    assert.deepEqual(
      (await instanceRepos(r, 0, 10)).items.map((x) => [
        x.fullName,
        x.deletedAt,
      ]),
      [
        ["harbor/dock", 1_000],
        ["octo/mine", null],
      ],
    );
    assert.equal(
      (await restorableRepoByName(r, "harbor", "dock"))?.repo.id,
      dock,
    );
    // Its id still names it.
    assert.equal(
      (await query(r, repoByNameQuery("harbor", "dock", true)))[0]?.id,
      dock,
    );
    assert.equal(
      (await accountsByIds(r, [harbor])).get(harbor)?.login,
      "harbor",
    );
    assert.deepEqual(await deletedOrgByLogin(r, "HARBOR"), {
      id: harbor,
      login: "harbor",
      deletedAt: 1_000,
      deletedBy: octo,
      restorableUntil: 91_000,
    });
    // Its name is held: nobody else takes it.
    await assert.rejects(
      createAccount(w, { login: "harbor", type: "User" }),
      Conflict,
    );
    // A person is never marked.
    assert.equal(await markOrgDeleted(w, octo, mark), false);
    assert.equal(await clearOrgDeleted(w, harbor), true);
    assert.equal(await clearOrgDeleted(w, harbor), false);
    assert.equal((await accountByLogin(r, "harbor"))?.id, harbor);
    assert.equal(await mate(), null);
    assert.equal((await repoByName(r, "harbor", "dock"))?.id, dock);
    assert.equal(await deletedOrgByLogin(r, "harbor"), undefined);
    assert.equal(await listed(), 3);
    assert.equal((await instanceRepos(r, 0, 10)).items.length, 2);
  });
});
