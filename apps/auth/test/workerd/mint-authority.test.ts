// Who makes a person's full-access token: the person, on the text of a session they signed in to, of
// a full-access token of theirs, or of a browser one opened (POST /tokens/full). What a token makes
// ends with it: revoking a token revokes every token it made, all the way down, so none outlives its
// revocation. Every credential here goes through the real sign-in and the real POST /verify, and tries
// the seal it got too, not a seal a fixture made up.
import { describe, expect, it } from "vitest";
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { runInDurableObject } from "cloudflare:test";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, rawToken, serviceSeal, stubOf } from "./replay.ts";

const FULL = {
  name: "minted",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  expires: { kind: "default" },
};

const MADE = { name: "minted", expires: { kind: "default" } };

/** A fine-grained token, made on a seal (a full-access one is made on a credential's own text). */
const NARROW = { ...FULL, full: false, permissions: { contents: "read" } };

type At = "person" | "agent";

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  bearer: string,
  body: unknown,
  at: At = "person",
): Promise<Answer> {
  const r = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  const parsed: unknown = text === "" ? {} : JSON.parse(text);
  return {
    status: r.status,
    body:
      typeof parsed === "object" && parsed !== null
        ? Object.fromEntries(Object.entries(parsed))
        : {},
  };
}

const post = (path: string, bearer: string, body: unknown): Promise<Answer> =>
  call("POST", path, bearer, body);

const verifyBody = { aud: ["api", "auth", "repo"], rid: "test", meter: null };

/** The seal a front acts on for `credential`. */
async function sealFor(credential: string, at: At = "person"): Promise<string> {
  const { status, body } = await call(
    "POST",
    "/verify",
    credential,
    verifyBody,
    at,
  );
  expect(status).toBe(200);
  return String(body["seal"]);
}

/** Whether `credential` still verifies at `at`: 200, or 401 once it has ended. */
async function verifies(
  credential: string,
  at: At = "person",
): Promise<number> {
  return (await call("POST", "/verify", credential, verifyBody, at)).status;
}

/** A made token's text and id. */
function made(answer: Answer): { readonly text: string; readonly id: string } {
  expect(answer.status).toBe(201);
  const view = answer.body["view"];
  const id =
    typeof view === "object" && view !== null && "tokenId" in view
      ? String(view.tokenId)
      : "";
  return { text: String(answer.body["token"]), id };
}

/** Revoke `tokenId`, as the person signed in. */
async function revoke(tokenId: string): Promise<void> {
  const person = await sealFor(await signedIn());
  expect(
    (await call("DELETE", "/tokens/" + tokenId, person, undefined)).status,
  ).toBe(204);
}

const world = (): Promise<void> =>
  makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);

/** A session opened by signing in with an identity provider. */
async function signedIn(): Promise<string> {
  const { status, body } = await post(
    "/sessions/oidc",
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
    {},
  );
  expect(status).toBe(201);
  return String(body["session"]);
}

