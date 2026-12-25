// A repository tells its owner's home every name it saves a key or a secret under (githost/githost#1058), with a real
// Repo, its keys object and their Tenants: through a move, a deletion and a restore, and when an object doesn't answer.
// Every key is made up.
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { sealValue } from "../src/ci/secret-seal.ts";
import * as CodespacesSql from "../src/codespaces/codespaces-sql.ts";
import * as KeysClient from "../src/keys/keys-client.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as SavedNamesMark from "../src/saved-names/saved-names-mark.ts";
import type * as NamesKept from "../src/tenant/names-kept/names-kept.ts";
import {
  asPerson,
  call,
  keysOf,
  makeRepo,
  ok,
  ORG,
  OWNER,
  person,
  repoOf,
  save,
  sealOf,
  settleRepo,
  setUp,
  tenantOf,
  transfer,
} from "./keys-world.ts";

beforeAll(setUp);

const answer = async (name: string, of = OWNER): Promise<NamesKept.Answer> =>
  ok(
    call(
      tenantOf(of),
      await sealOf(person(OWNER)),
      "GET",
      "/account-keys/names/" + name,
    ),
  );
/** Where `repoId` saves `name`, as its owner's home answers; "unknown" while it can't say. */
async function placesIn(
  repoId: number,
  name: string,
  of = OWNER,
): Promise<readonly string[] | "unknown"> {
  const { places, unknown } = await answer(name, of);
  return unknown.repositories.some((r) => r.repoId === repoId)
    ? "unknown"
    : places
        .filter((p) => p.repository?.repoId === repoId)
        .map((p) => p.kind + (p.environment ?? ""));
}

const inRepo = <T>(repoId: number, f: (state: DurableObjectState) => T) =>
  runInDurableObject(repoOf(repoId), (_: unknown, state: DurableObjectState) =>
    f(state),
  );
const waiting = (repoId: number) =>
  inRepo(repoId, ({ storage }) =>
    storage.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'saved-names/tell'",
      )
      .toArray(),
  );

/** Sets a secret at `path` (`/ci/secrets`, `/codespaces/secrets`, an environment's), sealed as `gh` seals one. */
async function secret(repoId: number, path: string, name: string) {
  const { key, keyId } = await ok(
    asPerson<{ key: string; keyId: string }>(
      repoId,
      "GET",
      (path.startsWith("/codespaces") ? "/codespaces" : "/ci/secrets") +
        "/public-key",
    ),
  );
  await ok(
    asPerson(repoId, "PUT", path + "/" + name, {
      encrypted_value: sealValue("made-up", key),
      key_id: keyId,
    }),
  );
}
const PRODUCTION = "/environments/production";

/** A repository that saves NAME in all four kinds of place. */
async function everywhere(name: string) {
  const repoId = await makeRepo();
  const key = await save(repoId, { name });
  await secret(repoId, "/ci/secrets", name);
  await secret(repoId, "/codespaces/secrets", name);
  await ok(
    asPerson(repoId, "PUT", PRODUCTION, {
      waitMinutes: 0,
      preventSelfReview: false,
      reviewers: [],
      refs: null,
    }),
  );
  await secret(repoId, "/ci" + PRODUCTION + "/secrets", name);
  await settleRepo(repoId);
  return { repoId, key };
}
const ALL = ["actions", "codespaces", "environmentproduction", "key"];

