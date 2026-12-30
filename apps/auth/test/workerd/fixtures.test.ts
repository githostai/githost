// The Account Domain and the service scope against their contract fixtures, in workerd: each fixture whose route is ported
// runs in a fresh world (replay.ts) and answers its status, with the fields it names exactly as the
// fixture has them. A route joins PORTED with its aspect's body; a fixture that waits on another
// aspect says why in WAITING.
import { reads } from "@githost/directory/d1";
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { CLAUDE_FIXTURES } from "../fixtures/claude.ts";
import { CODESPACES_FIXTURES } from "../fixtures/codespaces.ts";
import { CREDENTIAL_FIXTURES } from "../fixtures/credential.ts";
import { RATELIMIT_FIXTURES } from "../fixtures/ratelimit.ts";
import { CAPS_FIXTURES } from "../fixtures/caps.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { STOP_FIXTURES } from "../fixtures/stop.ts";
import { holder } from "./money.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import type * as Session from "../../src/session/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { env, runInDurableObject } from "cloudflare:test";
import {
  makeWorld,
  seedSignIn as seedSignInRows,
  matched,
  principalSeal,
  send,
  storeRunner,
  storeToken,
  stubOf,
  type AnyFixture,
} from "./replay.ts";

/** The routes with bodies: the Account's, and the service scope's. */
const PORTED = new Set([
  "POST /",
  "GET /",
  "PATCH /",
  "PUT /zone",
  "GET /site-admin",
  "PUT /site-admin",
  "GET /whoami",
  "POST /rate/late",
  "POST /rate/lease",
  "GET /rate",
  "PUT /rate",
  "GET /caps",
  "PUT /caps",
  "POST /verify",
  "POST /sessions",
  "POST /sessions/oidc",
  "DELETE /sessions/current",
  "GET /web-sessions",
  "DELETE /web-sessions/:id",
  "GET /apps/:appId",
  "GET /tokens",
  "POST /tokens",
  "POST /tokens/full",
  "DELETE /credentials",
  "PUT /tokens/end",
  "GET /tokens/ending",
  "PUT /tokens/ending",
  "DELETE /tokens/ending/:id",
  "POST /tokens/ending",
  "POST /tokens/made-with",
  "POST /tokens/stands",
  "GET /tokens/:tokenId/agents",
  "GET /line",
  "POST /line/link",
  "POST /leaked/link",
  "POST /session/line",
  "POST /leaked/asked",
  "POST /tokens/link-stands",
  "POST /tokens/:tokenId/agents",
  "POST /tokens/replace",
  "DELETE /tokens/:tokenId",
  "PATCH /tokens/:tokenId",
  "POST /tokens/:tokenId/rotate",
  "POST /service/credentials/verify",
  "POST /service/rate/charge",
  "POST /service/acceptance/agents",
  "POST /service/accounts",
  "POST /agents",
  "GET /agents",
  "GET /agents/:name",
  "GET /tree",
  "GET /starts",
  "PUT /starts",
  "POST /repositories",
  "PUT /agents/listed",
  "POST /tree/children",
  "POST /tree/making",
  "POST /tree/rechain",
  "POST /tree/below",
  "POST /retire",
  "GET /plan/usage",
  "PUT /plan",
  "GET /session/:id",
  "GET /billing",
  "POST /billing/checkout",
  "POST /billing/portal",
  "POST /billing/stripe",
  "GET /notice",
  "GET /notices",
  "GET /service/signin/info",
  "GET /service/signin/settings",
  "PUT /service/signin/settings",
  "PUT /service/signin/instance",
  "POST /service/github/page",
  "GET /service/version",
  "GET /service/stuck",
  "PUT /service/version",
  "POST /service/signin/invites",
  "DELETE /service/signin/invites/:email",
  "POST /service/signin/links",
  "DELETE /service/signin/links/:login",
  "GET /service/signin/identities",
  "POST /service/signin/identities/:provider/:subject/keep",
  "DELETE /service/signin/identities/:provider/:subject",
  "POST /session",
  "DELETE /session",
  "GET /goal",
  "PUT /goal",
  "GET /goal/opens",
  "GET /goal/history",
  "GET /goal/told",
  "POST /goal/told",
  "POST /goal/claim",
  "POST /goal/calls",
  "POST /goal/turn",
  "POST /goal/rest",
  "POST /goal/asked",
  "POST /goal/answered",
  "GET /goal/awaits",
  "POST /goal/pull",
  "PUT /session/goal",
  "GET /session/model",
  "PUT /session/model",
  "GET /session/runs-on",
  "GET /session/ran",
  "PUT /session/role",
  "POST /session/wake",
  "GET /session",
  "GET /session/list",
  "PUT /stop/tree",
  "DELETE /stop/tree",
  "GET /stop/tree",
  "POST /stop/tree",
  "POST /stop/tree/lift",
  "POST /stop/told",
  "GET /session/reach",
  "GET /session/token",
  "POST /session/moved",
  "POST /session/wake-check",
  "POST /session/mod",
  "POST /session/covered",
  "POST /session/assign",
  "POST /session/asked",
  "POST /session/first",
  "POST /session/heard",
  "PUT /session/listed",
  "POST /session/usage",
  "GET /usage/goals",
  "GET /usage/days",
  "GET /answers",
  "GET /transcripts/:session",
  "PUT /transcripts/:session",
  "POST /transcripts/:session",
  "GET /budget",
  "GET /budget/spare",
  "GET /budget/above",
  "PUT /budget/children/:id",
  "POST /budget/fund",
  "POST /budget/ask",
  "POST /budget/below/ask",
  "POST /budget/below/spend",
  "GET /budget/used",
  "POST /budget/fundable",
  "POST /budget/give",
  "POST /budget/land",
  "POST /joins",
  "GET /joins/:id",
  "POST /service/join",
  "GET /runners",
  "GET /runners/:id",
  "GET /runners/:id/allowed",
  "GET /runners/:id/takes/:accountId",
  "PUT /runners/:id/allowed/:accountId",
  "DELETE /runners/:id/allowed/:accountId",
  "PATCH /runners/:id",
  "POST /runners/:id/update",
  "PUT /runners/:id/keep-updated",
  "DELETE /runners/:id",
  "POST /runner/verify",
  "POST /runner/leave",
  "POST /runner/next-version",
  "POST /runner/container",
  "POST /claude-login",
  "PUT /claude-login",
  "POST /claude-login/lease",
  "DELETE /claude-login/lease",
  "GET /claude",
  "POST /claude/spend",
  "POST /runners/pick",
  "POST /connector/codes",
  "POST /connector/token",
  "GET /connector/grants",
  "DELETE /connector/grants/:id",
  "GET /service/oauth/request",
  "POST /service/oauth/consent",
  "GET /service/connections",
  "DELETE /service/connections/:id",
]);

