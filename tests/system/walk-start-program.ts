// A walk, not a test: a person starts a program from one page (githost/program#191), on a local githost whose agents run in
// Docker on a stand-in for Claude, so no model is asked and nobody is billed.
//
//   GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-start-program.ts
//
// It goes through what a person meets: the press with nowhere to run yet, the key added and the lead starting by itself, the page a minute later before and
// after the lead writes and on to Done, a repository they have already with files of its own, a repository whose default branch
// takes changes only by pull request (the start waits for that to be merged, closed and reopened on the way), and the same form sent twice at once. After each it reads what was really made, through
// the API. It prints what each press cost: web's own subrequests, and every Worker's and object's invocations below it.
//
// GITHOSTD=target/debug/githost-runner: the person's own computer too, where Claude Code's sandbox can be stood in for (Linux).
// WALK_SHOTS=<dir>: pictures of each page at 390, 1024 (just above two columns, at their narrowest) and 1440, light and dark, by the browser at PROGRAM_BROWSER (a DevTools
// endpoint). WALK_KEEP=1: go on serving afterwards, until it's stopped. SYSTEM_LOG=1 shows the serve's log.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { joinComputer, writeRunnerHome } from "../runner/join.ts";
import { countSubrequests } from "./subrequests.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "ines";
const SHOTS = process.env.WALK_SHOTS;
/** A built githost-runner: a start on the person's own computer is walked too (Linux; away.ts). */
const GITHOSTD = process.env.GITHOSTD;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "walk-start-"));
const say = (s: string): void => console.log(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The fake harness as a container runs it: walk-cold-start.ts says why it's wrapped so.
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
  writeScript(".fake-claude.json", ${JSON.stringify(JSON.stringify({ takesDeliveries: true, sh: ["true"] }))});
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
    GITHOST_AGENT_CLAUDE: claude,
    GITHOST_AGENT_ENV: "CLAUDE_CONFIG_DIR=/home/agent/.claude", // paths-ok
    GITHOST_COUNT_SUBREQUESTS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
// A walk that's stopped ends by a signal, which runs no finally: its server would outlive it and hold the machine.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.once(signal, () => {
    serve.kill("SIGTERM");
    process.exit(1);
  });
