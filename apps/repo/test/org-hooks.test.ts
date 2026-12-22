// An organization's webhooks (tenant/org-hooks, githost#604), with a real organization and its real
// repositories: which repositories they hear, a delivery end to end through the queue's consumer, what
// is told once a repository leaves or is deleted, who may see and change them, and what each use costs.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import { hubSignature } from "@githost/github-shapes/webhooks";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import type * as Webhooks from "../src/webhooks/webhooks.ts";
import { KEEP_DELIVERIES, MAX_HOOKS } from "../src/webhooks/webhooks.ts";
import {
  processBatch,
  type DeliveryPorts,
} from "../src/webhooks/webhooks-queue.ts";
import { DELIVERY_SUBREQUESTS } from "../src/webhooks/webhooks-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import * as OrgHooksActor from "../src/tenant/org-hooks/org-hooks-actor.ts";
import { declared, ownRowsOf, rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 9401;
const MEMBER = 9402;
const STRANGER = 9403;
const ORG = 9410;
/** The organization's own agent, which its owner made. */
const AGENT = 2 ** 40 + 9400;
const HOOK_URL = "https://hooks.example.com/githost";
const SECRET = "a secret of the organization's";

const repo = (id: number) => env.RepoDomain.getByName("r" + String(id));
const tenant = (id: number) => env.TenantDomain.getByName("t" + String(id));

const service = (purpose: string, iss: "auth" | "repo" = "auth") =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const signedIn = (id: number, over: Partial<Principal> = {}) =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "p" + String(id),
      owner: null,
      chain: [],
      token: null,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
      ...over,
    },
  });

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function ask(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  seal: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await stub.fetch("https://object.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed };
}

const asOwner = async (
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> =>
  ask(tenant(ORG), await signedIn(OWNER), method, path, body);

const at = (v: unknown, ...keys: readonly (string | number)[]): unknown =>
  keys.reduce<unknown>(
    (o, k) =>
      typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined,
    v,
  );

const num = (v: unknown): number => {
  if (typeof v !== "number") throw new Error("not a number: " + String(v));
  return v;
};

const exec = (stub: ReturnType<typeof tenant>, ...queries: readonly string[]) =>
  runInDurableObject(stub, (_: unknown, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, admin: false, now: 1 },
      () => {
        for (const q of queries) state.storage.sql.exec(q);
      },
    );
  });

let nextRepo = 9800;
/** What reached githost-hook-deliveries. */
let sent: Webhooks.DeliveryMessage[] = [];

/** Construct `r<id>` for the organization, named in the directory as repo's create leaves it. */
async function repository(visibility = "private"): Promise<number> {
  nextRepo += 1;
  const repoId = nextRepo;
  const name = "r" + String(repoId);
  await env.directory.batch([
    env.directory
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 1, 'ready', 1)",
      )
      .bind(repoId, ORG, name, name),
    env.directory
      .prepare("INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)")
      .bind(repoId, ORG),
  ]);
  const made = await ask(
    repo(repoId),
    await service("construct", "repo"),
    "POST",
    "/",
    { repoId, ownerId: ORG, tenantId: ORG, name, visibility },
  );
  expect(made.status).toBe(201);
  return repoId;
}

/** Let the repository tell its organization, and the organization its hooks. */
async function settle(repoId: number, tenantId = ORG): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await runDurableObjectAlarm(repo(repoId));
    await runDurableObjectAlarm(tenant(tenantId));
  }
}

const openIssue = async (repoId: number, title: string): Promise<void> => {
  const made = await ask(
    repo(repoId),
    await signedIn(OWNER),
    "POST",
    "/issues",
    { title },
  );
  expect(made.status, JSON.stringify(made.body)).toBe(201);
};

