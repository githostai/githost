// A repository started from a template (src/templates/templates-ops.ts): who may, at the press and again
// when the files are copied; what a push that comes first leaves; and who is told of the template. The
// engine is a fake: what it copies is crates/engine ranged.rs's `a_fresh_adopt…`, with real git.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import type { AdoptRequest, AdoptResult } from "@githost/engine/contract";
import type { Principal } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { tenantPort } from "../src/repo/ports.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import * as TemplatesOps from "../src/templates/templates-ops.ts";
import * as TemplatesSql from "../src/templates/templates-sql.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { listPack } from "./fixtures/packs.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const MAIN = oid(0xa1);
const NEXT = oid(0xa2);

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "starter" + String(id),
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

/** An account with its Tenant, which says what it and others may do. */
async function account(id: number): Promise<Principal> {
  const as = person(id);
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id, login: as.login });
  const res = await env.TenantDomain.getByName("t" + String(id)).fetch(
    "https://tenant.local/",
    {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: { kind: "service", purpose: "construct", anonymous: true },
          })),
        "content-type": "application/json",
      },
      body: JSON.stringify({ tenantId: id, kind: "User", firstOwner: null }),
    },
  );
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return as;
}

const stubOf = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

async function post(
  as: Principal,
  body: Record<string, unknown>,
): Promise<Response> {
  const on = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: as,
  });
  return handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "create", on },
          })),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: as.id },
        visibility: "private",
        ...body,
      }),
    }),
    env,
    {
      tenant: {
        ...tenantPort(env),
        reserve: async () => ({ ok: true, reservationId: "made" }),
        settle: async () => {},
      },
    },
  );
}

async function made(
  as: Principal,
  body: Record<string, unknown>,
): Promise<number> {
  const res = await post(as, body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json<{ repoId: number }>()).repoId;
}

/** Run in repository `repoId`'s object, on its own context. */
const inside = <T>(
  repoId: number,
  run: (context: Repo.Context, instance: RepoDomain) => T | Promise<T>,
): Promise<T> =>
  runInDurableObject(stubOf(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("no repository");
    return await run(context, instance);
  });

const point = (
  sql: Repo.Context["sql"],
  name: string,
  to: string,
  forced = false,
): void => {
  RefsSql.apply(
    sql,
    [
      {
        name,
        old: RefsSql.select(sql, name)?.oid ?? ZERO_OID,
        new: to,
        forced,
      },
    ],
    { act: Acts.nobody, reason: "push", session: null },
    Date.now(),
    false,
  );
};

