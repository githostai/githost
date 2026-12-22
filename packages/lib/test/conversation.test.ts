// What githost keeps of a transcript (src/conversation.ts), at the length it came in. That its rule is the
// plugin's is held by plugins/githost/test/transcript.test.ts, which has a session's lines of every kind.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keepConversation } from "../src/conversation.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const keep = (text: string, midLine = false): string => {
  const bytes = encode(text);
  const out = keepConversation(bytes, midLine);
  assert.equal(out.length, bytes.length);
  return new TextDecoder().decode(out);
};
const line = (o: object): string => JSON.stringify(o) + "\n";
const said = (text: string, more: object = {}): string =>
  line({
    type: "assistant",
    ...more,
    message: { content: [{ type: "text", text }] },
  });
const blank = (l: string): string => " ".repeat(encode(l).length - 1) + "\n";

void describe("the conversation in a transcript, kept in place", () => {
  void it("keeps a line that's all conversation as it is, and none of one that isn't", () => {
    const other = line({ type: "a-later-type", text: "é" });
    assert.equal(
      keep(said("é→") + other + "not JSON\n\n[1]\n" + said("two")),
      said("é→") + blank(other) + "        \n\n   \n" + said("two"),
    );
  });

  void it("takes out what isn't shown, and spaces fill the line", () => {
    const was = said("one", { requestId: "gone" });
    const out = keep(was);
    assert.equal(out.trimEnd() + "\n", said("one"));
    assert.equal(out.at(-1), "\n");
  });

  void it("stars an address out, byte for byte, and stays JSON", () => {
    assert.equal(
      keep(said("a\nadé@example.com, git@example.com")),
      said("a\n" + "*".repeat(16) + ", git@example.com"),
    );
  });

  void it("keeps nothing of a line either end cuts", () => {
    const l = said("cut");
    const rest = l.slice(9);
    assert.equal(
      keep(rest + l + l.slice(0, 9), true),
      blank(rest) + l + "         ",
    );
    assert.equal(keep(l.slice(3, 9), true), "      ");
    // One that would be read as whole is cut all the same.
    assert.equal(keep(l + l, true), blank(l) + l);
  });

  void it("keeps the shortest line there is of each kind of words", () => {
    const user = (content: unknown): string =>
      line({ type: "user", timestamp: "t", message: { content } });
    for (const short of [
      user("hi"),
      user([{ type: "text", text: "hi" }]),
      user([{ type: "tool_result", tool_use_id: "t", content: "hi" }]),
      said("hi"),
    ])
      assert.equal(keep(short), short);
    const hook = line({
      type: "user",
      isMeta: true,
      hookText: true,
      message: { content: "githost: go on" },
    });
    assert.equal(keep(hook), hook);
    const role = line({
      type: "user",
      message: { role: "user", content: "hi" },
    });
    assert.equal(
      keep(role).trimEnd(),
      line({ type: "user", message: { content: "hi" } }).trimEnd(),
    );
  });

  void it("keeps nothing of a line that would be longer written out again", () => {
    // Both marks are closed, which the text wasn't, in a line with nothing else to take out.
    const l = line({
      type: "user",
      message: { content: [{ type: "text", text: "a <bash-stdout>" }] },
    });
    assert.equal(keep(l), blank(l));
  });

  void it("keeps githost's own lines and what its hooks say, and no other hook's", () => {
    for (const own of [
      { type: "githost", kept: "before-yes" },
      { type: "githost", late: "from", kept: 12 },
      { type: "githost", late: "to" },
      { type: "githost", note: "a line too long to send" },
      { type: "githost", back: "2026-12-21T22:55:00.000Z" },
    ])
      assert.equal(keep(line(own)), line(own));
    const hook = (text: string): string =>
      line({
        type: "user",
        isMeta: true,
        hookText: true,
        message: { content: [{ type: "text", text }] },
      });
    const ours = hook("Stop hook feedback:\ngithost: keep going.");
    const theirs = hook("Stop hook feedback:\nlint: 2 warnings");
    assert.equal(keep(ours + theirs), ours + blank(theirs));
  });

  void it("does the same to what it's done", () => {
    const text =
      said("one", { x: 1 }) + line({ type: "mode" }) + said("a@b.example");
    assert.equal(keep(keep(text)), keep(text));
  });
});
