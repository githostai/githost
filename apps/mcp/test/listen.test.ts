// subscriptions/listen (githost#710): what a stream says as it opens and as it stays open, and that a
// client leaving stops its timers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcpRequest } from "../src/service.ts";
import {
  KEEPALIVE_MS,
  LISTEN_METHOD,
  TELL_MS,
} from "../src/transport/listen.ts";
import { MODERN, PV_META } from "../src/transport/transport.ts";
import { fakeWorld } from "./fakes.ts";
import { at, rpc } from "./rpc.ts";

const ID = "listen:0";
const ABOUT = { "io.modelcontextprotocol/subscriptionId": ID };

/** An agent's listen request, answered. */
async function listen(
  notifications: Readonly<Record<string, unknown>>,
): Promise<Response> {
  const w = fakeWorld();
  return await handleMcpRequest(
    new Request("http://localhost:7800/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer " + w.accounts.agent.token,
        "mcp-protocol-version": MODERN,
        "mcp-method": LISTEN_METHOD,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ID,
        method: LISTEN_METHOD,
        params: { _meta: { [PV_META]: MODERN }, notifications },
      }),
    }),
    w.bindings,
  );
}

/** The JSON-RPC messages in a stream's text; its comments aside. */
function messages(text: string): unknown[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l): unknown => JSON.parse(l.slice("data: ".length)));
}

describe("subscriptions/listen", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("acknowledges, then says the tools changed, as it opens and again every ten minutes, never ending itself", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const answer = await listen({
      toolsListChanged: true,
      promptsListChanged: true,
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    const { body } = answer;
    if (body === null) throw new Error("no stream");
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const until = async (told: number): Promise<void> => {
      while (messages(text).length < told + 1) {
        const next = await reader.read();
        if (next.done) throw new Error("the stream ended");
        text += next.value;
      }
    };
    await until(1);
    // More than the five times Claude Code opens a stream again: one stream says them all.
    for (let told = 2; told <= 8; told += 1) {
      vi.advanceTimersByTime(TELL_MS);
      await until(told);
    }
    const [first, ...rest] = messages(text);
    // Only what githost sends is acknowledged, and first.
    expect(first).toEqual({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: { _meta: ABOUT, notifications: { toolsListChanged: true } },
    });
    expect(rest).toEqual(
      Array.from({ length: 8 }, () => ({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { _meta: ABOUT },
      })),
    );
    expect(
      text.split("\n").filter((l) => l === ":").length,
    ).toBeGreaterThanOrEqual((6 * TELL_MS) / KEEPALIVE_MS);
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends nothing a client didn't ask for, and stops when it leaves", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const answer = await listen({ promptsListChanged: true });
    const { body } = answer;
    if (body === null) throw new Error("no stream");
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    const first = await reader.read();
    expect(messages(first.value ?? "")).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: { _meta: ABOUT, notifications: {} },
      },
    ]);
    expect(vi.getTimerCount()).toBe(1);
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isn't a 2025 client's, and needs a caller githost knows", async () => {
    const w = fakeWorld();
    const old = await rpc(w, {
      token: w.accounts.agent.token,
      method: LISTEN_METHOD,
      modern: false,
    });
    expect(at(old.body, "error", "code")).toBe(-32601);
    const nobody = await rpc(w, { token: null, method: LISTEN_METHOD });
    expect(nobody.status).toBe(401);
  });
});
