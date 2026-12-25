// Every place an account saves one name, for its owner after a leak (githost/githost#1058): what each repository told its
// owner's home, and the account's own. Here the home's half: a repository's stream is played by hand. Every key is made up.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as KeysClient from "../src/keys/keys-client.ts";
import type * as SavedNames from "../src/saved-names/saved-names.ts";
import * as NamesKept from "../src/tenant/names-kept/names-kept.ts";
import { sealValue } from "../src/ci/secret-seal.ts";
import { TEST_KEYS } from "./keys.ts";
import {
  actorFor,
  call,
  ok,
  ORG,
  OWNER,
  person,
  sealOf,
  setUp,
  tenantOf,
  VALUE,
  WHERE,
  WRITER,
} from "./keys-world.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

beforeAll(setUp);

const ask = async (
  name: string,
  { of = ORG, by = person(OWNER), except = "" } = {},
) =>
  call<NamesKept.Answer>(
    tenantOf(of),
    await sealOf(by),
    "GET",
    "/account-keys/names/" + name + (except === "" ? "" : "?except=" + except),
  );
const answer = async (
  ...asked: Parameters<typeof ask>
): Promise<NamesKept.Answer> => ok(ask(...asked));

let next = 770_000;
const seqs = new Map<number, number>();
/** A repository's stream to `to`. */
async function stream(
  repoId: number,
  events: readonly Record<string, unknown>[],
  to = ORG,
) {
  const from = seqs.get(repoId) ?? 0;
  seqs.set(repoId, from + events.length);
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "replication", anonymous: true },
  });
  return ok(
    call<{ acked: number; refused: readonly number[] }>(
      tenantOf(to),
      token,
      "POST",
      "/replication/deliver",
      {
        stream: { kind: "repo", id: repoId, epoch: 0 },
        events: events.map((e, i) => ({
          repoId,
          at: 1,
          ...e,
          seq: from + i + 1,
        })),
      },
    ),
  );
}
const created = (repoId: number) => ({
  type: "repo/created",
  name: "n-" + String(repoId),
  ownerId: ORG,
  visibility: "private",
});
const told = (
  names: readonly SavedNames.Saved[],
  missing: readonly SavedNames.Kind[] = [],
) => ({ type: "repo/saved-names", names, missing });
const one = (
  kind: SavedNames.Kind,
  name: string,
  place = "",
  { at = null, byId = null }: Partial<SavedNames.Change> = {},
): SavedNames.Saved => ({ kind, name, place, at, byId });

async function listed(...then: readonly Record<string, unknown>[]) {
  const repoId = next++;
  await stream(repoId, [created(repoId), ...then]);
  return repoId;
}

const rowsOf = (repoId: number, at = ORG) =>
  runInDurableObject(
    tenantOf(at),
    (_: unknown, { storage: { sql } }: DurableObjectState) => ({
      names: sql
        .exec<{ name: string }>(
          "SELECT name FROM names_kept WHERE repo_id = ?",
          repoId,
        )
        .toArray()
        .map((r) => r.name),
      told:
        sql.exec("SELECT 1 FROM names_told WHERE repo_id = ?", repoId).toArray()
          .length > 0,
    }),
  );
const unheard = async (repoId: number) =>
  (await answer("ANY")).unknown.repositories.some((r) => r.repoId === repoId);

