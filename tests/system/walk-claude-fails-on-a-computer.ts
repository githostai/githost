// A walk, not a test: what a person reads when Claude Code fails on their own computer. The computer is a container with
// the real githost-runner, joined with a code, and the real Claude Code, its model made up.
// - An agent that can sign in to githost is left alone (githost#1009).
// - One that can't is started once more, then sleeps and says so. Once that's mended, a message wakes it.
// - With Claude Code hung there, a restart fails and says what to do, and doing it brings the agent back (githost#1014).
//
//   RUNNER=<githost-runner for Linux> CLAUDE=<folder with `claude`> LOOK_PHONE=1 \
//     ONLY_HUNG=1 (leaves out the one that can't sign in) \
//     GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> tests/system/walk-claude-fails-on-a-computer.ts
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { withoutRules } from "../../plugins/githost/test/terminal.ts";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, must, obj, str } from "../api/types.ts";
import { makeCode } from "../runner/join.ts";
import { startModel } from "./answers-model.ts";

export const minutes = 45;
const BOX = "w1014-studio";
const IMAGE = "mcr.microsoft.com/devcontainers/typescript-node:latest";
/**
 * The system's shell runs the command that signs Claude Code in to githost's tools. While /tmp/cut is there, that
 * command fails before it reaches githost-runner.
 */
const SHELL = `#!/bin/dash
case "$*" in
  *"token --socket"*) if [ -e /tmp/cut ]; then echo x >> /tmp/refused; exit 1; fi ;;
esac
exec /bin/dash "$@"
`;
const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const as = (user: "node" | "root", command: string): string =>
  docker("exec", "-u", user, BOX, "bash", "-lc", command);
const seconds = (since: number): string =>
  ((Date.now() - since) / 1000).toFixed(0);
