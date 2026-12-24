// A walk, not a test: a codespace of one's own (program#474), made and run by githost. rhea makes one through
// GitHub's Codespaces API, starts an agent there before anything else, signs in to Claude in it (a made-up
// sign-in answered by a made-up model), and types githost-runner. The agent put there earlier waits, then runs
// on that sign-in with nothing more typed. It rests, a message wakes it, and Ctrl-C puts it to sleep. Its machine is
// killed just after a message was answered, and it has that message once: kept, or given again (#742). Then rhea
// stops the codespace in the middle of the agent's turn: opening it starts nothing, and writing to the agent does.
// Last, the agent is retired while the codespace sleeps, and the next start saves what it never pushed (githost#780).
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:main . &&
//     node tests/system/walk-codespace-of-ones-own.ts
//
// Also GITHOST_AGENT_IMAGE (default githost-agent:main), and GITHOST_AGENT_GITHOSTD (scripts/agent-githostd.ts), a
// githostd to run in place of the image's. Starts its own serve with agents' containers on.
// The model does what tests/runner/container/stand-in.ts says: "RUN <command>" runs one, anything else is
// answered "ok". It isn't Claude Code's own check of a command in auto mode, so one that needs the check never
// runs here: the walk looks for it to have been asked, where an agent that may run nothing is refused. Prints each check, and exits 1 if any failed.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { pictures, watching, type Moment } from "./own-codespace-pictures.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const AGENT = "fern";
const REPO = "garden";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const SIGN_IN = "/home/agent/.claude/.credentials.json"; // paths-ok: the image's own user
/** Where the pictures go, for design-chief to look at; none are taken without a browser to take them in. */
const PICTURES = join(process.env.TMPDIR ?? "/tmp", "own-codespace-pictures"); // paths-ok: the walker's own

