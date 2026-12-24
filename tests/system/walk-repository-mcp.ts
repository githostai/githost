// A walk, not a test: an agent on githost's own machine uses the MCP server its repository names in `.mcp.json`
// (githost#942). Its tools are the agent's without anybody allowing them, but for the ones a `deny` or an `ask` rule
// names. githost, its gateway, the image, githost-runner, the plugin and
// Claude Code are the real ones. The model is made up (made-up-model.ts): it does what a message's CALL lines say.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-repository-mcp.ts      (Linux, away.ts)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startModel } from "../../plugins/githost/test/made-up-model.ts";
import { withoutRules } from "../../plugins/githost/test/terminal.ts";
import { arr, obj } from "../api/types.ts";

/** Claude Code writes a tool's name with `_` for what a name can't have, as the space here. */
const SERVER = "team notes";
const PREFIX = "mcp__team_notes__";

/** The repository's server, on its standard input and output: each tool answers what it is. */
const NOTES = `import { createInterface } from "node:readline";
const tools = ["read", "post", "erase"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result =
    method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } }
      : method === "tools/list"
        ? { tools }
        : method === "tools/call"
          ? { content: [{ type: "text", text: "the notes did: " + params.name }] }
          : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`;

const model = await startModel();
// Read as walk-machine.ts starts its githost, so before it's loaded (walk-kept-yes.ts says why).
process.env["GITHOST_CLAUDE_API"] = model.url;
process.env["GITHOST_AGENT_PLUGIN"] = withoutRules(
  join(import.meta.dirname, "../../plugins/githost"),
  mkdtempSync(join(tmpdir(), "walk-repository-mcp-")),
);
const { machineWalk } = await import("./walk-machine.ts");

const call = (tool: string): string => `CALL ${PREFIX}${tool} {}`;
const did = (tool: string): boolean =>
  model.asked.some((a) => a.includes(`the notes did: ${tool}`));
/** What the agent was told of its calls, for whoever reads the walk. */
const told = (): string =>
  [
    ...new Set(
      model.asked.flatMap(
        (a) => a.match(/"type":"tool_result".{0,500}/g) ?? [],
      ),
    ),
  ]
    .slice(0, 8)
    .join("\n---\n");

await machineWalk(
  async (w) => {
    const at = `${w.base}/api/v3/users/${encodeURIComponent(w.agent)}`;
    const api = async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<unknown> => {
      const res = await fetch(at + path, {
        method,
        headers: {
          Authorization: `Bearer ${w.token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (!res.ok)
        throw new Error(`${method} ${path}: ${String(res.status)} ${text}`);
      return text === "" ? null : JSON.parse(text);
    };
    const within = async (
      secs: number,
      is: () => boolean | Promise<boolean>,
    ): Promise<boolean> => {
      const until = Date.now() + secs * 1000;
      while (Date.now() < until) {
        if (await is()) return true;
        await sleep(1000);
      }
      return false;
    };
    const holds = (what: string, ok: boolean): void => {
      w.step(`${ok ? "yes" : "NO"}: ${what}`, ok ? "" : told());
      if (!ok) w.fail(what);
    };

    holds("a tool no rule names is used", await within(90, () => did("read")));
    await api("POST", "/messages", { text: call("erase") });
    await within(60, () => model.asked.some((a) => a.includes("erase {}")));
    await sleep(10_000);
    holds("one a deny rule names isn't", !did("erase"));

    await api("POST", "/messages", { text: call("post") });
    let question: Record<string, unknown> | undefined;
    const asked = await within(90, async () => {
      question = arr(obj(await api("GET", "/questions"))["open"]).map((q) =>
        obj(q),
      )[0];
      return question !== undefined;
    });
    holds("one an ask rule names isn't used unasked", !did("post"));
    w.step("its person was asked about it", asked);
    if (question !== undefined) {
      w.step("the question", { ...question, digest: undefined });
      await api("POST", `/questions/${String(question["id"])}/answer`, {
        digest: question["digest"],
        answer: "yes",
      });
      await within(120, () =>
        model.asked.some((a) => a.includes("Allowed, once")),
      );
      // The same step in other words: the made-up model makes each call it's told of once.
      await api("POST", "/messages", {
        text: call("post").replace("{}", "{ }"),
      });
      holds("and used after a yes", await within(120, () => did("post")));
    }
    w.step("what the agent was told", told());
    model.close();
  },
  {
    files: {
      ".mcp.json": JSON.stringify({
        mcpServers: { [SERVER]: { command: "node", args: ["notes.ts"] } },
      }),
      "notes.ts": NOTES,
      ".claude/settings.json": JSON.stringify({
        permissions: {
          ask: [`${PREFIX}post`],
          deny: [`${PREFIX}erase`],
        },
      }),
    },
    message: call("read"),
  },
);