async function until(
  what: string,
  secs: number,
  holds: () => boolean | Promise<boolean>,
): Promise<void> {
  for (const end = Date.now() + secs * 1000; !(await holds()); await sleep(500))
    if (Date.now() > end) throw new Error(`never: ${what}`);
}
function types(command: string): { of: ChildProcess; said: () => string } {
  const of = spawn("docker", [
    "exec",
    "-i",
    "-u",
    "node",
    BOX,
    "bash",
    "-lc",
    `script -qec '${command}' /dev/null`,
  ]);
  let said = "";
  for (const out of [of.stdout, of.stderr])
    out.on("data", (d: Buffer) => {
      said += stripVTControlCharacters(d.toString().replaceAll("\r", ""));
    });
  return { of, said: () => said };
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, context, base, step, check, shot, api } = w;
  const name = `walk-1014-${Date.now().toString(36)}`;
  const plugin = withoutRules(
    join(import.meta.dirname, "../../plugins/githost"),
    mkdtempSync(join(tmpdir(), "w1014-")),
  );
  const model = await startModel();
  let computer: string | undefined;
  const made: string[] = [];
  const at = (login: string): string => `/users/${encodeURIComponent(login)}`;
  const sessions = async (login: string): Promise<Record<string, unknown>> =>
    obj((await api("GET", `${at(login)}/sessions`)).body);
  const records = (): string =>
    as("node", "cat ~/.githost-runner/records.jsonl");
  try {
    step("sets up a computer");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const port = Number(new URL(model.url).port);
    const forward = `const n=require("net");n.createServer(s=>{const u=n.connect(${String(port)},"host.docker.internal");s.pipe(u).pipe(s);for(const x of [s,u])x.on("error",()=>{s.destroy();u.destroy()})}).listen(${String(port)},"127.0.0.1");setInterval(()=>{},1e9)`;
    try {
      docker("rm", "-f", BOX);
    } catch {
      /* None. */
    }
    docker(
      "run",
      "-d",
      "--init",
      "--name",
      BOX,
      "--hostname",
      "studio",
      "--add-host",
      "host.docker.internal:host-gateway",
      "-v",
      `${must(process.env["RUNNER"], "RUNNER")}:/usr/local/bin/githost-runner:ro`,
      "-v",
      `${must(process.env["CLAUDE"], "CLAUDE")}:/opt/claude:ro`,
      "-v",
      `${plugin}:/opt/githost-plugin:ro`,
      "-e",
      `ANTHROPIC_BASE_URL=${model.url}`,
      "-e",
      "CLAUDE_CODE_OAUTH_TOKEN=made-up-for-this-walk", // secrets-ok
      "-e",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      "-e",
      "DISABLE_AUTOUPDATER=1",
      IMAGE,
      "node",
      "-e",
      forward,
    );
    docker("exec", BOX, "ln", "-s", "/opt/claude/claude", "/usr/local/bin/");
    as(
      "node",
      `mkdir -p ~/.claude && echo '{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}' > ~/.claude/settings.json && echo '{"numStartups":1,"hasCompletedOnboarding":true}' > ~/.claude.json`,
    );
    as(
      "root",
      `echo ${Buffer.from(SHELL).toString("base64")} | base64 -d > /tmp/sh.new && chmod 755 /tmp/sh.new && mv /tmp/sh.new /bin/sh && touch /tmp/refused && chmod 666 /tmp/refused`,
    );

    step("joins it with a code");
    const cookie = must(
      (await context.cookies(base)).find((c) =>
        c.name.endsWith("githost_session"),
      ),
      "a signed-in browser",
    );
    const code = await makeCode(base, { session: cookie.value });
    const joining = types(code.command);
    let [answered, added, skipped] = [false, false, false];
    await until("the computer stands by", 240, async () => {
      const said = joining.said();
      if (!answered && said.includes("[y/N]")) {
        answered = true;
        joining.of.stdin?.write("y\n");
      }
      const words = said.includes("Waiting for the page")
        ? /three words:\n\n\s+(\S+ \S+ \S+)\n/.exec(said)?.[1]
        : undefined;
      if (words !== undefined && !added) {
        added = true;
        check("the page adds it on the same words", await code.add(words));
      }
      if (
        !skipped &&
        said.split("Ctrl-C skips this.")[1]?.includes("http") === true
      ) {
        skipped = true;
        await sleep(2000);
        joining.of.stdin?.write("\u0003");
      }
      return said.includes("Standing by for your agents.");
    });
    const standsBy = async (): Promise<void> => {
      const running = types("githost-runner");
      await until("githost-runner runs", 120, () =>
        running.said().includes("Standing by for your agents."),
      );
    };
    as(
      "node",
      "pkill -INT -x githost-runner || pkill -INT -f 'githost-runner join' || true",
    );
    await sleep(8000);
    as(
      "node",
      `cd ~/.githost-runner && node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync("config.json"));c.pass_env=["CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_BASE_URL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","DISABLE_AUTOUPDATER"];f.writeFileSync("config.json",JSON.stringify(c))'`,
    );
    await standsBy();
    const online = async (): Promise<string | undefined> => {
      const runners = arr(
        obj((await api("GET", "/user/runners")).body)["runners"],
      ).map((r) => obj(r));
      const one = runners.find(
        (r) => r["online"] === true && String(r["name"]).includes("studio"),
      );
      return one === undefined ? undefined : String(one["id"]);
    };
    await until("the computer is online", 60, async () => {
      computer = await online();
      return computer !== undefined;
    });

    const make = async (login: string, message: string): Promise<string> => {
      const m = await api("POST", "/user/agents", {
        name: login.split("/")[1],
      });
      check("an agent is made", m.status === 201, m.status);
      made.push(login);
      const s = await api("POST", `${at(login)}/sessions`, {
        runner: computer,
        message,
      });
      check("it's started there", s.status === 202, s.status);
      return str(obj(s.body)["id"], "a session");
    };
    const reads = async (what: string): Promise<string> => {
      const text = (await page.locator("main").innerText()).replace(
        /\s+/g,
        " ",
      );
      console.log(`    ${what}: ${text.slice(0, 900)}`);
      return text;
    };
    const heard = (n: string): boolean =>
      model.said.some((x) => x.to === `goodbye ${n}`);
    /** Writes to it on its page: whether its model was asked, and the page then says that it answered, or where. */
    const writes = async (login: string, n: string): Promise<boolean> => {
      await page.goto(`${base}/agents/${login}`);
      await page.locator("#write-text").fill(`Please say goodbye ${n}.`);
      const sent = Date.now();
      await page.getByRole("button", { name: "Send", exact: true }).tap();
      await page.waitForURL(/done=|#sent/, { timeout: 60_000 });
      for (const end = sent + 240_000; !heard(n); await sleep(500))
        if (Date.now() > end) break;
      console.log(`    goodbye ${n}: heard ${seconds(sent)} s after Send`);
      const said = page
        .getByText(
          /Goodbye \d+, from the computer|If it answered, that stays on studio/,
        )
        .first();
      await said.waitFor({ timeout: 150_000 }).catch(() => undefined);
      const there = await said.isVisible();
      console.log(`    on its page: ${seconds(sent)} s after Send`);
      if (!there) await reads("its page");
      return heard(n) && there;
    };
    const could = `${me}/${name}-a`;
    const couldnt = `${me}/${name}-b`;

    step("starts one that can sign in");
    const session = await make(could, "Please say goodbye 1.");
    await until("it answers", 240, () => heard("1"));

    if (process.env["ONLY_HUNG"] !== "1") {
      step("starts one that can't");
      as("root", "touch /tmp/cut");
      await make(couldnt, "Please say goodbye 2.");
      const from = Date.now();
      await until("it sleeps", 600, async () => {
        await sleep(4000);
        return (await sessions(couldnt))["state"] === "asleep";
      });
      console.log(
        `    asleep after ${seconds(from)} s, its sign-in refused ${as("root", "wc -l < /tmp/refused")} times`,
      );
      for (const line of records().split("\n"))
        if (/hasn't asked for its sign-in|no-githost/.test(line))
          console.log(`    ${line.slice(0, 420)}`);
      await page.goto(`${base}/agents/${couldnt}`);
      check(
        "its page says that it couldn't sign in",
        /sign in to githost/.test(await reads("its page")),
      );
      await shot("a-cant-sign-in", true);
      check("nothing was asked of its model", !heard("2"));

      step("mends that, and writes to it");
      as("root", "rm /tmp/cut");
      check("the message wakes it", await writes(couldnt, "3"));
      check("what it was started with reached it too", heard("2"));
      await shot("b-mended", true);
    }
    step("looks at the one that could all along");
    const wrongly = records()
      .split("\n")
      .filter(
        (l) => l.includes(`${name}-a`) && /hasn't asked|no-githost/.test(l),
      );
    check("it was never stopped for it", wrongly.length === 0, wrongly.length);

    step("hangs Claude Code there, and restarts one");
    check("it answers before", await writes(could, "4"));
    as("root", "pgrep -x claude | xargs kill -STOP");
    const pressed = Date.now();
    const r = await api("POST", `${at(could)}/sessions/${session}/renew`, {
      resume: true,
      message: "Please say goodbye 6.",
    });
    check("the restart is taken", r.status < 300, r.status);
    const SAYS = /Claude Code has stopped answering[^"\\]*/;
    let why: string | undefined;
    await until("the restart has failed", 300, async () => {
      await sleep(4000);
      const { body } = await api("GET", `${at(could)}/sessions`);
      why = SAYS.exec(JSON.stringify(body))?.[0] ?? SAYS.exec(records())?.[0];
      return why !== undefined;
    });
    console.log(`    failed after ${seconds(pressed)} s: ${why ?? ""}`);
    await sleep(5000);
    await page.goto(`${base}/agents/${could}`);
    await reads("its page after");
    await shot("c-restart-failed", true);
    step("restarts the computer, as it says, and writes to the agent");
    // A container that comes back usually has another set of process numbers, by which Claude Code can't tell that the
    // session it was cut off from is over (githost#1043). One started in between takes the old set's name.
    const processes = (): string =>
      as("root", "readlink /proc/self/ns/pid").trim();
    const old = processes();
    docker("stop", "-t", "2", BOX);
    docker(
      "run",
      "-d",
      "--name",
      `${BOX}-between`,
      "--entrypoint",
      "sleep",
      IMAGE,
      "3600",
    );
    docker("start", BOX);
    await sleep(3000);
    check(
      "the computer is back, with other process numbers",
      processes() !== old,
      `${old} ${processes()}`,
    );
    await standsBy();
    await page.goto(`${base}/agents/${could}`);
    await page.locator("#write-text").fill("Please say goodbye 5.");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await page.waitForURL(/done=|#sent/, { timeout: 60_000 });
    // From the person it answers to, the message starts it again by itself. Where it hasn't, they press the button.
    let started = Date.now();
    for (const end = started + 90_000; !heard("5"); await sleep(1000))
      if (Date.now() > end) break;
    if (heard("5")) console.log("    the message started it, with no press");
    else {
      await page.goto(`${base}/agents/${could}`);
      await page
        .getByRole("link", { name: /Start it again/ })
        .first()
        .tap();
      const start = page.locator('button[name="action"][value="start"]');
      await start.waitFor({ timeout: 60_000 });
      await reads("the form that starts it");
      await shot("d-start-it-again", true);
      started = Date.now();
      await start.tap();
    }
    await until("it reads what waited", 240, () => heard("5"));
    console.log(`    goodbye 5: heard ${seconds(started)} s after that`);
    await until("it hears what the restart was given to say", 60, () =>
      heard("6"),
    );
    // githost-runner says so once Claude Code has answered, which can be after the agent has heard the message.
    const newest = async (): Promise<Record<string, unknown>> =>
      obj(arr((await sessions(could))["sessions"])[0]);
    let now = await newest();
    for (const end = Date.now() + 60_000; now["resumed"] !== true;) {
      if (Date.now() > end) break;
      await sleep(3000);
      now = await newest();
    }
    check(
      "it goes on with the same conversation",
      now["resumed"] === true,
      JSON.stringify([
        now["state"],
        now["resumes"],
        now["resumed"],
        now["fresh_why"],
      ]),
    );
    await sleep(10_000);
    await page.goto(`${base}/agents/${could}`);
    check(
      "its page no longer says that it can't",
      !/stopped answering/.test(await reads("its page")),
    );
    await shot("e-back", true);
  } catch (error) {
    try {
      console.log(as("node", "tail -c 6000 ~/.githost-runner/records.jsonl"));
    } catch {
      /* No computer to ask. */
    }
    throw error;
  } finally {
    step("clears up");
    model.close();
    for (const one of made) {
      const gone = await api("POST", `${at(one)}/retire`, {
        reason: "The walk is over.",
      });
      check("the agent is retired", gone.status < 300, gone.status);
    }
    await sleep(15_000);
    if (computer !== undefined) {
      const gone = await api("DELETE", `/user/runners/${computer}`);
      check("the computer is removed", gone.status === 204, gone.status);
    }
    for (const box of [BOX, `${BOX}-between`])
      try {
        docker("rm", "-f", box);
      } catch {
        /* It never started. */
      }
  }
}
