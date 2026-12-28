// What the token routes read and write at the Account they call, measured at two sizes: each route's
// fixture in its own world, and again beside many tokens, web sessions, agents a token made and
// agents whose tokens end. Held to what each route declares (routes.ts) past the class's request rows.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as LineageSql from "../../src/lineage/lineage-sql.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import * as EndingSql from "../../src/credential/ending-sql.ts";
import type * as Credential from "../../src/credential/credential.ts";
import { CREDENTIAL_FIXTURES } from "../fixtures/credential.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  send,
  storeToken,
  stubOf,
  type AnyFixture,
} from "./replay.ts";
import {
  countRowsAt,
  expectWithinRoute,
  plansAt,
  type Rows,
  type Statement,
} from "./rows-at.ts";

/** How much more the larger world holds. */
const MANY = {
  live: 200,
  ended: 200,
  /** Values renewals replaced (a token renewed hourly for days): the list reads none of them. */
  replaced: 200,
  sessions: 40,
  /** Agents a token made: past a page of them (GET /tokens/:tokenId/agents, ≤100 a page). */
  agents: 150,
  /** Agents whose tokens end: past the list's 200 (Credential.MAX_ENDING). */
  ending: 250,
} as const;

/** The stored hash of `fill`'s live token `i`. */
const liveHash = (i: number): string => i.toString(16).padStart(64, "0");

/** Fill `account` with MANY of everything, the web sessions half opened by `openedBy`. */
async function fill(account: FixtureAccount, openedBy: string): Promise<void> {
  const accountId = ACCOUNTS[account];
  await runInDurableObject(stubOf(account), (_instance, state) => {
    const { sql } = state.storage;
    const now = Date.now();
    AuditSql.act(state.storage, { actor: NOBODY, now }, () => {
      const token = (
        tokenId: string,
        kind: Credential.StoredKind,
        opened: string | null,
        hash: string = crypto.randomUUID(),
      ): void => {
        CredentialSql.insert(sql, {
          accountId,
          tokenId,
          kind,
          name: kind === "s" ? "" : tokenId,
          hash,
          full: false,
          permissions: { contents: "read" },
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expiresAt: now + 30 * 86_400_000,
          openedBy: opened,
          madeBy: ACCOUNTS.person,
          madeWith: "signed-in",
          ownHands: false,
          // Before the fixtures' `at`, so a member who left made each of them by then.
          createdAt: 500,
        });
      };
      for (let i = 0; i < MANY.live; i++)
        token("live-" + String(i), "p", null, liveHash(i));
      for (let i = 0; i < MANY.ended; i++) {
        token("ended-" + String(i), "p", null);
        CredentialSql.revoke(
          sql,
          { accountId, tokenId: "ended-" + String(i) },
          now - 1_000,
        );
      }
      for (let i = 0; i < MANY.replaced; i++) {
        token("replaced-" + String(i), "p", null);
        CredentialSql.revoke(
          sql,
          { accountId, tokenId: "replaced-" + String(i) },
          now - 500,
        );
        CredentialSql.markReplaced(sql, {
          accountId,
          tokenId: "replaced-" + String(i),
        });
      }
      for (let i = 0; i < MANY.sessions; i++)
        token("s-" + String(i), "s", i % 2 === 0 ? openedBy : null);
    });
    for (let i = 0; i < MANY.agents; i++)
      CredentialSql.insertTokenAgent(sql, openedBy, 1_000_000 + i, now);
    for (let i = 0; i < MANY.ending; i++)
      EndingSql.upsertEnding(sql, {
        agentId: 2_000_000 + i,
        login: "mona/a" + String(i),
        chain: [],
        givers: [],
        warning: "week",
        endsAt: now + 5 * 86_400_000,
        madeAt: now - 86_400_000,
        usedAt: null,
      });
  });
}

/** A fixture's request, its rows counted at the Account it calls, in a world `more` adds to. */
async function rowsOf(
  f: AnyFixture,
  more: ((account: FixtureAccount) => Promise<void>) | null,
  before: ((account: FixtureAccount) => Promise<void>) | undefined,
): Promise<Rows & { readonly statements: readonly Statement[] }> {
  await makeWorld(f);
  const account = f.account;
  if (account === null) throw new Error("not an Account's route");
  await before?.(account);
  if (more !== null) await more(account);
  const count = await countRowsAt(account);
  const { status } = await send(f);
  expect(status, f.name).toBe(f.status);
  const rows = count();
  for (const [query, r] of rows.by)
    console.log(
      "  " + String(r.read) + " R " + String(r.written) + " W  " + query,
    );
  return {
    read: rows.read,
    written: rows.written,
    statements: rows.statements,
  };
}

const revoked = CREDENTIAL_FIXTURES.anAgentSPersonOwnerRevokesTheAgentSToken;
const personSession: AnyFixture["caller"] = {
  kind: "seal",
  as: "person",
  token: "session",
};