/** A fixture waiting on another aspect's port, by name, with why. */
const WAITING: Readonly<Record<string, string>> = {};

/** A row in auth's D1 `signin`, as the sign-in flow would have left it. */
async function seedSignIn(
  sql: string,
  ...values: (string | number)[]
): Promise<void> {
  await seedSignInRows([
    env.signin.prepare(sql + " RETURNING 1").bind(...values),
  ]);
}

/** Mona's GitHub identity, linked to the world's person. */
const monaOnGitHub = async (): Promise<void> => {
  await seedSignIn(
    "INSERT INTO identities (provider, issuer, subject, account_id, email, created_at) " +
      "VALUES ('github', 'https://github.com', '583231', ?, 'mona@example.com', 0)",
    ACCOUNTS.person,
  );
};

/** Entries of the world's agent's ledger, in order. */
async function seedLedger(
  ...entries: readonly Parameters<typeof Ledger.moneyEntry>[0][]
): Promise<void> {
  await runInDurableObject(stubOf("agent"), (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    state.storage.transactionSync(() => {
      for (const e of entries) LedgerSql.append(context, Ledger.moneyEntry(e));
    });
  });
}

/** What the world's agent's person gave it. */
const personGave = (microUsd: number) => ({
  id: "fund:" + String(microUsd),
  kind: "open" as const,
  at: Date.now(),
  microUsd,
  agentId: ACCOUNTS.agent,
  byId: ACCOUNTS.person,
});

