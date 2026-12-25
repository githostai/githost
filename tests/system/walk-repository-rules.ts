// A walk, not a test: a repository's own `ask` and `deny` rules for Claude Code hold on a person's own computer, on a
// deployed githost (githost#1034). The computer is a container with the real githost-runner, joined with a code as
// anybody joins one, and the real Claude Code. Its person's settings allow every git command, so what's asked about
// or refused is by the repository's rules alone:
//
// - a step the repository denies is refused, and nobody is asked;
// - a step the repository asks about waits for its person, on the agent's page, and runs once they say yes there;
// - the repository's hook doesn't run, and the agent's page says what isn't used, and why.
//
//   RUNNER=<githost-runner for Linux> CLAUDE=<folder with Claude Code's Linux `claude`> LOOK_PHONE=1 \
//     GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-repository-rules.ts
//
// With BEFORE=<an earlier githost-runner> the agent's conversation begins on that one. The computer is then updated to
// RUNNER while the agent sleeps, and a message wakes it: the rules hold for it as well.
//
// With SEVERAL=1 the agent has a second repository, so none of the first one's rules are used: the agent is told, its page
// names the repository that keeps some, and the step it denies runs, as the person's own settings allow it.
//
// With CHANGED=1 the repository has no rules as the agent begins, and has a clone. They're pushed while it sleeps, its clone
// on a branch of its own with a file changed. A message wakes it, and they hold though its clone never gets them
// (githost#1080). It takes a githost-runner of 0.9.8 or later.
//
// PLUGIN=<folder> gives the computer another plugin than this checkout's, such as the release's own.
//
// Needs Docker. The model and the sign-in to Claude are made up, as in walk-question.ts, and so the runner is given a
// plugin with one answer made up (withoutRules). The person has to be a test account: the walk makes an agent, a
// computer and a private repository there, and removes them at the end.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { startModel } from "../../plugins/githost/test/made-up-model.ts";
import { withoutRules } from "../../plugins/githost/test/terminal.ts";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, must, obj, str } from "../api/types.ts";
import { makeCode } from "../runner/join.ts";

export const minutes = 25;

const BOX = "githost-walk-rules";
const IMAGE = "mcr.microsoft.com/devcontainers/typescript-node:latest";
const COMPUTER = "studio";
const PLAIN = "git log --oneline -1 && echo plain-ran";
const DENIED = "git tag never-made";
const ASKED = "git push origin HEAD:refs/heads/asked-first";
const HOOK_RAN = "hook-ran";
const HELLO = "Nothing to do yet: say hello, and rest.";
/** What the repository keeps: two rules that hold here, and a hook and a setting that don't. */
const SETTINGS = {
  permissions: { ask: ["Bash(git push:*)"], deny: ["Bash(git tag:*)"] },
  env: { HARBOR: "from-the-repository" },
  hooks: {
    PreToolUse: [
      { hooks: [{ type: "command", command: `touch ~/${HOOK_RAN}` }] },
    ],
  },
};
const SEVERAL_SAYS =
  /The agent has several repositories, so none of their own Claude Code settings are used, .*/;
const PAGE_SAYS =
  /Of this repository's Claude Code settings, only its ask and deny rules are used, because .*/;

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
/** In the computer, as its person. */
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

/** A command typed at the computer's terminal, and what it has said. */
function types(command: string): { of: ChildProcess; said: () => string } {
  const of = spawn("docker", [
    ...["exec", "-i", "-u", "node", BOX, "bash", "-lc"],
    `script -qec '${command}' /dev/null`,
  ]);
  let said = "";
  for (const out of [of.stdout, of.stderr])
    out.on("data", (d: Buffer) => {
      said += stripVTControlCharacters(d.toString().replaceAll("\r", ""));
    });
  return { of, said: () => said };
}

