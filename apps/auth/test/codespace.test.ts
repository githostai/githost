// A codespace's record: its names, and its rows and what reading them costs, on SQLite as its person's
// object keeps them.
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import * as Codespace from "../src/codespace/codespace.ts";

const MIGRATIONS = join(import.meta.dirname, "../migrations/codespace");
const migration = (file: string): string =>
  readFileSync(join(MIGRATIONS, file), "utf8");
const MIGRATION = migration("0001-initial.sql");

void describe("a codespace's name", () => {
  void it("reads as its display name, and never as an agent's machine", () => {
    for (const [said, slug] of [
      ["harbor-3", "harbor-3"],
      ["Séance  notes!", "se-ance-notes"],
      ["港", "codespace"],
      ["-- a --", "a"],
    ] as const) {
      const name = Codespace.nameOf(said);
      strictEqual(name.slice(0, -17), slug);
      ok(Codespace.isName(name), name);
      // packages/rest's agentIdOf takes 1 to 12 characters after the last hyphen.
      ok(!/-([0-9a-z]{1,12})$/.test(name), name);
    }
  });

  void it("isn't one a page's address already has", () => {
    for (const other of ["new", "terminals", "harbor-3", "", null, 7])
      ok(!Codespace.isName(other));
  });

  void it("is different each time", () => {
    const names = new Set(
      Array.from({ length: 200 }, () => Codespace.nameOf("harbor")),
    );
    strictEqual(names.size, 200);
  });

  void it("numbers each from 1, past the person's own, and keeps each within GitHub's length", () => {
    const none = new Set<string>();
    deepStrictEqual(Codespace.displayNames("harbor", 1, none), ["harbor-1"]);
    deepStrictEqual(Codespace.displayNames("harbor", 3, none), [
      "harbor-1",
      "harbor-2",
      "harbor-3",
    ]);
    // A second on the same repository, and a gap left by one deleted, are filled in order.
    deepStrictEqual(
      Codespace.displayNames(
        "harbor",
        2,
        new Set(["harbor-1", "harbor-3", "notes-1"]),
      ),
      ["harbor-2", "harbor-4"],
    );
    for (const name of Codespace.displayNames("x".repeat(48), 20, none))
      ok(name.length <= Codespace.MAX_DISPLAY_NAME);
  });

  void it("has a number past every account's, exact in JSON", () => {
    for (let i = 0; i < 200; i++) {
      const n = Codespace.newNumber();
      ok(Number.isSafeInteger(n) && n >= Codespace.FIRST_NUMBER);
    }
  });
});

const NOW = 1_000_000;

function made(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION);
  return db;
}

function add(db: DatabaseSync, n: number, more = ""): void {
  db.exec(
    "INSERT INTO Codespace (id, number, name, displayName, repoId, repoOwnerId, ref, setupCommit, size, idleMinutes, " +
      `retentionMinutes, createdAt, lastUsedAt, state, stateAt) VALUES ('r${String(n)}', ${String(n)}, ` +
      `'c-${String(n)}', 'c', 9, 4, 'main', 'abc', 'standard-1', 30, 60, 0, ${String(NOW + n)}, 'Available', 0)`,
  );
  if (more !== "")
    db.exec(`UPDATE Codespace SET ${more} WHERE id = 'r${String(n)}'`);
}

