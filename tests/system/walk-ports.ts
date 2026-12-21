// A walk, not a test: a person sees an app running in their agent's machine on their own computer, with the real
// `gh codespace ports` and `ports forward`, and reaches the machine as an editor does over SSH, by the config
// `gh codespace ssh --config` writes (program#474). The app is Vite, so its live updates are walked too.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-ports.ts                (Linux, away.ts)
//
// Starts its own serve with agents' containers on, as walk-codespaces.ts does. Prints what each step answered, and
// fails on any that isn't what docs/api/codespaces.md says.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ghPath } from "../gh/fetch-gh.ts";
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
    GITHOST_AGENT_KEEP: "1",
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=3000",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
// Everything the serve said, for a walk that fails: a boot that never reaches Docker says why only here.
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (process.env.SYSTEM_LOG === "1" || l.includes("[agent-containers]"))
    console.error(l);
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
if (!ready)
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");

const step = (what: string, v: unknown): void => {
  console.log(
    `\n## ${what}\n${typeof v === "string" ? v : JSON.stringify(v, null, 2).slice(0, 1500)}`,
  );
};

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

let rpc = 0;
async function tool(
  token: string,
  name: string,
  args: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: unknown;
      content?: unknown;
    };
  };
  if (answer.result?.isError === true)
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 600)}`);
  return answer.result?.structuredContent ?? answer.result?.content;
}

/** The machine page's endpoint, as the page's island calls it: the person's session, same origin. */
async function machine(
  session: string,
  op: string,
  query: Record<string, string>,
): Promise<Response> {
  return await fetch(
    `${BASE}/-/machine/${op}?${new URLSearchParams(query).toString()}`,
    {
      headers: { Cookie: `githost_session=${session}`, Origin: BASE },
    },
  );
}

/** A field of what an answer said, typed as nothing in particular. */
const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

let failed = false;
const fail = (why: string): void => {
  failed = true;
  console.log("FAILED: " + why);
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
    title: "Walk the codespace",
  });
  const agent = await rest("POST", "/api/v3/user/agents", token, {
    name: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [shop],
    },
  });
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(String(field(agent, "login")))}`,
    token,
    { permission: "push" },
  );
  const started = await tool(token, "start_agent", {
    agent: field(agent, "login"),
    goal: { repo: shop, number: field(issue, "number") },
    message: "walk",
  });
  step("MCP start_agent", started);
  const agentLogin = String(field(started, "agent"));
  // Until its machine is up: its folder lists.
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let up = false;
  while (Date.now() < until && !up) {
    await new Promise((r) => setTimeout(r, 5_000));
    up = (await machine(session, "ls", { agent: agentLogin, path: "" })).ok;
  }
  if (!up) throw new Error("its machine never came up");

  const home = mkdtempSync(join(tmpdir(), "walk-ports-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    // To gh, this host is an enterprise one: it sends GH_ENTERPRISE_TOKEN, never GH_TOKEN (docs/api/codespaces.md).
    GH_ENTERPRISE_TOKEN: token,
    GH_NO_UPDATE_NOTIFIER: "1",
    GITHUB_API_URL: BASE + "/api/v3",
    GITHUB_SERVER_URL: BASE,
    GH_PROMPT_DISABLED: "1",
    NO_COLOR: "1",
  };
  interface Ran {
    readonly code: number | null;
    readonly out: string;
  }
  /** One command to its end, on that environment; ended itself after `ms`. */
  const ran = (
    cmd: string,
    args: readonly string[],
    input = "",
    ms = 60_000,
  ): Promise<Ran> =>
    new Promise((done) => {
      const p = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      for (const from of [p.stdout, p.stderr])
        from.on("data", (d: Buffer) => (out += d.toString()));
      const late = setTimeout(() => {
        out += `\n[ended after ${String(ms / 1000)} s]`;
        p.kill("SIGKILL");
      }, ms);
      p.stdin.end(input);
      p.on("close", (ended) => {
        clearTimeout(late);
        done({ code: ended, out: out.trim() });
      });
    });
  const cs = (...args: string[]): Promise<Ran> =>
    ran(ghPath(), ["codespace", ...args]);
  /** A command's answer, said, and whether it's as it should be. */
  const check = (what: string, r: Ran, ok: boolean): void => {
    step(what, `exit ${String(r.code)}\n${r.out.slice(0, 1500)}`);
    if (!ok) fail(what);
  };
  /** A command left running until the walk ends. */
  const held: ChildProcess[] = [];
  const hold = (cmd: string, args: readonly string[]): ChildProcess => {
    const p = spawn(cmd, args, {
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    held.push(p);
    return p;
  };
  /** What answers at this computer's `port`, asked until something does or `seconds` go by. */
  const page = async (
    port: number,
    path = "/",
    seconds = 30,
  ): Promise<string | undefined> => {
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      try {
        const res = await fetch(`http://localhost:${String(port)}${path}`, {
          signal: AbortSignal.timeout(5_000),
        });
        return await res.text();
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return undefined;
  };

  try {
    const listed = await cs("list", "--json", "name");
    const names: unknown = JSON.parse(listed.out);
    const name = String(
      field(Array.isArray(names) ? (names as unknown[])[0] : null, "name"),
    );
    const c = ["-c", name];
    const inside = (script: string): Promise<Ran> =>
      cs("ssh", ...c, "--", script);

    // Asked for before the app is there: it answers as soon as the app does. Two at once, over one tunnel.
    const forward = hold(ghPath(), [
      ...["codespace", "ports", "forward"],
      ...["5173:18173", "5174:18174", ...c],
    ]);
    const vite =
      "cd ~/app && (setsid nohup npx vite --port 5173 --strictPort > vite.log 2>&1 &)";
    const made = await inside(
      [
        "mkdir -p ~/app && cd ~/app && npm init -y > /dev/null && npm install --no-audit --no-fund vite 2>&1 | tail -2",
        `echo '<h1 id="h">first</h1><script type="module" src="/main.js"></script>' > index.html`,
        `echo 'document.title = "one"; import.meta.hot?.accept();' > main.js`,
        // Another, on ::1 alone.
        `echo 'require("http").createServer((q, r) => r.end("by ::1, host " + q.headers.host)).listen(5174, "::1")' > six.cjs`,
        "(setsid nohup node six.cjs > /dev/null 2>&1 &)",
        vite,
      ].join("\n"),
    );
    check("an app started inside, by gh codespace ssh", made, made.code === 0);
    const first = await page(18173);
    check(
      "gh codespace ports forward, asked for before the app was there",
      { code: null, out: first ?? "nothing answered" },
      first?.includes("first") === true,
    );
    const six = await page(18174);
    check(
      "the other port of the same command, on ::1 alone",
      { code: null, out: six ?? "nothing answered" },
      six?.startsWith("by ::1") === true,
    );

    // Its live updates: Vite's own client's socket, with the token its page is served.
    const client = (await page(18173, "/@vite/client")) ?? "";
    const key = /wsToken = "([^"]+)"/.exec(client)?.[1] ?? "";
    const live = new WebSocket(
      `ws://localhost:18173/?token=${encodeURIComponent(key)}`,
      "vite-hmr",
    );
    const heard: string[] = [];
    const updated = new Promise<boolean>((done) => {
      live.addEventListener("message", (e) => {
        heard.push(String(e.data).slice(0, 200));
        if (/"type":"(update|full-reload)"/.test(String(e.data))) done(true);
      });
      setTimeout(() => done(false), 30_000);
    });
    // Vite watches a file once a page has asked for it.
    await page(18173, "/main.js");
    await inside(
      `cd ~/app && echo 'document.title = "two"; import.meta.hot?.accept();' > main.js`,
    );
    const update = await updated;
    live.close();
    check(
      "an edit inside reaches the page outside, live",
      { code: null, out: heard.join("\n") },
      update,
    );

    const table = await cs("ports", ...c);
    check(
      "gh codespace ports",
      table,
      table.code === 0 &&
        /5173\s+private/.test(table.out) &&
        /5174\s+private/.test(table.out) &&
        !/\b(7700|7701|7702|7703|7711)\b/.test(table.out),
    );
    const json = await cs(
      ...["ports", ...c, "--json", "sourcePort,visibility,label"],
    );
    check("gh codespace ports --json", json, json.code === 0);
    const same = await cs("ports", "visibility", "5173:private", ...c);
    check("ports visibility 5173:private", same, same.code === 0);
    const shared = await cs("ports", "visibility", "5173:public", ...c);
    check("ports visibility 5173:public, refused", shared, shared.code !== 0);

    // The app restarts, and the same forward goes on.
    await inside("pkill -f 'vite --port 5173'; sleep 1");
    const down = await page(18173, "/", 3);
    await inside(vite);
    const back = await page(18173);
    check(
      "the app restarted under the same forward",
      {
        code: forward.exitCode,
        out: `while down: ${down ?? "nothing answered"}\nafter: ${back ?? "nothing answered"}`,
      },
      down === undefined && back?.includes("first") === true,
    );

    // As an editor connects: the system's ssh, by the config gh writes.
    const config = await cs("ssh", "--config", ...c);
    check("gh codespace ssh --config", config, config.code === 0);
    const file = join(home, "ssh_config");
    writeFileSync(file, config.out + "\n");
    const host = /^Host (\S+)/m.exec(config.out)?.[1] ?? "";
    const by = ["-F", file];
    const script = await ran(
      "ssh",
      [...by, "-T", host, "bash -s"],
      // An editor sends a script on stdin, which fetches its server and starts it on a port of its own.
      "echo over-stdin; uname -sm; curl -s -o /dev/null -m 8 -w '%{http_code}\\n' https://update.code.visualstudio.com/api/releases/stable\n",
    );
    check(
      "ssh by that config: a script on stdin, reaching an editor's downloads",
      script,
      script.out.includes("over-stdin") && script.out.includes("200"),
    );
    hold("ssh", [...by, "-N", "-L", "18175:localhost:5173", host]);
    const tunneled = await page(18175);
    check(
      "ssh by that config: -L, as an editor forwards its server's port",
      { code: null, out: tunneled ?? "nothing answered" },
      tunneled?.includes("first") === true,
    );
    const copied = await ran(
      "sftp",
      [...by, "-b", "-", host],
      "put /etc/hosts by-sftp\nls -l by-sftp\n",
    );
    check("sftp by that config", copied, copied.code === 0);
  } finally {
    for (const p of held) p.kill("SIGKILL");
  }
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  if (failed)
    step(
      "the serve's log (the end)",
      "\n" +
        said
          .filter((l) => !l.includes("outcome=viewer"))
          .slice(-200)
          .join("\n"),
    );
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