const field = (v: unknown, ...keys: readonly (string | number)[]): unknown => {
  let at: unknown = v;
  for (const k of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined;
  return at;
};

/** When the machine was killed; undefined before. */
let killed: number | undefined;
let failed = false;
const check = (what: string, ok: boolean, got: unknown): void => {
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}: ${JSON.stringify(got).slice(0, ok ? 600 : 8000)}`,
  );
};
const note = (what: string, got: unknown): void => {
  console.log(`     ${what}: ${JSON.stringify(got).slice(0, 600)}`);
};

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

/** `f`'s answer once it has one, within `seconds`. */
async function until<T>(
  what: string,
  f: () => Promise<T | undefined>,
  seconds = 120,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const v = await f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("never: " + what);
}

// The made-up model, and which sign-in each call to it came on.
const bearers = new Set<string>();
const model = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (path === "/v1/messages")
    bearers.add(req.headers.authorization ?? "no sign-in");
  void standIn.handle(req, res, path);
});
await new Promise<void>((r) => {
  model.listen(0, "0.0.0.0", r);
});
const modelPort = String((model.address() as AddressInfo).port);

/** This machine, from a container: on Linux it shares this one's network (agent-container-host.ts). */
const MACHINE =
  process.platform === "linux" ? "127.0.0.1" : "host.docker.internal";
/** What the woken container's githostd said, kept though the container may be gone by the time it's read. */
const wokenSaid: string[] = [];

const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
/** What it said of sessions, wakes and the runner's reports, with when it was said. */
const moments: { readonly at: number; readonly line: string }[] = [];
const heardOf = (line: string): void => {
  said.push(line);
  if (
    /inbox:|githost-wake|githost-session-moved|"path":"\/api\/runner(\/report|\/jobs\/take|\/sessions\/[^"]*\/state)?"/.test(
      line,
    )
  )
    moments.push({ at: Date.now(), line });
};
createInterface({ input: serve.stderr }).on("line", (l) => {
  heardOf(l);
  if (process.env.SYSTEM_LOG === "1") console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    heardOf(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready)
  throw new Error("serve exited before ready:\n" + said.slice(-40).join("\n"));
console.log("githost is up");

async function call(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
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
  let parsed: unknown = text;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON: kept as text.
  }
  return { status: res.status, body: parsed };
}

async function api(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const r = await call(method, path, token, body);
  if (r.status >= 300 || JSON.stringify(r.body).includes('"isError":true'))
    throw new Error(
      `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 600)}`,
    );
  return r.body;
}

async function tool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return field(
    await api("POST", "/mcp", token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    "result",
  );
}

let container = "";
/** Every container the walk's codespace ran in: a wake from sleep starts a new one. */
const made: string[] = [];
try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  const repo = await api("POST", "/api/v3/user/repos", token, {
    name: REPO,
    auto_init: true,
  });

  // GitHub's create, as `gh codespace create` calls it. Docker here is shared, so its container is the one
  // that wasn't there before.
  const ours = (): readonly string[] =>
    docker("ps", "-q", "--filter", "name=githost-ac-")
      .split("\n")
      .filter((id) => id !== "" && !there.includes(id));
  const there: readonly string[] = docker(
    "ps",
    "-q",
    "--filter",
    "name=githost-ac-",
  ).split("\n");
  const created = await api("POST", "/api/v3/user/codespaces", token, {
    repository_id: field(repo, "id"),
    ref: "main",
    machine: "standard-1",
  });
  const name = String(field(created, "name"));
  note("POST /user/codespaces", created);
  /** The page as its person lands on it, at `moment`; a picture that can't be taken is said, not failed. */
  const shoot = async (moment: Moment): Promise<void> => {
    if (
      (process.env.PROGRAM_BROWSER ?? "") === "" &&
      (process.env.PROGRAM_WEBKIT ?? "") === ""
    )
      return;
    try {
      const files = await pictures({
        base: BASE,
        name,
        session,
        moment,
        dir: PICTURES,
      });
      note(
        `pictures, ${moment}`,
        files.map((f) => f.split("/").at(-1)),
      );
    } catch (e) {
      note(`pictures, ${moment}, not taken`, String(e).slice(0, 400));
    }
  };
  const at = `/api/v3/user/codespaces/${name}`;
  const madeAt = Date.now();
  const up = await until(
    "the codespace Available",
    async () => {
      const r = await api("GET", at, token);
      return field(r, "state") === "Available" ? r : undefined;
    },
    600,
  );
  check(
    `the codespace is Available, ${String(Date.now() - madeAt)} ms after it was made`,
    true,
    field(up, "state"),
  );
  const ids = ours();
  container = ids[0] ?? "";
  made.push(...ids);
  check("one container for it", ids.length === 1 && container !== "", ids);
  /** Run in the container, waiting while it's paused: it is for a moment whenever its disk is saved. */
  const inside = (script: string, user?: string): string => {
    for (let tries = 0; ; tries++)
      try {
        return docker(
          "exec",
          ...(user === undefined ? [] : ["-u", user]),
          container,
          "sh",
          "-c",
          script,
        );
      } catch (e) {
        if (tries === 240 || !String(e).includes("is paused")) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
  };

  // Claude Code goes to the made-up model, by the machine's settings, as it would to Anthropic. Anthropic
  // itself can't be reached: the made-up sign-in never goes there, and its refusal of it isn't read as the
  // person's sign-in ending.
  // `sleep` is allowed, as its person might: it's in a command below, and auto mode's check can't answer here.
  const settings = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: `http://${MACHINE}:${modelPort}` },
    permissions: { allow: ["Bash(sleep:*)"] },
  });
  /** The made-up model, and Anthropic out of reach, on whichever container the codespace is in now. */
  const toModel = (): void => {
    inside(
      [
        `mkdir -p /etc/claude-code && printf %s '${settings}' > /etc/claude-code/managed-settings.json`,
        "grep -q api.anthropic.com /etc/hosts || echo '127.0.0.1 api.anthropic.com platform.claude.com claude.ai console.anthropic.com statsig.anthropic.com' >> /etc/hosts",
      ].join(" && "),
      "root",
    );
  };
  toModel();
  await shoot("signed-out");

  // An agent put there before anyone signed in, or said agents may work there, waits.
  const started = await tool(token, "start_agent", {
    agent: AGENT,
    new: { repositories: [`${PERSON}/${REPO}`], role: "write" },
    message: "RUN echo hello from $(hostname) > hello.txt; ls -la",
    runner: name,
  });
  note("start_agent, before the sign-in", field(started, "structuredContent"));
  const agent = String(field(started, "structuredContent", "agent"));
  const sessions = `/api/v3/users/${agent}/sessions`;
  const first = async (): Promise<unknown> =>
    field(await api("GET", sessions, token), "sessions", 0);
  await new Promise((r) => setTimeout(r, 20_000));
  const held = await first();
  check(
    "20 s on, it waits rather than running or failing",
    field(held, "state") === "starting",
    [field(held, "state"), field(held, "end_reason")],
  );
  // It says what it waits for, as its person would read it: on `agent`, and as REST's waiting_for.
  const told = await tool(token, "agent", { agent });
  check(
    "the agent says what it waits on its person for",
    field(told, "structuredContent", "held", "reason") !== undefined &&
      /hasn't started: nobody is signed in to Claude in your codespace/.test(
        JSON.stringify(field(told, "content")),
      ),
    [field(told, "structuredContent", "held"), field(told, "content")],
  );
  note("the codespace while it waits", await api("GET", at, token));
  // Started by its person, by name: githost brings githost-runner up there itself (cbc0a0bd8d).
  note(
    "githost-runner already running there, before anyone types it",
    inside("pgrep -fa githost-runner || echo none"),
  );

  // The person signs in to Claude there.
  const signIn = JSON.stringify({
    claudeAiOauth: {
      accessToken: "made-up-access",
      refreshToken: "made-up-refresh",
      expiresAt: Date.now() + 8 * 3600_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
    },
  });
  inside(`umask 077; printf %s '${signIn}' > ${SIGN_IN}`);
  const before = inside(`sha256sum ${SIGN_IN}`);
  const same = (): boolean => inside(`sha256sum ${SIGN_IN}`) === before;

  /** `githost-runner`, typed in the codespace: what it has said, and Ctrl-C. */
  const typed = (): { said: () => string; stop: () => Promise<void> } => {
    let out = "";
    const p = spawn("docker", ["exec", container, "githost-runner"]);
    p.stdout.on("data", (b: Buffer) => (out += b.toString()));
    p.stderr.on("data", (b: Buffer) => (out += b.toString()));
    const ended = new Promise<void>((done) =>
      p.on("exit", () => {
        done();
      }),
    );
    return {
      said: () => out,
      stop: async () => {
        inside("pkill -INT -fx githost-runner");
        await ended;
      },
    };
  };
  const front = typed();
  await until("it stands by", () =>
    Promise.resolve(front.said().includes("Standing by") ? true : undefined),
  );
  const stood = Date.now();
  // What the codespace and its container do meanwhile, said when it changes.
  let was = "";
  const watch = async (): Promise<void> => {
    const state = String(field(await api("GET", at, token), "state"));
    let box = "gone";
    try {
      box = docker("inspect", "-f", "{{.State.Status}}", container).trim();
    } catch {
      // Gone.
    }
    const now = `${state}, container ${box}, ours ${JSON.stringify(ours())}`;
    if (now !== was) note("while it waits", now);
    was = now;
  };
  const s = await until(
    "the agent's session runs",
    async () => {
      await watch();
      const v = await first();
      return field(v, "native_id") !== null || field(v, "state") === "ended"
        ? v
        : undefined;
    },
    300,
  );
  check(
    `the agent that waited runs, ${String(Date.now() - stood)} ms after standing by`,
    field(s, "state") === "running",
    field(s, "state") === "running"
      ? field(s, "state")
      : [s, front.said().slice(-3000)],
  );
  await until("the model asked", () =>
    Promise.resolve(
      standIn.answers.some(
        (a) => "text" in a && a.text.startsWith("It printed"),
      )
        ? true
        : undefined,
    ),
  );
  // As on its person's computer, auto mode decides what an agent may run. Anything else has nobody to ask, and
  // refuses all but reading (program#474, deploy 48).
  const printed = standIn.answers
    .flatMap((a) => ("text" in a ? [a.text] : []))
    .find((t) => t.startsWith("It printed"));
  check(
    "the agent's command goes to auto mode's check, and isn't refused for want of somebody to ask",
    printed !== undefined && /auto mode/i.test(printed),
    printed,
  );
  // What it would have written, for the checks below that it comes back to the same folder: its repository's clone,
  // where it begins (githost#1034), and not the agent's own folder above.
  inside(
    `cd "$(find / -xdev -type d -path '*/agents/*/${AGENT}/${REPO}' 2>/dev/null | head -1)" && echo hello from the walk > hello.txt`,
    "agent",
  );
  check(
    "every call was on the person's sign-in",
    [...bearers].join() === "Bearer made-up-access",
    [...bearers],
  );
  check("the sign-in is as it was", same(), same());
  check(
    "githost-runner says the agent came",
    front.said().includes(agent),
    front.said(),
  );

  // It rests and stops, as a codespace going to sleep does; a message wakes it.
  await front.stop();
  const resting = field(await first(), "state");
  check(
    "Ctrl-C stops githost-runner, and puts the agent to sleep",
    resting === "asleep" && front.said().includes("Stopped."),
    [resting, front.said().slice(-400)],
  );
  const again = typed();
  await until("it stands by again", () =>
    Promise.resolve(again.said().includes("Standing by") ? true : undefined),
  );
  await tool(token, "send", {
    to: [agent],
    text: "RUN cat hello.txt; echo woken",
  });
  const sent = Date.now();
  const woken = await until(
    "the message answered",
    () =>
      Promise.resolve(
        standIn.answers.find(
          (a) =>
            "text" in a &&
            a.text.startsWith("It printed") &&
            a.text.includes("woken"),
        ),
      ),
    300,
  );
  check(
    `a message woke the agent, ${String(Date.now() - sent)} ms on, in the same conversation and folder`,
    "text" in woken && woken.text.includes("hello from"),
    woken,
  );
  check("the sign-in is as it was after a wake", same(), same());
  await shoot("standing-by");
  /** The agent's turn over at githost, one that ended after `since`. A message sent sooner joins the turn, or is given
   * again with the next one, and the made-up model does only the first thing it's told. */
  const rested = async (since: number): Promise<void> => {
    await until("the turn over at githost", async () => {
      const usage = field(await first(), "reported_usage");
      return field(usage, "activity") === "idle" &&
        Date.parse(String(field(usage, "activity_since"))) >= since - 1000
        ? true
        : undefined;
    });
  };
  await rested(sent);

  // The codespace itself goes to sleep, and a message to its agent wakes it: a new container from its saved
  // disk, standing by again by itself, the agent going on there.
  await api("POST", `${at}/stop`, token);
  await until(
    "the codespace asleep",
    async () =>
      field(await api("GET", at, token), "state") === "Shutdown"
        ? true
        : undefined,
    300,
  );
  const sleptAt = Date.now();
  check("the codespace sleeps", true, "Shutdown");
  const before2 = new Set(docker("ps", "-aq").split("\n"));
  const page = await watching({
    base: BASE,
    session,
    dir: PICTURES,
    path: `/agents/${agent}`,
  });
  await tool(token, "send", {
    to: [agent],
    text: "RUN sleep 10; cat hello.txt; echo after a sleep",
  });
  const messaged = Date.now();
  // What its person sees on the agent's page 3 s and 10 s into the wake, beside the session it's read from.
  const shots = (async () => {
    for (const s of [3, 10]) {
      await new Promise((r) =>
        setTimeout(r, Math.max(0, messaged + s * 1000 - Date.now())),
      );
      const [v] = await Promise.all([
        api("GET", sessions, token),
        page?.look(`own-agent-waking-${String(s)}s`),
      ]);
      note(
        `the session ${String(s)} s into the wake`,
        ["state", "ended_why", "since", "reported_usage"].map((k) =>
          field(v, "sessions", 0, k),
        ),
      );
    }
  })().catch((e: unknown) => {
    note("the agent's page during the wake, not taken", String(e));
  });
  const next = await until(
    "a new container for it",
    () => {
      const fresh = ours().filter(
        (id) => !made.includes(id) && !before2.has(id),
      );
      return Promise.resolve(fresh[0]);
    },
    300,
  );
  container = next;
  made.push(next);
  const log = spawn("docker", ["logs", "-f", next], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const out of [log.stdout, log.stderr])
    createInterface({ input: out }).on("line", (l) => wokenSaid.push(l));
  toModel();
  const back = await until(
    "the codespace Available again",
    async () => {
      const r = await api("GET", at, token);
      return field(r, "state") === "Available" ? r : undefined;
    },
    300,
  );
  check(
    `a message woke the sleeping codespace, Available ${String(Date.now() - messaged)} ms on`,
    field(back, "state") === "Available",
    field(back, "state"),
  );
  // The command waits 10 s, so its page can be seen with it at work.
  await until(
    "the message after a sleep acted on",
    () =>
      Promise.resolve(
        standIn.answers.find(
          (a) => "command" in a && a.command.includes("after a sleep"),
        ),
      ),
    300,
  );
  const actedOn = Date.now() - messaged;
  const afterSleep = await until(
    "the message after a sleep answered",
    () =>
      Promise.resolve(
        standIn.answers.find(
          (a) =>
            "text" in a &&
            a.text.startsWith("It printed") &&
            a.text.includes("after a sleep"),
        ),
      ),
    300,
  );
  check(
    `its agent went on after the sleep, ${String(actedOn)} ms after the message, with its files`,
    "text" in afterSleep && afterSleep.text.includes("hello from"),
    afterSleep,
  );
  check("still signed in after the sleep", same(), same());
  note("asleep for", `${String(messaged - sleptAt)} ms`);
  await shots;
  await page?.close();

  // Its machine dies just after a message was answered. Whether or not the conversation that comes back has that
  // message, the agent has it once: kept there, or given again (githost/githost#742).
  await tool(token, "send", {
    to: [agent],
    text: "RUN echo before the kill",
  });
  await until(
    "the message before the kill answered",
    () =>
      Promise.resolve(
        standIn.answers.find(
          (a) =>
            "text" in a &&
            a.text.startsWith("It printed") &&
            a.text.includes("before the kill"),
        ),
      ),
    300,
  );
  // The plugin says so to githost at once: killed sooner, it was never heard, which isn't this case.
  await new Promise((r) => setTimeout(r, 3000));
  /** githostd's log and record there, its agents' conversations, and what the plugin said of a lost one. */
  const looked = (when: string): void => {
    console.log(`\n--- ${when} (${new Date().toISOString()})`);
    // Its own output is on both streams.
    console.log(
      execFileSync("sh", ["-c", `docker logs -t --tail 60 ${container} 2>&1`], {
        encoding: "utf8",
      }),
    );
    console.log(
      inside(
        "tail -c 3000 ~/.githost-runner/records.jsonl; echo; ls -l --time-style=full-iso ~/.claude/projects/*/; grep -rhoIE 'githost: (this conversation went back|the conversation couldn).{0,200}' ~/.claude ~/.githost-runner 2>/dev/null | sort -u | head; grep -o '\"copied_from\".*' -A6 ~/.githost-runner/state.json | head -8; true",
      ),
    );
  };
  looked("before the kill");
  docker("kill", "-s", "KILL", container);
  const at0 = Date.now();
  killed = at0;
  await tool(token, "send", {
    to: [agent],
    text: "RUN echo after the kill",
  });
  container = await until(
    "a new container after the kill",
    () => Promise.resolve(ours().find((id) => !made.includes(id))),
    600,
  );
  made.push(container);
  note("a new container after the kill", `${String(Date.now() - at0)} ms`);
  toModel();
  /** What the person's messages say in the conversation written last, a line each. */
  const heard = (): readonly string[] =>
    inside(
      'cat "$(ls -t ~/.claude/projects/*/*.jsonl | head -1)" 2>/dev/null || true',
    )
      .split("\n")
      .filter(
        (l) =>
          // A message of its own, or beside another prompt, as what piled up is given.
          (l.includes('"type":"user"') ||
            l.includes('"type":"hook_additional_context"')) &&
          !l.includes('"type":"api-request-blob"') &&
          l.includes("githost delivery "),
      )
      .map((l) => l.slice(0, 3000));
  await until(
    "the message after the kill in its conversation",
    () =>
      Promise.resolve(
        heard().some((l) => l.includes("echo after the kill"))
          ? true
          : undefined,
      ),
    300,
  );
  // What a lost conversation had may be given again a little after the wake.
  for (let i = 0; i < 30; i++) {
    if (heard().some((l) => l.includes("echo before the kill"))) break;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  looked("after the kill");
  console.log(
    said
      .filter((l) => /recheck|unread|again/i.test(l))
      .slice(-20)
      .join("\n"),
  );
  for (const l of heard())
    console.log("     given: " + l.replace(/^.*?githost delivery /, ""));
  const beforeKill = heard().filter((l) => l.includes("echo before the kill"));
  check(
    "it has the message from before the kill, once",
    beforeKill.length === 1,
    beforeKill,
  );
  note(
    "that message was",
    beforeKill[0]?.includes("You were given this") === true
      ? "lost with the machine, and given again"
      : "still in the conversation",
  );

  await rested(at0);

  // Its person stops it in the middle of the agent's turn, with a commit of their own never pushed.
  await tool(token, "send", {
    to: [agent],
    text: "RUN sleep 45; echo cut off",
  });
  await until(
    "the turn to stop under way",
    () =>
      Promise.resolve(
        standIn.answers.some(
          (a) => "command" in a && a.command.includes("cut off"),
        )
          ? true
          : undefined,
      ),
    300,
  );
  const clone = inside(
    `find / -xdev -type d -name .git -path '*/${REPO}/.git' -not -path '*/agents/*' 2>/dev/null | head -1 | xargs -r dirname`,
  );
  note("its person's own clone", clone);
  inside(
    `cd '${clone}' && git -c user.name=${PERSON} -c user.email=${PERSON}@example.test commit -q --allow-empty -m 'Never pushed'`,
    "agent",
  );
  await api("POST", `${at}/stop`, token);
  const down = await until(
    "the codespace stopped in the middle of a turn",
    async () => {
      const r = await api("GET", at, token);
      return field(r, "state") === "Shutdown" ? r : undefined;
    },
    300,
  );
  check(
    "stopped, it says what was never pushed",
    field(down, "git_status", "ahead") === 1,
    field(down, "git_status"),
  );

  // Opening it isn't starting its agents.
  const acted = (): number =>
    standIn.answers.filter((a) => "command" in a).length;
  const calls = standIn.answers.length;
  await api("POST", `${at}/start`, token);
  container = await until(
    "a container for it opened again",
    () => Promise.resolve(ours().find((id) => !made.includes(id))),
    300,
  );
  made.push(container);
  toModel();
  await until(
    "the codespace open again",
    async () =>
      field(await api("GET", at, token), "state") === "Available"
        ? true
        : undefined,
    300,
  );
  await new Promise((r) => setTimeout(r, 30_000));
  const waits = field(
    await tool(token, "agent", { agent }),
    "structuredContent",
    "held",
  );
  check(
    "30 s after its person opened it, its agent has done nothing, and says it waits because they stopped it",
    standIn.answers.length === calls && field(waits, "reason") === "stopped",
    [standIn.answers.length - calls, waits, field(await first(), "state")],
  );

  // Writing to it is. It may be given the message it was cut off from first, so any command is it going on.
  const doing = acted();
  await tool(token, "send", { to: [agent], text: "RUN echo let go on" });
  const letGo = Date.now();
  await until(
    "the agent goes on once its person writes to it",
    () => Promise.resolve(acted() > doing ? true : undefined),
    300,
  );
  check(
    `its person's message let it go on, ${String(Date.now() - letGo)} ms on, and nothing holds it now`,
    field(
      await tool(token, "agent", { agent }),
      "structuredContent",
      "held",
    ) === null,
    field(await first(), "state"),
  );

  // Retired while its codespace sleeps, with a file it never pushed. That wakes nothing: the next start saves it.
  await rested(letGo);
  // Started with only a message, it has a clone of the one repository it works in (#938), with its hello.txt.
  const work = inside(
    `cd "$(find / -xdev -type d -path '*/agents/*/${AGENT}/${REPO}' 2>/dev/null | head -1)" && git rev-parse --show-toplevel`,
    "agent",
  );
  note("the agent's own clone", work);
  inside(`echo 'from ${AGENT}' > '${work}/unsaved.txt'`, "agent");
  const asleep = async (): Promise<true | undefined> =>
    field(await api("GET", at, token), "state") === "Shutdown"
      ? true
      : undefined;
  await api("POST", `${at}/stop`, token);
  await until("the codespace asleep before the retire", asleep, 300);
  await api("POST", `/api/v3/users/${encodeURIComponent(agent)}/retire`, token);
  await new Promise((r) => setTimeout(r, 20_000));
  const endedRef = async (): Promise<string | undefined> => {
    const ref = field(
      await api(
        "GET",
        `/api/v3/repos/${PERSON}/${REPO}/git/matching-refs/heads/ended/${agent}/`,
        token,
      ),
      0,
      "ref",
    );
    return typeof ref === "string" ? ref : undefined;
  };
  check(
    "20 s after its agent was retired, the codespace still sleeps and nothing is saved yet",
    (await asleep()) === true && (await endedRef()) === undefined,
    [await asleep(), await endedRef(), await first()],
  );
  await api("POST", `${at}/start`, token);
  const started2 = Date.now();
  container = await until(
    "a container for the start after the retire",
    () => Promise.resolve(ours().find((id) => !made.includes(id))),
    300,
  );
  made.push(container);
  const ref = await until(
    "the retired agent's ended branch",
    endedRef,
    120,
  ).catch(async (e: unknown) => {
    const v = await first();
    note("its session's kept", field(v, "kept"));
    note("its session's retired_work", field(v, "retired_work"));
    console.log(inside("tail -c 3000 ~/.githost-runner/records.jsonl"));
    throw e;
  });
  const file = await api(
    "GET",
    `/api/v3/repos/${PERSON}/${REPO}/contents/unsaved.txt?ref=${encodeURIComponent(ref.replace("refs/heads/", ""))}`,
    token,
  );
  check(
    `the next start saved the retired agent's work, ${String(Date.now() - started2)} ms on, on ${ref}`,
    Buffer.from(String(field(file, "content")), "base64")
      .toString()
      .trim() === `from ${AGENT}`,
    field(file, "content"),
  );
  await until(
    "its session naming the branch",
    async () =>
      JSON.stringify(field(await first(), "kept") ?? null).includes(
        ref.replace("refs/heads/", ""),
      )
        ? true
        : undefined,
    120,
  );
  note("the retired agent's session", await first());
} catch (e) {
  failed = true;
  console.log(`FAIL ${String(e)}`);
  console.log("\n--- serve, last lines ---\n" + said.slice(-60).join("\n"));
  console.log("model calls on: " + JSON.stringify([...bearers]));
  console.log(
    "model answered: " + JSON.stringify(standIn.answers).slice(0, 1500),
  );
  console.log("the woken container said:\n" + wokenSaid.slice(-80).join("\n"));
  if (container !== "")
    try {
      console.log(docker("logs", "--tail", "40", container));
      console.log(
        docker(
          "exec",
          container,
          "sh",
          "-c",
          "for f in $(find ~/.claude/projects -name '*.jsonl'); do echo \"$f $(stat -c 'made %w written %y size %s' $f)\"; grep -n 'githost delivery' $f | cut -c1-420; done; cat /etc/claude-code/managed-settings.json; echo; tail -c 4000 ~/.githost-runner/records.jsonl; ls ~/.githost-runner/agents/*/ 2>&1 | head; find ~/.claude/projects -name '*.jsonl' -exec tail -c 2500 {} \\; 2>/dev/null | tail -c 5000",
        ),
      );
    } catch (e) {
      console.log("couldn't look inside: " + String(e));
    }
} finally {
  // From just before the kill until well past the wake, whether or not the walk got to its end.
  if (killed !== undefined)
    for (const { at, line } of moments)
      if (at > killed - 5000 && at < killed + 240_000)
        console.log(
          `at ${new Date(at).toISOString()} (${((at - killed) / 1000).toFixed(1)} s): ${line.slice(0, 260)}`,
        );
  serve.kill("SIGTERM");
  await new Promise((r) => serve.once("exit", r));
  for (const id of made)
    try {
      docker("rm", "-f", "-v", id);
    } catch {
      // Gone already.
    }
  await idp.close();
  model.close();
}
console.log(failed ? "\nwalk: FAILED" : "\nwalk: passed");
process.exit(failed ? 1 : 0);
