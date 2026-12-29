import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { blockedAmong, setBlocks } from "../src/blocks.ts";
import { reads, type Writer } from "../src/d1.ts";
import { releaseOrg } from "../src/org-owners.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

const [ADA, CROW, BEE, HARBOR] = [1, 2, 3, 4];
const agent = (n: number): number => 1_073_741_900 + n;
/** ada's own, and harbor's, which ada made. */
const [ADAS, HARBORS] = [agent(1), agent(2)];
/** crow's own, one that agent made, and one crow made for harbor, with one below it. */
const [CROWS, CROWS_NEXT, FOR_HARBOR, BELOW] = [
  agent(3),
  agent(4),
  agent(5),
  agent(6),
];
/** crow's, from before who made an agent was kept; and bee's. */
const [CROWS_OLD, BEES] = [agent(7), agent(8)];
const EVERYBODY = [
  ADA,
  CROW,
  BEE,
  ADAS,
  HARBORS,
  CROWS,
  CROWS_NEXT,
  FOR_HARBOR,
  BELOW,
  CROWS_OLD,
  BEES,
];

function world(): Writer {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  const put = d1.db.prepare(
    "INSERT INTO agents (id, owner_id, maker_id, name, name_lc) VALUES (?, ?, ?, ?, ?)",
  );
  for (const [id, owner, maker] of [
    [ADAS, ADA, ADA],
    [HARBORS, HARBOR, ADA],
    [CROWS, CROW, CROW],
    [CROWS_NEXT, CROW, CROWS],
    [FOR_HARBOR, HARBOR, CROW],
    [BELOW, HARBOR, FOR_HARBOR],
    [CROWS_OLD, CROW, null],
    [BEES, BEE, BEE],
  ] as const)
    put.run(id, owner, maker, "a" + String(id), "a" + String(id));
  return { reads: reads(d1), expected: DIRECTORY_MIGRATIONS };
}

const among = async (w: Writer, accountId: number): Promise<number[]> =>
  [...(await blockedAmong(w.reads, accountId, EVERYBODY))].sort(
    (a, b) => a - b,
  );

void describe("whom an account blocks, in the directory", () => {
  void it("finds somebody blocked and every agent of theirs, for whoever blocked them and that account's agents", async () => {
    const w = world();
    const theirs = [CROW, CROWS, CROWS_NEXT, FOR_HARBOR, BELOW, CROWS_OLD];
    assert.deepEqual(await among(w, ADA), []);
    await setBlocks(w, ADA, { blocked: [CROW], unblocked: [] });
    assert.deepEqual(await among(w, ADA), theirs);
    assert.deepEqual(await among(w, ADAS), theirs);
    // Nobody else's, an agent ada made for an organization included: that one is the organization's.
    for (const other of [CROW, CROWS, BEE, BEES, HARBORS])
      assert.deepEqual(await among(w, other), [], String(other));
    assert.deepEqual([...(await blockedAmong(w.reads, ADA, []))], []);
  });

  void it("goes by an organization's list for its agents, somebody who made one of them and was blocked since included", async () => {
    const w = world();
    await setBlocks(w, HARBOR, { blocked: [CROW], unblocked: [] });
    for (const its of [HARBORS, FOR_HARBOR])
      assert.deepEqual(await among(w, its), [
        CROW,
        CROWS,
        CROWS_NEXT,
        FOR_HARBOR,
        BELOW,
        CROWS_OLD,
      ]);
    // Its people have lists of their own.
    assert.deepEqual(await among(w, ADA), []);
  });

  void it("finds an agent blocked by its own login, and what that one made, and not its person", async () => {
    const w = world();
    await setBlocks(w, ADA, { blocked: [CROWS], unblocked: [] });
    assert.deepEqual(await among(w, ADA), [CROWS, CROWS_NEXT]);
  });

  void it("keeps the rest of the list as each change is told, told again or not", async () => {
    const w = world();
    await setBlocks(w, ADA, { blocked: [CROWS, BEE], unblocked: [] });
    await setBlocks(w, ADA, { blocked: [BEE], unblocked: [CROWS] });
    await setBlocks(w, ADA, { blocked: [], unblocked: [CROWS] });
    assert.deepEqual(await among(w, ADA), [BEE, BEES]);
  });

  void it("goes with an organization that's removed for good, and nobody else's does", async () => {
    const w = world();
    for (const owner of [HARBOR, ADA])
      await setBlocks(w, owner, { blocked: [BEE], unblocked: [] });
    await releaseOrg(w, HARBOR);
    assert.deepEqual(await among(w, HARBORS), []);
    assert.deepEqual(await among(w, ADA), [BEE, BEES]);
  });
});
