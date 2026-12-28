// What githost's plugin calls, and what each of those tools requires. A plugin stays on a person's computer, inside the
// runner that carries it, until they update, and it goes on sending what it sent. A tool that comes to require
// something an installed plugin doesn't send refuses every call from it: deliveries aren't taken or acknowledged,
// transcripts aren't saved, timers aren't kept, and nobody sees why (githost#931). Since githost#1118 a call missing
// a required argument is refused rather than taken with it absent, so this is where that change is met.
//
// When this test fails, don't just update the table. Make the new argument optional, and have the tool do without it
// when an older plugin leaves it out. Only once no runner that sends without it is still in use does it become
// required here.
import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../src/tools/tools.ts";

/**
 * Each tool plugins/githost/hooks/register.ts calls itself, and what it requires, a list's items as `list[].name`.
 * The same from runner 0.9.0 to 0.9.11 and on main, read from each release's register.ts on Dec 28, 2026. A tool the
 * plugin only relays for the model (its own call, as the model made it) isn't here.
 */
const PLUGIN_CALLS: Readonly<Record<string, readonly string[]>> = {
  ack_delivery: ["id"],
  agents: [],
  append_picture: ["session", "picture", "content_base64", "yes"],
  append_subagent: ["session", "call", "state", "text", "yes"],
  append_transcript: ["session", "offset", "text"],
  begin_session: ["native_id", "machine_id", "machine_name"],
  carry_question: [],
  come_back: ["native_id", "machine_id", "machine_name"],
  end_session: ["session", "how"],
  keep_timers: [
    "process",
    "timers",
    "timers[].id",
    "timers[].cron",
    "timers[].every",
    "timers[].repeats",
    "timers[].due_at",
  ],
  recheck_deliveries: [],
  report_usage: [
    "session",
    "turns",
    "turns[].turn",
    "turns[].state",
    "turns[].at",
  ],
  session: [],
  status_since: [],
  take_delivery: [],
  turn_end: [],
  turn_rest: ["version", "as", "what[].on"],
  waiting_delivery: [],
};

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What a call is refused without, as `named` in src/tools/tool.ts checks it: the object's own, and a list's items'
 * as `list[].name`, at any depth of lists. What an object nested in another requires isn't checked there, so it isn't
 * here either.
 */
function required(schema: unknown, prefix = ""): string[] {
  if (!isObject(schema)) return [];
  const own = Array.isArray(schema["required"])
    ? schema["required"].filter((k): k is string => typeof k === "string")
    : [];
  const properties = isObject(schema["properties"]) ? schema["properties"] : {};
  return [
    ...own.map((k) => prefix + k),
    ...Object.entries(properties).flatMap(([k, p]) =>
      isObject(p) && isObject(p["items"])
        ? required(p["items"], prefix + k + "[].")
        : [],
    ),
  ];
}

describe("what githost's plugin calls (githost#931)", () => {
  it("requires nothing more than an installed plugin sends", () => {
    const now = Object.fromEntries(
      Object.keys(PLUGIN_CALLS).map((name) => {
        const tool = ALL_TOOLS.find((t) => t.name === name);
        return [
          name,
          tool === undefined ? "no such tool" : required(tool.inputSchema),
        ];
      }),
    );
    expect(now).toEqual(PLUGIN_CALLS);
  });
});
