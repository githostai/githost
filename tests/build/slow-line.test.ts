// scripts/slow-line.ts: what goes through is late by as much as asked, whole and in order, and goes to one host only.
import { strict as assert } from "node:assert";
import { connect, createServer, type Server, type Socket } from "node:net";
import { after, before, test } from "node:test";
import { inspect } from "node:util";
import { type SlowLine, slowLine } from "../../scripts/slow-line.ts";

let echo: Server;
let line: SlowLine;
let to = "";

before(async () => {
  // Its own way out, not this machine's.
  delete process.env["HTTPS_PROXY"];
  delete process.env["https_proxy"];
  echo = createServer((s) => s.pipe(s));
  await new Promise<void>((up) => echo.listen(0, "127.0.0.1", up));
  const at = echo.address();
  if (at === null || typeof at === "string") throw new Error("no port");
  to = `127.0.0.1:${String(at.port)}`;
  line = await slowLine(to);
});
after(() => {
  line.close();
  echo.close();
});

const ask = async (host: string): Promise<[Socket, string]> => {
  const s = connect(Number(new URL(line.server).port), "127.0.0.1");
  s.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  return [s, await heard(s, (text) => text.includes("\r\n\r\n"))];
};
const heard = (s: Socket, enough: (text: string) => boolean): Promise<string> =>
  new Promise((done) => {
    let text = "";
    const on = (piece: Buffer): void => {
      text += piece.toString();
      if (!enough(text)) return;
      s.off("data", on);
      done(text);
    };
    s.on("data", on);
  });

void test("everything is late both ways, whole and in order, however uneven", async () => {
  const [s, answer] = await ask(to);
  assert.match(answer, /^HTTP\/1\.1 200/);
  line.slow(100, 60);
  const sent = Array.from({ length: 40 }, (_, i) => `${String(i)},`);
  const from = performance.now();
  const back = heard(s, (text) => text.length >= sent.join("").length);
  for (const one of sent) {
    s.write(one);
    await new Promise((done) => setTimeout(done, 3));
  }
  assert.equal(await back, sent.join(""));
  assert.ok(performance.now() - from >= 200);
  line.slow(0);
  s.destroy();
});

void test("it goes nowhere else", async () => {
  const [s, answer] = await ask("example.com:443");
  assert.match(answer, /^HTTP\/1\.1 403/);
  s.destroy();
});

void test("a proxy's address that can't be read isn't quoted", async () => {
  process.env["HTTPS_PROXY"] = "http://me:made-up-password@:x";
  try {
    await assert.rejects(slowLine(to), (error: unknown) => {
      assert.doesNotMatch(inspect(error), /made-up-password/);
      return true;
    });
  } finally {
    delete process.env["HTTPS_PROXY"];
  }
});
