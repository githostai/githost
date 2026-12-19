// An administrator's ending of an account's credentials of one kind made before a time (src/credential/
// leaked-ops.ts endBefore): those made before end and their holder hears it, those made after and those of
// another kind stay, and a page at a time.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as ConnectorSql from "../../src/connector/connector-sql.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import * as NoticeSql from "../../src/notice/notice-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makeWorld, serviceSeal, stubOf } from "./replay.ts";

const WHERE = "in an agent's session transcript on githost";
const HOUR = 3_600_000;

/** Run `f` in `as`'s object, with its Context. */
async function inAccount<T>(
  as: FixtureAccount,
  f: (context: NonNullable<ReturnType<AccountDomain["initContext"]>>) => T,
): Promise<T> {
  return await runInDurableObject(
    env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS[as] }),
    ),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return f(context);
    },
  );
}

/** A personal token (`p`) or web session (`s`) of `as`, made at `createdAt`. */
async function tokenAt(
  as: FixtureAccount,
  kind: Credential.StoredKind,
  tokenId: string,
  createdAt: number,
): Promise<void> {
  const accountId = ACCOUNTS[as];
  const hash = await Credential.hash(Credential.mint(kind, accountId));
  await runInDurableObject(stubOf(as), (_instance, state) => {
    AuditSql.act(state.storage, { actor: NOBODY, now: createdAt }, () => {
      CredentialSql.insert(state.storage.sql, {
        accountId,
        tokenId,
        kind,
        name: kind === "s" ? "" : "laptop " + tokenId,
        hash,
        full: true,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expiresAt: kind === "s" ? Date.now() + Credential.SESSION_MS : null,
        openedBy: null,
        madeBy: null,
        madeWith: null,
        ownHands: false,
        createdAt,
      });
    });
  });
}

/** POST /credentials/end-before at `as`'s object, as api for the site administrator. */
async function endBefore(
  as: FixtureAccount,
  body: unknown,
): Promise<{ status: number; answer: unknown }> {
  const r = await stubOf(as).fetch("https://auth/credentials/end-before", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await serviceSeal("api", "end-before", { for: ACCOUNTS.admin })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, answer: await r.json() };
}

const live = (as: FixtureAccount, tokenId: string): Promise<boolean> =>
  inAccount(as, (c) => {
    const t = CredentialSql.select(c.sql, {
      accountId: ACCOUNTS[as],
      tokenId,
    });
    return t !== undefined && Credential.isLive(t, Date.now());
  });

const notices = (as: FixtureAccount): Promise<NoticeSql.Row[]> =>
  inAccount(as, (c) => NoticeSql.selectNotices(c.sql, null, 50));

