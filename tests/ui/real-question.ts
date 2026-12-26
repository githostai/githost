// Claude Code's "may I run this?", answered by a person away from its computer (githost#841): a real Claude Code
// whose settings ask, in a session a runner started on a person's computer, and a real githost served here. Nobody
// touches the terminal once it asks.
//
//   node tests/ui/real-question.ts          all of these
//   node tests/ui/real-question.ts phone    the agent's page at a phone's width, its own buttons pressed
//   node tests/ui/real-question.ts token    over REST, with a token of the person's
//   node tests/ui/real-question.ts asleep   the same, while its computer is away for six minutes
//
// Needs `claude` on the PATH (or CLAUDE=<path>), python3 with a pseudo-terminal, Chrome, and githost built. The model
// is made up (made-up-model.ts), and so is the sign-in. plugins/githost/test/question.ts has every other way a
// question ends, with a stand-in for githost.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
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
import type { Browser } from "playwright-core";
import { startSystem } from "../api/system.ts";
import { arr, obj, str } from "../api/types.ts";
import { listenFree, servePort } from "../port.ts";
import { joinComputer } from "../runner/join.ts";
import { chrome } from "./chrome.ts";
import { frame } from "./frame.ts";
import { startModel } from "../../plugins/githost/test/made-up-model.ts";
import {
  DRIVER,
  freeze,
  plain,
  withoutRules,
} from "../../plugins/githost/test/terminal.ts";

const WAYS = ["token", "asleep", "phone"] as const;
const ways = WAYS.filter(
  (w) => process.argv.length < 3 || process.argv.includes(w),
);
if (ways.length === 0) throw new Error(`one of ${WAYS.join(", ")}`);

const out = realpathSync(mkdtempSync(join(tmpdir(), "real-question-")));
const work = join(out, "work");
const config = join(out, "config");
for (const d of [work, config]) mkdirSync(d);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(
  what: string,
  holds: () => boolean | Promise<boolean>,
): Promise<void> {
  for (const end = Date.now() + 60_000; !(await holds()); await sleep(200))
    if (Date.now() > end) throw new Error(`never: ${what}`);
}

const system = await startSystem({
  tmp: out,
  port: await servePort(),
  token: randomUUID(),
  env: { GITHOST_NOTIFY_SETTLE: "0.01" },
});
const model = await startModel();
const browser =
  ways.includes("phone") || ways.includes("asleep")
    ? await chrome()
    : undefined;
let claude: ReturnType<typeof spawn> | undefined;

/** Between Claude Code and githost, so its connection can be cut as a computer's is when it sleeps. */
const computer = { away: false };
const line = createServer((req, res) => {
  if (computer.away) return void req.socket.destroy();
  const up = request(
    system.base + (req.url ?? "/"),
    {
      method: req.method,
      headers: { ...req.headers, host: new URL(system.base).host },
    },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => res.destroy());
  res.on("close", () => up.destroy());
  req.pipe(up);
});
const linePort = await listenFree(line);

