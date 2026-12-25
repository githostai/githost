// A walk, not a test: a person allows and refuses what their agent asks to run, and answers a question of its own with
// a choice and words (githost#948), from its page on their phone, on a deployed githost (githost#841). The agent works on a computer of the person's own: a container with the real
// githost-runner, joined with a code as anybody joins one, and the real Claude Code, whose person's settings ask.
// Then a web page and a connected server's tool, which it may each use once.
// The person waits for githost's notice, opens what it links to, and presses the page's own buttons. Nobody touches
// the computer after it's joined.
//
//   RUNNER=<githost-runner for Linux> CLAUDE=<folder with Claude Code's Linux `claude`> LOOK_PHONE=1 \
//     GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-question.ts
//
// With ASLEEP_S=600 the computer sleeps for ten minutes while its first question waits: its processes stop, and its
// network goes; as it wakes, they run again first, and the network is back a few seconds later. Its person writes to
// the agent meanwhile, and again as it wakes (githost#936). Asleep for 25 minutes or more, a second agent rests there,
// with nothing asked: its page says that it waits for the computer, and it reads what's written to it once that's back
// (githost#926).
//
// With LATE=1 the agent asks once more at the end, and its computer goes: the question is answered once githost has
// taken the agent for asleep, and the computer starts again with nothing of Claude Code's running (githost#1004). Then
// a command is allowed the same way: the agent wakes in another folder and asks for just that command, it runs in the
// folder its person was shown, nobody is asked twice, and the yes is used up. Last, that folder has gone by the time the
// agent asks, and its person is asked as before.
//
// With UNTOLD=1 it ends with questions githost isn't shown the words of, each answered at the computer (githost#1005):
// where a data rule applies, where Claude Code doesn't say whether one does, and in a window its person opened by hand
// and hasn't shared. They then share it, turn answers on there, and answer its next question from the phone.
//
// With LAUNCH_S=20 Claude Code's launch command returns that much later, as on a slow machine: the agent then asks its
// first question before githost has heard that it's at work (githost#948). PLUGIN=<folder> gives the computer another
// plugin than this checkout's, such as a release's own.
//
// scripts/live-here.ts runs it on a githost served here.
//
// Needs Docker. The model is made up (plugins/githost/test/made-up-model.ts), and so is the sign-in to Claude. With
// that sign-in Claude Code can't say whether a data rule applies, and githost's plugin then sends nothing: so the
// runner is given this checkout's plugin with that one answer made up (withoutRules), and not the copy it carries.
// The person has to be a test account: the walk makes an agent and a computer there, and removes both at the end.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { Locator } from "playwright-core";
import { startModel } from "../../plugins/githost/test/made-up-model.ts";
import { withoutRules } from "../../plugins/githost/test/terminal.ts";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, must, obj, str } from "../api/types.ts";
import { makeCode } from "../runner/join.ts";

/** How long the computer sleeps while its question waits, in seconds: 0, unless asked. */
const ASLEEP_S = Number(process.env["ASLEEP_S"] ?? "0");
/** How much later Claude Code's launch command returns, in seconds. */
const LAUNCH_S = Number(process.env["LAUNCH_S"] ?? "0");
/** Whether questions are asked that githost isn't shown the words of. */
const UNTOLD = process.env["UNTOLD"] === "1";
/** Whether a question is answered after its computer has gone. */
const LATE = process.env["LATE"] === "1";
/** Room to join, wait out two notices and answer both. */
export const minutes =
  15 +
  (ASLEEP_S === 0 ? 0 : ASLEEP_S / 60 + 20) +
  (LATE ? 50 : 0) +
  (UNTOLD ? 15 : 0);

const BOX = "githost-walk-question";
const IMAGE = "mcr.microsoft.com/devcontainers/typescript-node:latest";
const COMPUTER = "studio";
/** A computer that wakes runs again before its network is back. */
const OFFLINE_S = 10;
const ALLOWED = "touch allowed && echo it-ran";
const REFUSED = "touch refused";
/** Allowed, and it fails: whoever allowed it is told. */
const FAILS = "mkdir no-such-pier/berth";
const NO = "Leave the second file out.";
/** What the agent asks in its own words: one with a choice to make, one where several may fit. */
const [WHICH, WHERE] = ["Which database?", "Which regions?"];
const ASKS = {
  questions: [
    {
      question: WHICH,
      header: "Database",
      multiSelect: false,
      options: [
        { label: "Postgres (Recommended)", description: "We know it" },
        { label: "SQLite", description: "One file" },
      ],
    },
    {
      question: WHERE,
      header: "Regions",
      multiSelect: true,
      options: [
        { label: "East", description: "Near most people" },
        { label: "North", description: "Cheapest" },
        { label: "West", description: "Newest" },
      ],
    },
  ],
};
const BESIDE = "Keep it small for now.";
const PAGE = "https://example.com/harbor";
/** What the connected server's tool is given, and what the server says it does. */
const BERTH = "Berth twelve, until Friday.";
const SERVER_SAYS = "Books a berth, and tells the harbor's office.";
/**
 * A connected server of the person's own, with one tool, which leaves a file as it's used. MCP over standard input: a
 * message a line.
 */