describe("a person's full-access token", () => {
  it("is made from a session they signed in to, on its own text and not on its seal", async () => {
    await world();
    const session = await signedIn();
    expect((await post("/tokens/full", session, MADE)).status).toBe(201);
    const seal = await sealFor(session);
    expect((await post("/tokens/full", seal, MADE)).status).toBe(401);
    expect((await post("/tokens", seal, FULL)).status).toBe(403);
  });

  it("is made by a full-access token too, and ends with it from the next request, all the way down", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const sibling = made(await post("/tokens", await sealFor(token), NARROW));
    // What a token it made makes is in its line too.
    const grandchild = made(await post("/tokens/full", child.text, MADE));
    const line = [child, sibling, grandchild];
    for (const t of line) expect(await verifies(t.text)).toBe(200);
    await revoke("t-personal");
    expect(await verifies(token)).toBe(401);
    for (const t of line) expect(await verifies(t.text)).toBe(401);
  });

  it("is made in a browser a token opened, and ends with that token", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const opened = await post("/sessions", token, {});
    expect(opened.status).toBe(201);
    const session = String(opened.body["session"]);
    const child = made(await post("/tokens/full", session, MADE));
    const sibling = made(await post("/tokens", await sealFor(session), NARROW));
    await revoke("t-personal");
    expect(await verifies(session)).toBe(401);
    for (const t of [child, sibling]) expect(await verifies(t.text)).toBe(401);
  });

  it("ends with the token its line began with, past one between them that ran out", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const grandchild = made(await post("/tokens/full", child.text, MADE));
    // Its end moved earlier (PATCH /tokens/:tokenId), and passed.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec(
          "UPDATE Token SET expiresAt = ? WHERE tokenId = ?",
          Date.now() - 1,
          child.id,
        );
      });
    });
    expect(await verifies(child.text)).toBe(401);
    expect(await verifies(grandchild.text)).toBe(200);
    await revoke("t-personal");
    expect(await verifies(grandchild.text)).toBe(401);
  });

  it("ends with the token its line began with, past one between them that was deleted", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const grandchild = made(await post("/tokens/full", child.text, MADE));
    // As retention deletes it, 90 days after its end was moved earlier and passed.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        const { sql } = state.storage;
        sql.exec("UPDATE Token SET expiresAt = 1 WHERE tokenId = ?", child.id);
        expect(CredentialSql.pruneEnded(sql, Date.now())).toBe(1);
      });
    });
    expect(await verifies(grandchild.text)).toBe(200);
    await revoke("t-personal");
    expect(await verifies(grandchild.text)).toBe(401);
  });

  it("ends no later than the token that makes it, on its text or in a browser it opened", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const end = Date.now() + 5 * 86_400_000;
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        state.storage.sql.exec(
          "UPDATE Token SET expiresAt = ? WHERE tokenId = 't-personal'",
          end,
        );
      });
    });
    const opened = await post("/sessions", token, {});
    expect(opened.status).toBe(201);
    for (const credential of [token, String(opened.body["session"])]) {
      const child = await post("/tokens/full", credential, MADE);
      expect(child.status).toBe(201);
      expect(child.body["view"]).toMatchObject({ expiresAt: end });
      // A length, as the Tokens page's form asks, is cut to that end; a time past it is refused.
      const week = await post("/tokens/full", credential, {
        ...MADE,
        expires: { kind: "in", ms: 7 * 86_400_000 },
      });
      expect(week.status).toBe(201);
      expect(week.body["view"]).toMatchObject({ expiresAt: end });
      const longer = { kind: "at", at: end + 86_400_000 };
      expect(
        (await post("/tokens/full", credential, { ...MADE, expires: longer }))
          .status,
      ).toBe(422);
    }
  });

  it("isn't ended by revoking a token that didn't make it", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const other = await rawToken("person", "fine-grained", "person");
    const child = made(await post("/tokens/full", token, MADE));
    const fromSession = made(
      await post("/tokens/full", await signedIn(), MADE),
    );
    await revoke("t-fine-grained");
    expect(await verifies(other)).toBe(401);
    expect(await verifies(child.text)).toBe(200);
    // Its maker's revoke ends it, and leaves what the person made signed in.
    await revoke("t-personal");
    expect(await verifies(child.text)).toBe(401);
    expect(await verifies(fromSession.text)).toBe(200);
  });

  it("is never rotated, whoever asks: it would outlive its expiry", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    for (const asker of [token, await signedIn()])
      expect(
        (await post("/tokens/t-personal/rotate", await sealFor(asker), {}))
          .status,
      ).toBe(403);
  });
});

describe("an agent's token made with its token", () => {
  it("goes to the rotated token's place, and ends when that one is revoked", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    const token = await rawToken("agent", "personal", "agent");
    const child = made(
      await call(
        "POST",
        "/tokens",
        await sealFor(token, "agent"),
        NARROW,
        "agent",
      ),
    );
    const agent = await sealFor(token, "agent");
    const next = made(
      await call("POST", "/tokens/t-personal/rotate", agent, {}, "agent"),
    );
    // Rotating ends the old token only.
    expect(await verifies(token, "agent")).toBe(401);
    expect(await verifies(child.text, "agent")).toBe(200);
    expect(
      (
        await call(
          "DELETE",
          "/tokens/" + next.id,
          await sealFor(next.text, "agent"),
          undefined,
          "agent",
        )
      ).status,
    ).toBe(204);
    expect(await verifies(next.text, "agent")).toBe(401);
    expect(await verifies(child.text, "agent")).toBe(401);
  });
});

