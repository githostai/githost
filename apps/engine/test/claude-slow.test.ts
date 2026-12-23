// claude-slow.ts: which calls to Claude leave a line in the log, and what it says.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BEGAN_MS,
  ENDED_MS,
  NAME_MOST,
  lineOf,
  type Timed,
} from "../src/claude-slow.ts";

const USUAL: Timed = {
  agent: 7,
  call: "c-1",
  model: "claude-haiku-5-5",
  effort: "medium",
  status: 200,
  allowedMs: 40,
  beganMs: BEGAN_MS - 1,
  endedMs: ENDED_MS - 1,
  whole: true,
  used: {
    model: "claude-haiku-5-5",
    input: 5,
    output: 300,
    cacheCreation: 90_000,
    cacheRead: 20_000,
    cacheCreation1h: 0,
    fast: false,
    us: false,
    searches: 0,
  },
};

void describe("a call to Claude", () => {
  void it("logs nothing when it went as calls usually do", () => {
    assert.equal(lineOf(USUAL), undefined);
  });

  void it("says when a slow one began and ended, and what was read afresh, kept and written", () => {
    for (const slow of [{ beganMs: BEGAN_MS }, { endedMs: ENDED_MS }])
      assert.deepEqual(JSON.parse(lineOf({ ...USUAL, ...slow }) ?? "null"), {
        event: "claude-slow",
        agent: 7,
        call: "c-1",
        model: "claude-haiku-5-5",
        effort: "medium",
        status: 200,
        allowedMs: 40,
        beganMs: BEGAN_MS - 1,
        endedMs: ENDED_MS - 1,
        whole: true,
        read: 90_005,
        cached: 20_000,
        written: 300,
        ...slow,
      });
  });

  void it("says a refusal however quick, with its status", () => {
    const line = lineOf({
      ...USUAL,
      status: 529,
      beganMs: 90,
      endedMs: 90,
      used: undefined,
    });
    assert.deepEqual(JSON.parse(line ?? "null"), {
      event: "claude-refused",
      agent: 7,
      call: "c-1",
      model: "claude-haiku-5-5",
      effort: "medium",
      status: 529,
      allowedMs: 40,
      beganMs: 90,
      endedMs: 90,
      whole: true,
    });
  });

  void it("says a call that no answer came to, and how long it waited", () => {
    const line = lineOf({
      ...USUAL,
      status: undefined,
      beganMs: undefined,
      endedMs: 4_000,
      whole: false,
      used: undefined,
    });
    assert.deepEqual(JSON.parse(line ?? "null"), {
      event: "claude-unanswered",
      agent: 7,
      call: "c-1",
      model: "claude-haiku-5-5",
      effort: "medium",
      allowedMs: 40,
      endedMs: 4_000,
      whole: false,
    });
  });

  void it("logs no more of a model's or an effort's name than a name is long, whatever the call says they are", () => {
    const said = "What we talked about. ".repeat(1000);
    const line = lineOf({
      ...USUAL,
      status: 404,
      model: said,
      effort: said,
      used: undefined,
    });
    const logged: unknown = JSON.parse(line ?? "null");
    for (const name of ["model", "effort"])
      assert.equal(Reflect.get(Object(logged), name), said.slice(0, NAME_MOST));
  });
});