describe("a repository", () => {
  it("says it saves none as it's made, before anybody asks", async () => {
    const repoId = await makeRepo();
    const names = vi.spyOn(KeysClient, "names");
    onTestFinished(() => names.mockRestore());
    await settleRepo(repoId);
    expect(await placesIn(repoId, "ANY")).toEqual([]);
    // The home's own question is the only one: this repository had nothing to look up.
    expect(
      names.mock.calls.filter(([, home]) => "repoId" in home),
    ).toHaveLength(0);
  });

  it("tells each place a name is saved, and each it's removed from", async () => {
    const { repoId, key } = await everywhere("SPREAD");
    expect(await placesIn(repoId, "SPREAD")).toEqual(ALL);
    await ok(asPerson(repoId, "DELETE", "/keys/" + String(key.number)));
    await ok(asPerson(repoId, "DELETE", "/ci/secrets/SPREAD"));
    await settleRepo(repoId);
    expect(await placesIn(repoId, "SPREAD")).toEqual([
      "codespaces",
      "environmentproduction",
    ]);
    await ok(asPerson(repoId, "DELETE", "/codespaces/secrets/SPREAD"));
    await ok(asPerson(repoId, "DELETE", PRODUCTION));
    await settleRepo(repoId);
    expect(await placesIn(repoId, "SPREAD")).toEqual([]);
  });

  it("tells when each value was saved and by whom", async () => {
    const from = Date.now();
    const { repoId } = await everywhere("SAID_WHEN");
    const places = (await answer("SAID_WHEN")).places.filter(
      (p) => p.repository?.repoId === repoId,
    );
    expect(places).toHaveLength(4);
    for (const p of places) {
      expect(p.byId).toBe(OWNER);
      expect(p.at).toBeGreaterThanOrEqual(from);
    }
  });

  it("tells again when only a value changes, in every kind of place", async () => {
    const { repoId, key } = await everywhere("REPLACED");
    const dates = async () =>
      new Map(
        (await answer("REPLACED")).places
          .filter((p) => p.repository?.repoId === repoId)
          .map((p) => [p.kind, p.at ?? 0]),
      );
    const before = await dates();
    expect(before.size).toBe(4);
    const later = Math.max(...before.values()) + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    onTestFinished(() => clock.mockRestore());
    // One at a time, each told by its own write and no other's.
    for (const [kind, write] of [
      [
        "key",
        () =>
          ok(
            asPerson(repoId, "PUT", "/keys/" + String(key.number), {
              version: key.version,
              value: "a-made-up-replacement",
            }),
          ),
      ],
      ["actions", () => secret(repoId, "/ci/secrets", "REPLACED")],
      ["codespaces", () => secret(repoId, "/codespaces/secrets", "REPLACED")],
      [
        "environment",
        () => secret(repoId, "/ci" + PRODUCTION + "/secrets", "REPLACED"),
      ],
    ] as const) {
      await write();
      await settleRepo(repoId);
      const now = await dates();
      expect([kind, now.get(kind)]).toEqual([kind, later]);
    }
  });

  it("dates a Codespaces secret by its value, not by what else is changed", async () => {
    const { repoId } = await everywhere("SAME_VALUE");
    const dated = async () =>
      (await answer("SAME_VALUE")).places.find(
        (p) => p.repository?.repoId === repoId && p.kind === "codespaces",
      );
    const before = await dated();
    expect(before?.at).not.toBeNull();
    await runInDurableObject(
      keysOf(repoId),
      (_: unknown, { storage: { sql } }: DurableObjectState) => {
        CodespacesSql.putSecret(sql, {
          name: "SAME_VALUE",
          value: undefined,
          place: null,
          visibility: "all",
          agents: "all",
          now: Date.now() + 60_000,
          by: ORG,
        });
      },
    );
    await inRepo(repoId, ({ storage }) => SavedNamesMark.changed(storage.sql));
    await settleRepo(repoId);
    expect(await dated()).toEqual(before);
  });

  it("names nobody for a value that a release which doesn't keep who has saved since", async () => {
    const { repoId } = await everywhere("SAVED_SINCE");
    const later = Date.now() + 60_000;
    const act = { actor: Audit.NOBODY, now: later, homes: [] };
    await inRepo(repoId, ({ storage }) => {
      const { sql } = storage;
      AuditSql.act(storage, act, () => {
        for (const table of ["ci_secrets", "ci_environment_secrets"])
          sql.exec("UPDATE " + table + " SET updated_at = ?", later);
        SavedNamesMark.changed(sql);
      });
    });
    await runInDurableObject(
      keysOf(repoId),
      (_: unknown, { storage }: DurableObjectState) => {
        AuditSql.act(storage, act, () => {
          storage.sql.exec(
            "UPDATE codespaces_secrets SET version = version + 1",
          );
        });
      },
    );
    await settleRepo(repoId);
    const said = (await answer("SAVED_SINCE")).places
      .filter((p) => p.repository?.repoId === repoId && p.kind !== "key")
      .map((p) => [p.kind, p.at, p.byId]);
    expect(said).toHaveLength(3);
    for (const [kind, at, byId] of said) {
      expect(at).toBe(kind === "codespaces" ? null : later);
      expect(byId).toBeNull();
    }
  });

  it("has its word waiting before a write leaves for its keys object, so stopping there loses nothing", async () => {
    const repoId = await makeRepo();
    await settleRepo(repoId);
    const real = KeysClient.save;
    let before: readonly { scheduled: number }[] = [];
    const slow = vi
      .spyOn(KeysClient, "save")
      .mockImplementation(async (...call) => {
        before = await waiting(repoId);
        return real(...call);
      });
    onTestFinished(() => slow.mockRestore());
    const started = Date.now();
    await save(repoId, { name: "CUT_SHORT" });
    expect(before).toHaveLength(1);
    expect(before[0]?.scheduled).toBeGreaterThanOrEqual(started + 59_000);
    // And brought forward once it's back.
    expect((await waiting(repoId))[0]?.scheduled ?? 0).toBeLessThan(
      started + 30_000,
    );
  });

  it("from before this tells once it's woken", async () => {
    const { repoId } = await everywhere("FROM_BEFORE");
    await runInDurableObject(
      tenantOf(OWNER),
      (_: unknown, { storage }: DurableObjectState) => {
        storage.sql.exec("DELETE FROM names_kept");
        storage.sql.exec("DELETE FROM names_told");
      },
    );
    expect(await placesIn(repoId, "FROM_BEFORE")).toBe("unknown");
    // As a repository made by the release before has it, and as this one finds it at its next start.
    await runInDurableObject(
      repoOf(repoId),
      ({ schema }: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'ci' AND version = 47",
        );
        sql.exec("DELETE FROM _schema");
        schema.forget();
      },
    );
    // Any request wakes it, one that has nothing to do with keys too, and its alarm does the rest.
    await ok(asPerson(repoId, "GET", "/"));
    expect(await waiting(repoId)).toHaveLength(1);
    expect(
      await inRepo(repoId, ({ storage }) => storage.getAlarm()),
    ).not.toBeNull();
    await settleRepo(repoId);
    expect(await placesIn(repoId, "FROM_BEFORE")).toEqual(ALL);
  });

  it("from before its dates were told tells them once it's woken", async () => {
    const { repoId } = await everywhere("NO_DATES");
    const dated = async () =>
      (await answer("NO_DATES")).places
        .filter((p) => p.repository?.repoId === repoId)
        .map((p) => [p.kind, p.at !== null, p.byId]);
    const told = await dated();
    expect(told).toHaveLength(4);
    expect(told.every(([, at, byId]) => at === true && byId === OWNER)).toBe(
      true,
    );
    // Its home as a telling without dates left it, and the repository as this release finds it at its next start.
    await runInDurableObject(
      tenantOf(OWNER),
      (_: unknown, { storage }: DurableObjectState) => {
        storage.sql.exec("UPDATE names_kept SET at = NULL, by_id = NULL");
      },
    );
    expect((await dated()).some(([, at]) => at === true)).toBe(false);
    await runInDurableObject(
      repoOf(repoId),
      ({ schema }: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'ci' AND version = 49",
        );
        sql.exec("DELETE FROM _schema");
        schema.forget();
      },
    );
    await ok(asPerson(repoId, "GET", "/"));
    await settleRepo(repoId);
    expect(await dated()).toEqual(told);
  });

  it("that can't read its keys object says so, and tells all once it can", async () => {
    const { repoId } = await everywhere("HALF_READ");
    const real = KeysClient.names;
    let answers = false;
    const names = vi
      .spyOn(KeysClient, "names")
      .mockImplementation(async (access, home) => {
        if ("repoId" in home && !answers) throw new Error("nobody answered");
        return real(access, home);
      });
    onTestFinished(() => names.mockRestore());
    await ok(asPerson(repoId, "DELETE", "/ci/secrets/HALF_READ"));
    await settleRepo(repoId);
    expect(await placesIn(repoId, "HALF_READ")).toBe("unknown");
    // What it had of the two it couldn't read stands, and what it could is right.
    expect(
      (await answer("HALF_READ")).places.map((p) => p.kind).toSorted(),
    ).toEqual(["codespaces", "environment", "key"]);
    answers = true;
    // The wait before its next try, over.
    await inRepo(repoId, ({ storage }) =>
      storage.sql.exec("UPDATE actor_queue SET heldUntil = 0"),
    );
    await settleRepo(repoId);
    expect(await placesIn(repoId, "HALF_READ")).toEqual(ALL.slice(1));
  });
});

