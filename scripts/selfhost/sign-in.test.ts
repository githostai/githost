import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
  askSignIn,
  checkSealed,
  checkSignedIn,
  pickRepo,
  toolAnswer,
  type Checked,
  type SealedPorts,
  type ToolAnswer,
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

/** Ports that answer `tools` by name and `git` by repository URL, and say what was asked. */
function ports(
  tools: (name: string, args: Record<string, unknown>) => ToolAnswer,
  git: (url: string) => boolean = () => true,
) {
  const asked: string[] = [];
  const sealed: SealedPorts = {
    tool: (_h, _t, name, args) => {
      asked.push([name, args["repo"]].filter(Boolean).join(" "));
      return Promise.resolve(tools(name, args));
    },
    lsRemote: (url) => {
      asked.push(`git ${url}`);
      return Promise.resolve({ ok: git(url), detail: git(url) ? "" : "401" });
    },
  };
  return { asked, sealed };
}
const yes: ToolAnswer = { ok: true, text: "{}" };
const listing = (...names: string[]): ToolAnswer => ({
  ok: true,
  text: JSON.stringify({
    repositories: names.map((full_name) => ({ full_name })),
  }),
});

void describe("pickRepo", () => {
  void it("takes the token's first repository that reads both ways", async () => {
    const p = ports(
      (name, args) =>
        name === "repos"
          ? listing("ada/empty", "ada/nogit", "ada/code", "ada/later")
          : args["repo"] === "ada/empty"
            ? { ok: false, detail: "404" }
            : yes,
      (url) => !url.endsWith("/nogit"),
    );
    assert.deepEqual(await pickRepo("h", "t", p.sealed), { repo: "ada/code" });
    assert.ok(!p.asked.includes("list_tree ada/later"));
  });
  void it("says why there's none, rather than failing", async () => {
    const none = ports(() => listing());
    assert.deepEqual(await pickRepo("h", "t", none.sealed), {
      why: "the account has no repository",
    });
    const refused = ports((name) =>
      name === "repos" ? listing("ada/empty") : { ok: false, detail: "404" },
    );
    assert.deepEqual(await pickRepo("h", "t", refused.sealed), {
      why: "MCP list_tree ada/empty: 404",
    });
    const unlisted = ports(() => ({ ok: false, detail: "HTTP 500" }));
    assert.deepEqual(await pickRepo("h", "t", unlisted.sealed), {
      why: "MCP repos: HTTP 500",
    });
  });
});

void describe("checkSealed", () => {
  void it("names the first sealed call refused", async () => {
    const read = ports((name) =>
      name === "list_tree"
        ? { ok: false, detail: "The seal's signature doesn't verify" }
        : yes,
    );
    const refusedRead = await checkSealed("h", "t", "ada/code", read.sealed);
    assert.deepEqual(
      [refusedRead.ok, refusedRead.name],
      [false, "MCP list_tree ada/code"],
    );
    const git = ports(
      () => yes,
      () => false,
    );
    const refusedGit = await checkSealed("h", "t", "ada/code", git.sealed);
    assert.deepEqual(
      [refusedGit.ok, refusedGit.name],
      [false, "git ls-remote ada/code"],
    );
  });
  void it("with no repository to read, asks whoami alone", async () => {
    const p = ports(() => yes);
    assert.equal((await checkSealed("h", "t", undefined, p.sealed)).ok, true);
    assert.deepEqual(p.asked, ["whoami"]);
  });
});

void describe("checkSignedIn", () => {
  const ok = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: true, detail: "" });
  const bad = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: false, detail: "HTTP 401" });
  void it("asks the sealed call only once sign-in answers", async () => {
    const asked: string[] = [];
    const c = await checkSignedIn("h", "t", "ada/code", {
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
    const c = await checkSignedIn("h", "t", "ada/code", {
      user: () => ok("GET /api/v3/user"),
      sealed: () => bad("MCP whoami"),
    });
    assert.deepEqual([c.name, c.ok], ["MCP whoami", false]);
  });
});
