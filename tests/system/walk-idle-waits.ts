// A walk, not a test: what starts a turn for an agent that's idle on its person's own computer, and what waits for its
// next one (githost#1074); and, with PART=merge, an answer under a line (githost#1066), a goal its merge settles
// (githost#1070), and what an agent with no plugin read (githost#1065). The computer is a container with the real githost-runner, whose own copy of the
// plugin is what's tried, joined with a code, and the real Claude Code, its model made up. A turn is counted where it
// costs: a request to the model whose newest words aren't a tool's answer.
//
//   PART=<waits|merge> RUNNER=<githost-runner for Linux> CLAUDE=<folder with `claude`> GITHOST_WALK_TOKEN=… \
//     node scripts/live.ts --stand-in <login> tests/system/walk-idle-waits.ts
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, must, obj, str } from "../api/types.ts";
import { makeCode } from "../runner/join.ts";
import { startModel } from "./answers-model.ts";

export const minutes = 40;
const BOX = "w1074-studio";
/** Longer than the minute after which the plugin once started a turn by itself. */
const QUIET_SECS = 100;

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

interface Turn {
  readonly at: number;
  /** The newest words it was given. */
  readonly words: string;
}

/** In front of the made-up model: every turn that reaches it, with what began it. */
async function counted(
  to: string,
): Promise<{ port: number; turns: Turn[]; close: () => void }> {
  const turns: Turn[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if ((req.url ?? "").split("?")[0]?.endsWith("/messages") === true) {
        const asked = obj(JSON.parse(body.toString("utf8")));
        const newest = obj(arr(asked["messages"]).at(-1) ?? {});
        const content = newest["content"];
        const blocks =
          typeof content === "string"
            ? [{ type: "text", text: content }]
            : arr(content).map((b) => obj(b));
        const tools =
          Array.isArray(asked["tools"]) && asked["tools"].length > 0;
        if (tools && !blocks.some((b) => b["type"] === "tool_result"))
          turns.push({
            at: Date.now(),
            words: blocks
              .map((b) => (typeof b["text"] === "string" ? b["text"] : ""))
              .join("\n"),
          });
      }
      const on = request(
        to + (req.url ?? "/"),
        { method: req.method, headers: { ...req.headers, host: "model" } },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      on.on("error", () => res.destroy());
      on.end(body);
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  return {
    port: (server.address() as AddressInfo).port,
    turns,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, context, base, step, check, api, shot } = w;
  const tag = Date.now().toString(36);
  const model = await startModel();
  const front = await counted(model.url);
  const { turns } = front;
  let computer: string | undefined;
  let repo: string | undefined;
  const made: string[] = [];
  const at = (login: string): string => `/users/${encodeURIComponent(login)}`;
  const state = async (login: string): Promise<string> =>
    String(obj((await api("GET", `${at(login)}/sessions`)).body)["state"]);
  try {
    step("sets up a computer");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const forward = `const n=require("net");n.createServer(s=>{const u=n.connect(${String(front.port)},"host.docker.internal");s.pipe(u).pipe(s);for(const x of [s,u])x.on("error",()=>{s.destroy();u.destroy()})}).listen(${String(front.port)},"127.0.0.1");setInterval(()=>{},1e9)`;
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
      "-e",
      `ANTHROPIC_BASE_URL=http://127.0.0.1:${String(front.port)}`,
      "-e",
      "CLAUDE_CODE_OAUTH_TOKEN=made-up-for-this-walk", // secrets-ok
      "-e",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
      "-e",
      "DISABLE_AUTOUPDATER=1",
      "-e",
      "ENABLE_TOOL_SEARCH=false",
      "mcr.microsoft.com/devcontainers/typescript-node:latest",
      "node",
      "-e",
      forward,
    );
    docker("exec", BOX, "ln", "-s", "/opt/claude/claude", "/usr/local/bin/");
    inside(
      `mkdir -p ~/.claude && echo '{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}' > ~/.claude/settings.json && echo '{"numStartups":1,"hasCompletedOnboarding":true}' > ~/.claude.json`,
    );
    console.log(`    ${inside("githost-runner --version; claude --version")}`);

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
    inside(
      "pkill -INT -x githost-runner || pkill -INT -f 'githost-runner join' || true",
    );
    await sleep(8000);
    inside(
      `cd ~/.githost-runner && node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync("config.json"));c.pass_env=["CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_BASE_URL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC","DISABLE_AUTOUPDATER","ENABLE_TOOL_SEARCH"];f.writeFileSync("config.json",JSON.stringify(c))'`,
    );
    const running = types("githost-runner");
    await until("githost-runner runs", 120, () =>
      running.said().includes("Standing by for your agents."),
    );
    const online = async (): Promise<string | undefined> => {
      const one = arr(obj((await api("GET", "/user/runners")).body)["runners"])
        .map((r) => obj(r))
        .find(
          (r) =>
            (r["removed_at"] === undefined || r["removed_at"] === null) &&
            r["online"] === true &&
            String(r["name"]).includes("studio"),
        );
      return one === undefined ? undefined : String(one["id"]);
    };
    await until("the computer is online", 60, async () => {
      computer = await online();
      return computer !== undefined;
    });

    step("makes a repository with two issues, and an agent that works there");
    const name = `walk-1074-${tag}`;
    const r = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("a repository is made", r.status === 201, r.status);
    repo = `${me}/${name}`;
    const opens = async (title: string): Promise<number> => {
      const i = await api("POST", `/repos/${repo ?? ""}/issues`, { title });
      check(`"${title}" is opened`, i.status === 201, i.status);
      return Number(obj(i.body)["number"]);
    };
    const follows = await opens("Count the beds");
    const asked = await opens("Draw the map");
    const it = `${me}/${name}`;
    const m = await api("POST", "/user/agents", { name });
    check("an agent is made", m.status === 201, m.status);
    made.push(it);
    const g = await api("PUT", `/repos/${repo}/collaborators/${it}`, {
      permission: "push",
    });
    check("it may write there", g.status < 300, g.status);
    const says = async (issue: number, body: string): Promise<number> => {
      const c = await api(
        "POST",
        `/repos/${repo ?? ""}/issues/${String(issue)}/comments`,
        { body },
      );
      check(
        `its person comments on #${String(issue)}`,
        c.status === 201,
        c.status,
      );
      return Date.now();
    };
    const call = (tool: string, input: object): string =>
      `CALL mcp__githost__${tool} ${JSON.stringify(input)}`;

    const start = async (lines: readonly string[]): Promise<void> => {
      const s = await api("POST", `${at(it)}/sessions`, {
        runner: computer,
        message: lines.join("\n"),
      });
      check("it's started on the computer", s.status === 202, s.status);
    };

    /** Until no turn has begun for `secs`, and it's still up. */
    const rests = async (secs = 20): Promise<void> => {
      await until("it's idle", 300, () => {
        const last = turns.at(-1)?.at ?? 0;
        return Date.now() - last > secs * 1000;
      });
      console.log(
        `    idle, ${await state(it)}, ${String(turns.length)} turns so far`,
      );
    };
    const quiet = async (what: string): Promise<void> => {
      const before = turns.length;
      await sleep(QUIET_SECS * 1000);
      const since = turns.slice(before);
      const now = await state(it);
      check(
        `${what}: no turn in ${String(QUIET_SECS)} s`,
        since.length === 0,
        since.map((t) => t.words.slice(0, 300)),
      );
      check("and it was up all the while", now === "running", now);
    };
    const turnFor = async (
      what: string,
      from: number,
      holds: RegExp,
      secs = 120,
    ): Promise<string> => {
      const found = (): Turn | undefined =>
        turns.find((t) => t.at >= from - 2000 && holds.test(t.words));
      await until(what, secs, () => found() !== undefined).catch(
        () => undefined,
      );
      const t = found();
      check(
        `${what}${t === undefined ? "" : `, ${((t.at - from) / 1000).toFixed(0)} s later`}`,
        t !== undefined,
        turns
          .filter((x) => x.at >= from - 2000)
          .map((x) => x.words.slice(0, 200)),
      );
      return t?.words ?? "";
    };

    if (process.env["PART"] !== "merge") {
      step("starts it: it takes part in one issue, and opens another");
      await start([
        "Please say on the first issue that you're counting, and open one of your own.",
        call("comment", { repo, number: follows, markdown: "Counting them." }),
        call("open_issue", { repo, title: "Bed 4 is empty" }),
      ]);
      const issues = async (): Promise<Record<string, unknown>[]> =>
        arr(
          (await api("GET", `/repos/${repo ?? ""}/issues?state=all`)).body,
        ).map((i) => obj(i));
      const own = async (): Promise<Record<string, unknown> | undefined> =>
        (await issues()).find((i) => i["title"] === "Bed 4 is empty");
      await until(
        "it opened an issue",
        300,
        async () => (await own()) !== undefined,
      );
      const mine = Number(must(await own(), "its issue")["number"]);

      step(
        "a comment that isn't addressed to it, on an issue it takes part in",
      );
      await rests();
      await says(follows, "The beds by the wall are new this spring.");
      await quiet("a comment naming nobody, where it only takes part");

      step("a mention, on another issue");
      const named = await says(asked, `@${it} could the map have a scale?`);
      const heard = await turnFor(
        "a mention starts a turn",
        named,
        /have a scale/,
      );
      check(
        "which has what waited, whole",
        heard.includes("The beds by the wall are new this spring."),
      );
      console.log(`    it was given:\n${heard.slice(0, 1800)}`);

      step("its person, naming nobody, on the issue it opened");
      await rests();
      const theirs = await says(mine, "Which bed did you find empty?");
      await turnFor(
        "a comment on its own issue starts a turn",
        theirs,
        /did you find empty/,
      );

      step("asleep, its person comments on the issue it opened");
      const from = Date.now();
      await until("it's asleep", 900, async () => {
        await sleep(6000);
        return (await state(it)) === "asleep";
      });
      console.log(
        `    asleep after ${((Date.now() - from) / 1000).toFixed(0)} s`,
      );
      await says(follows, "One more row was added.");
      const before = turns.length;
      await sleep(60_000);
      check(
        "a comment that isn't addressed to it leaves it asleep",
        turns.length === before && (await state(it)) === "asleep",
        await state(it),
      );
      const wakes = await says(mine, "And is bed 5 empty too?");
      const woken = await turnFor(
        "one on its own issue wakes it",
        wakes,
        /bed 5 empty/,
        180,
      );
      check("with what waited", woken.includes("One more row was added."));
      return;
    }

    step("PART=merge: it has a goal, and opens a pull request");
    const goal = await api("PUT", `${at(it)}/goal`, {
      sentence: "The map is on main.",
    });
    check("it has a goal", goal.status < 300, goal.status);
    await start([
      "Please draw the map, and open a pull request.",
      call("commit_files", {
        repo,
        branch: "map",
        from: "main",
        message: "Draw the map",
        edits: [{ path: "map.md", content: "The scale is 1:100.\n" }],
      }),
      call("open_pull_request", {
        repo,
        head: "map",
        base: "main",
        title: "Draw the map",
      }),
    ]);
    const pulls = async (): Promise<Record<string, unknown>[]> =>
      arr((await api("GET", `/repos/${repo ?? ""}/pulls?state=all`)).body).map(
        (p) => obj(p),
      );
    await until(
      "it opened a pull request",
      300,
      async () => (await pulls()).length > 0,
    );
    const pull = must((await pulls())[0], "its pull request");
    const number = Number(pull["number"]);

    step("its person asks on a line of it (githost#1066)");
    await rests();
    const onLine = Date.now();
    const line = await api(
      "POST",
      `/repos/${repo}/pulls/${String(number)}/comments`,
      {
        body: "Is that the right scale for the wall?",
        path: "map.md",
        line: 1,
        side: "RIGHT",
        commit_id: obj(pull["head"])["sha"],
      },
    );
    check("the comment is on the line", line.status === 201, line.status);
    const id = Number(obj(line.body)["id"]);
    const quoted = await turnFor(
      "a comment on a line starts a turn",
      onLine,
      /right scale for the wall/,
    );
    check(
      "and says how to answer there",
      quoted.includes(
        `to answer there: comment with in_reply_to ${String(id)}`,
      ),
      quoted.slice(0, 900),
    );
    await rests();
    await api("POST", `${at(it)}/messages`, {
      text: `Please answer it.\n${call("comment", { repo, number, in_reply_to: id, markdown: "Yes, the wall is ten meters." })}`,
    });
    await until("it answered", 120, async () =>
      arr(
        (
          await api(
            "GET",
            `/repos/${repo ?? ""}/pulls/${String(number)}/comments`,
          )
        ).body,
      ).some((c) => Number(obj(c)["in_reply_to_id"]) === id),
    );
    check("its answer is under the line", true);
    await page.goto(`${base}/${repo}/pull/${String(number)}`);
    await shot("line-answered", true);

    step("its person merges, and it says its goal is done (githost#1070)");
    await rests();
    const merged = Date.now();
    const m1 = await api(
      "PUT",
      `/repos/${repo}/pulls/${String(number)}/merge`,
      {},
    );
    check("it's merged", m1.status === 200, m1.status);
    await turnFor("the merge starts a turn", merged, /merged/i);
    await rests();
    await api("POST", `${at(it)}/messages`, {
      text: `Please say your goal is done.\n${call("goal_done", { evidence: [{ kind: "pull_request", ref: `${repo}#${String(number)}` }] })}`,
    });
    await until("the merge settles its goal", 120, async () => {
      const now = await api("GET", `${at(it)}/goal`);
      return now.status === 200 && obj(now.body)["goal"] === null;
    });
    console.log(
      `    its goal now: ${JSON.stringify((await api("GET", `${at(it)}/goal`)).body).slice(0, 400)}`,
    );
    await rests(8);
    await quiet("a goal its merge settled");
    const later = await says(asked, `@${it} is there a second map?`);
    const along = await turnFor("a mention starts a turn", later, /second map/);
    console.log(`    it was given:\n${along.slice(0, 1500)}`);
    check(
      "which says that its goal was called done",
      /called done/i.test(along),
    );

    step("an agent with no plugin reads what it's told (githost#1065)");
    const plain = `${me}/${name}-api`;
    const p = await api("POST", "/user/agents", { name: `${name}-api` });
    check("a second agent is made", p.status === 201, p.status);
    made.push(plain);
    const token = str(obj(p.body)["token"], "its token");
    const role = await api("PUT", `/repos/${repo}/collaborators/${plain}`, {
      permission: "push",
    });
    check("it may write there too", role.status < 300, role.status);
    const c2 = await api(
      "POST",
      `/repos/${repo}/issues/${String(follows)}/comments`,
      { body: `@${plain} how many beds are there?` },
    );
    const to2 = Number(obj(c2.body)["id"]);
    const heard = async (): Promise<unknown> => {
      const c = await api(
        "GET",
        `/repos/${repo ?? ""}/issues/comments/${String(to2)}`,
      );
      return arr(obj(c.body)["mentioned"] ?? [])
        .map((x) => obj(x))
        .find((x) => x["login"] === plain)?.["read_at"];
    };
    const as = async (method: string, path: string): Promise<Response> =>
      await fetch(`${base}/api/v3${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
    let thread: string | undefined;
    await until("it has a notification", 60, async () => {
      const waiting: unknown = await (await as("GET", "/notifications")).json();
      // Beside the one about its new role.
      const first = arr(waiting)
        .map((x) => obj(x))
        .find((x) =>
          String(obj(x["subject"])["url"]).endsWith(
            `/issues/${String(follows)}`,
          ),
        );
      thread = first === undefined ? undefined : String(first["id"]);
      return thread !== undefined;
    });
    const unheard = await heard();
    check(
      "until it reads it, the comment says it hasn't",
      unheard === null || unheard === undefined,
      unheard,
    );
    const read = await as("PATCH", `/notifications/threads/${thread ?? ""}`);
    check("it marks it read", read.status === 205, read.status);
    const readAt = Date.now();
    await until("the comment says it was read", 90, async () => {
      const h = await heard();
      return h !== null && h !== undefined;
    });
    console.log(
      `    said within ${((Date.now() - readAt) / 1000).toFixed(0)} s: ${JSON.stringify(await heard())}`,
    );
    await page.goto(`${base}/${repo}/issues/${String(follows)}`);
    const words = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check("the page says so", / read it/.test(words), words.slice(-700));
    await shot("read-it", true);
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
    console.log(JSON.stringify(turns.map((t) => t.words.slice(0, 200))));
    throw error;
  } finally {
    step("clears up");
    front.close();
    model.close();
    for (const one of made) {
      const gone = await api("POST", `${at(one)}/retire`, {
        reason: "The walk is over.",
      });
      check("the agent is retired", gone.status < 300, gone.status);
    }
    await sleep(15_000);
    if (repo !== undefined) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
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
