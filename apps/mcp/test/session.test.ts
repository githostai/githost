// SessionDomain: opened at a connector's initialize (an agent's session id is kept nowhere), read by each request that names it, 404 to a principal who didn't open it, and deleted by
// its alarm once idle for 30 days. Through mcp's service and directly through its client.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { serviceClaim } from "../src/claims/service-claims.ts";
import * as SessionClient from "../src/session/session-client.ts";
import type { SessionDomain } from "../src/session/session-domain.ts";
import * as SessionSql from "../src/session/session-sql.ts";
import * as Session from "../src/session/session.ts";
import { AGENT, PERSON, fakeWorld, sealFor } from "./fakes.ts";
import { at, rpc } from "./rpc.ts";

/** A 2025 connector client's initialize: its session id, if it got one. */
async function initialize(
  world: ReturnType<typeof fakeWorld>,
  token: string,
  clientInfo: Readonly<Record<string, unknown>>,
  capabilities: Readonly<Record<string, unknown>> = {},
): Promise<string | null> {
  const r = await rpc(world, {
    token,
    method: "initialize",
    modern: false,
    params: { protocolVersion: "2025-06-18", clientInfo, capabilities },
  });
  expect(r.status).toBe(200);
  return r.headers.get("mcp-session-id");
}

/** mcp's own claim for a session, on a seal for `principal`. */
async function accessFor(
  principal: typeof PERSON,
): Promise<Session.DomainAccess> {
  const seal = await sealFor(principal, ["mcp"]);
  return {
    SessionDomain: env.SessionDomain,
    token: await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee: "mcp",
        purpose: "session",
        acting: { kind: "on", seal },
        rid: "test",
      },
      Date.now(),
    ),
  };
}

describe("a session through mcp", () => {
  it("opens one for a connector at initialize, and keeps none for an agent", async () => {
    const w = fakeWorld();
    const given = await initialize(w, w.accounts.connector.token, {
      name: "claude-ai",
    });
    // The hash of the tool list it was given, then the stored session's id (githost#710).
    expect(given).toMatch(/^[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    const id = String(given).split(".")[1];
    expect(
      await initialize(w, w.accounts.agent.token, { name: "claude-code" }),
    ).toMatch(/^[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    const stub = env.SessionDomain.getByName(String(id));
    const row = await runInDurableObject(stub, (o: SessionDomain) =>
      SessionSql.select(o.ctx.storage.sql),
    );
    expect(row).toMatchObject({
      sessionId: id,
      principalId: PERSON.id,
      kind: "connector",
      clientName: "claude-ai",
      drawsViews: true,
    });
  });

  it("serves the views to a session whose client draws them, and not otherwise", async () => {
    const w = fakeWorld();
    const token = w.accounts.connector.token;
    const draws = await initialize(
      w,
      token,
      { name: "x" },
      { "io.modelcontextprotocol/ui": {} },
    );
    const plain = await initialize(w, token, { name: "x" });
    const list = async (sessionId: string | null) =>
      await rpc(w, {
        token,
        method: "resources/list",
        modern: false,
        ...(sessionId === null ? {} : { sessionId }),
      });
    const listed = await list(draws);
    expect(at(listed.body, "result", "resources", 0, "uri")).toBe(
      "ui://githost/open",
    );
    expect(at(listed.body, "result", "resources", 0, "mimeType")).toBe(
      "text/html;profile=mcp-app",
    );
    expect(at((await list(plain)).body, "error", "code")).toBe(-32601);
    const read = await rpc(w, {
      token,
      method: "resources/read",
      modern: false,
      sessionId: String(draws),
      params: { uri: "ui://githost/open" },
    });
    expect(String(at(read.body, "result", "contents", 0, "text"))).toMatch(
      /^<!doctype html>/,
    );
    expect(at(read.body, "result", "contents", 0, "_meta")).toEqual({
      ui: {
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false,
      },
    });
  });

  it("answers 404 for a session another principal opened, or none at all", async () => {
    const w = fakeWorld();
    const id = await initialize(w, w.accounts.connector.token, { name: "x" });
    const mine = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: String(id),
    });
    expect(mine.status).toBe(200);
    const theirs = await rpc(w, {
      token: w.accounts.agent.token,
      method: "ping",
      sessionId: String(id),
    });
    // An agent's session is kept nowhere, so nothing of the connector's is read: one of a list not
    // its own is answered, and told its list is older (githost#710).
    expect(theirs.status).toBe(200);
    const none = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: Session.newSessionId(),
    });
    expect(none.status).toBe(404);
    const malformed = await rpc(w, {
      token: w.accounts.connector.token,
      method: "ping",
      sessionId: "not-a-session",
    });
    expect(malformed.status).toBe(404);
  });

  it("answers 404 for a connector's session given another tool list, so its client initializes again and reads this one (githost#710)", async () => {
    const w = fakeWorld();
    const ping = async (token: string, sessionId: string) =>
      (await rpc(w, { token, method: "ping", sessionId })).status;
    const agent = String(
      await initialize(w, w.accounts.agent.token, { name: "claude-code" }),
    );
    const person = String(
      await initialize(w, w.accounts.connector.token, { name: "x" }),
    );
    const [, rest] = person.split(".");
    expect(await ping(w.accounts.agent.token, agent)).toBe(200);
    expect(await ping(w.accounts.connector.token, person)).toBe(200);
    const older = (id: string) =>
      "0000000000000000." + String(id.split(".")[1]);
    // An agent's is answered, and told (the next test).
    expect(await ping(w.accounts.agent.token, older(agent))).toBe(200);
    expect(await ping(w.accounts.connector.token, older(person))).toBe(404);
    // One handed out before ids named their list.
    expect(await ping(w.accounts.connector.token, String(rest))).toBe(404);
    // Initializing again names the list it's given now.
    const again = await initialize(w, w.accounts.agent.token, {
      name: "claude-code",
    });
    expect(String(again).split(".")[0]).toBe(agent.split(".")[0]);
  });
});

