// test/mock/auth.ts as a Worker beside web, for ui.test and the review serve (review-serve.ts):
// its types stripped, named like auth so web's AuthService and AccountDomain bindings reach it, and
// its answers from auth's own fixtures. One session (SESSION, as ada) and one personal token (TOKEN)
// work; any other is refused.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { mint } from "@githost/auth/credential";
import type * as Credential from "@githost/auth/credential";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import { ACCOUNT_FIXTURES } from "@githost/auth/fixtures/account";
import { RUNNER_FIXTURES } from "@githost/auth/fixtures/runner";
import { AGENTS_FIXTURES } from "@githost/auth/fixtures/agents";
import { SESSION_FIXTURES } from "@githost/auth/fixtures/session";
import type * as Session from "@githost/auth/session";
import type * as Agents from "@githost/auth/agents";
import type * as Runner from "@githost/auth/runner";
import type * as Account from "@githost/auth/account";
import type * as Service from "@githost/auth/service";
import type { startWorkers } from "../../../../scripts/workers.ts";

/** One Worker as scripts/workers.ts takes it. */
type WorkerOptions = Exclude<
  Parameters<typeof startWorkers>[0]["workers"][number],
  { dir: string }
>;

/** The session cookie the stand-in verifies, as ada (an administrator). */
export const SESSION = mint("s", 101);
/** builder-1's id: ada's agent, ada/builder-1. */
export const BUILDER_ID = 2 ** 40 + 1;
/** builder-1's seal: repo's stand-in gives it read on atlas, so pages show a read-only viewer. */
export const AGENT_SEAL = "v2.seal.builder-1";
/** A session as ada's agent builder-1, for what an agent viewer sees. */
export const AGENT_SESSION = mint("s", BUILDER_ID);
/** builder-1's session as its run opens it: auth refuses it the agent's own tokens. */
export const RUN_SESSION = mint("s", BUILDER_ID);
/** A session past its rate limit (a104's Account verifies it with no seal): every page is 429. */
export const LIMITED_SESSION = mint("s", 104);
/** A session met mid-deploy (a105's Account answers lib's changeover, 503 claims-invalid): updating. */
export const CHANGEOVER_SESSION = mint("s", 105);
/** A session whose Account (a106) doesn't answer. */
export const SILENT_SESSION = mint("s", 106);
/** ada's session too, but one her full-access token opened: it does all she can. */
export const TOKEN_SESSION = mint("s", 101);
/** ada's personal token: the stand-in opens SESSION for it at POST /sessions. */
export const TOKEN = mint("p", 101);

/** auth's verify answer for SESSION, from auth's fixtures, as ada. */
function verified(): Credential.Verified {
  const f = Object.values(CREDENTIAL_FIXTURES).find(
    (x) =>
      x.route === "/verify" &&
      x.caller.kind === "raw" &&
      x.caller.token === "session",
  );
  if (f === undefined || f.answer === null || !("principal" in f.answer))
    throw new Error("auth's fixtures have no session verify");
  return {
    ...f.answer,
    seal: "v2.seal",
    principal: { ...f.answer.principal, login: "ada" },
    viewer: { siteAdmin: true, openedBy: null, zone: null },
  };
}

/** auth's verify answer for AGENT_SESSION: ada's agent builder-1, no site administrator. */
function verifiedAgent(): Credential.Verified {
  const v = verified();
  return {
    ...v,
    // Its own seal, which the repository stand-in reads as a reader's (a read-only viewer).
    seal: AGENT_SEAL,
    principal: {
      ...v.principal,
      accountId: BUILDER_ID,
      login: "ada/builder-1",
      type: "Bot",
      ownerId: 101,
    },
    viewer: { siteAdmin: false, openedBy: null, zone: null },
  };
}

/** ada's Account as she reads it herself (GET /), from auth's fixture of the account itself. */
function account(): Account.Val {
  return {
    ...ACCOUNT_FIXTURES.theAccountItselfSeesEverything.answer,
    accountId: 101,
    login: "ada",
    name: "Ada Lovelace",
    bio: "Writes the first programs.",
    siteAdmin: true,
    createdAt: Date.UTC(2026, 10, 1),
  };
}

