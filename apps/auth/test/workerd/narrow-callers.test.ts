// What a limited token and an agent's session may never do, route by route, however much its account may: make, list,
// change or end a credential, manage an agent, a computer or what an account may spend. Each would let whoever holds
// something small, or something that ends soon, get something larger or that lasts (docs/using/access.md).
//
// Each row is asked three times: by whoever may, on a full credential, who isn't refused for the credential; then by
// the same account on a limited token, or in an agent's session, who is, in the words of the rule itself. Another
// refusal that happened to come first would hide the rule's loss, so the words are what's compared.
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, stubOf } from "./replay.ts";

const LIMITED = "A fine-grained token can't manage an account";
const SESSION = "A session's token makes no lasting change";
const SIGN_IN = "sign-in-required";
const LATER = Date.now() + 86_400_000;

interface Row {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  /** Whose account is asked. */
  readonly of: FixtureAccount;
  readonly body?: unknown;
  /** What the refusal says, or its type. */
  readonly says?: string | undefined;
}

async function ask(row: Row, seal: string): Promise<string> {
  const response = await stubOf(row.of).fetch("https://auth" + row.path, {
    method: row.method,
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: row.body === undefined ? null : JSON.stringify(row.body),
  });
  return String(response.status) + " " + (await response.text());
}

const worldOf = (of: FixtureAccount) =>
  of === "agent"
    ? AGENTS_FIXTURES.mayStartOff
    : ACCOUNT_FIXTURES.theAccountItselfSeesEverything;

const named = (row: Row): string =>
  `${row.method} ${row.path} of ${row.of === "agent" ? "an agent" : "a person"}`;

describe("a person's limited token is refused what its person may do", () => {
  const rows: readonly Row[] = [
    { method: "DELETE", path: "/credentials", of: "person" },
    { method: "GET", path: "/web-sessions", of: "person", says: SIGN_IN },
    { method: "GET", path: "/tokens", of: "person" },
    { method: "POST", path: "/tokens", of: "person", body: {} },
    { method: "DELETE", path: "/tokens/t-other", of: "person" },
    { method: "PATCH", path: "/tokens/t-other", of: "person", body: {} },
    {
      method: "POST",
      path: "/tokens/t-other/rotate",
      of: "person",
      says: SIGN_IN,
    },
    { method: "GET", path: "/tokens/t-other/agents", of: "person" },
    { method: "GET", path: "/tokens/ending", of: "person" },
    {
      method: "PUT",
      path: "/tokens/ending",
      of: "person",
      body: { agents: [1], expiresAt: LATER },
      says: SIGN_IN,
    },
    { method: "GET", path: "/stop/tree", of: "person" },
    {
      method: "PATCH",
      path: "/runners/r1",
      of: "person",
      body: { name: "den" },
    },
    { method: "DELETE", path: "/runners/r1", of: "person" },
    { method: "GET", path: "/tokens", of: "agent" },
    { method: "POST", path: "/tokens", of: "agent", body: {} },
    { method: "DELETE", path: "/tokens/t-other", of: "agent" },
    { method: "PATCH", path: "/tokens/t-other", of: "agent", body: {} },
    { method: "POST", path: "/tokens/t-other/rotate", of: "agent" },
    { method: "POST", path: "/tokens/replace", of: "agent" },
    { method: "POST", path: "/revoke", of: "agent" },
    { method: "POST", path: "/restore", of: "agent" },
    { method: "POST", path: "/retire", of: "agent", body: {} },
    {
      method: "PUT",
      path: "/creator",
      of: "agent",
      body: { creatorId: ACCOUNTS.person },
    },
    { method: "PUT", path: "/starts", of: "agent", body: { mayStart: false } },
    {
      method: "POST",
      path: "/repositories",
      of: "agent",
      body: { role: "write", repos: [7] },
    },
    { method: "PUT", path: "/rate", of: "agent", body: {} },
    {
      method: "PUT",
      path: "/budget",
      of: "agent",
      body: { budget: 1, was: null },
    },
    { method: "PUT", path: "/stop", of: "agent", body: {} },
    { method: "DELETE", path: "/stop", of: "agent", body: {} },
    { method: "GET", path: "/stop/tree", of: "agent" },
    { method: "GET", path: "/machine/ls", of: "agent" },
    {
      method: "POST",
      path: "/tree/children/1099511627778/reassign",
      of: "agent",
      body: { to: 1099511627779 },
    },
  ];
  it.each(rows.map((row) => [named(row), row] as const))(
    "%s",
    async (_, row) => {
      await makeWorld(worldOf(row.of));
      const refused = await ask(
        row,
        await principalSeal("person", "fine-grained"),
      );
      expect(refused).toMatch(/^403 /);
      expect(refused).toContain(row.says ?? LIMITED);
      const letIn = await ask(row, await principalSeal("person", "session"));
      expect(letIn).not.toContain(row.says ?? LIMITED);
      expect(letIn).not.toMatch(/^(401|403) /);
    },
  );
});

describe("an agent's session makes nothing that outlasts it", () => {
  const rows: readonly Row[] = [
    { method: "GET", path: "/tokens", of: "agent" },
    { method: "POST", path: "/tokens", of: "agent", body: {} },
    { method: "DELETE", path: "/tokens/t-other", of: "agent" },
    { method: "PATCH", path: "/tokens/t-other", of: "agent", body: {} },
    { method: "POST", path: "/tokens/t-other/rotate", of: "agent" },
    { method: "GET", path: "/tokens/t-other/agents", of: "agent" },
    { method: "GET", path: "/tokens/ending", of: "agent" },
    { method: "POST", path: "/tokens/replace", of: "agent" },
    { method: "DELETE", path: "/credentials", of: "agent" },
    { method: "POST", path: "/revoke", of: "agent" },
    { method: "POST", path: "/restore", of: "agent" },
    {
      method: "PUT",
      path: "/creator",
      of: "agent",
      body: { creatorId: ACCOUNTS.agent },
    },
    {
      method: "POST",
      path: "/repositories",
      of: "agent",
      body: { role: "write", repos: [7] },
    },
    { method: "PUT", path: "/rate", of: "agent", body: {} },
    { method: "DELETE", path: "/", of: "agent" },
  ];
  it.each(rows.map((row) => [named(row), row] as const))(
    "%s",
    async (_, row) => {
      await makeWorld(AGENTS_FIXTURES.mayStartOff);
      const seal = (session: string | null) =>
        principalSeal("agent", "full", false, session);
      const refused = await ask(row, await seal("s1"));
      expect(refused).toMatch(/^403 /);
      expect(refused).toContain(SESSION);
      expect(await ask(row, await seal(null))).not.toContain(SESSION);
    },
  );
});
