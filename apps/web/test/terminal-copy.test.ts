// What a terminal's program may copy and open (lib/terminal-copy.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { copyOf, linkOf } from "../src/lib/terminal-copy.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

void test("a program's copy is its text, whatever the selection it names", () => {
  assert.equal(
    copyOf(`c;${b64("https://claude.ai/x?a=1")}`),
    "https://claude.ai/x?a=1",
  );
  assert.equal(copyOf(`;${b64("héllo · ✓")}`), "héllo · ✓");
});

void test("a program never reads the clipboard, and what isn't text copies nothing", () => {
  for (const p of [
    "c;?",
    "c;",
    "c",
    "",
    "c;%%%",
    `c;${Buffer.from([0xff, 0xfe]).toString("base64")}`,
  ])
    assert.equal(copyOf(p), null, p);
  assert.equal(copyOf(`c;${"QUJD".repeat(250_001)}`), null);
});

void test("only a web address opens", () => {
  assert.equal(
    linkOf("https://claude.ai/oauth/authorize?z-1"),
    "https://claude.ai/oauth/authorize?z-1",
  );
  assert.equal(linkOf("http://localhost:3000"), "http://localhost:3000/");
  for (const u of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,x",
    "not a link",
  ])
    assert.equal(linkOf(u), null, u);
});