/** ada's one runner, r1 ("laptop"), from auth's fixture of a person reading one of theirs. */
function runner(): Runner.View {
  return {
    ...RUNNER_FIXTURES.get.answer,
    createdBy: 101,
    createdAt: Date.UTC(2026, 10, 2),
    lastUsedAt: Date.UTC(2026, 11, 9, 11, 0),
    // Nobody is signed in to Claude Code there, as githost-runner last said: the list leads to its page.
    conditions: ["Couldn't find a Claude Code sign-in on this computer"],
  };
}

/** The first agent account id (lib/directory's isAgentId), as repo-worker seeds them. */
const AGENT = 2 ** 40;

/**
 * The tokens ada and her builder-1 have, from auth's fixtures of listing and making one: her
 * full "laptop", a fine-grained "ci" on atlas (7), and a revoked one; builder-1's one; and the
 * answer a create takes its shape from.
 */
function tokens(): {
  readonly lists: Record<string, Credential.TokenList>;
  readonly created: Credential.TokenCreated;
} {
  const full = CREDENTIAL_FIXTURES.theAccountListsItsTokens.answer.tokens[0];
  const made = CREDENTIAL_FIXTURES.makeAFineGrainedToken.answer;
  if (full === undefined) throw new Error("auth's list fixture has no token");
  const at = Date.UTC(2026, 11, 1);
  return {
    lists: {
      a101: {
        tokens: [
          {
            ...full,
            accountId: 101,
            tokenId: "t1",
            name: "laptop",
            createdAt: at,
            lastUsedAt: at,
            expiresAt: Date.UTC(2027, 1, 1),
          },
          {
            ...made.view,
            accountId: 101,
            tokenId: "t2",
            name: "ci",
            // atlas, hopper's private diary, which ada can't see, and a repository since deleted.
            repositories: [7, 9, 999],
            createdAt: at,
            // In its last two weeks: its row warns.
            expiresAt: Date.now() + 6 * 86_400_000,
          },
          // Manages the acceptance org's agents (a1), and never ends.
          {
            ...made.view,
            accountId: 101,
            tokenId: "t3",
            name: "enroll",
            agentsOrg: 1,
            repositories: [7],
            createdAt: at,
            expiresAt: null,
          },
          {
            ...full,
            accountId: 101,
            tokenId: "t0",
            name: "old-laptop",
            createdAt: at - 86_400_000,
            revokedAt: at,
            expiresAt: Date.UTC(2027, 1, 1),
          },
        ],
        more: false,
      },
      // The acceptance org's agent: ada reads its tokens as an owner of the org.
      [`a${String(AGENT + 2)}`]: {
        tokens: [
          {
            ...made.view,
            accountId: AGENT + 2,
            // Whoever made it, the directory no longer names.
            madeBy: 998,
            tokenId: "t6",
            name: "scout-ci",
            createdAt: at,
            expiresAt: Date.UTC(2027, 1, 1),
          },
        ],
        more: false,
      },
      [`a${String(AGENT + 1)}`]: {
        tokens: [
          {
            ...made.view,
            accountId: AGENT + 1,
            tokenId: "t5",
            name: "deploy",
            createdAt: at,
            expiresAt: Date.UTC(2027, 1, 1),
          },
        ],
        more: false,
      },
      // grace's: ada reads them as a site administrator.
      a102: {
        tokens: [
          {
            ...full,
            accountId: 102,
            tokenId: "t7",
            name: "workstation",
            createdAt: at,
            lastUsedAt: at,
            expiresAt: Date.UTC(2027, 1, 1),
          },
        ],
        more: false,
      },
      // old-bot's: revoked, so none live; ada may still read the list.
      [`a${String(AGENT + 3)}`]: { tokens: [], more: false },
      // acceptance/tidy's, which hopper made before leaving, and one of ada's own.
      [`a${String(AGENT + 60)}`]: {
        tokens: [
          ["t20", "deploy-script", 103] as const,
          ["t21", "ada-made", 101] as const,
        ].map(([tokenId, name, madeBy]) => ({
          ...made.view,
          accountId: AGENT + 60,
          tokenId,
          name,
          madeBy,
          createdAt: at,
          lastUsedAt: at,
          expiresAt: null,
        })),
        more: false,
      },
      // x-sync's one token ended yesterday: it's paused.
      [`a${String(AGENT + 9)}`]: {
        tokens: [
          {
            ...made.view,
            accountId: AGENT + 9,
            tokenId: "t9x",
            name: "x-sync-host",
            createdAt: at,
            expiresAt: Date.now() - 86_400_000,
          },
        ],
        more: false,
      },
    },
    created: made,
  };
}

