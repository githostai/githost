import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { Checked } from "./live-check.ts";
import { checkSealed, checkSignedIn, askSignIn } from "./sign-in.ts";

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

/** Asks over `answers` on a clock that moves only when it waits. */
async function ask(forMs: number, ...answers: Checked[]) {
  let clock = 0;
  let asked = 0;
  const failing = await askSignIn(
    {
      probe: () => {
        asked += 1;
        return Promise.resolve(answers.shift() ?? pass);
      },
      say: () => undefined,
      now: () => clock,
      wait: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    },
    { forMs, everyMs: 10 },
  );
  return { failing: failing?.detail, asked };
}

void test("a spent request limit counts neither way, so it can't fail a deploy", async () => {
  const limited: Checked = {
    name: "GET /api/v3/user",
    ok: false,
    detail: "HTTP 429: slow down",
  };
  assert.deepEqual(await ask(0, limited, fail, limited, pass), {
    failing: undefined,
    asked: 4,
  });
  assert.deepEqual(await ask(0, fail, limited, fail), {
    failing: fail.detail,
    asked: 3,
  });
  assert.deepEqual(await ask(0, ...Array.from({ length: 20 }, () => limited)), {
    failing: undefined,
    asked: 8,
  });
});

void test("December 17's fault, every token answered 404, still fails it", async () => {
  const gone: Checked = {
    name: "GET /api/v3/user",
    ok: false,
    detail: 'HTTP 404: {"message":"Not Found"}',
  };
  assert.equal((await ask(0, gone, gone)).failing, gone.detail);
});

void test("a pass right after an upload is enough", async () => {
  assert.deepEqual(await ask(0, pass), { failing: undefined, asked: 1 });
});

void test("one failure is asked again, and a pass then holds", async () => {
  assert.deepEqual(await ask(0, fail, pass), {
    failing: undefined,
    asked: 2,
  });
});

void test("two failures in a row fail it", async () => {
  assert.deepEqual(await ask(0, fail, fail), {
    failing: "HTTP 401",
    asked: 2,
  });
});

void test("through the changeover it keeps asking, and a late pair of failures fails it", async () => {
  assert.deepEqual(await ask(100, pass, pass, pass, fail, fail), {
    failing: "HTTP 401",
    asked: 5,
  });
});

void test("failures that never come two in a row hold through the window", async () => {
  assert.deepEqual(await ask(40, fail, pass, fail, pass, pass), {
    failing: undefined,
    asked: 5,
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