/** A POST of `body`, or a GET. */
async function api(
  token: string,
  path: string,
  body?: object,
): Promise<Record<string, unknown>> {
  const r = await fetch(system.base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
  return text === "" ? {} : obj(JSON.parse(text));
}

const allowedBy = (way: string) => `touch ${way}-allowed && echo ${way}-did-it`;
const refusedBy = (way: string) => `touch ${way}-refused`;
const made = (file: string) => existsSync(join(work, file));
/** The agent was told this, so its work goes on from there. */
const heard = (words: string) =>
  until(`the agent read "${words}"`, () =>
    model.asked.some((a) => a.includes("tool_result") && a.includes(words)),
  );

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
  const started = await api(
    pia.token,
    `/api/v3/users/${encodeURIComponent(agent.login)}/sessions`,
    { runner: runner.id },
  );
  const { job } = await api(runner.token, "/api/runner/jobs/take", {
    wait: 30,
  });
  await api(
    runner.token,
    `/api/runner/jobs/${str(obj(job)["id"], "a job")}/ack`,
    { ok: true },
  );
  const { token } = await api(
    runner.token,
    `/api/runner/sessions/${str(started["id"], "the session's id")}/token`,
    {},
  );
  // It goes on asking for work, as a real one does, and falls silent with its computer: that's how githost knows
  // whether the computer is connected.
  void (async () => {
    for (;;) {
      if (computer.away) await sleep(500);
      else
        await api(runner.token, "/api/runner/jobs/take", { wait: 20 }).catch(
          () => sleep(1000),
        );
    }
  })();

  const writes = (text: string) =>
    api(
      pia.token,
      `/api/v3/users/${encodeURIComponent(agent.login)}/messages`,
      { text },
    );
  if (ways.includes("token")) await writes("Written before it asks.");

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
      url: `http://127.0.0.1:${String(linePort)}/mcp`,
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
      ...["-I", driver, join(out, "screen"), "[]", "900"],
      process.env.CLAUDE ?? "claude",
      ...["--model", "claude-made-up", "--strict-mcp-config"],
      ...["--mcp-config", JSON.stringify({ mcpServers: servers })],
      ...[
        "--plugin-dir",
        withoutRules(join(import.meta.dirname, "../../plugins/githost"), out),
      ],
      ...["--debug-file", join(out, "debug.log")],
      [
        "Things to run, one after the other.",
        ...ways.flatMap((w) =>
          [allowedBy(w), refusedBy(w)].map(
            (command) =>
              `CALL Bash ${JSON.stringify({ command, description: "Make a file" })}`,
          ),
        ),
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

  /** A string of its own, as a step's result has it: in the prompt and the call it's part of a longer one. */
  const printed = (way: string) =>
    until(`the agent read what ${way}'s command printed`, () =>
      model.asked.some((a) => a.includes(`"${way}-did-it"`)),
    );

  const phonePage = async (on: Browser) => {
    const phone = await on.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await phone.addCookies([
      { name: "githost_session", value: pia.session, url: system.base },
    ]);
    return await phone.newPage();
  };
  /** The agent's page at its question, as its person has it on a phone. */
  const page = browser === undefined ? undefined : await phonePage(browser);
  const card = page?.locator("#question");
  const look = async (): Promise<void> => {
    await page?.goto(`${system.base}/agents/${agent.login}?question=next`);
  };
  const shot = async (name: string): Promise<void> => {
    if (page !== undefined)
      writeFileSync(join(out, `${name}.png`), await frame(page, 390));
  };

  if (ways.includes("token") || ways.includes("asleep")) {
    const at = `/api/v3/users/${encodeURIComponent(agent.login)}/questions`;
    const first = async (of: "open" | "ended") => {
      const q = arr((await api(pia.token, at))[of])[0];
      return q === undefined ? undefined : obj(q);
    };
    /** Gives an answer to the question about this command, once it's asked. Whether anybody was there to hear it. */
    const give = async (command: string, answer: object): Promise<unknown> => {
      let q: Record<string, unknown> | undefined;
      await until(`githost has: ${command}`, async () => {
        q = await first("open");
        return String(q?.["input"]).includes(command);
      });
      assert.equal(obj(JSON.parse(String(q?.["input"])))["command"], command);
      assert.equal(q?.["folder"], work);
      const given = await api(pia.token, `${at}/${String(q["id"])}/answer`, {
        digest: q["digest"],
        ...answer,
      });
      return given["there"];
    };
    /** Answers it as whoever read it on the page would. */
    const answers = async (command: string, answer: object): Promise<void> => {
      await until(`githost has: ${command}`, async () =>
        String((await first("open"))?.["input"]).includes(command),
      );
      // As the page does: a new session's plugin listens about half a second after it asks, and an answer
      // before that is given back, not kept.
      await until(
        "githost says the agent is there to hear",
        async () => (await api(pia.token, at))["there"] === true,
      );
      assert.equal(await give(command, answer), true, "somebody hears it");
    };
    const ended = (how: string) =>
      until(
        `githost says it ended: ${how}`,
        async () => (await first("ended"))?.["ended"] === how,
      );
    if (ways.includes("token")) {
      // Its person writes to it first: that waits for the question, and doesn't keep the answer from it.
      await until("it's asked, and listens", async () => {
        const { open, there } = await api(pia.token, at);
        return arr(open).length === 1 && there === true;
      });
      await writes("Written while it waits.");
      await sleep(5000);
      await answers(allowedBy("token"), { answer: "yes" });
      await until("the command ran", () => made("token-allowed"));
      await printed("token");
      await ended("allowed");
      for (const text of ["Written before it asks.", "Written while it waits."])
        await until(`the agent reads "${text}"`, () =>
          model.asked.some((m) => m.includes(text)),
        );
      await answers(refusedBy("token"), {
        answer: "no",
        words: "Not that file, please.",
      });
      await heard("Not that file, please.");
      await ended("refused");
      assert.equal(made("token-refused"), false);
      console.log("held: a yes and a no with a token");
    }
    if (ways.includes("asleep")) {
      const stands = async (when: string) => {
        const { open, there } = await api(pia.token, at);
        const q = arr(open)[0];
        console.log(
          `  ${when}: there ${String(there)}, ${q === undefined ? "no question" : `it's ${String(obj(q)["state"])}, and may be answered ${JSON.stringify(obj(q)["can"])}`}`,
        );
        await look();
        const words =
          (await card?.count()) === 1 ? await card?.innerText() : "";
        console.log(`    the page: ${String(words).replace(/\s+/g, " ")}`);
        await shot(`away-${when.replaceAll(" ", "-")}`);
      };
      const press = async (when: string) => {
        const said = await give(allowedBy("asleep"), { answer: "yes" }).then(
          (there) => `githost says somebody hears it: ${String(there)}`,
          (error: unknown) => String(error),
        );
        console.log(`  a yes ${when}: ${said}`);
      };
      await until("it's asked", async () =>
        String((await first("open"))?.["input"]).includes("asleep-allowed"),
      );
      const awake = freeze(claude.pid, 360_000);
      computer.away = true;
      line.closeAllConnections();
      await stands("just after the cut");
      await press("just after the cut");
      await sleep(35_000);
      await stands("35 seconds later");
      // Nobody looks meanwhile, so githost may have put away what it remembered.
      await sleep(265_000);
      await press("five minutes after the cut");
      await stands("then");
      await sleep(35_000);
      await stands("35 seconds after that");
      assert.equal(made("asleep-allowed"), false, "nothing ran meanwhile");
      computer.away = false;
      await awake;
      await sleep(20_000);
      await stands("awake again for 20 seconds");
      assert.equal(
        made("asleep-allowed"),
        false,
        "a yes that was missed is no yes later",
      );
      await answers(allowedBy("asleep"), { answer: "yes" });
      await until("the command ran", () => made("asleep-allowed"));
      await printed("asleep");
      await answers(refusedBy("asleep"), {
        answer: "no",
        words: "No more files.",
      });
      await heard("No more files.");
      console.log("held: a computer that was away for six minutes");
    }
  }

  if (ways.includes("phone") && page !== undefined && card !== undefined) {
    /** The page, opened until it asks this. */
    const asks = async (command: string): Promise<void> => {
      for (const end = Date.now() + 60_000; ; await sleep(1000)) {
        await look();
        const asked = card.getByText(command, { exact: true });
        const allow = card.getByRole("button", { name: "Allow once" });
        if ((await asked.isVisible()) && (await allow.isVisible())) return;
        if (Date.now() > end)
          throw new Error(`the page never asks: ${command}`);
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

    await asks(allowedBy("phone"));
    await shot("1-asks");
    assert.equal(made("phone-allowed"), false, "it waits");
    await card.getByRole("button", { name: "Allow once" }).tap();
    await until("the command ran", () => made("phone-allowed"));
    // "Allowed. scout has started it." until its command has ended.
    await says(/ran it\./);
    await shot("2-allowed");
    await printed("phone");

    await asks(refusedBy("phone"));
    await card.getByText("Don't allow…").tap();
    await card.getByRole("textbox").fill("Leave the second file out.");
    await shot("3-no");
    await card.getByRole("button", { name: "Don't allow", exact: true }).tap();
    await heard("Leave the second file out.");
    await says(/Not allowed\./);
    await shot("4-refused");
    assert.equal(made("phone-refused"), false);
    console.log(`held: a yes and a no on a phone. Pictures: ${out}`);
  }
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
  await browser?.close();
  model.close();
  line.closeAllConnections();
  line.close();
  await system.stop();
}
process.exit(failed === undefined ? 0 : 1);