/** The fixture's token `t1` made fine-grained, as an agent's token is rotated. */
async function fineGrained(account: FixtureAccount): Promise<void> {
  await runInDurableObject(stubOf(account), (_instance, state) => {
    AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
      state.storage.sql.exec("UPDATE Token SET full = 0 WHERE tokenId = 't1'");
    });
  });
}

/** The world's tokens that never end made to end: so the tokens that end last are carried on. */
async function noEndless(account: FixtureAccount): Promise<void> {
  await runInDurableObject(stubOf(account), (_instance, state) => {
    AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
      state.storage.sql.exec(
        "UPDATE Token SET expiresAt = ? WHERE kind = 'p' AND expiresAt IS NULL",
        Date.now() + 29 * 86_400_000,
      );
    });
  });
}

const MEASURED: readonly {
  readonly f: AnyFixture;
  readonly token: string;
  readonly before?: (account: FixtureAccount) => Promise<void>;
}[] = [
  {
    f: {
      ...revoked,
      name: "an agent's person owner rotates the agent's token",
      method: "POST",
      route: "/tokens/:tokenId/rotate",
      path: "/tokens/t1/rotate",
      status: 201,
    },
    token: "t1",
    before: fineGrained,
  },
  {
    f: {
      ...CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted,
      name: "32 leaked hashes, each a live token",
      body: {
        hashes: Array.from({ length: 32 }, (_, i) => liveHash(i)),
        where: "in a test",
        kept: true,
      },
    },
    token: "t1",
  },
  {
    f: {
      ...revoked,
      name: "an agent's person owner lists its tokens",
      method: "GET",
      route: "/tokens",
      path: "/tokens",
      status: 200,
    },
    token: "t1",
  },
  {
    f: {
      ...revoked,
      name: "an agent's person owner revokes it",
      method: "POST",
      route: "/revoke",
      path: "/revoke",
      caller: personSession,
      status: 200,
    },
    token: "t1",
  },
  {
    f: {
      ...revoked,
      name: "an agent's person owner reads its page",
      method: "GET",
      route: "/page",
      path: "/page?sessions=10&ledger=1&tokens=1",
      status: 200,
    },
    token: "t1",
  },
  { f: CREDENTIAL_FIXTURES.aPersonSignsOutEverywhere, token: "t1" },
  {
    f: CREDENTIAL_FIXTURES.anAgentSPersonOwnerRevokesTheAgentSToken,
    token: "t1",
  },
  {
    f: CREDENTIAL_FIXTURES.anAgentSPersonOwnerRenamesTheAgentSToken,
    token: "t1",
  },
  { f: CREDENTIAL_FIXTURES.aPersonForgetsAnAgentsEnd, token: "t1" },
  {
    f: {
      ...CREDENTIAL_FIXTURES.theAgentsATokenMade,
      name: "the account lists a full page of the agents its token made",
      path: "/tokens/t1/agents?limit=100",
    },
    token: "t1",
  },
  { f: CREDENTIAL_FIXTURES.authReadsWhatATokenCameFrom, token: "t1" },
  {
    f: CREDENTIAL_FIXTURES.authReadsWhatASignInLinkIsMadeFrom,
    token: "t1",
    before: async () => {
      await storeToken("person", "p", {
        full: true,
        revoked: false,
        tokenId: "t1",
      });
    },
  },
  {
    f: {
      ...CREDENTIAL_FIXTURES.authSaysASignInLinkWasMadeWithWhatLeaked,
      body: { id: "t1" },
    },
    token: "t1",
    before: muchCameFromIt,
  },
  { f: CREDENTIAL_FIXTURES.authAsksWhetherASignInLinkStands, token: "t1" },
  { f: CREDENTIAL_FIXTURES.authRecordsAnAgentUnderAToken, token: "t1" },
  { f: CREDENTIAL_FIXTURES.theAgentsWhoseTokensEnd, token: "t1" },
  { f: CREDENTIAL_FIXTURES.aPersonCarriesAgentsOn, token: "t1" },
  {
    f: {
      ...CREDENTIAL_FIXTURES.aPersonCarriesAgentsOn,
      name: "a person signed in carries on 200 agents of their list",
      body: {
        agents: Array.from({ length: 200 }, (_, i) => 2_000_000 + i),
        expiresAt: Date.now() + 90 * 86_400_000,
      },
    },
    token: "t1",
  },
  { f: CREDENTIAL_FIXTURES.anAgentTellsItsPersonItsTokensEnd, token: "t1" },
  {
    f: {
      ...CREDENTIAL_FIXTURES.anotherOwnersTokensAreAskedAfter,
      name: "an owner's account says it of 200 agents, each with the most above it",
      body: {
        agents: Array.from({ length: 200 }, (_, i) =>
          Array.from(
            { length: 9 },
            (_, n) => 1_000_000 + ((i + n) % MANY.agents),
          ),
        ),
      },
    },
    token: "t1",
  },
  {
    f: CREDENTIAL_FIXTURES.anAgentWithATokenThatNeverEndsIsntCarriedOn,
    token: "t1",
  },
  {
    f: {
      ...CREDENTIAL_FIXTURES.anAgentWithATokenThatNeverEndsIsntCarriedOn,
      name: "an agent's tokens that end last are all carried on",
      status: 200,
    },
    token: "t1",
    before: noEndless,
  },
  { f: CREDENTIAL_FIXTURES.theTokensALeavingMemberMadeEnd, token: "t1" },
  { f: CREDENTIAL_FIXTURES.aLeakedHashThatNamesNothingIsCounted, token: "t1" },
  { f: AGENTS_FIXTURES.replaceTokens, token: "t1" },
  { f: CREDENTIAL_FIXTURES.aPersonListsTheirBrowsers, token: "t1" },
  {
    f: {
      ...CREDENTIAL_FIXTURES.aPersonListsTheirBrowsers,
      name: "a person signs one of their browsers out",
      method: "DELETE",
      route: "/web-sessions/:id",
      path: "/web-sessions/one-browser",
      status: 204,
    },
    token: "t1",
    before: oneBrowser,
  },
];