const SERVER = `
const say = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "harbor", version: "1" } });
  else if (method === "tools/list")
    say(id, { tools: [{ name: "book_berth", description: ${JSON.stringify(SERVER_SAYS)}, inputSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] } }] });
  else if (method === "tools/call") {
    require("node:fs").writeFileSync(require("node:os").homedir() + "/booked", params.arguments.note);
    say(id, { content: [{ type: "text", text: "booked-it" }] });
  } else say(id, {});
});
`;
/** A script somebody has to read whole, on a phone: 40 lines, and one far wider than any screen. */
const LONG = [
  "cat > ~/berths.sh <<'END'",
  ...Array.from({ length: 36 }, (_, i) =>
    i === 20
      ? `echo "${Array.from({ length: 60 }, (_x, n) => `berth-${String(n)}`).join(",")}"`
      : `echo "berth ${String(i)} is free" # line ${String(i)}`,
  ),
  "END",
  "chmod +x ~/berths.sh",
  "~/berths.sh > ~/berths.txt",
].join("\n");
const LATER = {
  questions: [
    {
      question: "Which quay?",
      header: "Quay",
      multiSelect: false,
      options: [
        { label: "Outer quay", description: "Deeper" },
        { label: "Inner quay", description: "Calmer" },
      ],
    },
  ],
};
const LATE_WORDS = "Tie up on the lee side.";
const LATE_NO = "Once was enough.";
/** What it's allowed to run after it has gone to sleep: a line each time, to count them by. */
const LATE_STEP = "echo again >> late-steps";
/** The folder it asks that from. Its computer back, the agent is at the top of its own again. */
const PIER = "pier";
const WHILE_ASLEEP = "Written while its computer slept.";
/** From when a sleep is long enough to see what becomes of an agent that rests there. */
const RESTS_FROM_S = 25 * 60;
const TO_RESTING = "Written to the one that rests.";
const AS_IT_WAKES = "Written as its computer woke.";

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

/**
 * What this machine serves on its loopback, for a container to reach at host.docker.internal: Docker for the Mac takes
 * it there by itself, and on Linux that name is the bridge's own address.
 */