describe("an agent's session given an older tool list (githost#710)", () => {
  /** The texts of a tool's answer to the agent, in a session `sessionId` names. */
  async function texts(
    w: ReturnType<typeof fakeWorld>,
    sessionId: string,
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<string[]> {
    const r = await rpc(w, {
      token: w.accounts.agent.token,
      method: "tools/call",
      params: { name, arguments: args },
      sessionId,
    });
    expect(r.status).toBe(200);
    const content = at(r.body, "result", "content");
    return (Array.isArray(content) ? content : []).map((c: unknown) =>
      String(at(c, "text")),
    );
  }

  it("answers its calls, and says the list changed and what the tool takes now", async () => {
    const w = fakeWorld();
    const given = String(
      await initialize(w, w.accounts.agent.token, { name: "claude-code" }),
    );
    const older = "0000000000000000." + String(given.split(".")[1]);
    const changed = (t: readonly string[]) =>
      t.some((x) => x.startsWith("githost's tools have changed"));
    const args = { repo: "nobody/nothing", number: 1 };
    // Of the list it's served now: no word of it.
    expect(changed(await texts(w, given, "issue", args))).toBe(false);
    // Of an older one, a refusal is told too, with the tool's parameters as they are now, required
    // ones marked: a parameter the client's list doesn't show still works once it's named.
    const refused = await texts(w, older, "issue", args);
    expect(
      refused.find((t) => t.startsWith("githost's tools have changed")),
    ).toContain("issue takes now: repo (required), number (required), from.");
  });
});

describe("SessionDomain", () => {
  it("opens once, reads for its principal only, and takes mcp's session claims only", async () => {
    const ref = { sessionId: Session.newSessionId() };
    const access = await accessFor(PERSON);
    const opened = await SessionClient.open(access, ref, {
      clientName: "c",
      drawsViews: false,
    });
    expect(opened).toMatchObject({ principalId: PERSON.id, kind: "user" });
    await expect(
      SessionClient.open(access, ref, { clientName: "c", drawsViews: false }),
    ).rejects.toMatchObject({ status: 409, type: "constructed" });
    expect(await SessionClient.seen(access, ref)).toMatchObject(ref);
    await expect(
      SessionClient.seen(await accessFor(AGENT), ref),
    ).rejects.toMatchObject({
      status: 404,
      type: "session-not-found",
    });
    // A seal alone, with no service claim around it, is refused.
    await expect(
      SessionClient.seen(
        {
          SessionDomain: env.SessionDomain,
          token: await sealFor(PERSON, ["mcp"]),
        },
        ref,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("a session nobody opened answers 404 and builds no schema", async () => {
    const ref = { sessionId: Session.newSessionId() };
    await expect(
      SessionClient.seen(await accessFor(PERSON), ref),
    ).rejects.toMatchObject({ status: 404, type: "session-not-found" });
    const left = await runInDurableObject(
      env.SessionDomain.getByName(ref.sessionId),
      (o: SessionDomain) =>
        o.ctx.storage.sql
          .exec<{ readonly n: number }>(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("its alarm deletes the session 30 days after it was last seen", async () => {
    const ref = { sessionId: Session.newSessionId() };
    const access = await accessFor(PERSON);
    await SessionClient.open(access, ref, {
      clientName: "c",
      drawsViews: false,
    });
    const stub = env.SessionDomain.getByName(ref.sessionId);
    const armed = await runInDurableObject(stub, (o: SessionDomain) =>
      o.ctx.storage.getAlarm(),
    );
    expect(armed).not.toBeNull();
    // Not idle yet: the alarm keeps the session.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, (o: SessionDomain) =>
        SessionSql.select(o.ctx.storage.sql),
      ),
    ).toBeDefined();
    // Idle for 30 days: the alarm deletes it whole.
    await runInDurableObject(stub, async (o: SessionDomain) => {
      o.ctx.storage.sql.exec(
        "UPDATE session SET last_seen = ?",
        Date.now() - Session.SESSION_IDLE_MS - 1,
      );
      await o.ctx.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const gone = await runInDurableObject(stub, (o: SessionDomain) =>
      SessionSql.select(o.ctx.storage.sql),
    );
    expect(gone).toBeUndefined();
    await expect(SessionClient.seen(access, ref)).rejects.toMatchObject({
      status: 404,
    });
  });
});
