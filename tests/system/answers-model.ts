// A made-up model for a real Claude Code: it answers after a second or two, and costs nothing.
// - "goodbye N"  -> "Goodbye N, from the computer."
// - "at length N" -> a long answer, its last line "The last line of N."
// - "question N" -> "Answer N: yes, in a week.", and goes on with what it still has to call
// - `CALL <tool> <json>` lines are each called once, in order; once there are none left, "The work is finished."
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

interface Block {
  type: string;
  text?: string;
}
interface Msg {
  role: string;
  content: string | Block[];
}
type Out =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

const long = (n: string): string =>
  [
    `Here is each bed, for ${n}.`,
    ...Array.from(
      { length: 14 },
      (_, i) =>
        `- **Bed ${String(i + 1)}** grew by ${String(3 + ((i * 7) % 11))} meters since spring, mostly on its northern side, where the water is cooler and the rock is bare.`,
    ),
    `The last line of ${n}.`,
  ].join("\n");

function sse(res: ServerResponse, blocks: readonly Out[], stop: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: unknown) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  ev("message_start", {
    type: "message_start",
    message: {
      id: `msg_${Date.now().toString(36)}`,
      type: "message",
      role: "assistant",
      model: "claude-made-up",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  blocks.forEach((b, index) => {
    if (b.type === "tool_use") {
      ev("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { ...b, input: {} },
      });
      ev("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(b.input),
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
        delta: { type: "text_delta", text: b.text },
      });
    }
    ev("content_block_stop", { type: "content_block_stop", index });
  });
  ev("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  ev("message_stop", { type: "message_stop" });
  res.end();
}

export interface Said {
  /** What it was told, such as "goodbye 1". */
  readonly to: string;
  /** When the words reached it, and when it answered. */
  readonly heard: number;
  readonly answered: number;
}

export async function startModel(): Promise<{
  url: string;
  said: Said[];
  close: () => void;
}> {
  const said: Said[] = [];
  const called = new Set<string>();
  const done = new Set<string>();
  let n = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (!path.endsWith("/messages")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(path.endsWith("/count_tokens") ? '{"input_tokens":1}' : "{}");
        return;
      }
      const heard = Date.now();
      const asked = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Msg[];
        stream?: boolean;
        tools?: unknown[];
      };
      const texts = (asked.messages ?? [])
        .filter((m) => m.role !== "assistant")
        .flatMap((m) =>
          typeof m.content === "string"
            ? [m.content]
            : m.content.flatMap((b) =>
                b.type === "text" ? [b.text ?? ""] : [JSON.stringify(b)],
              ),
        );
      const tools = (asked.tools ?? []).length > 0;
      const blocks: Out[] = [];
      if (tools)
        for (const t of texts)
          for (const [, what = "", k = ""] of t.matchAll(
            /(goodbye|at length|question) (\d+)/g,
          )) {
            const to = `${what} ${k}`;
            if (done.has(to)) continue;
            done.add(to);
            blocks.push({
              type: "text",
              text:
                what === "goodbye"
                  ? `Goodbye ${k}, from the computer.`
                  : what === "question"
                    ? `Answer ${k}: yes, in a week.`
                    : long(to),
            });
            said.push({ to, heard, answered: heard + 1500 });
          }
      const call = tools
        ? texts
            .flatMap((t) => [...t.matchAll(/CALL (\S+) (\{.*\})\s*$/gm)])
            .find((c) => !called.has(c[0]))
        : undefined;
      if (call !== undefined) {
        called.add(call[0]);
        blocks.push({
          type: "tool_use",
          id: `toolu_${String(++n)}`,
          name: call[1] ?? "",
          input: JSON.parse(call[2] ?? "{}") as unknown,
        });
      }
      if (blocks.length === 0)
        blocks.push({
          type: "text",
          text: called.size > 0 ? "The work is finished." : "Ready.",
        });
      const stop = call !== undefined ? "tool_use" : "end_turn";
      setTimeout(() => {
        if (asked.stream === true) sse(res, blocks, stop);
        else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "msg_x",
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
      }, 1500);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    said,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
