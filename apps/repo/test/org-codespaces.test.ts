// Who may use codespaces on a repository (tenant/org-codespaces): the rule for each kind of repository,
// person and setting, a private fork's original answering too, the setting's own routes, who stops being
// chosen, the audit log, the codespaces its owners see, and what each costs in rows with few and many.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { codespaceStopOf } from "@githost/lib/codespace-stop";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as OrgCodespacesList from "../src/tenant/org-codespaces/org-codespaces-list.ts";
import * as OrgCodespaces from "../src/tenant/org-codespaces/org-codespaces.ts";
import * as OrgCodespacesSql from "../src/tenant/org-codespaces/org-codespaces-sql.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 9301;
const MEMBER = 9302;
/** A collaborator on SHUT, and no member. */
const OUTSIDE = 9303;
const STRANGER = 9304;
const ORG = 9310;
const AGENT = 2 ** 40 + 9300;
const SHUT = 9701;
const OPEN = 9702;
const WITHIN = 9703;
/** MEMBER's private fork of SHUT, in their own account. */
const FORK = 9704;
/** OWNER's private fork of FORK, in their own account. */
const AGAIN = 9706;
/** MEMBER's own private repository, which is nobody's fork. */
const OWN = 9705;

const repo = (id: number) => env.RepoDomain.getByName("r" + String(id));
const tenant = (id: number) => env.TenantDomain.getByName("t" + String(id));

const service = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const signedIn = (id: number): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id,
    login: "p" + String(id),
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

const send = (
  id: number,
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
) =>
  tenant(id).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });

async function status(
  who: number,
  method: string,
  path: string,
  body: unknown = null,
): Promise<number> {
  const res = await send(ORG, await signedIn(who), method, path, body);
  await res.arrayBuffer();
  return res.status;
}

/** The rule's answer for `who` on `repoId`, asked at `at`, its owner's Tenant. */
async function use(
  who: number,
  repoId: number,
  at: number = ORG,
): Promise<unknown> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: "codespace-use", for: who },
  });
  const res = await send(
    at,
    seal,
    "GET",
    "/codespaces/use?repoId=" + String(repoId),
  );
  return res.ok ? await res.json() : res.status;
}

const access = async (): Promise<unknown> =>
  (await send(ORG, await signedIn(OWNER), "GET", "/codespaces/access")).json();

const put = (id: number, ...queries: readonly string[]): Promise<void> =>
  runInDurableObject(
    tenant(id),
    (_: TenantDomain, state: DurableObjectState) => {
      AuditSql.act(
        state.storage,
        { actor: Audit.NOBODY, admin: false, now: 1 },
        () => {
          for (const query of queries) state.storage.sql.exec(query);
        },
      );
    },
  );

const rowsOf = <T extends Record<string, string | number | null>>(
  id: number,
  query: string,
): Promise<T[]> =>
  runInDurableObject(tenant(id), (_: TenantDomain, state: DurableObjectState) =>
    state.storage.sql.exec<T>(query).toArray(),
  );

const set = (
  visibility: OrgCodespaces.Visibility,
  chosen?: readonly number[],
): Promise<number> =>
  status(OWNER, "PUT", "/codespaces/access", { visibility, chosen });

const YES = { may: true, yours: true };
/** Somebody else's repository, whatever role they hold there. */
const THEIRS = { may: true, yours: false };
const HIDDEN = { may: false, why: "no-access" };
const no = (why: "off" | "not-chosen", owner = false) => ({
  may: false,
  why,
  by: ORG,
  owner,
});

// The repositories themselves, which say whether they're forks. The Tenant's rows never say it:
// a new fork's hears of its parent only after it's there to use.
beforeAll(async () => {
  await applyDirectory(env.directory);
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const make = async ([repoId, ownerId, visibility, parentId]: readonly [
    number,
    number,
    string,
    number | null,
  ]): Promise<void> => {
    const made = await repo(repoId).fetch("https://repo/", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repoId,
        ownerId,
        tenantId: ownerId,
        name: "r" + String(repoId),
        visibility,
        parentId,
      }),
    });
    if (parentId !== null)
      await runInDurableObject(
        repo(repoId),
        (_: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "INSERT INTO fork_network (one, network_id) VALUES (1, ?)",
            SHUT,
          );
        },
      );
    await env.directory
      .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
      .bind(repoId, ownerId)
      .run();
    expect(made.status, await made.text()).toBe(201);
  };
  await Promise.all(
    (
      [
        [SHUT, ORG, "private", null],
        [OPEN, ORG, "public", null],
        [WITHIN, ORG, "internal", null],
        [FORK, MEMBER, "private", SHUT],
        [AGAIN, OWNER, "private", FORK],
        [OWN, MEMBER, "private", null],
      ] as const
    ).map(make),
  );
}, 60_000);

