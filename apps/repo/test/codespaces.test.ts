// GitHub's Codespaces secrets in the keys object of their level, in the Workers runtime: a value is kept only
// sealed to the engine (bound to its level, id and name), a sealed PUT opens only with that level's key, an
// account's object answers only auth's claim for that very account and a repository's only Repo's, and a
// start's read gets boxes by GitHub's visibility, with none for a secret that has a place. Every value here
// is made up.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as KeyPlace from "@githost/lib/key-place";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { openBox } from "@githost/lib/sealed-box";
import { b64, sealTo, sealValue, unb64 } from "../src/ci/secret-seal.ts";
import * as Codespaces from "../src/codespaces/codespaces.ts";
import * as CodespacesSql from "../src/codespaces/codespaces-sql.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const encoder = new TextEncoder();
let next = 9100;
const fresh = (): number => (next += 1);

const VALUE = "made-up-" + "v".repeat(24);
const WHERE: KeyPlace.Place = {
  hosts: ["api.example.com"],
  headers: [{ header: "authorization", how: "bearer" }],
  calls: null,
};

/** Who makes every write here. */
const ACTOR = {
  by: { kind: "user", id: 7, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "ines",
};
const isWrite = (method: string, path: string): boolean =>
  method !== "GET" && path !== "/start" && path !== "/use";

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

/** The clear value in a PUT's body, written as `{value: {value}}`. */
function clearValue(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)["value"];
  if (typeof value !== "object" || value === null) return undefined;
  const clear = (value as Record<string, unknown>)["value"];
  return typeof clear === "string" ? clear : undefined;
}