describe("an agent's token rotated by its own line", () => {
  it("stays in the line it came from, and ends with the token that began it", async () => {
    for (const by of ["itself", "one it made"]) {
      await makeWorld(AGENTS_FIXTURES.narrowGrant);
      const at = async (path: string, text: string, body: unknown) =>
        made(
          await call("POST", path, await sealFor(text, "agent"), body, "agent"),
        );
      const first = await rawToken("agent", "personal", "agent");
      // The agent's full-access token made by its full-access token, as its rotation leaves one.
      const second = await at("/tokens", first, NARROW);
      await runInDurableObject(stubOf("agent"), (_instance, state) => {
        AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
          state.storage.sql.exec(
            "UPDATE Token SET full = 1 WHERE tokenId = ?",
            second.id,
          );
        });
      });
      const third = await at("/tokens", second.text, NARROW);
      await runInDurableObject(stubOf("agent"), (_instance, state) => {
        AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
          state.storage.sql.exec(
            "UPDATE Token SET full = 1 WHERE tokenId = ?",
            third.id,
          );
        });
      });
      const next = await at(
        "/tokens/" + second.id + "/rotate",
        by === "itself" ? second.text : third.text,
        {},
      );
      expect(await verifies(second.text, "agent")).toBe(401);
      for (const t of [next, third])
        expect(await verifies(t.text, "agent")).toBe(200);
      expect(
        (
          await call(
            "DELETE",
            "/tokens/t-personal",
            await sealFor(first, "agent"),
            undefined,
            "agent",
          )
        ).status,
      ).toBe(204);
      for (const t of [next, third])
        expect(await verifies(t.text, "agent"), by).toBe(401);
    }
  });
});

describe("a token revoked while its seal still lasts", () => {
  it("makes no token, for its own account or for an agent", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    await rawToken("agent", "fine-grained", "agent");
    const token = await rawToken("person", "personal", "person");
    const seal = await sealFor(token);
    await revoke("t-personal");
    expect((await post("/tokens", seal, NARROW)).status).toBe(401);
    for (const path of ["/tokens", "/tokens/t-fine-grained/rotate"])
      expect(
        (
          await call(
            "POST",
            path,
            seal,
            path === "/tokens" ? NARROW : {},
            "agent",
          )
        ).status,
        path,
      ).toBe(401);
  });

  it("rotates none of its account's", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    await rawToken("agent", "fine-grained", "agent");
    const token = await rawToken("agent", "personal", "agent");
    const seal = await sealFor(token, "agent");
    expect(
      (await call("DELETE", "/tokens/t-personal", seal, undefined, "agent"))
        .status,
    ).toBe(204);
    expect(
      (await call("POST", "/tokens/t-fine-grained/rotate", seal, {}, "agent"))
        .status,
    ).toBe(401);
  });
});

describe("a token given to an agent that already existed", () => {
  it("is found from its giver's token, made or rotated, and works on once that one is revoked", async () => {
    for (const path of ["/tokens", "/tokens/t-fine-grained/rotate"]) {
      await makeWorld(AGENTS_FIXTURES.narrowGrant);
      await rawToken("agent", "fine-grained", "agent");
      const token = await rawToken("person", "personal", "person");
      const seal = await sealFor(token);
      const listed = async (): Promise<unknown> =>
        (
          await call(
            "GET",
            "/tokens/t-personal/agents",
            await sealFor(await signedIn()),
            undefined,
          )
        ).body["agents"];
      expect(await listed()).toEqual([]);
      const given = made(
        await call(
          "POST",
          path,
          seal,
          path === "/tokens" ? NARROW : {},
          "agent",
        ),
      );
      expect(await listed()).toMatchObject([{ agentId: ACCOUNTS.agent }]);
      await revoke("t-personal");
      expect(await verifies(token)).toBe(401);
      expect(await verifies(given.text, "agent")).toBe(200);
    }
  });
});