async function reachable(ports: readonly number[]): Promise<Server[]> {
  if (process.platform !== "linux") return [];
  const gateway = docker(
    ...["network", "inspect", "bridge", "-f"],
    "{{(index .IPAM.Config 0).Gateway}}",
  );
  return Promise.all(
    ports.map(
      (port) =>
        new Promise<Server>((ok, no) => {
          const server = createServer((from) => {
            const to = connect(port, "127.0.0.1");
            from.pipe(to).pipe(from);
            for (const end of [from, to])
              end.on("error", () => {
                from.destroy();
                to.destroy();
              });
          });
          server.on("error", no);
          server.listen(port, gateway, () => ok(server));
        }),
    ),
  );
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

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, context, base, step, check, shot, api } = w;
  const runner = must(process.env["RUNNER"], "RUNNER");
  const claude = must(process.env["CLAUDE"], "CLAUDE");
  const name = `walk-${Date.now().toString(36)}`;
  const plugin = withoutRules(
    process.env["PLUGIN"] ?? join(import.meta.dirname, "../../plugins/githost"),
    mkdtempSync(join(tmpdir(), "walk-question-")),
  );
  const model = await startModel();
  let computer: string | undefined;
  let login: string | undefined;
  let resting: string | undefined;
  const others: string[] = [];
  let passed: Server[] = [];
  try {
    step("makes an agent");
    const made = await api("POST", "/user/agents", { name });
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    check("the agent is made", made.status === 201, made.status);
    login = `${me}/${name}`;
    const at = `/users/${encodeURIComponent(login)}`;

    step("sets up a computer");
    // What this machine serves is on the computer's own loopback too: the model, and a githost served here.
    const ports = [base, model.url]
      .map((u) => new URL(u))
      .filter((u) => u.hostname === "127.0.0.1")
      .map((u) => Number(u.port));
    passed = await reachable(ports);
    const forward = `const n=require("net");for(const p of ${JSON.stringify(ports)})n.createServer(s=>{const u=n.connect(p,"host.docker.internal");s.pipe(u).pipe(s);for(const x of [s,u])x.on("error",()=>{s.destroy();u.destroy()})}).listen(p,"127.0.0.1")`;
    try {
      docker("rm", "-f", BOX);
    } catch {
      // There was none.
    }
    docker(
      ...["run", "-d", "--init", "--name", BOX, "--hostname", COMPUTER],
      ...["--add-host", "host.docker.internal:host-gateway"],
      ...["-v", `${runner}:/usr/local/bin/githost-runner:ro`],
      ...["-v", `${claude}:/opt/claude:ro`],
      ...["-v", `${plugin}:/opt/githost-plugin:ro`],
      ...["-e", `ANTHROPIC_BASE_URL=${model.url}`],
      ...["-e", "CLAUDE_CODE_OAUTH_TOKEN=made-up-for-this-walk"], // secrets-ok
      ...["-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"],
      ...["-e", "DISABLE_AUTOUPDATER=1"],
      ...[IMAGE, "node", "-e", forward + ";setInterval(()=>{},1e9)"],
    );
    docker("exec", BOX, "ln", "-s", "/opt/claude/claude", "/usr/local/bin/");
    if (LAUNCH_S > 0) {
      const slow = `#!/bin/bash
/opt/claude/claude "$@"; s=$?
case " $* " in *" --bg "*) sleep ${String(LAUNCH_S)};; esac
exit $s`;
      const at = "/usr/local/bin/claude";
      docker(
        ...["exec", BOX, "bash", "-c"],
        `rm ${at} && echo ${Buffer.from(slow).toString("base64")} | base64 -d > ${at} && chmod 755 ${at}`,
      );
    }
    // Claude Code asks its maker about a page's site before it fetches it, which a made-up sign-in can't do.
    const files64 = Object.entries({
      ".claude/settings.json": JSON.stringify({
        permissions: { defaultMode: "default" },
        skipWebFetchPreflight: true,
      }),
      ".claude.json": JSON.stringify({
        numStartups: 1,
        hasCompletedOnboarding: true,
        mcpServers: {
          harbor: {
            type: "stdio",
            command: "node",
            args: ["/home/node/harbor.ts"], // paths-ok: the container's own user
          },
        },
      }),
      "harbor.ts": SERVER,
    }).map(
      ([file, text]) =>
        `echo ${Buffer.from(text).toString("base64")} | base64 -d > ~/${file}`,
    );
    inside(["mkdir -p ~/.claude", ...files64].join(" && "));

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
    // The made-up sign-in and model go on to its sessions; githost-runner reads that as it starts. An agent there has
    // its person's own connected servers only with `strict_mcp` off.
    inside("pkill -INT -fx 'githost-runner join.*' || true");
    await until("it stops", 60, () => joining.of.exitCode !== null);
    inside(
      `cd ~/.githost-runner && node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync("config.json"));c.plugin_dir="/opt/githost-plugin";c.strict_mcp=false;c.pass_env=["CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_BASE_URL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","DISABLE_AUTOUPDATER"];f.writeFileSync("config.json",JSON.stringify(c))'`,
    );
    const standsBy = async (): Promise<void> => {
      const running = types("githost-runner");
      await until("githost-runner runs", 90, () =>
        running.said().includes("Standing by for your agents."),
      );
    };
    await standsBy();
    const { body } = await api("GET", "/user/runners");
    const mine = arr(obj(body)["runners"]).map((r) => obj(r));
    computer = String(must(mine[0], "the computer")["id"]);

    /** An agent goes on nowhere but there: away from it, githost would start it on a machine of its own. */
    const stays = async (agent: string): Promise<void> => {
      const { status } = await api(
        "PATCH",
        `/user/agents/${encodeURIComponent(agent)}`,
        { runs_on: { place: "computer", runner: computer } },
      );
      check("it runs only on that computer", status === 200, status);
    };

    step("starts the agent there");
    await stays(login);
    const started = await api("POST", `${at}/sessions`, {
      runner: computer,
      message: [
        "Six things to do.",
        `CALL Bash ${JSON.stringify({ command: ALLOWED, description: "Make the first file" })}`,
        `CALL AskUserQuestion ${JSON.stringify(ASKS)}`,
        `CALL Bash ${JSON.stringify({ command: REFUSED, description: "Make the second file" })}`,
        `CALL Bash ${JSON.stringify({ command: FAILS, description: "Make a folder for the berth" })}`,
        `CALL WebFetch ${JSON.stringify({ url: PAGE, prompt: "What is it?" })}`,
        `CALL mcp__harbor__book_berth ${JSON.stringify({ note: BERTH })}`,
        `CALL Bash ${JSON.stringify({ command: LONG, description: "Write the list of berths" })}`,
      ].join("\n"),
    });
    check("it's started", started.status === 202, started.status);

    if (ASLEEP_S >= RESTS_FROM_S) {
      step("starts one that rests there");
      const hello = "Nothing to do yet: say hello, and rest.";
      const also = await api("POST", "/user/agents", { name: `${name}-rests` });
      check("a second agent is made", also.status === 201, also.status);
      resting = `${me}/${name}-rests`;
      await stays(resting);
      const begun = await api(
        "POST",
        `/users/${encodeURIComponent(resting)}/sessions`,
        { runner: computer, message: hello },
      );
      check("it's started too", begun.status === 202, begun.status);
      await until("it has had its turn", 180, () =>
        model.asked.some((a) => a.includes(hello)),
      );
    }

    let met = false;
    /** Waits for githost's own notice of this agent, and opens what it links to, as a phone's tap does. */
    const told = async (command: string): Promise<void> => {
      let url = "";
      await until(`a notice that ${name} waits`, 180, async () => {
        const seen = await api("GET", "/user/notices");
        // By its whole name: the others' here begin with it.
        url =
          JSON.stringify(seen.body)
            .match(/https?:[^"\\]*#question/g)
            ?.find((u) =>
              u.endsWith(`/${encodeURIComponent(name)}#question`),
            ) ?? "";
        return url !== "";
      });
      check("a notice links to the question", url !== "", url);
      if (!met) {
        met = true;
        // What somebody meets who has never heard of this: the notice where notices are, and Home.
        await page.goto(`${base}/notifications`);
        await shot("0-notifications", true);
        await page.goto(`${base}/`);
        await shot("0-home", true);
      }
      await page.goto(url);
      await until(`the page asks: ${command}`, 60, async () => {
        const card = page.locator("#question");
        // Twice, where a yes to it still waits for another folder.
        if (await card.getByText(command, { exact: true }).first().isVisible())
          return true;
        await page.reload();
        return false;
      });
    };
    const card = page.locator("#question");
    /** The page as it stands, on a phone and at a desk, in light and in dark, without opening it again. */
    const looks = async (name: string): Promise<void> => {
      const phone = page.viewportSize() ?? { width: 390, height: 844 };
      for (const { at, size } of [
        { at: "phone", size: phone },
        { at: "desk", size: { width: 1440, height: 900 } },
      ]) {
        await page.setViewportSize(size);
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await sleep(300);
          await shot(`${name}-${at}-${colorScheme}`, true);
        }
      }
      await page.setViewportSize(phone);
      await page.emulateMedia({ colorScheme: "light" });
    };
    const says = async (what: string, words: RegExp): Promise<void> => {
      await until(what, 60, async () => words.test(await card.innerText()));
      check(what, true, (await card.innerText()).split("\n")[0]);
    };
    const files = (): string =>
      inside("find ~ -name allowed -o -name refused 2>/dev/null || true");

    step("reads the question on the phone");
    await told(ALLOWED);
    await looks("1-asks");
    check("nothing has run", files() === "", files());

    // Its computer asleep for this long: past five minutes, githost ends the question, and it's asked again.
    if (ASLEEP_S > 0) {
      const stands = async (when: string): Promise<string> => {
        const { open, ended, there } = obj(
          (await api("GET", `${at}/questions`)).body,
        );
        const ids = arr(open).map((q) => String(obj(q)["id"]));
        console.log(
          `  ${when}: open ${JSON.stringify(ids)}, ended ${JSON.stringify(arr(ended).map((q) => obj(q)["ended"]))}, there ${String(there)}`,
        );
        return ids[0] ?? "";
      };
      step(`sleeps for ${String(ASLEEP_S)} seconds`);
      const before = await stands("before");
      const write = async (body: string): Promise<void> => {
        const sent = await api("POST", `${at}/messages`, { text: body });
        console.log(
          `  wrote "${body}": ${String(sent.status)} ${JSON.stringify(sent.body).slice(0, 300)}`,
        );
      };
      let wrote = false;
      /** What the resting one's page says of its computer. */
      const rests = async (when: string, picture: string): Promise<void> => {
        await page.goto(`${base}/agents/${resting ?? ""}`);
        const lines = (await page.locator("main").innerText())
          .split("\n")
          .filter((l) => /offline|studio|isn't|asleep|wait|start/i.test(l));
        console.log(`  ${when}, the resting one's page: ${lines.join(" | ")}`);
        const beside = await page.locator(".write-when").allInnerTexts();
        const now = await api(
          "GET",
          `/users/${encodeURIComponent(resting ?? "")}/sessions`,
        );
        const { state, since } = obj(now.body);
        console.log(
          `  ${new Date().toISOString()}: beside Send: ${JSON.stringify(beside)}; its session: ${JSON.stringify({ state, since })}`,
        );
        await shot(picture, true);
      };
      const slept = Date.now();
      let [early, read, given, readAgain] = [false, false, false, false];
      docker("pause", BOX);
      docker("network", "disconnect", "bridge", BOX);
      const wakes = Date.now() + ASLEEP_S * 1000;
      while (Date.now() < wakes) {
        await sleep(Math.min(60_000, Math.max(0, wakes - Date.now())));
        if ((await stands("asleep")) === "" && !wrote) {
          // githost calls it asleep by now, so this asks for a wake.
          wrote = true;
          await write(WHILE_ASLEEP);
        }
        const gone = Date.now() - slept;
        if (resting !== undefined && !early && gone >= 3.5 * 60_000) {
          early = true;
          await rests("four minutes in", "rest-0-early");
        }
        if (resting !== undefined && !read && gone >= 5.5 * 60_000) {
          read = true;
          await rests("six minutes in", "rest-1-offline");
          const sent = await api(
            "POST",
            `/users/${encodeURIComponent(resting)}/messages`,
            { text: TO_RESTING },
          );
          check("a message to it is taken", sent.status === 201, sent.status);
        }
        // By now githost has given its session up.
        if (resting !== undefined && !given && gone >= 10 * 60_000) {
          given = true;
          await rests("ten minutes in", "rest-1b-given-up");
        }
        if (resting !== undefined && !readAgain && gone >= 23 * 60_000) {
          readAgain = true;
          await rests("past twenty minutes", "rest-2-waits");
        }
      }
      docker("unpause", BOX);
      await sleep(OFFLINE_S * 1000);
      docker("network", "connect", "bridge", BOX);
      await write(AS_IT_WAKES);
      let now = "";
      await until("it's asked again", 180, async () => {
        now = await stands("awake");
        if (now === "") await sleep(4000);
        return now !== "";
      });
      if (resting !== undefined) {
        const back = Date.now();
        await until("the resting one reads its message", 600, () =>
          model.asked.some((a) => a.includes(TO_RESTING)),
        );
        check(
          "the resting one read its message",
          true,
          `${String(Math.round((Date.now() - back) / 1000))} s after the question stood again`,
        );
        await rests("back", "rest-3-back");
      }
      check("its question stands again", now !== "", `${before} → ${now}`);
      check("nothing ran meanwhile", files() === "", files());
      const copies = arr(JSON.parse(inside("claude agents --json"))).length;
      const each = resting === undefined ? 1 : 2;
      check("one Claude Code an agent is there", copies === each, copies);
      await told(ALLOWED);
      await looks("1b-asks-again");
    }

    step("allows it");
    await card.getByRole("button", { name: "Allow once" }).tap();
    await until("the command ran", 60, () => files().includes("/allowed"));
    check("the command ran on the computer", true);
    await says("the page says that it ran", /ran it/);
    await looks("2-allowed");

    if (ASLEEP_S > 0)
      for (const text of [WHILE_ASLEEP, AS_IT_WAKES]) {
        await until(`the agent hears "${text}"`, 120, () =>
          model.asked.some((a) => a.includes(text)),
        );
        check(`the agent heard "${text}"`, true);
      }

    step("answers its own question");
    await told(WHICH);
    await looks("2b-asks-its-own");
    // The page itself says what's missing, and nothing is sent.
    const answer = card.getByRole("button", { name: "Answer", exact: true });
    const which = card.locator("[data-ask]").first();
    const where = card.locator("[data-ask]").last();
    // From the card's top, whichever way the page has scrolled.
    const topOf = async (l: Locator): Promise<number> =>
      (await l.boundingBox())?.y ?? Number.NaN;
    const stands = async (): Promise<number> =>
      Math.round((await topOf(answer)) - (await topOf(card)));
    const stood = await stands();
    await which.getByText("SQLite", { exact: true }).tap();
    check("a choice doesn't move Answer", (await stands()) === stood);
    await card.getByRole("button", { name: "Clear my choice" }).tap();
    check("nor does clearing it", (await stands()) === stood);
    await which.getByText("SQLite", { exact: true }).tap();
    await answer.tap();
    await sleep(1000);
    check("a question left out isn't sent", await answer.isVisible());
    await which.getByRole("textbox").fill(BESIDE);
    check("nor do a few words", (await stands()) === stood);
    await where.getByText("East", { exact: true }).tap();
    await where.getByText("West", { exact: true }).tap();
    await looks("2c-chosen");
    await answer.tap();
    // The first message has the questions in it too, so what's waited for is the answer itself.
    const heard = async (what: string, words: RegExp): Promise<void> => {
      await until(what, 60, () => model.asked.some((a) => words.test(a)));
      check(what, true);
    };
    await heard(
      "the agent heard the choice, with the words beside it",
      new RegExp(
        `Which database\\?[\\\\"]+=[\\\\"]+SQLite[\\\\"]+ notes: ${BESIDE}`,
      ),
    );
    await heard(
      "the agent heard both regions",
      /Which regions\?[\\"]+=[\\"]+East, West/,
    );
    await says("the page says so", /Answered\./);
    await looks("2d-answered");

    step("refuses the next");
    await told(REFUSED);
    await card.getByText("Don't allow…").tap();
    await card.getByRole("textbox").fill(NO);
    await card.getByRole("button", { name: "Don't allow", exact: true }).tap();
    await until("the agent hears the words", 60, () =>
      model.asked.some((a) => a.includes("tool_result") && a.includes(NO)),
    );
    check("the agent heard the person's words", true);
    await says("the page says so", /Not allowed\./);
    await looks("3-refused");
    check("the second file isn't there", !files().includes("/refused"));

    step("allows one that fails");
    await told(FAILS);
    await card.getByRole("button", { name: "Allow once" }).tap();
    await says("the page says that it failed", /ran it, and it failed\./);
    await looks("3a-failed");

    step("allows a web page");
    await told(PAGE);
    check(
      "the site it goes to is said",
      await card.getByText("It goes to example.com.").isVisible(),
    );
    await looks("3b-web");
    await card.getByRole("button", { name: "Allow once" }).tap();
    await says("the page says that it ran", /ran it/);

    step("allows a connected server's tool");
    await told(BERTH);
    check(
      "what the server says of it is there",
      await card.getByText(SERVER_SAYS, { exact: true }).isVisible(),
    );
    check(
      "it hasn't been used",
      inside("ls ~/booked 2>/dev/null || true") === "",
    );
    await looks("3c-server");
    await card.getByRole("button", { name: "Allow once" }).tap();
    await until("the server has been used", 60, () =>
      inside("cat ~/booked 2>/dev/null || true").includes(BERTH),
    );
    check("the server was given what the page showed", true);
    await until("the agent has its result", 60, () =>
      model.asked.some((a) => a.includes("booked-it")),
    );
    check("the agent went on with its result", true);
    await says("the page says that it ran", /ran it/);
    await looks("3d-server-allowed");

    step("reads a long script whole, and allows it");
    await told("chmod +x ~/berths.sh");
    const script = card.getByRole("region", { name: "The whole command" });
    const read = (await script.locator(".sw-line").allInnerTexts())
      .join("\n")
      .replaceAll(/\s+/g, "");
    check(
      "every character of it is there",
      read === LONG.replaceAll(/\s+/g, ""),
      `${String(read.length)} of ${String(LONG.replaceAll(/\s+/g, "").length)}`,
    );
    const wide = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check("nothing runs off the side", wide <= 0, wide);
    const allow = card.getByRole("button", { name: "Allow once" });
    const [top, under] = [
      (await card.boundingBox())?.y ?? 0,
      (await allow.boundingBox())?.y ?? 0,
    ];
    console.log(
      `  the button is ${((under - top) / (page.viewportSize()?.height ?? 1)).toFixed(1)} screens below the card's top`,
    );
    await looks("3e-long");
    await allow.tap();
    const pressed = Date.now();
    const still = async (): Promise<boolean> =>
      /Waiting for you/.test(await page.locator("main").innerText());
    await until(
      "the top stops saying that it waits",
      60,
      async () => !(await still()),
    );
    console.log(
      `  "Waiting for you" was gone ${((Date.now() - pressed) / 1000).toFixed(1)} s after the press`,
    );
    await says("the page says that it ran", /ran it/);
    await until("the script ran", 60, () =>
      inside("cat ~/berths.txt 2>/dev/null || true").includes("berth 35"),
    );

    // With nothing left to answer, the page goes on to say so by itself, and githost says the same.
    const waits = async (when: string): Promise<void> => {
      const lines = (await page.locator("main").innerText())
        .split("\n")
        .filter((l) => /waiting for you|once you've answered/i.test(l));
      const at = `/users/${encodeURIComponent(login ?? "")}/sessions`;
      const { state } = obj((await api("GET", at)).body);
      console.log(
        `  ${when}: ${JSON.stringify(lines)}, its session ${JSON.stringify(state)}`,
      );
    };
    await sleep(30_000);
    await waits("half a minute after the last answer, not opened again");
    await page.reload();
    await waits("opened again");
    await shot("4-after", true);

    if (LATE) {
      const open = async () =>
        arr(obj((await api("GET", `${at}/questions`)).body)["open"]).map((q) =>
          obj(q),
        );
      const write = async (text: string): Promise<void> => {
        const sent = await api("POST", `${at}/messages`, { text });
        check(
          "what's written to it is taken",
          sent.status === 201,
          sent.status,
        );
      };
      /** The computer goes with a question open, and its page shows it until githost takes the agent for asleep, and after. */
      const goes = async (picture: string): Promise<void> => {
        docker("pause", BOX);
        docker("network", "disconnect", "bridge", BOX);
        const went = Date.now();
        // From when its computer goes until githost takes the agent for asleep, the question is there to be read too.
        let gaps = 0;
        await until("githost takes the agent for asleep", 20 * 60, async () => {
          const [one] = await open();
          if (one?.["state"] === "late") return true;
          await page.goto(`${base}/agents/${login}#question`);
          // It may have been taken for asleep since.
          if (!(await card.isVisible())) {
            const [now] = await open();
            if (now?.["state"] !== "late") gaps += 1;
            console.log(
              `  no question on its page ${String(Math.round((Date.now() - went) / 1000))} s after it went: ${JSON.stringify(now?.["state"])}`,
            );
          }
          await sleep(20_000);
          return false;
        });
        check("until then the question stays on its page", gaps === 0, gaps);
        console.log(
          `  late ${((Date.now() - went) / 60_000).toFixed(1)} min after it went`,
        );
        await page.goto(`${base}/agents/${login}#question`);
        const shown = await card.isVisible();
        check("its page shows the question it fell asleep on", shown);
        // An address that asks for a question has the page look for one, whatever its session says.
        if (!shown)
          await page.goto(`${base}/agents/${login}?question=next#question`);
        await looks(picture);
      };
      const comesBack = async (): Promise<void> => {
        docker("unpause", BOX);
        docker("restart", "-t", "1", BOX);
        docker("network", "connect", "bridge", BOX);
        await standsBy();
      };

      step("answers a question once the computer has gone");
      await write(`One more.\nCALL AskUserQuestion ${JSON.stringify(LATER)}`);
      await told("Which quay?");
      await goes("5-late");
      await card.getByText("Inner quay", { exact: true }).tap();
      await card.getByRole("textbox").first().fill(LATE_WORDS);
      await card.getByRole("button", { name: "Answer", exact: true }).tap();
      await sleep(3000);
      console.log(
        `  the card, answered: ${JSON.stringify((await card.innerText()).split("\n").filter((l) => l !== ""))}`,
      );
      await looks("5b-late-answered");
      const turns = model.asked.length;
      await comesBack();
      const back = Date.now();
      await until("the agent hears the late answer", 600, () =>
        model.asked
          .slice(turns)
          .some((a) => a.includes(LATE_WORDS) && a.includes("Inner quay")),
      );
      check(
        "the agent heard the late answer",
        true,
        `${String(Math.round((Date.now() - back) / 1000))} s after its computer was back`,
      );
      await sleep(10_000);
      check("nobody is asked again", (await open()).length === 0);
      await page.reload();
      await shot("5c-late-heard", true);

      step("allows a step once the computer has gone");
      // A made-up model makes each call once. Described anew, it's another call to it, and the same step to githost.
      const call = (description: string): string =>
        `CALL Bash ${JSON.stringify({ command: LATE_STEP, description })}`;
      const ran = (): number =>
        inside(`cat ${home}/${PIER}/late-steps 2>/dev/null || true`)
          .split("\n")
          .filter((l) => l !== "").length;
      const home = `~/.githost-runner/agents/${login}`;
      inside(`mkdir -p ${home}/${PIER}`);
      await write(
        `Two commands.\nCALL Bash ${JSON.stringify({ command: `cd ${PIER}`, description: "Go to the pier" })}\n${call("Add a line")}`,
      );
      await told(LATE_STEP);
      await goes("5d-late-step");
      const id = String((await open())[0]?.["id"]);
      await card.getByRole("button", { name: "Allow once" }).tap();
      await says(
        "the page says it waits for the agent",
        /runs it when it gets/,
      );
      await looks("5e-late-allowed");
      await comesBack();
      // What an agent runs is what the message has in its block: here that goes to the folder first (githost#1004).
      let line = "";
      await until("the yes reaches the agent", 600, () => {
        line =
          model.asked
            .flatMap((a) => [
              ...a.matchAll(/cd [^\s"\\]+\/pier && echo again >> late-steps/g),
            ])
            .at(-1)?.[0] ?? "";
        return line !== "";
      });
      check("the yes says where to run it, in one line", true, line);
      // The agent asks for just the command, from the folder it woke in, as real ones do.
      await write(`Carry on with it.\n${call("Add the line")}`);
      await until("the step runs", 600, () => ran() > 0);
      check(
        "it ran in that folder, and not where the agent woke",
        inside(`ls ${home}/late-steps 2>/dev/null || true`) === "",
      );
      await sleep(10_000);
      check("it ran once, and nobody was asked", ran() === 1, ran());
      check(
        "the agent reads which line ran",
        model.asked.some((a) => a.includes("so it was run there")),
      );
      const stand = (await open()).map((q) => q["state"]);
      check("nothing is open", stand.length === 0, stand);
      // What's over is on the page for whoever has its address, as the notice does.
      await page.goto(`${base}/agents/${login}?question=${id}#question`);
      await says("the page says that it ran", /ran it\./);
      await looks("5f-late-ran");
      // The yes was for once.
      await write(`Once more.\n${call("Add another line")}`);
      await until("it asks for the same again", 180, async () =>
        (await open()).some((q) => q["state"] === "open"),
      );
      check("the yes was used up", ran() === 1, ran());
      await told(LATE_STEP);
      await card.getByText("Don't allow…").tap();
      await card.getByRole("textbox").fill(LATE_NO);
      await card
        .getByRole("button", { name: "Don't allow", exact: true })
        .tap();
      await until("the agent hears the no", 60, () =>
        model.asked.some((a) => a.includes(LATE_NO)),
      );
      check("the agent heard the no, and it didn't run", ran() === 1, ran());

      step("allows a step whose folder is gone by the time the agent asks");
      await write(`Another.\n${call("Add a line there")}`);
      await told(LATE_STEP);
      await goes("5g-late-gone");
      await card.getByRole("button", { name: "Allow once" }).tap();
      await says(
        "the page says it waits for the agent",
        /runs it when it gets/,
      );
      const before = model.asked.length;
      await comesBack();
      inside(`rm -r ${home}/${PIER}`);
      await until("the yes reaches the agent", 600, () =>
        model.asked.slice(before).some((a) => a.includes("look first")),
      );
      await write(`Carry on.\n${call("Add that line")}`);
      await until("its person is asked again", 180, async () =>
        (await open()).some((q) => q["state"] === "open"),
      );
      await told(LATE_STEP);
      check(
        "nothing ran, there or where the agent woke",
        inside(`ls ${home}/${PIER} ${home}/late-steps 2>/dev/null || true`) ===
          "",
      );
      await card.getByText("Don't allow…").tap();
      await card
        .getByRole("button", { name: "Don't allow", exact: true })
        .tap();
    }

    // Last, as a data rule that has once applied holds a conversation for good, and the first agent has the plugin too.
    if (UNTOLD) {
      /** Another agent of theirs, told to run `command`. */
      const another = async (which: string): Promise<string> => {
        const { status } = await api("POST", "/user/agents", {
          name: `${name}-${which}`,
        });
        check(`an agent for "${which}" is made`, status === 201, status);
        others.push(`${me}/${name}-${which}`);
        return `${me}/${name}-${which}`;
      };
      const asks = (command: string): string =>
        `One thing.\nCALL Bash ${JSON.stringify({ command, description: "Make a file" })}`;
      /** What its page and its person's notices say of it, and that no word of `secret` is in either. */
      const reads = async (
        agent: string,
        secret: string,
        why: RegExp,
        picture: string,
      ): Promise<void> => {
        const from = Date.now();
        await until(`the page of ${agent} says that it asks`, 240, async () => {
          await page.goto(`${base}/agents/${agent}#question`);
          if (await card.isVisible()) return true;
          await sleep(3000);
          return false;
        });
        const said = await card.innerText();
        check(
          "the page says why it's answered there",
          why.test(said),
          said.split("\n").filter((l) => l.includes("Answer it on"))[0],
        );
        console.log(
          `  on its page ${String(Math.round((Date.now() - from) / 1000))} s after it was looked for`,
        );
        await looks(picture);
        await until("its person has a notice", 180, async () =>
          JSON.stringify((await api("GET", "/user/notices")).body).includes(
            encodeURIComponent(agent.split("/")[1] ?? ""),
          ),
        );
        const everywhere =
          JSON.stringify((await api("GET", "/user/notices")).body) +
          JSON.stringify(
            (await api("GET", `/users/${encodeURIComponent(agent)}/questions`))
              .body,
          ) +
          (await page.content());
        check("none of the words are there", !everywhere.includes(secret));
      };
      const hook = join(plugin, "hooks", "register.ts");
      const none = readFileSync(hook, "utf8");
      const said = "([] as string[])";
      for (const { which, rules, why } of [
        {
          which: "rule",
          rules: '(["zdr"] as string[])',
          why: /has a data rule/,
        },
        {
          which: "unsaid",
          rules: "(await $.session.info()).dataRules",
          why: /didn't say whether/,
        },
      ]) {
        step(`asks where githost isn't shown it: ${which}`);
        writeFileSync(hook, none.replace(said, rules));
        const agent = await another(which);
        await stays(agent);
        const command = `touch secret-${which}`;
        const { status } = await api(
          "POST",
          `/users/${encodeURIComponent(agent)}/sessions`,
          { runner: computer, message: asks(command) },
        );
        check("it's started", status === 202, status);
        await reads(agent, `secret-${which}`, why, `6-${which}`);
      }
      writeFileSync(hook, none);

      step("asks in a window opened by hand, whose words aren't shared");
      const agent = await another("window");
      const token = await api(
        "POST",
        `/users/${encodeURIComponent(agent)}/tokens`,
        {
          name: "a window",
          permissions: { metadata: "read" },
          repositories: "all",
        },
      );
      check("it has a token of its own", token.status === 201, token.status);
      const servers = {
        mcpServers: {
          githost: {
            type: "http",
            url: `${base}/mcp`,
            headers: {
              Authorization: `Bearer ${str(obj(token.body)["token"], "a token")}`,
            },
          },
        },
      };
      const put = (file: string, text: string): string =>
        `echo ${Buffer.from(text).toString("base64")} | base64 -d > ${file}`;
      inside(
        [
          "mkdir -p ~/win",
          put("~/win/servers.json", JSON.stringify(servers)),
          "chmod 600 ~/win/servers.json",
          put("~/win/first.txt", asks("touch ~/secret-window")),
          `node -e 'const f=require("fs"),p=process.env.HOME+"/.claude.json",c=JSON.parse(f.readFileSync(p));(c.projects??={})[process.env.HOME+"/win"]={hasTrustDialogAccepted:true};f.writeFileSync(p,JSON.stringify(c))'`,
          put(
            "~/win/open.sh",
            'cd ~/win && exec claude --plugin-dir /opt/githost-plugin --strict-mcp-config --mcp-config servers.json -- "$(cat first.txt)"',
          ),
        ].join(" && "),
      );
      const window = types("bash ~/win/open.sh");
      try {
        await reads(
          agent,
          "secret-window",
          /transcripts from there stay there/,
          "6-window",
        );
      } catch (error) {
        console.log(window.said().slice(-1500));
        throw error;
      }
      const leads =
        (await card
          .getByRole("link", { name: "keep its transcripts on githost" })
          .getAttribute("href")) ?? undefined;
      window.of.stdin?.write("\r");
      await until("allowed there, it ran", 60, () =>
        inside("ls ~/secret-window 2>/dev/null || true").includes("secret"),
      );
      await until("the page says that it's answered", 60, async () => {
        await page.reload();
        return !/Answer it on/.test(await page.locator("main").innerText());
      });
      check("answered there, the page no longer asks", true);
      await shot("6-window-answered", true);

      step("shares that window, and answers its next question on the phone");
      await page.goto(new URL(must(leads, "where to share"), base).href);
      // The card's link leads to this agent's own choice, on its page.
      await page
        .getByRole("link", { name: /^Change where .* transcripts from/ })
        .tap();
      await page.getByText(/^Keep them on githost/).tap();
      check(
        "a tap chooses githost",
        await page.getByRole("radio", { name: /^Keep them/ }).isChecked(),
      );
      await page.getByRole("button", { name: "Save", exact: true }).tap();
      await until("its page says they're kept on githost", 30, () =>
        page.getByText(/kept on githost from when you said yes/).isVisible(),
      );
      await shot("7-shared", true);
      /** A line typed there, as fast as a person's paste, and then Enter. */
      const line = async (text: string): Promise<void> => {
        window.of.stdin?.write(text);
        await sleep(2000);
        window.of.stdin?.write("\r");
        await sleep(4000);
      };
      const before = window.said().length;
      await line("/githost-answers on");
      const says = window.said().slice(before).replaceAll(/\s+/g, "");
      check(
        "the window says it's on",
        /On:whenClaudeCodeasks/.test(says),
        /On[:,].{0,160}/.exec(says)?.[0] ?? says.slice(-300),
      );
      const shared = "touch ~/shared-window";
      await line(
        `CALL Bash ${JSON.stringify({ command: shared, description: "Make another" })}`,
      );
      try {
        await until("the page shows what it asks", 180, async () => {
          await page.goto(`${base}/agents/${agent}#question`);
          await sleep(3000);
          return await card.getByText(shared, { exact: true }).isVisible();
        });
      } catch (error) {
        console.log(window.said().slice(-1500));
        throw error;
      }
      await looks("7-window-asks");
      const missing = (): boolean =>
        inside("ls ~/shared-window 2>/dev/null || true") === "";
      check("it hasn't run", missing());
      await card.getByRole("button", { name: "Allow once" }).tap();
      await until(
        "allowed on the phone, it ran in the window",
        60,
        () => !missing(),
      );
      check("allowed on the phone, it ran in the window", true);
      window.of.stdin?.write("\u0003\u0003");
    }
  } catch (error) {
    // What githost and the computer say is only this walk's, and made up.
    for (const path of [
      `/users/${encodeURIComponent(login ?? "")}/questions`,
      "/user/notices",
    ])
      console.log(
        path,
        JSON.stringify((await api("GET", path)).body).slice(0, 3000),
      );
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
    for (const one of passed) one.close();
    if (computer !== undefined) {
      const gone = await api("DELETE", `/user/runners/${computer}`);
      check("the computer is removed", gone.status === 204, gone.status);
    }
    for (const one of [login, resting, ...others]) {
      if (one === undefined) continue;
      const gone = await api(
        "DELETE",
        `/user/agents/${encodeURIComponent(one)}`,
      );
      check("the agent is revoked", gone.status === 200, gone.status);
    }
    try {
      docker("rm", "-f", BOX);
    } catch {
      // It never started.
    }
  }
}
