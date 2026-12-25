// A walk, not a test: a person writes to an agent of theirs that works on their own computer, and reads its answers on
// its page on a phone (githost#874, on a joined computer). The computer is a container with the real githost-runner,
// joined with a code, and the real Claude Code, its model made up. It prints when each answer was written and when the
// page, never reloaded by hand, had it. ONLY_MIDDLE=1 tries only the question in the middle of work.
//
//   RUNNER=<githost-runner for Linux> CLAUDE=<folder with `claude`> LOOK_PHONE=1 \
//     GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> tests/system/walk-answers-on-a-computer.ts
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

export const minutes = 50;
const BOX = "w874-studio";
const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const inside = (command: string): string =>
  docker("exec", "-u", "node", BOX, "bash", "-lc", command);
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
  const name = `walk-874-${Date.now().toString(36)}`;
  const plugin = withoutRules(
    join(import.meta.dirname, "../../plugins/githost"),
    mkdtempSync(join(tmpdir(), "w874-")),
  );
  const model = await startModel();
  let computer: string | undefined;
  const made: string[] = [];
  const at = (login: string): string => `/users/${encodeURIComponent(login)}`;
  const state = async (login: string): Promise<string> =>
    String(obj((await api("GET", `${at(login)}/sessions`)).body)["state"]);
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
      "mcr.microsoft.com/devcontainers/typescript-node:latest",
      "node",
      "-e",
      forward,
    );
    docker("exec", BOX, "ln", "-s", "/opt/claude/claude", "/usr/local/bin/");
    inside(
      `mkdir -p ~/.claude && echo '{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}' > ~/.claude/settings.json && echo '{"numStartups":1,"hasCompletedOnboarding":true}' > ~/.claude.json`,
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
    const restart = async (set: string): Promise<void> => {
      inside(
        "pkill -INT -x githost-runner || pkill -INT -f 'githost-runner join' || true",
      );
      await sleep(8000);
      inside(
        `cd ~/.githost-runner && node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync("config.json"));${set}c.pass_env=["CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_BASE_URL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","DISABLE_AUTOUPDATER"];f.writeFileSync("config.json",JSON.stringify(c))'`,
      );
      const running = types("githost-runner");
      await until("githost-runner runs", 120, () =>
        running.said().includes("Standing by for your agents."),
      );
    };
    await restart("");
    const listed = async (): Promise<Record<string, unknown>[]> =>
      arr(obj((await api("GET", "/user/runners")).body)["runners"])
        .map((r) => obj(r))
        .filter(
          (r) => r["removed_at"] === undefined || r["removed_at"] === null,
        );
    console.log(
      `    ${JSON.stringify((await listed()).map((r) => [r["id"], r["name"], r["online"]]))}`,
    );
    await until("the computer is online", 60, async () =>
      (await listed()).some(
        (r) => r["online"] === true && String(r["name"]).includes("studio"),
      ),
    );
    const mine = (await listed()).filter((r) =>
      String(r["name"]).includes("studio"),
    );
    computer = String(
      must(
        mine.find((r) => r["online"] === true),
        "the computer",
      )["id"],
    );

    const make = async (login: string, message: string): Promise<void> => {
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
    };
    const main = async (): Promise<string> =>
      (await page.locator("main").innerText()).replace(/\s+/g, " ");
    const send = async (words: string): Promise<number> => {
      await page.locator("#write-text").fill(words);
      const t = Date.now();
      await page.getByRole("button", { name: "Send", exact: true }).tap();
      await page.waitForURL(/done=|#sent/, { timeout: 60_000 });
      return t;
    };
    /** Sends `words`, follows its page without reloading it, and says what was there when. */
    const ask = async (
      what: string,
      to: string,
      words: string,
      expects: RegExp,
      limit = 180,
    ): Promise<boolean> => {
      const sent = await send(words);
      const under = page
        .locator(".on-note, .sx-item", { hasText: words })
        .first();
      let [was, shown] = ["", 0];
      for (
        const end = sent + limit * 1000;
        Date.now() < end;
        await sleep(400)
      ) {
        const now = (
          await under
            .locator("[data-answer]")
            .allInnerTexts()
            .catch(() => [])
        )
          .join(" / ")
          .replace(/\s+/g, " ")
          .slice(0, 110);
        if (now !== was) {
          console.log(
            `    ${((Date.now() - sent) / 1000).toFixed(0)} s: ${now === "" ? "(nothing)" : now}`,
          );
          was = now;
        }
        if (expects.test(now)) {
          shown = Date.now();
          break;
        }
      }
      const said = model.said.find((s) => s.to === to);
      const s = (n: number | undefined): string =>
        n === undefined || n === 0
          ? "never"
          : `${((n - sent) / 1000).toFixed(0)} s`;
      check(
        `${what}: heard ${s(said?.heard)}, answered ${s(said?.answered)}, on the page ${s(shown)}`,
        shown > 0,
      );
      if (shown === 0)
        console.log(`    page: ${(await main()).slice(0, 1500)}`);
      return shown > 0;
    };
    const asleep = async (login: string): Promise<void> => {
      const from = Date.now();
      await until("it's asleep", 900, async () => {
        await sleep(6000);
        return (await state(login)) === "asleep";
      });
      console.log(
        `    asleep after ${((Date.now() - from) / 1000).toFixed(0)} s`,
      );
    };

    const only = process.env["ONLY_MIDDLE"] === "1";
    if (!only) {
      step("writes to one whose Claude sign-in has no word on data rules");
      const plain = `${me}/${name}-a`;
      await make(plain, "Say you're ready.");
      await until(
        "it runs",
        240,
        async () => (await state(plain)) === "running",
      );
      await page.goto(`${base}/agents/${plain}`);
      await ask(
        "kept on the computer",
        "goodbye 1",
        "Please say goodbye 1.",
        // Its words never come. githost hears that they stay up to two minutes later (answers.ts BEGINS_ARRIVING_MS).
        /If it answered, that stays on studio/,
        150,
      );
      await shot("a-kept-there", true);
      console.log(`    page: ${(await main()).slice(0, 2500)}`);
    }
    step("gives the computer a sign-in that says no rule applies");
    await restart('c.plugin_dir="/opt/githost-plugin";');
    const it = `${me}/${name}-b`;
    await make(it, "Say you're ready.");
    await page.goto(`${base}/agents/${it}`);
    if (!only) {
      await ask(
        "a long one just after a first start",
        "at length 2",
        "Tell me about the beds at length 2.",
        /Here is each bed/,
        240,
      );
      await shot("b-first-long", true);
      await ask(
        "a short one, awake",
        "goodbye 3",
        "Please say goodbye 3.",
        /Goodbye 3/,
      );
      for (const n of [4, 5, 6]) {
        step(`waits for it to sleep, then sends goodbye ${String(n)}`);
        await asleep(it);
        await page.goto(`${base}/agents/${it}`);
        await ask(
          "a short one, asleep",
          `goodbye ${String(n)}`,
          `Please say goodbye ${String(n)}.`,
          new RegExp(`Goodbye ${String(n)}`),
        );
      }
      await shot("c-woken", true);
      step("a long one that wakes it");
      await asleep(it);
      await page.goto(`${base}/agents/${it}`);
      await ask(
        "a long one, asleep",
        "at length 7",
        "Tell me about the beds at length 7.",
        /Here is each bed/,
      );
      await page.getByRole("link", { name: "Read the rest" }).first().tap();
      await page.waitForURL(/\/sessions\//);
      const last = page.getByText("The last line of at length 7.");
      await last.waitFor({ timeout: 20_000 }).catch(() => undefined);
      check("Read the rest shows its end", await last.isVisible());
      await shot("d-rest");
    }
    step("a question in the middle of work");
    await page.goto(`${base}/agents/${it}`);
    const work = Array.from(
      { length: 5 },
      (_, i) =>
        `CALL Bash ${JSON.stringify({ command: `sleep 20; echo step-${String(i + 1)}`, description: `Step ${String(i + 1)}` })}`,
    ).join("\n");
    await api("POST", `${at(it)}/messages`, {
      text: `Please count the beds, step by step.\n${work}`,
    });
    await sleep(25_000);
    await page.goto(`${base}/agents/${it}`);
    await ask(
      "a question in the middle of work",
      "question 8",
      "One question 8: is bed 4 worth another count?",
      /Answer 8/,
      200,
    );
    await shot("e-in-the-middle", true);
    const finished = page.getByText("The work is finished.");
    await finished
      .first()
      .waitFor({ timeout: 180_000 })
      .catch(() => undefined);
    check(
      "the end of the work is on the page too",
      await finished.first().isVisible(),
    );
    await shot("f-finished", true);
  } catch (error) {
    try {
      console.log(
        inside(
          "tail -c 2000 ~/.githost-runner/records.jsonl; claude agents --json",
        ).slice(0, 4000),
      );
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
    try {
      docker("rm", "-f", BOX);
    } catch {
      /* It never started. */
    }
  }
}
