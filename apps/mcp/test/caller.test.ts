// Authentication, once per request: the 401 and the resource metadata it names,
// the seal cache, the shed with a fresh random credential each time, and a Domain's grant-stale
// re-verified once and never more.
import { describe, expect, it, vi } from "vitest";
import { handleMcpRequest } from "../src/service.ts";
import type * as Inbox from "@githost/repo/inbox";
import {
  REVOKED_MESSAGE,
  REVOKED_TOKEN,
  fakeWorld,
  newToken,
} from "./fakes.ts";
import { at, callTool, ORIGIN, rpc } from "./rpc.ts";

const WWW_AUTHENTICATE =
  'Bearer realm="githost", resource_metadata="http://localhost:7800/.well-known/oauth-protected-resource/mcp", scope="mcp"';

const GRANT_STALE = {
  status: 401,
  body: { type: "grant-stale", message: "The seal's grant version is older" },
};

// Retry-After 0, so the test's one wait is a tick, not the Domain's 2 s.
const GRANT_PENDING = {
  status: 503,
  body: { type: "grant-pending", message: "The grant hasn't reached its home" },
  headers: { "Retry-After": "0" },
};

const THREADS = {
  status: 200,
  body: { threads: [], next: null } satisfies Inbox.ThreadsAnswer,
};