describe("where a name is saved", () => {
  it("is every repository's place of it and the organization's own, whatever its capitals", async () => {
    const repoId = await listed(
      told([
        one("key", "LEAKED", "7"),
        one("actions", "Leaked"),
        one("codespaces", "LEAKED"),
        one("environment", "LEAKED", "production"),
        one("actions", "ANOTHER"),
      ]),
    );
    const key = await ok(
      call<{ number: number }>(
        tenantOf(ORG),
        await sealOf(person(OWNER)),
        "POST",
        "/account-keys",
        { name: "LEAKED", value: VALUE, where: WHERE },
      ),
    );
    const repository = { repoId, name: "n-" + String(repoId) };
    const none = { number: null, environment: null, at: null, byId: null };
    const found = await answer("leaked");
    expect(found).toMatchObject({ name: "LEAKED", total: 5 });
    expect(found.places).toEqual([
      {
        ...none,
        kind: "key",
        repository: null,
        number: key.number,
        at: expect.any(Number) as number,
        byId: OWNER,
      },
      { ...none, kind: "actions", repository },
      { ...none, kind: "codespaces", repository },
      { ...none, kind: "environment", repository, environment: "production" },
      { ...none, kind: "key", repository, number: 7 },
    ]);
    // The key looked at, or just removed, isn't "also" anywhere: only that one, by its whole id.
    const keysLeft = async (except: string) =>
      (await answer("LEAKED", { except })).places
        .filter((p) => p.kind === "key")
        .map((p) => p.repository?.repoId ?? "own");
    expect(await keysLeft("r" + String(repoId) + ".7")).toEqual(["own"]);
    expect(await keysLeft(`a${String(ORG)}.${String(key.number)}`)).toEqual([
      repoId,
    ]);
    expect(JSON.stringify(found)).not.toContain(VALUE);
  });

  it("includes the organization's Actions and Codespaces secrets, and says when one of its lists didn't answer", async () => {
    for (const scope of ["a", "o"]) {
      const stub = env.KeysDomain.getByName(scope + String(ORG)) as never;
      const token = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "codespaces", for: ORG },
      });
      const { key, keyId } = await ok(
        call<{ key: string; keyId: string }>(
          stub,
          token,
          "GET",
          "/codespaces/public-key",
        ),
      );
      await ok(
        call(stub, token, "PUT", "/codespaces/secrets/OWN_SECRET", {
          value: { encrypted: sealValue("made-up", key), keyId },
          actor: actorFor(OWNER),
        }),
      );
    }
    const found = await answer("OWN_SECRET");
    expect(found.places.map((p) => p.kind)).toEqual(["codespaces", "actions"]);
    expect(found.unknown.own).toEqual([]);
    const silent = vi
      .spyOn(KeysClient, "names")
      .mockRejectedValue(new Error("nobody answered"));
    onTestFinished(() => silent.mockRestore());
    expect((await answer("OWN_SECRET")).unknown.own).toEqual([
      "key",
      "codespaces",
      "actions",
    ]);
  });

  it("is only for whoever's keys they are, in person", async () => {
    // Somebody outside it, then the same person as a member who isn't an owner.
    expect((await ask("LEAKED", { by: person(WRITER) })).status).toBe(404);
    const { inviteId } = await ok(
      call<{ inviteId: string }>(
        tenantOf(ORG),
        await sealOf(person(OWNER)),
        "POST",
        "/reach/invitations",
        { kind: "org", inviteeId: WRITER, role: "member" },
      ),
    );
    await ok(
      call(
        tenantOf(ORG),
        await sealOf(person(WRITER)),
        "POST",
        "/reach/invitations/" + inviteId + "/accept",
      ),
    );
    expect((await ask("LEAKED", { by: person(WRITER) })).status).toBe(403);
    const agent = {
      ...person(2 ** 40 + 1),
      kind: "agent" as const,
      owner: ORG,
      chain: [OWNER],
      grantVersion: 0,
    };
    expect((await ask("LEAKED", { by: agent })).status).not.toBe(200);
    // A person's own answer is about theirs.
    expect((await ask("LEAKED", { of: OWNER })).body).toMatchObject({
      places: [],
      unknown: { own: [] },
    });
  });
});

describe("when a name's value was last saved, and by whom", () => {
  const changeIn = async (repoId: number, name: string) =>
    (await answer(name)).places
      .filter((p) => p.repository?.repoId === repoId)
      .map((p) => [p.kind, p.at, p.byId]);

  it("follows what the repository tells, and writes only what differs", async () => {
    const other = one("actions", "UNMOVED", "", { at: 5, byId: OWNER });
    const repoId = await listed(
      told([one("actions", "DATED", "", { at: 10, byId: OWNER }), other]),
    );
    expect(await changeIn(repoId, "DATED")).toEqual([["actions", 10, OWNER]]);
    await stream(repoId, [
      told([one("actions", "DATED", "", { at: 20, byId: WRITER }), other]),
    ]);
    expect(await changeIn(repoId, "DATED")).toEqual([["actions", 20, WRITER]]);
    expect(await changeIn(repoId, "UNMOVED")).toEqual([["actions", 5, OWNER]]);
  });

  it("isn't known where the repository says it doesn't know", async () => {
    const repoId = await listed(
      told([one("actions", "UNDATED", "", { at: null, byId: null })]),
    );
    expect(await changeIn(repoId, "UNDATED")).toEqual([
      ["actions", null, null],
    ]);
    expect(await unheard(repoId)).toBe(false);
  });
});

