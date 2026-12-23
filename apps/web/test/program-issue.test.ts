// The issue a program was started on closes with Done, and opens again when its person says what's next (program#191).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";

const { keepAnswer, tellLead } =
  await import("../src/lib/account/program-started.ts");
type Now = Parameters<typeof keepAnswer>[1];

/**
 * The writes the repository was asked for. `refuses`: it answers an edit of the issue with a 403. `same: false`: it says
 * the comment was posted before, in other words.
 */
function repository(refuses = false, same = true) {
  const asked: { readonly what: string; readonly body: unknown }[] = [];
  const stub = {
    fetch: (url: string, init: { method: string; body: string }) => {
      const what = `${init.method} ${new URL(url).pathname}`;
      asked.push({ what, body: JSON.parse(init.body) as unknown });
      return Promise.resolve(
        refuses && init.method === "PATCH"
          ? Response.json(
              { type: "forbidden", message: "Not yours" },
              { status: 403 },
            )
          : Response.json({
              commentId: 52,
              goal: null,
              number: 1,
              ...(same ? {} : { sentBefore: { same } }),
            }),
      );
    },
  };
  const statement = {
    bind: () => statement,
    all: () => Promise.resolve({ results: [] }),
  };
  const s: Partial<Record<keyof Services, unknown>> = {
    viewerId: 1,
    env: () =>
      Promise.resolve({
        RepoDomain: { getByName: () => stub },
        AccountDomain: { getByName: () => stub },
      }),
    withSeal: (call: (on: string) => Promise<unknown>) => call("seal"),
    directory: () =>
      Promise.resolve({
        db: {
          withSession: () => ({
            prepare: () => statement,
            batch: (all: readonly unknown[]) =>
              Promise.resolve(all.map(() => ({ results: [] }))),
            getBookmark: () => null,
          }),
        },
      }),
    budget: { spend: () => undefined },
  };
  return { s: s as Services, asked };
}

const program = (
  issueNow: Now["issueNow"],
  state: "says_done" | "done" | "working",
): Now => {
  const now: Partial<Record<keyof Now, unknown>> = {
    full: "ada/birds",
    issue: 1,
    issueNow,
    lead: "ada/bird-lead",
    agentId: 7,
    remarks: [],
    goal: { state },
  };
  return now as Now;
};
const open = { open: true, under: 0 };
const closed = { open: false, under: 0 };
const COMMENT = "POST /issues/1/comments";
const EDIT = "PATCH /issues/1";
const GOAL = "PUT /goal";

void describe("Done and the issue a program was started on", () => {
  void it("closes it as completed, after its person's words", async () => {
    const { s, asked } = repository();
    assert.equal(
      await keepAnswer(s, program(open, "says_done"), 7, "done", "It works"),
      true,
    );
    assert.deepEqual(
      asked.map((a) => a.what),
      [COMMENT, EDIT],
    );
    assert.deepEqual(asked[1]?.body, {
      state: "closed",
      stateReason: "completed",
    });
  });

  for (const [why, verdict, issueNow] of [
    ["Not yet", "not_yet", open],
    ["a sub-issue is still open", "done", { open: true, under: 1 }],
    ["it's closed already", "done", closed],
    ["it couldn't be read", "done", null],
  ] as const)
    void it(`leaves it as it is: ${why}`, async () => {
      const { s, asked } = repository();
      await keepAnswer(s, program(issueNow, "says_done"), 7, verdict, "Why");
      assert.deepEqual(
        asked.map((a) => a.what),
        [COMMENT],
      );
    });

  void it("says its words weren't kept where the same answer was sent before in others", async () => {
    const { s, asked } = repository(false, false);
    assert.equal(
      await keepAnswer(s, program(open, "says_done"), 7, "done", "It works"),
      false,
    );
    assert.equal(asked.at(-1)?.what, EDIT);
  });

  void it("keeps the words where the issue can't be closed", async () => {
    const { s, asked } = repository(true);
    assert.equal(
      await keepAnswer(s, program(open, "says_done"), 7, "done", "It works"),
      true,
    );
    assert.equal(asked.length, 2);
  });
});

void describe("what's next, said to the lead", () => {
  void it("opens a finished program's issue again, says it, and makes it the lead's goal", async () => {
    const { s, asked } = repository();
    await tellLead(s, program(closed, "done"), 7, "Add owls");
    assert.deepEqual(
      asked.map((a) => a.what),
      [EDIT, COMMENT, GOAL],
    );
    assert.deepEqual(asked[0]?.body, { state: "open" });
    // The next round's goal, on the same issue: what makes it one that can be called done.
    assert.deepEqual(asked[2]?.body, {
      goal: {
        sentence: "Add owls",
        body: "",
        issue: { repository: "ada/birds", number: 1 },
      },
    });
  });

  void it("is said even where the issue can't be opened", async () => {
    const { s, asked } = repository(true);
    await tellLead(s, program(closed, "done"), 7, "Add owls");
    assert.deepEqual(
      asked.map((a) => a.what),
      [EDIT, COMMENT, GOAL],
    );
  });

  void it("leaves an issue its person closed while the program goes on", async () => {
    const { s, asked } = repository();
    await tellLead(s, program(closed, "working"), 7, "Add owls");
    assert.deepEqual(
      asked.map((a) => a.what),
      [COMMENT],
    );
  });
});