/** Its owner edits it. */
async function edit(
  as: Principal,
  repoId: number,
  body: Repo.Edit,
): Promise<void> {
  const res = await stubOf(repoId).fetch("https://repo/", {
    method: "PATCH",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: as,
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** `owner`'s template, on `trunk`, with a `docs` branch beside it. */
async function template(
  owner: Principal,
  visibility: Repo.Visibility = "private",
): Promise<number> {
  const id = await made(owner, { name: "starter", visibility });
  await inside(id, (context) =>
    context.storage.transactionSync(() => {
      point(context.sql, "refs/heads/trunk", MAIN);
      point(context.sql, "refs/heads/docs", NEXT);
      context.entity = RepoSql.update(
        context.sql,
        context.entity,
        { defaultBranch: "trunk" },
        Date.now(),
      );
      listPack(
        context.sql,
        {
          key: `r${String(id)}/p1.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "pusher",
          cut: null,
          merged: null,
        },
        Date.now(),
      );
    }),
  );
  await edit(owner, id, { settings: { isTemplate: true } });
  return id;
}

const ask = (id: number, everyBranch = false): Record<string, unknown> => ({
  name: "started" + String(everyBranch),
  template: { id, name: "someone/starter", everyBranch },
});

interface Copied {
  readonly asks: readonly AdoptRequest[];
  readonly row: TemplatesSql.Row | undefined;
  readonly branches: Record<string, string>;
  readonly packs: number;
  readonly garbage: number;
  readonly defaultBranch: string;
  /** The holds let go of. */
  readonly settled: readonly string[];
}

/** The copy, run as the queue does; `during` runs while the engine makes the pack. */
async function copy(
  repoId: number,
  answer: Partial<AdoptResult> = {},
  during: (context: Repo.Context) => void = () => {},
  /** Bytes its owner's plan has left. */
  left = 1_000,
  /** The engine's answer about the hooks in what was copied: by default, that there are none. */
  hooks: () => Promise<{ ok: true; value: never }> = async () => ({
    ok: true,
    value: {} as never,
  }),
): Promise<Copied> {
  return inside(repoId, async (_, instance) => {
    const real = instance.portsOf(reads(env.directory));
    const asks: AdoptRequest[] = [];
    let context: Repo.Context | undefined;
    instance.ports = {
      ...real,
      tenant: {
        ...real.tenant,
        reserve: async (_tenant, body) =>
          body.bytes > left
            ? {
                ok: false,
                reason: "over-limit",
                message: "This pack doesn't fit in what's left",
              }
            : { ok: true, reservationId: `held-${String(body.bytes)}` },
      },
      engine: {
        ...real.engine,
        code: hooks,
        adopt: async (req) => {
          asks.push(req);
          if (context !== undefined) during(context);
          return {
            key: req.key,
            objects: 5,
            bytes: 500,
            duplicates: 0,
            commits: [],
            fresh: req.head.map((_h, i) => oid(0xf0 + i)),
            held: null,
            fastForward: true,
            tooLarge: false,
            headMissing: false,
            forgotten: [],
            ...answer,
          };
        },
      },
    };
    instance.context = undefined;
    context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("no repository");
    try {
      const due = TemplatesSql.select(context.sql)?.due;
      if (due == null) throw new Error("no copy is due");
      await TemplatesOps.copyStep(context, {
        type: "templates/copy",
        at: due,
        tries: 2,
      });
      const { sql } = context;
      return {
        asks,
        row: TemplatesSql.select(sql),
        branches: Object.fromEntries(
          RefsSql.selectMany(sql, {
            prefix: "refs/heads/",
            after: "",
            limit: 10,
          }).map((r) => [r.name.slice("refs/heads/".length), r.oid]),
        ),
        packs: PacksSql.select(sql).length,
        garbage: sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM pack_garbage")
          .one().n,
        defaultBranch: context.entity.defaultBranch,
        settled: sql
          .exec<{ id: string }>(
            "SELECT json_extract(payload, '$.reservationId') AS id FROM actor_queue WHERE type = 'packs/settle' ORDER BY id",
          )
          .toArray()
          .map((r) => r.id),
      };
    } finally {
      instance.ports = real;
      instance.context = undefined;
    }
  });
}

/** GET / as `as`; undefined for one who can't read it. */
async function view(as: Principal, repoId: number): Promise<Repo.View> {
  const res = await stubOf(repoId).fetch("https://repo/", {
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: as,
        })),
    },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json<Repo.View>();
}

describe("a repository started from a template", () => {
  it("has the default branch's files as one commit of its own, on the template's branch name", async () => {
    const owner = await account(71_001);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    const before = await view(owner, id);
    expect(before.starting).toEqual({
      from: { id: from, name: "someone/starter" },
      everyBranch: false,
      state: "copying",
      why: null,
    });
    const after = await copy(id);
    expect(after.asks).toHaveLength(1);
    expect(after.asks[0]).toMatchObject({
      source: `r${String(from)}`,
      from: [`r${String(from)}/p1.pack`],
      head: [MAIN],
      have: [],
      fresh: { name: owner.login, message: "Initial commit", without: [] },
    });
    expect(after).toMatchObject({
      row: undefined,
      branches: { trunk: oid(0xf0) },
      packs: 1,
      defaultBranch: "trunk",
    });
    expect((await view(owner, id)).starting).toBeUndefined();
  });

  it("has every branch when asked, each at the tip it had at the press", async () => {
    const owner = await account(71_002);
    const from = await template(owner);
    const id = await made(owner, ask(from, true));
    // The template moves on: the files are the ones that were there when the repository was asked for.
    await inside(from, (context) =>
      point(context.sql, "refs/heads/trunk", oid(0xa3)),
    );
    const after = await copy(id);
    expect(after.asks[0]?.head).toEqual([NEXT, MAIN]);
    expect(after.branches).toEqual({ docs: oid(0xf0), trunk: oid(0xf1) });
  });

  it("has none of the work stopped agents left in the template, however much there is", async () => {
    const owner = await account(71_013);
    const from = await template(owner);
    // Between `docs` and `trunk` by name, and more than a template may have branches.
    await inside(from, (context) => {
      context.sql.exec(
        "WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 300) " +
          "INSERT INTO refs (name, oid) SELECT 'refs/heads/ended/robin/' || i, ? FROM k",
        MAIN,
      );
    });
    const after = await copy(await made(owner, ask(from, true)));
    expect(after.asks[0]?.head).toEqual([NEXT, MAIN]);
    expect(Object.keys(after.branches)).toEqual(["docs", "trunk"]);
  });

  it("is refused, and keeps nothing, when the files don't fit in what its owner has left", async () => {
    const owner = await account(71_014);
    const id = await made(owner, ask(await template(owner)));
    const after = await copy(id, {}, () => {}, 499);
    expect(after).toMatchObject({ branches: {}, packs: 0, garbage: 1 });
    expect(after.row?.why).toContain("doesn't fit in what's left");
  });

  it("lets go of the room it held when a step after that fails, so the next try has it", async () => {
    const owner = await account(71_017);
    const id = await made(owner, ask(await template(owner)));
    const failed = await copy(
      id,
      {},
      () => {},
      500,
      async () => Promise.reject(new Error("the engine didn't answer")),
    );
    expect(failed).toMatchObject({ branches: {}, packs: 0 });
    expect(failed.row?.due).not.toBeNull();
    expect(failed.settled).toContain("held-500");
    expect((await copy(id, {}, () => {}, 500)).branches).toEqual({
      trunk: oid(0xf0),
    });
  });

  it("has the template's default branch as its own when that was renamed before another try", async () => {
    const owner = await account(71_015);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    await copy(id, { tooLarge: true, objects: 0, fresh: [] });
    // Renamed behind the edit, which would ask the engine for the new branch's hooks.
    await inside(from, (context) => {
      point(context.sql, "refs/heads/stem", oid(0xa6));
      context.sql.exec("UPDATE repo SET default_branch = 'stem'");
    });
    const again = await stubOf(id).fetch("https://repo/template/start", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: owner,
          })),
      },
    });
    expect(again.status, await again.clone().text()).toBe(200);
    // Before the files are there, so they're judged and announced as the default branch's.
    expect((await view(owner, id)).repo.defaultBranch).toBe("stem");
    const after = await copy(id);
    expect(after).toMatchObject({
      defaultBranch: "stem",
      branches: { stem: oid(0xf0) },
    });
  });

  it("isn't given a branch its maker may not write", async () => {
    const owner = await account(71_016);
    const id = await made(owner, ask(await template(owner), true));
    // As a token held to its default branch would have made it.
    await inside(id, (context) => {
      context.sql.exec(
        "UPDATE acts SET credential = json_set(credential, '$.kind', 'token', '$.refs', json('[[\"trunk\"]]'))",
      );
    });
    const after = await copy(id);
    expect(after.asks).toHaveLength(0);
    expect(after.row?.why).toContain("can't write the branch docs");
  });

  it("isn't made from one its maker can't read, or that isn't a template: nothing takes the name", async () => {
    const owner = await account(71_003);
    const other = await account(71_004);
    const from = await template(owner);
    expect((await post(other, ask(from))).status).toBe(404);
    await edit(owner, from, { settings: { isTemplate: false } });
    const refused = await post(owner, ask(from));
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("isn't a template");
    // The name is still free.
    await made(other, { name: "startedfalse" });
    await made(owner, { name: "startedfalse" });
  });

  it("gets nothing once its maker lost the template, or it stopped being one, before the copy", async () => {
    const owner = await account(71_005);
    const other = await account(71_006);
    const from = await template(owner, "public");
    const lost = await made(other, ask(from));
    const unmarked = await made(other, ask(from, true));
    await edit(owner, from, { visibility: "private" });
    const a = await copy(lost);
    expect(a.asks).toHaveLength(0);
    expect(a.branches).toEqual({});
    expect(a.row?.why).toContain("can't read the template now");
    await edit(owner, from, {
      visibility: "public",
      settings: { isTemplate: false },
    });
    const b = await copy(unmarked);
    expect(b.asks).toHaveLength(0);
    expect(b.row?.why).toContain("isn't a template");
    expect((await view(other, unmarked)).starting?.state).toBe("failed");
  });

  it("gets nothing of what was forced out of the template before the copy", async () => {
    const owner = await account(71_012);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    await inside(from, (context) =>
      point(context.sql, "refs/heads/trunk", oid(0xa5), true),
    );
    const after = await copy(id);
    expect(after.asks).toHaveLength(0);
    expect(after.row?.why).toContain("were rewritten");
  });

  it("keeps a push that lands while the files are copied, and lets the copy's pack go", async () => {
    const owner = await account(71_007);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    const after = await copy(id, {}, (context) =>
      point(context.sql, "refs/heads/mine", oid(0xb1)),
    );
    expect(after).toMatchObject({
      row: undefined,
      branches: { mine: oid(0xb1) },
      packs: 0,
      garbage: 1,
    });
  });

  it("starts empty when told to while the files are copied", async () => {
    const owner = await account(71_008);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    const after = await copy(id, {}, (context) =>
      TemplatesSql.remove(context.sql),
    );
    expect(after).toMatchObject({ branches: {}, packs: 0, garbage: 1 });
  });

  it("says what stopped it to those who can write there and nobody else, and tries again from the tip as it is", async () => {
    const owner = await account(71_009);
    const other = await account(71_010);
    const from = await template(owner);
    const id = await made(owner, { ...ask(from), visibility: "public" });
    const failed = await copy(id, { tooLarge: true, objects: 0, fresh: [] });
    expect(failed).toMatchObject({ branches: {}, packs: 0 });
    expect((await view(owner, id)).starting).toMatchObject({
      state: "failed",
      why: expect.stringContaining("larger than") as string,
    });
    // The template is private, and the new repository isn't.
    expect(Object.keys(await view(other, id))).not.toContain("starting");
    await inside(from, (context) =>
      point(context.sql, "refs/heads/trunk", oid(0xa4)),
    );
    const again = await stubOf(id).fetch("https://repo/template/start", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: owner,
          })),
      },
    });
    expect(again.status, await again.clone().text()).toBe(200);
    const after = await copy(id);
    expect(after.asks[0]?.head).toEqual([oid(0xa4)]);
    expect(after.branches).toEqual({ trunk: oid(0xf0) });
  });

  it("asks the engine to refuse workflows for a token that may not write them", async () => {
    const owner = await account(71_011);
    const from = await template(owner);
    const id = await made(owner, ask(from));
    // As a token without `workflows: write` would have made it.
    await inside(id, (context) => {
      const { sql } = context;
      sql.exec(
        "UPDATE acts SET credential = json_set(credential, '$.kind', 'token', '$.scopes', json('{\"contents\":\"write\",\"metadata\":\"read\"}'))",
      );
    });
    const after = await copy(id, {
      held: ".github/workflows/",
      objects: 0,
      fresh: [],
    });
    expect(after.asks[0]?.fresh?.without).toContain(".github/workflows/");
    expect(after.branches).toEqual({});
    expect(after.row?.why).toContain("may not change .github/workflows/");
  });
});
