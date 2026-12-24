// Changing a token after it's made (githost#548): a person's fine-grained token's name, permissions,
// repositories and an earlier end; an agent's token's name and an earlier end. A token never widens
// itself, and a later end comes only by rotating it, from a full credential signed in.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import type { Account as FixtureAccount } from "../fixtures/fixture.ts";
import type * as Credential from "../../src/credential/credential.ts";
import { makeWorld, principalSeal, rawToken, stubOf } from "./replay.ts";

const DAY = 86_400_000;

type Caller = "session" | "full" | "fine-grained";

async function call(
  account: FixtureAccount,
  method: "GET" | "PATCH" | "POST" | "DELETE",
  path: string,
  as: FixtureAccount,
  caller: Caller,
  body: unknown,
): Promise<Response> {
  return await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, caller)),
      "Content-Type": "application/json",
    },
    body: body === null ? null : JSON.stringify(body),
  });
}

async function statusOf(response: Response): Promise<number> {
  await response.body?.cancel();
  return response.status;
}

/** Give a stored token the id a seal of `caller` names, so that seal is the token itself. */
async function renameId(
  account: FixtureAccount,
  from: string,
  to: string,
): Promise<void> {
  await runInDurableObject(stubOf(account), (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE Token SET tokenId = ? WHERE tokenId = ?",
      to,
      from,
    );
  });
}

/** The account's audit entries of a token changed in place (both a before and an after), oldest first. */
async function changesOf(
  account: FixtureAccount,
): Promise<{ before: unknown; after: unknown }[]> {
  return await runInDurableObject(stubOf(account), (_instance, state) =>
    state.storage.sql
      .exec<{ before: string; after: string }>(
        "SELECT json_extract(entry, '$.before') AS before, json_extract(entry, '$.after') AS after" +
          " FROM audit_log WHERE json_extract(entry, '$.what') = 'token'" +
          " AND json_type(entry, '$.before') = 'object' AND json_type(entry, '$.after') = 'object'" +
          " ORDER BY seq",
      )
      .toArray()
      .map((r) => ({
        before: JSON.parse(r.before) as unknown,
        after: JSON.parse(r.after) as unknown,
      })),
  );
}

it("a token's making and its revoke are in the audit log by its name", async () => {
  await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
  await rawToken("person", "fine-grained", "person");
  const gone = await call(
    "person",
    "DELETE",
    "/tokens/t-fine-grained",
    "person",
    "session",
    null,
  );
  expect(gone.status).toBe(204);
  const named = await runInDurableObject(stubOf("person"), (_instance, state) =>
    state.storage.sql
      .exec<{ made: string | null; revoked: string | null }>(
        "SELECT json_extract(entry, '$.after.name') AS made, json_extract(entry, '$.before.name') AS revoked" +
          " FROM audit_log WHERE json_extract(entry, '$.what') = 'token'" +
          " AND coalesce(json_extract(entry, '$.after.token'), json_extract(entry, '$.before.token')) = 't-fine-grained'" +
          " ORDER BY seq",
      )
      .toArray(),
  );
  expect(named).toEqual([
    { made: "laptop", revoked: null },
    { made: null, revoked: "laptop" },
  ]);
});

describe("a person changing their fine-grained token, signed in", () => {
  const patch = async (body: unknown, caller: Caller = "session") =>
    await call(
      "person",
      "PATCH",
      "/tokens/t-fine-grained",
      "person",
      caller,
      body,
    );

  it("renames it, widens it and narrows it, each written to the audit log", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "fine-grained", "person");
    const widened = await patch({
      name: "ci",
      permissions: { contents: "write", issues: "read" },
    });
    expect(widened.status).toBe(200);
    expect(await widened.json<Credential.View>()).toMatchObject({
      name: "ci",
      permissions: { contents: "write", issues: "read" },
      repositories: "all",
    });
    const narrowed = await patch({ permissions: { contents: "read" } });
    expect(narrowed.status).toBe(200);
    expect(await narrowed.json<Credential.View>()).toMatchObject({
      name: "ci",
      permissions: { contents: "read" },
    });
    const changes = await changesOf("person");
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({
      before: { name: "laptop" },
      after: { name: "ci" },
    });
  });

  it("brings its end earlier in place, and never later", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "fine-grained", "person");
    const soon = Date.now() + 7 * DAY;
    const sooner = await patch({ expiresAt: soon });
    expect(sooner.status).toBe(200);
    expect(await sooner.json<Credential.View>()).toMatchObject({
      expiresAt: soon,
    });
    expect(await statusOf(await patch({ expiresAt: soon + DAY }))).toBe(422);
    expect(await statusOf(await patch({ expiresAt: Date.now() - DAY }))).toBe(
      422,
    );
  });

  it("has no ref or path limits to change", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "fine-grained", "person");
    expect(await statusOf(await patch({ refs: ["main"] }))).toBe(422);
    expect(await statusOf(await patch({ paths: ["docs/"] }))).toBe(422);
  });

  it("gives a full-access token a name, and no limits", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "personal", "person");
    const at = (body: unknown) =>
      call("person", "PATCH", "/tokens/t-personal", "person", "session", body);
    expect(await statusOf(await at({ name: "desk" }))).toBe(200);
    expect(
      await statusOf(await at({ permissions: { contents: "read" } })),
    ).toBe(422);
  });
});