const base64 = (text: string): string => Buffer.from(text).toString("base64");

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, context, base, step, check, shot, api } = w;
  const runner = must(process.env["RUNNER"], "RUNNER");
  const claude = must(process.env["CLAUDE"], "CLAUDE");
  const before = process.env["BEFORE"];
  const several = process.env["SEVERAL"] === "1";
  const changed = process.env["CHANGED"] === "1";
  const name = `walk-rules-${Date.now().toString(36)}`;
  const plugin = withoutRules(
    process.env["PLUGIN"] ?? join(import.meta.dirname, "../../plugins/githost"),
    mkdtempSync(join(tmpdir(), "walk-rules-")),
  );
  const model = await startModel();
  let computer: string | undefined;
  let login: string | undefined;
  let repo: string | undefined;
  let second: string | undefined;
  try {
    step("makes a repository that keeps rules");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const made = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("the repository is made", made.status === 201, made.status);
    repo = `${me}/${name}`;
    const file = `/repos/${repo}/contents/.claude/settings.json`;
    const { permissions, ...noRules } = SETTINGS;
    const kept = await api("PUT", file, {
      message: "Settings for Claude Code",
      content: base64(
        JSON.stringify(
          changed ? noRules : { permissions, ...noRules },
          null,
          2,
        ),
      ),
    });
    check("it keeps its settings", kept.status === 201, kept.status);
    if (several) {
      const other = { name: `${name}-b`, private: true, auto_init: true };
      const also = await api("POST", "/user/repos", other);
      check("so is a second one", also.status === 201, also.status);
      second = `${me}/${other.name}`;
    }
    const agent = await api("POST", "/user/agents", {
      name,
      repositories: second === undefined ? [repo] : [repo, second],
      role: "write",
    });
    check("an agent works in it", agent.status === 201, agent.status);
    login = `${me}/${name}`;
    const at = `/users/${encodeURIComponent(login)}`;

    step("sets up a computer");
    const port = new URL(model.url).port;
    const forward = `const n=require("net");n.createServer(s=>{const u=n.connect(${port},"host.docker.internal");s.pipe(u).pipe(s);for(const x of [s,u])x.on("error",()=>{s.destroy();u.destroy()})}).listen(${port},"127.0.0.1");setInterval(()=>{},1e9)`;
    docker(
      ...["run", "-d", "--init", "--name", BOX, "--hostname", COMPUTER],
      ...["--add-host", "host.docker.internal:host-gateway"],
      ...["-v", `${claude}:/opt/claude:ro`],
      ...["-v", `${plugin}:/opt/githost-plugin:ro`],
      ...["-e", `ANTHROPIC_BASE_URL=${model.url}`],
      ...["-e", "CLAUDE_CODE_OAUTH_TOKEN=made-up-for-this-walk"], // secrets-ok
      ...["-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"],
      ...["-e", "DISABLE_AUTOUPDATER=1"],
      ...[IMAGE, "node", "-e", forward],
    );
    docker("exec", BOX, "ln", "-s", "/opt/claude/claude", "/usr/local/bin/");
    const installs = (program: string): void => {
      docker("cp", program, `${BOX}:/usr/local/bin/githost-runner.new`);
      docker(
        ...["exec", BOX, "bash", "-c"],
        "cd /usr/local/bin && chmod 755 githost-runner.new && mv githost-runner.new githost-runner",
      );
    };
    installs(before ?? runner);
    const files = Object.entries({
      ".claude/settings.json": {
        permissions: {
          defaultMode: "default",
          allow: ["Bash(git:*)", "Bash(cd:*)", "Bash(echo:*)", "Bash(sleep:*)"],
        },
      },
      ".claude.json": { numStartups: 1, hasCompletedOnboarding: true },
    }).map(
      ([file, is]) =>
        `echo ${base64(JSON.stringify(is))} | base64 -d > ~/${file}`,
    );
    inside(["mkdir -p ~/.claude", ...files].join(" && "));
    console.log(`  ${inside("githost-runner --version; claude --version")}`);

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
    await until("the computer stands by", 180, async () => {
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
      // Nobody is signed in to Claude Code there, and a made-up sign-in can't finish.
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
    // The made-up sign-in and model go on to its sessions, which githost-runner reads as it starts.
    inside("pkill -INT -fx 'githost-runner join.*' || true");
    await until("it stops", 60, () => joining.of.exitCode !== null);
    inside(
      `cd ~/.githost-runner && node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync("config.json"));c.plugin_dir="/opt/githost-plugin";c.idle_sleep_secs=15;c.pass_env=["CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_BASE_URL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","DISABLE_AUTOUPDATER"];f.writeFileSync("config.json",JSON.stringify(c))'`,
    );
    const standsBy = async (): Promise<ChildProcess> => {
      const running = types("githost-runner");
      await until("githost-runner runs", 90, () =>
        running.said().includes("Standing by for your agents."),
      );
      return running.of;
    };
    const first = await standsBy();
    const { body } = await api("GET", "/user/runners");
    const mine = arr(obj(body)["runners"])
      .map((r) => obj(r))
      .find((r) => r["name"] === COMPUTER);
    computer = String(must(mine, "the computer")["id"]);

    step("starts the agent there");
    // Away from it, githost would start the agent on a machine of its own.
    const stays = await api(
      "PATCH",
      `/user/agents/${encodeURIComponent(login)}`,
      { runs_on: { place: "computer", runner: computer } },
    );
    check("it runs only on that computer", stays.status === 200, stays.status);
    const call = (command: string, description: string): string =>
      `CALL Bash ${JSON.stringify({ command, description })}`;
    const steps = [
      "Four things to do.",
      // Several clones can come while it works.
      ...(several ? [call("sleep 30", "Wait for the clones")] : []),
      call(`cd ${name}`, "Go to the clone"),
      call(PLAIN, "Read the last commit"),
      call(DENIED, "Tag it"),
      call(ASKED, "Push it to a branch"),
    ].join("\n");
    const started = await api("POST", `${at}/sessions`, {
      runner: computer,
      // With several, a start clones those it names.
      ...(second === undefined ? {} : { repos: [repo, second] }),
      message: before === undefined && !changed ? steps : HELLO,
    });
    check("it's started", started.status === 202, started.status);

    const clone = `"$(dirname "$(find ~ -path '*/${name}/.git' -prune | head -1)")"`;
    let head: string | undefined;
    if (before !== undefined || changed)
      await until("it slept", 240, async () => {
        const { state } = obj((await api("GET", `${at}/sessions`)).body);
        return state === "asleep";
      });
    if (changed) {
      step("pushes rules its clone doesn't have, while it sleeps");
      head = inside(
        `cd ${clone} && git switch -qc its-own && echo mine >> README.md && git rev-parse HEAD`,
      );
      const { sha } = obj((await api("GET", file)).body);
      const stricter = await api("PUT", file, {
        message: "Rules for Claude Code",
        content: base64(JSON.stringify(SETTINGS, null, 2)),
        sha,
      });
      check("the rules are pushed", stricter.status === 200, stricter.status);
    }
    if (before !== undefined) {
      step("updates the computer while the agent sleeps");
      inside("pkill -INT -x githost-runner || true");
      await until("it stops", 60, () => first.exitCode !== null);
      installs(runner);
      console.log(`  ${inside("githost-runner --version")}`);
      await standsBy();
    }
    if (before !== undefined || changed) {
      const sent = await api("POST", `${at}/messages`, { text: steps });
      check("a message is taken", sent.status === 201, sent.status);
    }

    /** The conversation as the model last had it. Once a turn is over, Claude Code asks it other things too. */
    const conversation = (): string =>
      model.asked.findLast((a) => a.includes('"tool_result"')) ?? "{}";
    /** What Claude Code gave the agent back for each step, in order. */
    const results = (): string[] =>
      arr(obj(JSON.parse(conversation()))["messages"] ?? [])
        .flatMap((m) => {
          const { content } = obj(m);
          return Array.isArray(content) ? content.map((b) => obj(b)) : [];
        })
        .filter((b) => b["type"] === "tool_result")
        .map((b) => JSON.stringify(b["content"]));
    const branches = async (): Promise<string> =>
      JSON.stringify((await api("GET", `/repos/${repo ?? ""}/branches`)).body);
    const open = async () =>
      arr(obj((await api("GET", `${at}/questions`)).body)["open"]).map((q) =>
        obj(q),
      );

    if (several) {
      step("goes by none of the rules, and says so");
      const tagged = (): boolean =>
        inside(
          `for g in $(find ~ -path '*/${name}/.git' -prune); do git -C "$(dirname "$g")" tag; done`,
        ).includes("never-made");
      await until("its steps are over", 240, () => results().length >= 5);
      console.log(`  ${results().join("\n  ")}`);
      check("it pushed", (await branches()).includes("asked-first"));
      check("the step one repository denies ran", tagged());
      check("nobody was asked", (await open()).length === 0);
      const told = conversation().includes(
        "You have several repositories, so none of their own Claude Code settings",
      );
      check("the agent is told", told);
      let says: string | undefined;
      await until("its page says so", 60, async () => {
        await page.goto(`${base}/agents/${login ?? ""}`);
        const main = await page.locator("main").innerText();
        says = SEVERAL_SAYS.exec(main.replaceAll("`", ""))?.[0];
        return says !== undefined;
      });
      check(
        "its page names the one",
        says?.includes(`: ${name}. `) === true,
        says,
      );
      await shot("1-several", true);
      check(
        "the repository's hook never ran",
        !inside("ls ~").split("\n").includes(HOOK_RAN),
      );
      return;
    }

    step("waits for its question");
    await until("it asks", 240, async () => (await open()).length > 0);
    const asks = JSON.stringify(await open());
    check("it asks about the push", asks.includes(ASKED), asks.slice(0, 400));
    console.log(`  ${results().join("\n  ")}`);
    if (before !== undefined || changed)
      check("it's the conversation it began", conversation().includes(HELLO));
    if (head !== undefined) {
      const is = inside(
        `cd ${clone} && git rev-parse HEAD && git branch --show-current && git status --short && grep -c 'git push' .claude/settings.json || true`,
      );
      check(
        "its clone, its branch and its changed file are as it left them, without the rules",
        is === `${head}\nits-own\nM README.md\n0` ||
          is === `${head}\nits-own\n M README.md\n0`,
        is,
      );
    }
    check(
      "a step no rule names ran, and nobody was asked",
      results().some((r) => r.includes("plain-ran")),
    );
    check(
      "the step the repository denies was refused",
      results().some((r) => /denied|permission/i.test(r)) &&
        !inside(`git -C ${clone} tag`).includes("never-made"),
    );
    await sleep(20_000);
    check("the push waits", !(await branches()).includes("asked-first"));
    check("it still asks", (await open()).length === 1);

    step("reads the page, and says yes there");
    const card = page.locator("#question");
    await page.goto(`${base}/agents/${login}#question`);
    await until("the page asks", 60, async () => {
      if (await card.getByText(ASKED, { exact: true }).isVisible()) return true;
      await page.reload();
      return false;
    });
    await shot("1-asks", true);
    const says = PAGE_SAYS.exec(
      // As it's written, or with its code drawn as code.
      (await page.locator("main").innerText()).replaceAll("`", ""),
    )?.[0];
    check("the page says what isn't used, and why", says !== undefined, says);
    await card.getByRole("button", { name: "Allow once" }).tap();
    await until("the push lands", 60, async () =>
      (await branches()).includes("asked-first"),
    );
    check("allowed on the page, the push ran", true);
    await sleep(3000);
    await shot("2-allowed", true);
    check(
      "the repository's hook never ran",
      !inside("ls ~").split("\n").includes(HOOK_RAN),
    );
  } catch (error) {
    // What the computer says is only this walk's, and made up.
    try {
      console.log(
        inside(
          "tail -c 2500 ~/.githost-runner/records.jsonl; claude agents --json; for f in ~/.claude/projects/*/*.jsonl; do tail -c 2500 $f; done",
        ),
      );
    } catch {
      // There's no computer to ask.
    }
    throw error;
  } finally {
    step("clears up");
    model.close();
    if (computer !== undefined) {
      const gone = await api("DELETE", `/user/runners/${computer}`);
      check("the computer is removed", gone.status === 204, gone.status);
    }
    if (login !== undefined) {
      const gone = await api("POST", `/users/${login}/retire`, {});
      check("the agent is retired", gone.status < 300, gone.status);
    }
    for (const each of [repo, second]) {
      if (each === undefined) continue;
      const gone = await api("DELETE", `/repos/${each}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
    try {
      docker("rm", "-f", BOX);
    } catch {
      // It never started.
    }
  }
}
