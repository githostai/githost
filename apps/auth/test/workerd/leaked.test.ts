// Leaked credentials end at the account they belong to (src/credential/leaked-ops.ts): a personal
// token and a web session found by their hashes end at once, the token's holder is told by notice,
// and a hash that names nothing live is only counted. A connector token ends its whole connection.
// Only a leaked claim for this account may ask.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { credentialHash } from "@githost/lib/claims-cache";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as ConnectorSql from "../../src/connector/connector-sql.ts";
import { CREDENTIAL_FIXTURES } from "../fixtures/credential.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";
import * as NoticeSql from "../../src/notice/notice-sql.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";

async function leaked(
  claim: string,
  hashes: readonly string[],
  kept = false,
  where = "pushed to acme/widgets",
): Promise<Response> {
  return await stubOf("person").fetch("https://auth/credential/leaked", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + claim,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ hashes, where, kept }),
  });
}

async function verifies(token: string): Promise<number> {
  const r = await stubOf("person").fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await r.body?.cancel();
  return r.status;
}

describe("POST /credential/leaked", () => {
  it("ends a personal token and a web session it names, and tells the holder", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const token = await rawToken("person", "personal", "person");
    const session = await rawToken("person", "session", "person");
    expect(await verifies(token)).toBe(200);
    const claim = await serviceSeal("repo", "leaked", {
      for: ACCOUNTS.person,
    });
    const r = await leaked(claim, [
      await credentialHash(token),
      await credentialHash(session),
      "f".repeat(64),
    ]);
    expect(r.status).toBe(200);
    expect(await r.json<unknown>()).toEqual({
      revoked: ["t-personal", "t-session"],
      unknown: 1,
      computers: [],
    });
    expect(await verifies(token)).toBe(401);
    expect(await verifies(session)).toBe(401);
    // The holder hears it, by the token's name, never its text.
    const notices = await stubOf("person").fetch("https://auth/notices", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    const text = await notices.text();
    expect(text).toContain("was found pushed to acme/widgets");
    expect(text).not.toContain(token);
    // Its audit log says the token ended, by nobody, and why.
    const ends = await runInDurableObject(stubOf("person"), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 100)
        .map((row) => row.entry)
        .filter((e) => e.from?.why === "credential-leaked")
        .map((e) => [e.what, e.by, e.after]),
    );
    expect(ends).toEqual([["token", null, null]]);
  });

  it("tells the holder of a full-access token found after it ended to check their sign-in methods, and signs out browsers from before", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const token = await rawToken("person", "personal", "person");
    const session = await rawToken("person", "session", "person");
    // An account from before any browser kept how it came to be, this one among them.
    await runInDurableObject(stubOf("person"), (_i, { storage: { sql } }) => {
      sql.exec(
        "INSERT INTO MadeFromBegan (k, at) VALUES (1, ?)",
        Date.now() + 1,
      );
    });
    const seal = await principalSeal("person", "session");
    const ended = await stubOf("person").fetch(
      "https://auth/tokens/t-personal",
      { method: "DELETE", headers: { Authorization: "Bearer " + seal } },
    );
    expect(ended.status).toBe(204);
    expect(await verifies(session)).toBe(200);
    const claim = await serviceSeal("repo", "leaked", { for: ACCOUNTS.person });
    const r = await leaked(claim, [await credentialHash(token)]);
    expect(await r.json<unknown>()).toEqual({
      revoked: [],
      unknown: 1,
      computers: [],
    });
    expect(await verifies(session)).toBe(401);
    const notices = await stubOf("person").fetch("https://auth/notices", {
      headers: { Authorization: "Bearer " + seal },
    });
    const text = await notices.text();
    expect(text).toContain("It had ended already. Check your sign-in methods");
    expect(text).toContain("/settings/sign-in");
  });

  it("refuses a claim for another account, and any other purpose", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const token = await rawToken("person", "personal", "person");
    const hash = await credentialHash(token);
    for (const claim of [
      await serviceSeal("repo", "leaked", { for: ACCOUNTS.agent }),
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
    ]) {
      const r = await leaked(claim, [hash]);
      expect(r.status).toBe(403);
      await r.body?.cancel();
    }
    expect(await verifies(token)).toBe(200);
  });
});