async function call<T>(
  name: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  // A value written in clear here, `{value: {value}}`, goes sealed to this level's key, as gh sends it: the keys
  // object takes nothing else (the wiki's How-an-agent-uses-a-key-it-never-sees).
  const clear = clearValue(body);
  if (clear !== undefined)
    body = {
      ...(body as Record<string, unknown>),
      value: await sealedAt(name, token, clear),
    };
  // Every write says who makes it, and a repository's whose it is, as auth and Repo do.
  if (isWrite(method, path))
    body = {
      actor: ACTOR,
      ...(name.startsWith("r") ? { home: { tenantId: 7, generation: 0 } } : {}),
      ...(body as Record<string, unknown> | undefined),
    };
  const stub = env.KeysDomain.getByName(name);
  const res = await stub.fetch("https://keys.local/codespaces" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const KEYS_BY_ISS = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
  mcp: TEST_KEYS.mcpPrivate,
} as const;

const claim = (
  iss: keyof typeof KEYS_BY_ISS,
  purpose: string,
  forId: number,
): Promise<string> =>
  testSeal({
    iss,
    key: KEYS_BY_ISS[iss],
    sub: { kind: "service", purpose, for: forId },
  });

/** auth's claim for account `id`, and the object it's for. */
async function account(
  id: number,
): Promise<{ name: string; token: string; scope: Codespaces.Scope }> {
  return {
    name: "a" + String(id),
    token: await claim("auth", "codespaces", id),
    scope: { kind: "account", accountId: id },
  };
}

/** `value` as a PUT to keys object `name` carries it: sealed to that level's public key, as `gh` seals it. */
async function sealedAt(
  name: string,
  token: string,
  value: string,
): Promise<{ encrypted: string; keyId: string }> {
  const k = await call<{ keyId: string; key: string }>(
    name,
    token,
    "GET",
    "/public-key",
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted, keyId: k.body.keyId };
}

const opened = (scope: Codespaces.Scope, name: string, box: string) =>
  openBox(TEST_KEYS.boxPrivate, Codespaces.boxContext(scope, name), box);

describe("an account's codespace secrets", () => {
  it("holds a person's own secret selected, whoever calls, and lets that claim nowhere else", async () => {
    const id = fresh();
    const name = "a" + String(id);
    const user = await claim("auth", "codespaces-user", id);
    const put = await call<Codespaces.PutAnswer>(
      name,
      user,
      "PUT",
      "/secrets/MINE",
      { value: await sealedAt(name, user, VALUE) },
    );
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    expect(put.body.secret).toMatchObject({
      visibility: "selected",
    });
    for (const visibility of ["all", "private"])
      expect(
        (
          await call(name, user, "PUT", "/secrets/MINE", {
            visibility,
          })
        ).status,
        visibility,
      ).toBe(422);
    const again = await call<Codespaces.PutAnswer>(
      name,
      user,
      "PUT",
      "/secrets/MINE",
      { visibility: "selected", selected: [501] },
    );
    expect(again.body.secret).toMatchObject({
      visibility: "selected",
    });
    // None selected: no machine has it.
    const start = await call<Codespaces.StartAnswer>(
      name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: 502, private: false },
    );
    expect(start.body.secrets).toEqual([]);
    // For that account alone, and never a repository's.
    expect(
      (await call("a" + String(id + 1), user, "GET", "/secrets")).status,
    ).toBe(403);
    expect(
      (
        await call(
          "r" + String(id),
          await claim("auth", "codespaces-user", id),
          "GET",
          "/secrets",
        )
      ).status,
    ).toBe(403);
  });

  it("keeps a value only sealed to the engine, bound to its level, id and name, and never answers it", async () => {
    const a = await account(fresh());
    const put = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/my_token",
      {
        value: await sealedAt(a.name, a.token, VALUE),
      },
    );
    expect(put.status).toBe(201);
    expect(put.body.secret).toMatchObject({
      name: "MY_TOKEN",
      visibility: "all",
      version: 1,
      updatedBy: 7,
      place: null,
    });
    expect(JSON.stringify(put.body)).not.toContain(VALUE);
    const listed = await call<Codespaces.Secrets>(
      a.name,
      a.token,
      "GET",
      "/secrets",
    );
    expect(listed.body.totalCount).toBe(1);
    expect(JSON.stringify(listed.body)).not.toContain(VALUE);
    const got = await call(a.name, a.token, "GET", "/secrets/MY_TOKEN");
    expect(JSON.stringify(got.body)).not.toContain(VALUE);

    const start = await call<Codespaces.StartAnswer>(
      a.name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: null, private: false },
    );
    const [only] = start.body.secrets;
    expect(only?.name).toBe("MY_TOKEN");
    expect(await opened(a.scope, "MY_TOKEN", only?.box ?? "")).toBe(VALUE);
    // Bound to its name and scope: it opens as nothing else.
    expect(await opened(a.scope, "OTHER", only?.box ?? "")).toBeUndefined();
    expect(
      await opened(
        {
          kind: "repository",
          repoId: a.scope.kind === "account" ? a.scope.accountId : 0,
        },
        "MY_TOKEN",
        only?.box ?? "",
      ),
    ).toBeUndefined();

    // Set again: a new box and the next version.
    const again = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/MY_TOKEN",
      {
        value: await sealedAt(a.name, a.token, VALUE + "2"),
      },
    );
    expect(again.status).toBe(200);
    expect(again.body.secret.version).toBe(2);
  });

  it("still answers once started without its name, which it keeps from before", async () => {
    const id = fresh();
    const a = await account(id);
    const put = await call(a.name, a.token, "PUT", "/secrets/KEPT", {
      value: { value: VALUE },
    });
    expect(put.status).toBe(201);
    // Started by its id alone, it has no name, and calls by name after that find it as it is.
    const unnamed = () =>
      env.KeysDomain.get(
        env.KeysDomain.idFromString(
          env.KeysDomain.idFromName(a.name).toString(),
        ),
      );
    await runInDurableObject(unnamed(), (_d, state: DurableObjectState) => {
      state.abort("started again without its name");
    }).catch(() => undefined);
    await runInDurableObject(unnamed(), (_d, state: DurableObjectState) => {
      expect(state.id.name).toBeUndefined();
    });
    const kept = await call(a.name, a.token, "GET", "/secrets/KEPT");
    expect(kept.status).toBe(200);
    const { token } = await account(id + 100_000);
    expect((await call(a.name, token, "GET", "/secrets/KEPT")).status).not.toBe(
      200,
    );
  });

  it("opens a value sealed to this level's public key, as gh seals one, and refuses another level's key", async () => {
    const a = await account(fresh());
    const b = await account(fresh());
    const key = await call<Codespaces.PublicKey>(
      a.name,
      a.token,
      "GET",
      "/public-key",
    );
    expect(key.status).toBe(200);
    const pk = unb64(key.body.key);
    if (pk === undefined) throw new Error("no key");
    const encrypted = b64(sealTo(encoder.encode(VALUE), pk));
    const put = await call(a.name, a.token, "PUT", "/secrets/SEALED", {
      value: { encrypted, keyId: key.body.keyId },
    });
    expect(put.status).toBe(201);
    const start = await call<Codespaces.StartAnswer>(
      a.name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: null, private: false },
    );
    expect(
      await opened(a.scope, "SEALED", start.body.secrets[0]?.box ?? ""),
    ).toBe(VALUE);

    // b's own key is another: a's box, or a's key_id, doesn't set a secret at b.
    const bKey = await call<Codespaces.PublicKey>(
      b.name,
      b.token,
      "GET",
      "/public-key",
    );
    expect(bKey.body.key).not.toBe(key.body.key);
    const wrong = await call(b.name, b.token, "PUT", "/secrets/SEALED", {
      value: { encrypted, keyId: bKey.body.keyId },
    });
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).not.toContain(VALUE);
  });

  it("answers only auth's claim for this very account", async () => {
    const id = fresh();
    const name = "a" + String(id);
    for (const token of [
      await claim("auth", "codespaces", id + 1),
      await claim("repo", "codespaces", id),
    ])
      expect((await call(name, token, "GET", "/secrets")).status).toBe(403);
    // A claim of no accepted issuer or purpose never gets past the route.
    for (const token of [
      await claim("mcp", "codespaces", id),
      await claim("auth", "keys", id),
    ])
      expect((await call(name, token, "GET", "/secrets")).status).toBe(401);
    // A start's claim reads a start, and nothing else.
    const start = await claim("api", "codespaces-start", 1);
    expect((await call(name, start, "GET", "/secrets")).status).toBe(401);
    const manage = await claim("auth", "codespaces", id);
    expect(
      (
        await call(name, manage, "POST", "/start", {
          repoId: null,
          private: false,
        })
      ).status,
    ).toBe(401);
  });

  it("gives a start what GitHub's visibility gives, and no box for a secret with a place", async () => {
    const a = await account(fresh());
    const put = async (name: string, body: Record<string, unknown>) =>
      call(a.name, a.token, "PUT", "/secrets/" + name, {
        value: await sealedAt(a.name, a.token, VALUE),
        ...body,
      });
    await put("ALL", {});
    await put("PRIV", { visibility: "private" });
    await put("SEL", { selected: [501, 502] });
    await put("ANTHROPIC_AUTH_TOKEN", { place: WHERE });
    await put(Codespaces.LOGIN_NAME, {});
    const names = async (repoId: number | null, isPrivate: boolean) =>
      (
        await call<Codespaces.StartAnswer>(
          a.name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/start",
          { repoId, private: isPrivate },
        )
      ).body.secrets;
    expect((await names(null, false)).map((s) => s.name)).toEqual([
      "ALL",
      "ANTHROPIC_AUTH_TOKEN",
    ]);
    expect((await names(600, true)).map((s) => s.name)).toEqual([
      "ALL",
      "ANTHROPIC_AUTH_TOKEN",
      "PRIV",
    ]);
    expect((await names(501, false)).map((s) => s.name)).toEqual([
      "ALL",
      "ANTHROPIC_AUTH_TOKEN",
      "SEL",
    ]);
    const placed = (await names(null, false)).find(
      (s) => s.name === "ANTHROPIC_AUTH_TOKEN",
    );
    expect(placed).toMatchObject({ box: null, place: WHERE });

    // Only a selected one's repositories change: the others would keep the secret, whatever the list said.
    for (const name of ["ALL", "PRIV"])
      for (const [method, at, body] of [
        ["DELETE", "/600", undefined],
        ["PUT", "/600", undefined],
        ["PUT", "", { repoIds: [] }],
      ] as const)
        expect(
          (
            await call(
              a.name,
              a.token,
              method,
              "/secrets/" + name + "/repositories" + at,
              body,
            )
          ).status,
        ).toBe(409);

    // Selection: set, add, remove, read; gone with its secret.
    await call(a.name, a.token, "PUT", "/secrets/SEL/repositories", {
      repoIds: [700],
    });
    await call(
      a.name,
      a.token,
      "PUT",
      "/secrets/SEL/repositories/701",
      undefined,
    );
    await call(
      a.name,
      a.token,
      "DELETE",
      "/secrets/SEL/repositories/700",
      undefined,
    );
    const sel = await call<Codespaces.Selected>(
      a.name,
      a.token,
      "GET",
      "/secrets/SEL/repositories",
    );
    expect(sel.body).toEqual({ totalCount: 1, repoIds: [701] });
    const listed = await call<Codespaces.Secrets>(
      a.name,
      a.token,
      "GET",
      "/secrets",
    );
    expect(
      listed.body.secrets.map((s) => [s.name, s.visibility]),
    ).toContainEqual(["SEL", "selected"]);
    expect((await call(a.name, a.token, "DELETE", "/secrets/SEL")).status).toBe(
      204,
    );
    expect(
      (await call(a.name, a.token, "GET", "/secrets/SEL/repositories")).status,
    ).toBe(404);
  });

  it("holds GitHub's names and caps", async () => {
    const a = await account(fresh());
    for (const bad of [
      "GITHUB_X",
      "1ABC",
      "GITHOST_API",
      "GITHOSTD_DOOR_KEY",
      "claude_env_file",
      // What a program reads for something else: lib's one rule refuses it as a value is set.
      "LD_PRELOAD",
      "HTTPS_PROXY",
    ])
      expect(
        (
          await call(a.name, a.token, "PUT", "/secrets/" + bad, {
            value: await sealedAt(a.name, a.token, "x"),
          })
        ).status,
      ).toBe(422);
    expect(
      (
        await call(a.name, a.token, "PUT", "/secrets/BIG", {
          value: await sealedAt(
            a.name,
            a.token,
            "x".repeat(Codespaces.MAX_SECRET_BYTES + 1),
          ),
        })
      ).status,
    ).toBe(422);
    // A change of the rest only, of a secret that isn't there, is 404.
    expect(
      (
        await call(a.name, a.token, "PUT", "/secrets/NOPE", {
          visibility: "all",
        })
      ).status,
    ).toBe(404);
  });
});

