// The plugin telling a runner whether a data rule applies to its session (GITHOST_DATA_RULES).
//
//   node --test plugins/githost/test/rules-said.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Host,
  type Rules,
  register,
  RulesSaid,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

void test("it says what it hears once, asks until it's known, and holds for good", async () => {
  let rules: Rules | Error = "unknown";
  let asked = 0;
  const said: Rules[] = [];
  const it = new RulesSaid(
    async () => {
      asked++;
      if (rules instanceof Error) throw rules;
      return rules;
    },
    async (note) => void said.push(note.rules),
  );
  await it.look();
  await it.look();
  assert.deepEqual([asked, said], [2, ["unknown"]]);
  rules = "clear";
  await it.look();
  assert.deepEqual([asked, said], [3, ["unknown", "clear"]]);
  // Known, it's asked now and then, and a reading that fails takes nothing back.
  rules = new Error("away");
  for (let i = 0; i < 10; i++) await it.look();
  assert.deepEqual([asked, said], [4, ["unknown", "clear"]]);
  rules = "held";
  for (let i = 0; i < 10; i++) await it.look();
  rules = "clear";
  for (let i = 0; i < 20; i++) await it.look();
  assert.deepEqual([asked, said], [5, ["unknown", "clear", "held"]]);
});

void test("a session writes it where its runner named, as it starts", async () => {
  type Hook = ($: Host, e: unknown, next: () => unknown) => unknown;
  const hooks = new Map<string, Hook>();
  register((event: string, a: unknown, b?: unknown): void => {
    hooks.set(event, (b ?? a) as Hook);
  });
  const files = new Map<string, string>();
  const bare = bareHost();
  const $: Host = {
    ...bare,
    env: {
      get: async (name) =>
        name === "GITHOST_DATA_RULES" ? "/s/rules.json" : undefined,
    },
    session: { ...bare.session, info: async () => ({ dataRules: ["zdr"] }) },
    fs: {
      ...bare.fs,
      write: async (path, data) => void files.set(path, data),
      rename: async (from, to) => {
        files.set(to, files.get(from) ?? "");
        files.delete(from);
      },
    },
  };
  await hooks.get("session.start")?.($, {}, () => ({}));
  assert.deepEqual(files.get("/s/rules.json"), '{"rules":"held"}');
});
