// The refs aspect: the atomic compare-and-swap a push runs, and the attributed log acceptance reads.
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { MIGRATED } from "../src/protection/protection.ts";
import * as Rules from "./fixtures/rules.ts";
import * as RefsActor from "../src/refs/refs-actor.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import { keptName, ZERO_OID } from "../src/refs/refs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { HooksService } from "@githost/hooks/client";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import { engineHooks, type EngineCall } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { placeRepo } from "./directory.ts";
import { rowsOf } from "./rows-of.ts";

type LogPage = Repo.Page<Repo.RefUpdate>;
type RefPage = Repo.Page<Refs.Val>;
type KeptPage = Repo.Page<Refs.KeptVal>;

/** The owner (11) signed in: admin of every repository `fresh` makes, with no Tenant call. */
async function owner(): Promise<Record<string, string>> {
  return await signedIn(11);
}

/**
 * Owner 11's Tenant holds repository `repoId` (named `name`), and person `writer` has the write role
 * there, invited and accepted: someone who can see and push to it, but doesn't administer it.
 */
async function withWriter(
  repoId: number,
  name: string,
  writer: number,
): Promise<void> {
  const owner = 11;
  const by = async (
    iss: "auth" | "repo",
    purpose: string,
  ): Promise<Record<string, string>> => ({
    authorization:
      "Bearer " +
      (await testSeal({
        iss,
        key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      })),
  });
  const tenant = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<unknown> => {
    const res = await env.TenantDomain.getByName("t" + String(owner)).fetch(
      "https://tenant.local" + path,
      {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      },
    );
    const text = await res.text();
    if (res.status >= 300) throw new Error(path + ": " + text);
    return text === "" ? null : JSON.parse(text);
  };
  await tenant("POST", "/", await by("auth", "construct"), {
    tenantId: owner,
    kind: "User",
    firstOwner: null,
  }).catch((error: unknown) => {
    // Made by a test before this one.
    if (!String(error).includes("already constructed")) throw error;
  });
  await placeRepo(env.directory, repoId, owner);
  await tenant(
    "POST",
    "/replication/deliver",
    await by("repo", "replication"),
    {
      stream: { kind: "repo", id: repoId },
      events: [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name,
          ownerId: owner,
          visibility: "public",
        },
      ],
    },
  );
  const invited = await tenant(
    "POST",
    "/reach/invitations",
    await signedIn(owner),
    { kind: "repo", repoId, inviteeId: writer, role: "write" },
  );
  await tenant(
    "POST",
    "/reach/invitations/" +
      String(Reflect.get(Object(invited), "inviteId")) +
      "/accept",
    await signedIn(writer),
    null,
  );
}

/** Headers for person `id`, signed in: 11 owns the test repositories, anyone else is a stranger. */
async function signedIn(id: number): Promise<Record<string, string>> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });
  return {
    authorization: "Bearer " + seal,
    "content-type": "application/json",
  };
}

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);

/** A push's provenance, as the receive path records it. */
const pushBy = (
  accountId: number,
  ownerId: number | null,
  login: string | null = null,
): Refs.Write => ({
  act: actOf(accountId, ownerId, { login }),
  reason: "push",
  session: null,
});

async function fresh(
  name: string,
  visibility: Repo.Visibility = "private",
  /** Its own, for one whose account is asked too (withWriter): the account tells repositories apart by it. */
  repoId = 1,
): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const response = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility,
    }),
  });
  expect(response.status).toBe(201);
  return stub;
}

