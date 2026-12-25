// A made-up model for a real Claude Code, on loopback: it answers at once, and costs nothing. Each
// `CALL <tool> <json>` line it was told is answered with that tool, once, in order, and each
// `CALLS [[<tool>, <json>], …]` line with all of them in one message; it answers anything
// else with "ok", and the `msg-N` marks it was handed, so a screen shows what came. For what Claude Code
// and the plugin do; what a model chooses to do needs a real one.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

interface Block {
  type: string;
  text?: string;
}
interface Msg {
  role: string;
  content: string | Block[];
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sse(
  res: ServerResponse,
  blocks: readonly Record<string, unknown>[],
  stop: string,
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: unknown) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  ev("message_start", {
    type: "message_start",
    message: {
      id: "msg_made_up",
      type: "message",
      role: "assistant",
      model: "claude-made-up",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  for (const [index, block] of blocks.entries()) {
    if (block.type === "tool_use") {
      ev("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { ...block, input: {} },
      });
      ev("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(block.input),
        },
      });
    } else {
      ev("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      ev("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    }
    ev("content_block_stop", { type: "content_block_stop", index });
  }
  ev("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  ev("message_stop", { type: "message_stop" });
  res.end();
}

/** The model on loopback; `asked` is every message request's body, so a check can see what a model would. */
export async function startModel(): Promise<{
  url: string;
  asked: string[];
  close: () => void;
}> {
  const heard: string[] = [];
  const called = new Set<string>();
  let n = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const body = await bodyOf(req);
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (!path.endsWith("/messages")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(path.endsWith("/count_tokens") ? '{"input_tokens":1}' : "{}");
        return;
      }
      heard.push(body);
      const asked = JSON.parse(body === "" ? "{}" : body) as {
        messages?: Msg[];
        stream?: boolean;
        tools?: unknown[];
      };
      const msgs = asked.messages ?? [];
      const since = msgs.slice(
        msgs.map((m) => m.role).lastIndexOf("assistant") + 1,
      );
      // What's still to call, of all it was ever told to: a turn of several calls goes on after each
      // result. A request that offers no tools (a title, a summary) calls none.
      const told = msgs
        .filter((m) => m.role === "user")
        .flatMap((m) =>
          typeof m.content === "string"
            ? [m.content]
            : m.content.flatMap((b) =>
                b.type === "text" ? [b.text ?? ""] : [],
              ),
        )
        .flatMap((text) => [
          ...text.matchAll(/CALL(S \[.*\]| (\S+) (\{.*\}))\s*$/gm),
        ]);
      const next =
        (asked.tools ?? []).length === 0
          ? undefined
          : told.find((c) => !called.has(c[0]));
      if (next !== undefined) called.add(next[0]);
      const calls =
        next === undefined
          ? []
          : next[2] === undefined
            ? (JSON.parse((next[1] ?? "").slice(2)) as [string, unknown][])
            : [[next[2], JSON.parse(next[3] ?? "{}") as unknown] as const];
      const id = ++n;
      const marks = [...new Set(JSON.stringify(since).match(/msg-\d+/g) ?? [])];
      const blocks =
        calls.length > 0
          ? calls.map((c, i) => ({
              type: "tool_use",
              id: "toolu_made_up_" + String(id) + (i === 0 ? "" : `_${i}`),
              name: c[0],
              input: c[1],
            }))
          : [{ type: "text", text: `ok ${String(id)} [${marks.join(",")}]` }];
      const stop = calls.length > 0 ? "tool_use" : "end_turn";
      if (asked.stream === true) sse(res, blocks, stop);
      else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_made_up",
            type: "message",
            role: "assistant",
            model: "claude-made-up",
            content: blocks,
            stop_reason: stop,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    asked: heard,
    close: () => void (server.closeAllConnections(), server.close()),
  };
}