beforeEach(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, OUTSIDE, STRANGER])
    await addAccount(env.directory, { id, login: "p" + String(id) });
  for (const [id, kind] of [
    [MEMBER, "User"],
    [OWNER, "User"],
    [ORG, "Organization"],
  ] as const) {
    await (
      await send(id, await service("delete"), "DELETE", "/")
    ).arrayBuffer();
    const made = await send(id, await service("construct"), "POST", "/", {
      tenantId: id,
      kind,
      firstOwner: kind === "User" ? null : OWNER,
    });
    expect(made.status, await made.text()).toBeLessThan(300);
  }
  await put(
    ORG,
    `INSERT OR IGNORE INTO accounts (account_id, login, kind, name, owner_id, chain)
      VALUES (${String(ORG)}, 'octo-org', 'Organization', '', NULL, NULL)`,
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES
      (${String(SHUT)}, 'shut', ${String(ORG)}, 'private'),
      (${String(OPEN)}, 'open', ${String(ORG)}, 'public'),
      (${String(WITHIN)}, 'within', ${String(ORG)}, 'internal')`,
    `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
    `INSERT INTO access (repo_id, account_id, role, given_at) VALUES
      (${String(SHUT)}, ${String(OUTSIDE)}, 'read', 1),
      (${String(SHUT)}, ${String(MEMBER)}, 'read', 1),
      (${String(WITHIN)}, ${String(MEMBER)}, 'read', 1)`,
  );
  await put(
    MEMBER,
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES
      (${String(FORK)}, 'shut', ${String(MEMBER)}, 'private'),
      (${String(OWN)}, 'own', ${String(MEMBER)}, 'private')`,
  );
});

describe("who may use codespaces on a repository", () => {
  it("doesn't count one an agent of theirs made as theirs, until they give somebody a role there (#883)", async () => {
    expect(await use(MEMBER, OWN, MEMBER)).toEqual(YES);
    await put(
      MEMBER,
      `INSERT INTO agent_made_repos (repo_id, agent_id, root_id, at, given) VALUES (${String(OWN)}, ${String(2 ** 40 + 1)}, ${String(2 ** 40 + 1)}, 1, 0)`,
    );
    expect(await use(MEMBER, OWN, MEMBER)).toEqual(THEIRS);
    await put(MEMBER, "UPDATE agent_made_repos SET given = 1");
    expect(await use(MEMBER, OWN, MEMBER)).toEqual(YES);
  });

  it("answers by the setting, for whoever has a role there, and hides the rest", async () => {
    expect(await use(MEMBER, SHUT)).toEqual(YES);
    expect(await use(OUTSIDE, SHUT)).toEqual(THEIRS);
    expect(await set("disabled")).toBe(204);
    expect(await use(MEMBER, SHUT)).toEqual(no("off"));
    expect(await use(MEMBER, WITHIN)).toEqual(no("off"));
    expect(await use(OWNER, SHUT)).toEqual(no("off", true));
    expect(await set("all_members")).toBe(204);
    expect(await use(MEMBER, SHUT)).toEqual(YES);
    expect(await use(OUTSIDE, SHUT)).toEqual(no("not-chosen"));
    expect(await set("selected_members", [OUTSIDE])).toBe(204);
    expect(await use(OUTSIDE, SHUT)).toEqual(THEIRS);
    expect(await use(MEMBER, SHUT)).toEqual(no("not-chosen"));
    expect(await use(OWNER, SHUT)).toEqual(no("not-chosen", true));
    // Anyone signed in reads an internal repository, so there they're refused by the setting alone.
    for (const [v, may] of [
      ["disabled", no("off")],
      ["selected_members", no("not-chosen")],
      ["all_members", no("not-chosen")],
      ["all_members_and_outside_collaborators", THEIRS],
    ] as const) {
      expect(await set(v, [])).toBe(204);
      expect(await use(STRANGER, WITHIN), v).toEqual(may);
    }
    // Whatever the setting: a public repository is anyone's, and the setting is never told to someone
    // who can't read the repository, nor is one that isn't here told from it.
    for (const v of OrgCodespaces.VISIBILITIES) {
      expect(await set(v)).toBe(204);
      for (const who of [STRANGER, OUTSIDE, MEMBER, OWNER])
        expect(await use(who, OPEN), v).toEqual(
          who === MEMBER || who === OWNER ? YES : THEIRS,
        );
      expect(await use(STRANGER, SHUT), v).toEqual(HIDDEN);
      expect(await use(MEMBER, 9799), v).toEqual(HIDDEN);
    }
  });

  it("is no one's while the organization is deleted, and the setting's again once it's restored", async () => {
    const mark = (set: string) => put(ORG, `UPDATE tenant SET ${set}`);
    await mark(
      `deleted_at = 1, deleted_by = ${String(OWNER)}, restorable_until = 9999999999999`,
    );
    for (const who of [OWNER, MEMBER, OUTSIDE, STRANGER])
      for (const r of [SHUT, OPEN, WITHIN])
        expect(await use(who, r), `${String(who)} on ${String(r)}`).toEqual(
          HIDDEN,
        );
    // A fork of one of its repositories hears the same from it.
    expect(await use(MEMBER, FORK, MEMBER)).toEqual({
      may: false,
      why: "original",
    });
    await mark("deleted_at = NULL, deleted_by = NULL, restorable_until = NULL");
    expect(await use(MEMBER, SHUT)).toEqual(YES);
    expect(await use(STRANGER, OPEN)).toEqual(THEIRS);
  });

  it("asks only about the person the claim is for, and never an agent", async () => {
    expect(await use(AGENT, SHUT)).toBe(422);
    const path = "/codespaces/use?repoId=" + String(SHUT);
    expect(await status(OWNER, "GET", path)).toBe(401);
    const res = await send(ORG, await service("codespace-use"), "GET", path);
    expect(res.status).toBe(401);
  });

  it("lets a private fork's original answer too", async () => {
    expect(await use(MEMBER, FORK, MEMBER)).toEqual(YES);
    expect(await use(MEMBER, OWN, MEMBER)).toEqual(YES);
    // A person's repository is theirs alone, whoever else holds a role on it.
    await put(
      MEMBER,
      `INSERT INTO access (repo_id, account_id, role, given_at) VALUES
        (${String(OWN)}, ${String(OUTSIDE)}, 'admin', 1)`,
    );
    expect(await use(OUTSIDE, OWN, MEMBER)).toEqual(THEIRS);
    expect(await set("disabled")).toBe(204);
    expect(await use(MEMBER, FORK, MEMBER)).toEqual(no("off"));
    expect(await use(MEMBER, OWN, MEMBER)).toEqual(YES);
    expect(await use(STRANGER, FORK, MEMBER)).toEqual(HIDDEN);
    expect(await set("all_members_and_outside_collaborators")).toBe(204);
    // Deleted, and still able to be undeleted: it's off the Tenant's list, and its fork is refused.
    await put(ORG, `DELETE FROM repos WHERE repo_id = ${String(SHUT)}`);
    expect(await use(MEMBER, FORK, MEMBER)).toEqual({
      may: false,
      why: "original",
    });
    await put(
      ORG,
      `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES
        (${String(SHUT)}, 'shut', ${String(ORG)}, 'private')`,
    );
    expect(await use(MEMBER, FORK, MEMBER)).toEqual(YES);
    await put(
      ORG,
      `DELETE FROM access WHERE account_id = ${String(MEMBER)}`,
      `DELETE FROM members WHERE account_id = ${String(MEMBER)}`,
    );
    expect(await use(MEMBER, FORK, MEMBER)).toEqual({
      may: false,
      why: "original",
    });
  });

  it("asks a fork of a fork's parent, and the first original", async () => {
    await put(
      OWNER,
      `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES
        (${String(AGAIN)}, 'shut', ${String(OWNER)}, 'private')`,
    );
    const mine = () => use(OWNER, AGAIN, OWNER);
    // They own the first original's organization, and can't read the one between.
    expect(await mine()).toEqual({ may: false, why: "original" });
    await put(
      MEMBER,
      `INSERT INTO access (repo_id, account_id, role, given_at) VALUES
        (${String(FORK)}, ${String(OWNER)}, 'read', 1)`,
    );
    // They may, and its setup is a colleague's own fork's, so it waits to be asked for.
    expect(await mine()).toEqual(THEIRS);
    expect(await set("disabled")).toBe(204);
    expect(await mine()).toEqual(no("off", true));
  });
});

describe("whose files a public fork holds", () => {
  it("answers by whoever it was forked from, the same as an agent's start", async () => {
    await runInDurableObject(
      repo(FORK),
      (_: RepoDomain, state: DurableObjectState) => {
        expect(
          state.storage.sql
            .exec("SELECT network_id FROM fork_network")
            .toArray(),
        ).toEqual([{ network_id: SHUT }]);
      },
    );
    await put(
      MEMBER,
      `UPDATE repos SET visibility = 'public' WHERE repo_id = ${String(FORK)}`,
    );
    const owned = (by: number | null) =>
      by === null
        ? env.directory
            .prepare("DELETE FROM repo_tenants WHERE id = ?")
            .bind(SHUT)
            .run()
        : env.directory
            .prepare(
              "INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)",
            )
            .bind(SHUT, by)
            .run();
    expect(await use(MEMBER, FORK, MEMBER)).toEqual(YES);
    // Anybody else's public repository, a fork or not.
    expect(await use(STRANGER, FORK, MEMBER)).toEqual(THEIRS);
    try {
      await owned(OWNER);
      expect(await use(MEMBER, FORK, MEMBER)).toEqual(THEIRS);
      await owned(null);
      expect(await use(MEMBER, FORK, MEMBER)).toEqual(THEIRS);
    } finally {
      await owned(ORG);
    }
    await put(ORG, `DELETE FROM members WHERE account_id = ${String(MEMBER)}`);
    expect(await use(MEMBER, FORK, MEMBER)).toEqual(THEIRS);
  });
});

describe("the setting", () => {
  it("is an owner's to read and change, by people who are here", async () => {
    expect(await access()).toEqual({
      visibility: "all_members_and_outside_collaborators",
      chosen: [],
      total: 0,
      next: null,
    });
    const body = { visibility: "disabled" };
    expect(await status(MEMBER, "GET", "/codespaces/access")).toBe(403);
    expect(await status(STRANGER, "GET", "/codespaces/access")).toBe(404);
    expect(await status(MEMBER, "PUT", "/codespaces/access", body)).toBe(403);
    expect(await status(OWNER, "PUT", "/codespaces/access", {})).toBe(400);
    const users = "/codespaces/access/users";
    expect(await status(OWNER, "POST", users, { ids: [MEMBER] })).toBe(422);
    for (const id of [STRANGER, AGENT])
      expect(await set("selected_members", [MEMBER, id])).toBe(400);
    expect(await access()).toMatchObject({ total: 0 });
    expect(await set("selected_members", [MEMBER])).toBe(204);
    expect(await status(OWNER, "POST", users, { ids: [OUTSIDE] })).toBe(204);
    expect(await status(OWNER, "DELETE", users, { ids: [MEMBER] })).toBe(204);
    expect(await status(MEMBER, "POST", users, { ids: [MEMBER] })).toBe(403);
    // Another setting keeps who was chosen, for when an owner goes back.
    expect(await set("disabled")).toBe(204);
    expect(await access()).toEqual({
      visibility: "disabled",
      chosen: [OUTSIDE],
      total: 1,
      next: null,
    });
    expect(
      await rowsOf(
        ORG,
        `SELECT json_extract(entry, '$.who.kind') AS who, json_extract(entry, '$.who.id') AS id,
          json_extract(entry, '$.before') AS before, json_extract(entry, '$.after') AS after,
          json_extract(entry, '$.by.id') AS by
          FROM audit_log WHERE json_extract(entry, '$.what') = 'codespaces' ORDER BY seq`,
      ),
    ).toEqual(
      [
        { who: "account", id: MEMBER, before: null, after: '{"chosen":true}' },
        {
          who: "everyone",
          id: ORG,
          before: '{"visibility":"all_members_and_outside_collaborators"}',
          after: '{"visibility":"selected_members"}',
        },
        { who: "account", id: OUTSIDE, before: null, after: '{"chosen":true}' },
        { who: "account", id: MEMBER, before: '{"chosen":true}', after: null },
        {
          who: "everyone",
          id: ORG,
          before: '{"visibility":"selected_members"}',
          after: '{"visibility":"disabled"}',
        },
      ].map((e) => ({ ...e, by: OWNER })),
    );
  });

  it("adds somebody with the setting, and takes off nobody chosen since", async () => {
    const also = (ids: readonly number[]) =>
      status(OWNER, "PUT", "/codespaces/access", {
        visibility: "selected_members",
        also: ids,
      });
    expect(await set("disabled", [])).toBe(204);
    expect(await also([STRANGER])).toBe(400);
    expect(await access()).toMatchObject({ visibility: "disabled", total: 0 });
    expect(await also([MEMBER])).toBe(204);
    expect(await also([OUTSIDE])).toBe(204);
    const { visibility, total } = await access();
    expect({ visibility, total }).toEqual({
      visibility: "selected_members",
      total: 2,
    });
  });

  it("forgets whoever leaves or loses their last role, so being added back doesn't choose them", async () => {
    expect(await set("selected_members", [MEMBER, OUTSIDE])).toBe(204);
    expect(
      await status(OWNER, "DELETE", "/reach/members/" + String(MEMBER)),
    ).toBeLessThan(300);
    expect(await access()).toMatchObject({ chosen: [OUTSIDE] });
    await put(ORG, `DELETE FROM access WHERE account_id = ${String(OUTSIDE)}`);
    expect(await access()).toMatchObject({ chosen: [] });
  });
});

it("costs what its routes declare, with few chosen and with the most there can be", async () => {
  const declared = (method: string, path: string) => {
    const rows = TENANT_ROUTES.find(
      (r) => r.method === method && r.path === path,
    )?.rows;
    if (rows === undefined) throw new Error("no rows for " + path);
    return rows;
  };
  const users = Array.from(
    { length: OrgCodespaces.MAX_CHOSEN - 1 },
    (_, i) => 50_000 + i,
  );
  await put(
    ORG,
    `INSERT INTO members (account_id, role) VALUES ${users.map((id) => `(${String(id)}, 'member')`).join(", ")}`,
  );
  for (const n of [4, users.length]) {
    expect(await set("selected_members", [MEMBER])).toBe(204);
    await put(
      ORG,
      `INSERT INTO codespaces_users (account_id) VALUES ${users
        .slice(0, n)
        .map((id) => `(${String(id)})`)
        .join(", ")}`,
    );
    const page = users.slice(-100);
    const owner = await signedIn(OWNER);
    const uses = [
      ["GET", "/codespaces/use", 0, () => use(MEMBER, SHUT)],
      ["GET", "/codespaces/access", n, () => access()],
      [
        "DELETE",
        "/codespaces/access/users",
        100,
        () =>
          send(ORG, owner, "DELETE", "/codespaces/access/users", { ids: page }),
      ],
      [
        "POST",
        "/codespaces/access/users",
        n + 100,
        () =>
          send(ORG, owner, "POST", "/codespaces/access/users", { ids: page }),
      ],
      [
        "PUT",
        "/codespaces/access",
        n + 100,
        () =>
          send(ORG, owner, "PUT", "/codespaces/access", {
            visibility: "all_members",
            chosen: page,
          }),
      ],
    ] as const;
    for (const [method, path, items, act] of uses) {
      const rows = await ownRowsOf(tenant(ORG), act);
      const d = declared(method, path);
      const each = "each" in d ? d.each : { read: 0, written: 0 };
      expect(rows.read, method + path).toBeLessThanOrEqual(
        d.read + items * each.read,
      );
      expect(rows.written, method + path).toBeLessThanOrEqual(
        d.written + items * each.written,
      );
    }
  }
  const path = "/codespaces/access/users";
  expect(await set("selected_members", users.slice(0, 1))).toBe(204);
  await put(
    ORG,
    `INSERT OR IGNORE INTO codespaces_users (account_id) VALUES ${users.map((id) => `(${String(id)})`).join(", ")}`,
  );
  expect(await status(OWNER, "POST", path, { ids: [MEMBER] })).toBe(204);
  expect(await status(OWNER, "POST", path, { ids: [OUTSIDE] })).toBe(422);
});

describe("the codespaces its owners see", () => {
  const told = async (
    who: number,
    codespaceId: string,
    is: Record<string, unknown> = {},
    by: number = who,
    at: number = ORG,
  ): Promise<number> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "codespace-told", for: by },
    });
    const path = "/codespaces/list/" + String(who) + "/" + codespaceId;
    const res = await send(at, seal, "PUT", path, {
      seq: 1,
      repoId: SHUT,
      size: "standard-1",
      state: "Available",
      stateAt: 15,
      madeAt: 10,
      usedAt: 20,
      git: null,
      secrets: [],
      accessEndedAt: null,
      ...is,
    });
    await res.arrayBuffer();
    return res.status;
  };
  const list = async (
    query = "",
    who = OWNER,
  ): Promise<OrgCodespacesList.Entries> =>
    (
      await send(ORG, await signedIn(who), "GET", "/codespaces/list" + query)
    ).json<OrgCodespacesList.Entries>();
  const stop = async (who: number, id: number, accountId: number) =>
    send(
      ORG,
      await signedIn(who),
      "POST",
      "/codespaces/list/" + String(id) + "/stop",
      { accountId },
    );
  const due = (at: number = ORG) =>
    rowsOf<{ what: string; id: number }>(
      at,
      "SELECT what, id FROM org_codespaces_due ORDER BY what, id",
    );
  /** The queue run by its alarm until nobody is left to tell: what was sent. */
  const looked = async (at: number = ORG): Promise<readonly unknown[]> => {
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.MemberLeftQueue, "sendBatch")
      .mockImplementation((messages) => {
        for (const m of messages) sent.push(m.body);
        return Promise.resolve({
          metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        });
      });
    try {
      for (let i = 0; i < 10 && (await due(at)).length > 0; i++)
        await runDurableObjectAlarm(tenant(at));
      expect(await due(at)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    return sent;
  };

  it("shows an owner each one, last used first, and nothing that opens it", async () => {
    expect(await told(MEMBER, "aa-1", { usedAt: 20 })).toBe(204);
    expect(await told(OUTSIDE, "bb-1", { usedAt: 30, secrets: ["KEY"] })).toBe(
      204,
    );
    const all = await list();
    expect(all.total).toBe(2);
    expect(all.codespaces.map((c) => c.accountId)).toEqual([OUTSIDE, MEMBER]);
    expect(all.codespaces[0]).toEqual({
      id: expect.any(Number) as number,
      accountId: OUTSIDE,
      repoId: SHUT,
      size: "standard-1",
      state: "Available",
      madeAt: 10,
      stateAt: 15,
      usedAt: 30,
      git: null,
      secrets: ["KEY"],
      accessEndedAt: null,
      access: true,
    });
    const first = await list("?limit=1");
    expect(first.codespaces.map((c) => c.accountId)).toEqual([OUTSIDE]);
    const rest = await list("?limit=1&cursor=" + String(first.next));
    expect(rest.codespaces.map((c) => c.accountId)).toEqual([MEMBER]);
    expect(rest.next).toBeNull();
    expect(await list("?accountId=" + String(MEMBER))).toMatchObject({
      total: 1,
      codespaces: [{ accountId: MEMBER }],
    });
    expect(await status(MEMBER, "GET", "/codespaces/list")).toBe(403);
    expect(await status(STRANGER, "GET", "/codespaces/list")).toBe(404);
  });

  it("keeps the newest word, only from the person's own Account", async () => {
    await told(MEMBER, "aa-1", { seq: 5, state: "Shutdown" });
    await told(MEMBER, "aa-1", { seq: 4, state: "Available" });
    expect((await list()).codespaces.map((c) => c.state)).toEqual(["Shutdown"]);
    expect(await told(MEMBER, "aa-1", { seq: 9 }, OUTSIDE)).toBe(403);
    // Since when its person may not use codespaces here, as their Account says: the list says when it goes.
    expect(await told(MEMBER, "aa-1", { seq: 6, accessEndedAt: 77 })).toBe(204);
    expect((await list()).codespaces.map((c) => c.accessEndedAt)).toEqual([77]);
    expect(await told(MEMBER, "aa-1", { seq: 7, accessEndedAt: "x" })).toBe(
      400,
    );
    expect(await told(MEMBER, "aa-1", { seq: 8, accessEndedAt: null })).toBe(
      204,
    );
    expect((await list()).codespaces.map((c) => c.accessEndedAt)).toEqual([
      null,
    ]);
  });

  it("adds since when access ended to a list kept before it, each row null until its next word", async () => {
    await told(MEMBER, "aa-1");
    await runInDurableObject(
      tenant(ORG),
      (_i: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("ALTER TABLE org_codespaces DROP COLUMN access_ended_at");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'org-codespaces' AND version = 3",
        );
        applyAspectMigrations(state.storage, OrgCodespacesSql.migrations);
      },
    );
    expect((await list()).codespaces.map((c) => c.accessEndedAt)).toEqual([
      null,
    ]);
    await told(MEMBER, "aa-1", { seq: 2, accessEndedAt: 50 });
    expect((await list()).codespaces.map((c) => c.accessEndedAt)).toEqual([50]);
  });

  it("leaves out one on a public repository, unless it has the organization's secrets, until it's private", async () => {
    await told(STRANGER, "cc-1", { repoId: OPEN });
    expect((await list()).total).toBe(0);
    await told(STRANGER, "cc-1", { repoId: OPEN, secrets: ["KEY"] });
    expect((await list()).total).toBe(1);
    await told(STRANGER, "cc-1", { repoId: OPEN });
    expect((await list()).total).toBe(0);
    await told(MEMBER, "aa-1");
    // Its repository says so, which is no audited act of the organization's.
    const becomes = async (seq: number, visibility: string) => {
      const heard = await send(
        ORG,
        await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "replication", anonymous: true },
        }),
        "POST",
        "/replication/deliver",
        {
          stream: { kind: "repo", id: SHUT },
          events: [
            { type: "repo/visibility", seq, at: 0, repoId: SHUT, visibility },
          ],
        },
      );
      expect(await heard.json()).toMatchObject({ acked: seq, refused: [] });
      return await looked();
    };
    const look = [
      { kind: "codespace-look", accountId: MEMBER, codespaceId: "aa-1" },
    ];
    const [one] = (await list()).codespaces;
    expect(await becomes(1, "public")).toEqual(look);
    expect(await list()).toMatchObject({ codespaces: [], total: 0 });
    const stop = "/codespaces/list/" + String(one?.id) + "/stop";
    expect(await status(OWNER, "POST", stop, { accountId: MEMBER })).toBe(404);
    // One that sleeps through it all is there the moment the code is private again.
    expect(await becomes(2, "private")).toEqual(look);
    expect(await list()).toMatchObject({
      codespaces: [{ id: one?.id }],
      total: 1,
    });
  });

  it("asks each Account it may touch to look again, and says nothing of the answer", async () => {
    await told(MEMBER, "aa-1");
    await told(OUTSIDE, "bb-1");
    expect(await due()).toEqual([]);
    const off = "/reach/access/" + String(SHUT) + "/" + String(OUTSIDE);
    expect(await status(OWNER, "DELETE", off)).toBeLessThan(300);
    expect(await due()).toEqual([{ what: "person", id: OUTSIDE }]);
    expect(await looked()).toEqual([
      { kind: "codespace-look", accountId: OUTSIDE, codespaceId: "bb-1" },
    ]);
    expect(
      (await list()).codespaces.map((c) => [c.accountId, c.access]),
    ).toEqual(
      expect.arrayContaining([
        [OUTSIDE, false],
        [MEMBER, true],
      ]),
    );
    expect(await set("disabled")).toBe(204);
    // The change's own transaction queued it.
    expect(
      await rowsOf(
        ORG,
        "SELECT 1 AS n FROM actor_queue WHERE type = 'codespaces/look'",
      ),
    ).toHaveLength(1);
    expect(await looked()).toHaveLength(2);
    expect((await list()).codespaces.some((c) => c.access)).toBe(false);
  });

  it("asks again for an owner made a member, who may have had it only as an owner", async () => {
    await put(
      ORG,
      `UPDATE members SET role = 'owner' WHERE account_id = ${String(MEMBER)}`,
    );
    await told(MEMBER, "aa-1");
    const path = "/reach/members/" + String(MEMBER);
    expect(await status(OWNER, "PUT", path, { role: "member" })).toBeLessThan(
      300,
    );
    expect(await looked()).toEqual([
      { kind: "codespace-look", accountId: MEMBER, codespaceId: "aa-1" },
    ]);
  });

  /** `id` accepts an invitation to `repoId` at `at`, its owner's Tenant. */
  const joins = async (
    at: number,
    repoId: number,
    id: number,
  ): Promise<number> => {
    const seal = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    const res = await send(
      at,
      seal,
      "POST",
      "/reach/access/" + String(repoId),
      {
        grants: [{ id, role: "write" }],
      },
    );
    await res.arrayBuffer();
    return res.status;
  };

  it("asks again when a role is given, as when one is taken away, and only for whoever has a codespace here", async () => {
    await told(OUTSIDE, "bb-1");
    const at = "/reach/access/" + String(SHUT) + "/";
    expect(await status(OWNER, "DELETE", at + String(OUTSIDE))).toBeLessThan(
      300,
    );
    await looked();
    expect(await joins(ORG, SHUT, STRANGER)).toBe(204);
    expect(await due()).toEqual([]);
    expect(await joins(ORG, SHUT, OUTSIDE)).toBe(204);
    expect(await looked()).toEqual([
      { kind: "codespace-look", accountId: OUTSIDE, codespaceId: "bb-1" },
    ]);
  });

  it("asks for a person's own repository too, whose list nobody reads", async () => {
    expect(await joins(MEMBER, OWN, OUTSIDE)).toBe(204);
    expect(await told(OUTSIDE, "bb-1", { repoId: OWN }, OUTSIDE, MEMBER)).toBe(
      204,
    );
    const off = await send(
      MEMBER,
      await signedIn(MEMBER),
      "DELETE",
      "/reach/access/" + String(OWN) + "/" + String(OUTSIDE),
    );
    await off.arrayBuffer();
    expect(off.status).toBeLessThan(300);
    const look = {
      kind: "codespace-look",
      accountId: OUTSIDE,
      codespaceId: "bb-1",
    };
    expect(await looked(MEMBER)).toEqual([look]);
    expect(await joins(MEMBER, OWN, OUTSIDE)).toBe(204);
    expect(await looked(MEMBER)).toEqual([look]);
    const read = await send(
      MEMBER,
      await signedIn(MEMBER),
      "GET",
      "/codespaces/list",
    );
    await read.arrayBuffer();
    expect(read.status).toBe(404);
  });

  it("finds whom to ask by an index, for each change that asks", async () => {
    const plans = await rowsOf<{ detail: string }>(
      ORG,
      "EXPLAIN QUERY PLAN SELECT 1 FROM org_codespaces WHERE account_id = 5 AND seen = 1",
    );
    expect(plans.map((p) => p.detail).join()).toContain(
      "INDEX org_codespaces_person",
    );
  });

  it("starts again when it changes while it's being told", async () => {
    await put(
      ORG,
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150) " +
        "INSERT INTO org_codespaces (account_id, codespace_id, repo_id, size, state, state_at, made_at, used_at, secrets, seq, seen) " +
        `SELECT ${String(MEMBER)}, 'n-' || i, ${String(SHUT)}, 'standard-1', 'Shutdown', 1, 1, i, '[]', 1, 1 FROM n`,
    );
    expect(await set("disabled")).toBe(204);
    expect(await looked()).toHaveLength(150);
    expect((await list("?limit=1")).total).toBe(150);
  });

  it("stops one for an owner: a claim for it alone, and an entry in the log", async () => {
    await told(MEMBER, "0f3a-1");
    const id = (await list()).codespaces[0]?.id ?? 0;
    const res = await stop(OWNER, id, MEMBER);
    expect(res.status).toBe(200);
    const answer = await res.json<OrgCodespacesList.Stop>();
    expect(answer).toMatchObject({ accountId: MEMBER, codespaceId: "0f3a-1" });
    const payload = JSON.parse(
      atob(
        (answer.claim.split(".")[1] ?? "")
          .replace(/-/g, "+")
          .replace(/_/g, "/"),
      ),
    ) as { sub: { purpose: string; for: number }; aud: string[] };
    expect(codespaceStopOf(payload.sub.purpose)).toEqual({
      orgId: ORG,
      codespaceId: "0f3a-1",
    });
    expect([payload.sub.for, payload.aud]).toEqual([OWNER, ["auth"]]);
    expect(
      await rowsOf(
        ORG,
        'SELECT entry FROM audit_log WHERE entry LIKE \'%"what":"codespace"%\'',
      ),
    ).toHaveLength(1);
    // Somebody else's name beside it, a number never given, and anyone but an owner.
    expect((await stop(OWNER, id, OUTSIDE)).status).toBe(404);
    expect((await stop(OWNER, id + 1, MEMBER)).status).toBe(404);
    expect((await stop(MEMBER, id, MEMBER)).status).toBe(403);
    expect((await stop(STRANGER, id, MEMBER)).status).toBe(404);
  });

  it("costs in rows what its routes say, with a full page and many of one person's", async () => {
    await put(
      ORG,
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150) " +
        "INSERT INTO org_codespaces (account_id, codespace_id, repo_id, size, state, state_at, made_at, used_at, secrets, seq, seen) " +
        `SELECT ${String(MEMBER)}, 'n-' || i, ${String(SHUT)}, 'standard-1', 'Shutdown', 1, 1, i, '[]', 1, 1 FROM n`,
    );
    const id = (await list("?limit=1")).codespaces[0]?.id ?? 0;
    for (const [method, path, items, act] of [
      ["GET", "/codespaces/list", 100, () => list("?limit=100")],
      [
        "GET",
        "/codespaces/list",
        100,
        () => list("?limit=100&accountId=" + String(MEMBER)),
      ],
      [
        "PUT",
        "/codespaces/list/:accountId/:codespaceId",
        0,
        () => told(MEMBER, "new-1"),
      ],
      [
        "POST",
        "/codespaces/list/:id/stop",
        0,
        async () => (await stop(OWNER, id, MEMBER)).arrayBuffer(),
      ],
    ] as const) {
      const rows = await ownRowsOf(tenant(ORG), async () => {
        await act();
      });
      const d = TENANT_ROUTES.find(
        (r) => r.method === method && r.path === path,
      )?.rows;
      const each = d?.each ?? { read: 0, written: 0 };
      expect(rows.read, method + path).toBeLessThanOrEqual(
        (d?.read ?? 0) + items * each.read,
      );
      expect(rows.written, method + path).toBeLessThanOrEqual(
        (d?.written ?? 0) + items * each.written,
      );
    }
  });
});
