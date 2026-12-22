// A stand-in (githost#747): a person nobody signs in as, whom this site's administrators act as. What one can and
// can't do, who makes its token, when that ends, and that the same acts on an ordinary person are refused.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { SCOPES } from "../../src/connector/connector-ops.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  seedSignIn,
  serviceSeal,
} from "./replay.ts";

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const field = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;

async function answerOf(r: Response): Promise<Answer> {
  const text = await r.text();
  const body: unknown = text === "" ? null : JSON.parse(text);
  return { status: r.status, body };
}

const init = (method: string, bearer: string, body: unknown): RequestInit => ({
  method,
  headers: {
    Authorization: "Bearer " + bearer,
    "Content-Type": "application/json",
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

const at = async (
  id: number,
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> =>
  await answerOf(
    await stub(id).fetch("https://auth" + path, init(method, bearer, body)),
  );

const service = async (
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> =>
  await answerOf(
    await SELF.fetch("https://auth" + path, init(method, bearer, body)),
  );

const VERIFY = { aud: ["api", "auth", "repo"], rid: "test", meter: null };

const verified = (id: number, credential: string) =>
  at(id, credential, "POST", "/verify", VERIFY);

const sealOf = async (id: number, credential: string): Promise<string> => {
  const { status, body } = await verified(id, credential);
  expect(status).toBe(200);
  return String(field(body, "seal"));
};

const FULL = {
  name: "stand in",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  expires: { kind: "default" },
};
const FINE = { ...FULL, full: false, permissions: { contents: "read" } };

const DAY = 86_400_000;
let count = 0;

const create = async (body: Record<string, unknown>): Promise<Answer> =>
  await service(
    await serviceSeal("api", "create", {
      on: await principalSeal("admin", "session"),
    }),
    "POST",
    "/service/accounts",
    { type: "User", name: "", ...body },
  );

/** A new stand-in's id: the directory is kept across tests, so each has a login of its own. */
async function standIn(): Promise<number> {
  count++;
  const made = await create({
    login: `t${String(count)}-stand-in`,
    standIn: true,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return Number(field(made.body, "accountId"));
}

/** A token made on `seal`: its text, id and end. */
async function given(id: number, seal: string) {
  const made = await at(id, seal, "POST", "/tokens", FULL);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const view = field(made.body, "view");
  return {
    token: String(field(made.body, "token")),
    tokenId: String(field(view, "tokenId")),
    expiresAt: Number(field(view, "expiresAt")),
  };
}

const adminToken = async () => {
  const text = await rawToken("admin", "personal", "admin");
  return { text, seal: await sealOf(ACCOUNTS.admin, text) };
};

const demote = async () =>
  await at(
    ACCOUNTS.admin,
    await principalSeal("admin", "session"),
    "PUT",
    "/site-admin",
    { siteAdmin: false },
  );

const logged = async (id: number) =>
  await runInDurableObject(stub(id), (_instance, state) =>
    state.storage.sql
      .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
      .toArray()
      .map((r): unknown => JSON.parse(r.entry))
      .filter((e) => field(e, "what") === "token"),
  );

beforeEach(async () => {
  await makeWorld(SERVICE_FIXTURES.createOrg);
  expect([201, 409]).toContain((await construct("person")).status);
});

describe("making a stand-in", () => {
  it("is decided as the account is made, and its login and bio say what it is", async () => {
    const id = await standIn();
    const seal = await principalSeal("admin", "session");
    const { body } = await at(id, seal, "GET", "/");
    expect(body).toMatchObject({ standIn: true, type: "User" });
    expect(String(field(body, "bio"))).toContain("stand-in");

    expect((await create({ login: "plain", standIn: true })).status).toBe(422);
    expect(
      (
        await create({
          login: "x-stand-in",
          type: "Organization",
          standIn: true,
        })
      ).status,
    ).toBe(422);
    // Naming somebody who's here is a login taken, and leaves them as they were.
    expect(
      (await create({ login: `t${String(count)}-stand-in`, standIn: true }))
        .status,
    ).toBe(422);
    const person = await at(ACCOUNTS.person, seal, "GET", "/");
    expect(person.body).toMatchObject({ standIn: false });
    await runInDurableObject(stub(ACCOUNTS.person), (_instance, state) => {
      expect(() =>
        state.storage.sql.exec("UPDATE Account SET standIn = 1"),
      ).toThrow(/decided as the account is made/);
    });
  });

  it("is only a site administrator's to do", async () => {
    const seal = await serviceSeal("api", "create", {
      on: await principalSeal("person", "session"),
    });
    const body = { login: "y-stand-in", type: "User", name: "", standIn: true };
    expect(
      (await service(seal, "POST", "/service/accounts", body)).status,
    ).toBe(403);
  });
});

describe("a stand-in's token", () => {
  it("is made by an administrator, signed in or on their full-access token, and both logs have it", async () => {
    const id = await standIn();
    const { seal } = await adminToken();
    const now = Date.now();
    for (const admin of [await principalSeal("admin", "session"), seal]) {
      const { token, tokenId, expiresAt } = await given(id, admin);
      expect(expiresAt).toBeGreaterThan(now + 6 * DAY);
      expect(expiresAt).toBeLessThan(now + 7 * DAY + 60_000);
      expect((await verified(id, token)).status).toBe(200);
      const its = (await logged(id)).at(-1);
      const theirs = (await logged(ACCOUNTS.admin)).at(-1);
      for (const entry of [its, theirs])
        expect(entry).toMatchObject({
          by: { id: ACCOUNTS.admin },
          admin: true,
          who: { id },
          before: null,
        });
      expect(field(theirs, "act")).toBe(field(its, "act"));
      expect(field(theirs, "after")).toMatchObject({ token: tokenId });
    }
  });

  it("is refused everyone else, and an administrator makes none for an ordinary person", async () => {
    const id = await standIn();
    const own = await sealOf(
      id,
      (await given(id, await principalSeal("admin", "session"))).token,
    );
    const ask = async (who: number, seal: string, body: unknown = FULL) =>
      (await at(who, seal, "POST", "/tokens", body)).status;
    expect(await ask(id, await principalSeal("person", "full"))).toBe(403);
    expect(await ask(id, await principalSeal("admin", "fine-grained"))).toBe(
      403,
    );
    // An app they connected.
    expect(await ask(id, await principalSeal("admin", "session", true))).toBe(
      403,
    );
    // Itself: a full-access one would outlast what it was given. A fine-grained one, as any person may.
    expect(await ask(id, own)).toBe(403);
    expect(await ask(id, own, FINE)).toBe(201);

    // Somebody who has never signed in, and somebody who has.
    const admin = await principalSeal("admin", "session");
    expect(await ask(ACCOUNTS.person, admin)).toBe(403);
    expect(await ask(ACCOUNTS.person, admin, FINE)).toBe(403);
    await rawToken("person", "session", null);
    expect(await ask(ACCOUNTS.person, admin)).toBe(403);
  });

  it("isn't renewed by the stand-in, nor made on its own text", async () => {
    const id = await standIn();
    const { token, tokenId } = await given(
      id,
      await principalSeal("admin", "session"),
    );
    const own = await sealOf(id, token);
    expect(
      (await at(id, own, "POST", `/tokens/${tokenId}/rotate`)).status,
    ).toBe(403);
    expect(
      (
        await at(id, token, "POST", "/tokens/full", {
          name: "x",
          expires: { kind: "default" },
        })
      ).status,
    ).toBe(403);
  });

  it("ends once whoever made it is no administrator, with what was made on it", async () => {
    const id = await standIn();
    const { token } = await given(id, await principalSeal("admin", "session"));
    const child = await at(
      id,
      await sealOf(id, token),
      "POST",
      "/tokens",
      FINE,
    );
    const text = String(field(child.body, "token"));
    const browser = await at(id, token, "POST", "/sessions", {});
    expect(browser.status).toBe(201);
    const session = String(field(browser.body, "session"));
    for (const c of [token, text, session])
      expect((await verified(id, c)).status).toBe(200);
    expect((await demote()).status).toBe(200);
    // Asked of what came from it first: the token they made is the one that's revoked.
    for (const c of [text, session, token])
      expect((await verified(id, c)).status).toBe(401);
    expect(JSON.stringify(await logged(id))).toContain("maker-not-admin");
  });

  it("ends once its maker's account is revoked, though it's still marked an administrator's", async () => {
    const id = await standIn();
    const { token } = await given(id, await principalSeal("admin", "session"));
    await runInDurableObject(stub(ACCOUNTS.admin), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec("UPDATE Account SET revokedAt = 1");
      });
    });
    expect((await verified(id, token)).status).toBe(401);
    const log = JSON.stringify(await logged(id));
    expect(log).toContain("maker-not-admin");
    expect(log).not.toContain("maker-token-revoked");
  });

  it("ends with the token it was made on", async () => {
    const id = await standIn();
    const { seal } = await adminToken();
    const { token } = await given(id, seal);
    expect((await verified(id, token)).status).toBe(200);
    expect(
      (
        await at(
          ACCOUNTS.admin,
          await principalSeal("admin", "session"),
          "DELETE",
          "/tokens/t-personal",
        )
      ).status,
    ).toBe(204);
    expect((await verified(id, token)).status).toBe(401);
  });

  it("isn't left behind when the administrator's own log can't take it", async () => {
    const id = await standIn();
    await runInDurableObject(stub(ACCOUNTS.admin), (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TRIGGER down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'down'); END",
      );
    });
    const admin = await principalSeal("admin", "session");
    const made = await at(id, admin, "POST", "/tokens", FULL);
    await runInDurableObject(stub(ACCOUNTS.admin), (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER down");
    });
    expect(made.status).toBeGreaterThanOrEqual(500);
    const { body } = await at(id, admin, "GET", "/tokens");
    const tokens = field(body, "tokens");
    expect(Array.isArray(tokens) ? tokens.length : 0).toBe(1);
    expect(
      field(Array.isArray(tokens) ? tokens[0] : null, "revokedAt"),
    ).not.toBeNull();
  });

  it("ends with every other when an administrator signs it out everywhere", async () => {
    const id = await standIn();
    const admin = await principalSeal("admin", "session");
    const { token } = await given(id, admin);
    expect((await at(id, admin, "DELETE", "/credentials")).status).toBe(200);
    expect((await verified(id, token)).status).toBe(401);
  });
});

describe("what a stand-in never has", () => {
  it("a way to sign in, or a link to one: the sign-in database refuses each", async () => {
    const id = await standIn();
    const admin = await serviceSeal("api", "admin", {
      on: await principalSeal("admin", "session"),
    });
    const link = (login: string) =>
      service(admin, "POST", "/service/signin/links", { login });
    const refused = await link(`t${String(count)}-stand-in`);
    expect(refused.status).toBe(422);
    expect(field(refused.body, "type")).toBe("stand-in");

    const identity = (accountId: number, subject: string) =>
      env.signin
        .prepare(
          "INSERT INTO identities (provider, issuer, subject, account_id, created_at) VALUES ('github', 'https://github.com', ?, ?, 1) RETURNING subject",
        )
        .bind(subject, accountId);
    const stand = (accountId: number) =>
      env.signin
        .prepare("INSERT INTO stand_ins (account_id) VALUES (?) RETURNING 1")
        .bind(accountId);
    await expect(seedSignIn([identity(id, "s1")])).rejects.toThrow(
      /refused_stand_in/,
    );
    // Somebody ordinary is linked as ever, can't be handed to a stand-in, and can't become one.
    await seedSignIn([identity(ACCOUNTS.person, "s2")]);
    await expect(
      seedSignIn([
        env.signin
          .prepare("UPDATE identities SET account_id = ? RETURNING subject")
          .bind(id),
      ]),
    ).rejects.toThrow(/refused_stand_in/);
    await expect(stand(ACCOUNTS.person).run()).rejects.toThrow(
      /refused_signs_in/,
    );
    // Nor somebody only offered a link.
    expect((await link("hubot")).status).toBe(201);
    await expect(
      seedSignIn([
        env.signin
          .prepare("UPDATE links SET account_id = ? RETURNING hash")
          .bind(id),
      ]),
    ).rejects.toThrow(/refused_stand_in/);
    await expect(stand(ACCOUNTS.stranger).run()).rejects.toThrow(
      /refused_signs_in/,
    );
    // And a stand-in stays one.
    for (const change of [
      "DELETE FROM stand_ins RETURNING 1",
      "UPDATE stand_ins SET account_id = 1 RETURNING 1",
    ])
      await expect(env.signin.prepare(change).run()).rejects.toThrow(
        /stays one/,
      );
  });

  it("the site's administration, or an app it connected", async () => {
    const id = await standIn();
    const admin = await principalSeal("admin", "session");
    expect(
      (await at(id, admin, "PUT", "/site-admin", { siteAdmin: true })).status,
    ).toBe(422);
    // Nor by any code that writes the row itself, changed or made.
    await runInDurableObject(stub(id), (_instance, state) => {
      for (const change of [
        "UPDATE Account SET siteAdmin = 1",
        "INSERT INTO Account (accountId, login, type, name, bio, siteAdmin, createdAt, standIn) VALUES (1, 'x', 'User', '', '', 1, 1, 1)",
      ])
        expect(() => state.storage.sql.exec(change)).toThrow(
          /never administers the site/,
        );
    });
    const own = await sealOf(id, (await given(id, admin)).token);
    const consent = await serviceSeal("auth", "consent", { on: own });
    const app = await at(id, consent, "POST", "/connector/codes", {
      clientId: "https://app.example/client.json",
      clientName: "App",
      redirectUri: "https://app.example/back",
      scopes: SCOPES,
      resource: "https://githost.example/mcp",
      codeChallenge: "a".repeat(43),
    });
    expect([app.status, field(app.body, "type")]).toEqual([403, "stand-in"]);
  });
});
