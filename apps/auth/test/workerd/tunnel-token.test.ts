// A codespace's tunnel tokens (tunnel-token.ts): each opens for its own purpose and codespace only, and
// only until it expires; an agent's and a person's own codespace's don't open each other; nothing altered, truncated or re-signed opens.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  TUNNEL_TOKEN_MS,
  mintTunnelToken,
  tunnelAccountOf,
  verifyTunnelToken,
} from "../../src/session/tunnel-token.ts";

const NOW = 1_800_000_000_000;
const AGENT = 1_099_511_630_193;
const PERSON = 42;

describe("tunnel tokens", () => {
  it("open for their purpose and agent, naming the person they were minted for", async () => {
    const { token, exp } = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "ports",
        accountId: AGENT,
        codespace: undefined,
        by: PERSON,
        openedWith: "t1",
      },
      NOW,
    );
    expect(exp).toBe(NOW + TUNNEL_TOKEN_MS);
    expect(token.startsWith("ght1.")).toBe(true);
    expect(
      await verifyTunnelToken(
        env.SERVICE_KEYS,
        token,
        { purpose: "ports", accountId: AGENT, codespace: undefined },
        NOW + 60_000,
      ),
    ).toEqual({
      purpose: "ports",
      accountId: AGENT,
      codespace: undefined,
      by: PERSON,
      openedWith: "t1",
      exp,
    });
  });

  it("don't open for another purpose, another agent, or once expired", async () => {
    const { token } = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "connect",
        accountId: AGENT,
        codespace: undefined,
        by: PERSON,
        openedWith: "t1",
      },
      NOW,
    );
    const open = (purpose: "connect" | "ports", agentId: number, at: number) =>
      verifyTunnelToken(
        env.SERVICE_KEYS,
        token,
        { purpose, accountId: agentId, codespace: undefined },
        at,
      );
    expect(await open("connect", AGENT, NOW)).toBeDefined();
    expect(await open("ports", AGENT, NOW)).toBeUndefined();
    expect(await open("connect", AGENT + 1, NOW)).toBeUndefined();
    expect(
      await open("connect", AGENT, NOW + TUNNEL_TOKEN_MS + 31_000),
    ).toBeUndefined();
  });

  it("open a person's own codespace's for that codespace alone, and never as an agent's", async () => {
    const own = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "connect",
        accountId: PERSON,
        codespace: "cs1",
        by: PERSON,
        openedWith: "t1",
      },
      NOW,
    );
    const agents = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "connect",
        accountId: PERSON,
        codespace: undefined,
        by: PERSON,
        openedWith: "t1",
      },
      NOW,
    );
    const open = (token: string, codespace: string | undefined) =>
      verifyTunnelToken(
        env.SERVICE_KEYS,
        token,
        { purpose: "connect", accountId: PERSON, codespace },
        NOW,
      );
    expect((await open(own.token, "cs1"))?.codespace).toBe("cs1");
    expect(await open(own.token, "cs2")).toBeUndefined();
    expect(await open(own.token, undefined)).toBeUndefined();
    expect(await open(agents.token, "cs1")).toBeUndefined();
    // Where to ask, read before anything is verified.
    expect(tunnelAccountOf(own.token)).toBe(PERSON);
    expect(tunnelAccountOf("ght1.e30.x")).toBeUndefined();
    expect(tunnelAccountOf("Bearer x")).toBeUndefined();
  });

  it("don't open altered, re-signed or malformed", async () => {
    const { token } = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "ports",
        accountId: AGENT,
        codespace: undefined,
        by: PERSON,
        openedWith: "t1",
      },
      NOW,
    );
    const [, payload, signature] = token.split(".");
    const body: unknown = JSON.parse(
      atob(payload!.replace(/-/g, "+").replace(/_/g, "/")),
    );
    const forged = btoa(
      JSON.stringify(Object.assign({}, body, { b: PERSON + 1 })),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const other = await mintTunnelToken(
      env.SERVICE_KEYS,
      {
        purpose: "ports",
        accountId: AGENT,
        codespace: undefined,
        by: PERSON + 1,
        openedWith: "t1",
      },
      NOW,
    );
    const cases = [
      `ght1.${forged}.${signature}`,
      `ght1.${payload}.${other.token.split(".")[2]}`,
      `ght1.${payload}`,
      `ght1.${payload}.${signature}.x`,
      `ght2.${payload}.${signature}`,
      token + "A".repeat(512),
      "",
    ];
    for (const bad of cases)
      expect(
        await verifyTunnelToken(
          env.SERVICE_KEYS,
          bad,
          { purpose: "ports", accountId: AGENT, codespace: undefined },
          NOW,
        ),
      ).toBeUndefined();
  });
});