describe("refs", () => {
  it("moves every ref or none: one stale old refuses the whole push", async () => {
    const stub = await fresh("refs-cas");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        expect(
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
            by,
            1,
            true,
          ),
        ).toEqual([{ name: "refs/heads/main", ok: true }]);
        const refused = RefsSql.apply(
          sql,
          [
            { name: "refs/heads/topic", old: ZERO_OID, new: B },
            { name: "refs/heads/main", old: B, new: C },
          ],
          by,
          2,
          true,
        );
        expect(refused).toEqual([
          { name: "refs/heads/topic", ok: false, reason: "atomic push failed" },
          { name: "refs/heads/main", ok: false, reason: "stale info" },
        ]);
        expect(RefsSql.select(sql, "refs/heads/topic")).toBeUndefined();
        expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(A);
        // Not atomic: the passing command applies, the stale one is reported alone.
        expect(
          RefsSql.apply(
            sql,
            [
              { name: "refs/heads/topic", old: ZERO_OID, new: B },
              { name: "refs/heads/main", old: B, new: C },
            ],
            by,
            2,
            false,
          ),
        ).toEqual([
          { name: "refs/heads/topic", ok: true },
          { name: "refs/heads/main", ok: false, reason: "stale info" },
        ]);
        expect(RefsSql.select(sql, "refs/heads/topic")?.oid).toBe(B);
        expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(A);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: ZERO_OID }],
          { ...pushBy(11, null), act: Acts.nobody, reason: "bypass" },
          3,
          true,
        );
        expect(RefsSql.select(sql, "refs/heads/main")).toBeUndefined();
      },
    );
  });

  it("reads the refs a push is told of once a wake, then a row for each moved, and keeps nothing a transaction rolled back", async () => {
    const stub = await fresh("refs-kept-in-memory");
    await runInDurableObject(
      stub,
      async (_instance: RepoDomain, state: DurableObjectState) => {
        const { storage } = state;
        const { sql } = storage;
        const move = (name: string, old: string, next: string): void => {
          const [result] = RefsSql.apply(
            sql,
            [{ name, old, new: next, forced: false }],
            pushBy(7, 11),
            1,
            true,
          );
          expect(result?.ok).toBe(true);
        };
        /** What the copy says, always the table's, and the statements it took. */
        const read = (): number => {
          const query = vi.spyOn(sql, "exec");
          const got = RefsSql.selectForPush(sql);
          const asked = query.mock.calls.length;
          query.mockRestore();
          expect(got).toEqual(
            sql
              .exec(
                "SELECT name, oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%' ORDER BY name",
              )
              .toArray(),
          );
          return asked;
        };
        sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/reviews/7/head', ?)",
          A,
        );
        for (const name of ["main", "one", "two"])
          move("refs/heads/" + name, ZERO_OID, A);
        await Promise.resolve();
        expect(read()).toBe(1);
        expect(read()).toBe(0);
        move("refs/heads/one", A, B);
        move("refs/heads/two", A, ZERO_OID);
        move("refs/heads/a-new-one", ZERO_OID, C);
        await Promise.resolve();
        expect(read()).toBe(3);
        expect(read()).toBe(0);
        // Read inside the transaction that then rolls back, by a copy and by a first read.
        for (const first of [false, true]) {
          if (first) RefsSql.forget(sql);
          expect(() => {
            storage.transactionSync(() => {
              move("refs/heads/one", B, D);
              move("refs/heads/main", A, ZERO_OID);
              move("refs/heads/never", ZERO_OID, E);
              read();
              throw new Error("refused");
            });
          }).toThrow("refused");
          read();
          await Promise.resolve();
          read();
          expect(read()).toBe(0);
        }
        // More moved at once than are read one by one: all of them again.
        for (let i = 0; i < 101; i++)
          move("refs/heads/many-" + String(i), ZERO_OID, A);
        await Promise.resolve();
        expect(read()).toBe(1);
        expect(read()).toBe(0);
      },
    );
  });

  it("finds what a ref points at, its tag peeled, by refs_oid and refs_peeled, with refs_target gone", async () => {
    const stub = await fresh("refs-targets");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/heads/topic", old: ZERO_OID, new: A },
            { name: "refs/heads/other", old: ZERO_OID, new: B },
            // An annotated tag: the tag object C, peeled to the commit D.
            { name: "refs/tags/v1", old: ZERO_OID, new: C, peeled: D },
          ],
          pushBy(7, 11),
          1,
          true,
        );
        expect(RefsSql.branchesAt(sql, A, 5)).toEqual([
          "refs/heads/main",
          "refs/heads/topic",
        ]);
        expect(RefsSql.branchesAt(sql, A, 1)).toEqual(["refs/heads/main"]);
        expect(RefsSql.branchesAt(sql, D, 5)).toEqual([]);
        // A tag counts by what it peels to, and its own object only as itself.
        expect([
          RefsSql.isTip(sql, "refs/heads/x", D),
          RefsSql.isTip(sql, "refs/heads/x", C),
          RefsSql.isTip(sql, "refs/tags/v1", C),
          RefsSql.isTip(sql, "refs/heads/x", E),
        ]).toEqual([true, false, true, false]);
        expect(
          sql
            .exec(
              "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'refs_target'",
            )
            .toArray(),
        ).toEqual([]);
        // Each reads only through the two indexes, never the table whole.
        const plan = (q: string): string =>
          sql
            .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q, A, 5)
            .toArray()
            .map((r) => r.detail)
            .join("; ");
        const target = "(peeled = ?1 OR (peeled IS NULL AND oid = ?1))";
        for (const q of [
          `SELECT name FROM refs WHERE ${target} AND name >= 'refs/heads/' AND name < 'refs/heads0' ORDER BY name LIMIT ?2`,
          `SELECT 1 FROM refs WHERE ${target} AND ?2 > 0 LIMIT 1`,
        ]) {
          const p = plan(q);
          expect(p).toContain("refs_oid");
          expect(p).toContain("refs_peeled");
          expect(p).not.toMatch(/SCAN refs\b/);
        }
      },
    );
  });

  it("reads a page of refs from where the last ended, not from the prefix again", async () => {
    const stub = await fresh("refs-page-cost");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const name = (i: number): string =>
          "refs/heads/b" + String(i).padStart(3, "0");
        RefsSql.apply(
          sql,
          [
            "refs/tags/v1",
            ...Array.from({ length: 300 }, (_, i) => name(i)),
          ].map((ref) => ({ name: ref, old: ZERO_OID, new: A })),
          pushBy(7, 11),
          1,
          true,
        );
        const cursors: { readonly rowsRead: number }[] = [];
        const counting = new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== "exec")
              return Reflect.get(target, key, receiver) as unknown;
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          },
        });
        const page = (prefix: string, after: string): string[] =>
          RefsSql.selectMany(counting, { prefix, after, limit: 25 }).map(
            (r) => r.name,
          );
        const from = (i: number): string[] =>
          Array.from({ length: 25 }, (_, k) => name(i + k));
        expect(page("refs/heads/", "")).toEqual(from(0));
        expect(page("refs/heads/", name(249))).toEqual(from(250));
        // An `after` before the prefix starts at the prefix; past it, nothing is left.
        expect(page("refs/heads/", "refs/a")).toEqual(from(0));
        expect(page("refs/heads/", "refs/tags/v0")).toEqual([]);
        const down = (after: string): string[] =>
          RefsSql.selectMany(counting, {
            prefix: "refs/heads/",
            after,
            descending: true,
            limit: 25,
          }).map((r) => r.name);
        expect(down("")).toEqual(from(275).toReversed());
        expect(down(name(50))).toEqual(from(25).toReversed());
        // Past the prefix, it starts at the prefix's last name, never at a tag.
        expect(down("refs/tags/v2")).toEqual(from(275).toReversed());
        for (const c of cursors) expect(c.rowsRead).toBeLessThanOrEqual(27);
      },
    );
  });

  it("streams the whole log as the acceptance interface's array, past a page, naming agents as their seals did", async () => {
    const stub = await fresh("refs-log-stream");
    const updates = 2_345;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        let old = ZERO_OID;
        for (let i = 0; i < updates; i++) {
          const next = (i + 1).toString(16).padStart(40, "0");
          // An acceptance agent (owned by the org, id 1), a person, and no one, in turn.
          const write: Refs.Write =
            i % 3 === 0
              ? pushBy(1_100_000_000_000, 1, "acceptance/writer")
              : i % 3 === 1
                ? pushBy(11, null, "u11")
                : { ...pushBy(11, null), act: Acts.nobody };
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old, new: next }],
            write,
            i + 1,
            true,
          );
          old = next;
        }
      },
    );
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    expect(res.status).toBe(200);
    const log = await res.json<Refs.AcceptanceLogEntry[]>();
    expect(log).toHaveLength(updates);
    expect(log[0]).toEqual({
      agent: "writer",
      ref: "refs/heads/main",
      old: ZERO_OID,
      new: "1".padStart(40, "0"),
    });
    expect(log[1]?.agent).toBe("u11");
    expect(log[2]?.agent).toBe("");
    expect(log.at(-1)?.new).toBe(updates.toString(16).padStart(40, "0"));
    for (let i = 1; i < log.length; i++)
      expect(log[i]?.old).toBe(log[i - 1]?.new);

    // Only the acceptance interface reads it so.
    const person = await stub.fetch("https://repo/log?format=acceptance", {
      headers: await owner(),
    });
    expect(person.status).toBe(403);
  });

  it("names the acceptance holder's agents bare, as the org's", async () => {
    const stub = await fresh("refs-log-holder");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(1_100_000_000_001, 2, "acceptance-agents/w"),
          1,
          true,
        );
      },
    );
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    const log = await res.json<Refs.AcceptanceLogEntry[]>();
    expect(log.map((e) => e.agent)).toEqual(["w"]);
  });

  it("streams an empty log as an empty array", async () => {
    const stub = await fresh("refs-log-empty");
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await stub.fetch("https://repo/log?format=acceptance", {
      headers: { authorization: "Bearer " + acceptance },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("[]");
  });

  it("logs every update in order with its agent, for api's acceptance seal only", async () => {
    const stub = await fresh("refs-log");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(7, 11),
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          pushBy(8, null),
          2,
          true,
        );
      },
    );
    const seal = (purpose: string) =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      });
    const ok = await stub.fetch("https://repo/log?after=0&limit=1", {
      headers: { authorization: "Bearer " + (await seal("acceptance")) },
    });
    expect(ok.status).toBe(200);
    const page = await ok.json<LogPage>();
    expect(page.items).toEqual([
      expect.objectContaining({
        ref: "refs/heads/main",
        new: A,
        by: { accountId: 7, ownerId: 11 },
        kind: "agent",
        reason: "push",
        chain: [11],
      }),
    ]);
    const rest = await stub.fetch(
      "https://repo/log?after=" + String(page.next),
      {
        headers: { authorization: "Bearer " + (await seal("acceptance")) },
      },
    );
    const second = await rest.json<LogPage>();
    expect(second.items).toEqual([
      expect.objectContaining({
        new: B,
        by: { accountId: 8, ownerId: null },
        kind: "user",
        chain: [],
      }),
    ]);
    expect(second.next).toBeNull();
    const wrong = await stub.fetch("https://repo/log", {
      headers: { authorization: "Bearer " + (await seal("transfer")) },
    });
    // The right issuer's claims for another purpose: the route's row doesn't name them.
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ type: "unauthenticated" });
  });

  it("pages newest first before `before` for anyone who can read; a stranger to a private one finds nothing", async () => {
    const open = await fresh("refs-history", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(7, 11),
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B, forced: false }],
          pushBy(7, 11),
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: B, new: C, forced: false }],
          pushBy(7, 11),
          3,
          true,
        );
      },
    );
    const first = await open.fetch("https://repo/log?limit=2");
    expect(first.status).toBe(200);
    const newest = await first.json<LogPage>();
    expect(newest.items.map((u) => u.new)).toEqual([C, B]);
    const older = await (
      await open.fetch("https://repo/log?limit=2&before=" + String(newest.next))
    ).json<LogPage>();
    expect(older.items.map((u) => u.new)).toEqual([A]);
    expect(older.next).toBeNull();
    // From a moment: what was logged before it, and nothing at it or after.
    const until = async (q: string): Promise<(string | null)[]> =>
      (
        await (
          await open.fetch("https://repo/log?limit=2&until=" + q)
        ).json<LogPage>()
      ).items.map((u) => u.new);
    expect(await until("3")).toEqual([B, A]);
    expect(await until("4")).toEqual([C, B]);
    expect(await until("3&ref=refs/heads/main&work=true")).toEqual([B, A]);
    expect(await until("1")).toEqual([]);
    for (const bad of ["limit=1001", "until=3&before=2", "until=3&after=0"])
      expect((await open.fetch("https://repo/log?" + bad)).status).toBe(400);
    const closed = await fresh("refs-private");
    expect((await closed.fetch("https://repo/log")).status).toBe(404);
  });

  it("keeps the log to one account's moves, one kind of move, or a time, a window of it at a time", async () => {
    const open = await fresh("refs-log-filtered", "public");
    const tip = (i: number): string => i.toString(16).padStart(40, "0");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const push = (
          i: number,
          who: number,
          forced: boolean,
          at: number,
          ref = "refs/heads/main",
          old = tip(i),
          next = tip(i + 1),
        ): void => {
          RefsSql.apply(
            state.storage.sql,
            [{ name: ref, old, new: next, forced }],
            pushBy(who, 11),
            at,
            true,
          );
        };
        push(0, 7, false, 10, "refs/heads/main", ZERO_OID, tip(1));
        push(1, 8, false, 20);
        push(2, 7, true, 30);
        push(0, 8, false, 40, "refs/heads/topic", ZERO_OID, tip(9));
        push(0, 7, false, 50, "refs/heads/topic", tip(9), ZERO_OID);
      },
    );
    const asked = async (q: string): Promise<LogPage> => {
      const res = await open.fetch("https://repo/log?limit=30" + q);
      expect(res.status).toBe(200);
      return await res.json<LogPage>();
    };
    const seqs = async (q: string): Promise<number[]> =>
      (await asked(q)).items.map((u) => u.seq);
    expect(await seqs("&actor=7")).toEqual([5, 3, 1]);
    expect(await seqs("&actor=8&ref=refs/heads/main")).toEqual([2]);
    expect(await seqs("&move=branch_creation")).toEqual([4, 1]);
    expect(await seqs("&move=branch_deletion")).toEqual([5]);
    expect(await seqs("&move=force_push")).toEqual([3]);
    expect(await seqs("&move=push")).toEqual([2]);
    expect(await seqs("&since=30")).toEqual([5, 4, 3]);
    expect(await seqs("&since=30&actor=7&move=force_push")).toEqual([3]);
    expect((await asked("&since=30")).next).toBeNull();
    const first = await (
      await open.fetch("https://repo/log?limit=2&actor=7")
    ).json<LogPage>();
    expect(first.items.map((u) => u.seq)).toEqual([5, 3]);
    expect(await seqs("&actor=7&before=" + String(first.next))).toEqual([1]);
    expect((await open.fetch("https://repo/log?move=sideways")).status).toBe(
      400,
    );
    expect((await open.fetch("https://repo/log?after=0&actor=7")).status).toBe(
      400,
    );

    // More of somebody else's than a page looks through: an empty page that goes on, then the rest.
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100) " +
            "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at, reason) " +
            "SELECT 'refs/heads/main', ?1, ?2, 9, 11, act, 60, 'push' FROM n, (SELECT act FROM ref_log WHERE seq = 1)",
          A,
          B,
        );
      },
    );
    const empty = await asked("&actor=7");
    expect(empty.items).toEqual([]);
    expect(empty.next).not.toBeNull();
    expect(await seqs("&actor=7&before=" + String(empty.next))).toEqual([
      5, 3, 1,
    ]);
    // A page by its number can't count past where it looks, so it's refused rather than empty.
    expect((await open.fetch("https://repo/log?actor=7&skip=30")).status).toBe(
      422,
    );
  });

  it("reads one more row of the log for each it skips, and says which tips are still kept", async () => {
    const stub = await fresh("refs-log-skips", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const tip = (i: number): string => i.toString(16).padStart(40, "0");
        for (let i = 0; i < 30; i++)
          RefsSql.apply(
            state.storage.sql,
            [
              {
                name: "refs/heads/main",
                old: tip(i),
                new: tip(i + 1),
                forced: true,
              },
            ],
            pushBy(7, 11),
            i + 1,
            true,
          );
      },
    );
    const log = (skip: number): Promise<Repo.RefUpdate[]> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) =>
          RefsSql.selectLog(state.storage.sql, {
            before: null,
            limit: 2,
            skip,
          }),
      );
    const first = await rowsOf(stub, () => log(0));
    const deep = await rowsOf(stub, () => log(20));
    expect(deep.read).toBe(first.read + 20);
    // Every update after the first replaced a tip, kept still; the first made the branch.
    expect((await log(28)).map((u) => u.kept)).toEqual([true, false]);
  });

  it("says in the log which pull request of the parent let a push in, and nothing of it for any other", async () => {
    const stub = await fresh("refs-log-through", "public");
    const log = await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const own = pushBy(7, 11);
        const through = { repoId: 42, number: 12 };
        const push = (old: string, next: string, by: typeof own): void => {
          RefsSql.apply(
            state.storage.sql,
            [{ name: "refs/heads/topic", old, new: next }],
            by,
            1,
            true,
          );
        };
        push(ZERO_OID, A, own);
        push(A, B, {
          ...own,
          act: {
            ...own.act,
            credential: { ...own.act.credential, through },
          },
        });
        return RefsSql.selectLog(state.storage.sql, { before: null, limit: 9 });
      },
    );
    expect(log.map((u) => [u.new, u.through])).toEqual([
      [B, { repoId: 42, number: 12 }],
      [A, undefined],
    ]);
  });

  it("lists refs under a prefix by name, page by page, and counts branches and tags", async () => {
    const open = await fresh("refs-list", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/heads/topic", old: ZERO_OID, new: B },
            { name: "refs/heads/topic2", old: ZERO_OID, new: B },
            { name: "refs/tags/v1", old: ZERO_OID, new: C, peeled: A },
          ],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const first = await (
      await open.fetch("https://repo/refs?prefix=refs/heads/&limit=2")
    ).json<RefPage>();
    expect(first.items.map((r) => r.name)).toEqual([
      "refs/heads/main",
      "refs/heads/topic",
    ]);
    const second = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&after=" +
          String(first.next),
      )
    ).json<RefPage>();
    expect(second.items.map((r) => r.name)).toEqual(["refs/heads/topic2"]);
    expect(second.next).toBeNull();
    // Descending, as GitHub's tags list: the page's lowest name continues it.
    const down = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&order=desc",
      )
    ).json<RefPage>();
    expect(down.items.map((r) => r.name)).toEqual([
      "refs/heads/topic2",
      "refs/heads/topic",
    ]);
    const rest = await (
      await open.fetch(
        "https://repo/refs?prefix=refs/heads/&limit=2&order=desc&after=" +
          String(down.next),
      )
    ).json<RefPage>();
    expect(rest.items.map((r) => r.name)).toEqual(["refs/heads/main"]);
    expect(rest.next).toBeNull();
    const tags = await (
      await open.fetch("https://repo/refs?prefix=refs/tags/")
    ).json<RefPage>();
    expect(tags.items).toEqual([{ name: "refs/tags/v1", oid: C, peeled: A }]);
    const counts = await (
      await open.fetch("https://repo/refs/counts")
    ).json<Refs.Counts>();
    expect(counts).toEqual({ branches: 3, tags: 1 });
    expect((await open.fetch("https://repo/refs/nope")).status).toBe(404);
  });

  it("keeps the refs whose name past the prefix holds the words, ignoring case, paged either way and counted", async () => {
    const open = await fresh("refs-contains", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/Fix-typo", old: ZERO_OID, new: A },
            { name: "refs/heads/fix-login", old: ZERO_OID, new: B },
            { name: "refs/heads/hotfix", old: ZERO_OID, new: B },
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/tags/fix-1", old: ZERO_OID, new: C, peeled: A },
          ],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const page = async (q: string): Promise<RefPage & { total?: number }> =>
      await (
        await open.fetch("https://repo/refs?prefix=refs/heads/" + q)
      ).json();
    const first = await page("&contains=FIX&limit=2&count=1");
    expect(first.items.map((r) => r.name)).toEqual([
      "refs/heads/Fix-typo",
      "refs/heads/fix-login",
    ]);
    // Of the branches only: the tag holding it isn't under the prefix.
    expect(first.total).toBe(3);
    const rest = await page(
      "&contains=FIX&limit=2&after=" + String(first.next),
    );
    expect(rest.items.map((r) => r.name)).toEqual(["refs/heads/hotfix"]);
    expect(rest.next).toBeNull();
    expect("total" in rest).toBe(false);
    const down = await page("&contains=fix&order=desc&limit=2");
    expect(down.items.map((r) => r.name)).toEqual([
      "refs/heads/hotfix",
      "refs/heads/fix-login",
    ]);
    const below = await page(
      "&contains=fix&order=desc&limit=2&after=" + String(down.next),
    );
    expect(below.items.map((r) => r.name)).toEqual(["refs/heads/Fix-typo"]);
    // The prefix itself isn't searched: "heads" is in every name, past it in none.
    expect((await page("&contains=heads&count=1")).total).toBe(0);
    expect((await page("&count=1")).total).toBe(4);
  });

  it("says which branches and tags a path starts with, whole segments only", async () => {
    const open = await fresh("refs-leads", "public");
    await runInDurableObject(
      open,
      (_instance: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [
            { name: "refs/heads/docs/folding", old: ZERO_OID, new: A },
            { name: "refs/heads/docs/fold", old: ZERO_OID, new: B },
            { name: "refs/tags/docs", old: ZERO_OID, new: C },
          ],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const leads = async (path: string): Promise<string[]> =>
      (
        await (
          await open.fetch(
            "https://repo/refs?leads=" + encodeURIComponent(path),
          )
        ).json<RefPage>()
      ).items.map((r) => r.name);
    expect(await leads("docs/folding/src/a.ts")).toEqual([
      "refs/heads/docs/folding",
      "refs/tags/docs",
    ]);
    expect(await leads("refs/heads/docs/fold/a.ts")).toEqual([
      "refs/heads/docs/fold",
    ]);
    expect(await leads("main/a.ts")).toEqual([]);
    // Longer than any ref may be: no more names than that are looked for.
    expect(await leads("docs/" + "x/".repeat(4000))).toEqual([
      "refs/tags/docs",
    ]);
  });

  it("keeps what a deletion or a force push replaced, never a fast-forward or the queue's refs, and arms one expiry", async () => {
    const stub = await fresh("refs-kept", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [
            { name: "refs/heads/main", old: ZERO_OID, new: A },
            { name: "refs/tags/v1", old: ZERO_OID, new: C, peeled: A },
            {
              name: "refs/heads/gh-readonly-queue/main/pr-1",
              old: ZERO_OID,
              new: A,
            },
          ],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B, forced: false }],
          by,
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: B, new: C }],
          by,
          3,
          true,
        );
        RefsSql.apply(
          sql,
          [
            { name: "refs/tags/v1", old: C, new: ZERO_OID },
            {
              name: "refs/heads/gh-readonly-queue/main/pr-1",
              old: A,
              new: ZERO_OID,
            },
          ],
          by,
          4,
          true,
        );
        const kept = sql
          .exec<{ ref: string; oid: string; peeled: string | null }>(
            "SELECT ref, oid, peeled FROM kept_tips ORDER BY seq",
          )
          .toArray();
        expect(kept).toEqual([
          { ref: "refs/heads/main", oid: B, peeled: null },
          { ref: "refs/tags/v1", oid: C, peeled: A },
        ]);
        const queued = sql
          .exec<{ n: number; scheduled: number }>(
            "SELECT COUNT(*) AS n, MIN(scheduled) AS scheduled FROM actor_queue WHERE type = 'refs/expire-kept'",
          )
          .one();
        expect(queued).toEqual({ n: 1, scheduled: 3 + RESTORE_WINDOW_MS });
      },
    );
    // What was taken back is listed only for who can write, on a public repository too.
    expect((await stub.fetch("https://repo/refs/kept")).status).toBe(401);
    expect((await stub.fetch("https://repo/refs/kept?deleted=1")).status).toBe(
      401,
    );
    const headers = await owner();
    const all = await (
      await stub.fetch("https://repo/refs/kept", { headers })
    ).json<KeptPage>();
    expect(all.items.map((k) => [k.ref, k.oid, k.reason])).toEqual([
      ["refs/tags/v1", C, "deletion"],
      ["refs/heads/main", B, "force_push"],
    ]);
    expect(all.items[0]?.expiresAt).toBe(4 + RESTORE_WINDOW_MS);
    const main = await (
      await stub.fetch("https://repo/refs/kept?ref=refs/heads/main", {
        headers,
      })
    ).json<KeptPage>();
    expect(main.items.map((k) => k.oid)).toEqual([B]);
    const deleted = await (
      await stub.fetch("https://repo/refs/kept?deleted=1", { headers })
    ).json<KeptPage>();
    expect(deleted.items.map((k) => k.ref)).toEqual(["refs/tags/v1"]);
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/main", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items.map((u) => [u.new, u.kept])).toEqual([
      [C, true],
      [B, false],
      [A, false],
    ]);
  });

  it("leaves what was taken back out of the log for who can't write, removed or not, and nothing that's still shown", async () => {
    const stub = await fresh("refs-log-withheld", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const move = (
          name: string,
          old: string,
          to: string,
          at: number,
          forced: boolean,
        ): void => {
          RefsSql.apply(sql, [{ name, old, new: to, forced }], by, at, true);
        };
        // A secret pushed (B), built on (C), then both forced away: A stays shown, as v's target.
        move("refs/heads/main", ZERO_OID, A, 1, false);
        move("refs/heads/main", A, B, 2, false);
        move("refs/heads/main", B, C, 3, false);
        move("refs/heads/main", C, D, 4, true);
        move("refs/heads/v", ZERO_OID, A, 5, false);
        move("refs/heads/gone", ZERO_OID, E, 6, false);
        move("refs/heads/gone", E, ZERO_OID, 7, true);
      },
    );
    const headers = await owner();
    const log = async (
      init: RequestInit,
    ): Promise<readonly (readonly [string | null, string | null, boolean])[]> =>
      (
        await (
          await stub.fetch("https://repo/log?after=0", init)
        ).json<LogPage>()
      ).items.map((u) => [u.old, u.new, u.kept]);
    const whole = [
      [ZERO_OID, A, false],
      [A, B, false],
      [B, C, false],
      [C, D, true],
      [ZERO_OID, A, false],
      [ZERO_OID, E, false],
      [E, ZERO_OID, true],
    ];
    const without = [
      [ZERO_OID, A, false],
      [A, null, false],
      [null, null, false],
      [null, D, false],
      [ZERO_OID, A, false],
      [ZERO_OID, null, false],
      [null, ZERO_OID, false],
    ];
    expect(await log({ headers })).toEqual(whole);
    expect(await log({})).toEqual(without);
    // Removed for good: still left out, though nothing is kept to tell by.
    await stub.fetch("https://repo/refs/kept", { method: "DELETE", headers });
    await runInDurableObject(stub, (instance: RepoDomain) => instance.alarm());
    expect(await log({})).toEqual(without);
    expect(await log({ headers })).toEqual(
      whole.map(([old, to]) => [old, to, false]),
    );
  });

  it("titles an update with its commit's first line, hides it with the id, and forgets every one when a tip is removed for good", async () => {
    const stub = await fresh("refs-log-titled", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const move = (
          old: string,
          to: string,
          at: number,
          forced: boolean,
          title?: string,
        ): void => {
          const name = "refs/heads/main";
          RefsSql.apply(
            sql,
            [{ name, old, new: to, forced, title }],
            by,
            at,
            true,
          );
        };
        move(ZERO_OID, A, 1, false, "Show the tides");
        move(A, B, 2, false, "Add the key");
        move(B, C, 3, true, "Show the tides by day");
        // More than one page of the log, with nothing known to call them.
        for (let i = 0; i < 300; i++) {
          move(C, D, 4, false);
          move(D, C, 5, false);
        }
      },
    );
    const headers = await owner();
    const titles = async (
      init: RequestInit,
    ): Promise<readonly (string | undefined)[]> =>
      (
        await (
          await stub.fetch("https://repo/log?after=0&limit=4", init)
        ).json<LogPage>()
      ).items.map((u) => u.title);
    expect(await titles({ headers })).toEqual([
      "Show the tides",
      "Add the key",
      "Show the tides by day",
      undefined,
    ]);
    expect(await titles({}), "B was taken back").toEqual([
      undefined,
      undefined,
      "Show the tides by day",
      undefined,
    ]);
    const kept = await (
      await stub.fetch("https://repo/refs/kept", { headers })
    ).json<KeptPage>();
    await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq ?? 0)}`,
      { method: "DELETE", headers },
    );
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [
            {
              name: "refs/heads/main",
              old: C,
              new: E,
              forced: false,
              title: "Since then",
            },
          ],
          pushBy(7, 11),
          6,
          true,
        );
        for (let i = 0; i < 4; i++) await instance.alarm();
        expect(
          sql
            .exec<{ title: string }>(
              "SELECT title FROM ref_log WHERE title IS NOT NULL",
            )
            .toArray(),
        ).toEqual([{ title: "Since then" }]);
      },
    );
  });

  it("forgets what pushes were titled when every kept tip is removed for good", async () => {
    const stub = await fresh("refs-kept-titles", "public");
    const now = Date.now();
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const move = (old: string, to: string, at: number): void => {
          const title = "Add the key";
          RefsSql.apply(
            sql,
            [{ name: "refs/heads/main", old, new: to, title }],
            pushBy(7, 11),
            at,
            true,
          );
        };
        move(ZERO_OID, A, now - 3);
        move(A, B, now - 2);
      },
    );
    const removed = await stub.fetch("https://repo/refs/kept", {
      method: "DELETE",
      headers: await owner(),
    });
    expect(await removed.json()).toEqual({ removed: 1 });
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        await instance.alarm();
        expect(
          state.storage.sql
            .exec("SELECT count(*) AS n, count(title) AS titled FROM ref_log")
            .one(),
        ).toEqual({ n: 2, titled: 0 });
      },
    );
  });

  it("clears a full page of titled pushes within the rows it declares", async () => {
    const stub = await fresh("refs-clear-rows", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (let i = 0; i < 500; i++)
          RefsSql.apply(
            sql,
            [
              {
                name: "refs/heads/main",
                old: i === 0 ? ZERO_OID : i % 2 === 0 ? B : A,
                new: i % 2 === 0 ? A : B,
                forced: false,
                title: "A tide " + String(i),
              },
            ],
            pushBy(7, 11),
            i,
            true,
          );
        sql.exec("DELETE FROM actor_queue");
        RefsActor.clearTitles(sql);
      },
    );
    const used = await rowsOf(stub, () =>
      runInDurableObject(stub, async (instance: RepoDomain) => {
        await instance.alarm();
      }),
    );
    const { rows } = RefsActor.policies["refs/clear-titles"];
    expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
  });

  it("removes a kept tip for good, named whole, or every one, by the repository's administrator, a root until what only it reached is listed", async () => {
    const stub = await fresh("refs-kept-remove", "public", 771);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const main = "refs/heads/main";
        const move = (old: string, to: string, at: number): void => {
          RefsSql.apply(sql, [{ name: main, old, new: to }], by, at, true);
        };
        move(ZERO_OID, A, 1);
        move(A, B, 2);
        move(B, C, 3);
        move(C, D, 4);
      },
    );
    const headers = await owner();
    const list = async (): Promise<readonly Refs.KeptVal[]> =>
      (
        await (
          await stub.fetch("https://repo/refs/kept", { headers })
        ).json<KeptPage>()
      ).items;
    const remove = (
      path: string,
      by: Record<string, string> = headers,
    ): Promise<Response> =>
      stub.fetch("https://repo/refs/kept" + path, {
        method: "DELETE",
        headers: by,
      });
    const reclaim = (): Promise<{ due: number | undefined; kept: string[] }> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => ({
          due: PacksSql.selectWork(state.storage.sql, "reclaim"),
          kept: state.storage.sql
            .exec<{ oid: string }>("SELECT oid FROM kept_tips ORDER BY seq")
            .toArray()
            .map((k) => k.oid),
        }),
      );
    const [ofC, ofB, ofA] = await list();
    if (ofA === undefined || ofB === undefined || ofC === undefined)
      throw new Error("three kept tips");
    expect([ofA.oid, ofB.oid, ofC.oid]).toEqual([A, B, C]);
    const named = (k: Refs.KeptVal): string =>
      `/${String(k.seq)}?name=${encodeURIComponent(keptName(k))}`;

    expect((await remove(named(ofB), {})).status).toBe(401);
    expect((await remove("", {})).status).toBe(401);
    // Someone who can't write here isn't told kept tips exist (404); a writer who doesn't administer
    // the repository is refused (403). Nothing is removed either way (the list is checked below).
    const stranger = await signedIn(12);
    expect((await remove(named(ofB), stranger)).status).toBe(404);
    expect((await remove("", stranger)).status).toBe(404);
    await withWriter(771, "refs-kept-remove", 13);
    const writer = await signedIn(13);
    expect((await remove(named(ofB), writer)).status).toBe(403);
    expect((await remove("", writer)).status).toBe(403);
    // Another tip's name on this seq: nothing is removed on a mix-up.
    expect(
      (
        await remove(
          `/${String(ofB.seq)}?name=${encodeURIComponent(keptName(ofA))}`,
        )
      ).status,
    ).toBe(404);
    expect((await remove("/999")).status).toBe(404);
    expect((await reclaim()).kept).toEqual([A, B, C]);

    const asked = Date.now();
    const gone = await remove(named(ofB));
    expect([gone.status, await gone.json()]).toEqual([202, { removed: 1 }]);
    const after = await reclaim();
    expect(after.kept).toEqual([A, C]);
    expect(after.due).toBeGreaterThanOrEqual(asked);
    expect(after.due).toBeLessThanOrEqual(Date.now());
    expect((await list()).map((k) => k.oid)).toEqual([C, A]);
    expect((await remove(named(ofB))).status, "gone already").toBe(404);
    const back = await stub.fetch(
      `https://repo/refs/kept/${String(ofB.seq)}/restore`,
      { method: "POST", headers, body: "{}" },
    );
    expect(back.status, "and not restored").toBe(404);

    const all = await remove("");
    expect([all.status, await all.json()]).toEqual([202, { removed: 2 }]);
    await runInDurableObject(stub, (instance: RepoDomain) => instance.alarm());
    expect((await reclaim()).kept).toEqual([]);
    expect((await remove("")).status, "nothing left to take").toBe(202);

    // Who did it, when and to which ref stays, for who can write; what the tips were doesn't.
    const removed = "https://repo/refs/kept/removed";
    expect((await stub.fetch(removed)).status).toBe(401);
    const trail = await (await stub.fetch(removed, { headers })).text();
    const { items } = JSON.parse(trail) as Repo.Page<Refs.KeptRemoval>;
    const by = { accountId: 11, ownerId: null };
    expect(items).toEqual([
      { id: 2, ref: null, replacedAt: null, removed: 2, by, at: items[0]?.at },
      {
        id: 1,
        ref: "refs/heads/main",
        replacedAt: ofB.at,
        removed: 1,
        by,
        at: items[1]?.at,
      },
    ]);
    expect(items[1]?.at).toBeGreaterThanOrEqual(asked);
    for (const oid of [A, B, C]) expect(trail).not.toContain(oid);
  });

  it("takes every kept tip when asked for all, more than a pass's page", async () => {
    const stub = await fresh("refs-kept-remove-many", "public");
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      const { sql } = context;
      const at = Date.now() - 1000;
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1201) " +
          "INSERT INTO kept_tips (seq, ref, oid, peeled, at) SELECT i, 'refs/heads/b' || i, ?, NULL, ? FROM n",
        A,
        at,
      );
      const left = (): number =>
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
      expect(RefsSql.askExpireKept(sql, Date.now(), null, Date.now())).toBe(
        1201,
      );
      const passes: number[] = [];
      for (let i = 0; i < 4 && left() > 0; i++) {
        passes.push(RefsSql.expireKept(sql, Date.now()).expired);
      }
      expect([left(), passes]).toEqual([0, [500, 500, 201]]);
    });
  });

  it("forgets kept tips past the window, a page at a time, and disarms when none are left", async () => {
    const stub = await fresh("refs-kept-expiry");
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        const now = Date.now();
        const old = now - RESTORE_WINDOW_MS - 1;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/a", old: ZERO_OID, new: A }],
          by,
          old,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/a", old: A, new: ZERO_OID }],
          by,
          old,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/b", old: ZERO_OID, new: B }],
          by,
          now,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/b", old: B, new: ZERO_OID }],
          by,
          now,
          true,
        );
        sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
        await instance.alarm();
        expect(
          sql.exec<{ ref: string }>("SELECT ref FROM kept_tips").toArray(),
        ).toEqual([{ ref: "refs/heads/b" }]);
        const next = sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'refs/expire-kept'",
          )
          .toArray();
        expect(next).toEqual([{ scheduled: now + RESTORE_WINDOW_MS }]);
        // Run twice, as at-least-once may: the same end. Time moves for the mark as for the
        // message: one the mark isn't due for is a stale repeat, and does nothing.
        sql.exec("UPDATE kept_tips SET at = ?", old);
        sql.exec("UPDATE kept_expiry SET due = 0");
        sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
        await instance.alarm();
        expect(sql.exec("SELECT 1 FROM kept_tips").toArray()).toEqual([]);
        expect(sql.exec("SELECT 1 FROM kept_expiry").toArray()).toEqual([]);
        expect(
          sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'refs/expire-kept'")
            .toArray(),
        ).toEqual([]);
      },
    );
  });

  it("restores a kept tip as a push of it would: to its ref, or a new one, keeping what it replaces", async () => {
    const stub = await fresh("refs-restore", "public");
    const engineCalls: EngineCall[] = [];
    await runInDurableObject(
      stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        // The default branch's restore is judged by the push hooks: the engine reads its changes.
        instance.ports = {
          ...instance.portsOf(reads(env.directory)),
          engine: engineHooks(engineCalls),
        };
        // Construction built the context with the Worker's ports: the next call builds it anew.
        instance.context = undefined;
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: ZERO_OID, new: B }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: B, new: ZERO_OID }],
          by,
          2,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: C }],
          by,
          3,
          true,
        );
      },
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept", { headers: await owner() })
    ).json<KeptPage>();
    const [force, deletion] = kept.items;
    expect(force?.reason).toBe("force_push");
    expect(deletion?.reason).toBe("deletion");
    const restore = async (
      seq: number | undefined,
      body: unknown,
      headers: Record<string, string>,
    ): Promise<Response> =>
      stub.fetch(`https://repo/refs/kept/${String(seq)}/restore`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    // Anonymous readers never restore.
    expect((await restore(deletion?.seq, {}, {})).status).toBe(401);
    const back = await restore(deletion?.seq, {}, await owner());
    expect(back.status).toBe(200);
    expect(await back.json()).toEqual({ ref: "refs/heads/topic", oid: B });
    // To a ref that exists (not its own): refused, nothing moved.
    const taken = await restore(
      force?.seq,
      { ref: "refs/heads/topic" },
      await owner(),
    );
    expect(taken.status).toBe(422);
    const copy = await restore(
      force?.seq,
      { ref: "refs/heads/rescued" },
      await owner(),
    );
    expect(await copy.json()).toEqual({ ref: "refs/heads/rescued", oid: A });
    expect(
      (await restore(force?.seq, { ref: "refs/heads/a..b" }, await owner()))
        .status,
    ).toBe(422);
    expect((await restore(999, {}, await owner())).status).toBe(404);
    // Whether the name is taken is for writers to know.
    expect((await restore(force?.seq, { absent: true }, {})).status).toBe(401);
    // Asked for only while the ref is gone: it's there again, so it stays where it is.
    const madeAgain = await restore(
      force?.seq,
      { absent: true },
      await owner(),
    );
    expect(madeAgain.status).toBe(409);
    expect((await madeAgain.json<{ message: string }>()).message).toContain(
      "refs/heads/main exists again",
    );
    // Over its own ref: a force, so C is kept in turn and the restore is undone the same way.
    const undo = await restore(force?.seq, {}, await owner());
    expect(await undo.json()).toEqual({ ref: "refs/heads/main", oid: A });
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/main&limit=1", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items[0]).toMatchObject({
      old: C,
      new: A,
      reason: "restore",
      by: { accountId: 11, ownerId: null },
      kind: "user",
      kept: true,
    });
    const again = await (
      await stub.fetch("https://repo/refs/kept?ref=refs/heads/main&limit=1", {
        headers: await owner(),
      })
    ).json<KeptPage>();
    expect(again.items[0]).toMatchObject({ oid: C, reason: "restore" });
    // Each restore is a push of the tip as far as the feed, webhooks and CI are concerned.
    const pushed = await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string; actorId: number | null }>(
            "SELECT payload, actor_id AS actorId FROM repo_events WHERE type = 'refs.pushed' ORDER BY seq",
          )
          .toArray()
          .map((e) => ({
            actorId: e.actorId,
            ...(JSON.parse(e.payload) as object),
          })),
    );
    expect(pushed).toMatchObject([
      {
        actorId: 11,
        ref: "refs/heads/topic",
        old: ZERO_OID,
        new: B,
        forced: false,
        reason: "restore",
        restored: deletion?.seq,
      },
      {
        actorId: 11,
        ref: "refs/heads/rescued",
        old: ZERO_OID,
        new: A,
        forced: false,
        reason: "restore",
      },
      {
        actorId: 11,
        ref: "refs/heads/main",
        old: C,
        new: A,
        forced: true,
        reason: "restore",
        restored: force?.seq,
      },
    ]);
  });

  it("deletes a ref as a push of its deletion would: kept, attributed, refused on the default branch, a missing ref and protection", async () => {
    const stub = await fresh("refs-delete", "public");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        for (const [name, oid] of [
          ["refs/heads/main", A],
          ["refs/heads/topic", B],
          ["refs/heads/guarded", C],
        ] as const)
          RefsSql.apply(sql, [{ name, old: ZERO_OID, new: oid }], by, 1, true);
        Rules.put(sql, "guarded", { ...MIGRATED, reviews: null }, 11, 1);
      },
    );
    const remove = async (
      ref: string,
      headers: Record<string, string>,
    ): Promise<Response> =>
      stub.fetch(`https://repo/refs?ref=${encodeURIComponent(ref)}`, {
        method: "DELETE",
        headers,
      });
    // Anonymous readers never delete.
    expect((await remove("refs/heads/topic", {})).status).toBe(401);
    const gone = await remove("refs/heads/topic", await owner());
    expect(gone.status).toBe(200);
    const answer = await gone.json<{
      ref: string;
      oid: string;
      kept: number;
    }>();
    expect(answer).toMatchObject({ ref: "refs/heads/topic", oid: B });
    const missing = await remove("refs/heads/topic", await owner());
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      message: "Reference does not exist",
    });
    expect((await remove("refs/heads/a..b", await owner())).status).toBe(422);
    expect((await remove("refs/heads/main", await owner())).status).toBe(422);
    // Protection's allow_deletions off: refused as the push would be, in GitHub's words.
    const guarded = await remove("refs/heads/guarded", await owner());
    expect(guarded.status).toBe(422);
    expect((await guarded.json<{ message: string }>()).message).toMatch(
      /^Cannot delete this protected branch: /,
    );
    // Only a branch or a tag: another ref doesn't exist to this route.
    expect((await remove("refs/notes/commits", await owner())).status).toBe(
      422,
    );
    const log = await (
      await stub.fetch("https://repo/log?ref=refs/heads/topic&limit=1", {
        headers: await owner(),
      })
    ).json<LogPage>();
    expect(log.items[0]).toMatchObject({
      old: B,
      new: ZERO_OID,
      reason: "push",
      by: { accountId: 11, ownerId: null },
      kept: true,
    });
    // Its seq under another ref's name isn't it: 404, as main answered.
    const misnamed = await stub.fetch(
      `https://repo/refs/kept/${String(answer.kept)}/restore`,
      {
        method: "POST",
        headers: await owner(),
        body: JSON.stringify({
          name:
            "refs/archive/heads/other/20990101T000000Z-" + String(answer.kept),
        }),
      },
    );
    expect(misnamed.status).toBe(404);
    // Kept, so a restore undoes it.
    const back = await stub.fetch(
      `https://repo/refs/kept/${String(answer.kept)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(await back.json()).toEqual({ ref: "refs/heads/topic", oid: B });
  });

  it("judges a deletion and a restore by the push hooks, as git's push of them", async () => {
    const stub = await fresh("refs-hooks", "public");
    const engineCalls: EngineCall[] = [];
    const asked: string[] = [];
    // A hook on every ref that refuses whatever it's asked.
    const leaf: HooksService = {
      fetch: async (url) => {
        asked.push(new URL(url).pathname);
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              ran: true,
              ms: 1,
              result: ["refs/heads/topic", "refs/heads/old"].map((ref) => ({
                ref,
                verdict: { refuse: "frozen", by: "freeze" },
                runs: [
                  { hook: "freeze", outcome: "refuse", message: null, ms: 1 },
                ],
                logs: [],
              })),
            },
          ],
        };
      },
    };
    await runInDurableObject(
      stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        instance.ports = {
          ...instance.portsOf(reads(env.directory)),
          engine: engineHooks(engineCalls),
          hooks: leaf,
        };
        // Construction built the context with the Worker's ports: the next call builds it anew.
        instance.context = undefined;
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/topic", old: ZERO_OID, new: B }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/old", old: ZERO_OID, new: C }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/old", old: C, new: ZERO_OID }],
          by,
          2,
          true,
        );
        PushHooksSql.writeMods(
          sql,
          {
            ref: "refs/heads/main",
            mods: [
              {
                file: "triage.ts",
                bundle: E,
                permissions: null,
                hooks: [
                  {
                    name: "triage/freeze",
                    event: "pre-receive",
                    ref: null,
                    // No path filter: every update to any ref, a deletion's too.
                    paths: null,
                    content: false,
                    partial: false,
                    work: false,
                    catches: false,
                    from: null,
                  },
                ],
                code: "export default 1;",
              },
            ],
          },
          {
            act: actOf(11, null, { login: "octo" }),
            ref: "refs/heads/main",
            old: ZERO_OID,
            new: A,
            pull: null,
          },
          1,
        );
      },
    );
    const deleted = await stub.fetch(
      "https://repo/refs?ref=" + encodeURIComponent("refs/heads/topic"),
      { method: "DELETE", headers: await owner() },
    );
    expect(deleted.status).toBe(422);
    expect((await deleted.json<{ message: string }>()).message).toContain(
      "frozen",
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept?deleted=1", {
        headers: await owner(),
      })
    ).json<KeptPage>();
    const restored = await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(restored.status).toBe(422);
    expect((await restored.json<{ message: string }>()).message).toContain(
      "frozen",
    );
    // Nothing moved, and each refusal's run is recorded.
    const state = await runInDurableObject(
      stub,
      (_instance: RepoDomain, s: DurableObjectState) => ({
        topic: RefsSql.select(s.storage.sql, "refs/heads/topic")?.oid,
        old: RefsSql.select(s.storage.sql, "refs/heads/old")?.oid,
        runs: PushHooksSql.selectRuns(s.storage.sql, 10, null, true).map(
          (r) => r.outcome,
        ),
      }),
    );
    expect(state).toEqual({
      topic: B,
      old: undefined,
      runs: ["refuse", "refuse"],
    });
    expect(asked).toEqual(["/pre-receive", "/pre-receive"]);
  });

  it("refuses a restore over a protected branch that doesn't allow force pushes", async () => {
    const stub = await fresh("refs-restore-protected");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const by = pushBy(7, 11);
        Rules.put(sql, "main", { ...MIGRATED, reviews: null }, 11, 1);
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          by,
          1,
          true,
        );
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: A, new: B }],
          by,
          2,
          true,
        );
      },
    );
    const kept = await (
      await stub.fetch("https://repo/refs/kept", { headers: await owner() })
    ).json<KeptPage>();
    const refused = await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(refused.status).toBe(403);
    const body = await refused.json<{ message: string }>();
    expect(body.message).toContain("force pushes are not allowed");
    // Allowed, it's still held by the checks the rule requires, as a push of that commit would be.
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        Rules.put(
          state.storage.sql,
          "main",
          {
            ...MIGRATED,
            reviews: null,
            forcePushes: true,
            checks: { strict: false, contexts: ["test"], runner: [] },
          },
          11,
          3,
        );
      },
    );
    const unchecked = await stub.fetch(
      `https://repo/refs/kept/${String(kept.items[0]?.seq)}/restore`,
      { method: "POST", headers: await owner(), body: "{}" },
    );
    expect(unchecked.status).toBe(403);
    expect((await unchecked.json<{ message: string }>()).message).toContain(
      'required status check "test" is expected',
    );
    // The branch list says main is protected, and filters by it.
    const list = async (q: string): Promise<unknown> =>
      (
        await stub.fetch("https://repo/refs/branches" + q, {
          headers: await owner(),
        })
      ).json();
    expect(await list("?protected=true")).toEqual({
      items: [{ name: "main", oid: B, protected: true }],
      more: false,
    });
    expect(await list("?protected=false")).toEqual({ items: [], more: false });
    expect(await list("?name=main")).toEqual({
      name: "main",
      oid: B,
      protected: true,
    });
    const none = await stub.fetch("https://repo/refs/branches?name=gone", {
      headers: await owner(),
    });
    expect(none.status).toBe(404);
  });

  it("reads a page of branches and one more, however many there are, and says whether a page follows", async () => {
    const stub = await fresh("refs-branch-pages");
    const grow = (from: number, to: number): Promise<void> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          RefsSql.apply(
            state.storage.sql,
            Array.from({ length: to - from }, (_, i) => ({
              name: `refs/heads/b${String(from + i).padStart(3, "0")}`,
              old: ZERO_OID,
              new: A,
            })),
            pushBy(7, 11),
            1,
            true,
          );
        },
      );
    const headers = await owner();
    const page = async (q: string): Promise<Refs.BranchPage> =>
      (
        await stub.fetch("https://repo/refs/branches?per_page=2" + q, {
          headers,
        })
      ).json<Refs.BranchPage>();
    const names = (p: Refs.BranchPage): string[] => p.items.map((b) => b.name);
    await grow(0, 4);
    // A page that ends the list says so, even when it's full.
    const last = await page("&page=2");
    expect([names(last), last.more]).toEqual([["b002", "b003"], false]);
    const past = await page("&page=3");
    expect([names(past), past.more]).toEqual([[], false]);
    const few = await rowsOf(stub, () => page("&page=1"));
    await grow(4, 60);
    const first = await page("&page=1");
    expect([names(first), first.more]).toEqual([["b000", "b001"], true]);
    const many = await rowsOf(stub, () => page("&page=1"));
    expect(many).toEqual(few);
    // Nothing is protected: every branch is in the unprotected list, and none in the other.
    const open = await page("&page=2&protected=false");
    expect([names(open), open.more]).toEqual([["b002", "b003"], true]);
    const covered = await page("&protected=true");
    expect([names(covered), covered.more]).toEqual([[], false]);
  });

  it("lists a picker's refs with the default branch first, then the latest pushed", async () => {
    const stub = await fresh("refs-recent");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const push = (at: number, ...names: string[]): void => {
          RefsSql.apply(
            sql,
            names.map((name) => ({ name, old: ZERO_OID, new: A })),
            pushBy(7, 11),
            at,
            true,
          );
        };
        push(1, "refs/heads/main", "refs/heads/a-old", "refs/heads/b-old");
        push(1, "refs/tags/v1.0.0", "refs/tags/v1.1.0");
        push(2, "refs/heads/z-new");
        push(3, "refs/heads/gone");
        // Moved again, so it leads z-new though its name and first push come earlier.
        RefsSql.apply(
          sql,
          [
            { name: "refs/heads/b-old", old: A, new: B },
            { name: "refs/heads/gone", old: A, new: ZERO_OID },
          ],
          pushBy(7, 11),
          4,
          true,
        );
      },
    );
    const list = async (q: string): Promise<[string[], boolean]> => {
      const res = await stub.fetch("https://repo/refs?order=recent&" + q, {
        headers: await owner(),
      });
      expect(res.status).toBe(200);
      const page = await res.json<RefPage>();
      return [
        page.items.map((r) => r.name.replace(/^refs\/(heads|tags)\//, "")),
        page.next !== null,
      ];
    };
    expect(await list("prefix=refs/heads/")).toEqual([
      ["main", "b-old", "z-new", "a-old"],
      false,
    ]);
    // Stopping short keeps the newest, and says there are more.
    expect(await list("prefix=refs/heads/&limit=3")).toEqual([
      ["main", "b-old", "z-new"],
      true,
    ]);
    expect(await list("prefix=refs/tags/")).toEqual([
      ["v1.1.0", "v1.0.0"],
      false,
    ]);
    // Refs the log says nothing recent of still fill the list, by name.
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("DELETE FROM ref_log");
      },
    );
    expect(await list("prefix=refs/heads/")).toEqual([
      ["main", "a-old", "b-old", "z-new"],
      false,
    ]);
    const paged = await stub.fetch(
      "https://repo/refs?order=recent&after=refs/heads/main",
      { headers: await owner() },
    );
    expect(paged.status).toBe(400);
  });

  it("reads two rows a ref for a picker they all fit in, however often they're pushed to", async () => {
    const stub = await fresh("refs-recent-busy");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const names = ["a", "b", "c", "d"].map((n) => "refs/heads/" + n);
        for (const [i, name] of names.entries())
          RefsSql.apply(
            sql,
            [{ name, old: ZERO_OID, new: A }],
            pushBy(7, 11),
            i + 1,
            true,
          );
        // b, then c, over and over: c last.
        for (let i = 0; i < 400; i++)
          RefsSql.apply(
            sql,
            [
              {
                name: i % 2 === 0 ? "refs/heads/b" : "refs/heads/c",
                old: i % 4 < 2 ? A : B,
                new: i % 4 < 2 ? B : A,
              },
            ],
            pushBy(7, 11),
            10 + i,
            true,
          );
        const cursors: { readonly rowsRead: number }[] = [];
        const counted = new Proxy(sql, {
          get: (target, key): unknown =>
            key === "exec"
              ? (query: string, ...bindings: unknown[]) => {
                  const cursor = target.exec(query, ...bindings);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, key),
        });
        const listed = (limit: number): string[] =>
          RefsSql.selectRecent(
            counted,
            "refs/heads/",
            "refs/heads/a",
            limit,
          ).map((r) => r.name.slice("refs/heads/".length));
        expect(listed(4)).toEqual(["a", "c", "b", "d"]);
        const read = cursors.reduce((n, c) => n + c.rowsRead, 0);
        // Four counted, then each and its latest move, and the log's last number.
        expect(read).toBeLessThanOrEqual(4 + 4 * 2 + 2);
        // One short, it goes by the log's rows, and keeps the same order.
        expect(listed(3)).toEqual(["a", "c", "b"]);
      },
    );
  });

  it("takes a front's collab claim on the caller's seal, deciding as that caller", async () => {
    const stub = await fresh("refs-front");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: A }],
          pushBy(7, 11),
          1,
          true,
        );
      },
    );
    const sealed = (await owner())["authorization"]?.slice("Bearer ".length);
    const front = async (purpose: string): Promise<Record<string, string>> => ({
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose, on: sealed ?? "" },
        })),
    });
    const ok = await stub.fetch("https://repo/refs", {
      headers: await front("collab"),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json<RefPage>()).items.map((r) => r.name)).toEqual([
      "refs/heads/main",
    ]);
    // A route that takes no anonymous caller: another purpose is refused at the edge.
    const other = await stub.fetch("https://repo/refs/kept/1/restore", {
      method: "POST",
      headers: await front("reads"),
      body: "{}",
    });
    expect(other.status).toBe(401);
    const kept = await stub.fetch("https://repo/refs/kept/1/restore", {
      method: "POST",
      headers: await front("collab"),
      body: "{}",
    });
    expect(kept.status).toBe(404);
  });

  describe("saved work under ended/ in a public repository (githost#776)", () => {
    const SAVED = "refs/heads/ended/helper/20261221T000000Z";
    /** Every way /refs and /log could say a save is here, as `init` reads them. */
    const told = async (
      stub: DurableObjectStub<RepoDomain>,
      init: RequestInit,
    ) => {
      const read = async <T>(path: string): Promise<T> => {
        const res = await stub.fetch("https://repo" + path, init);
        expect(res.status, path).toBe(200);
        return res.json<T>();
      };
      const names = async (query: string): Promise<string[]> =>
        (await read<RefPage>("/refs?" + query)).items.map((r) =>
          r.name.replace("refs/heads/", ""),
        );
      const counted = await read<Refs.ListPage>(
        "/refs?prefix=refs/heads/&contains=ended&count=1",
      );
      const ofRef = await read<LogPage>("/log?limit=1&ref=" + SAVED);
      return {
        list: await names("prefix=refs/heads/"),
        down: await names("prefix=refs/heads/&order=desc"),
        under: await names("prefix=refs/heads/ended/"),
        recent: await names("prefix=refs/heads/&order=recent"),
        recentCut: await names("prefix=refs/heads/&order=recent&limit=1"),
        leads: await names("leads=ended/helper/20261221T000000Z/README.md"),
        contains: counted.items.length,
        total: counted.total,
        counts: (await read<Refs.Counts>("/refs/counts")).branches,
        branches: (await read<Refs.BranchPage>("/refs/branches")).items.map(
          (b) => b.name,
        ),
        unprotected: (
          await read<Refs.BranchPage>("/refs/branches?protected=false")
        ).items.map((b) => b.name),
        named: (
          await stub.fetch(
            "https://repo/refs/branches?name=ended/helper/20261221T000000Z",
            init,
          )
        ).status,
        log: (await read<LogPage>("/log?after=0")).items.map((u) =>
          u.ref.replace("refs/heads/", ""),
        ),
        ofRef: [ofRef.items.length, ofRef.next !== null],
      };
    };
    const save = (stub: DurableObjectStub<RepoDomain>): Promise<void> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          const by = pushBy(7, 11);
          RefsSql.apply(
            state.storage.sql,
            [
              { name: "refs/heads/dev", old: ZERO_OID, new: A },
              { name: "refs/heads/main", old: ZERO_OID, new: A },
            ],
            by,
            1,
            true,
          );
          RefsSql.apply(
            state.storage.sql,
            [{ name: SAVED, old: ZERO_OID, new: B }],
            by,
            2,
            true,
          );
        },
      );
    const saved = SAVED.replace("refs/heads/", "");
    const whole = {
      list: ["dev", saved, "main"],
      down: ["main", saved, "dev"],
      under: [saved],
      recent: ["main", saved, "dev"],
      recentCut: ["main"],
      leads: [saved],
      contains: 1,
      total: 1,
      counts: 3,
      branches: ["dev", saved, "main"],
      unprotected: ["dev", saved, "main"],
      named: 200,
      log: ["dev", "main", saved],
      ofRef: [1, true],
    };
    const without = {
      list: ["dev", "main"],
      down: ["main", "dev"],
      under: [],
      recent: ["main", "dev"],
      recentCut: ["main"],
      leads: [],
      contains: 0,
      total: 0,
      counts: 2,
      branches: ["dev", "main"],
      unprotected: ["dev", "main"],
      named: 404,
      log: ["dev", "main"],
      ofRef: [0, false],
    };

    it("is listed, counted, logged and found by name only for people who can write there", async () => {
      const stub = await fresh("refs-saved", "public", 772);
      await withWriter(772, "refs-saved", 1776);
      await save(stub);
      expect(await told(stub, { headers: await owner() })).toEqual(whole);
      expect(await told(stub, { headers: await signedIn(1776) })).toEqual(
        whole,
      );
      expect(await told(stub, { headers: await signedIn(99) })).toEqual(
        without,
      );
      expect(await told(stub, {})).toEqual(without);
    });

    it("is shown to whoever reads a repository that isn't public", async () => {
      const stub = await fresh("refs-saved-inside", "internal");
      await save(stub);
      expect(await told(stub, { headers: await signedIn(99) })).toEqual(whole);
    });

    it("is stepped over, not read, however much of it there is", async () => {
      const stub = await fresh("refs-saved-many", "public");
      await save(stub);
      const seeded = async (n: number): Promise<void> =>
        runInDurableObject(
          stub,
          (_instance: RepoDomain, state: DurableObjectState) => {
            for (let i = 0; i < n; i++)
              state.storage.sql.exec(
                "INSERT INTO refs (name, oid) VALUES (?, ?)",
                SAVED + "-" + String(i),
                B,
              );
          },
        );
      const paths = [
        "/refs?prefix=refs/heads/",
        "/refs?prefix=refs/heads/&order=desc",
        "/refs?prefix=refs/heads/&order=recent",
        "/refs?prefix=refs/heads/&contains=e&count=1",
        "/refs/branches",
        "/refs/branches?protected=false",
        "/refs/counts",
      ];
      const reads = async (): Promise<number[]> => {
        const out: number[] = [];
        for (const path of paths)
          out.push(
            (await rowsOf(stub, () => stub.fetch("https://repo" + path))).read,
          );
        return out;
      };
      await reads();
      const few = await reads();
      await seeded(500);
      expect(await reads()).toEqual(few);
    });
  });
});
