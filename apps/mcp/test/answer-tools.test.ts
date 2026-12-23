// What an agent asks to do, read and answered from a person's chat (answer-tools.ts, githost/githost#841).
import type * as Question from "@githost/auth/question";
import { describe, expect, it } from "vitest";
import { ASKED } from "./asked.ts";
import { fakeWorld } from "./fakes.ts";
import { at, callTool, rpc } from "./rpc.ts";

const AT = { agent: "scout", question: ASKED.id };

/** A chat, with `open` asked by the agent, and what its Account was told of an answer. */
function chat(open: readonly Question.View[], there = true) {
  const w = fakeWorld({
    account: (s) =>
      s.path === "/questions"
        ? { status: 200, body: { open, ended: [], there } }
        : { status: 200, body: { question: open[0], there } },
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(w, w.accounts.connector.token, name, args);
    return {
      wrong: at(r.body, "result", "isError") === true,
      text: String(at(r.body, "result", "content", 0, "text")),
      data: at(r.body, "result", "structuredContent"),
    };
  };
  const answers = (): unknown[] =>
    w
      .repoCalls()
      .filter((s) => s.path.endsWith("/answer"))
      .map((s) => s.body);
  return { w, call, answers };
}

describe("questions", () => {
  it("shows all of what would run, and what else decides what happens", async () => {
    const { call } = chat([ASKED, { ...ASKED, id: "1".repeat(20) }]);
    const { text, data } = await call("questions", { agent: "scout" });
    for (const part of [
      "scout wants to run a command",
      "The whole command:\n    rm -r build\n    ls",
      "It runs in the background",
      "It was also given:\n    odd: 1",
      "In the folder:\n    /srv/harbor",
      "They can allow it once",
      "1 more after this one.",
    ])
      expect(text).toContain(part);
    expect(data).toMatchObject({
      question: {
        asked: ASKED.input,
        folder: ASKED.folder,
        can: ["yes", "no"],
      },
      others: [{ id: "1".repeat(20) }],
    });
  });

  it("shows a character nobody sees as its code, wherever it is", async () => {
    const zero = String.fromCodePoint(0x200b);
    for (const q of [
      { ...ASKED, input: JSON.stringify({ command: `ls${zero}` }) },
      { ...ASKED, input: JSON.stringify({ command: "ls", odd: zero }) },
      { ...ASKED, folder: "/srv/har" + zero },
      { ...ASKED, input: '{"command":"ls\\u200b"}' },
    ]) {
      const { call, answers } = chat([q]);
      const { text, data } = await call("questions", { agent: "scout" });
      expect(text).toContain("\\u200B");
      expect(text).not.toContain(zero);
      expect(data).toMatchObject({ question: { can: ["no"] } });
      // Sent back exactly, it's still refused here.
      const yes = await call("answer_question", {
        ...AT,
        answer: "yes",
        asked: q.input,
        folder: q.folder,
      });
      expect(yes).toMatchObject({
        wrong: true,
        data: { type: "on-its-page" },
      });
      expect(answers()).toEqual([]);
    }
  });

  it("takes no yes to a command that its own reason could turn around on screen", async () => {
    const turned = String.fromCodePoint(0x202e);
    const input = JSON.stringify({
      description: "List" + turned,
      command: "rm -r build",
    });
    const { call, answers } = chat([{ ...ASKED, input }]);
    const { text, data } = await call("questions", { agent: "scout" });
    expect(text).toContain("List\\u202E");
    expect(text).not.toContain(turned);
    expect(data).toMatchObject({ question: { can: ["no"] } });
    const yes = await call("answer_question", {
      ...AT,
      answer: "yes",
      asked: input,
      folder: ASKED.folder,
    });
    expect(yes).toMatchObject({ wrong: true, data: { type: "on-its-page" } });
    expect(answers()).toEqual([]);
  });

  it("leaves one too long for a chat to its page, but for a no", async () => {
    const input = JSON.stringify({ command: "x".repeat(4_000) });
    const { call } = chat([{ ...ASKED, input }]);
    const { text, data } = await call("questions", { agent: "scout" });
    expect(text).toContain("too long to read in a chat");
    expect(text).not.toContain("xxxx");
    expect(data).toMatchObject({ question: { can: ["no"] } });
  });

  it("says when nothing is asked", async () => {
    const { text } = await chat([]).call("questions", { agent: "scout" });
    expect(text).toContain("scout asks nothing now.");
  });
});

describe("answer_question", () => {
  it("allows only what it's sent back whole, in the folder it was asked in", async () => {
    const { call, answers } = chat([ASKED]);
    const yes = { ...AT, answer: "yes" };
    for (const wrong of [
      {},
      { asked: ASKED.input },
      { asked: '{"command":"rm -r build"}', folder: ASKED.folder },
      { asked: ASKED.input, folder: "/srv" },
    ])
      expect(await call("answer_question", { ...yes, ...wrong })).toMatchObject(
        { wrong: true, data: { type: "changed" } },
      );
    expect(answers()).toEqual([]);
    const sent = await call("answer_question", {
      ...yes,
      asked: ASKED.input,
      folder: ASKED.folder,
    });
    expect(sent).toMatchObject({ wrong: false, data: { there: true } });
    expect(answers()).toEqual([
      { digest: ASKED.digest, answer: "yes", words: null },
    ]);
  });

  it("carries a no with its words, and never words with a yes", async () => {
    const { call, answers } = chat([ASKED], false);
    const no = await call("answer_question", {
      ...AT,
      answer: "no",
      words: "Use the test one.",
    });
    expect(no.text).toContain("didn't reach scout");
    expect(answers()).toEqual([
      { digest: ASKED.digest, answer: "no", words: "Use the test one." },
    ]);
    const yes = await call("answer_question", {
      ...AT,
      answer: "yes",
      asked: ASKED.input,
      folder: ASKED.folder,
      words: "Carefully",
    });
    expect(yes.wrong).toBe(true);
    expect(answers()).toHaveLength(1);
  });

  it("answers nothing that's over", async () => {
    const { call, answers } = chat([]);
    expect(
      await call("answer_question", { ...AT, answer: "no" }),
    ).toMatchObject({ wrong: true, data: { type: "over" } });
    expect(answers()).toEqual([]);
  });

  it("is unknown to an agent, to a token, and to a person's connection in Claude Code", async () => {
    const { w, answers } = chat([ASKED]);
    const no = { ...AT, answer: "no" };
    for (const who of ["agent", "running", "person"] as const) {
      const r = await callTool(w, w.accounts[who].token, "answer_question", no);
      expect(at(r.body, "error", "code"), who).toBe(-32602);
    }
    const inClaudeCode = async (name: string, args: object) => {
      const r = await rpc(w, {
        token: w.accounts.connector.token,
        method: "tools/call",
        modern: true,
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/clientInfo": { name: "claude-code" },
          },
        },
      });
      return r.body;
    };
    expect(at(await inClaudeCode("answer_question", no), "error", "code")).toBe(
      -32602,
    );
    // There they read what's asked, and hear where to answer it.
    const read = await inClaudeCode("questions", { agent: "scout" });
    const text = String(at(read, "result", "content", 0, "text"));
    expect(text).toContain("rm -r build");
    expect(text).toMatch(
      /They answer it on scout's page: \S+\/agents\/mona\/scout/,
    );
    expect(text).not.toContain("They can allow it once");
    expect(at(read, "result", "structuredContent", "question", "can")).toEqual(
      [],
    );
    expect(answers()).toEqual([]);
  });
});
