// Claude Code's "may I run this?", answered by a person on their phone (githost#841): a real Claude Code whose
// settings ask, in a session a runner started on a person's computer, a real githost served here, and the agent's
// page in a browser at a phone's width, whose own buttons are pressed. Nobody touches the terminal once it asks.
//
//   node plugins/githost/test/real-question.ts
//
// Needs `claude` on the PATH (or CLAUDE=<path>), python3 with a pseudo-terminal, Chrome, and githost built. The model
// is made up (made-up-model.ts), and so is the sign-in. question.ts beside it has every other way a question ends,
// with a stand-in for githost.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSystem } from "../../../tests/api/system.ts";
import { obj, str } from "../../../tests/api/types.ts";
import { servePort } from "../../../tests/port.ts";
import { joinComputer } from "../../../tests/runner/join.ts";
import { chrome } from "../../../tests/ui/chrome.ts";
import { startModel } from "./made-up-model.ts";
import { DRIVER, plain, withoutRules } from "./terminal.ts";

const out = realpathSync(mkdtempSync(join(tmpdir(), "real-question-")));
const work = join(out, "work");
const config = join(out, "config");
for (const d of [work, config]) mkdirSync(d);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, holds: () => boolean): Promise<void> {
  for (const end = Date.now() + 60_000; !holds(); await sleep(200))
    if (Date.now() > end) throw new Error(`never: ${what}`);
}

const system = await startSystem({
  tmp: out,
  port: await servePort(),
  token: randomUUID(),
  env: { GITHOST_NOTIFY_SETTLE: "0.01" },
});
const model = await startModel();
const browser = await chrome();
let claude: ReturnType<typeof spawn> | undefined;

async function post(
  token: string,
  path: string,
  body: object,
): Promise<Record<string, unknown>> {
  const r = await fetch(system.base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
  return text === "" ? {} : obj(JSON.parse(text));
}

let failed: unknown;
try {
  // An agent at work on its person's computer, as githost-runner starts one.
  const pia = await system.person("pia");
  const agent = await system.agentOf(pia, "scout");
  const runner = await joinComputer(system.base, {
    session: pia.session,
    name: "studio",
    capacity: 1,
  });
  const started = await post(
    pia.token,
    `/api/v3/users/${encodeURIComponent(agent.login)}/sessions`,
    { runner: runner.id },
  );
  const { job } = await post(runner.token, "/api/runner/jobs/take", {
    wait: 30,
  });
  await post(
    runner.token,
    `/api/runner/jobs/${str(obj(job)["id"], "a job")}/ack`,
    { ok: true },
  );
  const { token } = await post(
    runner.token,
    `/api/runner/sessions/${str(started["id"], "the session's id")}/token`,
    {},
  );

  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({
      numStartups: 1,
      hasCompletedOnboarding: true,
      projects: { [work]: { hasTrustDialogAccepted: true } },
    }),
  );
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "default" } }),
  );
  const servers = {
    githost: {
      type: "http",
      url: `${system.base}/mcp`,
      headers: { Authorization: "Bearer ${REAL_RUN_TOKEN}" },
    },
  };
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/^(CLAUDE|AI_AGENT$|ANTHROPIC_|GITHOST_)/.test(k)) env[k] = v;
  const driver = join(out, "drive.py");
  writeFileSync(driver, DRIVER);
  claude = spawn(
    "python3",
    [
      ...["-I", driver, join(out, "screen"), "[]", "240"],
      process.env.CLAUDE ?? "claude",
      ...["--model", "claude-made-up", "--strict-mcp-config"],
      ...["--mcp-config", JSON.stringify({ mcpServers: servers })],
      ...["--plugin-dir", withoutRules(join(import.meta.dirname, ".."), out)],
      ...["--debug-file", join(out, "debug.log")],
      [
        "Two things to run, one after the other.",
        'CALL Bash {"command":"touch allowed && echo did-it","description":"Make the first file"}',
        'CALL Bash {"command":"touch refused","description":"Make the second file"}',
      ].join("\n"),
    ],
    {
      cwd: work,
      stdio: "ignore",
      env: {
        ...env,
        REAL_RUN_TOKEN: str(token, "its token"),
        GITHOST_SESSION: randomBytes(24).toString("hex"),
        GITHOST_AGENT: agent.login,
        GITHOST_DATA_RULES: join(out, "rules.json"),
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: model.url,
        CLAUDE_CODE_OAUTH_TOKEN: "made-up",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        TERM: "xterm-256color",
      },
    },
  );

  // Its person, on a phone.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await phone.addCookies([
    { name: "githost_session", value: pia.session, url: system.base },
  ]);
  const page = await phone.newPage();
  const shot = (name: string) =>
    page.screenshot({ path: join(out, `${name}.png`) });
  const card = page.locator("#question");
  /** The page, opened until it asks this. */
  const asks = async (command: string): Promise<void> => {
    for (const end = Date.now() + 60_000; ; await sleep(1000)) {
      await page.goto(`${system.base}/agents/${agent.login}?question=next`);
      if (await card.getByText(command, { exact: true }).isVisible()) return;
      if (Date.now() > end) throw new Error(`the page never asks: ${command}`);
    }
  };
  /** What the card says, once it says it. */
  const says = async (words: RegExp): Promise<void> => {
    for (const end = Date.now() + 30_000; ; await sleep(1000)) {
      if (words.test(await card.innerText())) return;
      if (Date.now() > end)
        throw new Error(`the page says: ${await card.innerText()}`);
      await page.reload();
    }
  };

  await asks("touch allowed && echo did-it");
  await shot("1-asks");
  assert.equal(existsSync(join(work, "allowed")), false, "it waits");
  await card.getByRole("button", { name: "Allow once" }).tap();
  await until("the command ran", () => existsSync(join(work, "allowed")));
  await says(/Allowed\./);
  await shot("2-allowed");
  await until("the agent read what it printed", () =>
    model.asked.some((a) => a.includes("tool_result") && a.includes("did-it")),
  );

  await asks("touch refused");
  await card.getByText("Don't allow…").tap();
  await card.getByRole("textbox").fill("Leave the second file out.");
  await shot("3-no");
  await card.getByRole("button", { name: "Don't allow", exact: true }).tap();
  await until("the agent read the no", () =>
    model.asked.some((a) => a.includes("Leave the second file out.")),
  );
  await says(/Not allowed\./);
  await shot("4-refused");
  assert.equal(existsSync(join(work, "refused")), false);
  console.log(`held: a yes and a no on a phone. Pictures: ${out}`);
} catch (error) {
  failed = error;
  console.log(`FAILED: ${String(error)}`);
  const read = (f: string) =>
    existsSync(join(out, f)) ? readFileSync(join(out, f), "utf8") : "";
  console.log(`screen: ${plain(read("screen")).slice(-1500)}`);
  console.log(
    read("debug.log")
      .split("\n")
      .filter((l) => /carry_question|PermissionRequest|\[githost\]/.test(l))
      .slice(-30)
      .join("\n"),
  );
} finally {
  claude?.kill("SIGKILL");
  await browser.close();
  model.close();
  await system.stop();
}
process.exit(failed === undefined ? 0 : 1);
