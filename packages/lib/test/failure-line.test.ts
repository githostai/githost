// failureLine and errorText (src/failure-line.ts): what a log says of an error, and what it must never say.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorText, failureLine } from "../src/failure-line.ts";
import { HttpError } from "../src/http-error.ts";

/** What JSON.parse throws for `text`. */
function parsing(text: string): unknown {
  try {
    JSON.parse(text);
  } catch (e) {
    return e;
  }
  return assert.fail("it parsed");
}

/** Made up here, in the shapes real ones have, and joined so no scan takes this file for a leak. */
const KEYS = [
  ["ghp", "R7mQ2xK9vT4bN8wL3cH6yJ1dF5gS0aZpXeUi"].join("_"),
  ["sk", "ant", "api03", "h7Kd-93hfKq_20sLx-PqW81zmVb"].join("-"),
  ["AKIA", "Q3EGT7RZ5WNMKL2A"].join(""),
  "wJalrXUtnFEMI/K7MDENG/bPxRfiCYzz81kd",
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
];

void describe("errorText", () => {
  void it("names an error's kind and message, and its causes", () => {
    const inner = new TypeError("bad binding");
    assert.equal(
      errorText(new Error("issue #349's update failed", { cause: inner })),
      "Error: issue #349's update failed; cause: TypeError: bad binding",
    );
  });

  void it("says an empty message is empty, and an HttpError's status and type", () => {
    assert.equal(errorText(new Error("")), "Error: (no message)");
    assert.equal(
      errorText(
        new HttpError({ status: 500, type: "decision-lost", message: "" }),
      ),
      "HttpError 500 decision-lost: (no message)",
    );
  });

  void it("says what kind of thing was thrown when it isn't an Error, never its values", () => {
    assert.equal(
      errorText({ code: 7, body: "private" }),
      "(an object, not an Error) {code, body}",
    );
    assert.equal(errorText("lost"), "(a string, not an Error) lost");
    assert.equal(errorText(undefined), "(undefined, not an Error)");
    assert.equal(errorText(null), "(null, not an Error)");
  });

  void it("keeps the reasons githost and the runtime give", () => {
    for (const words of [
      "Network connection lost.",
      "D1_ERROR: UNIQUE constraint failed: accounts.login: SQLITE_CONSTRAINT",
      "Cannot read properties of undefined (reading 'full_name')",
      "engine: compare didn't answer within 30 s; try again shortly",
      "short pack repos/r12/packs/7.pack: 512 of 1024 bytes",
      "the agent's account couldn't be told, and its owner's wasn't asked",
      "GET https://repo/code/log",
      "internal error; reference = 3l2pgmpbj5t4fumj1l3ca8dt",
    ])
      assert.equal(errorText(new Error(words)), "Error: " + words);
  });

  void it("leaves out what an error quotes, even where the quoted text holds quotes", () => {
    const said = errorText(parsing('{"password": hunter2, "b": "c"}'));
    assert.match(said, /^SyntaxError: Unexpected token/);
    assert.doesNotMatch(said, /hunter2|password/);
    for (const [words, shown] of [
      ['fts5: syntax error near "my diary"', 'fts5: syntax error near "…"'],
      ["No such customer: 'my diary'", "No such customer: '…'"],
      [
        "unknown variant `my diary`, expected one",
        "unknown variant `…`, expected one",
      ],
      ['cut off inside "my diary', 'cut off inside "…"'],
      ["bad value 'my dear diary", "bad value '…'"],
      [`bad value '${"my dear diary ".repeat(200)}'`, "bad value '…'"],
      ["invalid password 'hunter2'", "invalid password '…'"],
      ["no label ‘my diary\u2019 here", "no label ‘…\u2019 here"],
    ] as const)
      assert.equal(errorText(new Error(words)), "Error: " + shown);
  });

  void it("keeps the first line alone: a parser prints the file under it", () => {
    assert.equal(
      errorText(new Error("bad indentation at line 2:\n\n  my: diary\n  ^")),
      "Error: bad indentation at line 2:",
    );
  });

  void it("cuts an address to what can't hold a key", () => {
    for (const [words, shown] of [
      [
        "can't reach https://me:hunter2@example.com/a/b?sig=1",
        "can't reach https://example.com/…",
      ],
      [
        "GET https://repo/search?q=my+diary failed",
        "GET https://repo/search failed",
      ],
      [
        "POST https://[2606:4700::1]/services/hunter2",
        "POST https://[2606:4700::1]/…",
      ],
      ["POST http://hooks:8080/hunter2", "POST http://hooks:8080/…"],
      ["GET /search?q=my+diary failed", "GET /search?… failed"],
      ["no account for mona@example.com here", "no account for … here"],
    ] as const)
      assert.equal(errorText(new Error(words)), "Error: " + shown);
  });

  void it("never says a key, in the message, a cause or a thrown string", () => {
    for (const key of KEYS)
      for (const words of [
        `refused ${key} here`,
        `refused (${key})`,
        `Authorization: Bearer ${key}`,
        `the header x-api-key: ${key}`,
        `token=${key}`,
      ])
        for (const thrown of [
          new Error(words),
          new Error("outer", { cause: new Error(words) }),
          words,
        ]) {
          const said = failureLine("asking", thrown);
          for (let i = 0; i + 12 <= key.length; i++)
            assert.ok(!said.includes(key.slice(i, i + 12)), said);
        }
    assert.equal(
      errorText(new Error("password: hunter2")),
      "Error: password=…",
    );
  });

  void it("leaves out the rest of a line after a header that signs somebody in", () => {
    for (const words of [
      "Authorization: token hunter2abc",
      "set-cookie: a=1; session=hunter2abc",
      "refused ghp_" + "abcdefghijKLMNOPQRstuvwxyz",
    ])
      assert.doesNotMatch(errorText(new Error(words)), /hunter2|KLMNOP/);
  });

  void it("says each of several failures at once", () => {
    assert.equal(
      errorText(new AggregateError([new Error("one lost"), "two"], "all")),
      "AggregateError: all; one: Error: one lost; one: (a string, not an Error) two",
    );
  });

  void it("never throws, whatever it's given", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const message of [undefined, 7, null]) {
      const odd = new Error("x");
      Object.defineProperty(odd, "message", { value: message });
      assert.equal(errorText(odd), "(an error that couldn't be read)");
      assert.equal(
        failureLine("asking", odd),
        "asking: (an error that couldn't be read)",
      );
    }
    assert.equal(errorText(proxy), "(an error that couldn't be read)");
  });

  void it("is quick, however odd the words", () => {
    const began = performance.now();
    for (const bit of [
      "key",
      "token-",
      "a.",
      "://",
      "@",
      "'",
      "/?",
      "=",
      " '",
      "(' ",
    ])
      errorText(new Error(bit.repeat(4000)));
    assert.ok(performance.now() - began < 1000);
  });

  void it("shortens a commit's id and a UUID, and words without end", () => {
    assert.equal(
      errorText(new Error("no 0b9f6c1e-1111-4222-8333-444455556666 here")),
      "Error: no 0b9f6c1e… here",
    );
    assert.equal(
      errorText(new Error(`no commit ${"0123456789".repeat(4)}`)),
      "Error: no commit 0123456789…",
    );
    assert.ok(errorText(new Error("so on ".repeat(9999))).length < 420);
  });
});

void describe("failureLine", () => {
  void it("is one string: what was being done, the reason, then where", () => {
    const line = failureLine("git: a push failed (r1)", new Error("no room"));
    assert.match(
      line,
      /^git: a push failed \(r1\): Error: no room\n\s+at .*failure-line\.test/,
    );
    assert.equal(line.split("no room").length, 2);
  });

  void it("takes none of the message for a frame", () => {
    const line = failureLine(
      "reading",
      new Error("bad file:\n    at my (diary:1)\n    at end (x:2)"),
    );
    assert.doesNotMatch(line, /diary/);
  });
});
