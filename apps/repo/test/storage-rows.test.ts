// What the repository's storage upkeep reads and writes in rows, measured at its costliest and,
// where it can grow, at two sizes, against what each message and route declares.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ObjectsActor from "../src/objects/objects-actor.ts";
import { MADE_KEPT_MS } from "../src/objects/objects.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const stub = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

async function construct(repoId: number): Promise<void> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "storage-rows-" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

interface Rows {
  readonly read: number;
  readonly written: number;
  readonly each?:
    | { readonly read: number; readonly written: number; readonly most: number }
    | undefined;
}

/** `used` within `rows` for `items` items. */
function within(
  used: { read: number; written: number },
  rows: Rows | undefined,
  items = 0,
): void {
  if (rows === undefined) throw new Error("no rows declared");
  expect(used.read, "read").toBeLessThanOrEqual(
    rows.read + (rows.each?.read ?? 0) * items,
  );
  expect(used.written, "written").toBeLessThanOrEqual(
    rows.written + (rows.each?.written ?? 0) * items,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("storage upkeep's rows", () => {
  it("packs/receive-expire: one push never committed, its pack made garbage and its bytes settled", async () => {
    await construct(9720);
    const used = await inRepo(9720, async (c) => {
      c.storage.transactionSync(() => {
        PacksSql.insertReceive(c.sql, {
          id: "lapsed",
          packKey: "9720/1-lapsed.pack",
          reservation: "r-lapsed",
          exp: Date.now() - 1,
          sealHash: null,
          startedAt: Date.now() - 60_000,
          reserved: 100,
          uploadId: null,
        });
      });
      return rowsIn(
        c.sql,
        () =>
          PacksActor.receive(
            { context: c },
            {
              type: "packs/receive-expire",
              id: "lapsed",
            },
          ),
        true,
      );
    });
    within(used, PacksActor.policies["packs/receive-expire"].rows);
  });

  it("objects/expire: a page of made objects forgotten, at 3 and at 300", async () => {
    for (const [repoId, n] of [
      [9721, 3],
      [9722, 300],
    ] as const) {
      await construct(repoId);
      const used = await inRepo(repoId, async (c) => {
        const at = Date.now() - MADE_KEPT_MS - 60_000;
        c.storage.transactionSync(() => {
          for (let i = 0; i < n; i++)
            c.sql.exec(
              "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, 'blob', ?, 1, 10)",
              i.toString(16).padStart(40, "0"),
              at,
            );
          c.sql.exec(
            "INSERT OR IGNORE INTO made_expiry (id, due) VALUES (1, ?)",
            at,
          );
        });
        return rowsIn(
          c.sql,
          () =>
            ObjectsActor.receive(
              { context: c },
              { type: "objects/expire" },
            ),
          true,
        );
      });
      within(used, ObjectsActor.policies["objects/expire"].rows, n);
    }
  });
});