describe("a token changing itself", () => {
  // The fine-grained seal names token t-fine, with contents: read on every repository.
  const patch = async (body: unknown) =>
    await call(
      "person",
      "PATCH",
      "/tokens/t-fine",
      "person",
      "fine-grained",
      body,
    );

  it("may rename itself, narrow itself or end sooner, and never widen itself", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "fine-grained", "person");
    await renameId("person", "t-fine-grained", "t-fine");
    expect(await statusOf(await patch({ name: "nightly" }))).toBe(200);
    expect(
      await statusOf(await patch({ permissions: { contents: "write" } })),
    ).toBe(403);
    expect(
      await statusOf(
        await patch({ permissions: { contents: "read", issues: "read" } }),
      ),
    ).toBe(403);
    expect(await statusOf(await patch({ repositories: [1] }))).toBe(200);
    expect(await statusOf(await patch({ repositories: "all" }))).toBe(403);
    expect(await statusOf(await patch({ permissions: {} }))).toBe(200);
    expect(await statusOf(await patch({ expiresAt: Date.now() + DAY }))).toBe(
      200,
    );
  });
});

describe("an agent's token", () => {
  it("takes a name and an earlier end from its person, and no permissions", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await rawToken("agent", "fine-grained", "agent");
    const at = (body: unknown) =>
      call(
        "agent",
        "PATCH",
        "/tokens/t-fine-grained",
        "person",
        "session",
        body,
      );
    expect(await statusOf(await at({ name: "nightly" }))).toBe(200);
    expect(await statusOf(await at({ expiresAt: Date.now() + 3 * DAY }))).toBe(
      200,
    );
    expect(
      await statusOf(await at({ permissions: { contents: "read" } })),
    ).toBe(422);
    expect(await statusOf(await at({ repositories: "all" }))).toBe(422);
  });

  it("is renewed to a later end by its person signed in, and a full one never by itself", async () => {
    await makeWorld(AGENTS_FIXTURES.mayStartOff);
    await rawToken("agent", "fine-grained", "agent");
    await rawToken("agent", "personal", "agent");
    // The full seal names token t-full.
    await renameId("agent", "t-personal", "t-full");
    const later = { expires: { kind: "at", at: Date.now() + 30 * DAY } };
    const rotate = (
      tokenId: string,
      as: FixtureAccount,
      caller: Caller,
      body: unknown,
    ) =>
      call("agent", "POST", "/tokens/" + tokenId + "/rotate", as, caller, body);
    expect(await statusOf(await rotate("t-full", "agent", "full", later))).toBe(
      403,
    );
    // Without a new end it rotates itself, as before.
    expect(await statusOf(await rotate("t-full", "agent", "full", null))).toBe(
      201,
    );
    // It was used once, long ago.
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET lastUsedAt = 1000 WHERE tokenId = 't-fine-grained'",
      );
    });
    const renewed = await rotate("t-fine-grained", "person", "session", later);
    expect(renewed.status).toBe(201);
    // One token, renewed: the value it replaced isn't listed beside it.
    const listed = await stubOf("agent").fetch("https://auth/tokens", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    const names = (await listed.json<Credential.TokenList>()).tokens.map(
      (t) => t.tokenId,
    );
    expect(names).not.toContain("t-fine-grained");
    expect(names).not.toContain("t-full");
    // It keeps the token's last use: earlier than the new value's making until that's used.
    const kept = (await renewed.clone().json<Credential.TokenRotated>()).view;
    expect(kept.lastUsedAt).toBe(1000);
    expect(await renewed.json<Credential.TokenRotated>()).toMatchObject({
      view: { expiresAt: later.expires.at },
    });
  });
});

describe("an account renewed under older code (credential/0014)", () => {
  it("marks the values renewals replaced before it, and lists the token once", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "fine-grained", "person");
    const renewed = await call(
      "person",
      "POST",
      "/tokens/t-fine-grained/rotate",
      "person",
      "session",
      null,
    );
    expect(renewed.status).toBe(201);
    const { view } = await renewed.json<Credential.TokenRotated>();
    // Back to before 0014: no column, no index, no record, and a new isolate that remembers nothing.
    await runInDurableObject(stubOf("person"), (instance, state) => {
      const { sql } = state.storage;
      sql.exec("DROP INDEX TokenShownEnded");
      sql.exec("ALTER TABLE Token DROP COLUMN replacedAt");
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'credential' AND version = 14",
      );
      sql.exec("DELETE FROM _schema");
      if (instance instanceof AccountDomain) instance.schema.forget();
    });
    const listed = await call(
      "person",
      "GET",
      "/tokens",
      "person",
      "session",
      null,
    );
    expect(listed.status).toBe(200);
    const ids = (await listed.json<Credential.TokenList>()).tokens.map(
      (t) => t.tokenId,
    );
    expect(ids).toContain(view.tokenId);
    expect(ids).not.toContain("t-fine-grained");
    const marked = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec<{ tokenId: string; replaced: number }>(
          "SELECT tokenId, replacedAt IS NOT NULL AS replaced FROM Token WHERE kind = 'p' ORDER BY tokenId",
        )
        .toArray(),
    );
    expect(marked).toContainEqual({ tokenId: "t-fine-grained", replaced: 1 });
    expect(marked).toContainEqual({ tokenId: view.tokenId, replaced: 0 });
  });
});
