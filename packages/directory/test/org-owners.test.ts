import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createAccount,
  putAgent,
  setRetired,
  setRevoked,
} from "../src/accounts.ts";
import { reads, type Writer } from "../src/d1.ts";
import {
  agentsBelow,
  agentsBelowQuery,
  orgsUntold,
  orgsWithoutOwner,
  ownedAlone,
  ownersWhoAct,
  setOrgOwners,
} from "../src/org-owners.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { AGENT_IDS } from "../src/read.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

function fresh(): Writer {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  return { reads: reads(d1), expected: DIRECTORY_MIGRATIONS.length };
}

const person = async (w: Writer, login: string): Promise<number> =>
  (await createAccount(w, { login, type: "User" }, 1)).id;
const org = async (w: Writer, login: string): Promise<number> =>
  (await createAccount(w, { login, type: "Organization" }, 1)).id;
const logins = (a: {
  readonly organizations: readonly { readonly login: string }[];
}): string[] => a.organizations.map((o) => o.login);

void describe("organizations' owners in the directory", () => {
  void it("names what a revoke leaves without an owner, the same before it and after", async () => {
    const w = fresh();
    const [ann, ben] = [await person(w, "ann"), await person(w, "ben")];
    const [solo, both] = [await org(w, "solo"), await org(w, "both")];
    await setOrgOwners(w, solo, [ann], 1);
    await setOrgOwners(w, both, [ann, ben], 1);
    assert.deepEqual(logins(await ownedAlone(w.reads, ann)), ["solo"]);
    assert.deepEqual(logins(await ownedAlone(w.reads, ben)), []);
    await setRevoked(w, ann, true);
    assert.deepEqual(logins(await ownedAlone(w.reads, ann)), ["solo"]);
    // Ben is the last who can act for the other now.
    assert.deepEqual(logins(await ownedAlone(w.reads, ben)), ["both"]);
  });

  void it("lists the organizations nobody can run, newest first and paged, until one is owned again", async () => {
    const w = fresh();
    const ann = await person(w, "ann");
    const ids = [];
    for (const name of ["one", "two", "three"]) {
      const id = await org(w, name);
      ids.push(id);
      await setOrgOwners(w, id, [ann], 1);
    }
    assert.deepEqual(logins(await orgsWithoutOwner(w.reads, null, 10)), []);
    await setRevoked(w, ann, true);
    const first = await orgsWithoutOwner(w.reads, null, 2);
    assert.deepEqual(logins(first), ["three", "two"]);
    assert.equal(first.more, true);
    const rest = await orgsWithoutOwner(w.reads, ids[1] ?? 0, 2);
    assert.deepEqual([logins(rest), rest.more], [["one"], false]);
    const ben = await person(w, "ben");
    await setOrgOwners(w, ids[2] ?? 0, [ann, ben], 2);
    assert.deepEqual(logins(await orgsWithoutOwner(w.reads, null, 10)), [
      "two",
      "one",
    ]);
  });

  void it("says it isn't complete while an organization hasn't told, and never guesses about that one", async () => {
    const w = fresh();
    const told = await org(w, "told");
    await setOrgOwners(w, told, [], 1);
    const quiet = await org(w, "quiet");
    const before = await orgsWithoutOwner(w.reads, null, 10);
    assert.deepEqual([logins(before), before.complete], [["told"], false]);
    assert.deepEqual(await orgsUntold(w.reads, 5), [quiet]);
    await setOrgOwners(w, quiet, [], 1);
    const after = await orgsWithoutOwner(w.reads, null, 10);
    assert.deepEqual(
      [logins(after), after.complete],
      [["quiet", "told"], true],
    );
    assert.deepEqual(await orgsUntold(w.reads, 5), []);
  });

  void it("keeps the newest telling when an older one arrives late", async () => {
    const w = fresh();
    const [ann, ben] = [await person(w, "ann"), await person(w, "ben")];
    const acme = await org(w, "acme");
    await setOrgOwners(w, acme, [ben], 20);
    await setOrgOwners(w, acme, [ann], 10);
    assert.deepEqual(logins(await ownedAlone(w.reads, ben)), ["acme"]);
    assert.deepEqual(logins(await ownedAlone(w.reads, ann)), []);
  });

  void it("counts only a person whose account is neither revoked nor retired as an owner who can act", async () => {
    const w = fresh();
    const [live, revoked, retired] = [
      await person(w, "live"),
      await person(w, "revoked"),
      await person(w, "retired"),
    ];
    const other = await org(w, "acme");
    await setRevoked(w, revoked, true);
    await setRetired(w, retired);
    const acting = await ownersWhoAct(w.reads, [
      live,
      revoked,
      retired,
      other,
      2 ** 40 + 1,
      999,
    ]);
    assert.deepEqual([...acting], [live]);
    assert.equal((await ownersWhoAct(w.reads, [])).size, 0);
  });

  void it("counts the agents a revoke of a person stops, by whose they are", async () => {
    const d1 = new SqliteD1();
    d1.migrate(MIGRATIONS);
    const w: Writer = {
      reads: reads(d1),
      expected: DIRECTORY_MIGRATIONS.length,
    };
    const [ann, ben] = [await person(w, "ann"), await person(w, "ben")];
    const acme = await org(w, "acme");
    let id = AGENT_IDS;
    const agent = async (
      ownerId: number,
      makerId: number | undefined,
    ): Promise<number> =>
      (
        await putAgent(w, {
          id: ++id,
          ownerId,
          name: `a${String(id)}`,
          makerId,
        })
      ).id;
    assert.deepEqual(await agentsBelow(w.reads, ann), []);
    const own = await agent(ann, ann);
    await agent(ann, undefined); // from before makers were kept
    const lead = await agent(acme, ann);
    const below = await agent(acme, lead);
    await agent(acme, below);
    await agent(acme, own); // ann's own agent made it for acme
    await agent(acme, ben); // ben's, in the same organization
    assert.deepEqual(await agentsBelow(w.reads, ann), [
      { owner: "ann", type: "User", n: 2 },
      { owner: "acme", type: "Organization", n: 4 },
    ]);
    // One already stopped isn't counted; what it made still is.
    d1.db.prepare("UPDATE agents SET revoked = 1 WHERE id = ?").run(lead);
    assert.deepEqual(await agentsBelow(w.reads, ann), [
      { owner: "ann", type: "User", n: 2 },
      { owner: "acme", type: "Organization", n: 3 },
    ]);
    assert.deepEqual(await agentsBelow(w.reads, ben), [
      { owner: "acme", type: "Organization", n: 1 },
    ]);
    const q = agentsBelowQuery(ann);
    const plan = d1.db
      .prepare("EXPLAIN QUERY PLAN " + q.sql)
      .all(...(q.params as (string | number)[]))
      .map((row) => String(row["detail"]))
      .join("; ");
    assert.match(plan, /agents_maker/);
    // Only what's below is read whole: neither table, however many accounts and agents there are.
    assert.deepEqual(
      [...plan.matchAll(/SCAN (\w+)/g)]
        .map((m) => m[1])
        .filter((t) => t !== "down"),
      [],
      plan,
    );
  });
});