/**
 * ada/builder-1's sessions (its Account, a<AGENT+1>), from auth's by-id fixture: s2 running on
 * ada's laptop runner (r1) on atlas's issue 3, renewing s1, which ended; s2's transcript is
 * empty so far. Its budget is auth's fixture's.
 */
function sessions(
  limit: "none" | "minutes" | "cost",
  asks = false,
): Record<
  string,
  { readonly byId: Record<string, Session.Detail>; readonly budget: unknown }
> {
  const base = SESSION_FIXTURES.sessionById.answer;
  const at = Date.UTC(2026, 11, 9, 10, 0, 0);
  const s1: Session.Detail = {
    ...base,
    id: "s1",
    state: "ended",
    since: at - 3_600_000,
    startedAt: at - 7_200_000,
    startedBy: 101,
    goalSetBy: 101,
    goalSetAt: at - 7_200_000,
    endedAt: at - 3_600_000,
    endedWhy: "renewed",
    stopCause: "renewed",
    endedBy: 101,
    renewedBy: { id: "s2", startedAt: at - 3_600_000, startedBy: 101 },
    kept: [
      {
        repo: ".",
        repository: "acceptance/atlas",
        ref: "ended/ada/builder-1/20261209T090000Z",
        sha: "0123456789abcdef0123456789abcdef01234567",
        result: null,
        notes: [],
      },
      {
        repo: "docs",
        repository: null,
        ref: null,
        sha: null,
        result: "failed",
        notes: ["githost refused the push"],
      },
    ],
  };
  const guide = (role: string, program: string): Session.Detail["guide"] => ({
    role,
    program,
    commit: "a1".repeat(20),
    text: "Work in the open.",
    cut: false,
    files: [`roles/${role}.md`],
    setAt: at - 3_600_000,
    setBy: 101,
  });
  const s2: Session.Detail = {
    ...base,
    id: "s2",
    state: "running",
    workdir: "/work/.githost-runner/agents/ada/builder-1",
    since: at - 3_600_000,
    startedAt: at - 3_600_000,
    startedBy: 101,
    goal: { repo: "acceptance/atlas", number: 3 },
    goalSetBy: 101,
    goalSetAt: at - 3_600_000,
    renews: "s1",
    guide: guide("worker", "acceptance/atlas"),
    asking: asks ? { for: "permission prompt", since: at - 240_000 } : null,
    // The Claude app lost it twenty minutes ago.
    remoteControlLink: {
      live: false,
      since: at - 1_200_000,
      cause: "disconnected",
    },
    setup: {
      failed: "postCreateCommand failed",
      size: "standard-4",
      settings:
        "This repository's Claude Code settings aren't used, because it's a fork of somebody else's.",
    },
    failedTurn: null,
    usage: {
      activity: "working",
      activitySince: at - 60_000,
      activityAt: at - 60_000,
      waits: null,
      started: null,
      wakeAt: null,
      models: [
        {
          model: "claude-opus-5-5",
          uncached: 50_000,
          cached: 120_000,
          output: 3_100,
        },
      ],
    },
  };
  // Waiting on someone: asleep until a message, unreachable (nothing takes its deliveries), and
  // out of budget until funded.
  const waiting = (
    id: string,
    extra: Partial<Session.Detail>,
  ): Session.Detail => ({
    ...s2,
    id,
    renews: null,
    guide: null,
    usage: null,
    remoteControlLink: null,
    asking: null,
    setup: null,
    failedTurn: null,
    goal: { repo: "acceptance/atlas", number: Number(id.slice(1)) + 10 },
    ...extra,
  });
  // Set to an effort Claude Code doesn't know, which it ran at medium without a word (#235).
  const s3 = waiting("s3", {
    model: "claude-opus-5-5",
    effort: "hihg",
    modelFrom: "default",
    effortFrom: "chosen",
    ran: { model: "claude-opus-5-5", effort: "medium" },
    state: "asleep",
    since: at - 1_800_000,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
  });
  // Asleep with something against it: its last turn refused, and its owner's Claude usage spent.
  const s6 = waiting("s6", {
    state: "asleep",
    wakeRefused: "its last turn failed: API Error: 529 overloaded",
    stopCause: "turn-refused",
    waitsUntil: null,
    wakeAgainAt: null,
  });
  const s7 = waiting("s7", {
    state: "asleep",
    wakeRefused: null,
    waitsUntil: Date.UTC(2099, 0, 1),
  });
  // Asleep on ada's own machine, where Claude Code isn't open.
  const s8 = waiting("s8", {
    state: "asleep",
    runner: "machine:laptop-0001",
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
  });
  // Couldn't start, set on nothing but its first words; its computer says why, and what to do.
  const s13 = waiting("s13", {
    state: "ended",
    goal: null,
    message: "Say hello, then wait.\nNothing else.",
    endedAt: at - 1_700_000,
    endedWhy: `failed: claude --bg exited 1: Workspace not trusted. Run \`claude\` in /srv/ada/${"work/".repeat(30)}scribe once and accept the trust prompt, then start it again.`,
    stopCause: "start-failed",
  });
  // Its codespace was deleted while its start waited for her to sign in to Claude there (githost#983).
  const s14 = waiting("s14", {
    state: "ended",
    nativeId: null,
    workdir: null,
    goal: null,
    message: "Read the tide tables, and say when it's lowest.",
    place: "codespace",
    endedAt: at - 1_700_000,
    endedWhy: "its codespace was deleted",
    stopCause: "codespace-deleted",
    deletedWith: { why: "person", at: at - 1_700_000, found: null },
  });
  // Another conversation ada started on her machine, after s8's.
  const s12 = waiting("s12", {
    state: "asleep",
    runner: "machine:laptop-0001",
    goal: null,
    message: null,
    renews: "s8",
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
  });
  // Asleep on a computer its person stopped: before the stop, and at work as it came.
  const s10 = waiting("s10", {
    state: "asleep",
    runner: "r3",
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
  });
  const s11 = waiting("s11", {
    state: "asleep",
    runner: "r3",
    wakeRefused: "studio was stopped by its person",
    stopCause: "wake-refused",
    waitsUntil: null,
    wakeAgainAt: null,
  });
  const s4 = waiting("s4", { unheardAt: at - 900_000 });
  // In a role from a repository ada can't read.
  const s5 = waiting("s5", {
    guide: guide("keeper", "hopper/diary"),
    model: "claude-sonnet-5-5",
    effort: "high",
    modelFrom: "role",
    effortFrom: "role",
  });
  // Past the month's limit on ada's machines (`limit`), builder-1 waits, though something asked it awake just now.
  const s15 = waiting("s15", {
    state: "asleep",
    since: at - 300_000,
    wakeRefused:
      limit === "minutes"
        ? "failed: ada has used 2,200 minutes this month"
        : "failed: ada's cloud machines have reached their limit for the month",
    stopCause: limit === "minutes" ? "machine-minutes" : "machine-limit",
    waitsUntil: null,
    wakeAgainAt: null,
    wokenAt: Date.now() - 5_000,
  });
  // builder-1's, from when it ran in ada's codespace harbor: what it hadn't pushed waits for harbor to start (githost#780).
  const s17: Session.Detail = {
    ...s1,
    id: "s17",
    runner: "cs1",
    place: "codespace",
    startedAt: at - 14_400_000,
    since: at - 10_800_000,
    endedAt: at - 10_800_000,
    endedWhy: "stopped",
    stopCause: null,
    renewedBy: null,
    kept: null,
    retiredWork: "later",
  };
  const budget = SESSION_FIXTURES.budgetView.answer.state;
  return {
    [`a${String(AGENT + 1)}`]: {
      byId:
        limit === "none"
          ? { s1, s2, s17, s3, s4, s6, s7, s8, s10, s11, s12, s13 }
          : { s1, s15 },
      // Its machine was up nine hours, one below it ran beside it, and counting began after its budget did.
      budget: {
        ...SESSION_FIXTURES.budgetView.answer,
        time: {
          machineMs: 31 * 3_600_000,
          ciSeconds: 42 * 60,
          own: { machineMs: 9 * 3_600_000, ciSeconds: 42 * 60 },
          since: Date.UTC(2026, 11, 22, 18, 0, 0),
        },
      },
    },
    // plover's one start.
    [`a${String(AGENT + 43)}`]: {
      byId: { s14 },
      budget: SESSION_FIXTURES.budgetView.answer,
    },
    // old-bot's, last in ada's codespace too, and its access was revoked since: that save never comes.
    [`a${String(AGENT + 3)}`]: {
      byId: { s18: { ...s17, id: "s18", nativeId: "n18" } },
      // It made no model calls and has no limit: the CI it set going is all there is to say (githost#456).
      budget: {
        ...SESSION_FIXTURES.budgetView.answer,
        state: { ...budget, budget: null, spent: 0, allotted: 0 },
        time: {
          machineMs: 0,
          ciSeconds: 12 * 60,
          own: { machineMs: 0, ciSeconds: 12 * 60 },
          since: null,
        },
      },
    },
    // ledger-bot's, in ada's codespace, asleep since it wrote to ada for something it can't go on without.
    [`a${String(AGENT + 5)}`]: {
      byId: {
        s14: waiting("s14", {
          state: "asleep",
          runner: "cs1",
          workdir: "/work/.githost-runner/agents/ada/ledger-bot",
          since: at - 300_000,
          wakeRefused: null,
          waitsUntil: null,
          wakeAgainAt: null,
        }),
      },
      budget: SESSION_FIXTURES.budgetView.answer,
    },
    // old-scribe's last, ended as ada retired it: one of its two pushes was refused (githost#780).
    [`a${String(AGENT + 40)}`]: {
      byId: {
        s16: waiting("s16", {
          state: "ended",
          runner: "cs1",
          endedAt: at - 300_000,
          endedWhy: "retired",
          kept: [
            {
              repo: "atlas",
              repository: "acceptance/atlas",
              ref: "ended/ada/old-scribe/main",
              sha: null,
              result: "failed",
              notes: ["githost answered: repository not found"],
            },
          ],
        }),
      },
      budget: SESSION_FIXTURES.budgetView.answer,
    },
    // tidy's, stopped as its person left the organization.
    [`a${String(AGENT + 60)}`]: {
      byId: {
        s41: waiting("s41", {
          startedBy: 103,
          state: "ended",
          endedAt: at - 3 * 3_600_000,
          endedWhy: "stopped",
          stopCause: "stopped",
          endedBy: 1,
        }),
      },
      budget: SESSION_FIXTURES.budgetView.answer,
    },
    // scout's one session waits for budget: its $5 spent.
    [`a${String(AGENT + 2)}`]: {
      byId: { s5 },
      budget: {
        ...SESSION_FIXTURES.budgetView.answer,
        state: { ...budget, spent: 5_000_000, exhaustedAt: at - 600_000 },
      },
    },
  };
}