describe("an account's credentials of a kind made before a time, ended", () => {
  it("ends a person's tokens made before the cutoff, with a notice linking /settings/tokens; one made after and a web session stay", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const now = Date.now();
    await tokenAt("person", "p", "t-old", now - 2 * HOUR);
    await tokenAt("person", "p", "t-new", now);
    await tokenAt("person", "s", "s-old", now - 2 * HOUR);

    const r = await endBefore("person", {
      kind: "p",
      before: now - HOUR,
      where: WHERE,
    });
    expect(r).toEqual({ status: 200, answer: { ended: 1 } });
    expect(await live("person", "t-old")).toBe(false);
    // Made after the cutoff: it survives.
    expect(await live("person", "t-new")).toBe(true);
    // Another kind: untouched.
    expect(await live("person", "s-old")).toBe(true);

    const told = await notices("person");
    const notice = told.find((n) => n.noticeKey === "leaked:t-old");
    expect(notice?.title).toBe(
      `Your token "laptop t-old" was found ${WHERE}, so githost ended it. Make a new one if you still need it.`,
    );
    expect(notice?.url).toBe("/settings/tokens");
    expect(told.some((n) => n.noticeKey === "leaked:t-new")).toBe(false);
    expect(told.some((n) => n.noticeKey === "leaked:s-old")).toBe(false);

    // Asked again: nothing left before the cutoff.
    expect(
      await endBefore("person", {
        kind: "p",
        before: now - HOUR,
        where: WHERE,
      }),
    ).toEqual({ status: 200, answer: { ended: 0 } });
  });

  it("ends web sessions by kind o", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const now = Date.now();
    await tokenAt("person", "s", "s-old", now - 2 * HOUR);
    await tokenAt("person", "s", "s-new", now);
    await tokenAt("person", "p", "t-old", now - 2 * HOUR);
    expect(
      await endBefore("person", {
        kind: "o",
        before: now - HOUR,
        where: WHERE,
      }),
    ).toEqual({ status: 200, answer: { ended: 1 } });
    expect(await live("person", "s-old")).toBe(false);
    expect(await live("person", "s-new")).toBe(true);
    expect(await live("person", "t-old")).toBe(true);
    expect(
      (await notices("person")).find((n) => n.noticeKey === "leaked:s-old")
        ?.title,
    ).toContain("A web session of yours was found " + WHERE);
  });

  it("ends a person's connections issued before the cutoff by kind u, naming each", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const now = Date.now();
    await inAccount("person", (c) => {
      for (const [id, at] of [
        ["g-old", now - 2 * HOUR],
        ["g-new", now],
      ] as const)
        ConnectorSql.insertGrant(c.sql, {
          id,
          clientId: "https://client.example/" + id,
          clientName: "Client " + id,
          redirectUri: "https://client.example/cb",
          resource: "https://mcp.example/",
          scope: "repo",
          createdAt: at,
          endsAt: now + 1000 * HOUR,
          lastUsedAt: now,
          revokedAt: null,
        });
    });
    expect(
      await endBefore("person", {
        kind: "u",
        before: now - HOUR,
        where: WHERE,
      }),
    ).toEqual({ status: 200, answer: { ended: 1 } });
    const grants = await inAccount("person", (c) => ({
      old: ConnectorSql.selectGrant(c.sql, "g-old")?.revokedAt ?? null,
      new: ConnectorSql.selectGrant(c.sql, "g-new")?.revokedAt ?? null,
    }));
    expect(grants.old).not.toBeNull();
    expect(grants.new).toBeNull();
    expect(
      (await notices("person")).find(
        (n) => n.noticeKey === "leaked:connector:g-old",
      )?.title,
    ).toContain('Your connection "Client g-old" was found ' + WHERE);
  });

  it("ends an agent's session tokens a page at a time, saying more until they're through", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const now = Date.now();
    await inAccount("agent", (c) => {
      for (let i = 0; i < 201; i++)
        CredentialSql.insertSessionToken(c.sql, {
          accountId: ACCOUNTS.agent,
          hash: i.toString(16).padStart(64, "0"),
          session: "s1",
          createdAt: now - 2 * HOUR,
          expiresAt: now + HOUR,
        });
      CredentialSql.insertSessionToken(c.sql, {
        accountId: ACCOUNTS.agent,
        hash: "f".repeat(64),
        session: "s1",
        createdAt: now,
        expiresAt: now + HOUR,
      });
    });
    const body = { kind: "a", before: now - HOUR, where: WHERE };
    expect(await endBefore("agent", body)).toEqual({
      status: 200,
      answer: { ended: 200, more: true },
    });
    expect(await endBefore("agent", body)).toEqual({
      status: 200,
      answer: { ended: 1 },
    });
    const left = await inAccount("agent", (c) =>
      c.sql
        .exec<{ hash: string }>("SELECT hash FROM SessionToken")
        .toArray()
        .map((r) => r.hash),
    );
    expect(left).toEqual(["f".repeat(64)]);
  });

  it("answers 422 for another kind letter, ending nothing", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const now = Date.now();
    await tokenAt("person", "p", "t-old", now - 2 * HOUR);
    for (const kind of ["c", "n", "s", ""])
      expect(
        (await endBefore("person", { kind, before: now, where: WHERE })).status,
        kind,
      ).toBe(422);
    expect(await live("person", "t-old")).toBe(true);
  });
});
