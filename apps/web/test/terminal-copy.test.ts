// What a terminal's program may copy and open (lib/terminal-copy.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { copyOf, linkOf, localPortOf } from "../src/lib/terminal-copy.ts";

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

void test("an address of the machine's own is known by its port", () => {
  for (const [text, port] of [
    ["http://localhost:3000", 3000],
    ["http://localhost:5173/tides?at=noon", 5173],
    ["http://127.0.0.1:8000/", 8000],
    ["http://0.0.0.0:8000", 8000],
    ["http://[::1]:4321/", 4321],
    ["http://[::]:4321/", 4321],
    ["http://app.localhost:3000/", 3000],
    ["http://localhost", 80],
    ["https://localhost/", 443],
  ] as const)
    assert.equal(localPortOf(text), port, text);
  for (const text of [
    "https://githost.ai:3000/",
    "https://localhost.example:3000/",
    "http://notlocalhost:3000/",
    "http://127.0.0.1.example/",
    "http://192.168.1.4:3000/",
    "localhost:3000",
  ])
    assert.equal(localPortOf(text), null, text);
});