createInterface({ input: serve.stderr }).on("line", (l) => {
  if (process.env.SYSTEM_LOG === "1" || /proposal\/step|\[agent-cont/.test(l))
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

const get = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((x, k) => Reflect.get(Object(x), k), v);

async function rest(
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
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** Each start form sent so far: its trace's own calls, and every invocation below it, by Worker. */
async function presses(): Promise<void> {
  const { invocations } = await countSubrequests(BASE);
  for (const web of invocations) {
    if (web.worker !== "githost-web" || web.name !== "POST") continue;
    if (
      web.url === null ||
      !new URL(web.url).pathname.startsWith("/new/program")
    )
      continue;
    const below = invocations.filter((i) => i.trace === web.trace);
    const by = Map.groupBy(below, (i) => i.worker);
    // Cloudflare's 32 invocations a request counts calls to another Worker, and not a Durable Object's (named with `@`;
    // live-ops measured it on Cloudflare, githost/program#191). The rest are an upper bound on those: D1's, R2's and KV's
    // are among them, and named.
    const others = below
      .flatMap((i) => i.calls)
      .filter((c) => !c.includes("@"));
    const bound = others.length;
    say(`    not to an object: ${[...new Set(others)].join(", ")}`);
    say(
      `  POST ${new URL(web.url).pathname}: web's own ${String(web.subrequests)}, ${String(below.length)} invocations in all, ${String(bound)} calls not to an object (${[...by].map(([w, l]) => `${w.replace("githost-", "")} ${String(l.length)}`).join(", ")}), ${String(Math.round((web.end ?? 0) - web.start))} ms`,
    );
  }
}

/** The person's computer, studio: joined with a code, its githost-runner running at the fake Claude. */
async function ownComputer(program: string): Promise<{ readonly id: string }> {
  // Short, for its socket's path.
  mkdirSync("/tmp/claude", { recursive: true });
  home = mkdtempSync("/tmp/claude/sp-");
  mkdirSync(join(home, "claude"), { recursive: true });
  writeFileSync(join(home, "claude", ".claude.json"), '{"numStartups": 1}');
  const { id, token, account } = await joinComputer(BASE, {
    session,
    name: "studio",
    capacity: 2,
  });
  writeRunnerHome(home, { host: BASE, token, account, capacity: 2 });
  // githost-runner starts no agent unless Claude Code's sandbox can run; the fake has none, so these stand in.
  const stand = join(tmp, "stand-ins");
  mkdirSync(stand, { recursive: true });
  for (const name of ["bwrap", "socat"])
    writeFileSync(join(stand, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    PATH: `${stand}:${process.env.PATH ?? ""}`,
    GITHOSTD_BWRAP_PATH: stand,
  };
  execFileSync(program, ["trust", "--home", home], { env, stdio: "inherit" });
  const config = join(home, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      ...(JSON.parse(readFileSync(config, "utf8")) as object),
      claude: join(ROOT, "crates/githostd/tests/fake-claude.ts"),
      helper: "tcp:127.0.0.1:0",
      tick_secs: 1,
      report_secs: 5,
      min_free_bytes: 0,
    }),
  );
  const folder = join(home, "agents", PERSON, "ferry-lead");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, ".fake-claude.json"),
    JSON.stringify({ sh: ["true"], idleMs: 300_000 }),
  );
  computer = spawn(program, ["--home", home], { env, stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    const { body } = await rest("GET", "/api/v3/user/runners", admin);
    if (get(body, "runners", 0, "online") === true) return { id };
    await sleep(1000);
  }
  throw new Error("the computer never came online");
}

let home: string | undefined;
let computer: ChildProcess | undefined;
let admin = "";
let session = "";
interface Page {
  readonly status: number;
  readonly to: string | null;
  readonly html: string;
  readonly spent: string | null;
}
async function page(
  path: string,
  form?: Record<string, string>,
): Promise<Page> {
  const res = await fetch(BASE + path, {
    method: form === undefined ? "GET" : "POST",
    redirect: "manual",
    headers: {
      cookie: `githost_session=${session}`,
      ...(form === undefined
        ? {}
        : {
            origin: BASE,
            "content-type": "application/x-www-form-urlencoded",
          }),
    },
    ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
  });
  const to = res.headers.get("location");
  const spent = res.headers.get("x-githost-web-subrequests");
  return { status: res.status, to, html: await res.text(), spent };
}

/** The page after Start, once the start is done or has stopped, as its person's own page asks for it. */
async function settled(path: string): Promise<Page> {
  const from = Date.now();
  for (;;) {
    const p = await page(path);
    strictEqual(p.status, 200, path);
    if (
      p.html.includes("Tell your lead") ||
      p.html.includes("The start stopped ")
    ) {
      say(
        `  settled in ${String(Date.now() - from)} ms, ${String(p.spent)} subrequests: ${said(p.html)}`,
      );
      return p;
    }
    ok(Date.now() - from < 120_000, `${path} is still being set up`);
    await sleep(250);
  }
}

const unescape = (s: string): string =>
  s
    .replace(/&#34;|&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** The start form as a browser would send it: what the page holds, with `typed` over it. */
function filled(
  html: string,
  typed: Record<string, string>,
): Record<string, string> {
  const form = /<form[^>]*data-start-program[\s\S]*?<\/form>/.exec(html)?.[0];
  if (form === undefined) throw new Error("no start form on the page");
  const out: Record<string, string> = {};
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const at = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(tag)?.[1];
    const name = at("name");
    if (name === undefined) continue;
    if (at("type") === "radio" && !/\bchecked\b/.test(tag)) continue;
    out[name] = unescape(at("value") ?? "");
  }
  const words = /<textarea[^>]*name="words"[^>]*>([\s\S]*?)<\/textarea>/.exec(
    form,
  );
  if (words !== null) out["words"] = unescape(words[1]!);
  const owner = /<option value="([^"]*)" selected/.exec(form)?.[1];
  if (owner !== undefined) out["owner"] = owner;
  return { ...out, action: "start", ...typed };
}
/** All a page says, without its markup. */
const plain = (html: string): string =>
  unescape(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "),
  );

const said = (html: string): string =>
  unescape(
    [
      ...html.matchAll(
        /class="(?:sp-why|flash-body)"[^>]*>([\s\S]*?)<\/(?:span|p|div)>/g,
      ),
    ]
      .map((m) =>
        m[1]!
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .join(" | "),
  );

type Open = Awaited<
  ReturnType<Awaited<ReturnType<typeof chromium.connectOverCDP>>["newPage"]>
>;

/** The page at `path` left open in a browser while `act` runs: it says each of `says` by itself, with nothing pressed. */
const watched = async (
  path: string,
  act: (open: Open) => Promise<void>,
  says: readonly (string | RegExp)[],
): Promise<void> => {
  const endpoint = process.env.PROGRAM_BROWSER;
  // Without one, the Chrome installed here, as on GitHub's machines.
  const browser =
    endpoint === undefined
      ? await chromium.launch({ channel: "chrome" })
      : await chromium.connectOverCDP(endpoint);
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 1000 },
    });
    await context.addCookies([
      { name: "githost_session", value: session, url: BASE },
    ]);
    const p = await context.newPage();
    await p.goto(BASE + path, { waitUntil: "load" });
    await act(p);
    for (const words of says)
      await p.getByText(words).first().waitFor({ timeout: 90_000 });
    say(`  said by itself: ${says.join("; ")}`);
  } finally {
    await browser.close();
  }
};

