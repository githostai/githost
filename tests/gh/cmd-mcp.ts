// tests/gh: GitHub's own MCP server (tests/g../fetch-pinned.ts), as an agent runs it: over stdio, with the
// agent's own token. It decides which tools to offer from what the host says of the token, and reads
// issues, labels and reviews with GraphQL gh never sends, so a change of ours or a new release of it
// that takes a tool away shows here. Each write is read back through the server.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { TOOLS, toolPath } from "../fetch-pinned.ts";
import type { GhCtx } from "./types.ts";

/** What the server answers a request with. */
interface Answer {
  id?: number;
  error?: { message: string };
  result?: {
    isError?: boolean;
    content?: { text?: string; resource?: { text?: string } }[];
    tools?: { name: string }[];
  };
}

/** One run of the server, for `token` on `host`. */
interface Server {
  tools: () => Promise<string[]>;
  /** A tool's text; a tool that fails throws what it said. */
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  stop: () => void;
}

/** At most this long for one answer: a tool is a few requests. */
const ANSWER_MS = 60_000;

async function start(
  bin: string,
  host: string,
  token: string,
  env: Record<string, string>,
): Promise<Server> {
  const child = spawn(bin, ["stdio", "--toolsets", "all"], {
    env: { ...env, GITHUB_HOST: host, GITHUB_PERSONAL_ACCESS_TOKEN: token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map<number, (a: Answer) => void>();
  let said = "";
  child.stderr.on("data", (d: Buffer) => {
    said = (said + d.toString()).slice(-4000);
  });
  createInterface({ input: child.stdout }).on("line", (l) => {
    const a = JSON.parse(l) as Answer;
    if (a.id !== undefined) waiting.get(a.id)?.(a);
  });
  let id = 0;
  const send = (message: Record<string, unknown>) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const ask = (method: string, params: unknown) =>
    new Promise<NonNullable<Answer["result"]>>((resolve, reject) => {
      const mine = ++id;
      const t = setTimeout(
        () => reject(new Error(`no answer to ${method}\n${said}`)),
        ANSWER_MS,
      );
      waiting.set(mine, (a) => {
        clearTimeout(t);
        waiting.delete(mine);
        if (a.result === undefined)
          reject(new Error(`${method}: ${a.error?.message ?? "no result"}`));
        else resolve(a.result);
      });
      send({ id: mine, method, params });
    });
  await ask("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "githost-tests", version: "1" },
  });
  send({ method: "notifications/initialized" });
  return {
    tools: async () =>
      ((await ask("tools/list", {})).tools ?? []).map((t) => t.name),
    call: async (tool, args) => {
      const r = await ask("tools/call", { name: tool, arguments: args });
      const text = (r.content ?? [])
        .map((c) => c.text ?? c.resource?.text ?? "")
        .join("\n");
      if (r.isError === true)
        throw new Error(`${tool} ${JSON.stringify(args)}: ${text}`);
      return text;
    },
    stop: () => child.kill(),
  };
}

/** Tools an agent that writes to a repository needs: the server hides each its token's scopes don't cover. */
const WRITES = [
  "add_comment_to_pending_review",
  "add_issue_comment",
  "create_branch",
  "create_pull_request",
  "issue_write",
  "label_write",
  "merge_pull_request",
  "projects_write",
  "pull_request_review_write",
  "push_files",
  "sub_issue_write",
  "update_pull_request",
];

export default async function mcp(t: GhCtx) {
  const { R, BASE, tmp, owner, ghUser, mkOwnedAgent, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const bin = toolPath("github-mcp-server");
  const me = ghUser(owner);
  const name = `mcp-${R}`;
  const at = { owner: owner.login, repo: name };
  await me.gh(["repo", "create", `${owner.login}/${name}`, "--private"]);
  const dir = join(tmp, name);
  mkdirSync(dir);
  me.git(["init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  me.git(["add", "."], dir);
  me.git(["commit", "-qm", "first"], dir);
  me.git(
    [
      "push",
      "-q",
      `http://github.localhost/${owner.login}/${name}.git`,
      "main",
    ],
    dir,
  );

  const agent = await mkOwnedAgent("mcp");
  const s = await start(bin, BASE, agent.token, ghUser(agent).env);
  const call = (tool: string, args: Record<string, unknown>) =>
    s.call(tool, { ...at, ...args });
  /** `text` holds each of `parts`. */
  const has = (text: string, ...parts: string[]) => {
    for (const p of parts)
      expect(text.includes(p), `no ${JSON.stringify(p)} in:\n${text}`);
  };
  /** The number an issue's or a pull request's URL in `text` ends with. */
  const numberIn = (text: string): number => {
    const n = /\/(?:issues|pull)\/(\d+)/.exec(text)?.[1];
    if (n === undefined) throw new Error(`no URL in:\n${text}`);
    return Number(n);
  };
  try {
    await check(
      `GitHub's MCP server ${TOOLS["github-mcp-server"]?.version ?? ""} offers an agent the tools that write`,
      async () => {
        const tools = await s.tools();
        eq(
          WRITES.filter((w) => !tools.includes(w)),
          [],
          "hidden",
        );
      },
    );

    await check("MCP server: labels made, read, changed, deleted", async () => {
      const label = { name: "walked", color: "ededed", description: "By MCP" };
      await call("label_write", { method: "create", ...label });
      const again = await call("label_write", {
        method: "create",
        ...label,
        color: "000000",
      }).then(
        () => "made",
        (e: unknown) => String(e),
      );
      has(again, "exists");
      has(await call("get_label", { name: "walked" }), "ededed", "By MCP");
      await call("label_write", {
        method: "update",
        name: "walked",
        new_name: "walked-on",
      });
      has(await call("list_label", {}), "walked-on");
      await call("label_write", { method: "delete", name: "walked-on" });
      expect(
        !(await call("list_label", {})).includes("walked-on"),
        "still there",
      );
    });

    await check(
      "MCP server: issues opened, one under another, listed, read and searched",
      async () => {
        const whole = numberIn(
          await call("issue_write", { method: "create", title: "The whole" }),
        );
        const part = numberIn(
          await call("issue_write", {
            method: "create",
            title: "A part",
            parent_issue_number: whole,
          }),
        );
        await call("add_issue_comment", { issue_number: part, body: "Noted" });
        has(await call("list_issues", {}), "The whole", "A part");
        has(await call("list_issues", { state: "OPEN" }), "The whole");
        has(await call("search_issues", { query: "part" }), "A part");
        has(
          await call("issue_read", { method: "get", issue_number: part }),
          "A part",
          "The whole",
        );
        has(
          await call("issue_read", {
            method: "get_sub_issues",
            issue_number: whole,
          }),
          "A part",
        );
        await call("list_issue_fields", {});
      },
    );

    await check(
      "MCP server: a branch pushed, a pull request reviewed on a line, and merged",
      async () => {
        await call("create_branch", { branch: "work", from_branch: "main" });
        await call("push_files", {
          branch: "work",
          files: [{ path: "notes.txt", content: "one\ntwo\n" }],
          message: "Add notes",
        });
        const pull = numberIn(
          await call("create_pull_request", {
            title: "Add notes",
            head: "work",
            base: "main",
          }),
        );
        const on = { pullNumber: pull };
        await call("pull_request_review_write", { method: "create", ...on });
        await call("add_comment_to_pending_review", {
          ...on,
          path: "notes.txt",
          line: 2,
          side: "RIGHT",
          subjectType: "LINE",
          body: "Why two?",
        });
        await call("pull_request_review_write", {
          method: "submit_pending",
          event: "COMMENT",
          body: "One question",
          ...on,
        });
        has(
          await call("pull_request_read", {
            method: "get_review_comments",
            ...on,
          }),
          "Why two?",
        );
        await call("merge_pull_request", { ...on, merge_method: "squash" });
        has(await call("get_file_contents", { path: "notes.txt" }), "two");
      },
    );
  } finally {
    s.stop();
  }
}