/**
 * The agents the stand-in's owners have, from auth's fixtures of listing and creating one: ada's
 * builder-1 (live, as the directory has it) and old-bot (revoked), the acceptance org's scout;
 * and the answer a create takes its shape from (its token, shown once).
 */
function agents(): {
  readonly owners: Record<string, Agents.Page>;
  /** By owner, as GET /agents?tree=1 answers: builder-1 started two (and one the page doesn't hold). */
  readonly trees: Record<string, Agents.TreePage>;
  readonly created: Agents.Created;
} {
  const row = AGENTS_FIXTURES.list.answer.agents[0];
  if (row === undefined) throw new Error("auth's list fixture has no agent");
  const listed = (
    accountId: number,
    ownerId: number,
    login: string,
    revoked: boolean,
    displayName: string,
  ): Agents.Listed => ({
    ...row,
    key: {
      accountId,
      ownerId,
      name: login.slice(login.indexOf("/") + 1),
      login,
      revoked,
    },
    displayName,
    createdAt: Date.UTC(2026, 10, 3),
    creatorId: ownerId,
  });
  const page = (list: Agents.Listed[]): Agents.Page => ({
    agents: list,
    next: null,
    total: list.length,
  });
  return {
    owners: {
      a101: page([
        listed(AGENT + 1, 101, "ada/builder-1", false, "Builder"),
        listed(AGENT + 3, 101, "ada/old-bot", true, "old-bot"),
      ]),
      a1: page([listed(AGENT + 2, 1, "acceptance/scout", false, "scout")]),
    },
    // builder-1 on atlas#3, which ada reads; helper on a file in a repository she doesn't, which
    // the page leaves out, and below it one with a long name on atlas#12; ledger-bot,
    // which ada stopped, started two below the depth read.
    trees: {
      a101: {
        agents: [
          {
            ...listed(AGENT + 1, 101, "ada/builder-1", false, "Builder"),
            session: {
              state: "running",
              since: Date.UTC(2026, 11, 16, 8),
              session: "s1",
            },
            depth: 0,
            children: 3,
            mayStart: true,
            goal: "acceptance/atlas#3",
          },
          {
            ...listed(AGENT + 4, 101, "ada/helper", false, "helper"),
            creatorId: AGENT + 1,
            depth: 1,
            children: 1,
            mayStart: true,
            goal: "secret/vault#3",
          },
          {
            ...listed(
              AGENT + 6,
              101,
              "ada/fold-diacritics-in-lookups",
              false,
              "fold",
            ),
            creatorId: AGENT + 4,
            depth: 2,
            children: 0,
            mayStart: true,
            goal: "acceptance/atlas#12",
          },
          {
            ...listed(AGENT + 5, 101, "ada/ledger-bot", false, "ledger-bot"),
            stop: {
              at: Date.UTC(2026, 11, 16, 9),
              by: "ada",
              why: "the ledger moved to books",
            },
            creatorId: AGENT + 1,
            depth: 1,
            children: 2,
            mayStart: true,
            goal: null,
          },
          {
            ...listed(AGENT + 3, 101, "ada/old-bot", true, "old-bot"),
            depth: 0,
            children: 0,
            mayStart: true,
            goal: null,
          },
        ],
        next: null,
      },
      // Below ledger-bot (?under=): the two it started.
      [`a101:${String(AGENT + 5)}`]: {
        agents: [
          {
            ...listed(AGENT + 7, 101, "ada/csv-reader", false, "csv-reader"),
            creatorId: AGENT + 5,
            depth: 2,
            children: 0,
            mayStart: true,
            goal: "acceptance/atlas#3",
          },
          {
            ...listed(AGENT + 8, 101, "ada/csv-writer", false, "csv-writer"),
            creatorId: AGENT + 5,
            depth: 2,
            children: 0,
            mayStart: true,
            goal: null,
          },
        ],
        next: null,
      },
    },
    created: AGENTS_FIXTURES.create.answer,
  };
}

