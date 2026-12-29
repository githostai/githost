// What Done and Not yet send of the questions named beside them (src/lib/account/goal-row.ts, githost/githost#1075).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";

const { goalAnswer } = await import("../src/lib/account/goal-row.ts");

/** The body the agent's Account gets as `verdict` is pressed on a form that named `ends`. */
async function sent(
  verdict: string,
  ends: readonly string[],
): Promise<unknown> {
  const got: unknown[] = [];
  const s: Partial<Record<keyof Services, unknown>> = {
    env: () =>
      Promise.resolve({
        AccountDomain: {
          getByName: () => ({
            fetch: (_url: string, init: { body: string }) => {
              got.push(JSON.parse(init.body));
              return Promise.resolve(Response.json({}, { status: 201 }));
            },
          }),
        },
      }),
    withSeal: (call: (on: string) => Promise<unknown>) => call("seal"),
    budget: { spend: () => undefined },
  };
  const form = new FormData();
  for (const [name, value] of [
    ["action", "goal-call"],
    ["agent", "7"],
    ["login", "ada/scout"],
    ["verdict", verdict],
    ["reason", "It counts them."],
    ["version", "3"],
    ...ends.map((id) => ["ends", id] as const),
  ] as const)
    form.append(name, value);
  const url = new URL("https://githost.test/agents/ada/scout");
  const came = await goalAnswer(s as Services, form, url, () => "/back");
  assert.ok(came !== null && "redirect" in came);
  return got[0];
}

void test("Done sends the questions its form named, and Not yet none", async () => {
  const words = { reason: "It counts them.", version: 3 };
  assert.deepEqual(await sent("done", ["q1", "q2"]), {
    verdict: "done",
    ...words,
    questions: ["q1", "q2"],
  });
  assert.deepEqual(await sent("done", []), {
    verdict: "done",
    ...words,
    questions: [],
  });
  assert.deepEqual(await sent("not_yet", ["q1"]), {
    verdict: "not_yet",
    ...words,
    questions: [],
  });
});

const { goalAnsweredNow } = await import("../src/lib/account/spoke-words.ts");

void test("a list that hasn't heard of an answer just sent counts it, and not one the agent said done again since", () => {
  const said = {
    state: "says_done",
    sentence: "Put the prices on the boats page",
    setBy: "ada",
    setAt: 100,
    version: 3,
    claimedAt: 200,
    shows: [],
    idleSince: null,
    teamWorks: null,
    lastCall: null,
    mayCall: true,
  } as const;
  const done = goalAnsweredNow(said, "done", "ada", 300);
  assert.equal(done.state, "done");
  assert.deepEqual(done.lastCall, {
    verdict: "done",
    by: "ada",
    at: 300,
    reason: "",
    pull: null,
  });
  assert.equal(goalAnsweredNow(said, "not_yet", "ada", 300).state, "working");
  // Said again after the answer: it waits anew.
  assert.equal(goalAnsweredNow(said, "not_yet", "ada", 150), said);
  // One that only stopped is answered the same, and has nothing left to ask (githost#1199).
  const open = {
    ...said,
    state: "idle",
    claimedAt: null,
    idleSince: 200,
    teamWorks: false,
  } as const;
  const called = goalAnsweredNow(open, "done", "ada", 300);
  assert.deepEqual([called.state, called.idleSince], ["done", null]);
  assert.equal(goalAnsweredNow(open, "done", "ada", 150), open);
  // The list has heard: its own words stand, with the reason.
  const heard = { ...said, state: "done" } as const;
  assert.equal(goalAnsweredNow(heard, "done", "ada", 300), heard);
});

void test("an answer's address is believed only just after it went", async () => {
  const none: Partial<Services> = {};
  const read = async (at: string) => {
    const url = new URL(
      `https://githost.test/agents?answered=ada/scout&verdict=done&answered_at=${at}`,
    );
    const came = await goalAnswer(none as Services, null, url, () => "/back");
    assert.ok(came !== null && "agent" in came);
    return came.at;
  };
  const now = Date.now();
  assert.equal(await read(String(now)), now);
  assert.equal(await read(String(now - 600_000)), undefined);
  assert.equal(await read(String(now + 600_000)), undefined);
  assert.equal(await read("soon"), undefined);
});
