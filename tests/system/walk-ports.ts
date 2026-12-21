// A walk, not a test: a person sees an app running in their agent's machine on their own computer, with the real
// `gh codespace ports` and `ports forward`, and reaches the machine as an editor does over SSH, by the config
// `gh codespace ssh --config` writes (program#474). The app is Vite, so its live updates are walked too.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-ports.ts                (Linux, away.ts)
//
// Runs in walk-machine.ts's serve. Prints what each step answered, and
// fails on any that isn't what docs/api/codespaces.md says.
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { ghPath } from "../gh/fetch-gh.ts";
import { machineWalk } from "./walk-machine.ts";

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

await machineWalk(async (w) => {
  const { check, codespace: name, cs, hold, home, inside, ran } = w;
  const c = ["-c", name];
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

  // Vite closes a connection it has kept idle for 5 s. A browser asks for a live update's changed file on that
  // same connection, so it has to hear it's closed, or it waits for ever.
  const idle = await new Promise<string>((done) => {
    const from = Date.now();
    const said: string[] = [];
    const ask = (): boolean =>
      socket.write("GET /main.js HTTP/1.1\r\nHost: localhost\r\n\r\n");
    const socket = connect({ host: "127.0.0.1", port: 18173 }, ask);
    const end = (how: string): void => {
      socket.destroy();
      done(
        [...said, `${how} after ${String(Date.now() - from)} ms`].join("\n"),
      );
    };
    socket.on("data", (d) => said.push(String(d).split("\r\n")[0] ?? ""));
    socket.on("error", () => undefined);
    socket.on("close", () => end("closed"));
    setTimeout(ask, 9_000);
    setTimeout(() => end("still open"), 20_000);
  });
  check(
    "a connection the app closed while idle is closed outside too",
    { code: null, out: idle },
    idle.startsWith("HTTP/1.1 200") && idle.includes("closed after"),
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
});