const shoot = async (
  name: string,
  path: string,
  typed?: string,
  /** A page a POST answered: drawn at `path` in place of what a GET there gives. */
  html?: string,
): Promise<void> => {
  const endpoint = process.env.PROGRAM_BROWSER;
  if (SHOTS === undefined || endpoint === undefined) return;
  mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    for (const width of [390, 1024, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const context = await browser.newContext({
          viewport: { width, height: 1000 },
          colorScheme,
        });
        await context.addCookies([
          { name: "githost_session", value: session, url: BASE },
        ]);
        const p = await context.newPage();
        if (html !== undefined)
          await p.route(BASE + path, (r) =>
            r.fulfill({ status: 200, contentType: "text/html", body: html }),
          );
        await p.goto(BASE + path, { waitUntil: "load" });
        // What a page asks for by itself after it's there is part of the picture.
        await p
          .waitForFunction(
            "document.querySelector('script[data-island-id]') === null",
            undefined,
            { timeout: 15_000 },
          )
          .catch(() => say(`  ${name}: an island never came`));
        // Typed as a person does, so the name it suggests is the page's own script's.
        if (typed !== undefined) await p.fill("#sp-words", typed);
        const height = await p.evaluate<number>(
          "document.documentElement.scrollHeight",
        );
        const wide = await p.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        if (wide > 0)
          say(`  ${name} at ${String(width)}: ${String(wide)} px too wide`);
        await p.setViewportSize({ width, height: Math.min(height, 4000) });
        const file = join(SHOTS, `${name}-${String(width)}-${colorScheme}.png`);
        // GitHub's machine has no display to keep awake, and its Chrome never sends an unscaled frame this narrow.
        if (process.env.CI === "true") {
          await p.screenshot({ path: file });
          await context.close();
          continue;
        }
        // A screencast's frame, which doesn't hold the display awake as a screenshot does. Headless Chrome draws into a
        // window no narrower than 500, so a frame is that wide with the page at its left, or that frame scaled down to
        // fit. Only an unscaled one is kept (a PNG's width is bytes 16 to 19), and it's cut to the page's width.
        const frameWidth = Math.max(width, 500);
        const cdp = await context.newCDPSession(p);
        const got: { data: string | undefined } = { data: undefined };
        cdp.on("Page.screencastFrame", (f) => {
          cdp
            .send("Page.screencastFrameAck", { sessionId: f.sessionId })
            .catch(() => undefined);
          if (Buffer.from(f.data, "base64").readUInt32BE(16) === frameWidth)
            got.data ??= f.data;
        });
        await cdp.send("Page.startScreencast", { format: "png" });
        for (let i = 0; got.data === undefined && i < 30; i++) {
          await p.evaluate(
            `document.body.style.transform = "translateZ(${String(i % 2)}px)"`,
          );
          await sleep(500);
        }
        await cdp.send("Page.stopScreencast").catch(() => undefined);
        if (got.data === undefined)
          say(`  ${name}: no picture ${String(width)} wide, ${colorScheme}`);
        else {
          let png = got.data;
          if (frameWidth !== width) {
            // Cut in a blank page of its own, where no page's rules stand in the way of a canvas.
            const blank = await context.newPage();
            png = await blank.evaluate<string>(
              `(async () => { const i = new Image(); i.src = "data:image/png;base64,${png}"; await i.decode(); const c = document.createElement("canvas"); c.width = ${String(width)}; c.height = i.height; c.getContext("2d").drawImage(i, 0, 0); return c.toDataURL("image/png").slice(22); })()`,
            );
            await blank.close();
          }
          writeFileSync(file, Buffer.from(png, "base64"));
        }
        await context.close();
      }
  } finally {
    await browser.close();
  }
};