/** auth's limits by address, which the stand-in serves as they are: the object, and lib's count it imports. */
const LIMIT_DOMAIN = join(
  import.meta.dirname,
  "../../../auth/src/limit/limit-domain.ts",
);
const LIMITS = join(
  import.meta.dirname,
  "../../../../packages/lib/src/limits.ts",
);

/** The stand-in auth Worker, answering `signIn` for the sign-in info. */
export function mockAuth(
  signIn: Service.SignInInfo,
  /** Whether ada has made any codespaces. */
  codespaces = true,
  /** Whether saving ledger's unpushed work failed, rather than saved (its access ended). */
  saveFailed = false,
  /** The limit ada's machines have reached this month. */
  limit: "none" | "minutes" | "cost" = "none",
  /** What builder-1 waits on ada for (test/mock/auth.ts askedList); without one, only an address that names it shows it. */
  ask: string | null = null,
): WorkerOptions {
  return {
    config: {
      name: "githost-auth",
      compatibilityDate: "2026-12-01",
      env: {
        VERIFIED: { type: "text", value: JSON.stringify(verified()) },
        VERIFIED_LIMITED: {
          type: "text",
          value: JSON.stringify({ ...verified(), seal: null, rate: null }),
        },
        TOKEN_SESSION: { type: "text", value: TOKEN_SESSION },
        VERIFIED_BY_TOKEN: {
          type: "text",
          value: JSON.stringify({
            ...verified(),
            viewer: { siteAdmin: true, openedBy: "t1", zone: null },
          }),
        },
        VERIFIED_AGENT: {
          type: "text",
          value: JSON.stringify(verifiedAgent()),
        },
        RUN_SESSION: { type: "text", value: RUN_SESSION },
        VERIFIED_RUN: {
          type: "text",
          value: JSON.stringify({ ...verifiedAgent(), seal: "v2.seal.run" }),
        },
        SIGN_IN: { type: "text", value: JSON.stringify(signIn) },
        CODESPACES: {
          type: "text",
          value: codespaces ? (saveFailed ? "save-failed" : "some") : "none",
        },
        LIMIT: { type: "text", value: limit },
        ASK: { type: "text", value: ask ?? "" },
        TOKEN: { type: "text", value: TOKEN },
        ACCOUNT: { type: "text", value: JSON.stringify(account()) },
        RUNNER: { type: "text", value: JSON.stringify(runner()) },
        AGENTS: { type: "text", value: JSON.stringify(agents()) },
        SESSION: { type: "text", value: SESSION },
        TOKENS: { type: "text", value: JSON.stringify(tokens()) },
        SESSIONS: {
          type: "text",
          value: JSON.stringify(sessions(limit, ask !== null)),
        },
        OPENED: {
          type: "text",
          value: JSON.stringify({
            session: SESSION,
            expiresAt: Date.UTC(2030, 0, 1),
            account: { id: 101, login: "ada", type: "User" },
          }),
        },
      },
      exports: {
        AccountDomain: { type: "durable-object", storage: "sqlite" },
        LimitDomain: { type: "durable-object", storage: "sqlite" },
      },
      manifest: {
        mainModule: "index.ts",
        modules: {
          // The stand-in (`export *` leaves out its default, the fetch handler, so that's named too), and
          // auth's own limits by address beside it.
          "index.ts": {
            type: "esm",
            contents:
              'export * from "./auth.ts";\nexport { default } from "./auth.ts";\nexport { LimitDomain } from "./limit-domain.ts";\n',
          },
          "auth.ts": {
            type: "esm",
            contents: stripTypeScriptTypes(
              readFileSync(join(import.meta.dirname, "auth.ts"), "utf8"),
            ),
          },
          "limit-domain.ts": {
            type: "esm",
            contents: stripTypeScriptTypes(
              readFileSync(LIMIT_DOMAIN, "utf8"),
            ).replace('"@githost/lib/limits"', '"./limits.ts"'),
          },
          "limits.ts": {
            type: "esm",
            contents: stripTypeScriptTypes(readFileSync(LIMITS, "utf8")),
          },
        },
      },
    },
  };
}
