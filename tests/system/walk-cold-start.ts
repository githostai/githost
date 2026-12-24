// A walk, not a test: an agent whose home holds a large clone goes to sleep (its machine shut down by
// the idle timeout, its home saved), and a person's message wakes it. Timed: the message sent, to the
// agent's first act (a tool call of its harness's, which calls back here). liveness.md's target:
// within 15 s typically, 60 s at worst. Each wake is a fresh container, as a cold start is.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-cold-start.ts      (Linux, away.ts)
//
// CLONE_MB (default 300): the goal repository's size, in incompressible bytes, so the clone is most
// of the home, as it is for agents on githost/program. HISTORY=1 puts those bytes in its history alone,
// as most of a long-lived repository's are. REPOS=2 gives the agent a second, small repository: its
// session then begins in its own folder, and a wake waits for no clone (githost#942). BESIDE=1 keeps the goal repository
// small, and has the agent make a repository of its own of that size beside it, whose name sorts first. CPUS (0.5, say)
// holds each machine to that much processor: an agent's usual size has half of one. WAKES (default 3). The harness is the fake
// (crates/githostd/tests/fake-claude.ts), so no model's turn is in the times: on githost.ai the
// model's first turn adds about 4 to 7 s (liveness.md's measures); and the folder comes back from
// local R2, which is far faster than production's. Prints a table, with githostd's own record of each
// restore (from the container's log), in seconds after the message. SYSTEM_LOG=1 shows the serve's log.
//
// Then the machine is killed while its clones are still coming back (KILL=0 leaves this out, for a
// githostd that puts everything back before its first act), and woken again: nothing its home held may
// be missing. Its clone has work nobody pushed: a commit, a change to a tracked file, an untracked one.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const CLONE_MB = Number(process.env.CLONE_MB ?? "300");
const WAKES = Number(process.env.WAKES ?? "3");
const KILL = process.env.KILL !== "0";
const HISTORY = process.env.HISTORY === "1";
const TWO = process.env.REPOS === "2";
const BESIDE = process.env.BESIDE === "1";
const CPUS = process.env.CPUS ?? "";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "walk-cold-"));

// The harness's tool calls land here: `/act`, each turn's first, and `/done`, once its clone is there
// and holds its work.
const acts: number[] = [];
const dones: number[] = [];
const actServer = createServer((req, res) => {
  (req.url === "/done" ? dones : acts).push(Date.now());
  res.end("ok");
});
const actPort = await new Promise<number>((resolve) =>
  actServer.listen(0, "127.0.0.1", () => {
    const a = actServer.address();
    resolve(typeof a === "object" && a !== null ? a.port : 0);
  }),
);

// The fake harness as the container can run it. What it's mounted over is a link to a `claude.exe`,
// an extension Node refuses to load, so the mounted file is a shell script that writes the fake out
// under a name with none, as plain JavaScript, and runs that. The fake's own script is in the agent's
// folder before its first turn, so that turn takes deliveries: githost wakes only an agent that has.
const FOLDER = `/home/agent/.githostd/agents/${PERSON}/sleeper`; // paths-ok
// A file of the clone's that the wake's turn waits for, and changed once by the first.
const LAST = HISTORY || BESIDE ? "GOAL.md" : "data-3-7.bin";
const ASIDE = [
  "git init -q ../aside",
  `for f in 0 1 2 3 4 5 6 7; do head -c ${String(Math.floor((CLONE_MB << 20) / 8))} /dev/urandom > ../aside/$f.bin; done`,
  "git -C ../aside add .",
  "git -C ../aside -c user.name=a -c user.email=a@example.invalid commit -qm Aside",
];
const WORK = [
  ...(BESIDE ? ASIDE : []),
  "echo unpushed > unpushed.txt && git add unpushed.txt",
  "git -c user.name=a -c user.email=a@example.invalid commit -qm Unpushed",
  `echo changed > changed.txt && echo more >> ${LAST}`,
].join(" && ");
const SCRIPT = {
  takesDeliveries: true,
  sh: [
    `curl -s http://127.0.0.1:${String(actPort)}/act`,
    `i=0; while [ ! -e ${FOLDER}/big/${LAST} ] && [ $i -lt 3000 ]; do sleep 0.2; i=$((i+1)); done`,
    `cd ${FOLDER}/big && { [ -e changed.txt ] || { ${WORK}; }; }`,
    `curl -s http://127.0.0.1:${String(actPort)}/done`,
  ],
};
const claude = join(tmp, "claude");
const fake = readFileSync(
  join(ROOT, "crates/githostd/tests/fake-claude.ts"),
  "utf8",
);
writeFileSync(
  claude,
  `#!/bin/sh
f=/tmp/fake-claude
[ -e $f ] || { cat > $f.$$ <<'FAKE_CLAUDE' && mv $f.$$ $f; }
import { existsSync as scripted, writeFileSync as writeScript } from "node:fs";
if (process.argv.includes("--bg") && !scripted(".fake-claude.json"))
  writeScript(".fake-claude.json", ${JSON.stringify(JSON.stringify(SCRIPT))});
${stripTypeScriptTypes(fake.replace(/^#!.*\n/, ""))}
FAKE_CLAUDE
exec node $f "$@"
`,
  { mode: 0o755 },
);

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_KEEP: "1",
    GITHOST_AGENT_CLAUDE: claude,
    GITHOST_AGENT_ENV:
      "GITHOSTD_IDLE_SECS=20 CLAUDE_CONFIG_DIR=/home/agent/.claude", // paths-ok
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const served: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  served.push(l);
  if (served.length > 400) served.shift();
  if (process.env.SYSTEM_LOG === "1" || l.includes("[agent-containers]"))
    console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => resolve(false));
});
if (!ready)
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");

