// A message from one of githost's own services names the account it's for, in its signature. An account takes only
// those for itself: one signed for another account, sent here by a mistake or passed along, would move somebody
// else's agent, or tell of a token that isn't theirs.
//
// Each row is sent twice, signed for another account and for this one, and only the first is refused.
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, serviceSeal, stubOf } from "./replay.ts";

const AT = Date.now();
const LATER = AT + 86_400_000;
const { agent: agentId, person, stranger } = ACCOUNTS;
const runner = "r1";

interface Row {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly of: "agent" | "person";
  readonly purpose: string;
  readonly body?: unknown;
}

const MOVED = "runner-queue/moved";
const WAKE = "inbox/wake";

const told = (path: string, purpose: string, body: unknown): Row => ({
  method: "POST",
  path,
  of: "agent",
  purpose,
  body,
});

const rows: readonly Row[] = [
  told("/session/moved", MOVED, {
    kind: "session/moved",
    agentId,
    session: "s1",
    runner,
    seq: 1,
    state: "asleep",
    why: null,
    nativeId: null,
    workdir: null,
    kept: null,
    until: null,
    remoteControlUrl: null,
    remoteControlLink: null,
    asking: null,
    ran: null,
    at: AT,
  }),
  told("/session/back", MOVED, {
    kind: "runner/back",
    agentId,
    runner,
    ownerId: person,
    name: "den",
    leftAt: AT,
    at: AT,
  }),
  told("/session/stands", MOVED, {
    kind: "runner/stands",
    agentId,
    runner,
    name: "den",
    job: "j1",
    session: "s1",
  }),
  told("/session/claude-saved", MOVED, {
    kind: "claude/saved",
    agentId,
    by: { id: person, login: "mona" },
    at: AT,
  }),
  told("/session/limit-passed", MOVED, {
    kind: "limit/passed",
    agentId,
    until: AT,
    at: AT,
  }),
  told("/session/key-given", MOVED, {
    kind: "key/given",
    agentId,
    key: "k1",
    name: "NPM_TOKEN",
    asked: false,
  }),
  told("/session/key-declined", MOVED, {
    kind: "key/declined",
    agentId,
    ask: "a1",
    name: "NPM_TOKEN",
    by: null,
    because: null,
  }),
  told("/session/runner-key", MOVED, {
    kind: "runner/key",
    agentId,
    job: "j1",
    name: "NPM_TOKEN",
    asked: false,
    notSet: null,
    hosts: [],
  }),
  told("/session/removed", MOVED, {
    kind: "runner/removed",
    agentId,
    runner,
    job: "j1",
    by: null,
    path: "a",
    ok: true,
    bytes: null,
    saved: null,
    why: null,
    at: AT,
  }),
  told("/session/disk", MOVED, {
    kind: "runner/disk",
    says: "low",
    agentId,
    runner,
    free: 1,
    total: 2,
    at: AT,
  }),
  told("/session/codespace", MOVED, {
    kind: "runner/machine",
    agentId,
    runner,
    state: "Shutdown",
    idleMinutes: null,
    at: AT,
  }),
  told("/session/wake-check", WAKE, { authors: [], at: AT }),
  told("/session/covered", WAKE, {}),
  told("/session/heard", WAKE, { at: AT }),
  {
    method: "GET",
    path: "/goal/awaits?agent=" + String(agentId),
    of: "agent",
    purpose: "goal",
  },
  told("/goal/pull", WAKE, {
    what: "merged",
    by: person,
    repoId: 7,
    repo: "mona/x",
    number: 1,
    at: AT,
  }),
  {
    method: "DELETE",
    path: "/tokens/ending/" + String(agentId),
    of: "person",
    purpose: "tree",
  },
  {
    method: "POST",
    path: "/tokens/ending",
    of: "person",
    purpose: "tree",
    body: {
      agentId,
      login: "mona/scout",
      chain: [person],
      givers: [],
      endsAt: LATER,
      madeAt: AT,
      usedAt: null,
      warning: "week",
    },
  },
  {
    method: "POST",
    path: "/tokens/stands",
    of: "person",
    purpose: "machine",
    body: { token: "t-other" },
  },
  {
    method: "POST",
    path: "/tokens/made-with",
    of: "person",
    purpose: "tree",
    body: { agents: [[agentId, person]] },
  },
  {
    method: "POST",
    path: "/tokens/link-stands",
    of: "person",
    purpose: "sign-in",
    body: { madeAt: AT, tokens: [], from: [] },
  },
  {
    method: "POST",
    path: "/leaked/asked",
    of: "person",
    purpose: "sign-in",
    body: { ids: [] },
  },
  { method: "GET", path: "/line", of: "person", purpose: "sign-in" },
  {
    method: "POST",
    path: "/line/link",
    of: "person",
    purpose: "sign-in",
    body: { tokenId: null, webSession: null, accountId: ACCOUNTS.stranger },
  },
  {
    method: "POST",
    path: "/leaked/link",
    of: "person",
    purpose: "sign-in",
    body: { id: "x" },
  },
];

async function ask(row: Row, forId: number): Promise<string> {
  const response = await stubOf(row.of).fetch("https://auth" + row.path, {
    method: row.method,
    headers: {
      Authorization:
        "Bearer " + (await serviceSeal("auth", row.purpose, { for: forId })),
      "Content-Type": "application/json",
    },
    body: row.body === undefined ? null : JSON.stringify(row.body),
  });
  return String(response.status) + " " + (await response.text());
}

describe("an account takes a service's message only for itself", () => {
  it.each(rows.map((row) => [`${row.method} ${row.path}`, row] as const))(
    "%s",
    async (_, row) => {
      await makeWorld(
        row.of === "agent"
          ? AGENTS_FIXTURES.mayStartOff
          : ACCOUNT_FIXTURES.theAccountItselfSeesEverything,
      );
      expect(await ask(row, stranger)).toMatch(/^403 /);
      expect(await ask(row, ACCOUNTS[row.of])).toMatch(/^2/);
    },
  );
});
