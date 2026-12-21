// A walk, not a test: a person's terminals on their agent's machine, through every Worker on the way
// (program#474). Ten at once on their own sockets; one left halfway through Claude Code's own sign-in and come
// back to; a flood of output; two windows on one; a stranger; and stepping into the agent's session.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-terminals.ts   (Linux, away.ts)
//
// Starts its own serve with agents' containers on, as walk-codespaces.ts does. The model is a stand-in and
// nobody signs in: the sign-in is only opened, and what's typed into it is made up and never sent.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const PERSON = "rhea";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready) {
  console.error(said.slice(-60).join("\n"));
  throw new Error("serve exited before ready");
}

const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

async function startAgent(token: string, args: unknown): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_agent", arguments: args },
    }),
  });
  const result = field(await res.json(), "result");
  if (field(result, "isError") === true)
    throw new Error("start_agent: " + JSON.stringify(result).slice(0, 600));
  return field(result, "structuredContent");
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const TITLES = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const MOVES = new RegExp(`${ESC}\\[[\\d;?>= $]*[A-Za-z]|${ESC}.`, "g");
const LINKS = new RegExp(`${ESC}\\]8;[^;]*;(https:[^${BEL}${ESC}]+)`, "g");

/** What a screen's bytes say, roughly: moves and colors out, blanks closed up. */
const plain = (t: string): string =>
  t.replace(TITLES, "").replace(MOVES, "").replace(/\s+/g, "");

/** One window on a terminal, as the page has it. */
class Win {
  readonly told: unknown[] = [];
  bytes = 0;
  /** Everything drawn since the last join or `mark`. */
  seen = "";
  closed: number | undefined;
  readonly #ws: WebSocket;
  readonly #decode = new TextDecoder();

  constructor(session: string | undefined, query: Record<string, string>) {
    const url = `${BASE.replace("http", "ws")}/-/machine/shell?${new URLSearchParams(query).toString()}`;
    // Node's WebSocket takes headers, which the standard's type doesn't say.
    const withHeaders: Record<string, unknown> = {
      headers: {
        Origin: BASE,
        ...(session === undefined
          ? {}
          : { Cookie: `githost_session=${session}` }),
      },
    };
    const made: unknown = Reflect.construct(WebSocket, [url, withHeaders]);
    if (!(made instanceof WebSocket)) throw new Error("no socket");
    this.#ws = made;
    this.#ws.binaryType = "arraybuffer";
    this.#ws.addEventListener("message", (e) => {
      if (e.data instanceof ArrayBuffer) {
        this.bytes += e.data.byteLength;
        this.seen += this.#decode.decode(e.data, { stream: true });
        this.ask({ ack: this.bytes });
      } else this.told.push(JSON.parse(String(e.data)));
    });
    this.#ws.addEventListener("close", (e) => {
      this.closed = e.code;
    });
    this.#ws.addEventListener("error", () => {
      this.closed ??= -1;
    });
  }

  ask(v: unknown): void {
    if (this.#ws.readyState === WebSocket.OPEN)
      this.#ws.send(JSON.stringify(v));
  }
  type(text: string): void {
    this.seen = "";
    this.#ws.send(new TextEncoder().encode(text));
  }
  leave(): void {
    this.#ws.close();
  }
  last(name: string): unknown {
    return field(
      this.told.findLast((v) => field(v, name) !== undefined),
      name,
    );
  }
  async until(what: string, done: () => boolean, ms = 20_000): Promise<number> {
    const from = Date.now();
    while (!done()) {
      if (Date.now() - from > ms)
        throw new Error(
          `${what}: not in ${String(ms)} ms (closed ${String(this.closed)}, told ${JSON.stringify(this.told).slice(0, 300)}, seen ${plain(this.seen).slice(-300)})`,
        );
      await sleep(20);
    }
    return Date.now() - from;
  }
  shows(text: string, ms?: number): Promise<number> {
    const want = text.replace(/\s+/g, "");
    return this.until(text, () => plain(this.seen).includes(want), ms);
  }
  async id(): Promise<string> {
    await this.until("its id", () => this.last("terminal") !== undefined);
    return String(this.last("terminal"));
  }
}

