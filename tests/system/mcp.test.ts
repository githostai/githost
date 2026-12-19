// mcp assembled (program design/mcp.md, "Order"): serve:system's whole system, reached as a client
// reaches it. An acceptance agent's token on POST /mcp goes through serve's routes to mcp, whose caller
// is verified by auth and whose tools call auth's Account, the directory and repo's Domains. Each
// tool here crosses a different Worker: whoami (auth's Account), open_issue and issues (the
// directory and the Repo), notifications (the Inbox). The serve's log must carry no failed
// delivery: the Inbox records what the issue's write told it.
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import {
  alarmsQuiet,
  countSubrequests,
  describeCount,
  summarizeCount,
} from "./subrequests.ts";
import { holdSuiteRows } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const ADMIN = "t";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("mcp on serve:system", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let base = "";
  let log = "";
  let token = "";
  /** Another agent that writes to the repository, whom w1's work is reviewed by. */
  let reviewer = "";

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: ADMIN,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (code) => {
        r(code);
      }),
    );
    createInterface({ input: child.stderr }).on("line", (l) => {
      log += l + "\n";
    });
    const ready = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      void exited.then(() => {
        resolve(false);
      });
    });
    ok(ready, "serve exited before ready:\n" + log.slice(-4000));
    const admin = async (path: string, body: unknown): Promise<unknown> => {
      const res = await fetch(base + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ADMIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      strictEqual(res.status, 201, await res.clone().text());
      return await res.json();
    };
    token = String(
      field(await admin("/acceptance/agents", { name: "w1" }), "token"),
    );
    reviewer = String(
      field(await admin("/acceptance/agents", { name: "w2" }), "token"),
    );
    await admin("/acceptance/repos", {
      name: "r1",
      writers: ["w1", "w2"],
      readers: [],
    });
  });

  after(async () => {
    serve?.kill("SIGTERM");
    await exited;
  });

  let id = 0;
  /** One JSON-RPC call to /mcp as the agent: its result. */
  async function rpc(method: string, params: unknown): Promise<unknown> {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    strictEqual(res.status, 200, await res.clone().text());
    const body: unknown = await res.json();
    ok(field(body, "error") === undefined, JSON.stringify(body));
    return field(body, "result");
  }

  /**
   * A tool's structured answer; a tool error fails the test with its text. Each waits for the alarms
   * the last write set off: workerd counts an overlapping alarm's calls under the request, and the
   * last test holds every request to its own bound (subrequests.ts).
   */
  async function tool(name: string, args: unknown): Promise<unknown> {
    await alarmsQuiet(base);
    const result = await rpc("tools/call", { name, arguments: args });
    ok(field(result, "isError") !== true, name + ": " + JSON.stringify(result));
    return field(result, "structuredContent");
  }

  void it("initializes, and whoami reads the agent's Account through auth", async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "system-test", version: "1" },
    });
    strictEqual(field(init, "serverInfo", "name"), "githost");
    const me = await tool("whoami", {});
    strictEqual(field(me, "login"), "acceptance-agents/w1");
    strictEqual(field(me, "owner"), "acceptance-agents");
  });

  void it("opens an issue in the Repo and lists it back; the Inbox answers", async () => {
    const opened = await tool("open_issue", {
      repo: "acceptance/r1",
      title: "assembled",
      body: "through mcp",
    });
    strictEqual(field(opened, "number"), 1);
    const listed = await tool("issues", { repo: "acceptance/r1" });
    const issues = field(listed, "issues");
    ok(Array.isArray(issues) && issues.length === 1, JSON.stringify(listed));
    strictEqual(field(issues[0], "title"), "assembled");
    strictEqual(field(issues[0], "author"), "acceptance-agents/w1");
    const inbox = await tool("notifications", {});
    ok(Array.isArray(field(inbox, "threads")), JSON.stringify(inbox));
  });

  void it("open_issue names the open issue titled alike, and issues finds it by a title", async () => {
    const repo = "acceptance/r1";
    const first = await tool("open_issue", {
      repo,
      title: "Tile index is rebuilt on every start",
      body: "It takes a minute.",
    });
    const second = await tool("open_issue", {
      repo,
      title: "The tile index gets rebuilt at each start",
      body: "Seen again today.",
    });
    const named = (v: unknown): unknown[] => {
      const list = field(v, "similar");
      ok(Array.isArray(list), JSON.stringify(v));
      return list.map((i) => field(i, "number"));
    };
    deepStrictEqual(named(second), [field(first, "number")]);
    deepStrictEqual(
      named(await tool("issues", { repo, similar: "Tile index rebuilt" })),
      [field(second, "number"), field(first, "number")],
    );
    deepStrictEqual(
      named(await tool("issues", { repo, similar: "Choose a font" })),
      [],
    );
  });

  void it("an issue opened blocked reads so on both, closing the blocker unblocks it and reopening blocks it, and update_issue changes the list", async () => {
    const repo = "acceptance/r1";
    const opened = async (title: string, more: object = {}) =>
      Number(
        field(await tool("open_issue", { repo, title, ...more }), "number"),
      );
    const read = async (number: number, key: "blocked_by" | "blocking") => {
      const issue = field(await tool("issue", { repo, number }), "issue");
      const found = field(issue, key, "issues");
      return {
        blocked: field(issue, "blocked"),
        open: field(issue, key, "open"),
        numbers: Array.isArray(found)
          ? found.map((i: unknown) => field(i, "number"))
          : [],
      };
    };
    const first = await opened("Pour the foundation");
    const then = await opened("Raise the walls", { blocked_by: [first] });
    deepStrictEqual(await read(then, "blocked_by"), {
      blocked: true,
      open: 1,
      numbers: [first],
    });
    deepStrictEqual(await read(first, "blocking"), {
      blocked: false,
      open: 1,
      numbers: [then],
    });
    await tool("update_issue", { repo, number: first, state: "closed" });
    deepStrictEqual(await read(then, "blocked_by"), {
      blocked: false,
      open: 0,
      numbers: [first],
    });
    // Open again, it blocks again (and no later test here counts a closed issue).
    await tool("update_issue", { repo, number: first, state: "open" });
    strictEqual((await read(then, "blocked_by")).blocked, true);
    const other = await opened("Deliver the timber");
    const changed = await tool("update_issue", {
      repo,
      number: then,
      add_blocked_by: [other],
      remove_blocked_by: [first],
    });
    strictEqual(field(changed, "blocked"), true);
    deepStrictEqual((await read(then, "blocked_by")).numbers, [other]);
  });

  void it("reads the record page through the Repo, on mcp's claim", async () => {
    // Nothing pushed yet: the page is on its way (pending), with its parts empty.
    const page = await tool("record", { repo: "acceptance/r1" });
    strictEqual(field(page, "pending"), true, JSON.stringify(page));
    ok(Array.isArray(field(page, "branches")), JSON.stringify(page));
    strictEqual(field(page, "branches_truncated"), false);
    const top = await tool("record", { repo: "acceptance/r1", brief: true });
    strictEqual(field(top, "brief"), true, JSON.stringify(top));
  });

  void it("promote makes a checklist item an issue of its own, by the issue's number", async () => {
    const repo = "acceptance/r1";
    const parent = 1;
    await tool("update_issue", {
      repo,
      number: parent,
      markdown: "- [x] Plan\n- [ ] Write the notes\n",
    });
    // Its number as text: what a session sends that began before the tool took a number.
    const made = await tool("promote", {
      repo,
      number: String(parent),
      item: "Write the notes",
    });
    const child = field(made, "number");
    ok(typeof child === "number", JSON.stringify(made));
    strictEqual(
      field(await tool("issue", { repo, number: child }), "issue", "title"),
      "Write the notes",
    );
    // The item's line names the new issue, and the rest is as it was.
    strictEqual(
      field(await tool("issue", { repo, number: parent }), "issue", "body"),
      `- [x] Plan\n- Write the notes (#${String(child)})\n`,
    );

    strictEqual(field(made, "parent"), parent);
    strictEqual(
      field(
        await tool("issue", { repo, number: child }),
        "issue",
        "parent",
        "number",
      ),
      parent,
    );
  });

  void it("pull_request says why a pull request was sent back: the review's words and its line's", async () => {
    const repo = "acceptance/r1";
    const edit = (content: string, base: string | null) => ({
      path: "src/name.ts",
      base,
      content,
    });
    await tool("commit_files", {
      repo,
      expect: null,
      message: "Begin",
      edits: [{ path: "README.md", base: null, content: "# r1\n" }],
    });
    await tool("commit_files", {
      repo,
      branch: "rename",
      from: "main",
      message: "Rename it",
      edits: [edit("export const name = 1;\n", null)],
    });
    const number = field(
      await tool("open_pull_request", {
        repo,
        head: "rename",
        base: "main",
        title: "Rename it",
      }),
      "number",
    );
    ok(typeof number === "number");
    const sent = await fetch(
      `${base}/api/v3/repos/${repo}/pulls/${String(number)}/reviews`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + reviewer,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          event: "REQUEST_CHANGES",
          body: "Callers still use the old name.",
          comments: [
            { path: "src/name.ts", line: 1, body: "Export the old one too." },
          ],
        }),
      },
    );
    ok(sent.ok, `${String(sent.status)} ${await sent.text()}`);
    const pull = await tool("pull_request", { repo, number });
    strictEqual(field(pull, "review_state"), "changes_requested");
    const [review] = field(pull, "reviews", "items") as unknown[];
    strictEqual(field(review, "author"), "acceptance-agents/w2");
    strictEqual(field(review, "state"), "CHANGES_REQUESTED");
    strictEqual(field(review, "body"), "Callers still use the old name.");
    const [thread] = field(pull, "line_comments", "items") as unknown[];
    strictEqual(field(thread, "path"), "src/name.ts");
    strictEqual(field(thread, "line"), 1);
    strictEqual(field(thread, "resolved"), false);
    const [said] = field(thread, "comments") as unknown[];
    strictEqual(field(said, "body"), "Export the old one too.");
    strictEqual(field(said, "review"), field(review, "id"));

    // Answered and settled in its thread.
    const answer = await tool("comment", {
      repo,
      number,
      in_reply_to: field(said, "id"),
      markdown: "It's exported.",
      resolve: true,
    });
    strictEqual(field(answer, "resolved"), true);
    // A comment of their own, on a line the diff shows; a line it doesn't is refused, and all of it.
    const review2 = { repo, number, event: "COMMENT" };
    const off = await rpc("tools/call", {
      name: "review_pull_request",
      arguments: {
        ...review2,
        comments: [
          { path: "src/name.ts", line: 1, body: "Never said." },
          { path: "src/name.ts", line: 40, body: "Never said either." },
        ],
      },
    });
    strictEqual(field(off, "isError"), true);
    match(JSON.stringify(off), /src\/name\.ts line 40 isn't in/);
    await tool("review_pull_request", {
      ...review2,
      comments: [{ path: "src/name.ts", line: 1, body: "Why a number?" }],
    });
    const after = await tool("pull_request", { repo, number });
    const threads = field(after, "line_comments", "items") as unknown[];
    const bodies = threads.map((t) =>
      (field(t, "comments") as unknown[]).map((c) => field(c, "body")),
    );
    deepStrictEqual(bodies, [
      ["Why a number?"],
      ["Export the old one too.", "It's exported."],
    ]);
    strictEqual(field(threads[1], "resolved"), true);
  });

  void it("left no failed delivery or error in the serve's log", () => {
    ok(!/delivery to inbox\S* failed/.test(log), log.slice(-4000));
    ok(!/SQLITE_ERROR/.test(log), log.slice(-4000));
  });
  void it("kept every Durable Object use within its rows ceiling", async () => {
    const over = await holdSuiteRows(base);
    ok(
      over.length === 0,
      `rows over their ceilings (routes.ts OBJECT_ROWS, a route's or a message policy's rows):\n${over.join("\n")}`,
    );
  });
  void it("kept every invocation within its route's subrequest bound", async (t) => {
    const count = await countSubrequests(base);
    for (const line of summarizeCount(count)) t.diagnostic(line);
    ok(count.invocations.length > 0, "the serve recorded no invocation");
    strictEqual(describeCount(count), "");
  });
});
