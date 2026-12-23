import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AGENT_IDS } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  listDeletedProjects,
  listDeletedRepos,
  purgeDeletedRepo,
  restoreDeletedRepo,
  restoreRepoNamed,
  viewerDeletedProjects,
  viewerDeletedRepos,
} from "../src/deleted.ts";
import {
  DELETED,
  HUBOT,
  admin,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

void describe("listDeletedRepos", () => {
  void it("lists a person's own deleted repositories, with when the window closes", async () => {
    const { deps, counts } = world(mona);
    const page = await listDeletedRepos(deps, "mona", {});
    assert.deepEqual(page.items, [
      {
        id: DELETED.monaSite,
        name: "site",
        full_name: "mona/site",
        created_at: "1970-01-01T00:00:00Z",
        deleted_at: "1970-01-01T00:00:01Z",
        restorable_until: "1970-04-01T00:00:01Z",
      },
    ]);
    assert.equal(page.next, null);
    assert.ok(total(counts) <= BOUNDS.deletedRepos);
  });

  void it("lists an org's to its owner, newest deletion first, a page at a time", async () => {
    const { deps, counts } = world(mona);
    const first = await listDeletedRepos(deps, "octo-org", { limit: 1 });
    assert.deepEqual(
      first.items.map((r) => r.full_name),
      ["octo-org/wiki"],
    );
    assert.notEqual(first.next, null);
    assert.equal(total(counts), BOUNDS.deletedRepos);
    const second = await listDeletedRepos(deps, "octo-org", {
      limit: 1,
      cursor: first.next ?? undefined,
    });
    assert.deepEqual(
      second.items.map((r) => r.id),
      [DELETED.orgOld],
    );
    assert.equal(second.next, null);
  });

  void it("shows a stranger, a site administrator or a member nothing: 404, as a missing page", async () => {
    for (const [viewer, login] of [
      [stranger, "mona"],
      [stranger, "octo-org"],
      [admin, "mona"],
      [{ accountId: HUBOT }, "octo-org"],
      [mona, "stranger"],
    ] as const) {
      const { deps } = world(viewer);
      await assert.rejects(listDeletedRepos(deps, login, {}), (e) => {
        assert.equal(status(e), 404, login);
        return true;
      });
    }
  });

  void it("asks an anonymous caller to sign in, and refuses another list's cursor", async () => {
    await assert.rejects(listDeletedRepos(world().deps, "mona", {}), (e) => {
      assert.equal(status(e), 401);
      return true;
    });
    await assert.rejects(
      listDeletedRepos(world(mona).deps, "mona", { cursor: "bi5tb25h" }),
      (e) => {
        assert.equal(status(e), 422);
        return true;
      },
    );
  });

  void it("lists the caller's own without naming them, and none for an agent", async () => {
    const { deps, counts } = world(mona);
    const page = await viewerDeletedRepos(deps, {});
    assert.deepEqual(
      page.items.map((r) => r.full_name),
      ["mona/site"],
    );
    assert.equal(total(counts), BOUNDS.viewerDeletedRepos);
    // An agent's id as githost gives them: no account has it (directory/read's isAgentId).
    const bot = world({ accountId: AGENT_IDS + 7, ownerId: mona.accountId });
    assert.deepEqual((await viewerDeletedRepos(bot.deps, {})).items, []);
    assert.equal(total(bot.counts), 0);
  });

  void it("restores and deletes for good by id, the Repo deciding; an anonymous caller signs in first", async () => {
    const w = world(mona);
    await purgeDeletedRepo(w.deps, DELETED.monaSite);
    assert.deepEqual(
      w.collabCalls.map((c) => [c.object, c.method, c.path]),
      [["r" + String(DELETED.monaSite), "POST", "/purge"]],
    );
    assert.ok(total(w.counts) <= BOUNDS.purgeDeletedRepo);
    const back = world(mona);
    const repo = await restoreDeletedRepo(back.deps, DELETED.monaSite);
    assert.equal(repo.full_name.endsWith("/" + repo.name), true);
    assert.ok(total(back.counts) <= BOUNDS.restoreDeletedRepo);
    // By the name it was deleted under, in any case; a name nothing has is a missing page.
    const named = world(mona);
    await restoreRepoNamed(named.deps, "Octo-Org", "OLD");
    assert.deepEqual(
      named.collabCalls.map((c) => [c.object, c.method, c.path]),
      [["r" + String(DELETED.orgOld), "POST", "/restore"]],
    );
    assert.ok(total(named.counts) <= BOUNDS.restoreRepoNamed);
    // A live repository's name is a missing one's, and its Repo isn't asked.
    for (const [owner, name] of [
      ["octo-org", "never"],
      ["octo-org", "docs"],
      ["hubber", "secret"],
    ] as const) {
      const w = world(mona);
      await assert.rejects(
        restoreRepoNamed(w.deps, owner, name),
        (e) => status(e) === 404,
      );
      assert.deepEqual(w.collabCalls, []);
    }
    await assert.rejects(
      restoreRepoNamed(world().deps, "octo-org", "old"),
      (e) => status(e) === 401,
    );
    for (const act of [restoreDeletedRepo, purgeDeletedRepo])
      await assert.rejects(act(world().deps, 1), (e) => status(e) === 401);
  });
});

void describe("deleted Projects (githost#885)", () => {
  void it("are listed to their owner, a person or an organization's owner, newest deletion first", async () => {
    const own = world(mona);
    assert.deepEqual((await viewerDeletedProjects(own.deps, {})).items, [
      {
        id: 41,
        number: 3,
        title: "Site plan",
        owner: "mona",
        created_at: "1970-01-01T00:00:00Z",
        deleted_at: "1970-01-01T00:00:01Z",
        deleted_by: "mona",
        restorable_until: "1970-04-01T00:00:01Z",
      },
    ]);
    assert.equal(total(own.counts), BOUNDS.viewerDeletedProjects);
    const org = world(mona);
    const first = await listDeletedProjects(org.deps, "octo-org", { limit: 1 });
    assert.deepEqual(
      first.items.map((p) => p.title),
      ["Launch"],
    );
    assert.equal(total(org.counts), BOUNDS.deletedProjects);
    const { items, next } = await listDeletedProjects(org.deps, "octo-org", {
      limit: 1,
      cursor: first.next ?? undefined,
    });
    assert.deepEqual([items.map((p) => p.title), next], [["Old"], null]);
  });

  void it("are nobody else's: 404 for a stranger, a site administrator and a member who isn't an owner", async () => {
    for (const [viewer, login] of [
      [stranger, "mona"],
      [stranger, "octo-org"],
      [admin, "mona"],
      [{ accountId: HUBOT }, "octo-org"],
    ] as const)
      await assert.rejects(
        listDeletedProjects(world(viewer).deps, login, {}),
        (e) => status(e) === 404,
      );
    await assert.rejects(
      listDeletedProjects(world().deps, "mona", {}),
      (e) => status(e) === 401,
    );
    const bot = world({ accountId: AGENT_IDS + 7, ownerId: mona.accountId });
    assert.deepEqual((await viewerDeletedProjects(bot.deps, {})).items, []);
  });
});
