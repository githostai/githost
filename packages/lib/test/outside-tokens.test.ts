// Other services' keys in a transcript (outside-tokens.ts). Every key here is made up, and put together as the
// test runs, so no scanner takes this file for a leak. The engine's own tests hold each format in full
// (crates/engine/src/outside.rs), from the same list.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32 } from "node:zlib";
import formats from "../../../crates/engine/outside-tokens.json" with { type: "json" };
import { findOutside, kindOf, LONGEST } from "../src/outside-tokens.ts";

const enc = new TextEncoder();
const WORD = "aB3dE5fG7hJ9kLmNpQrStUvWxYz012468CcDFH";
const body = (n: number): string =>
  Array.from({ length: n }, (_, i) => WORD[(i * 7) % WORD.length]).join("");
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** `starts` and 30 characters, with GitHub's and npm's checksum after them. */
function summed(starts: string, of = body(30)): string {
  let n = crc32(of);
  let sum = "";
  for (let i = 0; i < 6; i++) {
    sum = DIGITS.charAt(n % 62) + sum;
    n = Math.floor(n / 62);
  }
  return starts + of + sum;
}
const secrets = (text: string): string[] =>
  findOutside(enc.encode(text)).map((k) => text.slice(k.start, k.end));

void describe("other services' keys", () => {
  void it("finds a key by its start, its shape and its checksum, and answers its secret alone", () => {
    const npm = summed("npm_");
    assert.deepEqual(secrets(`\\u001b[32m${npm}\\n`), [npm.slice(4)]);
    // A checksum with zeros before it.
    for (let i = 0; i < 200; i++) {
      const key = summed("ghp_", body(27) + String(i).padStart(3, "0"));
      assert.equal(secrets(key).length, 1, key);
    }
    const aws = body(40);
    assert.deepEqual(
      secrets(`AKIAABCDEFGH234567AB\naws_secret_access_key = "${aws}"\n`),
      [aws],
    );
    const claude = `sk-ant-api03-${body(93)}AA`;
    const found = findOutside(enc.encode(`é ${claude}`))[0];
    assert.deepEqual(found, {
      type: "anthropic_api_key",
      start: 3 + 13,
      end: 3 + claude.length,
    });
    assert.ok(claude.length < LONGEST);
    assert.equal(kindOf("anthropic_api_key")?.name, "Anthropic API Key");
  });

  void it("finds both tokens of a Claude sign-in file", () => {
    const access = `${body(93)}AA`;
    const refresh = body(95);
    const file = JSON.stringify({
      claudeAiOauth: {
        accessToken: `sk-ant-oat01-${access}`,
        refreshToken: `sk-ant-ort01-${refresh}`,
      },
    });
    assert.deepEqual(secrets(file), [access, refresh]);
    // As a tool's output holds it, escaped inside another string.
    assert.deepEqual(secrets(JSON.stringify(file)), [access, refresh]);
  });

  void it("names one page for each type, where a key of it is ended", () => {
    const pages = new Map<string, string>();
    for (const { type, name, end } of formats) {
      assert.equal(pages.get(type) ?? `${name} ${end}`, `${name} ${end}`, type);
      pages.set(type, `${name} ${end}`);
    }
  });

  void it("leaves placeholders, a wrong checksum, a longer word, AWS's own example and githost's stand-ins", () => {
    const npm = summed("npm_");
    for (const text of [
      `npm_${"x".repeat(36)}`,
      npm.slice(0, -1) + (npm.endsWith("0") ? "1" : "0"),
      `${npm}Z`,
      `AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCY${"EXAMPLE"}KEY`,
      `AKIAABCDEFGH234567AB ${"0123456789abcdef".repeat(3).slice(0, 40)}`,
      `sk-ant-api03-githostStandIn${body(79)}AA`,
      `hf_${"loadModelFromCheckpointWithRetries"}`,
      `ghp_${body(43)}.1.101`,
    ])
      assert.deepEqual(secrets(text), [], text);
  });
});
