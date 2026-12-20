import { test } from "node:test";
import assert from "node:assert/strict";
import { statusFormOf } from "../src/lib/projects/status-form.ts";

const form = (pairs: [string, string][]): FormData => {
  const f = new FormData();
  for (const [k, v] of pairs) f.append(k, v);
  return f;
};

void test("a posted update says its status, dates and note; an empty field is none", () => {
  assert.deepEqual(
    statusFormOf(
      form([
        ["op", "status-post"],
        ["status", "AT_RISK"],
        ["startDate", "2026-12-01"],
        ["targetDate", ""],
        ["body", "  Late.\r\nWaiting on the slip.  "],
      ]),
    ),
    {
      op: "status-post",
      save: {
        status: "AT_RISK",
        startDate: "2026-12-01",
        targetDate: null,
        body: "Late.\nWaiting on the slip.",
      },
    },
  );
  assert.deepEqual(
    statusFormOf(
      form([
        ["op", "status-post"],
        ["status", ""],
        ["body", "Just a note"],
      ]),
    ),
    {
      op: "status-post",
      save: {
        status: null,
        startDate: null,
        targetDate: null,
        body: "Just a note",
      },
    },
  );
});

void test("an edit and a delete name their update", () => {
  assert.deepEqual(
    statusFormOf(
      form([
        ["op", "status-edit"],
        ["id", "4"],
        ["status", "COMPLETE"],
      ]),
    ),
    {
      op: "status-edit",
      id: 4,
      save: { status: "COMPLETE", startDate: null, targetDate: null, body: "" },
    },
  );
  assert.deepEqual(
    statusFormOf(
      form([
        ["op", "status-delete"],
        ["id", "4"],
      ]),
    ),
    { op: "status-delete", id: 4 },
  );
  assert.deepEqual(
    statusFormOf(
      form([
        ["op", "status-delete"],
        ["id", "x"],
      ]),
    ),
    { bad: "the form names no status update" },
  );
});

void test("what can't be an update is refused, saying why", () => {
  const bad = (pairs: [string, string][]) =>
    statusFormOf(form([["op", "status-post"], ...pairs]));
  assert.deepEqual(bad([]), {
    bad: "a status update says something: a status, a date or a note",
  });
  assert.deepEqual(bad([["status", "FINE"]]), {
    bad: "choose one of the statuses",
  });
  assert.deepEqual(bad([["targetDate", "2027-02-30"]]), {
    bad: "a date is a day of the calendar",
  });
  assert.deepEqual(
    bad([
      ["startDate", "2027-02-02"],
      ["targetDate", "2027-02-01"],
    ]),
    {
      bad: "the start date is on or before the target date",
    },
  );
  assert.deepEqual(statusFormOf(form([["op", "nothing"]])), {
    bad: "the form names no write",
  });
});