/** A hook of the organization's, its creating ping not counted. */
async function hook(over: Partial<Webhooks.Write> = {}): Promise<number> {
  const made = await asOwner("POST", "/webhooks", {
    url: HOOK_URL,
    events: ["issues", "repository"],
    ...over,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  sent = [];
  return num(at(made.body, "webhookId"));
}

interface Post {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

/** Run the queue's consumer over `messages`: what it posted, what became of each, and its calls. */
async function deliver(messages: readonly unknown[]): Promise<{
  posts: Post[];
  outcome: string[];
  calls: number;
}> {
  const posts: Post[] = [];
  const outcome: string[] = [];
  let calls = 0;
  const counted = (stub: ReturnType<typeof tenant>) => ({
    fetch: (url: string, init: RequestInit) => {
      calls += 1;
      return stub.fetch(url, init);
    },
  });
  const ports: DeliveryPorts = {
    repo: (id) => counted(repo(id)),
    tenant: (id) => counted(tenant(id)),
    send: (url, init) => {
      calls += 1;
      posts.push({
        url,
        headers: new Headers(init.headers),
        body: typeof init.body === "string" ? init.body : "",
      });
      return Promise.resolve(new Response("thanks"));
    },
    now: () => Date.now(),
  };
  const batch: MessageBatch<unknown> = {
    queue: "githost-hook-deliveries",
    messages: messages.map((body, i): Message<unknown> => ({
      id: String(i),
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: () => void outcome.push("ack"),
      retry: () => void outcome.push("retry"),
    })),
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll: () => undefined,
    retryAll: () => undefined,
  };
  await processBatch(env, batch, ports);
  return { posts, outcome, calls };
}

const logged = async (id: number): Promise<unknown[]> => {
  const page = await asOwner("GET", `/webhooks/${String(id)}/deliveries`);
  expect(page.status).toBe(200);
  return at(page.body, "items") as unknown[];
};

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, STRANGER])
    await addAccount(env.directory, { id, login: "p" + String(id) });
  await env.directory
    .prepare(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'octo-org', 'octo-org', 'Organization', 1)",
    )
    .bind(ORG)
    .run();
});

