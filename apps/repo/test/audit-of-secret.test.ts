// The owner's log narrowed to one secret (githost/githost#1072), with a real Repo, its keys object and their Tenant:
// what somebody opens to learn whether a copy's value was replaced or only who gets it changed. Every value is made up.
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as SecretPlace from "@githost/lib/secret-place";
import { beforeAll, describe, expect, it } from "vitest";
import { sealValue } from "../src/ci/secret-seal.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import {
  asPerson,
  call,
  makeRepo,
  ok,
  OWNER,
  person,
  sealOf,
  sendKeys,
  settleRepo,
  setUp,
  tenantOf,
} from "./keys-world.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

beforeAll(setUp);

const PRODUCTION = "/environments/production";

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

const read = async (secretAt: string, more = "") =>
  call<Audit.Page>(
    tenantOf(OWNER),
    await sealOf(person(OWNER)),
    "GET",
    "/audit?secret=" + encodeURIComponent(secretAt) + more,
  );
const entriesOf = async (secretAt: string, more = "") =>
  (await ok(read(secretAt, more))).entries.map(({ entry: e }) => e);

describe("the log of one secret", () => {
  it("has its own changes alone, the latest first, and none of its namesakes'", async () => {
    const [repoId, other] = [await makeRepo(), await makeRepo()];
    await ok(
      asPerson(repoId, "PUT", PRODUCTION, {
        waitMinutes: 0,
        preventSelfReview: false,
        reviewers: [],
        refs: null,
      }),
    );
    for (const [id, path] of [
      [repoId, "/ci/secrets"],
      [repoId, "/ci" + PRODUCTION + "/secrets"],
      [repoId, "/codespaces/secrets"],
      [other, "/ci/secrets"],
      [repoId, "/ci/secrets"],
      [repoId, "/codespaces/secrets"],
      [repoId, "/codespaces/secrets"],
    ] as const)
      await secret(id, path, "TWICE");
    await secret(repoId, "/ci/secrets", "ANOTHER");
    await ok(asPerson(repoId, "DELETE", "/ci/secrets/TWICE"));
    for (const id of [repoId, other]) {
      await settleRepo(id);
      await sendKeys(id);
    }

    const r = "r" + String(repoId);
    const actions = await entriesOf(r + "/actions/TWICE");
    // Added, given another value, removed.
    expect(actions.map((e) => [e.before !== null, e.after !== null])).toEqual([
      [true, false],
      [true, true],
      [false, true],
    ]);
    expect(actions.every((e) => e.by?.id === OWNER)).toBe(true);
    const versions = (await entriesOf(r + "/codespaces/TWICE")).map(
      (e) => e.after?.["version"],
    );
    expect(versions).toEqual([3, 2, 1]);
    expect(await entriesOf(r + "/actions/TWICE/production")).toHaveLength(1);
    expect(
      await entriesOf("r" + String(other) + "/actions/TWICE"),
    ).toHaveLength(1);
    expect(await entriesOf(r + "/actions/NOBODYS")).toEqual([]);

    // A page at a time, each entry once.
    const first = await ok(read(r + "/codespaces/TWICE", "&limit=2"));
    expect(first.entries).toHaveLength(2);
    expect(first.next).not.toBeNull();
    const rest = await ok(
      read(r + "/codespaces/TWICE", "&limit=2&before=" + String(first.next)),
    );
    expect(rest.entries.map((l) => l.entry.after?.["version"])).toEqual([1]);
    expect(rest.next).toBeNull();
  });

  it("reads its entries and no others, however many came after them", async () => {
    const repoId = await makeRepo();
    await secret(repoId, "/ci/secrets", "LONG_AGO");
    await settleRepo(repoId);
    const place = SecretPlace.parse("r" + String(repoId) + "/actions/LONG_AGO");
    if (place === undefined) throw new Error("not a secret's place");
    const seen = await runInDurableObject(
      tenantOf(OWNER),
      (_: unknown, { storage: { sql } }: DurableObjectState) => {
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) " +
            "INSERT INTO audit_log (origin, origin_seq, entry) SELECT 'made-up', i, " +
            "json_object('at', i, 'what', 'role', 'on', json_object('kind', 'repository', 'id', ?), 'before', NULL, 'after', NULL) FROM n",
          repoId,
        );
        let rows = 0;
        const exec = sql.exec.bind(sql);
        const cursors: ReturnType<typeof exec>[] = [];
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            if (query.includes("FROM audit_log")) cursors.push(cursor);
            return cursor;
          },
        });
        const page = AuditSql.selectPage(sql, {
          before: undefined,
          limit: 50,
          by: undefined,
          what: undefined,
          why: undefined,
          key: undefined,
          secret: place,
        });
        Reflect.deleteProperty(sql, "exec");
        rows = cursors.reduce((n, c) => n + c.rowsRead, 0);
        return { rows, entries: page?.entries.length };
      },
    );
    expect(seen.entries).toBe(1);
    expect(seen.rows).toBeLessThanOrEqual(3);
  });

  it("is kept within what the route declares, for as many copies of secrets' entries as one call brings", async () => {
    const tenant = tenantOf(OWNER);
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "audit", anonymous: true },
    });
    const copies = Array.from({ length: 100 }, (_, i) => ({
      seq: i + 1,
      entry: JSON.stringify({
        v: 1,
        act: "many",
        at: i + 1,
        by: { kind: "user", id: OWNER, owner: null, chain: [] },
        admin: false,
        through: null,
        from: null,
        what: "secret",
        who: null,
        on: { kind: "repository", id: 77_001 },
        before: null,
        after: { name: "N" + String(i), for: "actions", updatedAt: i + 1 },
      }),
      names: [],
    }));
    const cost = await rowsOf(tenant, () =>
      ok(
        call(tenant, token, "POST", "/audit/copies", {
          origin: "r77001",
          copies,
        }),
      ),
    );
    const route = declared(TENANT_ROUTES, "POST", "/audit/copies");
    const each = { read: 3, written: 9 };
    // The entries, and the one account they name.
    expect(cost.written).toBeLessThanOrEqual(
      route.written + 101 * each.written,
    );
    expect(cost.read).toBeLessThanOrEqual(route.read + 101 * each.read);
    console.log("100 secrets' copies: " + JSON.stringify(cost));
  });

  it("refuses what isn't a secret, and anybody but the owner", async () => {
    expect((await read("NPM_TOKEN")).status).toBe(400);
    const stranger = await call(
      tenantOf(OWNER),
      await sealOf(person(OWNER + 1)),
      "GET",
      "/audit?secret=r1/actions/NPM_TOKEN",
    );
    expect([403, 404]).toContain(stranger.status);
  });
});