const say = (s: string): void => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

const running = (): string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((s) => s !== "");
const lastContainer = (): string =>
  execFileSync(
    "docker",
    ["ps", "-aq", "--latest", "--filter", "name=githost-ac-"],
    { encoding: "utf8" },
  ).trim();
/** A container's log, both streams (githostd's record is on stderr), each line with its time. */
const logsOf = (id: string): string => {
  if (id === "") return "";
  const r = spawnSync("docker", ["logs", "-t", id], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  return r.stdout + r.stderr;
};
/** githostd's echoed restore records, from a container's log (counts only: stderr is published). */
const restoreLines = (log: string): string[] =>
  log
    .split("\n")
    .filter((l) =>
      /(restored=|clone_back=|clones_back=|history_back=|memory is back|no memory yet|launching=|kind="wake")/.test(
        l,
      ),
    );
/** Everything is back: the clones after the rest, and a large history after them, or (before that) all of it at once. */
const allBack = (log: string): boolean =>
  /memory is back/.test(log) ||
  (HISTORY ? /history_back=/ : /clones_back=/).test(log);
/** Those lines, each led by its seconds after `t0`. */
const since = (t0: number, log: string): string =>
  restoreLines(log)
    .map((l) => {
      const at = l.indexOf(" ");
      return `+${((Date.parse(l.slice(0, at)) - t0) / 1000).toFixed(1)} s ${l.slice(at + 1).replace(/^.*githostd: /, "")}`;
    })
    .join("; ");

const inside = (id: string, command: string): string =>
  execFileSync(
    "docker",
    ["exec", id, "sh", "-c", `cd /home/agent && ${command}`],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  );
/** Every file in the agent's home and its SHA-256, but for what's never saved. */
const homeOf = (id: string): Map<string, string> =>
  new Map(
    inside(
      id,
      "find . -type f -not -path './.cache/*' -not -path '*/tmp/*' -print0 | xargs -0 sha256sum",
    )
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => [l.slice(66), l.slice(0, 64)]),
  );
/** Its conversations, each file's text. */
const talksOf = (id: string, home: Map<string, string>): Map<string, string> =>
  new Map(
    [...home.keys()]
      .filter((f) => /\/projects\/.*\.jsonl$/.test(f))
      .map((f) => [f, inside(id, `cat '${f}'`)]),
  );