/** One turn on claude-opus-5-5 ($4 and $20 per million, cache reads $0.20). */
const turn = (
  id: string,
  tokens: { input: number; output: number; cacheRead: number },
): Session.Turn => ({
  turn: id,
  state: "working",
  at: Date.now(),
  usage: [
    {
      model: "claude-opus-5-5",
      cacheCreation: 0,
      cacheCreation1h: 0,
      ...tokens,
    },
  ],
});

/** The person's runner `r1`, registered. */
const personsRunner = async (): Promise<void> => {
  await storeRunner("person", false);
};

/** The agent's session `s1` on the person's runner `r1`, starting. */
const agentsSession = async (): Promise<void> => {
  await runInDurableObject(stubOf("agent"), (_instance, state) => {
    SessionSql.insert(
      state.storage.sql,
      {
        accountId: ACCOUNTS.agent,
        id: "s1",
        runner: "r1",
        runnerOwnerId: ACCOUNTS.person,
        startedBy: ACCOUNTS.person,
        goal: null,
        message: null,
        renews: null,
        resumes: null,
        metered: false,
        place: "computer",
      },
      Date.now(),
    );
  });
};

/** What a fixture's world has beyond the usual, by name. */
const SETUP: Readonly<Record<string, () => Promise<void>>> = {
  "auth reads what an administrator's sign-in link is about to be made from, and says whom it's for":
    async () => {
      await storeToken("person", "p", {
        full: true,
        revoked: false,
        tokenId: "t1",
      });
    },
  "a person lists their runners": personsRunner,
  "a person reads one of their runners": personsRunner,
  "a person gives their computer a name": personsRunner,
  "a capacity past 64 is refused": personsRunner,
  "a person has their computer update its githost-runner": personsRunner,
  "a person has their computer keep its githost-runner up to date":
    personsRunner,
  "a person removes their runner": personsRunner,
  "a person lets their agent start agents on their computer": personsRunner,
  "a person reads who may start agents on their computer": personsRunner,
  "auth asks whether a person may start agents on a computer, for an agent they're taking over":
    personsRunner,
  "a person takes someone off their computer's list": personsRunner,
  "the owner's one runner is picked, though it hasn't been seen": personsRunner,
  "an agent's person owner starts its session": personsRunner,
  "an agent tells its owner its compact state": personsRunner,
  "the session-moved consumer applies a move": agentsSession,
  "an agent reports a turn's usage": agentsSession,
  "a runner asks where a transcript part starts": agentsSession,
  "an administrator reads the sign-in settings": async () => {
    await seedSignIn(
      "INSERT INTO settings (key, value) VALUES ('verifiedEmail', 'true'), ('claimed', ?)",
      JSON.stringify({ accountId: ACCOUNTS.admin, at: 0 }),
    );
  },
  "an administrator opens joining, leaving out verifiedEmail, which keeps it":
    async () => {
      await seedSignIn(
        "INSERT INTO settings (key, value) VALUES ('verifiedEmail', 'true')",
      );
    },
  "the sign-in page's info, to anyone": async () => {
    await seedSignIn(
      "INSERT INTO settings (key, value) VALUES ('claimed', ?)",
      JSON.stringify({ accountId: ACCOUNTS.admin, at: 0 }),
    );
  },
  "an administrator withdraws an invitation": async () => {
    await seedSignIn(
      "INSERT INTO invites (email, invited_by, created_at) VALUES ('hubot@example.com', ?, 0)",
      ACCOUNTS.admin,
    );
  },
  "an administrator revokes a person's sign-in link": async () => {
    await seedSignIn(
      "INSERT INTO links (hash, account_id, created_by, created_at, expires_at) " +
        "VALUES ('fixture-link', ?, ?, 0, ?) ON CONFLICT (account_id) DO NOTHING",
      ACCOUNTS.person,
      ACCOUNTS.admin,
      Date.now() + 3_600_000,
    );
  },
  "an agent reads its own budget": async () => {
    await seedLedger(personGave(5_000_000));
  },
  "an agent can't hand a child more than it has left": async () => {
    await holder(ACCOUNTS.agent + 1, 0, ACCOUNTS.agent);
    await seedLedger(personGave(1_000_000));
  },
  "a budget gets back what a retired agent didn't spend": async () => {
    await seedLedger(personGave(5_000_000), {
      id: "open:1",
      kind: "open",
      at: Date.now() + 1,
      microUsd: -2_000_000,
      agentId: ACCOUNTS.agent + 1,
      byId: ACCOUNTS.agent,
    });
  },
  "an agent's person owner reads its spend by goal": async () => {
    await agentsSession();
    // Its own 100 with no goal; 625 on mona/notes#7; 200 on mona/notes#8.
    const reported = async (
      goal: Session.Goal | null,
      t: Session.Turn,
    ): Promise<void> => {
      await runInDurableObject(stubOf("agent"), (_instance, state) => {
        state.storage.sql
          .exec(
            "UPDATE Session SET goal = ? WHERE id = 's1' RETURNING id",
            goal === null ? null : JSON.stringify(goal),
          )
          .toArray();
      });
      const response = await stubOf("agent").fetch(
        "https://auth/session/usage",
        {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " + (await principalSeal("agent", "session")),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ session: "s1", turns: [t] }),
        },
      );
      if (response.status !== 200) throw new Error(await response.text());
    };
    await reported(
      null,
      turn("a3__________.1", { input: 25, output: 0, cacheRead: 0 }),
    );
    await reported(
      { repo: "mona/notes", number: 7 },
      turn("a1__________.1", { input: 1, output: 31, cacheRead: 5 }),
    );
    await reported(
      { repo: "mona/notes", number: 8 },
      turn("a2__________.1", { input: 0, output: 10, cacheRead: 0 }),
    );
  },
  "an agent's person owner reads one of its sessions": agentsSession,
  "a person lists their identities": monaOnGitHub,
  "unlinking the last way in is refused": monaOnGitHub,
};

const FIXTURES: readonly AnyFixture[] = [
  ...Object.values(ACCOUNT_FIXTURES),
  ...Object.values(CREDENTIAL_FIXTURES),
  ...Object.values(CLAUDE_FIXTURES),
  ...Object.values(CODESPACES_FIXTURES),
  ...Object.values(RATELIMIT_FIXTURES),
  ...Object.values(CAPS_FIXTURES),
  ...Object.values(AGENTS_FIXTURES),
  ...Object.values(RUNNER_FIXTURES),
  ...Object.values(SERVICE_FIXTURES),
  ...Object.values(SESSION_FIXTURES),
  ...Object.values(STOP_FIXTURES),
];

describe("the Account Domain's fixtures", () => {
  for (const f of FIXTURES.filter(
    (f) =>
      PORTED.has(f.method + " " + f.route) && WAITING[f.name] === undefined,
  ))
    it(f.name, async () => {
      await makeWorld(f);
      await SETUP[f.name]?.();
      const { status, body } = await send(f);
      expect({ status, body: matched(body, f.match) }).toEqual({
        status: f.status,
        body: matched(f.answer, f.match),
      });
    });
});