let failed = false;
const step = async (what: string, f: () => Promise<string>): Promise<void> => {
  try {
    console.log(`ok      ${what}: ${await f()}`);
  } catch (error) {
    failed = true;
    console.log(`FAILED  ${what}: ${String(error)}`);
  }
};
const must = (yes: boolean, why: string): void => {
  if (!yes) throw new Error(why);
};

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  await keepModelSecret((method, path, body) =>
    rest(method, "/api/v3" + path, token, body),
  );
  const shop = `${PERSON}/shop`;
  await rest("POST", "/api/v3/user/repos", token, {
    name: "shop",
    auto_init: true,
  });
  const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
    title: "Walk the terminals",
  });
  const made = await rest("POST", "/api/v3/user/agents", token, {
    name: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [shop],
    },
  });
  const agent = String(field(made, "login"));
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(agent)}`,
    token,
    { permission: "push" },
  );
  await startAgent(token, {
    agent,
    goal: { repo: shop, number: field(issue, "number") },
    message: "walk",
  });
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let up = false;
  while (Date.now() < until && !up) {
    await sleep(2_000);
    const res = await fetch(
      `${BASE}/-/machine/ls?${new URLSearchParams({ agent }).toString()}`,
      { headers: { Cookie: `githost_session=${session}`, Origin: BASE } },
    );
    up = res.ok;
  }
  must(up, "its machine never came up");
  const open = (query: Record<string, string> = {}): Win =>
    new Win(session, { agent, cols: "100", rows: "30", ...query });

  await step("ten terminals on ten sockets", async () => {
    const from = Date.now();
    const ten = [open()];
    await ten[0]?.id();
    for (let i = 1; i < 10; i++) ten.push(open({ terminal: "new" }));
    const ids = await Promise.all(ten.map((w) => w.id()));
    must(new Set(ids).size === 10, "ten ids: " + ids.join(" "));
    const waits = await Promise.all(
      ten.map(async (w, i) => {
        w.type(`echo tile-$((${String(i)}+100))\r`);
        return await w.shows(`tile-${String(i + 100)}`);
      }),
    );
    const list = ten[0]?.last("terminals");
    must(Array.isArray(list) && list.length === 10, "listed ten");
    for (const w of ten.slice(1)) w.ask({ end: true });
    await Promise.all(
      ten.slice(1).map((w) => w.until("its end", () => w.closed !== undefined)),
    );
    must(
      ten.slice(1).every((w) => w.last("ended") === true),
      "each said it ended",
    );
    ten[0]?.leave();
    return `all answered within ${String(Math.max(...waits))} ms, ${String(Date.now() - from)} ms in all`;
  });

  await step("a sign-in left halfway and come back to", async () => {
    const w = open();
    const id = await w.id();
    // Claude Code's own sign-in, in a home of its own so the agent's is left alone, and in a folder it trusts.
    w.type(
      'mkdir -p /tmp/s/w && echo \'{"hasCompletedOnboarding":true,"projects":{"/tmp/s/w":{"hasTrustDialogAccepted":true}}}\' > /tmp/s/.claude.json && (cd /tmp/s/w && env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR=/tmp/s claude /login)\r',
    );
    await w.shows("subscription");
    w.type("\r");
    await w.shows("Paste code here");
    w.type("made-up");
    await sleep(500);
    w.leave();
    await sleep(3_000);
    const back = open({ terminal: id, cols: "40" });
    await back.shows("Paste code here");
    // Claude Code may show others beside it, such as a notice's.
    const links = new Set(
      [...back.seen.matchAll(LINKS)]
        .map((m) => m[1] ?? "")
        .filter((l) => l.includes("/oauth/")),
    );
    must(links.size === 1, `one whole link, not ${String(links.size)}`);
    must(back.seen.includes("\u001b[?2004h"), "pasting is still a paste");
    must(
      JSON.stringify(back.last("size")) === "[100,30]",
      "joining changed its size",
    );
    back.type("\u001b");
    await sleep(500);
    back.type("\u0003\u0003");
    await sleep(1_000);
    back.leave();
    return "the same screen, its link and its size";
  });

  await step("a flood of output, then typing", async () => {
    const w = open({ terminal: "new" });
    await w.id();
    w.type("seq 1 2000000; echo flood-$((1+1))-done\r");
    const ms = await w.shows("flood-2-done", 90_000);
    const got = w.bytes;
    w.type("echo quick-$((2+2))\r");
    const after = await w.shows("quick-4");
    w.ask({ end: true });
    return `14.9 MB printed, ${(got / 1e6).toFixed(1)} MB sent, in ${String(ms)} ms; typing answered ${String(after)} ms after`;
  });

  await step("two windows on one", async () => {
    const [a, b] = [open(), open({ cols: "40", rows: "12" })];
    must((await a.id()) === (await b.id()), "one terminal");
    b.ask({ resize: [40, 12] });
    await a.until(
      "the size",
      () => JSON.stringify(a.last("size")) === "[40,12]",
    );
    b.type("echo from-$((1))-b\r");
    const ms = await a.shows("from-1-b");
    a.leave();
    b.leave();
    return `one typed, the other showed it in ${String(ms)} ms`;
  });

  await step("someone signed out", async () => {
    const no = new Win(undefined, { agent });
    await no.until("refused", () => no.closed !== undefined);
    must(no.told.length === 0 && no.bytes === 0, "nothing was said");
    return "nothing opened";
  });

  await step("into the agent's session", async () => {
    const w = open({ terminal: "agent" });
    await w.shows("walk", 30_000);
    const list = w.last("terminals");
    must(
      Array.isArray(list) && list.some((t) => field(t, "agent") === true),
      "listed as the agent's",
    );
    w.ask({ end: true });
    await w.until("its end", () => w.closed !== undefined);
    await sleep(1_000);
    const again = open({ terminal: "agent" });
    await again.shows("walk", 30_000);
    again.leave();
    return "in, out, and in again";
  });
} catch (error) {
  failed = true;
  console.log("FAILED  " + String(error));
  console.log(said.slice(-40).join("\n"));
} finally {
  serve.kill("SIGTERM");
}
await sleep(3_000);
process.exit(failed ? 1 : 0);