describe("a repository that hasn't said", () => {
  it("is one whose telling came without dates, until the next one has them", async () => {
    // As a release before dates queued it, delivered only now.
    const undated = {
      type: "repo/saved-names",
      names: [{ kind: "actions", name: "LATE", place: "" }],
      missing: [],
    };
    const repoId = await listed(told([]));
    expect((await stream(repoId, [undated])).refused).toHaveLength(1);
    expect(await unheard(repoId)).toBe(true);
    await stream(repoId, [
      told([one("actions", "LATE", "", { at: 5, byId: OWNER })]),
    ]);
    expect(await unheard(repoId)).toBe(false);
    expect((await rowsOf(repoId)).names).toEqual(["LATE"]);
  });

  it("is named, and isn't once it has told, though it has none", async () => {
    const repoId = await listed();
    expect(await unheard(repoId)).toBe(true);
    await stream(repoId, [told([])]);
    expect(await unheard(repoId)).toBe(false);
  });

  it("is one that couldn't tell all of them: what it couldn't read stays as it was", async () => {
    const repoId = await listed(
      told([one("key", "KEPT", "1"), one("actions", "GONE")]),
    );
    await stream(repoId, [
      told([one("actions", "NEW")], ["key", "codespaces"]),
    ]);
    expect(await unheard(repoId)).toBe(true);
    expect((await rowsOf(repoId)).names.toSorted()).toEqual(["KEPT", "NEW"]);
  });

  it("is one whose names the home couldn't take, which keeps none of them", async () => {
    const repoId = await listed(told([]));
    const spoilt = { type: "repo/saved-names", names: ["SPOILT"], missing: 1 };
    expect((await stream(repoId, [spoilt])).refused).toHaveLength(1);
    expect(await unheard(repoId)).toBe(true);
    const kept = await runInDurableObject(
      tenantOf(ORG),
      (_: unknown, { storage: { sql } }: DurableObjectState) =>
        JSON.stringify(
          sql
            .exec("SELECT * FROM rejected WHERE stream_id = ?", repoId)
            .toArray(),
        ),
    );
    expect(kept).toContain("repo/saved-names");
    expect(kept).not.toContain("SPOILT");
  });
});

describe("the names a home keeps", () => {
  it("change only where they differ", async () => {
    const repoId = await listed(
      told([one("actions", "A"), one("actions", "B"), one("actions", "C")]),
    );
    const inHome = <T>(f: (sql: DurableObjectState["storage"]["sql"]) => T) =>
      runInDurableObject(
        tenantOf(ORG),
        (_: unknown, { storage }: DurableObjectState) => f(storage.sql),
      );
    await inHome((sql) => {
      sql.exec(
        "CREATE TABLE test_writes (name TEXT);" +
          "CREATE TRIGGER test_ai AFTER INSERT ON names_kept BEGIN INSERT INTO test_writes VALUES ('+' || new.name); END;" +
          "CREATE TRIGGER test_ad AFTER DELETE ON names_kept BEGIN INSERT INTO test_writes VALUES ('-' || old.name); END;",
      );
    });
    await stream(repoId, [
      told([one("actions", "A"), one("actions", "C"), one("actions", "D")]),
    ]);
    expect(
      await inHome((sql) =>
        sql
          .exec("SELECT name FROM test_writes")
          .toArray()
          .map((r) => r["name"]),
      ),
    ).toEqual(["-B", "+D"]);
    await inHome((sql) => {
      sql.exec("DROP TRIGGER test_ai; DROP TRIGGER test_ad");
      sql.exec("DROP TABLE test_writes");
    });
  });

  it("go with a repository that's moved away or purged, and none are taken from it after", async () => {
    const repoId = await listed(told([one("actions", "MOVED")]));
    await stream(repoId, [
      { type: "repo/removed", why: "repository-transferred", cause: null },
    ]);
    expect(await rowsOf(repoId)).toEqual({ names: [], told: false });
    await stream(repoId, [told([one("actions", "LATE")])]);
    expect(await rowsOf(repoId)).toEqual({ names: [], told: false });
  });

  it("aren't shown while it's deleted, and are again once it's restored", async () => {
    const repoId = await listed(told([one("actions", "BACK_AGAIN")]));
    await stream(repoId, [{ type: "repo/deleted" }]);
    expect((await answer("BACK_AGAIN")).total).toBe(0);
    await stream(repoId, [created(repoId)]);
    expect((await answer("BACK_AGAIN")).total).toBe(1);
  });
});

