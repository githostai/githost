// GitHub's Codespaces secrets over REST at an account's level (src/rest/codespaces-secrets-ops.ts): auth
// decides every call, and is told the secret's name for every write that names one, its selection's
// included; the keys object is called only on auth's claim; a user's secret applies only where selected.
import { beforeEach, describe, expect, it } from "vitest";
import { carriedClaim, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

/** The claims auth hands back for the keys object of a person and of an organization: made for each test, as one lasts a minute. */
let CLAIM = "";
let ORG_CLAIM = "";
beforeEach(async () => {
  CLAIM = await carriedClaim("auth", "codespaces-user", 102);
  ORG_CLAIM = await carriedClaim("auth", "codespaces", 1);
});
/** Who auth says asks: every write carries it on, for its entry in the audit log. */
const ACTOR = {
  by: { kind: "user", id: 101, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "ines",
};

function account(s: Sent): Answer | undefined {
  if (s.path === "/codespaces/claim")
    return {
      status: 200,
      body: { token: s.name === "a102" ? CLAIM : ORG_CLAIM, actor: ACTOR },
    };
  return undefined;
}

const SECRET = {
  name: "CLAUDE_CODE_OAUTH_TOKEN",
  createdAt: 1000,
  updatedAt: 1000,
  updatedBy: 101,
  version: 1,
  visibility: "selected",
  place: null,
};

function keys(s: Sent): Answer | undefined {
  if (s.method === "PUT" && /\/secrets\/[A-Z_]+$/.test(s.path))
    return { status: 201, body: { created: true, secret: SECRET } };
  if (s.method === "PUT" || s.method === "DELETE")
    return { status: 204, body: null };
  return { status: 200, body: { totalCount: 1, secrets: [SECRET] } };
}

const world = () => fakeWorld({ account, keys });

const claims = (sent: readonly Sent[]) =>
  sent.filter((s) => s.to === "account" && s.path === "/codespaces/claim");

describe("an account's codespace secrets over REST", () => {
  it("carries who asks, as auth said, with every write of a secret and of who gets it", async () => {
    const base = "/api/v3/user/codespaces/secrets/MY_TOKEN";
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    for (const [method, path, body] of [
      [
        "PUT",
        base,
        {
          encrypted_value: "made-up",
          key_id: "1",
          selected_repository_ids: [],
        },
      ],
      ["PUT", base + "/repositories", { selected_repository_ids: [] }],
      ["DELETE", base + "/repositories/5", undefined],
      ["PUT", base + "/agents", { selected_agent_ids: [] }],
      ["DELETE", base + "/agents/" + String(2 ** 40 + 1), undefined],
      ["DELETE", base, undefined],
    ] as const)
      await call(w, method, path, {
        auth,
        ...(body === undefined ? {} : { body }),
      });
    const writes = w.sent.filter((s) => s.to === "keys");
    expect(writes).toHaveLength(6);
    for (const s of writes) expect(s.body).toMatchObject({ actor: ACTOR });
  });

  it("names the secret to auth for every write that names one, its selection's included", async () => {
    const base =
      "/api/v3/orgs/octo-org/codespaces/secrets/claude_code_oauth_token";
    for (const [method, path] of [
      ["PUT", base],
      ["DELETE", base],
      ["DELETE", base + "/repositories/5"],
      ["PUT", base + "/repositories"],
    ] as const) {
      const w = world();
      const auth = "Bearer " + w.accounts.person.token;
      await call(w, method, path, {
        auth,
        ...(method === "PUT"
          ? {
              body: {
                encrypted_value: "made-up",
                key_id: "1",
                selected_repository_ids: [],
              },
            }
          : {}),
      });
      const [asked] = claims(w.sent);
      expect(asked?.body, method + " " + path).toEqual({
        for: "codespaces",
        write: true,
        name: "CLAUDE_CODE_OAUTH_TOKEN",
      });
      const toKeys = w.sent.filter((s) => s.to === "keys");
      expect(toKeys.length).toBeGreaterThan(0);
      for (const s of toKeys)
        expect(s.authorization).toBe("Bearer " + ORG_CLAIM);
    }
  });

  it("asks auth for a read without a name, and never answers a value", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const listed = await call(w, "GET", "/api/v3/user/codespaces/secrets", {
      auth,
    });
    expect(listed.status).toBe(200);
    expect(claims(w.sent)[0]?.body).toEqual({
      for: "codespaces",
      write: false,
    });
  });

  it("keeps a user's secret to its selected repositories, as GitHub does", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/MY_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1" },
      },
    );
    expect(put.status).toBe(201);
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.body).toMatchObject({ visibility: "selected" });
    // A user's secret takes no visibility of its own.
    const refused = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/MY_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1", visibility: "all" },
      },
    );
    expect(refused.status).toBe(422);
  });
  it("takes held_back as hosts, filled out with the name's header, and agents at a person's own level only", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/ANTHROPIC_AUTH_TOKEN",
      {
        auth,
        body: {
          encrypted_value: "made-up",
          key_id: "1",
          held_back: { hosts: ["gateway.example.com"] },
          selected_agent_ids: [],
        },
      },
    );
    expect(put.status).toBe(201);
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.body).toMatchObject({
      place: {
        hosts: ["gateway.example.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      selectedAgents: [],
    });
    const org = await call(
      w,
      "PUT",
      "/api/v3/orgs/octo-org/codespaces/secrets/ANTHROPIC_AUTH_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1", agents: "all" },
      },
    );
    expect(org.status).toBe(422);
  });

  it("keeps an organization's Actions secrets in its own object, on the same rules, and none for a person", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/orgs/octo-org/actions/secrets/deploy_token",
      {
        auth,
        body: {
          encrypted_value: "made-up",
          key_id: "1",
          visibility: "selected",
          selected_repository_ids: [],
        },
      },
    );
    expect(put.status).toBe(201);
    expect(claims(w.sent)[0]?.body).toEqual({
      for: "actions",
      write: true,
      name: "DEPLOY_TOKEN",
    });
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.name).toMatch(/^o[1-9]\d*$/);
    expect(sent?.path).toContain("/secrets/DEPLOY_TOKEN");
    const listed = await call(
      w,
      "GET",
      "/api/v3/orgs/octo-org/actions/secrets",
      { auth },
    );
    expect(listed.status).toBe(200);
    const body = listed.body as {
      secrets: { selected_repositories_url: string }[];
    };
    expect(body.secrets[0]?.selected_repositories_url).toContain(
      "/api/v3/orgs/octo-org/actions/secrets/",
    );
    // The org's Codespaces secrets stay in theirs.
    await call(w, "GET", "/api/v3/orgs/octo-org/codespaces/secrets", { auth });
    expect(w.sent.filter((s) => s.to === "keys").at(-1)?.name).toMatch(
      /^a[1-9]\d*$/,
    );
    expect(
      (await call(w, "GET", "/api/v3/user/actions/secrets", { auth })).status,
    ).toBe(404);
  });

  // One the directory has and the caller can't read, and an id nothing has.
  const HIDDEN = { id: 888, owner_id: 1, name: "not-theirs" };
  const ABSENT = 999_999;
  const MINE = "/api/v3/user/codespaces/secrets/MY_TOKEN";
  const chosen = (repoIds: readonly number[]) => (s: Sent) =>
    s.method === "GET" && s.path.includes("/repositories")
      ? { status: 200, body: { totalCount: repoIds.length, repoIds } }
      : keys(s);

  it("is given only to agents there are: any other id is refused, and nothing is kept", async () => {
    const scout = 2 ** 40 + 1025;
    for (const [id, status, kept] of [
      [scout, 204, 1],
      [2 ** 40 + 7777, 422, 0],
    ] as const)
      for (const [path, body] of [
        [MINE + "/agents", { selected_agent_ids: [id] }],
        [MINE + "/agents/" + String(id), undefined],
      ] as const) {
        const w = world();
        const r = await call(w, "PUT", path, {
          auth: "Bearer " + w.accounts.person.token,
          ...(body === undefined ? {} : { body }),
        });
        expect([
          r.status,
          w.sent.filter((s) => s.to === "keys").length,
        ]).toEqual([status, kept]);
      }
  });

  it("is selected only for repositories its person reads: one they can't is refused as an id nothing has, and nothing is kept", async () => {
    const select = async (
      method: string,
      path: string,
      body: unknown,
      o: Parameters<typeof fakeWorld>[0] = {},
    ) => {
      const w = fakeWorld({ account, keys, repos: [HIDDEN], ...o });
      const auth = "Bearer " + w.accounts.person.token;
      const r = await call(w, method, path, { auth, body });
      return { r, kept: w.sent.filter((s) => s.to === "keys") };
    };
    const ways = (id: number) =>
      [
        [MINE, { selected_repository_ids: [501, id] }],
        [MINE + "/repositories", { selected_repository_ids: [501, id] }],
        [MINE + "/repositories/" + String(id), undefined],
      ] as const;
    for (const i of [0, 1, 2] as const) {
      const [hidden, absent, read] = await Promise.all(
        [HIDDEN.id, ABSENT, 501].map((id) => {
          const [path, body] = ways(id)[i];
          return select("PUT", path, body);
        }),
      );
      expect(hidden?.r.status).toBe(422);
      expect(JSON.stringify(hidden?.r.body)).toBe(
        JSON.stringify(absent?.r.body).replace(
          String(ABSENT),
          String(HIDDEN.id),
        ),
      );
      expect([...(hidden?.kept ?? []), ...(absent?.kept ?? [])]).toEqual([]);
      expect(read?.r.status).toBeLessThan(300);
      expect(read?.kept).toHaveLength(1);
    }
    // One read however many, so more than one read takes is refused before any.
    const many = await select("PUT", MINE + "/repositories", {
      selected_repository_ids: Array.from({ length: 101 }, (_, i) => i + 1),
    });
    expect([many.r.status, many.kept]).toEqual([422, []]);
    // An owner that doesn't answer is no reason to believe an id, or to say it's wrong.
    const unread = await select("PUT", ...ways(HIDDEN.id)[1], {
      service: (s) =>
        s.path === "/reads/readable"
          ? {
              status: 200,
              body: {
                asOf: 0,
                unread: { names: [], ids: [HIDDEN.id] },
                found: [],
              },
            }
          : undefined,
    });
    expect([unread.r.status, unread.kept]).toEqual([503, []]);
  });

  it("of an organization's is selected only for its own repositories: another's is refused as an id nothing has, and nothing is kept", async () => {
    // mona's own, which the caller reads: reading it isn't enough.
    const MONAS = { id: 889, owner_id: 101, name: "notes", private: 0 };
    for (const kind of ["actions", "codespaces"]) {
      const secret = `/api/v3/orgs/acceptance/${kind}/secrets/DEPLOY_TOKEN`;
      const select = async (id: number, one: boolean) => {
        const w = fakeWorld({ account, keys, repos: [MONAS] });
        const r = await call(
          w,
          "PUT",
          secret + "/repositories" + (one ? "/" + String(id) : ""),
          {
            auth: "Bearer " + w.accounts.admin.token,
            ...(one ? {} : { body: { selected_repository_ids: [id] } }),
          },
        );
        return {
          status: r.status,
          said: JSON.stringify(r.body).replaceAll(String(id), "<id>"),
          kept: w.sent.filter((s) => s.to === "keys").length,
        };
      };
      for (const one of [false, true]) {
        const theirs = await select(MONAS.id, one);
        expect(theirs).toMatchObject({ status: 422, kept: 0 });
        expect(theirs).toEqual(await select(ABSENT, one));
        expect(await select(501, one)).toMatchObject({ status: 204, kept: 1 });
      }
    }
  });

  it("lists by name only what the caller reads now, and counts the rest", async () => {
    for (const base of [
      MINE,
      "/api/v3/orgs/octo-org/codespaces/secrets/MY_TOKEN",
      "/api/v3/orgs/octo-org/actions/secrets/MY_TOKEN",
      "/api/v3/orgs/octo-org/actions/variables/MY_TOKEN",
    ]) {
      const w = fakeWorld({
        account,
        keys: chosen([HIDDEN.id, 501, ABSENT]),
        repos: [HIDDEN],
      });
      const r = await call(w, "GET", base + "/repositories", {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain(HIDDEN.name);
      expect(r.body).toMatchObject({
        total_count: 3,
        repositories: [{ id: 501, full_name: "acceptance/pin" }],
      });
    }
  });
});
