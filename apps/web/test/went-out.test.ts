// Whether a merged change is on its website yet (lib/went-out.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { wentOut } from "../src/lib/went-out.ts";

const one = {
  environment: "production",
  state: "success" as const,
  environmentUrl: "https://shop.example/boats",
  logUrl: "https://githost.example/ada/shop/actions/jobs/7",
  production: true,
};

void test("nothing is said where nothing was deployed", () => {
  assert.deepEqual(wentOut([]), []);
});

void test("live, it's opened where it's served", () => {
  assert.deepEqual(wentOut([one]), [
    {
      environment: "production",
      now: "live",
      open: { href: "https://shop.example/boats", host: "shop.example" },
      log: "https://githost.example/ada/shop/actions/jobs/7",
    },
  ]);
});

void test("only what's there now is offered to open, and only a web address", () => {
  for (const state of [
    undefined,
    "queued",
    "pending",
    "in_progress",
    "failure",
    "error",
    "inactive",
  ] as const)
    assert.equal(wentOut([{ ...one, state }])[0]?.open, undefined, state);
  assert.equal(
    wentOut([{ ...one, environmentUrl: "javascript:alert(1)" }])[0]?.open,
    undefined,
  );
  assert.equal(wentOut([{ ...one, logUrl: "" }])[0]?.log, undefined);
});

void test("a place is said once, as its newest stands, with production first", () => {
  const said = wentOut([
    { ...one, environment: "Staging", production: false },
    { ...one, state: "in_progress" },
    { ...one, environment: "staging", production: false, state: "failure" },
    { ...one, state: "failure" },
  ]);
  assert.deepEqual(
    said.map((w) => [w.environment, w.now]),
    [
      ["production", "going"],
      ["Staging", "live"],
    ],
  );
});