void describe("a codespace's row", () => {
  void it("holds together", () => {
    const db = made();
    add(db, 1);
    for (const wrong of [
      "state = 'Asleep'",
      "stateWhy = 'no room'",
      "signedIn = 1",
      "gitAt = 5",
      "repoId = NULL",
      "ref = NULL",
      "agents = -1",
      "standingBy = 2",
    ])
      throws(() => {
        db.exec("UPDATE Codespace SET " + wrong);
      }, /CHECK/);
    db.exec("UPDATE Codespace SET signedIn = 1, everSignedIn = 1");
    db.exec(
      "UPDATE Codespace SET repoId = NULL, repoOwnerId = NULL, ref = NULL, setupCommit = NULL",
    );
  });

  void it("is found by an index in every list and count, with nothing sorted", () => {
    const db = made();
    for (const [query, index] of [
      [
        "SELECT id FROM Codespace WHERE (lastUsedAt, number) < (5, 5) ORDER BY lastUsedAt DESC, number DESC LIMIT 30",
        "CodespaceUsed",
      ],
      [
        "SELECT id FROM Codespace WHERE repoId = 9 AND (lastUsedAt, number) < (5, 5) ORDER BY lastUsedAt DESC, number DESC LIMIT 30",
        "CodespaceRepo",
      ],
      [
        "SELECT id FROM Codespace WHERE standingBy = 1 AND signedIn = 0 ORDER BY lastUsedAt DESC, number DESC LIMIT 30",
        "CodespaceWaiting",
      ],
      [
        "SELECT 1 FROM Codespace WHERE state NOT IN ('Shutdown', 'Failed') LIMIT 101",
        "CodespaceUp",
      ],
      [
        "SELECT id FROM Codespace WHERE expiresAt IS NOT NULL AND expiresAt <= 5 ORDER BY expiresAt LIMIT 5",
        "CodespaceExpires",
      ],
      [
        "SELECT id FROM Codespace WHERE madeKey = 'k' ORDER BY rowid",
        "CodespaceMade",
      ],
    ] as const) {
      const plan = db
        .prepare("EXPLAIN QUERY PLAN " + query)
        .all()
        .map((row) => String(row["detail"]))
        .join("; ");
      ok(plan.includes("INDEX " + index), index + ": " + plan);
      ok(!plan.includes("TEMP B-TREE"), index + ": " + plan);
    }
  });
});

void describe("why a start waits in a codespace", () => {
  const val = (
    over: Partial<Parameters<typeof Codespace.heldOf>[0]>,
  ): Parameters<typeof Codespace.heldOf>[0] => ({
    name: "wren-x1",
    displayName: "wren",
    standingBy: true,
    signedIn: true,
    ...over,
  });
  void it("is the most pressing reason, and none once nothing holds it", () => {
    strictEqual(Codespace.heldOf(val({}), false).held, null);
    // Everyone who can start there is running: it waits for one to finish, once nothing asks its person.
    strictEqual(Codespace.heldOf(val({}), true).held, "full");
    strictEqual(
      Codespace.heldOf(val({ signedIn: false }), true).held,
      "sign-in",
    );
    strictEqual(
      Codespace.heldOf(val({ signedIn: false }), false).held,
      "sign-in",
    );
    // Not signed in is unknown yet: not a reason.
    strictEqual(Codespace.heldOf(val({ signedIn: null }), false).held, null);
    strictEqual(
      Codespace.heldOf(val({ standingBy: false, signedIn: false }), false).held,
      "not-standing-by",
    );
    deepStrictEqual(Codespace.heldOf(val({ standingBy: false }), false), {
      name: "wren-x1",
      displayName: "wren",
      held: "not-standing-by",
    });
  });
});

void describe("a codespace from before it was asked about by the clock", () => {
  void it("is asked about within the hour, up or down, and not on no repository", () => {
    const db = made();
    // What a codespace was made with is kept as either of these goes.
    db.exec(
      "CREATE TABLE Token (tokenId, kind, revokedAt, madeWithId); CREATE TABLE ConnectorGrant (id, revokedAt, madeWithId)",
    );
    for (const file of readdirSync(MIGRATIONS).toSorted())
      if (file > "0002" && file < "0019") db.exec(migration(file));
    add(db, 1);
    add(db, 2, "state = 'Shutdown', stateAt = 5");
    add(db, 3, "state = 'Shutdown', accessEndedAt = 7");
    add(
      db,
      4,
      "repoId = NULL, repoOwnerId = NULL, ref = NULL, setupCommit = NULL",
    );
    const before = Date.now() - 1000;
    db.exec(migration("0019-look.sql"));
    const at = db
      .prepare("SELECT lookAt, backAt FROM Codespace ORDER BY number")
      .all();
    for (const row of at.slice(0, 3)) {
      const look = Number(row["lookAt"]);
      ok(look >= before && look <= Date.now() + 3_600_000, String(look));
      strictEqual(row["backAt"], null);
    }
    strictEqual(at[3]?.["lookAt"], null);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM Codespace WHERE lookAt IS NOT NULL AND lookAt <= 5 ORDER BY lookAt LIMIT 1",
      )
      .all()
      .map((row) => String(row["detail"]))
      .join();
    ok(plan.includes("INDEX CodespaceLook") && !plan.includes("B-TREE"), plan);
  });
});
