// What the Version page may say of newer versions (src/lib/instance-version.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Service from "@githost/auth/service";
import {
  STALE_MS,
  heardState,
  newerInOrder,
} from "../src/lib/instance-version.ts";

const NOW = Date.UTC(2027, 0, 20);
const DAY = 86_400_000;
const v = (
  over: Partial<Service.InstanceVersion>,
): Service.InstanceVersion => ({
  commit: "0123456789ab",
  deployedAt: NOW,
  release: "1.2.0",
  exact: true,
  reading: true,
  heardAt: NOW,
  newer: [],
  stuck: null,
  ...over,
});

void test("only a list read lately lets it say there's nothing newer", () => {
  assert.equal(heardState(v({}), NOW), "heard");
  assert.equal(heardState(v({ heardAt: NOW - STALE_MS }), NOW), "heard");
  assert.equal(heardState(v({ heardAt: NOW - STALE_MS - 1 }), NOW), "stale");
  assert.equal(heardState(v({ reading: false }), NOW), "off");
  assert.equal(heardState(v({ heardAt: null }), NOW), "waiting");
  assert.equal(
    heardState(v({ heardAt: null, deployedAt: NOW - 5 * DAY }), NOW),
    "stale",
  );
});

void test("a security fix it needs goes above a later release", () => {
  const r = (version: string, urgent: boolean): Service.NewerRelease => ({
    version,
    date: "2027-01-01",
    changes: "",
    before: null,
    securitySince: urgent ? "1.0.0" : null,
    urgent,
  });
  assert.deepEqual(
    newerInOrder(
      v({ newer: [r("1.5", false), r("1.4", true), r("1.3", true)] }),
    ).map((n) => n.version),
    ["1.4", "1.3", "1.5"],
  );
});
