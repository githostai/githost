import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
  askSignIn,
  checkSealed,
  checkSignedIn,
  toolAnswer,
  type Checked,
} from "./sign-in.ts";

const pass: Checked = {
  name: "GET /api/v3/user",
  ok: true,
  detail: "200, signed in as githost/live-ops",
};
const fail: Checked = {
  name: "GET /api/v3/user",
  ok: false,
  detail: "HTTP 401",
};

/** Asks over `answers`, waiting for nothing. */
async function ask(...answers: Checked[]) {
  let asked = 0;
  const failing = await askSignIn({
    probe: () => {
      asked += 1;
      return Promise.resolve(answers.shift() ?? pass);
    },
    say: () => undefined,
    wait: () => Promise.resolve(),
  });
  return { failing: failing?.detail, asked };
}

void test("a pass is enough, and a failure is asked once more", async () => {
  assert.deepEqual(await ask(pass), { failing: undefined, asked: 1 });
  assert.deepEqual(await ask(fail, pass), { failing: undefined, asked: 2 });
  assert.deepEqual(await ask(fail, fail), { failing: "HTTP 401", asked: 2 });
});

void test("a spent request limit doesn't fail a deploy; December 17's 404 to every token does", async () => {
  const limited = { ...fail, detail: "HTTP 429: slow down" };
  const gone = { ...fail, detail: 'HTTP 404: {"message":"Not Found"}' };
  assert.equal((await ask(limited, limited)).failing, undefined);
  assert.equal((await ask(gone, gone)).failing, gone.detail);
});

const rpc = (result: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result });

void describe("toolAnswer", () => {
  void it("takes a tool's text", () => {
    assert.deepEqual(
      toolAnswer(200, rpc({ content: [{ type: "text", text: "hi" }] })),
      { ok: true, text: "hi" },
    );
  });
  void it("refuses a tool's error, an RPC error and an HTTP failure", () => {
    const tool = toolAnswer(
      200,
      rpc({ isError: true, content: [{ type: "text", text: "403 no" }] }),
    );
    assert.deepEqual(tool, { ok: false, detail: "403 no" });
    const error = toolAnswer(
      200,
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1 } }),
    );
    assert.equal(error.ok, false);
    const http = toolAnswer(500, "internal error.");
    assert.deepEqual(http, { ok: false, detail: "HTTP 500: internal error." });
  });
});

void describe("checkSealed", () => {
  void it("names the first sealed call refused", async () => {
    const refusedRead = await checkSealed("h", "t", {
      tool: (_h, _t, name) =>
        Promise.resolve(
          name === "read_file"
            ? { ok: false, detail: "The seal's signature doesn't verify" }
            : { ok: true, text: "{}" },
        ),
      lsRemote: () => Promise.resolve({ ok: true, detail: "" }),
    });
    assert.deepEqual(
      [refusedRead.ok, refusedRead.name],
      [false, "MCP read_file githost/program"],
    );
    const refusedGit = await checkSealed("h", "t", {
      tool: () => Promise.resolve({ ok: true, text: "{}" }),
      lsRemote: () => Promise.resolve({ ok: false, detail: "401" }),
    });
    assert.deepEqual(
      [refusedGit.ok, refusedGit.name],
      [false, "git ls-remote githost/program"],
    );
  });
});

void describe("checkSignedIn", () => {
  const ok = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: true, detail: "" });
  const bad = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: false, detail: "HTTP 401" });
  void it("asks the sealed call only once sign-in answers", async () => {
    const asked: string[] = [];
    const c = await checkSignedIn("h", "t", {
      user: () => {
        asked.push("user");
        return bad("GET /api/v3/user");
      },
      sealed: () => {
        asked.push("sealed");
        return ok("MCP whoami");
      },
    });
    assert.deepEqual(asked, ["user"]);
    assert.equal(c.name, "GET /api/v3/user");
  });
  void it("fails on a refused seal when sign-in holds", async () => {
    const c = await checkSignedIn("h", "t", {
      user: () => ok("GET /api/v3/user"),
      sealed: () => bad("MCP whoami"),
    });
    assert.deepEqual([c.name, c.ok], ["MCP whoami", false]);
  });
});
