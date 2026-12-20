// A yes to sharing sends what's said from then on (githost/githost#479), tried with a real Claude
// Code and githost's plugin against serve:system, with a made-up model on loopback: nothing signs
// in to Anthropic, and nothing is billed. A person, ada, answers on the computer's own page, as a
// person does, between turns of her agents' conversations:
//
//   1. trial's conversation A: a turn before she's asked, then a no, a turn under it, then a yes
//      (earlier conversations not chosen) and two turns more. Only what came after the yes may be
//      on githost, after a note that the conversation began before.
//   2. scribe's conversation B, under the no; then a yes for scribe alone with its earlier
//      conversations chosen too: B goes whole once scribe's next session starts.
//
//   node tests/system/walk-share-from-yes.ts
//
// Needs `claude` on the PATH, or CLAUDE=<path to it>. Prints what it saw and exits 1 on a miss.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const CLAUDE = process.env.CLAUDE ?? "claude";
const dir = mkdtempSync(join(tmpdir(), "walk-share-from-yes-"));
console.log("folder:", dir);

// ---- the made-up model: every turn answers one line of text, saying what it was told ----
const model = createServer((rq, rs) => {
  let body = "";
  rq.on("data", (d: Buffer) => (body += d.toString()));
  rq.on("end", () => {
    const path = (rq.url ?? "").split("?")[0] ?? "";
    if (path.endsWith("/count_tokens")) {
      rs.setHeader("content-type", "application/json");
      rs.end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    if (!path.endsWith("/messages")) {
      rs.setHeader("content-type", "application/json");
      rs.end("{}");
      return;
    }
    const asked = JSON.parse(body === "" ? "{}" : body) as {
      stream?: boolean;
      messages?: { content: unknown }[];
    };
    const last = JSON.stringify(asked.messages?.at(-1)?.content ?? "");
    const word = /WORD-[A-Z-]+/.exec(last)?.[0] ?? "nothing";
    const text = `Heard ${word}.`;
    const message = (content: unknown[], stop: string | null) => ({
      id: "msg_walk",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    if (asked.stream !== true) {
      rs.setHeader("content-type", "application/json");
      rs.end(JSON.stringify(message([{ type: "text", text }], "end_turn")));
      return;
    }
    rs.setHeader("content-type", "text/event-stream");
    const events = [
      { type: "message_start", message: message([], null) },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];
    rs.end(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
    );
  });
});
await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
const modelUrl = `http://127.0.0.1:${String((model.address() as AddressInfo).port)}`;

// ---- githost, served here, with ada as its first administrator ----
const port = await servePort("");
const base = `http://127.0.0.1:${String(port)}`;
const idp = await claimIdp(base, ["ada"]);
const code = "claim-" + randomUUID();
let log = "";
const serve: ChildProcess = spawn(
  process.execPath,
  ["scripts/serve-system.ts"],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_CLAIM: code,
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
// serve's own lines, in the folder as they come: a first serve builds, which takes a while.
const serveLog = join(dir, "serve.log");
const ready = await new Promise<boolean>((resolve) => {
  for (const out of [serve.stdout!, serve.stderr!])
    createInterface({ input: out }).on("line", (l) => {
      log += l + "\n";
      appendFileSync(serveLog, l + "\n");
      if (out === serve.stdout && l.includes("ready")) resolve(true);
    });
  serve.on("exit", () => resolve(false));
});
if (!ready) {
  console.error(log.slice(-4000));
  process.exit(1);
}
const misses: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log((ok ? "ok   " : "MISS ") + what);
  if (!ok) misses.push(what);
};

try {
  const ada = await claimFirstAdminSession(base, code, "ada");
  const cookie = `githost_session=${ada.session}`;
  const agent = async (name: string): Promise<string> => {
    const r = await fetch(base + "/api/v3/user/agents", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name }),
    });
    const made = (await r.json()) as { token?: string };
    if (made.token === undefined) throw new Error(`agent ${name}: ${r.status}`);
    return made.token;
  };
  const trial = await agent("trial");
  const scribe = await agent("scribe");

  // One Claude Code config folder for the computer: the plugin's store (its machine id, what it
  // kept) is the computer's, whichever agent runs.
  const config = join(dir, "claude-config");
  const work = join(dir, "work");
  for (const d of [config, work]) mkdirSync(d, { recursive: true });

  const turn = async (
    token: string,
    session: string,
    resume: boolean,
    prompt: string,
  ): Promise<void> => {
    const mcp = {
      mcpServers: {
        githost: {
          type: "http",
          url: base + "/mcp",
          headers: { authorization: `Bearer ${token}` },
        },
      },
    };
    const child = spawn(
      CLAUDE,
      [
        "-p",
        prompt,
        ...(resume ? ["--resume", session] : ["--session-id", session]),
        ...["--model", "claude-opus-5-5", "--output-format", "stream-json"],
        "--verbose",
        ...["--setting-sources", "project,local"],
        ...["--strict-mcp-config", "--mcp-config", JSON.stringify(mcp)],
        ...["--plugin-dir", join(ROOT, "plugins/githost")],
        ...["--debug-file", join(dir, `${session}.debug.log`)],
      ],
      {
        cwd: work,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_BASE_URL: modelUrl,
          ANTHROPIC_API_KEY: "sk-ant-api03-made-up",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      },
    );
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const exit = await new Promise<number | null>((r) => child.on("close", r));
    writeFileSync(join(dir, `${session}.${randomUUID()}.out`), out);
    if (exit !== 0)
      throw new Error(`claude exited ${String(exit)}: ${out.slice(-2000)}`);
  };

  const page = async (path: string): Promise<string> => {
    const r = await fetch(base + path, { headers: { cookie } });
    return await r.text();
  };
  const computer = async (): Promise<string> => {
    const html = await page("/settings/runners");
    const id = /\/settings\/runners\/computers\/([A-Za-z0-9-]+)/.exec(
      html,
    )?.[1];
    if (id === undefined) throw new Error("no computer on /settings/runners");
    return id;
  };
  const post = async (path: string, form: Record<string, string>) => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { cookie, origin: base },
      body: new URLSearchParams(form),
      redirect: "manual",
    });
    return r.headers.get("location") ?? String(r.status);
  };
  /** Everything githost holds of an agent's sessions, as their pages show them. */
  const shown = async (agentName: string): Promise<string> => {
    const listed = await fetch(
      `${base}/api/v3/users/${encodeURIComponent(`ada/${agentName}`)}/sessions`,
      {
        headers: { authorization: `Bearer ${ada.token}` },
      },
    );
    const text = await listed.text();
    const ids = [
      ...new Set([...text.matchAll(/"([0-9a-f]{20})"/g)].map((m) => m[1])),
    ];
    // Each session's rows, as its page's island reads them (pages/-/read/transcript.ts).
    let all = "";
    for (const id of ids) {
      let from: number | null = 0;
      let line = 1;
      while (from !== null) {
        const q = new URLSearchParams({
          agent: `ada/${agentName}`,
          session: id ?? "",
          from: String(from),
          line: String(line),
        });
        const chunk = JSON.parse(
          await page(`/-/read/transcript?${q.toString()}`),
        ) as { rows?: unknown[]; next?: number | null; line?: number };
        all += JSON.stringify(chunk.rows ?? []) + "\n";
        from = chunk.next ?? null;
        line = chunk.line ?? line;
      }
    }
    writeFileSync(
      join(dir, `${agentName}.shown.${String(Date.now())}.jsonl`),
      all,
    );
    return all;
  };

  // ---- 1. trial: before she's asked, under her no, then from her yes ----
  const a = randomUUID();
  await turn(trial, a, false, "WORD-BEFORE-ASKED");
  const machine = await computer();
  const at = `/settings/runners/computers/${machine}`;
  console.log("answer no:", await post(at, { answer: "machine" }));
  await turn(trial, a, true, "WORD-UNDER-NO");
  const sharing = await page(at);
  check(
    sharing.includes("Also send earlier conversations still on this computer"),
    "the sharing page offers earlier conversations as a choice of its own",
  );
  check(
    sharing.includes("or while your answer was no"),
    "it says those include what was said under the no",
  );
  console.log("answer yes:", await post(at, { answer: "githost" }));
  await turn(trial, a, true, "WORD-AFTER-YES-ONE");
  await turn(trial, a, true, "WORD-AFTER-YES-TWO");
  const trialShown = await shown("trial");
  check(
    trialShown.includes("WORD-AFTER-YES-ONE") &&
      trialShown.includes("WORD-AFTER-YES-TWO"),
    "what was said after the yes is on githost",
  );
  check(
    !trialShown.includes("WORD-UNDER-NO"),
    "what was said under the no is not",
  );
  check(
    !trialShown.includes("WORD-BEFORE-ASKED"),
    "what was said before she was asked is not",
  );
  check(
    trialShown.includes("This conversation began before it was shared"),
    "the session page says where the conversation begins",
  );

  // ---- 2. scribe: a conversation under the no, then a yes for scribe alone, earlier ones too ----
  console.log("machine back to no:", await post(at, { answer: "machine" }));
  const b = randomUUID();
  await turn(scribe, b, false, "WORD-SCRIBE-FIRST");
  await turn(scribe, b, true, "WORD-SCRIBE-SECOND");
  check(
    !(await shown("scribe")).includes("WORD-SCRIBE"),
    "under the no, nothing of scribe's is on githost",
  );
  console.log(
    "scribe alone, yes and earlier:",
    await post("/agents/ada/scribe", {
      action: "transcripts",
      machine,
      transcripts: "githost",
      earlier: "1",
    }),
  );
  await turn(scribe, b, true, "WORD-SCRIBE-AFTER");
  const scribeShown = await shown("scribe");
  check(
    scribeShown.includes("WORD-SCRIBE-AFTER"),
    "scribe's conversation goes on githost after the yes",
  );
  check(
    scribeShown.includes("WORD-SCRIBE-FIRST") &&
      scribeShown.includes("WORD-SCRIBE-SECOND"),
    "with earlier ones chosen, what it said under the no went too",
  );
  const trialAfter = await shown("trial");
  check(
    !trialAfter.includes("WORD-UNDER-NO"),
    "trial's still isn't: the choice was scribe's alone",
  );
} finally {
  serve.kill("SIGTERM");
  model.close();
}
console.log(
  misses.length === 0 ? "all seen" : `${String(misses.length)} missed`,
);
process.exit(misses.length === 0 ? 0 : 1);