const page = async ({
  find = "",
  after = null as string | null,
  of = ORG,
  by = person(OWNER),
} = {}): Promise<NamesKept.List> =>
  ok(
    call<NamesKept.List>(
      tenantOf(of),
      await sealOf(by),
      "GET",
      `/names-kept?find=${encodeURIComponent(find)}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`,
    ),
  );
/** Every page of it. */
async function pages(find: string): Promise<readonly NamesKept.Entry[]> {
  const all: NamesKept.Entry[] = [];
  let after: string | null = null;
  do {
    const p = await page({ find, after });
    all.push(...p.entries);
    after = p.next;
  } while (after !== null);
  return all;
}

describe("every name saved (githost#1072)", () => {
  it("lists the account's own among the repositories', by name whatever its capitals, each once over the pages", async () => {
    const names = Array.from(
      { length: 130 },
      (_, i) => "PG_" + String(i).padStart(3, "0"),
    );
    const repoId = await listed(
      told([
        ...names.map((n) => one("actions", n)),
        one("key", "pg_000", "4"),
        one("environment", "PG_000", "production"),
      ]),
    );
    const other = await listed(told([one("codespaces", "PG_000")]));
    for (const name of ["PG_000", "PG_099", "PG_A"])
      await ok(
        call(
          tenantOf(ORG),
          await sealOf(person(OWNER)),
          "POST",
          "/account-keys",
          { name, value: VALUE, where: WHERE },
        ),
      );
    const first = await page({ find: "pg_" });
    expect(first.entries).toHaveLength(NamesKept.MAX_LISTED);
    expect(first.next).not.toBeNull();
    expect(JSON.stringify(first)).not.toContain(VALUE);
    const all = await pages("pg_");
    expect(all).toHaveLength(130 + 3 + 3);
    expect(
      all
        .slice(0, 5)
        .map((e) => [e.name, e.repository?.repoId ?? "own", e.kind]),
    ).toEqual([
      ["PG_000", "own", "key"],
      ["PG_000", repoId, "actions"],
      ["PG_000", repoId, "environment"],
      ["pg_000", repoId, "key"],
      ["PG_000", other, "codespaces"],
    ]);
    // "_" and digits come before letters, as the index has them.
    expect(all.at(-1)?.name).toBe("PG_A");
    const everything = await pages("");
    expect(new Set(everything.map((e) => JSON.stringify(e))).size).toBe(
      everything.length,
    );
    expect(everything.filter((e) => /^pg_/i.test(e.name))).toEqual(all);
    // Anywhere in the name.
    expect((await pages("g_12")).map((e) => e.name)).toEqual(
      names.filter((n) => n.includes("G_12")),
    );
  });

  it("says when the next page has more places for the last name", async () => {
    await listed(
      told([
        ...Array.from({ length: NamesKept.MAX_LISTED + 1 }, (_, i) =>
          one("environment", "GO_ON", `e${String(i)}`),
        ),
        one("actions", "GO_ON_ALONE"),
      ]),
    );
    const first = await page({ find: "go_on" });
    expect(first.goesOn).toBe(true);
    const second = await page({ find: "go_on", after: first.next ?? "" });
    expect(second.entries.map((e) => e.name)).toEqual(["GO_ON", "GO_ON_ALONE"]);
    expect(second).toMatchObject({ goesOn: false, next: null });
    // One that would be next, but its repository is deleted.
    await listed(
      told(
        Array.from({ length: NamesKept.MAX_LISTED }, (_, i) =>
          one("environment", "GO_GONE", `e${String(i)}`),
        ),
      ),
    );
    const gone = await listed(told([one("actions", "GO_GONE")]));
    const from = NamesKept.formatKey(["GO_GONE", 0, "", ""]);
    expect((await page({ after: from })).goesOn).toBe(true);
    await stream(gone, [{ type: "repo/deleted" }]);
    const full = await page({ after: from });
    expect(full.entries).toHaveLength(NamesKept.MAX_LISTED);
    expect(full.goesOn).toBe(false);
  });

  it("reads them in the order of the index, without sorting them all", async () => {
    const plan = await runInDurableObject(
      tenantOf(ORG),
      (_: unknown, { storage: { sql } }: DurableObjectState) =>
        sql
          .exec<{ detail: string }>(
            "EXPLAIN QUERY PLAN SELECT name, repo_id, kind, place FROM names_kept " +
              "WHERE (name, repo_id, kind, place) > ('A', 0, '', '') ORDER BY name, repo_id, kind, place LIMIT 3",
          )
          .toArray()
          .map((r) => r.detail)
          .join("; "),
    );
    expect(plan).toContain("names_kept_by_name");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("leaves out a deleted repository's, and is only for whoever's they are, in person", async () => {
    const repoId = await listed(told([one("actions", "GONE_SOON")]));
    expect(await pages("gone_soon")).toHaveLength(1);
    await stream(repoId, [{ type: "repo/deleted" }]);
    expect(await pages("gone_soon")).toHaveLength(0);
    const { status } = await call(
      tenantOf(ORG),
      await sealOf(person(WRITER)),
      "GET",
      "/names-kept",
    );
    expect([403, 404]).toContain(status);
    const bad = await call(
      tenantOf(ORG),
      await sealOf(person(OWNER)),
      "GET",
      "/names-kept?after=x",
    );
    expect(bad.status).toBe(400);
  });
});

describe("an organization with very many repositories", () => {
  it("answers in the same two calls: the first places and repositories, and how many there are", async () => {
    const names = vi.spyOn(KeysClient, "names");
    onTestFinished(() => names.mockRestore());
    const fill = (from: number, to: number) =>
      runInDurableObject(
        tenantOf(ORG),
        (_: unknown, { storage }: DurableObjectState) =>
          storage.transactionSync(() => {
            for (let i = from; i < to; i++) {
              storage.sql.exec(
                "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?1, 'm-' || ?1, ?2, 'private')",
                900_000 + i,
                ORG,
              );
              storage.sql.exec(
                "INSERT INTO names_kept (repo_id, kind, place, name) VALUES (?, 'actions', '', 'MANY')",
                900_000 + i,
              );
            }
          }),
      );
    const before = (await answer("MANY")).unknown.total ?? 0;
    names.mockClear();
    await fill(0, 150);
    const some = await answer("MANY");
    expect(names).toHaveBeenCalledTimes(2);
    expect(some.places).toHaveLength(NamesKept.MAX_PLACES);
    expect(some.total).toBe(150);
    expect(some.unknown.repositories).toHaveLength(NamesKept.MAX_UNKNOWN);
    expect(some.unknown.total).toBe(before + 150);
    await fill(150, NamesKept.MAX_LOOKED + 1);
    let most = await answer("MANY");
    const { rows } =
      OBJECT_ROUTES["TenantDomain"]?.find(
        (r) => r.path === "/account-keys/names/:name",
      ) ?? {};
    const used = await ownRowsOf(tenantOf(ORG), async () => {
      most = await answer("MANY");
    });
    expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(used.written).toBe(0);
    expect(most.total).toBeNull();
    expect(most.unknown.total).toBeNull();
    // The list of all of them reads no more: a page, and a search that looks through as many names as it may.
    const listing =
      OBJECT_ROUTES["TenantDomain"]?.find((r) => r.path === "/names-kept")?.rows
        ?.read ?? 0;
    const searched = await ownRowsOf(tenantOf(ORG), async () => {
      expect((await page({ find: "nowhere" })).next).not.toBeNull();
    });
    expect(searched.read).toBeLessThanOrEqual(listing);
    const paged = await ownRowsOf(tenantOf(ORG), async () => {
      expect((await page()).entries).toHaveLength(NamesKept.MAX_LISTED);
    });
    expect(paged.read).toBeLessThan(searched.read);
  });
});