beforeEach(async () => {
  for (const [id, kind] of [
    [MEMBER, "User"],
    [OWNER, "User"],
    [ORG, "Organization"],
  ] as const) {
    await ask(tenant(id), await service("delete"), "DELETE", "/");
    const made = await ask(
      tenant(id),
      await service("construct"),
      "POST",
      "/",
      {
        tenantId: id,
        kind,
        firstOwner: kind === "User" ? null : OWNER,
      },
    );
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  }
  await exec(
    tenant(ORG),
    `INSERT OR IGNORE INTO accounts (account_id, login, kind, name, owner_id, chain)
      VALUES (${String(ORG)}, 'octo-org', 'Organization', '', NULL, NULL)`,
    `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
  );
  sent = [];
  vi.spyOn(env.HookDeliveriesQueue, "sendBatch").mockImplementation(
    (messages) => {
      for (const m of messages) sent.push(m.body as Webhooks.DeliveryMessage);
      return Promise.resolve({
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      });
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("what an organization's webhook hears", () => {
  it("is every repository's events, one made after it too, signed with its own secret", async () => {
    const before = await repository();
    const id = await hook({ events: ["issues"], secret: SECRET });
    const after = await repository();
    for (const r of [before, after]) {
      await openIssue(r, "from " + String(r));
      await settle(r);
    }
    expect(
      sent.map((m) => [m.tenantId, m.repoId, m.webhookId, m.event, m.action]),
    ).toEqual([
      [ORG, before, id, "issues", "opened"],
      [ORG, after, id, "issues", "opened"],
    ]);
    const { posts, outcome, calls } = await deliver(sent);
    expect(outcome).toEqual(["ack", "ack"]);
    expect(calls).toBe(2 * DELIVERY_SUBREQUESTS);
    const [, post] = posts;
    if (post === undefined) throw new Error("nothing posted");
    expect(post.url).toBe(HOOK_URL);
    expect(post.headers.get("x-github-event")).toBe("issues");
    expect(post.headers.get("x-github-hook-id")).toBe(String(id));
    expect(post.headers.get("x-github-hook-installation-target-type")).toBe(
      "organization",
    );
    expect(post.headers.get("x-github-hook-installation-target-id")).toBe(
      String(ORG),
    );
    expect(post.headers.get("x-hub-signature-256")).toBe(
      await hubSignature(post.body, SECRET),
    );
    const body: unknown = JSON.parse(post.body);
    expect(at(body, "issue", "title")).toBe("from " + String(after));
    expect(at(body, "repository", "full_name")).toBe(
      "octo-org/r" + String(after),
    );
    expect(at(body, "organization", "login")).toBe("octo-org");
    expect(await logged(id)).toMatchObject([
      { repoId: after, event: "issues", action: "opened", statusCode: 200 },
      { repoId: before, event: "issues", action: "opened", statusCode: 200 },
    ]);
  });

  it("is only what it asked for, and nothing while it's off", async () => {
    const r = await repository();
    const id = await hook({ events: ["push"] });
    await openIssue(r, "not a push");
    await settle(r);
    expect(sent).toEqual([]);
    expect(
      (
        await asOwner("PATCH", "/webhooks/" + String(id), {
          events: ["issues"],
          active: false,
        })
      ).status,
    ).toBe(200);
    await openIssue(r, "while it's off");
    await settle(r);
    expect(sent).toEqual([]);
  });

  it("isn't a repository that left between its event and the delivery, nor what happened before one came", async () => {
    const r = await repository();
    const id = await hook({ events: ["issues"] });
    await openIssue(r, "just before it left");
    await settle(r);
    const waiting = sent;
    expect(waiting).toHaveLength(1);
    const moved = await ask(
      repo(r),
      await signedIn(OWNER),
      "POST",
      "/transfer",
      { from: ORG, to: OWNER, toTenant: OWNER, reason: "user" },
    );
    expect(moved.status, JSON.stringify(moved.body)).toBeLessThan(300);
    const { posts, outcome } = await deliver(waiting);
    expect(outcome).toEqual(["ack"]);
    expect(posts).toEqual([]);
    expect(await logged(id)).toEqual([]);
    sent = [];
    await openIssue(r, "from its new home");
    await settle(r);
    await settle(r, OWNER);
    expect(sent.filter((m) => m.event === "issues")).toEqual([]);
  });

  it("is a repository's deletion, and nothing else that repository still had to say", async () => {
    const r = await repository();
    await hook();
    await openIssue(r, "gone with it");
    const gone = await ask(repo(r), await signedIn(OWNER), "DELETE", "/");
    expect(gone.status, JSON.stringify(gone.body)).toBe(204);
    await settle(r);
    const { posts } = await deliver(sent);
    expect(
      posts.map((p) => [
        p.headers.get("x-github-event"),
        at(JSON.parse(p.body), "action"),
        at(JSON.parse(p.body), "repository", "id"),
      ]),
    ).toEqual([["repository", "deleted", r]]);
  });
});

it("sends nothing once the organization is deleted, not even what was waiting", async () => {
  const r = await repository();
  await hook({ events: ["issues"] });
  await openIssue(r, "before it was deleted");
  await settle(r);
  expect(sent).toHaveLength(1);
  await exec(
    tenant(ORG),
    `UPDATE tenant SET deleted_at = 1, deleted_by = ${String(OWNER)}, restorable_until = 9999999999999`,
  );
  const { posts, outcome } = await deliver(sent);
  expect(posts).toEqual([]);
  expect(outcome).toEqual(["ack"]);
});

describe("an organization's webhook", () => {
  it("is pinged about itself when made and when asked, and sends a delivery again to the address it has now", async () => {
    const r = await repository();
    const made = await asOwner("POST", "/webhooks", {
      url: HOOK_URL,
      events: ["issues"],
      secret: SECRET,
    });
    const id = num(at(made.body, "webhookId"));
    expect(JSON.stringify(made.body)).not.toContain(SECRET);
    const ping = await deliver(sent);
    expect(ping.posts).toHaveLength(1);
    const body: unknown = JSON.parse(ping.posts[0]?.body ?? "");
    expect(at(body, "hook", "type")).toBe("Organization");
    expect(at(body, "organization", "login")).toBe("octo-org");
    expect(at(body, "repository")).toBeUndefined();
    const path = "/webhooks/" + String(id);
    sent = [];
    expect((await asOwner("POST", path + "/pings")).status).toBe(204);
    expect(sent.map((m) => m.event)).toEqual(["ping"]);

    sent = [];
    await openIssue(r, "said once");
    await settle(r);
    const first = await deliver(sent);
    const [d] = await logged(id);
    const moved = "https://elsewhere.example.com/hook";
    expect((await asOwner("PATCH", path, { url: moved })).status).toBe(200);
    sent = [];
    const again = await asOwner(
      "POST",
      `${path}/deliveries/${String(at(d, "deliveryId"))}/attempts`,
    );
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const second = await deliver(sent);
    expect(second.posts.map((p) => [p.url, p.body])).toEqual([
      [moved, first.posts[0]?.body],
    ]);
    expect(second.posts[0]?.headers.get("x-github-delivery")).toBe(
      first.posts[0]?.headers.get("x-github-delivery"),
    );
    expect(await logged(id)).toMatchObject([
      { repoId: r, event: "issues", redelivery: true },
      { repoId: r, event: "issues", redelivery: false },
      { repoId: null, event: "ping" },
    ]);
  });

  it("is its owners' alone, and changed only in person", async () => {
    const id = await hook();
    const path = "/webhooks/" + String(id);
    const uses = [
      ["GET", "/webhooks", undefined],
      ["GET", path, undefined],
      ["GET", path + "/deliveries", undefined],
      ["GET", path + "/deliveries/1", undefined],
      ["POST", "/webhooks", { url: HOOK_URL }],
      ["PATCH", path, { active: false }],
      ["POST", path + "/pings", undefined],
      ["POST", path + "/deliveries/1/attempts", undefined],
      ["DELETE", path, undefined],
    ] as const;
    const agent = await signedIn(AGENT, {
      kind: "agent",
      owner: ORG,
      grantVersion: 0,
    });
    for (const [method, p, body] of uses) {
      const as = async (seal: string) =>
        (await ask(tenant(ORG), seal, method, p, body)).status;
      expect(await as(await signedIn(MEMBER)), `${method} ${p}`).toBe(403);
      expect(await as(await signedIn(STRANGER)), `${method} ${p}`).toBe(404);
      expect([403, 404], `${method} ${p}`).toContain(await as(agent));
      // A person has no organization's hooks, their own account's object included.
      expect(
        (await ask(tenant(OWNER), await signedIn(OWNER), method, p, body))
          .status,
        `${method} ${p}`,
      ).toBe(404);
    }
    // An agent that owns the organization in every other way still reads only.
    await exec(
      tenant(ORG),
      `INSERT INTO members (account_id, role) VALUES (${String(AGENT)}, 'owner')`,
    );
    for (const [method, p, body] of uses.filter(([m]) => m !== "GET"))
      expect(
        (await ask(tenant(ORG), agent, method, p, body)).status,
        `${method} ${p}`,
      ).toBeGreaterThanOrEqual(403);
    expect((await asOwner("GET", path)).body).toMatchObject({ active: true });
  });

  it("is in the organization's audit log, never with its secret", async () => {
    const id = await hook({ secret: SECRET });
    await asOwner("DELETE", "/webhooks/" + String(id));
    const entries = await runInDurableObject(
      tenant(ORG),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'webhook' ORDER BY seq",
          )
          .toArray()
          .map((r) => r.entry),
    );
    expect(entries.map((e) => at(JSON.parse(e), "on"))).toEqual([
      { kind: "organization", id: ORG },
      { kind: "organization", id: ORG },
    ]);
    expect(entries.join()).not.toContain(SECRET);
  });
});

it("costs what its routes declare, with one webhook and with the most there can be, their logs full", async () => {
  const over: string[] = [];
  const measure = async (size: string): Promise<void> => {
    const id = num(
      at((await asOwner("GET", "/webhooks")).body, 0, "webhookId"),
    );
    const path = "/webhooks/" + String(id);
    const list = await logged(id);
    const delivery = String(at(list, 0, "deliveryId"));
    const uses = [
      ["GET", "/webhooks", "/webhooks"],
      ["GET", "/webhooks/:webhook_id(\\d+)", path],
      [
        "GET",
        "/webhooks/:webhook_id(\\d+)/deliveries",
        path + "/deliveries?limit=100",
      ],
      [
        "GET",
        "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)",
        `${path}/deliveries/${delivery}`,
      ],
      ["PATCH", "/webhooks/:webhook_id(\\d+)", path, { events: ["push"] }],
      ["POST", "/webhooks/:webhook_id(\\d+)/pings", path + "/pings"],
      [
        "POST",
        "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)/attempts",
        `${path}/deliveries/${delivery}/attempts`,
      ],
      ["DELETE", "/webhooks/:webhook_id(\\d+)", path],
      ["POST", "/webhooks", "/webhooks", { url: HOOK_URL }],
    ] as const;
    for (const [method, route, p, body] of uses) {
      let status = 0;
      const used = await ownRowsOf(tenant(ORG), async () => {
        status = (await asOwner(method, p, body)).status;
      });
      const rows = declared(TENANT_ROUTES, method, route);
      const line = `${size} ${method} ${route}: ${String(status)} ${String(used.read)}/${String(used.written)} of ${String(rows.read)}/${String(rows.written)}`;
      console.log(line);
      if (status >= 300 || used.read > rows.read || used.written > rows.written)
        over.push(line);
    }
  };
  const fill = (hooks: number) =>
    exec(
      tenant(ORG),
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(2 * KEEP_DELIVERIES)})
        INSERT INTO webhook_deliveries (webhook_id, repo_id, guid, event, action, event_seq, redelivery, status_code, status,
          duration_ms, attempt, delivered_at, request, response)
        SELECT w.webhook_id, 1, 'g' || n.i, 'push', NULL, n.i, 0, iif(n.i % 2, 200, 503), 'OK', 1, 1, ${String(Date.now())},
          '{"headers":{},"payload":"{}","cut":null}', '{"headers":{},"payload":"","cut":null}'
        FROM n, (SELECT webhook_id FROM webhooks ORDER BY webhook_id LIMIT ${String(hooks)}) w`,
      `UPDATE webhooks SET (logged, logged_failed) = (SELECT count(*), coalesce(sum(d.failed), 0) FROM webhook_deliveries d WHERE d.webhook_id = webhooks.webhook_id)`,
    );
  await hook();
  await fill(1);
  await measure("one");
  for (let i = 1; i < MAX_HOOKS; i++) await hook();
  await fill(1);
  await measure("most");
  expect(over).toEqual([]);
});

it("costs an organization with no webhooks one read or none for each of its repositories' events, and no write", async () => {
  const told = () =>
    runInDurableObject(
      tenant(ORG),
      (_: TenantDomain, state: DurableObjectState) =>
        rowsIn(state.storage.sql, () => {
          OrgHooksActor.told(state.storage, {
            repoId: 1,
            eventSeq: 1,
            events: [{ event: "issues", action: "opened" }],
          });
          return Promise.resolve();
        }),
    );
  const none = await told();
  expect(none.read).toBeLessThanOrEqual(1);
  expect(none.written).toBe(0);
  for (let i = 0; i < MAX_HOOKS; i++) await hook();
  const most = await told();
  console.log("told", none, most);
  expect(most.read).toBeLessThanOrEqual(MAX_HOOKS + 5);
  expect(most.written).toBeLessThanOrEqual(4);
});
