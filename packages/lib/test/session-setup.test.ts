import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { sessionSetupOf, sessionSetupOfRow } from "../src/session-setup.ts";

void test("a setup's outcome keeps what it says, cut to a few sentences, and nothing it doesn't know", () => {
  deepStrictEqual(
    sessionSetupOf({ skipped: "x".repeat(900), failed: "", size: "huge" }),
    { skipped: "x".repeat(500) },
  );
  const said = {
    failed: "postCreateCommand failed",
    size: "standard-4",
    image: { by: "image", image: "redis:7" },
    getting: true,
    settings: "This repository's Claude Code settings aren't used.",
  };
  deepStrictEqual(sessionSetupOf({ ...said, phase: "created" }), said);
  for (const none of [
    undefined,
    null,
    "failed",
    {},
    { failed: 7 },
    { getting: false },
    { image: "redis:7" },
  ])
    strictEqual(sessionSetupOf(none), undefined);
});

void test("a row's reads back, and nothing for none", () => {
  strictEqual(sessionSetupOfRow(null), null);
  strictEqual(sessionSetupOfRow("{}"), null);
  deepStrictEqual(sessionSetupOfRow('{"failed":"x"}'), { failed: "x" });
});