/** githostd's own record in a container, stopped or not, its end: what its printed log leaves out. Secrets hidden. */
const recordOf = (id: string): string => {
  const to = join(tmp, "records.jsonl");
  const r = spawnSync(
    "docker",
    ["cp", `${id}:/home/agent/.githostd/records.jsonl`, to], // paths-ok
    { encoding: "utf8" },
  );
  if (r.status !== 0) return r.stderr;
  return readFileSync(to, "utf8")
    .split("\n")
    .slice(-60)
    .join("\n")
    .replace(/:\/\/[^/@\s"]+@/g, "://***@")
    .replace(/(Bearer |token[^A-Za-z0-9]{1,5})[A-Za-z0-9._-]{16,}/gi, "$1***");
};

async function until<T>(
  what: string,
  ms: number,
  read: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (Date.now() > end)
      throw new Error(`no ${what} in ${String(ms / 1000)} s`);
    await sleep(250);
  }
}

// Held to CPUS as each comes up, from the first wake on (a slow first machine can fall asleep before its clone's history
// has come, and then each wake fetches that again): `docker update` takes a moment, so its first steps may run faster.
const slowed = new Set<string>();
let slow: NodeJS.Timeout | undefined;
const slowFromHere = (): void => {
  if (CPUS === "") return;
  slow = setInterval(() => {
    for (const id of running().filter((c) => !slowed.has(c)))
      if (spawnSync("docker", ["update", "--cpus", CPUS, id]).status === 0)
        slowed.add(id);
  }, 100);
};

let failed = false;
const rows: string[] = [];
try {
  const { token } = await claimFirstAdminSession(BASE, code, PERSON);
  // What its agents run on, sealed as gh seals it. Made up: nothing here reaches Anthropic.
  const secrets = "/api/v3/user/codespaces/secrets";
  const key = (await rest("GET", `${secrets}/public-key`, token)) as {
    key: string;
    key_id: string;
  };
  await rest("PUT", `${secrets}/ANTHROPIC_API_KEY`, token, {
    encrypted_value: sealValue("sk-ant-stand-in-" + "w".repeat(40), key.key),
    key_id: key.key_id,
    agents: "all",
  });

  // The goal repository: CLONE_MB of bytes no compression shrinks, in a few commits.
  const made = (await rest("POST", "/api/v3/user/repos", token, {
    name: "big",
  })) as { clone_url: string };
  const work = join(tmp, "big");
  mkdirSync(work, { recursive: true });
  const git = (...a: string[]) =>
    execFileSync("git", a, {
      cwd: work,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: PERSON,
        GIT_AUTHOR_EMAIL: "r@example.invalid",
        GIT_COMMITTER_NAME: PERSON,
        GIT_COMMITTER_EMAIL: "r@example.invalid",
      },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 26,
    });
  git("init", "-q", "-b", "main");
  writeFileSync(join(work, "GOAL.md"), "Sleep and wake.\n");
  // A push is at most 100 MB, so each commit goes on its own.
  const parts = 4;
  if (CLONE_MB / parts > 90) throw new Error("CLONE_MB is at most 360");
  const remote = made.clone_url.replace(
    "://",
    `://${PERSON}:${encodeURIComponent(token)}@`,
  );
  const t = Date.now();
  for (let p = 0; p < parts; p++) {
    for (let f = 0; f < 8; f++)
      writeFileSync(
        join(work, `data-${String(p)}-${String(f)}.bin`),
        randomBytes(Math.floor(((BESIDE ? 4 : CLONE_MB) << 20) / parts / 8)),
      );
    git("add", ".");
    git("commit", "-qm", `Part ${String(p)}`);
    git("push", "-q", remote, "main");
  }
  if (HISTORY) {
    git(
      "rm",
      "-q",
      "-r",
      "--",
      ...Array.from({ length: parts }, (_, p) => `data-${String(p)}-*`),
    );
    git("commit", "-qm", "Large no more");
    for (const m of ["Next", "Newest"])
      git("commit", "-q", "--allow-empty", "-m", m);
    git("push", "-q", remote, "main");
  }
  const repos = [`${PERSON}/big`];
  if (TWO) {
    await rest("POST", "/api/v3/user/repos", token, {
      name: "small",
      auto_init: true,
    });
    repos.push(`${PERSON}/small`);
  }
  say(`pushed ${String(CLONE_MB)} MB in ${String((Date.now() - t) / 1000)} s`);

  const agent = `${PERSON}/sleeper`;
  await rest("POST", "/api/v3/user/agents", token, {
    name: "sleeper",
    repositories: repos,
    role: "write",
  });
  await tool(token, "start_agent", {
    agent: "sleeper",
    goal: { text: "It sleeps, and a message wakes it" },
    repos,
    message: "first",
  });
  await until("container for the agent", 2 * 60_000, () => running()[0]);
  await until("the first turn's work in its clone", 5 * 60_000, () =>
    dones.length > 0 ? true : undefined,
  );
  if (HISTORY)
    await until("the whole history in its clone", 60_000, () =>
      spawnSync("docker", [
        "exec",
        lastContainer(),
        "test",
        "!",
        "-e",
        `${FOLDER}/big/.git/shallow`,
      ]).status === 0
        ? true
        : undefined,
    );
  rows.push(
    "| wake | message → first act (s) | githostd's restore (its own record) |",
    "|---|---|---|",
  );

  const asleep = async (): Promise<void> => {
    // Its session idle past the timeout, its home saved, its container gone.
    await until("the machine shut down", 10 * 60_000, () =>
      running().length === 0 ? true : undefined,
    );
    await sleep(2_000);
  };
  /** The machine awake, everything back, and its turn's work done: its container. */
  const settled = async (done: number, but = ""): Promise<string> =>
    await until("the home back and the turn done", 10 * 60_000, () => {
      const id = running().find((c) => !but.startsWith(c));
      return id !== undefined && dones.length > done && allBack(logsOf(id))
        ? id
        : undefined;
    });

  let held = new Map<string, string>();
  let talks = new Map<string, string>();
  for (let w = 1; w <= WAKES; w++) {
    await asleep();
    if (w === 1) slowFromHere();
    const before = acts.length;
    const done = dones.length;
    const t0 = Date.now();
    await tool(token, "send", { to: agent, text: `wake ${String(w)}` });
    const at = await until("the first act after the message", 5 * 60_000, () =>
      acts.length > before ? acts[before] : undefined,
    );
    const secs = ((at - t0) / 1000).toFixed(1);
    const id = await settled(done);
    rows.push(`| ${String(w)} | ${secs} | ${since(t0, logsOf(id))} |`);
    say(`wake ${String(w)}: ${secs} s`);
    if (w === WAKES) {
      held = homeOf(id);
      talks = talksOf(id, held);
    }
  }

  if (KILL) {
    await asleep();
    const done = dones.length;
    await tool(token, "send", { to: agent, text: "wake, to be killed" });
    const id = await until(
      "the rest back, and not its clones",
      5 * 60_000,
      () => {
        const c = running()[0];
        return c !== undefined && logsOf(c).includes("restored=")
          ? lastContainer()
          : undefined;
      },
    );
    execFileSync("docker", ["kill", id], { stdio: "ignore" });
    const log = logsOf(id);
    say(
      `\nkilled mid-restore: ${restoreLines(log)
        .map((l) => l.replace(/^.*githostd: /, ""))
        .join("; ")}`,
    );
    if (allBack(log))
      throw new Error(
        "the clones were back before the kill: it shows nothing (a larger CLONE_MB)",
      );
    await sleep(2_000);
    await tool(token, "send", { to: agent, text: "wake after the kill" });
    const next = await settled(done, id);
    const now = homeOf(next);
    const clone = (f: string): boolean => f.includes("/big/");
    const missing = [...held.keys()].filter((f) => !now.has(f));
    // What git rewrites for itself (its index, its logs) may differ; files, objects and branches may not.
    const kept = (f: string): boolean =>
      clone(f) &&
      (!f.includes("/.git/") || /\/\.git\/(objects|refs\/heads)\//.test(f));
    const changed = [...held]
      .filter(([f, h]) => kept(f) && now.has(f) && now.get(f) !== h)
      .map(([f]) => f);
    const nowTalks = talksOf(next, now);
    const cut = [...talks]
      .filter(([f, text]) => nowTalks.get(f)?.startsWith(text) !== true)
      .map(([f]) => f);
    say(
      `after it: ${String(held.size)} files held before, ${String([...held.keys()].filter(clone).length)} of them in the clone; ` +
        `missing ${String(missing.length)}, changed in the clone ${String(changed.length)}; ` +
        `${String(talks.size)} conversations, ${String(cut.length)} not whole`,
    );
    for (const f of [...missing, ...changed, ...cut].slice(0, 40))
      say(`  ${f}`);
    if (
      talks.size === 0 ||
      ![...held.keys()].some((f) => f.endsWith("/big/unpushed.txt"))
    )
      throw new Error(
        "the home compared against held no conversation or no unpushed work",
      );
    if (
      cut.length > 0 ||
      changed.length > 0 ||
      missing.some((f) => clone(f) || f.includes("/projects/"))
    )
      throw new Error("the kill lost something the home held");
  }
} catch (e) {
  failed = true;
  console.error(e);
  console.log(
    `\n## the serve's log (the end)\n${served.slice(-80).join("\n")}`,
  );
  const id = lastContainer();
  if (id !== "") {
    console.log(
      `\n## docker logs (the end)\n${logsOf(id).split("\n").slice(-80).join("\n")}`,
    );
    console.log(`\n## githostd's record (the end)\n${recordOf(id)}`);
  }
} finally {
  clearInterval(slow);
  serve.kill("SIGTERM");
  actServer.close();
  await idp.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${rows.join("\n")}`);
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