/** More than a page of tokens and browsers came from it, and more links than a page. */
async function muchCameFromIt(): Promise<void> {
  await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
    for (let i = 0; i < 40; i++) {
      LineageSql.insertMadeFrom(storage.sql, "live-" + String(i), ["t1"]);
      LineageSql.insertMadeFrom(storage.sql, "s-" + String(i), ["t1"]);
      LineageSql.insertLinkFor(storage.sql, 500 + i, ["t1"]);
    }
  });
}

/** One browser of the person's, to sign out. */
async function oneBrowser(): Promise<void> {
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    const now = Date.now();
    AuditSql.act(state.storage, { actor: NOBODY, now }, () => {
      CredentialSql.insert(state.storage.sql, {
        accountId: ACCOUNTS.person,
        tokenId: "one-browser",
        kind: "s",
        name: "",
        hash: "one-browser",
        full: true,
        permissions: {},
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expiresAt: now + 86_400_000,
        openedBy: null,
        madeBy: null,
        madeWith: null,
        ownHands: false,
        createdAt: 500,
      });
    });
  });
}

describe("the token routes' rows, beside a few and beside many", () => {
  for (const { f, token, before } of MEASURED)
    it(f.name, async () => {
      const few = await rowsOf(f, null, before);
      const many = await rowsOf(f, (account) => fill(account, token), before);
      expectWithinRoute(f.method + " " + f.route, few);
      expectWithinRoute(f.method + " " + f.route, many);
    });
});

describe("the routes that find an account's web sessions read them by their index", () => {
  const routes: readonly AnyFixture[] = [
    CREDENTIAL_FIXTURES.aPersonSignsOutEverywhere,
    CREDENTIAL_FIXTURES.aPersonListsTheirBrowsers,
    AGENTS_FIXTURES.replaceTokens,
    {
      ...revoked,
      name: "an agent's person owner revokes it",
      method: "POST",
      route: "/revoke",
      path: "/revoke",
      caller: personSession,
      status: 200,
    },
    // A new web session sweeps the expired ones first.
    CREDENTIAL_FIXTURES.authSSignInOpensASessionForTheAccountItResolved,
  ];
  for (const f of routes)
    it(f.method + " " + f.route, async () => {
      const { statements } = await rowsOf(
        f,
        (account) => fill(account, "t1"),
        undefined,
      );
      const account = f.account;
      if (account === null) throw new Error("not an Account's route");
      const plans = (await plansAt(account, statements)).filter(({ query }) =>
        /\bToken\b/.test(query),
      );
      const sessions = plans.filter(({ query }) =>
        query.includes("kind = 's'"),
      );
      expect(sessions.length, "it finds web sessions").toBeGreaterThan(0);
      for (const { query, plan } of sessions)
        expect(plan, query).toMatch(
          /USING (COVERING )?INDEX Token(Session|SignedIn|OpenedBy) /,
        );
      for (const { query, plan } of plans)
        expect(plan, query).not.toMatch(/SCAN Token\b(?! USING)/);
    });
});

describe("the token list reads the live tokens and a page of the ended, by their indexes", () => {
  it("reads a few rows for each token it answers with, and walks no table", async () => {
    const list: AnyFixture = {
      ...revoked,
      name: "an agent's person owner lists its tokens",
      method: "GET",
      route: "/tokens",
      path: "/tokens",
      status: 200,
    };
    const many = await rowsOf(
      list,
      (account) => fill(account, "t1"),
      undefined,
    );
    // Its answer: the fixture's own token, MANY.live live ones and MANY.ended ended ones, all within
    // the cap. What it reads past them is what a cap's worth would cost, not every token kept.
    const answered = 1 + MANY.live + MANY.ended;
    expect(many.read).toBeLessThanOrEqual(3 * answered);
    const plans = await plansAt("agent", many.statements);
    const reads = plans.filter(({ query }) => /\bFROM Token\b/.test(query));
    expect(reads.length).toBeGreaterThan(0);
    for (const { query, plan } of reads)
      expect(plan, query).not.toMatch(/SCAN Token\b(?! USING)/);
  });
});
