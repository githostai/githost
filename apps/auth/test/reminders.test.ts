// What the plugin says of its own accord, as auth tells it from everything else said to an agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  renderAsk,
  renderAsks,
  renderNudge,
  renderPut,
  UNMARKED,
} from "../../../plugins/githost/hooks/register.ts";
import { GOAL_REMINDER, REMINDER } from "../src/transcript/reminders.ts";

const status = {
  id: 7,
  text: "Moving the carriers.",
  at: "2026-12-24T12:00:00Z",
};

void test("auth knows each question the plugin asks about a status (githost#1032)", () => {
  const none = { status: null, worked: [] };
  const some = { status, worked: [] };
  for (const said of [
    renderAsk(none, "files"),
    renderAsk(none, "work"),
    renderAsk(none, "goal"),
    renderAsk(some, "work"),
    renderAsk(some, "goal"),
  ]) {
    assert.match(`The githost plugin sent a message:\n${said}`, REMINDER);
    // A person who writes the same isn't githost.
    assert.doesNotMatch(said, REMINDER);
  }
});

void test("auth knows each thing the plugin says of a goal as an agent stops (githost#1041)", () => {
  const goal = {
    sentence: "The notes are written.",
    url: "",
    version: 1,
    saysDone: false,
    idle: false,
  };
  for (const said of [
    renderNudge(goal),
    renderPut(goal),
    renderAsks(["- a review"]),
    UNMARKED,
  ])
    assert.match(`Stop hook feedback:\n${said}`, GOAL_REMINDER);
  assert.doesNotMatch("Stop hook feedback:\n2 tests fail.", GOAL_REMINDER);
});