let failed = false;
try {
  const claimed = await claimFirstAdminSession(BASE, code, PERSON);
  const { token } = claimed;
  session = claimed.session;
  admin = token;
  const WORDS =
    "I want a site where people can look up old street names in Lisbon.\n\n@AGENTS.md isn't a file to bring in, and names since 1900 are enough.";

  // ---- nowhere to run yet ----
  const first = await page("/new/program");
  strictEqual(first.status, 200);
  say(`GET /new/program: ${String(first.spent)} subrequests`);
  const NEEDS = "needs a way to use Claude before it can start";
  ok(first.html.includes(NEEDS), "says what it needs");
  ok(
    first.html.includes("counted at what an API key would pay"),
    "and what the amount means, before anything is connected",
  );
  await shoot("1-no-key", "/new/program");
  const unnamed = await page(
    "/new/program",
    filled(first.html, { words: WORDS }),
  );
  strictEqual(unnamed.status, 422);
  say(`no name: ${said(unnamed.html)}`);

  // ---- the press with nothing to run on, twice at once: everything is made, and the lead waits (githost#870) ----
  const send = filled(unnamed.html, { words: WORDS, name: "lisbon-streets" });
  const at = Date.now();
  const both = await Promise.all([
    page("/new/program", send),
    page("/new/program", send),
  ]);
  for (const p of both)
    say(
      `press: ${String(p.status)} ${p.to ?? said(p.html)}, ${String(p.spent)} subrequests`,
    );
  say(`both answered in ${String(Date.now() - at)} ms`);
  const started = both.find((p) => p.status === 303)?.to;
  ok(started !== undefined && started !== null, "one of them started it");
  const waiting = await settled(started);
  say(`GET waiting: ${String(waiting.spent)} subrequests`);
  ok(waiting.html.includes("Nothing has started yet"), "says it waits");
  ok(
    waiting.html.includes("as soon as it can use Claude"),
    "and what it waits for",
  );
  const none = (
    await rest("GET", `/api/v3/users/${PERSON}/lead/sessions`, token)
  ).body;
  strictEqual((get(none, "sessions") as unknown[]).length, 0, "no session yet");
  await shoot("1-waits", started);

  // ---- the key ----
  const secrets = "/api/v3/user/codespaces/secrets";
  const key = (await rest("GET", `${secrets}/public-key`, token)).body;
  const put = await rest("PUT", `${secrets}/ANTHROPIC_API_KEY`, token, {
    encrypted_value: sealValue(
      "sk-ant-stand-in-" + "w".repeat(40),
      String(get(key, "key")),
    ),
    key_id: get(key, "key_id"),
    agents: "all",
  });
  ok(put.status < 300, `the key: ${String(put.status)}`);

  // ---- it starts by itself on the key, with nobody on the page ----
  const keyed = Date.now();
  for (;;) {
    const { body } = await rest(
      "GET",
      `/api/v3/users/${PERSON}/lead/sessions`,
      token,
    );
    if ((get(body, "sessions") as unknown[]).length === 1) break;
    ok(Date.now() - keyed < 120_000, "the lead starts by itself on the key");
    await sleep(500);
  }
  say(`the lead began ${String(Date.now() - keyed)} ms after the key`);
  ok(
    !(await page(started)).html.includes("Nothing has started yet"),
    "and it says so",
  );
  const blank = await page("/new/program");
  ok(!blank.html.includes(NEEDS), "the key is seen");
  await shoot("2-form", "/new/program");
  await shoot("2-form-filled", "/new/program", WORDS);
  // Nobody is on the page: what's made is made by the start's own steps.
  ok((await settled(started)).html.includes("Tell your lead"), "it's started");
  const repo = `/api/v3/repos/${PERSON}/lisbon-streets`;
  const made = (await rest("GET", repo, token)).body;
  const repoId = get(made, "id");
  strictEqual(get(made, "private"), true);
  const tree = (await rest("GET", `${repo}/git/trees/main?recursive=1`, token))
    .body;
  deepStrictEqual(
    (get(tree, "tree") as { path: string; type: string }[])
      .filter((t) => t.type === "blob")
      .map((t) => t.path)
      .sort(),
    [
      "AGENTS.md",
      "roles/program-lead.md",
      "roles/project-lead.md",
      "roles/worker.md",
    ],
  );
  const issues = (await rest("GET", `${repo}/issues?state=all`, token))
    .body as unknown[];
  strictEqual(issues.length, 1, "one issue");
  strictEqual(get(issues[0], "body"), WORDS, "their words, unchanged");
  const agents = (await rest("GET", "/api/v3/user/agents", token)).body;
  strictEqual((agents as unknown[]).length, 1, "one lead");

  await shoot("3-starting", started);
  // ---- the lead's first words, as it would write them ----
  const minted = await rest(
    "POST",
    `/api/v3/agents/${PERSON}/lead/token`,
    token,
  );
  if (minted.status !== 201)
    say(
      `the lead's token: ${String(minted.status)} ${JSON.stringify(minted.body)}`,
    );
  else {
    const wrote = await rest(
      "POST",
      `${repo}/issues/1/comments`,
      String(get(minted.body, "token")),
      {
        body: "### What I understood\n\nYou type a name a street used to have, and see where it is on today's map.\n\n- My guess: you can look up today's name too, and see what it was called before.\n- My guess: in Portuguese and English. You wrote in English, about Lisbon.\n\n### What I'm doing first\n\nFinding which old names are already published, and putting ten of them on a page you can open.",
      },
    );
    strictEqual(wrote.status, 201, JSON.stringify(wrote.body));
    const now = await page(started);
    say(`GET started: ${String(now.status)}, ${String(now.spent)} subrequests`);
    ok(now.html.includes("What I understood"));
    await shoot("4-understood", started);
    const told = await page(started, {
      body: "Go back to the earthquake, 1755.",
    });
    strictEqual(told.status, 303, said(told.html));
    say(`told: ${String(told.spent)} subrequests`);
    ok(
      /Your lead (read this|hasn.{1,5}t read this yet)/.test(
        (await page(started)).html,
      ),
      "it says whether the lead heard",
    );
    await shoot("5-told", started);

    // ---- how it stands, to the end: a question, done, Not yet, Done ----
    const asLead = String(get(minted.body, "token"));
    const goal = `/api/v3/users/${PERSON}/lead/goal`;
    const heading = async (): Promise<string> =>
      /<div class="fm-stands"[^>]*>\s*<h2[^>]*>([^<]*)</.exec(
        (await page(started)).html,
      )?.[1] ?? "";
    /** The page's heading once it's `want`, or whatever it is after 90 s. */
    const stands = async (want: RegExp): Promise<void> => {
      const from = Date.now();
      let now = "";
      while (Date.now() - from < 90_000) {
        now = unescape(await heading());
        if (want.test(now)) {
          say(`stands: ${now} (${String(Date.now() - from)} ms)`);
          return;
        }
        await sleep(1000);
      }
      throw new Error(`the page says "${now}", not ${String(want)}`);
    };
    const tool = async (name: string, args: unknown): Promise<void> => {
      const res = await fetch(BASE + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + asLead,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await res.text();
      ok(res.ok && !text.includes('"isError":true'), `${name}: ${text}`);
    };
    const version = async (): Promise<unknown> =>
      get((await rest("GET", goal, token)).body, "goal", "version");
    const comment = async (body: string): Promise<void> => {
      strictEqual(
        (await rest("POST", `${repo}/issues/1/comments`, asLead, { body }))
          .status,
        201,
      );
    };
    await stands(/is resting|is waiting|Sent to your lead/);
    const me = get((await rest("GET", "/api/v3/user", token)).body, "id");
    await comment(
      `@${PERSON} Should a street that changed its name twice show both, or only the newest?`,
    );
    await tool("turn_rest", {
      version: await version(),
      as: "waiting",
      on: ["mention"],
      // Where it asked, as githost tells its plugin: an answer there is matched to it by that.
      what: [
        {
          on: "mention",
          account: me,
          repo_id: repoId,
          thing: "issue/1",
          asks: true,
        },
      ],
      person_only: true,
    });
    await stands(/needs your answer/);
    ok((await page(started)).html.includes("Your answer"), "its box says so");
    await shoot("5-asks", started);
    // Answered there: the page opens on that, and follows the lead from then on with nothing pressed.
    await watched(
      started,
      async (open) => {
        await open.fill("#fm-body", "Both, the newest first.");
        await open.getByRole("button", { name: "Tell your lead" }).click();
      },
      ["Sent to your lead", /Your lead is (working|resting|waiting)/],
    );
    // Between two of its comments, what it says it's on is there too, until it writes to them again (githost#996).
    await tool("status", {
      text: "Putting ten old street names on a page that opens on a phone (#1). Seven are there. The other three take about an hour, because the archive answers one question a minute.",
    });
    const doing = await page(started);
    say(`GET with its status: ${String(doing.spent)} subrequests`);
    ok(
      doing.html.includes("the archive answers one question a minute"),
      "its status, whole",
    );
    ok(doing.html.includes("Your lead said this"), "and when it said so");
    ok(
      /Your lead's plan[^]*What I understood/.test(doing.html),
      "what it understood stands whole, under its newest words (githost#1000)",
    );
    await shoot("5-doing", started);
    const made = `${BASE}/${PERSON}/lisbon-streets/blob/main/AGENTS.md`;
    await comment(
      "Ten old names are on a page you can open. Type one and it shows the street today.",
    );
    const claimed = await rest("POST", `${goal}/claim`, asLead, {
      evidence: [
        { kind: "pull_request", ref: `${PERSON}/lisbon-streets#1` },
        { kind: "deployment", ref: made.replace("http:", "https:") },
      ],
    });
    ok(claimed.status < 300, JSON.stringify(claimed));
    await stands(/says it's done/);
    const asks = await page(started);
    ok(
      !asks.html.includes("one question a minute"),
      "what it wrote to them since is newer than its status",
    );
    ok(
      asks.html.includes("Open what your lead made"),
      "what it made opens first",
    );
    ok(asks.html.includes("Your lead also points to"), "the rest is linked");
    ok(
      !asks.html.includes("Tell your lead"),
      "Done and Not yet are all it asks",
    );
    strictEqual(
      asks.html.split("What you write goes on your issue as a comment").length,
      3,
      "beside each answer's box, who will read it",
    );
    ok(/\$\d+\.\d\d of \$\d+ spent/.test(asks.html), "what it spent");
    await shoot("5-says-done", started);
    const agentId = String(
      /name="agent" value="(\d+)"/.exec(asks.html)?.[1] ?? "",
    );
    const answer = async (verdict: string, reason: string): Promise<Page> =>
      page(started, {
        action: "goal-call",
        agent: agentId,
        login: `${PERSON}/lead`,
        verdict,
        reason,
        version: String(await version()),
      });
    const silent = await answer("done", "");
    strictEqual(silent.status, 422);
    ok(silent.html.includes("Say what shows it"), "a Done with no why says so");
    const notYet = await answer("not_yet", "Names since 1900 are missing.");
    strictEqual(notYet.status, 303, said(notYet.html));
    // It takes its turn on that before it says it's done again: one begun after Done would rightly read as working.
    await stands(/is (resting|waiting)/);
    const twice = await rest("POST", `${goal}/claim`, asLead, {
      evidence: [{ kind: "deployment", ref: made.replace("http:", "https:") }],
    });
    ok(twice.status < 300, JSON.stringify(twice));
    await stands(/says it's done/);
    const done = await answer("done", "I found my grandmother's street.");
    strictEqual(done.status, 303, said(done.html));
    strictEqual(
      unescape(await heading()),
      "Finished",
      "finished as soon as they say so",
    );
    const finished = (await page(started)).html;
    ok(finished.includes("You said it"), "who said so");
    for (const [what, kept] of [
      ["Not yet", "Names since 1900 are missing."],
      ["Done", "I found my grandmother's street."],
    ] as const)
      ok(
        unescape(finished).includes(`<strong>${what}:</strong> ${kept}`),
        `what they wrote with ${what} stays`,
      );
    ok(
      finished.includes("Open what your lead made"),
      "what it made still opens",
    );
    ok(
      /What('|&#39;)s next/.test(finished),
      "one more thing is said right there",
    );
    // What was made is what they come back for, so it's before what was said about it.
    ok(
      finished.indexOf("Open what your lead made") <
        finished.indexOf("Names since 1900 are missing."),
      "what it made comes first",
    );
    // The lead can still act, so the page says where, with the way to retire it (githost#908).
    ok(
      /Your lead, .*, can still change .*retire it…/.test(plain(finished)),
      plain(finished),
    );
    ok(
      finished.includes(`${PERSON}/lead?confirm=retire#retire`),
      "it leads to the question that retires it",
    );
    await shoot("5-finished", started);
    // Retired from there, the page stays finished: it offers no box to write to nobody.
    const retired = await page(`/agents/${PERSON}/lead`, { action: "retire" });
    strictEqual(retired.status, 303, said(retired.html));
    ok(retired.to?.includes("is+retired") === true, String(retired.to));
    const over = await page(started);
    const left = plain(over.html);
    ok(/Finished .*your lead is retired/.test(left), left);
    ok(
      !left.includes("Your lead has stopped"),
      "it isn't said to have stopped",
    );
    ok(!over.html.includes("Tell your lead</button>"), "nobody to tell");
    ok(!left.includes("retire it…"), "nothing left to retire");
    await shoot("5-retired", started);
  }

  // ---- a repository they have, with an AGENTS.md of its own, whose main takes no direct commits ----
  const theirs = `/api/v3/repos/${PERSON}/field-guide`;
  strictEqual(
    (await rest("POST", "/api/v3/user/repos", token, { name: "field-guide" }))
      .status,
    201,
  );
  const own = "# Field guide\n\nMine.\n";
  strictEqual(
    (
      await rest("PUT", `${theirs}/contents/AGENTS.md`, token, {
        message: "Mine",
        content: Buffer.from(own).toString("base64"),
      })
    ).status,
    201,
  );
  const guarded = await rest(
    "PUT",
    `${theirs}/branches/main/protection`,
    token,
    {
      required_pull_request_reviews: { required_approving_review_count: 1 },
      enforce_admins: true,
      required_status_checks: null,
      restrictions: null,
    },
  );
  say(`protect main: ${String(guarded.status)}`);
  const haveUrl = `/new/program?repo=${PERSON}/field-guide`;
  const have = await page(haveUrl);
  ok(have.html.includes("there already"), "says what stays");
  await shoot("6-have", haveUrl);
  const typed = {
    words: "A field guide to the birds of our valley.",
    lead: "guide-lead",
  };
  const stopped = await page("/new/program", filled(have.html, typed));
  say(
    `protected: ${String(stopped.status)} ${stopped.to ?? said(stopped.html)}, ${String(stopped.spent)} subrequests`,
  );
  strictEqual(stopped.status, 303);
  const partway = stopped.to ?? "";
  // Its files are in a pull request, and nothing starts until somebody merges that (program#493).
  const until = async (text: string): Promise<string> => {
    for (let i = 0; i < 40; i++) {
      const { html } = await page(partway);
      if (html.includes(text)) return html;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(
      `never said "${text}": ${said((await page(partway)).html)}`,
    );
  };
  const waits = await until("Your program starts when");
  const pull = /\/pull\/(\d+)"/.exec(waits)?.[1] ?? "";
  ok(waits.includes("Approval required"), "it says what the merge needs");
  await shoot("7-waits", partway);
  await shoot("7-pull", `/${PERSON}/field-guide/pull/${pull}`);
  // Closed unmerged, it stops and says who closed it; reopened, it waits again.
  const patch = (state: string) =>
    rest("PATCH", `${theirs}/pulls/${pull}`, token, { state });
  const turned = async (state: string): Promise<void> => {
    strictEqual((await patch(state)).status, 200);
  };
  await watched(partway, () => turned("closed"), [
    "without being merged",
    "To start your program after all, reopen",
    "Nothing more happens until you go on",
    "Give up this program",
  ]);
  await until("without being merged");
  await shoot("7-closed", partway);
  await watched(partway, () => turned("open"), ["is open again"]);
  const again = await page(partway, { action: "start" });
  strictEqual(again.status, 303, said(again.html));
  await until("Your program starts when");
  await rest("DELETE", `${theirs}/branches/main/protection`, token);
  const merged = await rest("PUT", `${theirs}/pulls/${pull}/merge`, token, {});
  strictEqual(merged.status, 200, JSON.stringify(merged.body));
  // Nothing more is pressed.
  ok((await settled(partway)).html.includes("Tell your lead"), "it went on");
  const kept = (await rest("GET", `${theirs}/contents/AGENTS.md`, token)).body;
  strictEqual(
    Buffer.from(String(get(kept, "content")), "base64").toString("utf8"),
    own,
    "their AGENTS.md is as it was",
  );
  strictEqual(
    // GitHub's list has pull requests in it too, and the start's is one.
    (
      (await rest("GET", `${theirs}/issues?state=all`, token)).body as unknown[]
    ).filter((i) => get(i, "pull_request") === undefined).length,
    1,
    "one issue there",
  );

  // ---- a name that's taken, and a lead that is ----
  const clash = await page("/new/program");
  for (const [what, over] of [
    [
      "taken name",
      { words: WORDS, name: "lisbon-streets", lead: "other-lead" },
    ],
    ["taken lead", { words: WORDS, name: "elsewhere", lead: "guide-lead" }],
  ] as const) {
    const no = await page("/new/program", filled(clash.html, over));
    strictEqual(no.status, 422, what);
    say(`${what}: ${said(no.html)}`);
  }
  strictEqual(
    (await rest("GET", `/api/v3/repos/${PERSON}/elsewhere`, token)).status,
    404,
    "nothing made for a lead's name that's taken",
  );

  // ---- a name another start takes meanwhile ----
  // Two starts for the same lead's name, pressed together: one is made, and the other stops at its lead and says so.
  const blankForm = (await page("/new/program")).html;
  const blankOther = (await page("/new/program")).html;
  const pair = await Promise.all([
    page(
      "/new/program",
      filled(blankForm, {
        words:
          "A map of the trees on our street, for the children who walk to school.",
        name: "street-trees",
        lead: "trees-lead",
      }),
    ),
    page(
      "/new/program",
      filled(blankOther, {
        words: "A list of the trees in the park.",
        name: "park-trees",
        lead: "trees-lead",
      }),
    ),
  ]);
  const [one, two] = pair.map((p) => p.to ?? "");
  ok(one !== undefined && two !== undefined);
  await shoot("9-setting-up", one);
  const ends = [await settled(one), await settled(two)];
  const lost = ends.findIndex((p) => p.html.includes("The start stopped "));
  strictEqual(
    ends.filter((p) => p.html.includes("Tell your lead")).length,
    1,
    "one of them has the name",
  );
  const stops = ends[lost]!;
  ok(
    /<input[^>]*name="name"[^>]*value="[^"]+"/.test(stops.html),
    "the name that was taken can be changed there",
  );
  const stoppedAt = lost === 0 ? one : two;
  await shoot("10-rename", stoppedAt);
  const renamed = await page(stoppedAt, { action: "start", name: "park-lead" });
  strictEqual(renamed.status, 303, said(renamed.html));
  ok(
    (await settled(stoppedAt)).html.includes("Tell your lead"),
    "renamed, it goes on",
  );

  // ---- in an organization's repository ----
  // An organization's own lead gets its role from the organization's Tenant once its making is heard there, later: the
  // press gives it at once (architect's read). What shows it: the lead writes to its repository straight away.
  const ORG = "valley-club";
  const org = await rest("POST", "/api/v3/admin/organizations", token, {
    login: ORG,
  });
  ok(org.status < 300, `the organization: ${String(org.status)}`);
  const orgSecrets = `/api/v3/orgs/${ORG}/codespaces/secrets`;
  const orgKey = (await rest("GET", `${orgSecrets}/public-key`, token)).body;
  const orgPut = await rest("PUT", `${orgSecrets}/ANTHROPIC_API_KEY`, token, {
    encrypted_value: sealValue(
      "sk-ant-stand-in-" + "o".repeat(40),
      String(get(orgKey, "key")),
    ),
    key_id: get(orgKey, "key_id"),
    visibility: "all",
  });
  ok(orgPut.status < 300, `the organization's key: ${String(orgPut.status)}`);
  const orgForm = await page(`/new/program?owner=${ORG}`);
  strictEqual(orgForm.status, 200);
  const orgStart = await page(
    "/new/program",
    filled(orgForm.html, {
      owner: ORG,
      words:
        "A newsletter for the club's walks, sent the evening before each one.",
      name: "walks-news",
      lead: "club-lead",
    }),
  );
  say(
    `organization press: ${String(orgStart.status)} ${orgStart.to ?? said(orgStart.html)}, ${String(orgStart.spent)} subrequests`,
  );
  strictEqual(orgStart.status, 303);
  ok(
    (await settled(orgStart.to ?? "")).html.includes("Tell your lead"),
    "the organization's is started",
  );
  const orgRepo = `/api/v3/repos/${ORG}/walks-news`;
  strictEqual(
    (await rest("GET", orgRepo, token)).status,
    200,
    "its repository",
  );
  const clubToken = await rest(
    "POST",
    `/api/v3/agents/${ORG}/club-lead/token`,
    token,
  );
  strictEqual(
    clubToken.status,
    201,
    `the organization's lead's token: ${JSON.stringify(clubToken.body)}`,
  );
  const wrote = await rest(
    "PUT",
    `${orgRepo}/contents/notes.md`,
    String(get(clubToken.body, "token")),
    {
      message: "First notes",
      content: Buffer.from("Walks: Saturdays.\n").toString("base64"),
    },
  );
  say(`the organization's lead writes at once: ${String(wrote.status)}`);
  strictEqual(wrote.status, 201, JSON.stringify(wrote.body));
  if (orgStart.to !== null) await shoot("11-organization", orgStart.to);

  // ---- on their own computer ----
  if (GITHOSTD === undefined)
    say("their own computer: not walked (GITHOSTD names no githost-runner)");
  else {
    const { id: studio } = await ownComputer(GITHOSTD);
    const blank = (await page("/new/program")).html;
    ok(blank.includes("studio"), "the form offers the computer by name");
    const mine = await page(
      "/new/program",
      filled(blank, {
        words: "A timetable of the ferries, for whoever has no phone.",
        name: "ferry-times",
        lead: "ferry-lead",
        where: studio,
      }),
    );
    say(
      `on a computer: ${String(mine.status)} ${mine.to ?? said(mine.html)}, ${String(mine.spent)} subrequests`,
    );
    strictEqual(mine.status, 303);
    ok(
      (await settled(mine.to ?? "")).html.includes("Tell your lead"),
      "it's started",
    );
    const runs = async () =>
      get(
        (
          await rest(
            "GET",
            `/api/v3/users/${encodeURIComponent(`${PERSON}/ferry-lead`)}/sessions`,
            token,
          )
        ).body,
        "sessions",
        0,
      );
    let ran = await runs();
    for (let i = 0; i < 60 && get(ran, "state") === "starting"; i++) {
      await sleep(1000);
      ran = await runs();
    }
    say(
      `  it's ${String(get(ran, "state"))} on ${String(get(ran, "place"))} ${String(get(ran, "runner"))}`,
    );
    strictEqual(get(ran, "place"), "computer", JSON.stringify(ran));
    strictEqual(get(ran, "runner"), studio, "the one they chose");
    ok(get(ran, "started_at") !== null && get(ran, "state") !== "failed");
    if (mine.to !== null) await shoot("12-computer", mine.to);
    // Its session, on its own page, says which computer it's on.
    const lead = await page(`/agents/${PERSON}/ferry-lead?tab=sessions`);
    ok(lead.html.includes("studio"), "its session names the computer");
  }

  // ---- the lead, running ----
  for (let i = 0; i < 60; i++) {
    const p = await page(started);
    if (!p.html.includes("lead is starting")) break;
    await sleep(2000);
  }
  await shoot("8-later", started);
  await presses();
  say("done");
  if (process.env.WALK_KEEP === "1") {
    say(`serving ${BASE}`);
    await new Promise((r) => serve.on("exit", r));
  }
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  computer?.kill("SIGKILL");
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  serve.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 3000));
  await idp.close();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
