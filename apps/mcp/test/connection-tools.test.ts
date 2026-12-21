// A person's connection calls its own tools and no others: any other tool is unknown to it, whatever
// its client asks for, and no Domain hears of it. start_agent takes only what its connection's
// version names.
import { describe, expect, it } from "vitest";
import {
  ALL_TOOLS,
  CONNECTOR_TOOLS,
  PLUGIN_ONLY,
  SUPERVISOR_TOOLS,
  VIEW_TOOLS,
} from "../src/tools/tools.ts";
import { fakeWorld } from "./fakes.ts";
import { at, callTool, isRecord } from "./rpc.ts";

const properties = (t: (typeof ALL_TOOLS)[number]): readonly string[] => {
  const p = t.inputSchema["properties"];
  return isRecord(p) ? Object.keys(p) : [];
};

describe("what a person's connection can call", () => {
  it("is its own tools: every other is unknown, and nothing hears of it", async () => {
    const its = new Set(
      [...CONNECTOR_TOOLS, ...VIEW_TOOLS, ...PLUGIN_ONLY].map((t) => t.name),
    );
    const others = ALL_TOOLS.filter((t) => !its.has(t.name));
    expect(others.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "set_grant",
        "fund",
        "set_budget",
        "retire_agent",
      ]),
    );
    const w = fakeWorld();
    for (const t of others) {
      const r = await callTool(w, w.accounts.connector.token, t.name, {});
      expect(at(r.body, "error", "code"), t.name).toBe(-32602);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("takes no argument of an agent's start_agent that its own doesn't name", async () => {
    const own = CONNECTOR_TOOLS.find((t) => t.name === "start_agent");
    const agents = SUPERVISOR_TOOLS.find((t) => t.name === "start_agent");
    if (own === undefined || agents === undefined) throw new Error("gone");
    const extra = properties(agents).filter(
      (k) => !properties(own).includes(k),
    );
    expect(extra).toEqual(
      expect.arrayContaining(["grant", "may_start", "runner", "model"]),
    );
    const w = fakeWorld();
    for (const k of extra) {
      const r = await callTool(w, w.accounts.connector.token, "start_agent", {
        agent: "scout",
        [k]: "x",
      });
      expect(at(r.body, "result", "isError"), k).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });
});
