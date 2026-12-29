// auth's calls to repo, each sent to the real object as auth seals it (fixtures/auth-calls.ts), which has to let it in.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal, Sub } from "@githost/lib/claims";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../src/routes.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory, placeRepo } from "./directory.ts";
import { AUTH_CALLS, MADE, type AuthCall } from "./fixtures/auth-calls.ts";
import { ACCOUNTS as A, REPOS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const stubOf = (
  to: string,
  name: string,
): { fetch(r: Request): Promise<Response> } => {
  switch (to) {
    case "TenantDomain":
      return env.TenantDomain.getByName(name);
    case "InboxDomain":
      return env.InboxDomain.getByName(name);
    case "RepoDomain":
      return env.RepoDomain.getByName(name);
    case "RunnerQueueDomain":
      return env.RunnerQueueDomain.getByName(name);
    case "ProjectDomain":
      return env.ProjectDomain.getByName(name);
    case "KeysDomain":
      return env.KeysDomain.getByName(name);
    default:
      throw new Error("nothing is called " + to);
  }
};
const seal = (iss: "auth" | "repo", sub: Sub): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub,
  });
const personSub = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});
async function sealOf({ purpose, sealed }: AuthCall): Promise<string> {
  if ("bare" in sealed) return await seal("auth", personSub(sealed.bare));
  if (purpose === null) throw new Error("a service's seal has a purpose");
  return await seal("auth", {
    kind: "service",
    purpose,
    ...("on" in sealed
      ? { on: await seal("auth", personSub(sealed.on)) }
      : { for: sealed.for }),
  });
}
async function send(
  to: string,
  name: string,
  method: string,
  path: string,
  token: string,
  body: unknown,
  by?: number,
): Promise<Response> {
  const request = new Request("https://repo.local" + path, {
    method,
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...(by === undefined ? {} : { "x-githost-by": String(by) }),
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return to === "service"
    ? await handleRepoService(request, env)
    : await stubOf(to, name).fetch(request);
}
async function made(
  iss: "auth" | "repo",
  purpose: string,
  to: string,
  name: string,
  path: string,
  body: unknown,
): Promise<void> {
  const res = await send(
    to,
    name,
    "POST",
    path,
    await seal(iss, { kind: "service", purpose, anonymous: true }),
    body,
  );
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(to + " " + path + ": " + String(res.status) + " " + text);
}
const events = (
  id: number,
  kind: string,
  ownerId: number | null,
): readonly object[] => [
  {
    type: "account/created",
    seq: 1,
    at: 0,
    accountId: id,
    login: "u" + String(id),
    kind,
    ownerId,
    name: "",
  },
  ...(kind === "Bot"
    ? [
        {
          type: "account/standing",
          seq: 2,
          at: 0,
          accountId: id,
          version: 0,
          state: "live",
          given: { role: "write", repos: "all" },
          stopped: null,
        },
        {
          type: "account/chain",
          seq: 3,
          at: 0,
          accountId: id,
          chain: [ownerId],
        },
      ]
    : []),
];

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [A.person, A.stranger, A.org, MADE.user])
    await addAccount(env.directory, { id, login: "u" + String(id) });
  for (const [tenantId, kind, firstOwner] of [
    [A.person, "User", null],
    [A.stranger, "User", null],
    [A.org, "Organization", A.person],
  ] as const) {
    const name = "t" + String(tenantId);
    await made("auth", "construct", "TenantDomain", name, "/", {
      tenantId,
      kind,
      firstOwner,
    });
    await made(
      "auth",
      "replication",
      "TenantDomain",
      name,
      "/replication/deliver",
      {
        stream: { kind: "account", id: tenantId },
        events: events(tenantId, kind, null),
      },
    );
  }
  for (const id of [A.agent, MADE.agent]) {
    await env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, ?, ?, NULL)",
      )
      .bind(id, A.person, "a" + String(id), "a" + String(id))
      .run();
    await made(
      "auth",
      "replication",
      "TenantDomain",
      "t" + String(A.person),
      "/replication/deliver",
      { stream: { kind: "account", id }, events: events(id, "Bot", A.person) },
    );
  }
  await made("auth", "construct", "InboxDomain", "i" + String(A.agent), "/", {
    accountId: A.agent,
  });
  for (const [repoId, ownerId] of [
    [REPOS.personRepo, A.person],
    [MADE.repo, MADE.agent],
  ] as const) {
    await made("repo", "construct", "RepoDomain", "r" + String(repoId), "/", {
      repoId,
      ownerId,
      tenantId: A.person,
      name: "n" + String(repoId),
      visibility: "private",
    });
    await placeRepo(env.directory, repoId, A.person);
    await made(
      "repo",
      "replication",
      "TenantDomain",
      "t" + String(A.person),
      "/replication/deliver",
      {
        stream: { kind: "repo", id: repoId },
        events: [
          {
            type: "repo/created",
            seq: 1,
            at: 0,
            repoId,
            name: "n" + String(repoId),
            ownerId,
            visibility: "private",
          },
        ],
      },
    );
  }
}, 60_000);

describe("the list of auth's calls", () => {
  it("has each route that takes a seal of auth's own, for each purpose", () => {
    const here = new Set(
      AUTH_CALLS.map((c) => `${c.to} ${c.route} ${String(c.purpose)}`),
    );
    const missing = [
      ...Object.entries(OBJECT_ROUTES),
      ["service", SERVICE_ROUTES] as const,
    ]
      .flatMap(([to, routes]) =>
        routes.flatMap((r) =>
          r.accepts.flatMap((a) =>
            a.kind === "service" && a.iss.includes("auth")
              ? [`${to} ${r.method} ${r.path} ${a.purpose}`]
              : [],
          ),
        ),
      )
      .filter((key) => !here.has(key));
    expect(missing).toEqual([]);
  });

  it("has none that's turned away for its seal", () => {
    expect(
      AUTH_CALLS.filter((c) => c.status === 401 || c.status === 403),
    ).toEqual([]);
  });
});

// Only the seal and the route are at stake, so the world holds the accounts and little else. An answer past them is
// enough: no such secret (404), no session of that agent (409), or no engine here to make a commit (503).
describe("auth's calls to repo", () => {
  for (const c of AUTH_CALLS)
    it(`${c.to} ${c.route} for ${c.purpose ?? "nothing: their own seal"}`, async () => {
      const [method = ""] = c.route.split(" ");
      const res = await send(
        c.to,
        c.name,
        method,
        c.path,
        await sealOf(c),
        c.body,
        c.by,
      );
      const text = await res.text();
      expect({ status: res.status, text }).toMatchObject({ status: c.status });
    });
});