describe("a repository that moves to another owner", () => {
  it("leaves no name at the last one's home, and says to the new one that it saves none", async () => {
    const { repoId } = await everywhere("LEFT_BEHIND");
    await transfer(repoId, OWNER, ORG);
    await settleRepo(repoId);
    expect((await answer("LEFT_BEHIND")).total).toBe(0);
    expect(await placesIn(repoId, "LEFT_BEHIND", ORG)).toEqual([]);
  });

  it("never tells the new owner the last one's names, though the move is slow to finish", async () => {
    const { repoId } = await everywhere("STILL_THEIRS");
    const slow = vi
      .spyOn(KeysClient, "moved")
      .mockRejectedValue(new Error("nobody answered"));
    onTestFinished(() => slow.mockRestore());
    await transfer(repoId, OWNER, ORG);
    expect(await placesIn(repoId, "STILL_THEIRS", ORG)).toBe("unknown");
    expect((await answer("STILL_THEIRS", ORG)).total).toBe(0);
    slow.mockRestore();
    await settleRepo(repoId);
    expect(await placesIn(repoId, "STILL_THEIRS", ORG)).toEqual([]);
  });

  it("nor when it moves while the names are being read", async () => {
    const { repoId } = await everywhere("READ_TOO_SOON");
    const real = KeysClient.names;
    let first = true;
    const names = vi
      .spyOn(KeysClient, "names")
      .mockImplementation(async (access, home) => {
        const read = await real(access, home);
        if ("repoId" in home && first) {
          first = false;
          // As the move's own transaction leaves the row, for the reader to find.
          await inRepo(repoId, ({ storage }) =>
            storage.sql.exec("UPDATE repo SET generation = generation + 1"),
          );
        }
        return read;
      });
    onTestFinished(() => names.mockRestore());
    const told = () =>
      inRepo(repoId, ({ storage }) =>
        Number(
          storage.sql
            .exec<{ n: number }>("SELECT MAX(seq) AS n FROM repo_events")
            .one().n,
        ),
      );
    const before = await told();
    await inRepo(repoId, ({ storage }) => SavedNamesMark.changed(storage.sql));
    await settleRepo(repoId);
    expect(first).toBe(false);
    expect(await told()).toBe(before);
  });
});

describe("a deleted repository", () => {
  it("isn't listed, and tells again as it's restored", async () => {
    const { repoId } = await everywhere("RESTORED");
    await ok(asPerson(repoId, "DELETE", "/"));
    await settleRepo(repoId);
    expect((await answer("RESTORED")).total).toBe(0);
    await ok(asPerson(repoId, "POST", "/restore"));
    expect(await waiting(repoId)).toHaveLength(1);
    await settleRepo(repoId);
    expect(await placesIn(repoId, "RESTORED")).toEqual(ALL);
  });
});