describe("the 401 and the metadata", () => {
  it("no Authorization is 401 with the WWW-Authenticate claude.ai starts its flow from", async () => {
    const w = fakeWorld();
    const r = await rpc(w, { token: null, method: "tools/list" });
    expect([
      r.status,
      r.headers.get("www-authenticate"),
      at(r.body, "error", "code"),
    ]).toEqual([401, WWW_AUTHENTICATE, -32001]);
    expect(w.authCalls()).toHaveLength(0);
  });

  it("ignores cookies: a cookie alone is no credential", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: null,
      method: "tools/list",
      // The page cookie, a person's or an agent's browser session's (docs/api/runners.md): pages only.
      headers: {
        cookie:
          "gs_101_secret; __Host-githost_session=ghw_" +
          "w".repeat(43) +
          ".1.1099511628801",
      },
    });
    expect(r.status).toBe(401);
    expect(w.authCalls()).toHaveLength(0);
  });

  it("a credential auth refuses is 401 with the same header", async () => {
    const w = fakeWorld();
    const r = await rpc(w, { token: newToken("p", 999), method: "tools/list" });
    expect([r.status, r.headers.get("www-authenticate")]).toEqual([
      401,
      WWW_AUTHENTICATE,
    ]);
    expect(w.authCalls()).toHaveLength(1);
  });

  it("tells a revoked agent's token so, as auth does", async () => {
    const r = await rpc(fakeWorld(), {
      token: REVOKED_TOKEN,
      method: "tools/list",
    });
    expect([r.status, at(r.body, "error", "message")]).toEqual([
      401,
      REVOKED_MESSAGE,
    ]);
  });

  it("serves the protected resource's metadata at both paths, naming auth's server", async () => {
    const w = fakeWorld();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const r = await handleMcpRequest(new Request(ORIGIN + path), w.bindings);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        resource: "http://localhost:7800/mcp",
        authorization_servers: ["http://localhost:7800"],
        scopes_supported: ["mcp", "offline_access"],
        bearer_methods_supported: ["header"],
        resource_name: "githost",
      });
    }
    const other = await handleMcpRequest(
      new Request(ORIGIN + "/.well-known/oauth-protected-resource/x"),
      w.bindings,
    );
    expect(other.status).toBe(404);
  });

  it("answers at mcp.<host>, its first address, with no redirect: a token there initializes, and its metadata names that URL", async () => {
    const w = fakeWorld();
    const first = "http://mcp.localhost:7800";
    const token = w.accounts.person.token;
    const init = await rpc(w, {
      token,
      method: "initialize",
      modern: false,
      origin: first,
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    expect([
      init.status,
      at(init.body, "result", "serverInfo", "name"),
    ]).toEqual([200, "githost"]);
    const listed = await rpc(w, { token, method: "tools/list", origin: first });
    expect(listed.status).toBe(200);
    expect(at(listed.body, "error")).toBeUndefined();
    // Unauthenticated there, the 401 and the metadata name that address, not the other.
    const none = await rpc(w, {
      token: null,
      method: "tools/list",
      origin: first,
    });
    expect(none.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://mcp.localhost:7800/.well-known/oauth-protected-resource/mcp"',
    );
    const meta = await handleMcpRequest(
      new Request(first + "/.well-known/oauth-protected-resource/mcp"),
      w.bindings,
    );
    expect([meta.status, at(await meta.json(), "resource")]).toEqual([
      200,
      "http://mcp.localhost:7800/mcp",
    ]);
    // Any other host is refused, and nothing is sent anywhere.
    const elsewhere = await handleMcpRequest(
      new Request("http://evil.example/mcp", { method: "POST", body: "{}" }),
      w.bindings,
    );
    expect(elsewhere.status).toBeGreaterThanOrEqual(400);
    // No answer of mcp's may be sniffed into a page on the web app's origin, an error's included.
    expect(elsewhere.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("the seal cache", () => {
  it("verifies a credential once, then serves its seal from the cache, charging the account each time", async () => {
    const w = fakeWorld();
    const token = w.accounts.person.token;
    for (let i = 0; i < 3; i++)
      expect((await rpc(w, { token, method: "tools/list" })).status).toBe(200);
    // Verify charged the first; each hit is charged at the Account, on the seal.
    expect(w.authCalls().map((s) => [s.to, s.path])).toEqual([
      ["auth", "/service/credentials/verify"],
      ["account", "/rate/charge"],
      ["account", "/rate/charge"],
    ]);
    const verifies = w.authCalls().filter((s) => s.to === "auth");
    expect(verifies).toHaveLength(1);
    // The seal is asked for the Workers this request may call: mcp itself and repo.
    expect(at(verifies[0]?.body, "aud")).toEqual(["mcp", "auth", "repo"]);
    expect(at(verifies[0]?.body, "credential")).toBe(token);
    // The miss was charged to the address; the hits to the credential's own bucket.
    expect(w.anon.keys).toEqual(["verify:anon:203.0.113.7"]);
    // No limiter in front of a cached seal: auth charges the account exactly.
    expect(w.credentials.keys).toHaveLength(0);
  });

  it("verifies again, and goes on, when the agent's grant changed since its seal was cached", async () => {
    const w = fakeWorld({ grantMoved: true });
    const token = w.accounts.agent.token;
    for (let i = 0; i < 2; i++)
      expect((await rpc(w, { token, method: "tools/list" })).status).toBe(200);
    expect(w.authCalls().map((s) => [s.to, s.path])).toEqual([
      ["auth", "/service/credentials/verify"],
      ["account", "/rate/charge"],
      ["auth", "/service/credentials/verify"],
    ]);
    // It verified within the minute: its address isn't charged for it again.
    expect(w.anon.keys).toHaveLength(1);
  });

  it("asks auth with S(mcp, verify), the credential in the body and the meter of a tool call", async () => {
    const w = fakeWorld({ inbox: () => THREADS });
    await callTool(w, w.accounts.agent.token, "read_notification", { id: "7" });
    expect(at(w.authCalls()[0]?.body, "meter")).toEqual({
      resource: "core",
      cost: 1,
      write: true,
      conditional: false,
    });
  });
});

describe("the account's rate", () => {
  it("refuses a cached seal's request 429 with Retry-After once the account's charge is refused", async () => {
    for (const refused of ["primary", "secondary"] as const) {
      const w = fakeWorld({ rateRefused: refused });
      const token = w.accounts.person.token;
      await rpc(w, { token, method: "tools/list" });
      const before = w.sent.length;
      const r = await rpc(w, { token, method: "tools/list" });
      expect([r.status, r.headers.get("retry-after")], refused).toEqual([
        429,
        "30",
      ]);
      expect(at(r.body, "error", "message"), refused).toContain(
        "again in 30 seconds",
      );
      expect(w.sent.slice(before).map((s) => s.path)).toEqual(["/rate/charge"]);
    }
  });
});

describe("the shed", () => {
  it("charges a fresh random credential to the address each time, and asks auth nothing once it's over", async () => {
    const w = fakeWorld({ anonAllow: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++)
      statuses.push(
        (await rpc(w, { token: newToken("p", 101), method: "tools/list" }))
          .status,
      );
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    expect(w.anon.keys).toEqual(
      Array<string>(5).fill("verify:anon:203.0.113.7"),
    );
    // No random credential earned a bucket of its own.
    expect(w.credentials.keys).toEqual([]);
    expect(w.authCalls()).toHaveLength(3);
    const over = await rpc(w, {
      token: newToken("p", 101),
      method: "tools/list",
    });
    expect([over.status, over.headers.get("retry-after")]).toEqual([429, "60"]);
  });

  it("verifies a fresh credential from an address anonymous requests have drained", async () => {
    const w = fakeWorld({ anonAllow: 1 });
    // Anonymous requests (git's probes share the limiter) spend the address's own bucket.
    for (let i = 0; i < 2; i++) await rpc(w, { token: null, method: "ping" });
    expect(w.anon.keys).toEqual(Array<string>(2).fill("anon:203.0.113.7"));
    const r = await rpc(w, {
      token: w.accounts.person.token,
      method: "ping",
    });
    expect(r.status).toBe(200);
    expect(w.anon.keys.at(-1)).toBe("verify:anon:203.0.113.7");
    expect(w.authCalls()).toHaveLength(1);
  });

  it("counts an IPv6 address by its /64", async () => {
    const w = fakeWorld();
    await rpc(w, { token: null, method: "ping", ip: "2001:db8:0:1:aaaa::1" });
    expect(w.anon.keys).toEqual(["anon:2001:db8:0:1::/64"]);
  });

  it("doesn't shed a verified credential: auth charges its account exactly", async () => {
    const w = fakeWorld({ credentialAllow: 0 });
    const token = w.accounts.person.token;
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await rpc(w, { token, method: "ping" })).status);
    expect(statuses).toEqual([200, 200, 200]);
  });
});

describe("grant-stale", () => {
  it("forgets the seal, re-verifies once and retries the call once", async () => {
    let calls = 0;
    const w = fakeWorld({
      inbox: () => (++calls === 1 ? GRANT_STALE : THREADS),
    });
    const r = await callTool(w, w.accounts.agent.token, "notifications", {});
    expect(at(r.body, "result", "isError")).toBeUndefined();
    // `next`: the next page's cursor, null on the last (inbox-tools.ts).
    expect(at(r.body, "result", "structuredContent")).toEqual({
      threads: [],
      next: null,
    });
    expect(w.authCalls()).toHaveLength(2);
    expect(w.repoCalls()).toHaveLength(2);
    // The retry carried a claim on the new seal, not the forgotten one.
    const [first, second] = w.repoCalls();
    expect(first?.authorization).not.toBe(second?.authorization);
    // The next request uses the re-verified seal from the cache.
    await rpc(w, { token: w.accounts.agent.token, method: "ping" });
    expect(w.authCalls()).toHaveLength(2);
  });

  it("returns a second grant-stale as an MCP error, without asking again", async () => {
    const w = fakeWorld({ inbox: () => GRANT_STALE });
    const r = await callTool(w, w.accounts.agent.token, "watches", {});
    expect([
      r.status,
      at(r.body, "error", "code"),
      at(r.body, "error", "data", "type"),
    ]).toEqual([200, -32003, "grant-stale"]);
    expect(w.authCalls()).toHaveLength(2);
    expect(w.repoCalls()).toHaveLength(2);
  });
});

describe("a seal that runs out during a tool call", () => {
  const EXPIRED = {
    status: 401,
    body: { type: "claims-expired", message: "The seal has expired" },
  };

  it("claims-expired re-verifies once and retries the call once on the fresh seal", async () => {
    let calls = 0;
    const w = fakeWorld({ inbox: () => (++calls === 1 ? EXPIRED : THREADS) });
    const r = await callTool(w, w.accounts.agent.token, "notifications", {});
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(w.authCalls()).toHaveLength(2);
    const [first, second] = w.repoCalls();
    expect(first?.authorization).not.toBe(second?.authorization);
  });

  it("a second claims-expired is the MCP error, without asking again", async () => {
    const w = fakeWorld({ inbox: () => EXPIRED });
    const r = await callTool(w, w.accounts.agent.token, "watches", {});
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.authCalls()).toHaveLength(2);
    expect(w.repoCalls()).toHaveLength(2);
  });

  it("a cached seal with under 30 s left is re-verified before the call, once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const w = fakeWorld({ inbox: () => THREADS });
      await rpc(w, { token: w.accounts.agent.token, method: "ping" });
      expect(w.authCalls()).toHaveLength(1);
      // Still handed out by the cache (until 10 s before its exp), but too short for a write.
      vi.setSystemTime(Date.now() + 45_000);
      const r = await callTool(w, w.accounts.agent.token, "notifications", {});
      expect(at(r.body, "result", "isError")).toBeUndefined();
      expect(w.authCalls().length).toBeGreaterThanOrEqual(2);
      expect(w.repoCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("grant-pending", () => {
  it("waits out Retry-After and retries once with the same seal, never re-verifying", async () => {
    let calls = 0;
    const w = fakeWorld({
      inbox: () => (++calls === 1 ? GRANT_PENDING : THREADS),
    });
    const r = await callTool(w, w.accounts.agent.token, "notifications", {});
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(w.authCalls()).toHaveLength(1);
    expect(w.repoCalls()).toHaveLength(2);
  });

  it("returns a second grant-pending as an MCP error that says to call again, with its Retry-After", async () => {
    const w = fakeWorld({ inbox: () => GRANT_PENDING });
    const r = await callTool(w, w.accounts.agent.token, "watches", {});
    expect([
      r.status,
      at(r.body, "error", "code"),
      at(r.body, "error", "data", "type"),
      at(r.body, "error", "data", "retryAfter"),
    ]).toEqual([200, -32003, "grant-pending", 0]);
    expect(w.authCalls()).toHaveLength(1);
    expect(w.repoCalls()).toHaveLength(2);
  });
});

describe("the request's log line", () => {
  it("names the tool it called, and its refusal's type, never what was asked or said", async () => {
    const answers = [
      THREADS,
      {
        status: 422,
        body: { type: "invalid-request", message: "no heron here" },
      },
    ];
    const w = fakeWorld({ inbox: () => answers.shift() ?? GRANT_PENDING });
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const { token } = w.accounts.agent;
    try {
      await callTool(w, token, "notifications", {});
      await callTool(w, token, "watches", {});
      await callTool(w, token, "watches", {});
      await callTool(w, token, "watches", { heron: "a secret of mine" });
      await callTool(w, token, "no-such-heron", {});
    } finally {
      log.mockRestore();
    }
    const said = lines
      .filter((l) => l.startsWith("{"))
      .map((l): unknown => JSON.parse(l))
      .map((l) => [at(l, "status"), at(l, "tool"), at(l, "refused")]);
    expect(said).toEqual([
      [200, "notifications", null],
      [200, "watches", "invalid-request"],
      [200, "watches", "grant-pending"],
      [200, "watches", "error"],
      [200, null, "unknown-tool"],
    ]);
    expect(lines.join("\n")).not.toContain("heron");
    expect(lines.join("\n")).not.toContain("a secret of mine");
  });

  it("names who made it, and its owner, never its credential", async () => {
    const w = fakeWorld();
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await rpc(w, { token: w.accounts.agent.token, method: "tools/list" });
    } finally {
      log.mockRestore();
    }
    const requests = lines
      .filter((l) => l.startsWith("{"))
      .map((l): unknown => JSON.parse(l));
    expect(requests).toEqual([
      expect.objectContaining({
        front: "mcp",
        method: "POST",
        status: 200,
        rpc: "tools/list",
        caller: "agent",
        login: "mona-bot",
        owner: 101,
      }),
    ]);
    expect(lines.join("\n")).not.toContain(w.accounts.agent.token);
  });
});

it("names the client, however it says so, and whether a person's app made the request", async () => {
  const w = fakeWorld();
  const { connector } = w.accounts;
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  const send = (
    method: string,
    params: Readonly<Record<string, unknown>>,
    more: object = {},
  ) => rpc(w, { token: connector.token, method, params, ...more });
  const meta = (name: string) => ({
    _meta: { "io.modelcontextprotocol/clientInfo": { name } },
  });
  try {
    const init = await send(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        clientInfo: { name: "claude-ai" },
      },
      { modern: false },
    );
    const sessionId = String(init.headers.get("mcp-session-id"));
    await send("tools/list", {}, { sessionId, modern: false });
    await send("tools/list", meta("Anthropic/Toolbox"), { modern: true });
    await send("tools/list", meta("two\nlines"), { modern: true });
  } finally {
    log.mockRestore();
  }
  const requests = lines
    .filter((l) => l.startsWith("{"))
    .map((l): unknown => JSON.parse(l));
  expect(requests.map((r) => [at(r, "client"), at(r, "connected")])).toEqual([
    ["claude-ai", true],
    ["claude-ai", true],
    ["Anthropic/Toolbox", true],
    ["other", true],
  ]);
});

/** `w`, with auth's Worker answering `ms` after it's asked. */
function slowAuth(
  w: ReturnType<typeof fakeWorld>,
  ms: number,
): ReturnType<typeof fakeWorld> {
  const { AuthService } = w.bindings;
  return {
    ...w,
    bindings: {
      ...w.bindings,
      AuthService: {
        ...AuthService,
        fetch: (...args: Parameters<typeof AuthService.fetch>) => {
          vi.setSystemTime(Date.now() + ms);
          return AuthService.fetch(...args);
        },
      },
    },
  };
}

describe("a slow auth", () => {
  it("is believed: its seal is judged by the clock once it answers, not by when it was asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const w = slowAuth(fakeWorld(), 20_000);
      const r = await rpc(w, {
        token: w.accounts.person.token,
        method: "tools/list",
      });
      expect(r.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
