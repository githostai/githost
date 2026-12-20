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
import { PACKS_OBJECT_ROUTES } from "../src/packs/jobs-table.ts";
import { GIT_OBJECT_ROUTES } from "../src/git/git-table.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { listPack } from "./fixtures/packs.ts";
import { declared, ownRowsOf, rowsIn } from "./rows-of.ts";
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
            ObjectsActor.receive({ context: c }, { type: "objects/expire" }),
          true,
        );
      });
      within(used, ObjectsActor.policies["objects/expire"].rows, n);
    }
  });

  it("the pack routes an administrator calls, with 3 packs listed and with 60", async () => {
    const api = async (
      repoId: number,
      method: string,
      path: string,
      purpose: string,
    ): Promise<Response> => {
      const token = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      });
      return stub(repoId).fetch("https://repo" + path, {
        method,
        headers: { authorization: "Bearer " + token },
      });
    };
    for (const [repoId, n] of [
      [9723, 3],
      [9724, 60],
    ] as const) {
      await construct(repoId);
      const list = () =>
        inRepo(repoId, (c) => {
          c.storage.transactionSync(() => {
            for (let i = 0; i < n; i++)
              listPack(
                c.sql,
                {
                  key: `${String(repoId)}/${String(i)}-p.pack`,
                  objects: 10,
                  bytes: 1000,
                  duplicates: 0,
                  agent: "acme",
                  cut: null,
                  merged: null,
                },
                Date.now(),
              );
          });
        });
      await list();
      let id = "";
      const start = await ownRowsOf(stub(repoId), async () => {
        const r = await api(repoId, "POST", "/packs/check", "check");
        expect(r.status).toBe(202);
        id = (await r.json<{ id: string }>()).id;
      });
      const state = await ownRowsOf(stub(repoId), async () => {
        const r = await api(repoId, "GET", "/packs/check/" + id, "check");
        expect(r.status).toBe(202);
      });
      const due = await ownRowsOf(stub(repoId), async () => {
        const r = await api(repoId, "POST", "/packs/reclaim", "reclaim-due");
        expect(r.status).toBe(202);
      });
      // Starting a check and reading its state stay the same however many packs are listed.
      within(start, declared(PACKS_OBJECT_ROUTES, "POST", "/packs/check"));
      within(state, declared(PACKS_OBJECT_ROUTES, "GET", "/packs/check/:id"));
      // Reclaim's state grows with the packs listed (tests/system/rows.json's `grows`): within its
      // ceiling at a few, and about 3 rows a pack past them.
      if (n === 3)
        within(due, declared(PACKS_OBJECT_ROUTES, "POST", "/packs/reclaim"));
      expect(due.read).toBeLessThanOrEqual(20 + 3.2 * n);
    }
  });

  it("POST /git/receive/stage: a push's upload made and recorded on its receive", async () => {
    await construct(9725);
    await inRepo(9725, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.insertReceive(c.sql, {
          id: "staged",
          packKey: "9725/1-staged.pack",
          reservation: "r-staged",
          exp: Date.now() + 60_000,
          sealHash: null,
          startedAt: Date.now(),
          reserved: 0,
          uploadId: null,
        });
      });
    });
    const token = await testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "push", anonymous: true },
    });
    const used = await ownRowsOf(stub(9725), async () => {
      const r = await stub(9725).fetch("https://repo/git/receive/stage", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "staged" }),
      });
      expect(r.status).toBe(200);
      const { uploadId } = await r.json<{ uploadId: string }>();
      await env.packs
        .resumeMultipartUpload("packs/9725/1-staged.pack", uploadId)
        .abort();
    });
    within(used, declared(GIT_OBJECT_ROUTES, "POST", "/git/receive/stage"));
  });
});