describe("POST /credential/leaked, a computer's key", () => {
  it("tells its owner it was found and still works, and leaves the computer running", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const key = await rawToken("person", "runner", "person");
    const works = async (): Promise<number> => {
      const r = await stubOf("person").fetch("https://auth/runner/verify", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ rid: "test" }),
      });
      await r.body?.cancel();
      return r.status;
    };
    const before = await works();
    const claim = await serviceSeal("repo", "leaked", { for: ACCOUNTS.person });
    const hash = await credentialHash(key);
    const r = await leaked(claim, [hash]);
    expect(await r.json<unknown>()).toEqual({
      revoked: [],
      unknown: 0,
      computers: ["r1"],
    });
    expect(await works()).toBe(before);
    expect(before).toBe(200);
    const mine = {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    };
    const text = await (
      await stubOf("person").fetch("https://auth/notices", mine)
    ).text();
    expect(text).toContain(
      "The key for laptop was pushed to acme/widgets, and it still works.",
    );
    expect(text).toContain("/settings/runners/r1");
    expect(text).not.toContain(key);
    const runner = await stubOf("person").fetch(
      "https://auth/runners/r1",
      mine,
    );
    expect(await runner.json<unknown>()).toMatchObject({
      keyFound: { where: "pushed to acme/widgets", kept: false },
    });
  });

  it("tells its owner again once it may be there to read, and lets nothing milder hide that", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const hash = await credentialHash(
      await rawToken("person", "runner", "person"),
    );
    const claim = await serviceSeal("repo", "leaked", { for: ACCOUNTS.person });
    const state = (): Promise<{ at: number; where: string; told: string[] }> =>
      runInDurableObject(
        stubOf("person"),
        (_instance, { storage: { sql } }) => {
          const found = RunnerSql.selectKeyFound(sql, {
            accountId: ACCOUNTS.person,
            id: "r1",
          });
          return {
            at: found?.at ?? 0,
            where: `${found?.where ?? ""}${found?.kept === true ? ", kept" : ""}`,
            told: NoticeSql.selectNotices(sql, null, 50)
              .map((n) => n.title)
              .filter((t) => t.includes("laptop")),
          };
        },
      );
    const found = async (kept: boolean, where: string) => {
      const answer = await leaked(claim, [hash], kept, where);
      expect(await answer.json<unknown>()).toMatchObject({ computers: ["r1"] });
      return await state();
    };
    const seen = await found(false, "in a push to a");
    expect(seen).toMatchObject({ where: "in a push to a" });
    expect(seen.told).toHaveLength(1);
    // The same again within the day writes nothing.
    expect(await found(false, "in a push to a")).toEqual(seen);
    // Once a day has passed, it's the last time it was found.
    await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
      storage.sql.exec(
        "UPDATE RunnerKeyFound SET at = ?",
        Date.now() - 25 * 3600_000,
      );
    });
    expect((await found(false, "in a push to a")).at).toBeGreaterThanOrEqual(
      seen.at,
    );
    const open = await found(true, "in a push to b");
    expect(open.where).toBe("in a push to b, kept");
    expect(open.told).toHaveLength(2);
    expect(open.told.join(" ")).toContain("It may still be there.");
    expect(await found(false, "in a push to c")).toEqual(open);
  });
});

describe("POST /credential/leaked, a connector token", () => {
  it("ends the connection a leaked access or refresh token names, every token with it, and tells its person", async () => {
    await makeWorld(CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted);
    const now = Date.now();
    const tokens = {
      a: { access: "1".repeat(64), refresh: "2".repeat(64) },
      b: { access: "3".repeat(64), refresh: "4".repeat(64) },
    } as const;
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      for (const [id, pair] of Object.entries(tokens)) {
        const grant = {
          id: "g-" + id,
          clientId: "https://client.example/" + id,
          clientName: "Client " + id,
          redirectUri: "https://client.example/cb",
          resource: "https://mcp.example/",
          scope: "repo",
          createdAt: now,
          endsAt: now + 3_600_000,
          lastUsedAt: now,
          revokedAt: null,
          madeWith: "signed-in",
          madeWithId: null,
        };
        AuditSql.act(state.storage, { actor: NOBODY, now }, () =>
          ConnectorSql.insertGrant(state.storage.sql, grant),
        );
        for (const kind of ["access", "refresh"] as const)
          ConnectorSql.insertToken(state.storage.sql, {
            hash: pair[kind],
            grantId: "g-" + id,
            kind,
            pair: "p-" + id,
            expiresAt: kind === "access" ? now + 3_600_000 : null,
            rotatedAt: null,
            successor: null,
            graceUsed: 0,
            revokedAt: null,
            createdAt: now,
          });
      }
    });
    const claim = await serviceSeal("auth", "leaked", {
      for: ACCOUNTS.person,
    });
    // One connection's access token, the other's refresh token.
    const r = await leaked(claim, [tokens.a.access, tokens.b.refresh]);
    expect(r.status).toBe(200);
    expect(await r.json<unknown>()).toEqual({
      revoked: ["connector:g-a", "connector:g-b"],
      unknown: 0,
      computers: [],
    });
    // Each end is in the person's audit log, by nobody, with why.
    const ends = await runInDurableObject(stubOf("person"), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 100)
        .map((r) => r.entry)
        .filter((e) => e.what === "app" && e.after === null)
        .map((e) => [e.before?.["app"], e.by, e.from?.why]),
    );
    expect(ends).toEqual([
      ["g-a", null, "credential-leaked"],
      ["g-b", null, "credential-leaked"],
    ]);
    const after = await runInDurableObject(
      stubOf("person"),
      (_instance, state) =>
        Object.values(tokens)
          .flatMap((pair) => [
            ConnectorSql.selectToken(state.storage.sql, pair.access, "access"),
            ConnectorSql.selectToken(
              state.storage.sql,
              pair.refresh,
              "refresh",
            ),
          ])
          .map((t) => t?.revokedAt ?? null),
    );
    expect(after.every((at) => at !== null)).toBe(true);
    // Already ended: named again, it's only counted, and no second notice.
    const again = await leaked(claim, [tokens.a.refresh]);
    expect(await again.json<unknown>()).toEqual({
      revoked: [],
      unknown: 1,
      computers: [],
    });
    const notices = await stubOf("person").fetch("https://auth/notices", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    const text = await notices.text();
    expect(text).toContain("Client a");
    expect(text).toContain("Client b");
    expect(text).toContain("was found pushed to acme/widgets");
  });
});