describe("a repository's codespace secrets", () => {
  it("answers only Repo's claim, and every secret is for the whole repository", async () => {
    const repoId = fresh();
    const name = "r" + String(repoId);
    const token = await claim("repo", "codespaces", 7);
    const put = await call<Codespaces.PutAnswer>(
      name,
      token,
      "PUT",
      "/secrets/DEPLOY",
      {
        value: await sealedAt(name, token, VALUE),
        visibility: "selected",
        selected: [1],
      },
    );
    expect(put.status).toBe(201);
    expect(put.body.secret.visibility).toBe("all");
    expect(
      (
        await call(
          name,
          await claim("auth", "codespaces", repoId),
          "GET",
          "/secrets",
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(name, token, "GET", "/secrets/DEPLOY/repositories")).status,
    ).toBe(404);
    const start = await call<Codespaces.StartAnswer>(
      name,
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId, private: true },
    );
    expect(
      await opened(
        { kind: "repository", repoId },
        "DEPLOY",
        start.body.secrets[0]?.box ?? "",
      ),
    ).toBe(VALUE);
  });
});

describe("a held-back secret goes somewhere new, or into machines, only with its value again", () => {
  it.each([
    ["a person's", "auth", "codespaces-user", "a"],
    ["an organization's", "auth", "codespaces", "a"],
    ["a repository's", "repo", "codespaces", "r"],
  ] as const)("%s", async (_level, iss, purpose, prefix) => {
    const id = fresh();
    const token = await claim(iss, purpose, id);
    const path = "/secrets/ANTHROPIC_AUTH_TOKEN";
    const put = (body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(prefix + String(id), token, "PUT", path, {
        ...body,
      });
    const value = { value: VALUE };
    const twoHosts = { ...WHERE, hosts: ["api.example.com", "b.example.com"] };
    const oneCall = {
      ...WHERE,
      calls: [{ name: "me", method: "GET", path: "/v1/me" }],
    };
    expect((await put({ value })).status).toBe(201);
    // Holding it back, then narrowing where it goes, host by host and call by call.
    for (const place of [twoHosts, WHERE, oneCall])
      expect((await put({ place })).status, JSON.stringify(place)).toBe(200);
    for (const place of [
      null,
      WHERE,
      { ...oneCall, hosts: ["other.example.net"] },
      { ...oneCall, headers: [{ header: "x-other", how: "bare" }] },
    ]) {
      const refused = await put({ place });
      expect(refused.status, JSON.stringify(place)).toBe(422);
      expect(refused.body).toMatchObject({ type: "value-needed" });
    }
    const now = await call<Codespaces.SecretVal>(
      prefix + String(id),
      token,
      "GET",
      path,
    );
    expect(now.body.place).toEqual(oneCall);
    // With the value, anywhere its setter says.
    expect((await put({ value, place: twoHosts })).body.secret.place).toEqual(
      twoHosts,
    );
    expect((await put({ value, place: null })).body.secret.place).toBeNull();
  });
});

describe("only Claude's credentials are held back: anything else is saved as a key (#757)", () => {
  it.each([
    ["a person's", "auth", "codespaces-user", "a"],
    ["an organization's", "auth", "codespaces", "a"],
    ["a repository's", "repo", "codespaces", "r"],
  ] as const)("%s", async (_level, iss, purpose, prefix) => {
    const id = fresh();
    const token = await claim(iss, purpose, id);
    const put = (body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(
        prefix + String(id),
        token,
        "PUT",
        "/secrets/CLOUDFLARE_API_TOKEN",
        body,
      );
    const refused = { status: 422, body: { type: "save-a-key" } };
    const value = { value: VALUE };
    expect(await put({ value, place: WHERE })).toMatchObject(refused);
    // Saved as a secret like any other, it can't be held back later either.
    expect((await put({ value, place: null })).status).toBe(201);
    expect(await put({ place: WHERE })).toMatchObject(refused);
    // One held back before the rule stays so, given a new value too, until its setter says otherwise.
    await runInDurableObject(
      env.KeysDomain.getByName(prefix + String(id)),
      (_held: unknown, state: DurableObjectState) => {
        // The log's trigger wants an act to write under, and nobody did this one.
        state.storage.sql
          .exec(
            "DROP TRIGGER audit_codespaces_secrets_au; UPDATE codespaces_secrets SET place = ?",
            JSON.stringify(WHERE),
          )
          .toArray();
      },
    );
    expect((await put({ value })).body.secret.place).toEqual(WHERE);
    expect((await put({ value, place: null })).body.secret.place).toBeNull();
  });
});

describe("a secret held back for githost itself is refused as it's saved: no agent would ever get it (#772)", () => {
  it.each([
    ["a person's", "auth", "codespaces-user", "a"],
    ["an organization's", "auth", "codespaces", "a"],
    ["a repository's", "repo", "codespaces", "r"],
  ] as const)("%s", async (_level, iss, purpose, prefix) => {
    const id = fresh();
    const token = await claim(iss, purpose, id);
    const own = "githost.example.com";
    await runInDurableObject(
      env.KeysDomain.getByName(prefix + String(id)),
      (held) => {
        Object.defineProperty(held, "env", {
          value: {
            ...env,
            PUBLIC_ORIGIN: "https://" + own,
            OWN_HOSTS: own + ",api." + own,
          },
        });
      },
    );
    const put = (hosts: readonly string[]) =>
      call(prefix + String(id), token, "PUT", "/secrets/ANTHROPIC_AUTH_TOKEN", {
        value: { value: VALUE },
        place: { ...WHERE, hosts },
      });
    for (const hosts of [[own], ["api.example.com", "api." + own]])
      expect(await put(hosts)).toMatchObject({
        status: 422,
        body: { type: "own-address" },
      });
    // Another githost beside it is a service like any other.
    expect((await put(["try." + own])).status).toBe(201);
  });
});

describe("a new model login is held back to Anthropic's API unless its setter says otherwise", () => {
  it.each([
    ["an organization's", "auth", "a"],
    ["a repository's", "repo", "r"],
  ] as const)("%s", async (_level, iss, prefix) => {
    const id = fresh();
    const token = await claim(iss, "codespaces", id);
    const path = "/secrets/ANTHROPIC_API_KEY";
    const put = (body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(prefix + String(id), token, "PUT", path, {
        value: { value: VALUE },
        ...body,
      });
    const made = await put({});
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatchObject({
      agents: "all",
      place: {
        hosts: ["api.anthropic.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
      },
    });
    const start = await call<Codespaces.StartAnswer>(
      prefix + String(id),
      await claim("api", "codespaces-start", 1),
      "POST",
      "/start",
      { repoId: id, private: true },
    );
    expect(start.body.secrets.map((s) => s.name)).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
    expect(start.body.secrets[0]?.box).toBeNull();
    // Setting the value again keeps the place it has, whatever the default.
    expect((await put({ place: null })).body.secret.place).toBeNull();
    expect((await put({})).body.secret.place).toBeNull();
  });
});

describe("a person's secrets, by agent, and held back (access.md §5, the wiki's How-an-agent-uses-a-key-it-never-sees)", () => {
  const AGENT = 2 ** 40 + 11;
  const OTHER = 2 ** 40 + 12;

  /** A person's own account, on auth's `codespaces-user` claim. */
  async function person() {
    const id = fresh();
    const name = "a" + String(id);
    const token = await claim("auth", "codespaces-user", id);
    const put = (secret: string, body: Record<string, unknown>) =>
      call<Codespaces.PutAnswer>(name, token, "PUT", "/secrets/" + secret, {
        ...body,
      });
    const start = async (agentId: number | null, repoId: number | null = 501) =>
      (
        await call<Codespaces.StartAnswer>(
          name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/start",
          { repoId, private: false, agentId },
        )
      ).body.secrets;
    const use = async (secret: string, agentId: number, repoId = 501) =>
      (
        await call<Codespaces.UseAnswer>(
          name,
          await claim("api", "codespaces-start", 1),
          "POST",
          "/use",
          { name: secret, repoId, private: false, agentId },
        )
      ).body;
    return { id, name, token, put, start, use };
  }

  it("gives the person themself every one of theirs for the repository, whichever agents it's for", async () => {
    const p = await person();
    const put = (name: string, body: Record<string, unknown> = {}) =>
      p.put(name, { value: { value: VALUE }, selected: [501], ...body });
    expect((await put("MINE")).status).toBe(201);
    expect((await put("ANTHROPIC_AUTH_TOKEN", { place: WHERE })).status).toBe(
      201,
    );
    const ask = async <T>(path: string, body: Record<string, unknown>) =>
      await call<T>(
        p.name,
        await claim("api", "codespaces-start", p.id),
        "POST",
        path,
        { private: false, ...body },
      );
    const names = async (repoId: number | null, person?: unknown) =>
      (
        await ask<Codespaces.StartAnswer>("/start", { repoId, person })
      ).body.secrets.map((s) => [s.name, s.box === null]);
    // For none of their agents, until they choose.
    expect(await names(501)).toEqual([]);
    expect(await names(501, true)).toEqual([
      ["ANTHROPIC_AUTH_TOKEN", true],
      ["MINE", false],
    ]);
    expect(await names(502, true)).toEqual([]);
    const use = async (repoId: number, person?: true) =>
      (
        await ask<Codespaces.UseAnswer>("/use", {
          name: "ANTHROPIC_AUTH_TOKEN",
          repoId,
          person,
        })
      ).body.may;
    expect(await use(501, true)).toBe(true);
    expect(await use(501)).toBe(false);
    expect(await use(502, true)).toBe(false);
    expect((await ask("/start", { repoId: 501, person: "yes" })).status).toBe(
      422,
    );
  });

  it("says what's chosen for an agent beyond its repository, and gives it where it may write in any of those", async () => {
    const p = await person();
    const put = (name: string, body: Record<string, unknown>) =>
      p.put(name, { value: { value: VALUE }, ...body });
    const many = Array.from({ length: 21 }, (_, i) => 600 + i);
    await put("HERE", { selected: [501], selectedAgents: [AGENT] });
    await put("THERE", { selected: [502, 503], selectedAgents: [AGENT] });
    await put("EVERYONES", { selected: [503], agents: "all" });
    await put("NOWHERE", { selected: [], selectedAgents: [AGENT] });
    await put("MANY", { selected: many, selectedAgents: [AGENT] });
    await put("OTHERS", { selected: [502], selectedAgents: [OTHER] });
    const ask = async <T>(path: string, body: Record<string, unknown>) =>
      await call<T>(
        p.name,
        await claim("api", "codespaces-start", AGENT),
        "POST",
        path,
        body,
      );
    const chosen = async (repoId: number | null, name: string | null = null) =>
      (
        await ask<Codespaces.ChosenAnswer>("/chosen", {
          agentId: AGENT,
          repoId,
          name,
        })
      ).body.secrets;
    expect(await chosen(501)).toEqual([
      { name: "MANY", byName: true, repoIds: many.slice(0, 20), more: true },
      { name: "NOWHERE", byName: true, repoIds: [], more: false },
      { name: "THERE", byName: true, repoIds: [502, 503], more: false },
    ]);
    // Where nothing says where it's working, those for all of their agents too.
    expect((await chosen(null)).slice(0, 2)).toEqual([
      { name: "EVERYONES", byName: false, repoIds: [503], more: false },
      { name: "HERE", byName: true, repoIds: [501], more: false },
    ]);
    expect((await chosen(null, "THERE")).map((s) => s.name)).toEqual(["THERE"]);
    const given = async (repoId: number | null, alsoIn: readonly number[]) =>
      (
        await ask<Codespaces.StartAnswer>("/start", {
          repoId,
          private: false,
          agentId: AGENT,
          alsoIn,
        })
      ).body.secrets.map((s) => s.name);
    expect(await given(501, [503])).toEqual(["HERE", "THERE"]);
    expect(await given(null, [503])).toEqual(["EVERYONES", "THERE"]);
    expect(await given(null, [502])).toEqual(["THERE"]);
    expect(await given(null, [])).toEqual([]);
    expect(
      (
        await ask("/start", {
          repoId: null,
          private: false,
          agentId: AGENT,
          alsoIn: many,
        })
      ).status,
    ).toBe(422);
    // A start's question alone.
    expect(
      (
        await call(p.name, p.token, "POST", "/chosen", {
          agentId: AGENT,
          repoId: null,
          name: null,
        })
      ).status,
    ).toBe(401);
  });

  it("asks Anthropic whether it takes a Claude API key, and keeps none it refuses", async () => {
    const p = await person();
    const save = (key: string, more: Record<string, unknown> = {}) =>
      p.put("ANTHROPIC_API_KEY", {
        value: { value: key },
        selected: [501],
        ...more,
      });
    const refused = await save("sk-ant-stand-in-refused");
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      type: "key-refused",
      message: "Anthropic refused this key: invalid x-api-key …",
    });
    // Into machines, it's a Claude key all the same.
    expect(
      (await save("sk-ant-stand-in-refused", { place: null })).status,
    ).toBe(422);
    expect((await save("sk-ant-stand-in a b")).body).toMatchObject({
      type: "key-refused",
    });
    // None of those was kept: this one is new. An Anthropic that's away says nothing about the key.
    expect((await save("sk-ant-stand-in-away\n")).status).toBe(201);
    expect((await save("sk-ant-stand-in-good\n")).status).toBe(200);
    // Refused in place of a good one, the good one stays.
    expect((await save("sk-ant-stand-in-refused")).status).toBe(422);
    expect((await p.start(AGENT)).map((s) => s.name)).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
    // A save that waited on Anthropic never lands over one made since.
    const slow = save("sk-ant-stand-in-slow");
    await new Promise((done) => setTimeout(done, 200));
    expect((await save("sk-ant-stand-in-newer")).status).toBe(200);
    expect(await slow).toMatchObject({
      status: 409,
      body: { type: "changed" },
    });
    // A gateway's key under the same name is never Anthropic's to judge, nor is another secret.
    const gateway = {
      hosts: ["gateway.example.com"],
      headers: [{ header: "x-api-key", how: "bare" }],
      calls: null,
    };
    expect((await save("stand-in-refused", { place: gateway })).status).toBe(
      200,
    );
    expect(
      (
        await p.put("OTHER_KEY", {
          value: { value: "sk-ant-stand-in-refused" },
        })
      ).status,
    ).toBe(201);
  });

  it("starts the model login for all their agents, held back to Anthropic's API, and anything else for none", async () => {
    const p = await person();
    const key = await p.put("ANTHROPIC_API_KEY", {
      value: { value: "sk-ant-api03-" + "k".repeat(40) },
      selected: [501],
    });
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    expect(key.body.secret).toMatchObject({
      agents: "all",
      place: {
        hosts: ["api.anthropic.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
      },
    });
    // For all of them, it can't be taken from one, who would keep it; chosen first, it can.
    const at = "/secrets/ANTHROPIC_API_KEY/agents";
    const take = () =>
      call(p.name, p.token, "DELETE", at + "/" + String(AGENT));
    expect((await take()).status).toBe(409);
    const other = await p.put("CLOUDFLARE_API_TOKEN", {
      value: { value: VALUE },
      selected: [501],
    });
    expect(other.body.secret).toMatchObject({
      agents: "selected",
      place: null,
    });
    // Only the model login reaches an agent, as a stand-in to be: no box, a shape.
    const got = await p.start(AGENT);
    expect(got.map((s) => s.name)).toEqual(["ANTHROPIC_API_KEY"]);
    expect(got[0]).toMatchObject({ box: null });
    expect(got[0]?.shape?.prefix).toBe("sk-ant-api03-");
    await call(p.name, p.token, "PUT", at, { agentIds: [AGENT, OTHER] });
    expect((await take()).status).toBe(204);
    expect(await p.start(AGENT)).toEqual([]);
    // Saying otherwise in the same PUT is the setter's choice.
    const plain = await p.put("ANTHROPIC_AUTH_TOKEN", {
      value: { value: VALUE },
      agents: "all",
      place: null,
      selected: [501],
    });
    expect(plain.body.secret).toMatchObject({ agents: "all", place: null });
  });

  it("gives a secret to the agents chosen, and a start or a use to no other", async () => {
    const p = await person();
    await p.put("ANTHROPIC_AUTH_TOKEN", {
      value: { value: VALUE },
      selected: [501],
      selectedAgents: [AGENT],
      place: WHERE,
    });
    expect((await p.start(AGENT)).map((s) => s.name)).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
    ]);
    expect(await p.start(OTHER)).toEqual([]);
    // The key door's ask: the box while it applies to that start, refused from the moment it doesn't.
    const may = await p.use("ANTHROPIC_AUTH_TOKEN", AGENT);
    expect(may).toMatchObject({ may: true, place: WHERE });
    if (!may.may) throw new Error("refused");
    expect(
      await opened(
        { kind: "account", accountId: p.id },
        "ANTHROPIC_AUTH_TOKEN",
        may.box,
      ),
    ).toBe(VALUE);
    expect(await p.use("ANTHROPIC_AUTH_TOKEN", OTHER)).toMatchObject({
      may: false,
    });
    expect(await p.use("ANTHROPIC_AUTH_TOKEN", AGENT, 999)).toMatchObject({
      may: false,
    });
    await call(
      p.name,
      p.token,
      "DELETE",
      "/secrets/ANTHROPIC_AUTH_TOKEN/agents/" + String(AGENT),
    );
    expect(await p.use("ANTHROPIC_AUTH_TOKEN", AGENT)).toMatchObject({
      may: false,
    });
    // Given again, then no longer held back: a use is refused (its value reaches a machine only at a start).
    await call(p.name, p.token, "PUT", "/secrets/ANTHROPIC_AUTH_TOKEN/agents", {
      agentIds: [AGENT],
    });
    expect(await p.use("ANTHROPIC_AUTH_TOKEN", AGENT)).toMatchObject({
      may: true,
    });
    await p.put("ANTHROPIC_AUTH_TOKEN", {
      value: { value: VALUE },
      place: null,
    });
    expect(await p.use("ANTHROPIC_AUTH_TOKEN", AGENT)).toMatchObject({
      may: false,
    });
    const listed = await call<Codespaces.SelectedAgents>(
      p.name,
      p.token,
      "GET",
      "/secrets/ANTHROPIC_AUTH_TOKEN/agents",
    );
    expect(listed.body).toEqual({
      totalCount: 1,
      agentIds: [AGENT],
      passedOn: false,
    });
  });

  it("says which secrets an agent uses, and gives a newly made one the named secrets in one call", async () => {
    const p = await person();
    await p.put("ANTHROPIC_API_KEY", {
      value: { value: VALUE },
      selected: [501],
    });
    await p.put("DEPLOY", {
      value: { value: VALUE },
      selected: [501],
      selectedAgents: [AGENT],
    });
    await p.put("OTHER", { value: { value: VALUE }, selected: [501] });
    const forAgent = async (agentId: number) =>
      (
        await call<Codespaces.AgentSecrets>(
          p.name,
          p.token,
          "GET",
          "/agents/" + String(agentId),
        )
      ).body.secrets.map((s) => s.name);
    expect(await forAgent(AGENT)).toEqual(["ANTHROPIC_API_KEY", "DEPLOY"]);
    expect(await forAgent(OTHER)).toEqual(["ANTHROPIC_API_KEY"]);
    const gave = await call(
      p.name,
      p.token,
      "POST",
      "/agents/" + String(OTHER) + "/select",
      {
        names: ["deploy", "ANTHROPIC_API_KEY"],
        makerId: null,
      },
    );
    expect(gave.status).toBe(204);
    expect(await forAgent(OTHER)).toEqual(["ANTHROPIC_API_KEY", "DEPLOY"]);
    // A name that isn't there gives nothing at all.
    const none = await call(
      p.name,
      p.token,
      "POST",
      "/agents/" + String(OTHER + 1) + "/select",
      {
        names: ["OTHER", "MISSING"],
        makerId: null,
      },
    );
    expect(none.status).toBe(404);
    expect(await forAgent(OTHER + 1)).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("says in its list whether each secret is selected for no agent, one or several", async () => {
    const p = await person();
    await p.put("EVERY", { value: { value: VALUE }, agents: "all" });
    await p.put("NONE", { value: { value: VALUE }, agents: "selected" });
    await p.put("DEPLOY", {
      value: { value: VALUE },
      selectedAgents: [AGENT, OTHER, OTHER + 1],
    });
    await p.put("ONE", { value: { value: VALUE }, selectedAgents: [AGENT] });
    const listed = await call<Codespaces.Secrets>(
      p.name,
      p.token,
      "GET",
      "/secrets",
    );
    expect(
      listed.body.secrets.map((x) => [x.name, x.agents, x.selectedAgents]),
    ).toEqual([
      ["DEPLOY", "selected", "several"],
      ["EVERY", "all", 0],
      ["NONE", "selected", 0],
      ["ONE", "selected", 1],
    ]);
  });

  it("says in its list which secrets are for no repository, so nobody gets them", async () => {
    const p = await person();
    await p.put("NOWHERE", { value: { value: VALUE }, visibility: "selected" });
    await p.put("SOMEWHERE", {
      value: { value: VALUE },
      visibility: "selected",
      selected: [501],
    });
    const listed = await call<Codespaces.Secrets>(
      p.name,
      p.token,
      "GET",
      "/secrets",
    );
    expect(listed.body.secrets.map((x) => [x.name, x.forNoRepo])).toEqual([
      ["NOWHERE", true],
      ["SOMEWHERE", false],
    ]);
  });

  it("lets an agent give what it makes only what it uses, and takes that back with its own", async () => {
    const p = await person();
    const [A, B, C, D] = [AGENT, OTHER, OTHER + 1, OTHER + 2] as const;
    await p.put("EVERY", { value: { value: VALUE }, agents: "all" });
    await p.put("DEPLOY", { value: { value: VALUE }, selectedAgents: [A] });
    await p.put("PRIVATE", { value: { value: VALUE }, selectedAgents: [D] });
    const gives = (makerId: number | null, to: number, names: string[]) =>
      call(p.name, p.token, "POST", "/agents/" + String(to) + "/select", {
        names,
        makerId,
      });
    const uses = async (id: number): Promise<string[]> =>
      (
        await call<Codespaces.AgentSecrets>(
          p.name,
          p.token,
          "GET",
          "/agents/" + String(id),
        )
      ).body.secrets.map((s) => s.name);
    const one = (method: string, id: number) =>
      call(p.name, p.token, method, "/secrets/DEPLOY/agents/" + String(id));

    // One it doesn't use answers as one that isn't there, and nothing of the list is given.
    const refused = await gives(A, B, ["DEPLOY", "PRIVATE"]);
    const missing = await gives(A, B, ["DEPLOY", "MISSING"]);
    expect([refused.status, missing.status]).toEqual([403, 403]);
    expect(JSON.stringify(missing.body)).toBe(
      JSON.stringify(refused.body).replace("PRIVATE", "MISSING"),
    );
    expect(await uses(B)).toEqual(["EVERY"]);
    // A maker is an agent or the person, said either way.
    expect(
      (
        await call(
          p.name,
          p.token,
          "POST",
          "/agents/" + String(B) + "/select",
          { names: ["DEPLOY"] },
        )
      ).status,
    ).toBe(422);

    expect((await gives(A, B, ["DEPLOY", "EVERY"])).status).toBe(204);
    expect((await gives(B, C, ["DEPLOY"])).status).toBe(204);
    expect((await gives(A, D, ["DEPLOY"])).status).toBe(204);
    // In place of the one it had. The person gives D both, too.
    expect(await uses(D)).toEqual(["DEPLOY", "EVERY"]);
    expect((await one("PUT", D)).status).toBe(204);
    await call(p.name, p.token, "PUT", "/secrets/PRIVATE/agents/" + String(D));
    expect(await uses(C)).toEqual(["DEPLOY", "EVERY"]);
    expect(
      (await call(p.name, p.token, "GET", "/secrets/DEPLOY/agents")).body,
    ).toEqual({ totalCount: 4, agentIds: [A, B, C, D], passedOn: true });

    // Taken from A, it goes from B and C below it, and stays with D, by the person.
    expect((await one("DELETE", A)).status).toBe(204);
    expect(await uses(A)).toEqual(["EVERY"]);
    expect(await uses(B)).toEqual(["EVERY"]);
    expect(await uses(C)).toEqual(["EVERY"]);
    expect(await uses(D)).toEqual(["DEPLOY", "EVERY", "PRIVATE"]);
    expect(await p.start(C)).toEqual([]);
    // Given to A again, it gives nothing back below.
    await one("PUT", A);
    expect(await uses(B)).toEqual(["EVERY"]);

    // An exact list is exactly who has it. Someone the person leaves out has it by nobody.
    await gives(A, B, ["DEPLOY"]);
    await gives(B, C, ["DEPLOY"]);
    await call(p.name, p.token, "PUT", "/secrets/DEPLOY/agents", {
      agentIds: [A, C],
    });
    expect(await uses(A)).toEqual(["DEPLOY", "EVERY"]);
    expect(await uses(B)).toEqual(["EVERY"]);
    expect(await uses(C)).toEqual(["DEPLOY", "EVERY"]);
    expect(
      (await call(p.name, p.token, "GET", "/secrets/DEPLOY/agents")).body,
    ).toEqual({ totalCount: 2, agentIds: [A, C], passedOn: false });
    // An agent whose making is tried again has what that try names, and nothing of the first's.
    await gives(A, B, ["DEPLOY"]);
    await gives(A, B, []);
    expect(await uses(B)).toEqual(["EVERY"]);
    // C has it by the person now, whatever becomes of A.
    await one("DELETE", A);
    expect(await uses(C)).toEqual(["DEPLOY", "EVERY"]);
  });

  it("takes no agent choice or place for the Remote Control login, which goes by each agent's Remote Control", async () => {
    const p = await person();
    const LOGIN = Codespaces.LOGIN_NAME;
    const made = await p.put(LOGIN, { value: { value: VALUE } });
    expect(made.body.secret).toMatchObject({ agents: "all", place: null });
    for (const body of [
      { agents: "selected" },
      { selectedAgents: [AGENT] },
      { place: WHERE },
    ])
      expect((await p.put(LOGIN, body)).status).toBe(422);
    const at = "/secrets/" + LOGIN + "/agents";
    const one = at + "/" + String(AGENT);
    const statuses = [
      await call(p.name, p.token, "PUT", at, { agentIds: [AGENT] }),
      await call(p.name, p.token, "PUT", one),
      await call(p.name, p.token, "DELETE", one),
    ].map((r) => r.status);
    expect(statuses).toEqual([422, 422, 422]);
    const again = await p.put(LOGIN, { value: { value: VALUE } });
    expect(again.body.secret).toMatchObject({ agents: "all", place: null });
  });

  it("keeps agents a person's own: an organization's secret takes no agent selection", async () => {
    const a = await account(fresh());
    const refused = await call(a.name, a.token, "PUT", "/secrets/ORG_TOKEN", {
      value: { value: VALUE },
      selectedAgents: [AGENT],
    });
    expect(refused.status).toBe(422);
    const made = await call<Codespaces.PutAnswer>(
      a.name,
      a.token,
      "PUT",
      "/secrets/ORG_TOKEN",
      {
        value: { value: VALUE },
      },
    );
    expect(made.body.secret).toMatchObject({ agents: "all", place: null });
    expect([401, 403]).toContain(
      (await call(a.name, a.token, "GET", "/secrets/ORG_TOKEN/agents")).status,
    );
  });
});

describe("the audit log of a level's secrets", () => {
  const OTHER = 2 ** 40 + 12;
  /** What object `name`'s own log says, oldest first, and the Tenants its copies wait for. */
  const logOf = (
    name: string,
  ): Promise<{ entries: readonly Audit.Entry[]; homes: readonly number[] }> =>
    runInDurableObject(
      env.KeysDomain.getByName(name),
      (_i: unknown, state: DurableObjectState) => ({
        entries: AuditSql.selectAfter(state.storage.sql, 0, 200).map(
          (r) => r.entry,
        ),
        homes: [
          ...new Set(
            AuditSql.selectOut(state.storage.sql, 100).map((c) => c.home),
          ),
        ],
      }),
    );
  const shown = (entries: readonly Audit.Entry[]) =>
    entries.map((e) => [e.what, e.who?.id ?? null, e.before, e.after]);
  const user = async (id: number) => ({
    name: "a" + String(id),
    token: await claim("auth", "codespaces-user", id),
  });

  it("says who set a person's secret, each repository and agent given or taken away, and nothing for what stayed", async () => {
    const id = fresh();
    const { name, token } = await user(id);
    const at = "/secrets/MINE";
    await call(name, token, "PUT", at, {
      value: { value: VALUE },
      selected: [501, 502],
    });
    await call(name, token, "PUT", at + "/repositories", {
      repoIds: [502, 503],
    });
    // The same list, and the same secret with no new value: nothing changed.
    await call(name, token, "PUT", at + "/repositories", {
      repoIds: [502, 503],
    });
    await call(name, token, "PUT", at, {});
    await call(name, token, "PUT", at, { value: { value: VALUE + "2" } });
    await call(name, token, "PUT", at + "/agents/" + String(OTHER));
    await call(name, token, "DELETE", at + "/agents/" + String(OTHER));
    // Its selections go with it, and its own entry stands for them.
    await call(name, token, "DELETE", at);
    const { entries, homes } = await logOf(name);
    const secret = (version: number) => ({
      name: "MINE",
      for: "codespaces",
      version,
      visibility: "selected",
      agents: "selected",
      where: null,
    });
    const use = { name: "MINE", for: "codespaces" };
    expect(shown(entries)).toEqual([
      ["secret", null, null, secret(1)],
      ["secret-use", 501, null, use],
      ["secret-use", 502, null, use],
      ["secret-use", 501, use, null],
      ["secret-use", 503, null, use],
      ["secret", null, secret(1), secret(2)],
      ["secret-use", OTHER, null, use],
      ["secret-use", OTHER, use, null],
      ["secret", null, secret(2), null],
    ]);
    for (const e of entries)
      expect(e).toMatchObject({
        by: { id: 7 },
        through: { kind: "signed-in" },
        on: { kind: "account", id },
      });
    expect(JSON.stringify(entries)).not.toContain(VALUE);
    // The person's own Tenant.
    expect(homes).toEqual([id]);
  });

  it("refuses a change nobody is said to have made, and keeps what stood", async () => {
    const id = fresh();
    const { name, token } = await user(id);
    await call(name, token, "PUT", "/secrets/MINE", {
      value: { value: VALUE },
    });
    const nobody = await call(name, token, "DELETE", "/secrets/MINE", {
      actor: null,
    });
    expect(nobody.status).toBe(400);
    await runInDurableObject(
      env.KeysDomain.getByName(name),
      (_i: unknown, state: DurableObjectState) => {
        expect(() =>
          state.storage.sql.exec("DELETE FROM codespaces_secrets"),
        ).toThrow(/NOT NULL/);
      },
    );
    expect((await call(name, token, "GET", "/secrets/MINE")).status).toBe(200);
  });

  it("writes nothing when a login's holder writes back the login it refreshed", async () => {
    const id = fresh();
    const { name, token } = await user(id);
    await call(name, token, "PUT", "/secrets/MINE", {
      value: { value: VALUE },
    });
    await runInDurableObject(
      env.KeysDomain.getByName(name),
      (_i: unknown, state: DurableObjectState) => {
        expect(
          CodespacesSql.writeBack(state.storage.sql, "MINE", 1, "b1.x", 9),
        ).toBe(true);
      },
    );
    expect((await logOf(name)).entries).toHaveLength(1);
  });

  it("dates a value by when it was saved, not by a change of who gets it or a sign-in's renewal", async () => {
    const id = fresh();
    const scope: Codespaces.Scope = { kind: "account", accountId: id };
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(id)),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const all = CodespacesSql.migrations(() => scope);
        const dated = (name: string) => {
          const v = CodespacesSql.selectSecret(sql, name);
          return [v?.valueAt, v?.valueBy];
        };
        // From before it was kept, and before the log began: never changed, changed since but not in value, and replaced.
        applyAspectMigrations(
          state.storage,
          all.filter((m) => m.version <= 4),
        );
        for (const [name, version, updated] of [
          ["NEW", 1, 5],
          ["LIMITED", 1, 9],
          ["REPLACED", 2, 9],
        ] as const)
          sql.exec(
            "INSERT INTO codespaces_secrets (name, box, version, visibility, created_at, updated_at, updated_by, agents, shape) " +
              "VALUES (?, 'b1.x', ?, 'all', 5, ?, 7, 'all', '{}')",
            name,
            version,
            updated,
          );
        applyAspectMigrations(state.storage, [...AuditSql.migrations, ...all]);
        expect(dated("NEW")).toEqual([5, 7]);
        expect(dated("LIMITED")).toEqual([5, undefined]);
        expect(dated("REPLACED")).toEqual([undefined, undefined]);
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: 1, homes: [] },
          () => {
            const put = (now: number, by: number, box?: string) =>
              CodespacesSql.putSecret(sql, {
                name: "REPLACED",
                value:
                  box === undefined
                    ? undefined
                    : { box, shape: Codespaces.UNKNOWN_SHAPE },
                place: null,
                visibility: "private",
                agents: "all",
                now,
                by,
              });
            put(20, 8, "b1.y");
            expect(dated("REPLACED")).toEqual([20, 8]);
            put(30, 9);
            CodespacesSql.writeBack(sql, "REPLACED", 3, "b1.z", 40);
            expect(dated("REPLACED")).toEqual([20, 8]);
            // A release that doesn't keep them replaces it: the date it has is another value's.
            sql.exec(
              "UPDATE codespaces_secrets SET box = 'b1.w', version = version + 1 WHERE name = 'REPLACED'",
            );
            expect(dated("REPLACED")).toEqual([undefined, undefined]);
          },
        );
      },
    );
  });

  it("finds in its own log when a value from before that was saved, only where the log says", async () => {
    const id = fresh();
    const scope: Codespaces.Scope = { kind: "account", accountId: id };
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(id)),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const all = CodespacesSql.migrations(() => scope);
        const migrateTo = (version: number) =>
          applyAspectMigrations(state.storage, [
            ...AuditSql.migrations,
            ...all.filter((m) => m.version <= version),
          ]);
        const at = (now: number, by: number, change: () => void) =>
          AuditSql.act(
            state.storage,
            {
              actor: {
                by: { kind: "user", id: by, owner: null, chain: [] },
                through: null,
                login: null,
              },
              now,
              homes: [],
            },
            change,
          );
        const make = (
          name: string,
          version = 1,
          sealedAs: string | null = null,
        ) =>
          sql.exec(
            "INSERT INTO codespaces_secrets (name, box, version, visibility, created_at, updated_at, updated_by, agents, shape, sealed_as) " +
              "VALUES (?, 'b1.x', ?, 'all', 5, 99, 7, 'all', '{}', ?)",
            name,
            version,
            sealedAs,
          );
        const replace = (name: string) =>
          sql.exec(
            "UPDATE codespaces_secrets SET version = version + 1 WHERE name = ?",
            name,
          );
        const limit = (name: string) =>
          sql.exec(
            "UPDATE codespaces_secrets SET visibility = 'private' WHERE name = ?",
            name,
          );
        const drop = (name: string) =>
          sql.exec("DELETE FROM codespaces_secrets WHERE name = ?", name);

        // Before it recorded anything.
        migrateTo(4);
        make("STOOD", 2);
        make("STOOD_LIMITED", 2);
        make("STOOD_REPLACED", 2);
        migrateTo(6);
        at(10, 8, () => {
          for (const name of ["LIMITED", "REPLACED", "REMADE"]) make(name);
          replace("STOOD_REPLACED");
        });
        at(20, 9, () => {
          for (const name of ["REPLACED", "REMADE"]) replace(name);
          make("RESTORED", 2);
        });
        at(30, 10, () => {
          for (const name of ["STOOD_LIMITED", "LIMITED", "REPLACED"])
            limit(name);
          for (const name of ["REMADE", "RESTORED"]) drop(name);
          make("REMADE");
        });
        at(40, 11, () => {
          replace("REMADE");
          make("RESTORED", 2, "OLD_NAME");
          make("RESTORED_TWICE", 2, "OLD_NAME");
          make("RESTORED_REPLACED", 2, "OLD_NAME");
        });
        // Over the one restored before: an update, whose entry doesn't say it's a restore.
        at(50, 12, () =>
          sql.exec(
            "UPDATE codespaces_secrets SET version = 3, sealed_as = 'OLDER_NAME' WHERE name = 'RESTORED_TWICE'",
          ),
        );
        // As a new value does.
        at(60, 13, () =>
          sql.exec(
            "UPDATE codespaces_secrets SET version = 3, sealed_as = NULL WHERE name = 'RESTORED_REPLACED'",
          ),
        );
        migrateTo(7);

        const dated = Object.fromEntries(
          CodespacesSql.selectSecrets(sql, 100, 0).map((v) => [
            v.name,
            [v.valueAt, v.valueBy],
          ]),
        );
        expect(dated).toEqual({
          STOOD: [undefined, undefined],
          STOOD_LIMITED: [undefined, undefined],
          STOOD_REPLACED: [10, 8],
          // Never replaced, so as old as its secret; the log adds who.
          LIMITED: [5, 8],
          REPLACED: [20, 9],
          REMADE: [40, 11],
          RESTORED: [undefined, undefined],
          RESTORED_TWICE: [undefined, undefined],
          RESTORED_REPLACED: [60, 13],
        });
      },
    );
  });

  it("reads its log once to date them, however many secrets there are, and none of its saved keys' entries", async () => {
    const id = fresh();
    const scope: Codespaces.Scope = { kind: "account", accountId: id };
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(id)),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const all = CodespacesSql.migrations(() => scope);
        applyAspectMigrations(state.storage, [
          ...AuditSql.migrations,
          ...all.slice(0, -1),
        ]);
        const SECRETS = 100;
        const REPLACED = 20;
        const KEYS_ENTRIES = 5000;
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: 1, homes: [] },
          () => {
            sql.exec(
              "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
                "INSERT INTO codespaces_secrets (name, box, version, visibility, created_at, updated_at, updated_by, agents, shape) " +
                "SELECT 'S' || i, 'b1.x', 1, 'all', 1, 1, 7, 'all', '{}' FROM n",
              SECRETS,
            );
            for (let i = 0; i < REPLACED; i += 1)
              sql.exec("UPDATE codespaces_secrets SET version = version + 1");
            sql.exec(
              "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
                "INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', i, NULL, '{}' FROM n",
              KEYS_ENTRIES,
            );
          },
        );
        const kept = all.at(-1);
        if (kept === undefined || !("sql" in kept))
          throw new Error("the last migration is no longer SQL");
        const update = kept.sql.slice(
          kept.sql.lastIndexOf("UPDATE codespaces_secrets"),
        );
        sql.exec(
          ["value_at", "value_by", "value_version"]
            .map(
              (c) => `ALTER TABLE codespaces_secrets ADD COLUMN ${c} INTEGER`,
            )
            .join(";"),
        );
        const cursor = sql.exec(update);
        cursor.toArray();
        const entries = SECRETS * (REPLACED + 1);
        expect(cursor.rowsRead).toBeLessThan(entries * 5);
      },
    );
  });

  it("starts with what stood before it was recorded: a person's at once, a repository's when Repo says whose it is", async () => {
    const id = fresh();
    const scope: Codespaces.Scope = { kind: "account", accountId: id };
    await runInDurableObject(
      env.KeysDomain.getByName("a" + String(id)),
      (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        applyAspectMigrations(state.storage, [
          ...AuditSql.migrations,
          ...CodespacesSql.migrations(() => scope).slice(0, 1),
        ]);
        sql.exec(
          "INSERT INTO codespaces_secrets (name, box, version, visibility, created_at, updated_at, updated_by, agents, shape) " +
            "VALUES ('OLD', 'b1.x', 3, 'selected', 1, 2, 7, 'selected', '{}')",
        );
        sql.exec("INSERT INTO codespaces_selected VALUES ('OLD', 501)");
        applyAspectMigrations(state.storage, [
          ...AuditSql.migrations,
          ...CodespacesSql.migrations(() => scope),
        ]);
      },
    );
    const person = await logOf("a" + String(id));
    expect(person.entries).toMatchObject([
      {
        what: "secret",
        by: null,
        from: { why: "already-there" },
        after: { name: "OLD", version: 3 },
      },
      { what: "secret-use", who: { kind: "repository", id: 501 } },
    ]);
    expect(person.homes).toEqual([id]);

    const repoId = fresh();
    const repo = "r" + String(repoId);
    const token = await claim("repo", "codespaces", repoId);
    // One set while no owner had been said, as every one was before this.
    await call(repo, token, "GET", "/secrets");
    await runInDurableObject(
      env.KeysDomain.getByName(repo),
      (_i: unknown, state: DurableObjectState) => {
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: 1, homes: [] },
          () =>
            state.storage.sql.exec(
              "INSERT INTO codespaces_secrets (name, box, version, visibility, created_at, updated_at, updated_by, agents, shape) " +
                "VALUES ('OLD', 'b1.x', 3, 'all', 1, 2, 7, 'all', '{}')",
            ),
        );
      },
    );
    await call(repo, token, "DELETE", "/secrets/OLD");
    const { entries, homes } = await logOf(repo);
    expect(entries.slice(1)).toMatchObject([
      { by: null, from: { why: "already-there" }, before: null },
      { by: { id: 7 }, on: { kind: "repository", id: repoId }, after: null },
    ]);
    expect(homes).toEqual([7]);
  });
});
