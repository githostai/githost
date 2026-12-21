// A walk, not a test: what an agent's page says once it has asked its person something and stopped, and once it has
// only told them it's done (githost/githost#653). It holds no goal, as an agent started with a message does.
// The runner and the agent's calls are made here, as githostd and the plugin make them, so whether a real agent says
// it's asking isn't tried.
//
//   node tests/system/walk-asks.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { joinComputer } from "../runner/join.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** The longest a message may take to be on its sender's timeline. */
const KEPT_MS = 60_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));
const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

let failed = false;
const check = (what: string, ok: boolean): void => {
  if (!ok) failed = true;
  console.log(`${ok ? "ok    " : "FAILED"} ${what}`);
};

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
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => said.push(l));
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});

async function call(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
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

async function tool(
  token: string,
  name: string,
  args: unknown,
): Promise<unknown> {
  const answer = await call(token, "POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  if (
    field(answer, "error") !== undefined ||
    field(answer, "result", "isError") === true
  )
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 400)}`);
  return answer;
}

try {
  if (!ready)
    throw new Error(
      "serve exited before ready:\n" + said.slice(-60).join("\n"),
    );
  const me = await claimFirstAdminSession(BASE, code, PERSON);
  const rest = (method: string, path: string, body?: unknown) =>
    call(me.token, method, "/api/v3" + path, body);
  await keepModelSecret(rest);
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  const box = await joinComputer(BASE, {
    session: me.session,
    name: "box",
    capacity: 2,
  });
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name: "prices",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [SHOP],
        },
      }),
      "login",
    ),
  );
  await tool(me.token, "start_agent", {
    agent: login,
    message: "Put the new prices in the shop",
  });
  const taken = await call(box.token, "POST", "/api/runner/jobs/take", {
    wait: 20,
  });
  const session = String(field(taken, "job", "session"));
  await call(
    box.token,
    "POST",
    `/api/runner/jobs/${String(field(taken, "job", "id"))}/ack`,
    { ok: true, native_id: "native-" + session, workdir: "/w/prices" },
  );
  const agent = String(
    field(
      await call(box.token, "POST", `/api/runner/sessions/${session}/token`),
      "token",
    ),
  );

  let turns = 0;
  /** A turn's end, as the plugin has it: it's idle now, and what does it wait on? */
  const endTurn = async (): Promise<void> => {
    turns++;
    await tool(agent, "report_usage", {
      session,
      turns: [
        {
          turn: `t-${String(turns)}`,
          state: "idle",
          at: new Date().toISOString(),
          usage: [],
        },
      ],
    });
    await tool(agent, "turn_end", {});
  };
  /** What its page says beside its name of why it rests, or "" for nothing. */
  const resting = async (): Promise<string> => {
    const res = await fetch(`${BASE}/agents/${login}`, {
      headers: { cookie: `githost_session=${me.session}` },
    });
    const html = await res.text();
    if (!res.ok) throw new Error(`the page answered ${String(res.status)}`);
    return (/<p class="resting[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  };
  /** What it says once `met`, a turn ending every second until the message is on its timeline. */
  const says = async (met: (words: string) => boolean): Promise<string> => {
    const until = Date.now() + KEPT_MS;
    for (;;) {
      await endTurn();
      const words = await resting();
      if (met(words) || Date.now() > until) return words;
      await sleep(1_000);
    }
  };

  await endTurn();
  check(
    `having said nothing, it waits for nobody ("${await resting()}")`,
    (await resting()) === "",
  );
  await tool(agent, "send", {
    to: PERSON,
    text: "Which currency are the new prices in? I can't go on without it.",
    asks: true,
  });
  const asked = await says((w) => w !== "");
  check(
    `having asked, its page says it waits for its person: "${asked}"`,
    asked.startsWith("Waiting") && asked.includes("you"),
  );
  const goal = await rest("GET", `/users/${encodeURIComponent(login)}/goal`);
  check(
    `and GET its goal says it asked: ${JSON.stringify(field(goal, "rest"))}`,
    field(goal, "rest", "what", 0, "asks") === true,
  );
  await tool(agent, "send", {
    to: PERSON,
    text: "It's done: the new prices are in the shop. Tell me if you'd like them in euros too.",
  });
  const reported = await says((w) => w === "");
  check(
    `having only said it's done, it waits for nobody again: "${reported}"`,
    reported === "",
  );
} catch (e) {
  failed = true;
  console.error(e);
  console.error(said.slice(-40).join("\n"));
} finally {
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
