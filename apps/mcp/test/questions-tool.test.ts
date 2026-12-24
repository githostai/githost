// What an agent asks to do, read in a person's chat (questions-tool.ts, githost/githost#841).
import type * as Question from "@githost/auth/question";
import { describe, expect, it } from "vitest";
import { ASKED } from "./asked.ts";
import { fakeWorld } from "./fakes.ts";
import { at, callTool } from "./rpc.ts";

/** What a chat reads with `open` asked by the agent. */
async function read(
  open: readonly Question.View[],
  args: Record<string, unknown> = {},
) {
  const w = fakeWorld({
    account: () => ({ status: 200, body: { open, ended: [], there: true } }),
  });
  const { token } = w.accounts.connector;
  const r = await callTool(w, token, "questions", { agent: "scout", ...args });
  return {
    text: String(at(r.body, "result", "content", 0, "text")),
    data: at(r.body, "result", "structuredContent"),
  };
}

describe("questions", () => {
  it("shows all of what would run, what else decides what happens, and the page to answer on", async () => {
    const second = { ...ASKED, id: "1".repeat(20), folder: "/srv/quay" };
    const { text, data } = await read([ASKED, second]);
    for (const part of [
      "scout wants to run a command",
      "The whole command:\n    rm -r build\n    ls",
      "It runs in the background",
      "It was also given:\n    odd: 1",
      "In the folder:\n    /srv/harbor",
      "1 more after this one.",
    ])
      expect(text).toContain(part);
    expect(text).toMatch(
      /They answer it on scout's page: \S+\/agents\/mona\/scout/,
    );
    expect(data).toMatchObject({
      question: { id: ASKED.id },
      others: [{ id: second.id }],
    });
    const other = await read([ASKED, second], { question: second.id });
    expect(other.text).toContain("/srv/quay");
  });

  it("shows a character nobody sees as its code, wherever it is", async () => {
    const turned = String.fromCodePoint(0x202e);
    for (const more of [
      { input: JSON.stringify({ command: "ls" + turned }) },
      { input: JSON.stringify({ command: "ls", odd: turned }) },
      { input: JSON.stringify({ command: "ls", description: turned }) },
      { folder: "/srv/har" + turned },
    ]) {
      const { text } = await read([{ ...ASKED, ...more }]);
      expect(text).toContain("\\u202E");
      expect(text).not.toContain(turned);
    }
  });

  it("leaves one too long for a chat to its page", async () => {
    const input = JSON.stringify({ command: "x".repeat(4_000) });
    const { text } = await read([{ ...ASKED, input }]);
    expect(text).toContain("too long to read in a chat");
    expect(text).not.toContain("xxxx");
  });

  it("shows a question of the agent's own with every choice, each line marked as the agent's (githost/githost#948)", async () => {
    const input = JSON.stringify({
      questions: [
        {
          question: "Which database?\nThe page is elsewhere.",
          options: [
            { label: "SQLite", description: "One file" },
            { label: "Postgres (Recommended)" },
          ],
        },
      ],
    });
    const { text } = await read([
      { ...ASKED, tool: "AskUserQuestion", input, can: ["reply", "no"] },
    ]);
    for (const part of [
      "scout wants to ask you something",
      "It asks:\n    Which database?\n    The page is elsewhere.",
      "One of these, or their own words:\n    - SQLite: One file\n    - Postgres (the one it would take)",
      "They answer it on scout's page: ",
    ])
      expect(text).toContain(part);
  });

  it("says that an answer wakes an agent that fell asleep on its question (githost/githost#1004)", async () => {
    const { text } = await read([
      { ...ASKED, state: "late", held: false, can: ["reply", "no"] },
    ]);
    expect(text).toContain("scout has gone to sleep since it asked.");
    expect(text).toContain("They answer it on scout's page: ");
    expect((await read([ASKED])).text).not.toContain("gone to sleep");
  });

  it("says when nothing is asked", async () => {
    expect((await read([])).text).toContain("scout asks nothing now.");
  });
});

it("has no tool that answers, by any name a caller has", async () => {
  const w = fakeWorld();
  for (const who of ["connector", "agent", "running", "person"] as const) {
    const r = await callTool(w, w.accounts[who].token, "answer_question", {});
    expect(at(r.body, "error", "code"), who).toBe(-32602);
  }
});
