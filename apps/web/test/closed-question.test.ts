// Closing an agent's question without answering (githost/githost#886): what the page's address carries of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  afterClose,
  justClosed,
  justClosedOne,
  messageAsked,
  messageAskedIn,
  placeOf,
} from "../src/lib/account/closed-question.ts";

const AT = 1_800_000_000_000;
const ON = "/mara/tides/issues/12#issuecomment-4";

void test("a link to an issue or a pull request says where a question was asked, and no other does", () => {
  const place = { owner: "mara", name: "tides", number: 12 };
  assert.deepEqual(placeOf("/mara/tides/issues/12"), place);
  assert.deepEqual(placeOf(ON), place);
  assert.deepEqual(placeOf("/mara/tides/pull/12"), place);
  for (const other of [
    "/mara/tides",
    "/mara/tides/issues/new",
    "https://elsewhere/mara/tides/issues/12",
    "/mara/tides/issues/12x",
    "",
  ])
    assert.equal(placeOf(other), undefined, other);
});

void test("closed, the page it comes back to says so for that question alone, for a few minutes", () => {
  const back = afterClose(
    "/agents?mine=1&failed=before",
    { done: "Closed." },
    { login: "mara/Tidewater", on: ON },
    AT,
  );
  const url = new URL(back, "http://page");
  assert.equal(url.pathname, "/agents");
  assert.equal(url.searchParams.get("mine"), "1");
  assert.equal(url.searchParams.get("done"), "Closed.");
  assert.equal(url.searchParams.get("failed"), null);
  const says = (login: string, on: string | null, now = AT + 5_000) =>
    justClosed(url, login, on, AT - 9_000, now);
  assert.equal(says("mara/tidewater", "/mara/tides/issues/12"), true);
  assert.equal(says("mara/tidewater", "/mara/tides/issues/13"), false);
  assert.equal(says("mara/tidewater", null), false);
  assert.equal(says("mara/ebb", ON), false);
  assert.equal(says("mara/tidewater", ON, AT + 180_000), false);
  assert.equal(says("mara/tidewater", ON, AT - 1), false);
  // One it asks after that is another question.
  assert.equal(
    justClosed(url, "mara/tidewater", ON, AT + 1_000, AT + 5_000),
    false,
  );
  assert.equal(justClosedOne(url, "mara/tidewater", AT), true);
  assert.equal(justClosedOne(url, "mara/tide", AT), false);
  assert.equal(justClosedOne(url, "mara/tidewater", AT + 180_000), false);
});

void test("a message's question is the agent's alone, and one that wasn't closed is still offered", () => {
  const closed = new URL(
    afterClose("/", { done: "Closed." }, { login: "mara/ebb", on: null }, AT),
    "http://page",
  );
  assert.equal(justClosed(closed, "mara/ebb", null, null, AT), true);
  assert.equal(justClosed(closed, "mara/ebb", ON, null, AT), false);
  const failed = new URL(
    afterClose(closed.pathname + closed.search, { failed: "No." }, null, AT),
    "http://page",
  );
  assert.equal(justClosed(failed, "mara/ebb", null, null, AT), false);
  assert.equal(failed.searchParams.get("done"), null);
});

void test("one of two questions asked in messages is closed, and the other is still offered (githost#955)", () => {
  const url = new URL(
    afterClose(
      "/",
      { done: "Closed." },
      { login: "mara/ebb", on: messageAsked("m1") },
      AT,
    ),
    "http://page",
  );
  assert.equal(justClosed(url, "mara/ebb", messageAsked("m1"), null, AT), true);
  assert.equal(
    justClosed(url, "mara/ebb", messageAsked("m2"), null, AT),
    false,
  );
  assert.equal(messageAskedIn(messageAsked("m1")), "m1");
  assert.equal(messageAskedIn(ON), undefined);
});
