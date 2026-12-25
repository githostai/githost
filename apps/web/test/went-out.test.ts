// Whether a merged change is on its website yet (lib/went-out.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mayHaveIt,
  stillThere,
  wentOut,
  type Standing,
} from "../src/lib/went-out.ts";

const one = {
  environment: "production",
  state: "success" as const,
  environmentUrl: "https://shop.example/boats",
  logUrl: "https://githost.example/ada/shop/actions/jobs/7",
  production: true,
  createdAt: 100,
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
      at: 100,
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

const later: Standing = {
  environment: "production",
  sha: "b".repeat(40),
  environmentUrl: "https://shop.example/today",
  logUrl: "",
  production: true,
  createdAt: 200,
};
const over = wentOut([{ ...one, state: "inactive" }]);
const now = (
  own: Parameters<typeof stillThere>[0],
  standing: readonly Standing[],
  has: boolean | undefined,
) =>
  stillThere(own, mayHaveIt(own, standing, 50), () => has).map((w) => [
    w.environment,
    w.now,
    w.open?.host,
  ]);

void test("replaced by one that has it, it's still live, and opens where that one is", () => {
  assert.deepEqual(now(over, [later], true), [
    ["production", "live", "shop.example"],
  ]);
  assert.equal(
    stillThere(over, [later], () => true)[0]?.open?.href,
    "https://shop.example/today",
  );
});

void test("replaced by one without it, it's over, and it says less where nobody can tell", () => {
  assert.deepEqual(now(over, [later], false), [
    ["production", "over", undefined],
  ]);
  assert.deepEqual(now(over, [later], undefined), [
    ["production", "replaced", undefined],
  ]);
  // Taken down, with nothing in its place.
  assert.deepEqual(now(over, [], undefined), [
    ["production", "over", undefined],
  ]);
});

void test("one that failed is live once a later one has it, and still failed otherwise", () => {
  const failed = wentOut([{ ...one, state: "failure" }]);
  assert.equal(now(failed, [later], true)[0]?.[1], "live");
  assert.equal(now(failed, [later], undefined)[0]?.[1], "failed");
  assert.deepEqual(mayHaveIt(failed, [{ ...later, createdAt: 40 }], 50), []);
});

void test("never deployed itself, it's live in production with a later one that has it, and only there", () => {
  assert.deepEqual(now([], [later], true), [
    ["production", "live", "shop.example"],
  ]);
  assert.deepEqual(now([], [later], false), []);
  assert.deepEqual(now([], [later], undefined), []);
  assert.deepEqual(
    now([], [{ ...later, environment: "preview-7", production: false }], true),
    [],
  );
  // What went out before the merge can't have it, so nobody is asked.
  assert.deepEqual(mayHaveIt([], [{ ...later, createdAt: 40 }], 50), []);
});

void test("what's live, waiting or going out isn't looked into, and at most three are", () => {
  for (const state of ["success", "queued", "in_progress"] as const)
    assert.deepEqual(mayHaveIt(wentOut([{ ...one, state }]), [later], 50), []);
  const many = ["a", "b", "c", "d"].map((environment) => ({
    ...later,
    environment,
  }));
  assert.equal(mayHaveIt([], many, 50).length, 3);
});
