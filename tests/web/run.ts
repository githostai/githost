#!/usr/bin/env node
// End to end through the web UI against the real host: seed with the API and real git, then
// sign in, read every page, and comment, reject, approve and merge through the UI's own forms,
// checking the results through the API. Every page must be axe-clean (jsdom; WCAG 2.2 A/AA).
//   [PORT=<port>] node tests/web/run.ts --serve   (starts the system on PORT, or a free port)
//   PORT=8795 ACCEPTANCE_TOKEN=t ADMIN_CLAIM=c node tests/web/run.ts   (against a system already
//   running with that claim code and the mock IdP's AUTH_OIDC_* that claimIdp prints)
// The host is the split system (`pnpm serve:system`, every Worker in config/workers.ts), seeded
// through its own API: ada is the instance's first site administrator, claimed through sign-in as
// an operator claims it (tests/signin/claim.ts); the agents and repositories come from the
// acceptance interface.
import { Courier, port } from "../../plugins/githost/hooks/register.ts";
import { session } from "../../plugins/githost/test/live.ts";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type * as Playwright from "playwright-core";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type FakeJob, startFakeRunner } from "./fake-runner.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { joinComputer } from "../runner/join.ts";
import { stated } from "../runner/stated.ts";
import { budgetRecorder, CEILINGS, HEADER, pageRoutes } from "./budget.ts";
import { listenPushService } from "../push/service.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { pageWrites, unlisted } from "./writes.ts";
import { turnId } from "../../packages/lib/test/turn-id.ts";

/** The environment variable `k`, or `fallback` where it's unset or empty. */
/** A page with each login and path read as its text: Path's parts (components/Path.astro) joined again. */
const pathsAsText = (html: string): string =>
  html
    .replaceAll("<wbr>", "")
    .replace(/<span class="path-part">([^<]*)<\/span>/g, "$1");
const envOr = (k: string, fallback: string): string => {
  const v = process.env[k] ?? "";
  return v !== "" ? v : fallback;
};
// --serve: PORT if given (and free), else a free port; without --serve, the host already at PORT.
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(envOr("PORT", "8795"));
const TOKEN = envOr("ACCEPTANCE_TOKEN", "web-test-token");
const BASE = `http://127.0.0.1:${PORT}`;
/** The setup's claim code: ada claims the instance with it (ADMIN_CLAIM). */
const CLAIM = envOr("ADMIN_CLAIM", randomBytes(32).toString("base64url"));
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "githost-web-"));
// Removed on every exit path (success, failure, SIGINT, SIGTERM, SIGHUP); the path is printed so
// cleanup goes by recorded path, never by glob. A failed run keeps its serve log first.
console.log(`INFO temp dir ${tmp}`);
process.on("exit", (code) => {
  if (code !== 0) keepServeLog();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

/**
 * A failed run's serve log, kept where the temp dir's removal can't take it (WEB_SERVE_LOG, or
 * .web-logs/ in the checkout), and the lines that explain a refused push printed here, so a CI log
 * that can't be opened afterwards still says them. An intermittent failure is caught only by the
 * run it happens in: the engine's `receive <repo>: missing object <id>: not among the pack's N
 * objects, nor in M of K listed packs` decides whether the pack or its indexing lost the object.
 */
function keepServeLog(): void {
  let text: string;
  try {
    text = readFileSync(join(tmp, "serve.log"), "utf8");
  } catch {
    return;
  }
  const kept = envOr(
    "WEB_SERVE_LOG",
    join(
      root,
      ".web-logs",
      `serve-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
    ),
  );
  try {
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, text);
    console.log(`INFO serve log kept at ${kept}`);
  } catch (e) {
    console.log(
      `INFO serve log not kept: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const telling = text
    .split("\n")
    .filter((l) => /missing object|panicked|Uncaught/.test(l))
    .slice(-40);
  if (telling.length > 0)
    console.log(`INFO from the serve log:\n${telling.join("\n")}`);
}
const exits: [NodeJS.Signals, number][] = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
];
for (const [sig, code] of exits) process.once(sig, () => process.exit(code));
const require = createRequire(join(root, "apps/web/package.json"));
/** The slice of jsdom and axe-core this test drives. */
interface AxeResults {
  violations: { id: string; help: string; nodes: { target: string[] }[] }[];
}
interface JsdomWindow {
  document: {
    querySelectorAll(selector: string): {
      forEach(f: (d: { open: boolean }) => void): void;
    };
  };
  eval(source: string): void;
  axe: { run(context: unknown, options: unknown): Promise<AxeResults> };
  close(): void;
}
const { JSDOM, VirtualConsole } = require("jsdom") as {
  JSDOM: new (html: string, options: object) => { window: JsdomWindow };
  VirtualConsole: new () => object;
};
const budget = budgetRecorder(join(root, "apps/web/src/pages"));
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
let failures = 0;

// WEB_ONLY=a,b: run only the checks whose name contains one of these (a change's own checks, when
// the whole suite won't finish in the time there is). Unset: every check.
const only = (process.env.WEB_ONLY ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "");
// WEB_FOR=page,page: the page files a change reaches (scripts/gate.ts), as apps/web/src/pages names them; run
// the checks tests/web/pages.json says request them. A page the map doesn't have runs every check.
const forPages = (process.env.WEB_FOR ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "");
const pageChecks = ((): Set<string> | undefined => {
  if (forPages.length === 0) return undefined;
  const map = JSON.parse(
    readFileSync(join(root, "tests/web/pages.json"), "utf8"),
  ) as Record<string, string[]>;
  const unmapped = forPages.filter((p) => map[p] === undefined);
  if (unmapped.length > 0) {
    console.log(
      `WEB_FOR: tests/web/pages.json has no checks for ${unmapped.join(", ")}: every check runs`,
    );
    return undefined;
  }
  const names = new Set(forPages.flatMap((p) => map[p] ?? []));
  console.log(
    `WEB_FOR: ${String(names.size)} checks request ${forPages.join(", ")}`,
  );
  return names;
})();
/** Whether only some checks run, so one may not have done what a later one counts on. */
const filtered = only.length > 0 || pageChecks !== undefined;
/**
 * Setup some checks share, made by whichever of them runs first, so that each can run alone
 * (WEB_ONLY, WEB_FOR) and a whole run makes it once. If it fails, every check that needs it fails
 * with its error.
 */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= make());
}
/** Whether the check named `name` runs. */
function selected(name: string): boolean {
  if (only.length > 0 && !only.some((s) => name.includes(s))) return false;
  return pageChecks === undefined || pageChecks.has(name);
}
/** Whether any check whose name starts with `prefix` (and goes on with what isn't known yet) runs. */
function selectsSome(prefix: string): boolean {
  if (
    only.length > 0 &&
    !only.some((s) => prefix.includes(s) || s.startsWith(prefix))
  )
    return false;
  return (
    pageChecks === undefined ||
    [...pageChecks].some((n) => n.startsWith(prefix))
  );
}
async function check(name: string, fn: () => void | Promise<void>) {
  if (!selected(name)) return;
  const t = Date.now();
  budget.checking(name);
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  } finally {
    budget.checking("");
  }
}
/** Whether a page shows `text`, in its markup or as read: a name set as code inside a sentence still reads as the sentence. */
function shows(html: string, text: string): boolean {
  // A straight apostrophe in an expression is written &#39;, so the text is read as it reads.
  const read = html.replace(/<[^>]+>/g, "").replaceAll("&#39;", "'");
  return html.includes(text) || read.includes(text);
}
function expect(c: boolean, msg: string): asserts c {
  if (!c) throw new Error(msg);
}
/** `v`, which the test needs to be there (a list's first item, a regex capture, a map's entry): missing fails the check. */
function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what}: missing`);
  return v;
}

/**
 * This process's environment without the git config passed on the command line
 * (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and its pairs). Git reads that config last, so a caller
 * that sets `credential.helper=` there (githostd's runner does, to put its own helper first) empties
 * every helper a test configures in its clone, and git, answered 401, has nobody to ask. Every git
 * call here is to the loopback host, which needs nothing from the caller's config.
 */
const SH_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !/^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(k),
  ),
);
function sh(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  return new Promise<{ code: number | string; stdout: string; stderr: string }>(
    (resolve) =>
      execFile(
        cmd,
        args,
        { cwd, env: { ...SH_ENV, GIT_TERMINAL_PROMPT: "0", ...env } },
        (err, stdout, stderr) =>
          resolve({ code: err !== null ? (err.code ?? 1) : 0, stdout, stderr }),
      ),
  );
}
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd, {
    GIT_AUTHOR_NAME: "Builder Bot",
    GIT_AUTHOR_EMAIL: "builder@agents.example",
    GIT_COMMITTER_NAME: "Builder Bot",
    GIT_COMMITTER_EMAIL: "builder@agents.example",
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
/**
 * Who api() calls as when no `auth` is given: the acceptance token for the acceptance interface
 * (it opens nothing else on the system), else the site administrator's own token once she has
 * claimed the instance (main took the acceptance token as an administrator's for everything).
 */
let adminBearer: string | undefined;
/** Set once keeper and ada are made: gives ada each new acceptance repository (api()). */
let onAcceptanceRepo: ((name: string) => Promise<void>) | undefined;
async function api<T = unknown>(
  method: string,
  path: string,
  {
    auth = path.startsWith("/acceptance/") || adminBearer === undefined
      ? `Bearer ${TOKEN}`
      : adminBearer,
    body,
  }: { auth?: string | undefined; body?: object | undefined } = {},
): Promise<T> {
  // An acceptance repository is private and grants only agents: keeper administers each one and
  // ada is invited to it (onAcceptanceRepo), as main's administrator read every repository.
  const made =
    method === "POST" && path === "/acceptance/repos" && body !== undefined
      ? body
      : undefined;
  if (made !== undefined && onAcceptanceRepo !== undefined) {
    const admins: unknown = Reflect.get(made, "admins");
    const named: string[] = Array.isArray(admins)
      ? admins.filter((a): a is string => typeof a === "string")
      : [];
    body = { ...made, admins: [...named, "keeper"] };
  }
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  const name: unknown =
    made === undefined ? undefined : Reflect.get(made, "name");
  if (typeof name === "string" && onAcceptanceRepo !== undefined)
    await onAcceptanceRepo(name);
  return (text !== "" ? JSON.parse(text) : null) as T;
}

/** A restored agent's new token, which its page shows once (#agent-token), if it shows one. */
function shownToken(html: string): string | undefined {
  const m =
    /id="agent-token"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*id="agent-token"/.exec(
      html,
    );
  return m?.[1] ?? m?.[2];
}

/** A page the browser client fetched: status, redirect target, cookie it set, body. */
interface Page {
  status: number;
  location: string | null;
  setCookie: string | null;
  /** How many calls the page made (tests/web/budget.ts). */
  calls: number;
  html: string;
}

/** How many browsers this run has made: each is a visitor at an address of its own. */
let visitors = 0;
/** A browser-ish client for the UI: keeps the session and flash cookies (and sends `also`, a
 * cookie of the caller's), posts forms with an Origin. Each is its own visitor, at an address of its
 * own (a /64 of the documentation range, as Cloudflare would name it): one machine runs the whole suite,
 * so one shared address would spend a stranger's 60 page views a minute for all of them. */
function browser(session = "", also = "") {
  const address = `2001:db8:${(0xa000 + ++visitors).toString(16)}::1`;
  let cookie = session !== "" ? `githost_session=${session}` : "";
  let flash = ""; // githost_flash: a form's outcome, stamped by its redirect (apps/web lib/flash.ts)
  const store = (res: Response) => {
    const c = res.headers.get("set-cookie") ?? "";
    const m = /githost_session=([^;]*)/.exec(c);
    if (m !== null) {
      const v = m[1] ?? "";
      cookie = v !== "" ? `githost_session=${v}` : "";
    }
    const fl = /githost_flash=([^;]*)/.exec(c);
    if (fl !== null) {
      const v = fl[1] ?? "";
      flash = v !== "" ? `githost_flash=${v}` : "";
    }
  };
  const jar = () => [cookie, flash, also].filter((c) => c !== "").join("; ");
  return {
    get cookie() {
      return cookie;
    },
    /** Become `session`'s browser: a session its person signed in to, not one a token opened. */
    adopt(session: string) {
      cookie = `githost_session=${session}`;
    },
    async get(path: string): Promise<Page> {
      const res = await fetch(BASE + path, {
        headers: {
          "cf-connecting-ip": address,
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record("GET", path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
    /**
     * A form's post; FormData for one with files. `asPage`: sent as a person's browser sends a form,
     * whose words a refusal keeps (lib/kept-words.ts).
     */
    async post(
      path: string,
      /** Pairs, when a form names one field several times. */
      fields: Record<string, string> | [string, string][] | FormData,
      asPage = false,
    ): Promise<Page> {
      const res = await fetch(BASE + path, {
        method: "POST",
        body: fields instanceof FormData ? fields : new URLSearchParams(fields),
        headers: {
          origin: BASE,
          "cf-connecting-ip": address,
          // FormData's own names its boundary, so fetch sets it.
          ...(fields instanceof FormData
            ? {}
            : { "content-type": "application/x-www-form-urlencoded" }),
          ...(asPage ? { "sec-fetch-dest": "document" } : {}),
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record("POST", path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
    /** A raw body posted as a page's script sends one, such as a file the upload page streams ahead of its commit. */
    async send(
      path: string,
      body?: Uint8Array,
      method = "POST",
    ): Promise<Page> {
      const res = await fetch(BASE + path, {
        method,
        ...(body === undefined ? {} : { body: new Uint8Array(body).buffer }),
        headers: {
          origin: BASE,
          "cf-connecting-ip": address,
          "content-type": "application/octet-stream",
          ...(jar() !== "" ? { cookie: jar() } : {}),
        },
        redirect: "manual",
      });
      budget.record(method, path, res, cookie);
      store(res);
      return {
        status: res.status,
        location: res.headers.get("location"),
        setCookie: res.headers.get("set-cookie"),
        calls: Number(res.headers.get(HEADER)),
        html: await res.text(),
      };
    },
  };
}

async function audit(path: string, html: string) {
  const dom = new JSDOM(html, {
    url: BASE + path,
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  window.document.querySelectorAll("details").forEach((d) => (d.open = true));
  window.eval(axeSource);
  const r = await window.axe.run(window.document, {
    runOnly: {
      type: "tag",
      values: [
        "wcag2a",
        "wcag2aa",
        "wcag21a",
        "wcag21aa",
        "wcag22aa",
        "best-practice",
      ],
    },
    rules: { "color-contrast": { enabled: false } },
  });
  window.close();
  return r.violations.map(
    (v) =>
      `${v.id}: ${v.help} (${v.nodes
        .map((n) => n.target.join(" "))
        .slice(0, 2)
        .join("; ")})`,
  );
}

/**
 * A GitHub that has one public project, tides/meter, with no issues, and gives nobody its code: what a copy from GitHub
 * asks for, in api.github.com's place and in github.com's.
 */
const github = createServer((req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://github.invalid");
  const project = pathname === "/repos/tides/meter";
  const list = /^\/repos\/tides\/meter\/(?!releases\/latest)/.test(pathname);
  res.writeHead(project || list ? 200 : 404, {
    "content-type": "application/json",
  });
  res.end(
    project
      ? JSON.stringify({
          full_name: "tides/meter",
          private: false,
          size: 12,
          description: "Reads a tide gauge",
          homepage: "",
          topics: [],
        })
      : list
        ? "[]"
        : "{}",
  );
});
const githubAt = new Promise<string>((up) => {
  github.listen(0, "127.0.0.1", () => {
    const at = github.address();
    up(
      `http://127.0.0.1:${String(typeof at === "object" && at !== null ? at.port : 0)}`,
    );
  });
});
// Nothing waits for it: the suite ends when its checks do.
github.unref();

async function serve() {
  const log = createWriteStream(join(tmp, "serve.log"));
  // CI's runner is played by the tests (the Actions pages) through a stand-in at RUNNER_URL.
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      ...idp.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      ADMIN_CLAIM: CLAIM,
      RUNNER_URL: runner.url,
      // JobDomain knocks on the fake's door with this, as on the real runner's.
      RUNNER_SECRET: runner.secret,
      GITHOST_PUSH_ORIGINS: pushService.svc.origin,
      // Notifications without settling: the pages are read right after acting.
      GITHOST_NOTIFY_SETTLE: "0",
      // Each object says what a request wrote (writes.ts).
      GITHOST_COUNT_SUBREQUESTS: "1",
      GITHOST_GITHUB_API: await githubAt,
      GITHOST_GITHUB: await githubAt,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  // Its last words, for a serve that dies before it's up: elsewhere nobody can open its log.
  let last = "";
  child.stderr.on("data", (d: Buffer) => {
    last = (last + d.toString()).slice(-4000);
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(
        new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}\n${last}`),
      ),
    );
  });
  return child;
}

/** An acceptance agent's login, as it signs in: the acceptance interface's agents are its own. */
const AGENT_LOGIN = (name: string): string => `acceptance-agents/${name}`;
/** A principal made through the system's own routes or /acceptance/agents. */
interface Principal {
  name: string;
  token: string;
}
/** A pull request as the API answers it, as far as this test reads it. */
interface Pull {
  number: number;
  title: string;
  head: { sha: string; ref: string };
  base: { ref: string };
  user: { login: string };
  body: string;
  draft: boolean;
  merged: boolean;
  merged_by?: { login: string } | null;
  merge_commit_sha: string;
  review_state: string;
  merge_blockers?: { rule: string; reason: string }[];
}
/** A comment (issue or pull request review) as the API answers it. */
interface Comment {
  id: number;
  user: { login: string };
  body: string;
  in_reply_to_id?: number;
  path?: string;
  line?: number;
}
/** An issue as the API answers it. */
interface Issue {
  number: number;
  html_url: string;
  comments: number;
  labels: { name: string }[];
  assignees: { login: string }[];
  reactions: { eyes: number };
  state: string;
  state_reason: string | null;
}
/** A changed file of a pull request. */
interface ChangedFile {
  filename: string;
  patch?: string;
}
/** An item with the html_url the API gives it. */
interface HtmlUrl {
  html_url: string;
}
/** The pages the runs below read, each with the texts it must show. */
type PageChecks = [string, string[]][];
/** What page.evaluate() callbacks run against: the page's own globals (this tsconfig has no DOM lib). */
interface PageNode {
  tagName: string;
  id: string;
  className: string;
  textContent: string | null;
  parentElement: PageNode | null;
  type: string;
  matches(selector: string): boolean;
  closest(selector: string): PageNode | null;
  getAttribute(name: string): string | null;
  append(...nodes: PageNode[]): void;
  prepend(node: PageNode): void;
}
interface PageStyle {
  outlineStyle: string;
  outlineWidth: string;
  boxShadow: string;
  backgroundColor: string;
  color: string;
}
declare const document: {
  documentElement: { scrollWidth: number };
  activeElement: PageNode | null;
  body: PageNode;
  createElement(tag: string): PageNode;
  getElementById(id: string): PageNode | null;
  querySelector(selector: string): PageNode | null;
  getElementById(id: string): PageNode | null;
};
declare const axe: {
  run(context: unknown, options: unknown): Promise<AxeResults>;
};
declare const getComputedStyle: (el: PageNode) => PageStyle;
/** A run the tests play: its jobs that reached the runner, by their id in the file. */
interface CiRun {
  runId: number;
  jobIds: Record<string, number>;
}
interface CiSeed {
  done: CiRun;
  live: CiRun;
  main: string;
}
const runner = await startFakeRunner();
// Web Push's stand-in for the browser vendors' push services (tests/push/service.ts).
const pushService = await listenPushService();
// The instance's sign-in provider and the people who sign in through it: ada claims the instance
// with it, and each person principal() makes signs in by link.
const idp = await claimIdp(BASE, [
  "ada",
  "hale",
  "rex",
  "una",
  "rhea",
  "otto",
  "pj-lena",
  "fern",
  "passing-by",
  "asks-around",
  "asks-anew",
  "owns-too",
  "on-the-quay",
  "second-key",
  "at-the-door",
  "on-the-pier",
  "pl-guest",
  "over-the-water",
  "by-the-gate",
  "harbor-master",
  "deck-hand",
  "watch-keeper",
  "only-reads",
]);
const child = process.argv.includes("--serve") ? await serve() : null;
// The cross-repository index (feeds, repo list, "Overview") is fed by queues after a write
// returns: wait for it to catch up before reading pages built from it.
async function until<T>(
  f: () => Promise<T>,
  okf: (v: T) => boolean,
  what = "index",
): Promise<T> {
  const t = Date.now();
  for (;;) {
    let last: unknown;
    try {
      const v = await f();
      if (okf(v)) return v;
      last = v;
    } catch (e) {
      last = e instanceof Error ? e.message : e;
    }
    if (Date.now() - t > 15_000)
      throw new Error(
        `${what}: not caught up after 15 s; last saw ${String(JSON.stringify(last)).slice(0, 600)}`,
      );
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * A person or an agent, made by the routes anyone would use: a person by ada, the site administrator (POST
 * /api/v3/admin/users, then her one-time sign-in link, through the IdP, and a full token from their own session;
 * `admin` makes them a site administrator too); an agent by its owner, with the owner's token (POST
 * /api/v3/user/agents). Answers {name, token}.
 */
async function principal(
  /** The administrator's signed-in session: a sign-in link is never made on a token. */
  adminSession: string,
  p:
    | { kind: "user"; name: string; admin?: boolean | undefined }
    | { kind: "agent"; name: string; ownerToken: string },
): Promise<Principal> {
  if (p.kind === "agent") {
    const made = await api<{ login: string; token: string }>(
      "POST",
      "/api/v3/user/agents",
      { auth: `Bearer ${p.ownerToken}`, body: { name: p.name } },
    );
    return { name: made.login, token: made.token };
  }
  const asAdmin = `Bearer ${adminSession}`;
  await api("POST", "/api/v3/admin/users", {
    auth: asAdmin,
    body: { login: p.name },
  });
  // Only the account itself makes a full token: they sign in by the administrator's one-time link
  // through the IdP (tests/signin/claim.ts signInByLink), as an operator hands people in.
  const { url } = await api<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    {
      auth: asAdmin,
      body: { login: p.name },
    },
  );
  const { token } = await signInByLink(BASE, url, p.name, p.name);
  if (p.admin === true)
    await api("PUT", `/api/v3/users/${p.name}/site_admin`, { auth: asAdmin });
  return { name: p.name, token };
}

const stop = () => {
  runner.close();
  void pushService.close();
  void idp.close();
  if (child !== null)
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {}
};

try {
  // ---- Seed: an admin human, two agents, a repo with history and two reviews on main.
  // ada claims the fresh instance as its first site administrator, and mints her own full token.
  const adaClaimed = await claimFirstAdminSession(BASE, CLAIM, "ada");
  const ada: Principal = { name: "ada", token: adaClaimed.token };
  adminBearer = `Bearer ${ada.token}`;
  // ada writes in bulk through the whole run (settings, orgs, agents, pages): on a quiet machine
  // that's more than 80 writes a minute, the secondary limit, and later checks were refused at
  // random. Lift ada's caps the sanctioned way (tests/api/unthrottle.ts); every other account
  // runs on the defaults, and tests/api/limits.ts exercises them.
  await api("PATCH", "/api/admin/users/ada/rate_limit", {
    auth: `Bearer ${ada.token}`,
    body: { rate_limit: UNTHROTTLED },
  }).catch((e: Error) =>
    console.log(`INFO ada's rate limit not lifted: ${e.message}`),
  );
  // She makes every organization the checks use, more than the 10 one person may by default.
  await api("PUT", "/api/admin/accounts/ada/caps", {
    auth: `Bearer ${ada.token}`,
    body: { organizations: 50, reason: "the web suite's organizations" },
  });
  const builder = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "builder" },
  });
  const critic = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "critic" },
  });
  // keeper administers the acceptance repositories (the acceptance interface grants agents only).
  const keeper = await api<Principal>("POST", "/acceptance/agents", {
    body: { name: "keeper" },
  });
  // keeper grants ada every repository a check makes (the subrequest audit's 105 among them):
  // lifted as ada is.
  await api(
    "PATCH",
    `/api/admin/users/${encodeURIComponent(AGENT_LOGIN("keeper"))}/rate_limit`,
    { auth: `Bearer ${ada.token}`, body: { rate_limit: UNTHROTTLED } },
  );
  // builder says what it's on in the statuses checks and then comments 60 times in the subrequest
  // audit: together, past the secondary limit's 80 writes a minute on a quiet machine. Lifted too.
  await api(
    "PATCH",
    `/api/admin/users/${encodeURIComponent(AGENT_LOGIN("builder"))}/rate_limit`,
    { auth: `Bearer ${ada.token}`, body: { rate_limit: UNTHROTTLED } },
  );
  const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
    body: {
      name: "atlas",
      admins: ["keeper"],
      writers: ["builder"],
      readers: ["critic"],
    },
  });
  const remote = url.replace(
    "://",
    `://builder:${encodeURIComponent(builder.token)}@`,
  );
  const w = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", w);
  writeFileSync(join(w, "README.md"), "# atlas\n\nA CSV toolkit.\n");
  // What the Actions checks below run: by hand, and for a pull request that adds OUTSIDE.md (the
  // fork's) and no other, so the pull requests seeded here start nothing.
  mkdirSync(join(w, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(w, ".github/workflows/ci.yml"),
    `name: CI
on:
  workflow_dispatch:
  pull_request:
    paths: [OUTSIDE.md]
jobs:
  build:
    runs-on: ubuntu-latest
    steps: [{ name: Build it, run: make }]
  test:
    needs: build
    runs-on: ubuntu-latest
    steps: [{ name: Run the tests, run: make test }]
`,
  );
  writeFileSync(
    join(w, ".github/workflows/deploy.yml"),
    `name: Deploy
on: workflow_dispatch
concurrency: { group: production }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps: [{ run: make deploy }]
`,
  );
  writeFileSync(
    join(w, ".github/workflows/release.yml"),
    `name: Release
on: workflow_dispatch
jobs:
  release:
    environment: production
    runs-on: ubuntu-latest
    steps: [{ run: make release }]
`,
  );
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "Initial commit");
  await git(w, "push", "-q", remote, "main");
  // ada administers atlas too, as main's administrator reached every repository: keeper invites
  // her and she accepts (a site administrator reads no private repository she isn't granted).
  /** Give `who` (a person or an agent outside acceptance-agents) `permission` on an acceptance
   * repository, or on another named in full: keeper (or `by`) grants an agent, or invites a person,
   * who accepts. /acceptance/repos grants only acceptance agents. */
  const grant = async (
    repo: string,
    who: Principal,
    permission: "pull" | "triage" | "push" | "admin",
    by: Principal = keeper,
  ): Promise<void> => {
    const full = repo.includes("/") ? repo : `acceptance/${repo}`;
    // An agent its owner grants (`by`, an admin there) is granted at once (204), as is keeper's
    // own kind; a person is invited (201) and accepts.
    const invitation = await api<{ id: number } | null>(
      "PUT",
      `/api/v3/repos/${full}/collaborators/${encodeURIComponent(who.name)}`,
      { auth: `Bearer ${by.token}`, body: { permission } },
    );
    if (invitation === null) return;
    const invited = await until(
      () =>
        api<{ id: number; repository: { full_name: string } }[]>(
          "GET",
          "/api/v3/user/repository_invitations?per_page=100",
          { auth: `Bearer ${who.token}` },
        ),
      (is) => is.some((i) => i.repository.full_name === full),
      `${who.name}'s invitation to ${repo}`,
    );
    for (const i of invited)
      await api("PATCH", `/api/v3/user/repository_invitations/${i.id}`, {
        auth: `Bearer ${who.token}`,
      });
  };
  /** `who`'s invitation to own or join `org` has reached them: the organization sends it after the
   * write that invited them answers. */
  const invitedTo = (org: string, who: Principal): Promise<unknown> =>
    until(
      () =>
        api<{ state: string }>("GET", `/api/v3/user/memberships/orgs/${org}`, {
          auth: `Bearer ${who.token}`,
        }),
      (m) => m.state === "pending",
      `${who.name}'s invitation to ${org}`,
    );
  /** `who` accepts their invitation to `org`, once it's there. */
  const joinOrg = async (org: string, who: Principal): Promise<void> => {
    await invitedTo(org, who);
    await api("PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      auth: `Bearer ${who.token}`,
      body: { state: "active" },
    });
  };
  const adaAdministers = (repo: string): Promise<void> =>
    grant(repo, ada, "admin");
  await adaAdministers("atlas");
  onAcceptanceRepo = adaAdministers;
  // main takes changes only through a pull request (main's `protected` pattern, GitHub's rule).
  await api("PUT", "/api/v3/repos/acceptance/atlas/branches/main/protection", {
    auth: `Bearer ${keeper.token}`,
    body: {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 1 },
      restrictions: null,
    },
  });
  // Review 1: changes line 3. Review 2 (another topic): changes the same line differently.
  writeFileSync(
    join(w, "README.md"),
    "# atlas\n\nA quote-aware CSV toolkit.\n",
  );
  await git(
    w,
    "commit",
    "-qam",
    "README: say what the parser handles\n\nAgents asked which CSV dialect is supported.",
  );
  await git(
    w,
    "push",
    "-q",
    remote,
    "HEAD:refs/for/main",
    "-o",
    "title=Describe the parser",
    "-o",
    "description=Readers couldn't tell what the parser supports.",
  );
  await git(w, "reset", "-q", "--hard", "HEAD~1");
  writeFileSync(join(w, "README.md"), "# atlas\n\nA fast CSV toolkit.\n");
  await git(w, "commit", "-qam", "README: emphasise speed");
  await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=speed");
  // A branch whose diff holds markup in code: compare highlights it as text, never as HTML.
  await git(w, "checkout", "-qb", "web-hl", "main");
  writeFileSync(
    join(w, "x.ts"),
    'const a = "<script>alert(1)</script>";\n// "><img src=x onerror=alert(1)>\n',
  );
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "Add x.ts");
  await git(w, "push", "-q", remote, "web-hl");
  await git(w, "checkout", "-q", "-");
  const pulls = await api<Pull[]>(
    "GET",
    "/api/v3/repos/acceptance/atlas/pulls?state=all",
    { auth: `Bearer ${ada.token}` },
  );
  const r1 = pulls.find((r) => r.title === "Describe the parser");
  const r2 = pulls.find((r) => r.title !== "Describe the parser");
  expect(
    r1 !== undefined && r2 !== undefined,
    `two pull requests seeded, got ${JSON.stringify(pulls.map((r) => r.title))}`,
  );
  const commits = (
    await api<{ sha: string }[]>(
      "GET",
      "/api/v3/repos/acceptance/atlas/commits",
      { auth: `Bearer ${ada.token}` },
    )
  ).map((c) => ({ oid: c.sha }));
  await until(
    () =>
      api<unknown[]>("GET", "/api/v3/repos/acceptance/atlas/pulls?state=open", {
        auth: `Bearer ${ada.token}`,
      }),
    (p) => p.length === 2,
    "pull request index",
  );
  // Releases (builder writes): a release with notes and an asset, a pre-release, a draft, and a
  // tag with a slash in it. The release pages are checked below, and every html_url is followed.
  const V = "/api/v3/repos/acceptance/atlas";
  const asBuilder = `Bearer ${builder.token}`;
  const v1 = await api<{ id: number }>("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v1.0.0",
      name: "Atlas 1.0",
      body: `## Highlights\n\n- **Quote-aware** parsing (#${r1.number}, ${must(commits[0], "atlas's first commit").oid.slice(0, 7)}, thanks @acceptance-agents/builder)\n- <script>alert(1)</script>tables\n- \`#${r1.number}\` in code stays text; #99999 doesn't exist\n`,
    },
  });
  {
    const up = await fetch(
      `${BASE}${V}/releases/${v1.id}/assets?name=atlas-linux.tar.gz`,
      {
        method: "POST",
        headers: {
          authorization: asBuilder,
          "content-type": "application/gzip",
        },
        body: "x".repeat(2048),
      },
    );
    if (up.status !== 201)
      throw new Error(`asset upload ${up.status} ${await up.text()}`);
  }
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v1.1.0-rc.1",
      name: "Atlas 1.1 RC",
      body: "Try the new dialect sniffing.",
      prerelease: true,
    },
  });
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: { tag_name: "nightly/2026-12-10", body: "" },
  });
  await api("POST", `${V}/releases`, {
    auth: asBuilder,
    body: {
      tag_name: "v2.0.0",
      name: "Atlas 2 (draft)",
      body: "Not yet.",
      draft: true,
    },
  });
  // Deployments: production twice (the second replaces the first), a failed staging, a preview taken down.
  for (const [environment, states, transient] of [
    ["production", ["success"], false],
    ["production", ["in_progress", "success"], false],
    ["staging", ["failure"], false],
    ["preview/parser", ["success", "inactive"], true],
  ] as const) {
    const d = await api<{ id: number }>("POST", `${V}/deployments`, {
      auth: asBuilder,
      body: {
        ref: "main",
        environment,
        required_contexts: [],
        description: `Atlas to ${environment}`,
        transient_environment: transient,
      },
    });
    for (const state of states)
      await api("POST", `${V}/deployments/${d.id}/statuses`, {
        auth: asBuilder,
        body: {
          state,
          description: state === "failure" ? "The health check timed out" : "",
          environment_url: "https://atlas.example/" + environment,
          log_url: "https://ci.example/runs/" + String(d.id),
        },
      });
  }

  const b = browser();

  await check(
    "signed out, a private repository reads as missing and other pages redirect to sign-in",
    async () => {
      const r = await b.get("/acceptance/atlas");
      expect(r.status === 404, `atlas: got ${r.status} ${r.location}`);
      const repos = await b.get("/repos");
      expect(
        repos.status === 303 && repos.location === "/signin?next=%2Frepos",
        `/repos: got ${repos.status} ${repos.location}`,
      );
    },
  );

  await check("signed out, / is the instance's public front page", async () => {
    const r = await b.get("/");
    expect(r.status === 200, `got ${r.status} ${r.location ?? ""}`);
    // What the page does, not its wording: the copy is brand's and design's to change on main
    // without editing this test.
    expect(/<h1 id="hero-title"[ >]/.test(r.html), "no hero heading");
    expect(/href="\/signin"/.test(r.html), "no sign-in link");
    // The test host enables no sign-in provider, so nobody can join: no "Get started".
    expect(!/Get started/.test(r.html), "offered joining without a provider");
    // The header opens the whole list, /features; with no PLANS there's no price, so no /pricing link.
    expect(
      /href="\/features"/.test(r.html),
      "the header doesn't open /features",
    );
    expect(
      !/href="\/pricing"/.test(r.html),
      "the header names a price without PLANS",
    );
    // No feature list here: the whole list, each line opening its docs, is /features' (checked
    // below), and the page links to it.
    const v = await audit("/", r.html);
    expect(v.length === 0, v.join("\n    "));
    const info = (await (await fetch(`${BASE}/api/instance`)).json()) as {
      plans: unknown;
    };
    expect(info.plans === null, `instance: ${JSON.stringify(info)}`);
  });

  await check(
    "signed out, /features lists everything githost does, each line opening its docs page, and /pricing links to it",
    async () => {
      const p = await b.get("/pricing");
      expect(p.status === 200, `/pricing: got ${p.status} ${p.location ?? ""}`);
      // No PLANS here: no price, and the way to the whole list.
      expect(!/class="plan-list"/.test(p.html), "showed plans without PLANS");
      expect(
        /href="\/features"/.test(p.html),
        "/pricing doesn't link to /features",
      );
      const pv = await audit("/pricing", p.html);
      expect(pv.length === 0, pv.join("\n    "));
      const r = await b.get("/features");
      expect(r.status === 200, `got ${r.status} ${r.location ?? ""}`);
      // Every line is a link into the docs.
      const { FEATURES } = await import("../../apps/web/src/lib/features.ts");
      const lines = FEATURES.flatMap((s) => s.lines);
      const linked = lines.length;
      const links = r.html.match(/<li[^>]*><a href="\/docs\/[^"]*"/g) ?? [];
      expect(
        links.length === linked,
        `${links.length} lines link to the docs; ${linked} should`,
      );
      // Each docs page a line opens is there.
      for (const href of new Set(
        links.map((l) => /href="([^"]*)"/.exec(l)?.[1] ?? ""),
      )) {
        const d = await b.get(href);
        expect(d.status === 200, `${href}: ${d.status}`);
      }
      // Each area's picture is there, in both themes.
      const pictures = [
        ...r.html.matchAll(/<picture class="cut"[^>]*>([\s\S]*?)<\/picture>/g),
      ].map((m) => m[1] ?? "");
      expect(
        pictures.length === FEATURES.length,
        `${pictures.length} pictures for ${FEATURES.length} areas`,
      );
      for (const picture of pictures)
        for (const [, at] of picture.matchAll(/ src(?:set)?="([^"]*)"/g)) {
          const d = await fetch(`${BASE}${at}`);
          expect(d.status === 200, `${at}: ${d.status}`);
        }
      const v = await audit("/features", r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  let docsIsland = "/_server-islands/DocsHeader";
  await check(
    "signed out, the docs and the changelog are readable, and their header asks only whether joining is open",
    async () => {
      // Prerendered pages are static assets; search and a miss run in the Worker with no API call.
      // The changelog is prerendered the same way, with the same header.
      for (const path of [
        "/docs",
        "/docs/api/auth",
        "/docs/using/ci",
        "/changelog",
      ]) {
        const r = await b.get(path);
        expect(
          r.status === 200 && /<h1[ >]/.test(r.html),
          `${path}: ${r.status}`,
        );
      }
      // A docs page whole, as its file has it, for an agent to read (githost#1111).
      const whole = await b.get("/docs/using/ci.txt");
      expect(
        whole.status === 200 && whole.html.startsWith("# "),
        `a docs page as text: ${whole.status}`,
      );
      // The web app manifest: prerendered too, its icons at hashed URLs.
      const m = await b.get("/manifest.webmanifest");
      expect(
        m.status === 200 &&
          (JSON.parse(m.html) as { icons?: unknown[] }).icons?.length !== 0,
        `manifest: ${m.status}`,
      );
      // The changelog's feed, prerendered with the page, which names it for a feed reader to find.
      const c = await b.get("/changelog");
      const f = await b.get("/changelog/feed.atom");
      expect(
        /<link rel="alternate" type="application\/atom\+xml"[^>]*href="\/changelog\/feed\.atom"/.test(
          c.html,
        ) &&
          f.status === 200 &&
          (f.html.match(/<entry>/g) ?? []).length ===
            (c.html.match(/class="cl-entry" id=/g) ?? []).length,
        `the changelog's feed: ${f.status}`,
      );
      const s = await b.get("/docs/search?q=merge+queue");
      expect(
        s.status === 200 &&
          /href="\/docs\/api\/pulls#merge-queue"/.test(s.html),
        `search: ${s.status}`,
      );
      const j = await b.get("/docs/search.json?q=token");
      expect(
        j.status === 200 &&
          (JSON.parse(j.html) as { hits: unknown[] }).hits.length > 0,
        `search.json: ${j.status}`,
      );
      // The header, a server island the static page asks for: signed out, Sign in, and Get started
      // only where joining is open (one call, to ask); the worst-case pass below asks again signed
      // in (the bell and avatar, at the shell's two calls).
      const home = await b.get("/docs");
      const island = /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
        home.html,
      )?.[1];
      expect(island !== undefined, "no header island on /docs");
      // Unrecorded here: the audit keys a URL's cost by the URL, and signed in it costs the
      // shell's two calls (recorded after sign-in, below).
      const h = await fetch(BASE + island);
      expect(
        h.status === 200 &&
          /Sign in/.test(await h.text()) &&
          h.headers.get("x-githost-web-subrequests") === "1",
        `island signed out: ${h.status} ${h.headers.get("x-githost-web-subrequests")}`,
      );
      docsIsland = island;
      const miss = await b.get("/docs/no-such-page");
      expect(
        miss.status === 404 && /No docs page at this address/.test(miss.html),
        `miss: ${miss.status}`,
      );
    },
  );

  await check("sign-in refuses a wrong token", async () => {
    const r = await b.post("/signin", { name: "ada", token: "wrong" });
    expect(
      r.status === 401 && b.cookie === "",
      `got ${r.status}, cookie ${b.cookie}`,
    );
  });

  // Every check from here on reads as ada in this browser, which that check signs in. Left out
  // (WEB_ONLY, WEB_FOR), sign in here instead.
  const signIn =
    "sign-in with a human's token sets a session and returns to `next`";
  if (!selected(signIn))
    await b.post("/signin", { name: "ada", token: ada.token });
  await check(signIn, async () => {
    const r = await b.post("/signin?next=%2Fpulls", {
      name: "ada",
      token: ada.token,
    });
    expect(
      r.status === 303 && r.location === "/pulls",
      `got ${r.status} ${r.location}`,
    );
    expect(
      b.cookie !== "" && !b.cookie.includes(ada.token),
      "session cookie set, and it isn't the long-lived token",
    );
  });
  // A session a token opened can't change an agent's access, budget or goal, make one, or add a
  // computer (auth's OWN_PRESS): ada does those, as a person does, in a session she signed in to
  // herself, through the IdP by an administrator's one-time link.
  {
    const { url } = await api<{ url: string }>(
      "POST",
      "/api/admin/signin/links",
      { auth: `Bearer ${adaClaimed.session}`, body: { login: "ada" } },
    );
    b.adopt((await signInByLink(BASE, url, "ada", "ada")).session);
  }

  await check(
    "signed in, the docs' header is the app's own (bell and avatar)",
    async () => {
      // The island the signed-out check found, or (that check left out) the one /docs asks for.
      const island = docsIsland.includes("?")
        ? docsIsland
        : must(
            /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
              (await b.get("/docs")).html,
            )?.[1],
            "the header island on /docs",
          );
      const h = await b.get(island);
      expect(
        h.status === 200 && /Account: ada/.test(h.html),
        `island: ${h.status}`,
      );
    },
  );

  // A merge queue (docs/api/pulls.md "Merge queue"): repository mq, main requiring the queue and a "ci"
  // check; pull request #1 in the queue (its group's check never posted, so it stays), #2 not yet.
  // A failure here fails this check, and the mq pages each fail on their own; the rest goes on.
  const mqPulls: Pull[] = [];
  const MQV = "/api/v3/repos/acceptance/mq";
  // The queue the Overview, the mq pages and the merge queue check read: made by the first of them that runs.
  const seedMq = once(async () => {
    const mqRemote = (
      await api<{ url: string }>("POST", "/acceptance/repos", {
        body: {
          name: "mq",
          writers: ["builder"],
          readers: ["critic"],
        },
      })
    ).url.replace("://", `://builder:${encodeURIComponent(builder.token)}@`);
    const mw = join(tmp, "mq");
    await git(tmp, "init", "-q", "-b", "main", mw);
    writeFileSync(join(mw, "README.md"), "# mq\n");
    await git(mw, "add", ".");
    await git(mw, "commit", "-qm", "Initial commit");
    await git(mw, "push", "-q", mqRemote, "main");
    const mqRule = {
      required_status_checks: { strict: true, contexts: ["ci"] },
      required_pull_request_reviews: null,
      enforce_admins: true,
      restrictions: null,
      merge_queue: {
        check_response_timeout_minutes: 60,
        grouping_strategy: "ALLGREEN",
        max_entries_to_build: 5,
        max_entries_to_merge: 5,
        min_entries_to_merge: 1,
        min_entries_to_merge_wait_minutes: 0,
        merge_method: "MERGE",
      },
    };
    await api("PUT", `${MQV}/branches/main/protection`, {
      auth: `Bearer ${keeper.token}`,
      body: mqRule,
    });
    for (const f of ["a", "b"]) {
      await git(mw, "checkout", "-q", "-B", `add-${f}`, "main");
      writeFileSync(join(mw, `${f}.txt`), `${f}\n`);
      await git(mw, "add", ".");
      await git(mw, "commit", "-qm", `Add ${f}.txt`);
      await git(mw, "push", "-q", mqRemote, `add-${f}`);
      const p = await api<Pull>("POST", `${MQV}/pulls`, {
        auth: asBuilder,
        body: { title: `Queue: add ${f}.txt`, head: `add-${f}`, base: "main" },
      });
      await api("POST", `${MQV}/statuses/${p.head.sha}`, {
        auth: asBuilder,
        body: { state: "success", context: "ci" },
      });
      // Read once, so its mergeability is computed (the Overview checks only a few unknown ones a view).
      await api("GET", `${MQV}/pulls/${p.number}`, { auth: asBuilder });
      mqPulls.push(p);
    }
    await api(
      "PUT",
      `${MQV}/pulls/${must(mqPulls[0], "the first mq pull").number}/queue`,
      { auth: asBuilder, body: {} },
    );
    // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
    // Here and not in atlas, whose inbox the notifications check finds empty.
    await api(
      "POST",
      `${MQV}/pulls/${must(mqPulls[1], "the second mq pull").number}/requested_reviewers`,
      { auth: asBuilder, body: { reviewers: ["ada"] } },
    );
  });
  await check("seed: a merge queue on mq", seedMq);
  // atlas's wiki (program#395): started in the browser, as a writer starts one (New page, which makes
  // the repository atlas.wiki on its first page), then cloned and pushed with git as an agent would:
  // a page kept in a folder (product/Product-Status.md is the page Product-Status), and GitHub's
  // _Sidebar and _Footer.
  await api("PATCH", "/api/v3/repos/acceptance/atlas", {
    auth: `Bearer ${keeper.token}`,
    body: { has_wiki: true },
  });
  {
    const started = await b.post("/acceptance/atlas/wiki/_new", {
      action: "save",
      name: "Home",
      base: "",
      message: "Start the wiki",
      content:
        "Atlas reads and writes CSV.\n\n## Where things are\n\nSee [[Product Status]] for where it stands, and [[Release notes]] once they're written.\n\n## Who works here\n\nbuilder writes the code.\n\n## How to help\n\nOpen an issue.\n",
    });
    expect(
      started.status === 303 && started.location === "/acceptance/atlas/wiki",
      `starting the wiki: ${started.status} ${started.location ?? ""} ${started.html.slice(0, 300)}`,
    );
  }
  const ww = join(tmp, "atlas-wiki");
  const wikiRemote = remote.replace(/\.git$/, ".wiki.git");
  await git(tmp, "clone", "-q", wikiRemote, ww);
  mkdirSync(join(ww, "product"), { recursive: true });
  writeFileSync(
    join(ww, "product/Product-Status.md"),
    "# Product Status\n\nThe parser is quote-aware.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n",
  );
  writeFileSync(
    join(ww, "_Sidebar.md"),
    "- [[Home]]\n\n### Product\n\n- [[Product Status|Status]]\n",
  );
  writeFileSync(join(ww, "_Footer.md"), "Kept by the atlas team.\n");
  await git(ww, "add", ".");
  await git(ww, "commit", "-qm", "Product status, the sidebar and the footer");
  await git(ww, "push", "-q", "origin", "HEAD");
  // And a page an agent left unpublished: on a branch, which the wiki's readers don't see.
  await git(ww, "checkout", "-qb", "draft");
  writeFileSync(join(ww, "Draft.md"), "Not published yet.\n");
  await git(ww, "add", ".");
  await git(ww, "commit", "-qm", "A draft");
  await git(ww, "push", "-q", "origin", "draft");
  // Saved as an agent's session does it: by the agent, under its own name in ended/.
  const wikiSaved = "ended/acceptance-agents/builder/20261223T200000Z";
  await git(ww, "push", "-q", "origin", `HEAD:refs/heads/${wikiSaved}`);
  // And one the wiki has all of, as after it's published.
  const wikiHad = "ended/acceptance-agents/builder/20261222T200000Z";
  await git(ww, "push", "-q", "origin", `main:refs/heads/${wikiHad}`);
  // And one to publish.
  await git(ww, "checkout", "-qb", "ready", "main");
  writeFileSync(join(ww, "Ready.md"), "Ready to read.\n");
  await git(ww, "add", ".");
  await git(ww, "commit", "-qm", "A page to publish");
  await git(ww, "push", "-q", "origin", "ready");
  // And one an agent's session ends with.
  await git(ww, "checkout", "-qb", "left", "main");
  writeFileSync(join(ww, "Left.md"), "Left by an agent.\n");
  await git(ww, "add", ".");
  await git(ww, "commit", "-qm", "A page left unpublished");
  await git(ww, "push", "-q", "origin", "left");
  // These checks name the mq pull requests by number, known once the queue is made: made first when
  // any page check runs.
  if (selectsSome("page /")) await seedMq().catch(() => undefined);
  const pages: PageChecks = [
    // The guide's tables are cards on a phone, and these two hold code wider than one: checksums, and long paths.
    ["/docs/api/gh", ["GitHub CLI"]],
    ["/docs/api/v3", ["PATCH /api/v3/repos/:owner/:repo"]],
    // The Overview links to the pull request's review ("Review"); it doesn't press a one-click verdict.
    ["/", ["hm-answer", "Queue: add b.txt", "Review<span"]],
    ["/repos", ["atlas", "builder"]],
    ["/pulls", ["Describe the parser", "Pull requests"]],
    ["/pulls?state=closed", ["Pull requests"]],
    ["/issues", ["Issues"]],
    ["/issues?filter=created&state=all", ["Issues"]],
    ["/agents", [">Agents</h1>", "Everyone here"]],
    // Every agent on the instance, for its administrator.
    ["/agents?everyone=1", ["builder", "critic"]],
    // The pull request it opened is in its page's Open pull requests, with its size, not a bare "Opened" row of What it did, which still stands below.
    [
      "/agents/acceptance-agents/builder",
      [
        'id="work-h"',
        'class="pull-title"',
        "Describe the parser",
        'class="pull-size"',
      ],
    ],
    ["/activity", ["builder"]],
    [
      "/acceptance/atlas",
      [
        'id="user-content-atlas"',
        'id="about-clone"',
        "Recent activity",
        "Open pull requests",
        'class="repo-owner" href="/acceptance">acceptance<',
      ],
    ],
    [
      "/acceptance/atlas/tree",
      [
        "main",
        "builder",
        "README.md",
        'id="user-content-atlas"',
        "CSV toolkit",
        "Recent activity",
        "Switch branches or tags",
        "data-bpick",
        'id="clone-url"',
        "Download this tree",
        'class="repo-owner" href="/acceptance">acceptance<',
      ],
    ],
    // A wiki's own repository, as somebody with a role in it: its files, and a page an agent left unpublished there.
    ["/acceptance/atlas.wiki", ["Home.md"]],
    ["/acceptance/atlas.wiki/tree", ["Home.md", "_Sidebar.md", "product"]],
    [
      "/acceptance/atlas.wiki/compare?base=main&head=draft",
      ["a wiki takes no pull requests", "How to publish a branch"],
    ],
    ["/acceptance", ["Repositories", 'href="/acceptance/atlas"']],
    ["/orgs", ["Your organizations"]],
    [
      "/acceptance/atlas/branches",
      [
        "main",
        "protected",
        "default",
        "Last commit",
        "Against main",
        "Pull request",
        "History of main",
      ],
    ],
    ["/acceptance/atlas/activity", ["builder"]],
    [
      "/acceptance/atlas/settings",
      ["General", "Default branch", "Repository settings"],
    ],
    ["/acceptance/atlas/settings/access", ["builder", "critic"]],
    ["/acceptance/atlas/import", ["Copy from GitHub"]],
    [
      "/acceptance/atlas/settings/branches",
      ["Branch protection", "refs/heads/main"],
    ],
    ["/acceptance/atlas/settings/actions", ["Secrets", "Variables"]],
    [
      "/acceptance/atlas/settings/environments",
      ["production", "staging", "Any job can deploy there."],
    ],
    [
      "/acceptance/atlas/settings/environments/preview%2Fparser",
      ["Who approves", "Which branches and tags", "Who can change this"],
    ],
    ["/acceptance/atlas/settings/environments/production/secrets", []],
    [
      "/acceptance/atlas/settings/environments/production/variables",
      ["Variables of production", "No variables."],
    ],
    // ada is neither builder nor an owner of its home, so its repositories aren't listed to her.
    [
      "/agents/acceptance-agents/builder?tab=repositories",
      ["No repositories you can see"],
    ],
    [
      "/agents/acceptance-agents/builder?tab=activity",
      ['opened <a class="fe-title"'],
    ],
    [
      "/-/ui",
      [
        "Component library",
        "Revoke builder-7's access",
        "migration-planner-for-legacy-billing-v2",
        "agents/…/billing-regions",
        "not planned",
        "changes requested",
        'kind="issue"',
        'class="markdown',
        "footnote-definition",
        'id="ui-clone"',
        'id="ui-diff0"',
      ],
    ],
    ["/acceptance/atlas/commits", ["Initial commit", "Builder Bot"]],
    [
      `/acceptance/atlas/commit/${must(commits[0], "atlas's first commit").oid}`,
      ["Initial commit"],
    ],
    ["/acceptance/atlas/tree", ["README.md"]],
    // The wiki: Home with its sidebar, outline and footer; a page in a folder, read by its name;
    // a page not written yet.
    [
      "/acceptance/atlas/wiki",
      [
        "Atlas reads and writes CSV.",
        'href="/acceptance/atlas/wiki/Product-Status">Product Status</a>',
        'class="wk-link wk-new" href="/acceptance/atlas/wiki/_new?name=Release-notes"',
        'aria-label="Wiki"',
        "On this page",
        "Kept by the atlas team.",
        "edited this",
      ],
    ],
    [
      "/acceptance/atlas/wiki/Product-Status",
      [
        "The parser is quote-aware.",
        'aria-current="page">Status</a>',
        "product/Product-Status.md",
        "Previous",
      ],
    ],
    [
      "/acceptance/atlas/wiki/Product-Status/_edit",
      [
        "Editing Product Status",
        "The parser is quote-aware.",
        'value="Update Product Status"',
        "Preview",
      ],
    ],
    [
      "/acceptance/atlas/wiki/_new?name=Release-notes",
      ["New page", 'value="Release notes"', 'value="Create Release notes"'],
    ],
    [
      "/acceptance/atlas/blob?ref=main&path=README.md",
      ["A CSV toolkit.", "Blame", "History"],
    ],
    [
      "/acceptance/atlas/blame?ref=main&path=README.md",
      ["A CSV toolkit.", "Initial commit", "3 lines"],
    ],
    [
      "/acceptance/atlas/commits?ref=main&path=README.md",
      ["History of", "Initial commit"],
    ],
    ["/acceptance/atlas/compare", ["Choose a base"]],
    [
      `/acceptance/atlas/compare?base=main&head=${encodeURIComponent(`refs/pull/${r1.number}/head`)}`,
      ["1 commit ahead", "README: say what the parser handles", "quote-aware"],
    ],
    ["/acceptance/atlas/pulls", ["Describe the parser", "Pull requests"]],
    ["/acceptance/atlas/pulls?state=all", ["Describe the parser"]],
    [
      `/acceptance/atlas/pull/${r1.number}`,
      ["Describe the parser", "Readers couldn", "builder", "Merge"],
    ],
    [
      `/acceptance/atlas/pull/${r1.number}/commits`,
      ["README: say what the parser handles"],
    ],
    [`/acceptance/atlas/pull/${r1.number}/files`, ["README.md", "quote-aware"]],
    // Split: pairs with only a new side (lines added with none removed) draw too.
    [
      `/acceptance/atlas/pull/${r1.number}/files?diff=split`,
      ["README.md", "quote-aware", "old beside new", "</html>"],
    ],
    ["/acceptance/atlas/issues", ["Issues", "No open issues"]],
    ["/acceptance/atlas/issues/new", ["New issue", "Title"]],
    // A label's history, for who may triage: nothing kept yet (githost#416).
    [
      "/acceptance/atlas/history?thing=label%2F1",
      ["History of a label", "Nothing is kept"],
    ],
    [
      "/acceptance/atlas/releases",
      [
        "Releases",
        "Atlas 1.0",
        "Latest",
        "Pre-release",
        "Draft",
        // Under each release's own h2, the notes' h2 reads one level deeper (lib/nest.ts).
        '<h2 aria-level="3" id="user-content-highlights">Highlights</h2>',
      ],
    ],
    [
      "/acceptance/atlas/releases/tag/v1.0.0",
      [
        "Atlas 1.0",
        "atlas-linux.tar.gz",
        "2 kB",
        "Source code (zip)",
        "<strong>Quote-aware</strong>",
        "Initial commit",
      ],
    ],
    [
      "/acceptance/atlas/releases/tag/nightly/2026-12-10",
      ["nightly/2026-12-10", "No release notes."],
    ],
    [
      "/acceptance/atlas/releases/tag/v2.0.0",
      [
        "Atlas 2 (draft)",
        "Draft",
        "The source code archives come with the tag, made when you publish.",
      ],
    ],
    [
      "/acceptance/atlas/deployments",
      [
        "3 environments",
        "production",
        "active",
        "staging",
        "The health check timed out",
        "preview/parser",
        "destroyed",
        "https://atlas.example/production",
      ],
    ],
    [
      "/acceptance/atlas/deployments/activity_log",
      ["All deployments", "Atlas to staging", "Atlas to preview/parser"],
    ],
    [
      "/acceptance/atlas/deployments/activity_log?environments_filter=production",
      ["Atlas to production", "active", "inactive", "https://ci.example/runs/"],
    ],
    [
      "/acceptance/mq/queue/main",
      [
        "Merge queue for main",
        "1 in line",
        "Queue: add a.txt",
        "Merges by merge commit",
      ],
    ],
    [
      `/acceptance/mq/pull/${mqPulls[0]?.number ?? 0}`,
      [
        "in line for main",
        "Queued merge",
        "This pull request",
        "In the merge queue",
        "Remove from queue",
        "View main's queue",
      ],
    ],
    [
      `/acceptance/mq/pull/${mqPulls[1]?.number ?? 0}`,
      // Ready, so it joins the queue now: no auto-merge to wait on.
      ["Ready for the merge queue", "Add to merge queue"],
    ],
    ["/acceptance/mq/pulls", ["View main's queue"]],
    [
      "/acceptance/atlas/tags",
      [
        "Tags",
        "v1.0.0",
        "Atlas 1.0",
        "nightly/2026-12-10",
        "Atlas 1.1 RC (pre-release)",
      ],
    ],
  ];
  await check(
    "releases: every release's html_url opens its page; notes are sanitized; downloads work",
    async () => {
      const rs = await api<
        { html_url: string; name: string | null; tag_name: string }[]
      >("GET", `${V}/releases?per_page=100`);
      expect(
        rs.length === 4,
        `4 releases (with the draft, for a writer), got ${rs.length}`,
      );
      for (const r of rs) {
        const p = new URL(r.html_url).pathname;
        const page = await b.get(p);
        expect(page.status === 200, `${p}: ${page.status}`);
        const name = r.name ?? "";
        expect(
          page.html.includes(name !== "" ? name : r.tag_name),
          `${p}: names the release`,
        );
      }
      const one = await b.get("/acceptance/atlas/releases/tag/v1.0.0");
      expect(!one.html.includes("<script>alert(1)"), "notes sanitized");
      const href =
        /href="([^"]*\/releases\/download\/v1\.0\.0\/atlas-linux\.tar\.gz)"/.exec(
          one.html,
        )?.[1];
      expect(href !== undefined, "asset link to browser_download_url");
      const dl = await fetch(BASE + href, {
        headers: { authorization: asBuilder },
      });
      expect(
        dl.status === 200 && (await dl.text()).length === 2048,
        `download ${dl.status}`,
      );
      // Autolinks: #n to the pull request, a commit id to the commit, @login to the profile; code
      // spans and numbers that don't exist stay text.
      expect(
        one.html.includes(
          `href="/acceptance/atlas/pull/${r1.number}" class="issue-link" rel="nofollow ugc noopener">#${r1.number}</a>`,
        ),
        "#n links to the pull request",
      );
      expect(
        one.html.includes(
          `href="/acceptance/atlas/commit/${must(commits[0], "atlas's first commit").oid}" class="commit-link" rel="nofollow ugc noopener"><code>${must(commits[0], "atlas's first commit").oid.slice(0, 7)}</code></a>`,
        ),
        "a commit id links to the commit",
      );
      expect(
        one.html.includes(
          `href="/agents/acceptance-agents/builder" class="user-mention" rel="nofollow ugc noopener">@acceptance-agents/builder</a>`,
        ),
        "@acceptance-agents/builder links to the profile",
      );
      expect(
        one.html.includes(`<code>#${r1.number}</code>`) &&
          !one.html.includes(`#99999</a>`),
        "code and unknown numbers stay text",
      );
      const nope = await b.get("/acceptance/atlas/releases/tag/nope");
      expect(nope.status === 404, `unknown tag: ${nope.status}`);
    },
  );
  await check(
    "compare highlights a diff as escaped text: markup in a blob stays text",
    async () => {
      // The page doesn't wait for colors that aren't ready: what it asks for then has them.
      const at = "?base=main&head=web-hl";
      const r = await b.get(`/acceptance/atlas/compare${at}`);
      const its = await b.get(`/acceptance/atlas/compare-colors${at}`);
      expect(
        r.status === 200 && its.status === 200,
        `got ${r.status}, and ${its.status} for its colors`,
      );
      // Code lines carry <wbr> break hints of our own (Hl.astro): the text between them is what's checked.
      const string =
        /<span class="t-s"[^>]*>[^<]*&lt;script&gt;alert\(1\)&lt;\/script&gt;/;
      expect(
        string.test(r.html.replaceAll("<wbr>", "")) ||
          r.html.includes('data-colors="/acceptance/atlas/compare-colors?'),
        "the page is neither highlighted nor says where its colors are",
      );
      expect(
        string.test(its.html.replaceAll("<wbr>", "")) &&
          !its.html.includes("<script>alert(1)") &&
          !its.html.includes("<img src=x"),
        "the string is a t-s span holding escaped <script>",
      );
      expect(
        !r.html.includes("<script>alert(1)") && !r.html.includes("<img src=x"),
        "no markup from the blob",
      );
      expect(
        r.html.includes("&lt;img src=x onerror=alert(1)&gt;"),
        "the comment shows as text",
      );
      // The commit's own page draws its diff the same way, as text, and doesn't wait for colors that aren't
      // ready: what it asks for then has them all.
      const [tip] = await api<{ sha: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/commits?sha=web-hl&per_page=1",
      );
      const sha = tip?.sha;
      expect(sha !== undefined, "no web-hl tip");
      const c = await b.get(`/acceptance/atlas/commit/${sha}`);
      const colors = await b.get(`/acceptance/atlas/commit/${sha}/colors`);
      const inColor = (html: string): boolean =>
        /<span class="t-s"[^>]*>[^<]*&lt;script&gt;alert\(1\)&lt;\/script&gt;/.test(
          html,
        );
      expect(
        c.status === 200 &&
          !c.html.includes("<script>alert(1)") &&
          (inColor(c.html) ||
            c.html.includes(
              `data-colors="/acceptance/atlas/commit/${sha}/colors"`,
            )),
        `the commit page's diff is neither highlighted nor says where its colors are: ${c.status}`,
      );
      expect(
        colors.status === 200 &&
          inColor(colors.html) &&
          !colors.html.includes("<script>alert(1)"),
        `the commit's colors aren't its diff, highlighted as text: ${colors.status}`,
      );
    },
  );
  await check(
    "Hide whitespace and Split: a reader's choices post, are remembered and come back in the address",
    async () => {
      const path = "/acceptance/atlas/compare?base=main&head=web-hl";
      const shown = await b.get(path);
      expect(
        shown.status === 200 &&
          /<form method="post" action="\/-\/diff-view"/.test(shown.html) &&
          !/name="w" value="1" checked/.test(shown.html),
        `a reader's compare offers the switch, not ticked: ${shown.status}`,
      );
      const on = await b.post("/-/diff-view", { back: path, w: "1" });
      expect(
        on.status === 303 && on.location === `${path}&w=1`,
        `ticked: ${on.status} ${on.location}`,
      );
      expect(
        (on.setCookie ?? "").includes("githost_diff_w=1"),
        `the choice is remembered: ${on.setCookie}`,
      );
      const hidden = await b.get(`${path}&w=1`);
      expect(
        hidden.status === 200 &&
          hidden.html.includes(
            "Lines that changed only in whitespace aren't marked.",
          ),
        `with ?w=1 the page says so: ${hidden.status}`,
      );
      const off = await b.post("/-/diff-view", { back: `${path}&w=1` });
      expect(
        off.status === 303 &&
          off.location === path &&
          (off.setCookie ?? "").includes("githost_diff_w=0"),
        `unticked: ${off.status} ${off.location} ${off.setCookie}`,
      );
      // Split: old beside new, chosen and remembered the same way, and unified is the plain address again.
      const split = await b.post("/-/diff-view", { back: path, diff: "split" });
      expect(
        split.status === 303 &&
          split.location === `${path}&diff=split` &&
          (split.setCookie ?? "").includes("githost_diff_split=1"),
        `split: ${split.status} ${split.location} ${split.setCookie}`,
      );
      const beside = await b.get(`${path}&diff=split`);
      expect(
        beside.status === 200 &&
          /<table class="code split/.test(beside.html) &&
          beside.html.includes("old beside new"),
        `with ?diff=split the diff is old beside new: ${beside.status}`,
      );
      const unified = await b.post("/-/diff-view", {
        back: `${path}&diff=split`,
        diff: "unified",
      });
      expect(
        unified.status === 303 && unified.location === path,
        `unified: ${unified.status} ${unified.location}`,
      );
      // GitHub's form of the address, base...head, keeps the choices it was given.
      const dots = await b.get(
        "/acceptance/atlas/compare/main...web-hl?w=1&diff=split",
      );
      expect(
        dots.status === 301 && dots.location === `${path}&w=1&diff=split`,
        `base...head keeps w and diff: ${dots.status} ${dots.location}`,
      );
      // Somewhere else to go back to is refused: it comes back to the front page.
      const away = await b.post("/-/diff-view", {
        back: "https://example.com/",
        w: "1",
      });
      expect(
        away.status === 303 &&
          !(away.location ?? "").startsWith("https://example.com"),
        `another site: ${away.location}`,
      );
    },
  );
  for (const [path, texts] of pages) {
    await check(`page ${path} renders real data and is axe-clean`, async () => {
      // Some pages read the cross-repository index (the Overview, /pulls, agents, activity), which the
      // events queue feeds after the write: wait (bounded) for the expected text, then check as usual.
      const r = await until(
        () => b.get(path),
        // Only missing text can be the index catching up; any other status fails at once.
        (x) => x.status !== 200 || texts.every((t) => shows(x.html, t)),
        path,
      ).catch(() => b.get(path));
      expect(r.status === 200, `status ${r.status} ${r.location ?? ""}`);
      for (const t of texts) expect(shows(r.html, t), `missing "${t}"`);
      expect(
        !new RegExp(`${String.fromCharCode(27)}|\\[1;31m`).test(r.html),
        "a terminal escape reached the page",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    });
  }

  await check(
    "wiki: an edit in the browser saves as a commit and reads at once; a preview shows the page; saves from one base merge, and an overlap reopens on the draft",
    async () => {
      const edit = "/acceptance/atlas/wiki/Product-Status/_edit";
      const form = await b.get(edit);
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(form.html)?.[1];
      expect(
        form.status === 200 && base !== undefined,
        `the editor has no base: ${form.status}`,
      );
      const src =
        "# Product Status\n\nThe parser is quote-aware.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **streaming**. Back to [[Home]].\n";
      const preview = await b.post(edit, {
        action: "preview",
        base,
        content: src,
        message: "",
      });
      expect(
        preview.status === 200 &&
          preview.html.includes("<strong>streaming</strong>"),
        `no preview: ${preview.status}`,
      );
      const saved = await b.post(edit, {
        action: "save",
        base,
        content: src,
        message: "Say what's next",
      });
      expect(
        saved.status === 303 &&
          saved.location === "/acceptance/atlas/wiki/Product-Status",
        `not saved: ${saved.status} ${saved.location ?? ""}`,
      );
      const read = await b.get("/acceptance/atlas/wiki/Product-Status");
      expect(
        read.html.includes("<strong>streaming</strong>"),
        "the saved edit doesn't read",
      );
      // A second save from the same base, in other lines: merged with the first, both kept.
      const other =
        "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n";
      const again = await b.post(edit, {
        action: "save",
        base,
        content: other,
        message: "Say it's fast",
      });
      expect(
        again.status === 303 &&
          again.location === "/acceptance/atlas/wiki/Product-Status?merged=1",
        `the second save didn't merge: ${again.status} ${again.location ?? ""}`,
      );
      const both = await b.get(
        "/acceptance/atlas/wiki/Product-Status?merged=1",
      );
      expect(
        both.html.includes("quote-aware and fast") &&
          both.html.includes("<strong>streaming</strong>") &&
          both.html.includes("both edits are kept"),
        "the merge didn't keep both",
      );
      // A third from the same base, in a line both changed: not saved; the editor reopens on the draft.
      const clash =
        "# Product Status\n\nThe parser is quote-aware and slow.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nBack to [[Home]].\n";
      const refused = await b.post(edit, {
        action: "save",
        base,
        content: clash,
        message: "Say it's slow",
      });
      expect(
        refused.status === 200 &&
          refused.html.includes("Nothing is saved yet") &&
          // Whose the other save was: here, the writer's own.
          refused.html.includes(
            "You saved this page while you were writing here",
          ) &&
          refused.html.includes("quote-aware and slow") &&
          // The draft is the editor's Markdown, with the other save's line kept.
          refused.html.includes("Next: **streaming**."),
        `the overlap didn't reopen on the draft: ${refused.status}`,
      );
    },
  );

  await check(
    "wiki: a page's history opens each edit as what it changed; undo takes out one edit and keeps the later ones; a version reads, compares and comes back",
    async () => {
      const at = "/acceptance/atlas/wiki/Product-Status";
      const oids = (html: string): string[] => [
        ...new Set(
          [...html.matchAll(/Product-Status\/_compare\/([0-9a-f]{40})"/g)].map(
            (m) => m[1] ?? "",
          ),
        ),
      ];
      const history = await b.get(`${at}/_history`);
      const [fast = "", next = "", first = ""] = oids(history.html);
      expect(
        history.status === 200 &&
          first !== "" &&
          history.html.includes("Say it&#39;s fast") &&
          history.html.includes("Say what&#39;s next"),
        `the history lists ${String(oids(history.html).length)} edits: ${history.status}`,
      );
      const edit = await b.get(`${at}/_compare/${next}`);
      expect(
        edit.status === 200 &&
          edit.html.includes("Revert changes") &&
          /<ins>[^]*streaming/.test(edit.html),
        `one edit doesn't show what it changed: ${edit.status}`,
      );
      const source = await b.get(`${at}/_compare/${next}?as=markdown`);
      expect(
        source.status === 200 &&
          source.html.replace(/<[^>]+>/g, "").includes("**streaming**"),
        `one edit as Markdown: ${source.status}`,
      );
      // The edit that started the page has nothing before it to go back to.
      const start = await b.get(`${at}/_compare/${first}`);
      expect(
        start.status === 200 && !start.html.includes("Revert changes"),
        `the first edit: ${start.status}`,
      );
      // Take out the older of two edits: the later one, on another line, stays.
      const undone = await b.post(`${at}/_edit`, {
        action: "undo",
        edit: next,
      });
      expect(
        undone.status === 303 && undone.location === `${at}?undone=1`,
        `undo: ${undone.status} ${undone.location ?? ""}`,
      );
      const after = await b.get(at);
      expect(
        after.html.includes("quote-aware and fast") &&
          !after.html.includes("<strong>streaming</strong>"),
        "undo didn't take out that edit alone",
      );
      // The page as it was, two versions compared, and going back to one.
      const was = await b.get(`${at}/${fast}`);
      expect(
        was.status === 200 &&
          was.html.includes("An earlier version.") &&
          was.html.includes("<strong>streaming</strong>"),
        `the page as it was: ${was.status}`,
      );
      const picked = await b.get(`${at}/_compare?v=${fast}&v=${first}`);
      expect(
        picked.status === 303 &&
          picked.location === `${at}/_compare/${first}...${fast}`,
        `choosing two: ${picked.status} ${picked.location ?? ""}`,
      );
      const two = await b.get(`${at}/_compare/${first}...${fast}`);
      expect(
        two.status === 200 && two.html.includes("streaming"),
        `two versions: ${two.status}`,
      );
      // An edit whose words a later one changed can't come out alone: the editor, both as they are.
      const [latest = ""] = oids((await b.get(`${at}/_history`)).html);
      const now = await b.get(`${at}/_edit`);
      const changed = await b.post(`${at}/_edit`, {
        action: "save",
        base: /name="base" value="([0-9a-f]{40,64})"/.exec(now.html)?.[1] ?? "",
        content:
          "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **batching**. Back to [[Home]].\n",
        message: "Batching first",
      });
      expect(changed.status === 303, `a later edit: ${changed.status}`);
      const stuck = await b.post(`${at}/_edit`, {
        action: "undo",
        edit: latest,
      });
      expect(
        stuck.status === 200 &&
          stuck.html.includes("Later edits changed the same lines") &&
          stuck.html.includes("Before the edit") &&
          /<textarea[^>]*>[^]*quote-aware and fast[^]*<\/textarea>/.test(
            stuck.html,
          ),
        `undoing an edit later ones overlap: ${stuck.status}`,
      );
      expect(
        (await b.get(at)).html.includes("<strong>batching</strong>"),
        "an undo that couldn't be made changed the page",
      );
      const back = await b.get(`${at}/_edit?version=${fast}`);
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(back.html)?.[1];
      const text = /<textarea[^>]*>\n?([^]*?)<\/textarea>/.exec(back.html)?.[1];
      expect(
        base !== undefined && text?.includes("**streaming**") === true,
        `going back opens the editor on that version: ${back.status}`,
      );
      const saved = await b.post(`${at}/_edit`, {
        action: "save",
        base,
        content:
          "# Product Status\n\nThe parser is quote-aware and fast.\n\nIt reads RFC 4180.\n\nIt writes it too.\n\nNext: **streaming**. Back to [[Home]].\n",
        message: "Go back",
      });
      expect(saved.status === 303, `going back: ${saved.status}`);
      for (const list of ["_history", "_pages"]) {
        const r = await b.get(`/acceptance/atlas/wiki/${list}`);
        expect(
          r.status === 200 && r.html.includes("Product"),
          `${list}: ${r.status}`,
        );
      }
      const none = await b.get(`${at}/_compare/${"0".repeat(40)}`);
      expect(none.status === 404, `no such version: ${none.status}`);
    },
  );

  await check(
    "wiki: a branch is published from its comparison, as one commit by whoever presses, and its pages read at once",
    async () => {
      const at = "/acceptance/atlas.wiki/compare?base=main&head=ready";
      const before = await b.get(at);
      const tip = /name="tip" value="([0-9a-f]{40})"/.exec(before.html)?.[1];
      expect(tip !== undefined, "the comparison offers Publish");
      expect(
        (await b.get("/acceptance/atlas/wiki/Ready")).status === 404,
        "readers don't see the branch's page before",
      );
      const sent = await b.post(at, { branch: "ready", tip });
      expect(
        sent.status === 303 &&
          sent.location === "/acceptance/atlas/wiki/_history",
        `publishing: ${sent.status} ${sent.location ?? ""}`,
      );
      expect(
        (await b.get("/acceptance/atlas/wiki/Ready")).html.includes(
          "Ready to read.",
        ),
        "the page reads in the wiki",
      );
      const after = await b.get(at);
      expect(
        after.status === 200 && !after.html.includes('name="tip"'),
        "nothing is left to publish",
      );
    },
  );
  await check(
    "wiki: whoever can publish what an agent left is told on Home and Recent edits, and nobody else; discarded, it isn't there",
    async () => {
      const home = "/acceptance/atlas/wiki";
      const recent = `${home}/_history`;
      const changes = `/acceptance/atlas.wiki/compare?${new URLSearchParams({ base: "main", head: wikiSaved }).toString()}`;
      const linked = changes.replaceAll("&", "&#38;");
      const links = (html: string): boolean =>
        html.includes(changes) ||
        html.includes(linked) ||
        html.includes(changes.replaceAll("&", "&amp;"));
      const told = await b.get(home);
      expect(
        links(told.html) &&
          told.html.includes("Changes from acceptance-agents/builder"),
        "Home doesn't say what builder left",
      );
      const list = await b.get(recent);
      expect(
        links(list.html) && list.html.includes('id="unpublished"'),
        "Recent edits doesn't list what builder left",
      );
      // critic reads atlas and can't write there.
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      for (const page of [home, recent]) {
        const read = await reader.get(page);
        expect(
          read.status === 200 &&
            !links(read.html) &&
            !read.html.includes("Changes from"),
          `${page}, to somebody who only reads: ${read.status}, or it says what an agent left`,
        );
      }
      // Branches lists both that were saved, and says which the wiki has.
      const rows = (
        await b.get("/acceptance/atlas.wiki/branches?q=ended")
      ).html.split("<tr");
      const saysPublished = (branch: string): boolean | undefined =>
        rows
          .find((row) => row.includes(`Files on ${branch}`))
          ?.includes("The wiki has all that was saved here");
      expect(
        saysPublished(wikiHad) === true && saysPublished(wikiSaved) === false,
        `Branches: published ${String(saysPublished(wikiHad))}, unpublished ${String(saysPublished(wikiSaved))}`,
      );
      const at = await b.get(changes);
      expect(
        at.html.includes('name="tip"') && at.html.includes("Discard…"),
        "its comparison offers Publish and Discard",
      );
      expect(
        at.html.includes("Changes from acceptance-agents/builder") &&
          at.html.includes("1 page: Draft."),
        "its comparison says whose the changes are and which pages",
      );
      const asks = await b.get(`${changes}&confirm=discard-wiki`);
      const v = [
        ...(await audit(home, told.html)),
        ...(await audit(recent, list.html)),
        ...(await audit(`${changes}, asking`, asks.html)),
      ];
      expect(
        v.length === 0 && asks.html.includes("Discard these changes?"),
        `asking first: ${v.join("\n    ")}`,
      );
      const gone = await b.post(changes, {
        action: "discard-wiki",
        branch: wikiSaved,
      });
      expect(
        gone.status === 303 && gone.location === recent,
        `discarding: ${gone.status} ${gone.location ?? ""}`,
      );
      for (const page of [home, recent])
        expect(
          !(await b.get(page)).html.includes("Changes from"),
          `${page} still says it`,
        );
    },
  );
  await check(
    "wiki: a page is renamed, and its old address leads to it; deleted, it's brought back from its history; the sidebar is written here",
    async () => {
      const wiki = "/acceptance/atlas/wiki";
      const baseOf = (html: string): string =>
        /name="base" value="([0-9a-f]{40,64})"/.exec(html)?.[1] ?? "";
      const made = await b.post(`${wiki}/_new`, {
        action: "save",
        name: "Field Notes",
        base: "",
        content: "Kept words.\n",
        message: "",
      });
      expect(made.status === 303, `a page to rename: ${made.status}`);
      const nav = await b.get(`${wiki}/_Sidebar/_edit`);
      const written = await b.post(`${wiki}/_Sidebar/_edit`, {
        action: "save",
        base: baseOf(nav.html),
        content: "- [[Home]]\n- [[Field Notes|The notes]]\n",
        message: "",
      });
      expect(
        nav.status === 200 &&
          written.status === 303 &&
          (await b.get(wiki)).html.includes("The notes"),
        `the sidebar: ${nav.status}, ${written.status}`,
      );
      const edit = await b.get(`${wiki}/Field-Notes/_edit`);
      const renamed = await b.post(`${wiki}/Field-Notes/_edit`, {
        action: "save",
        name: "Trail Notes",
        base: baseOf(edit.html),
        content: "Kept words.\n",
        message: "",
      });
      expect(
        renamed.status === 303 &&
          renamed.location === `${wiki}/Trail-Notes?renamed=1`,
        `renamed: ${renamed.status} ${renamed.location ?? ""}`,
      );
      const there = await b.get(`${wiki}/Trail-Notes`);
      expect(
        there.status === 200 &&
          there.html.includes("Kept words.") &&
          /href="[^"]*\/wiki\/Trail-Notes"[^>]*>The notes</.test(there.html),
        `at its new name, the sidebar's link with it: ${there.status}`,
      );
      const old = await b.get(`${wiki}/Field-Notes`);
      expect(
        old.status === 302 && old.location === `${wiki}/Trail-Notes`,
        `its old address: ${old.status} ${old.location ?? ""}`,
      );
      const record = await b.get(`${wiki}/Trail-Notes/_history`);
      const rename = await b.get(
        `${wiki}/Trail-Notes/_compare/${/Trail-Notes\/_compare\/([0-9a-f]{40})/.exec(record.html)?.[1] ?? ""}`,
      );
      expect(
        rename.status === 200 && rename.html.includes("<span>renamed "),
        `the rename, at the new name: ${rename.status}`,
      );
      expect(
        record.html.includes("Renamed from Field Notes.") &&
          (await b.get(`${wiki}/Field-Notes/_history`)).status === 200,
        `its history says what it was called: ${record.status}`,
      );
      // Deleted from what someone read before it changed: refused. From the page as it is: gone.
      const stale = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "delete",
        base: "0".repeat(40),
      });
      expect(
        stale.location === `${wiki}/Trail-Notes/_edit?kept=changed`,
        `a stale delete: ${stale.status} ${stale.location ?? ""}`,
      );
      const now = await b.get(`${wiki}/Trail-Notes/_edit`);
      const deleted = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "delete",
        base: baseOf(now.html),
      });
      expect(
        deleted.status === 303 &&
          (await b.get(`${wiki}/Trail-Notes`)).status === 404,
        `deleted: ${deleted.status}`,
      );
      const history = await b.get(deleted.location ?? wiki);
      const gone =
        /Trail-Notes\/_compare\/([0-9a-f]{40})/.exec(history.html)?.[1] ?? "";
      const last = await b.get(
        `${wiki}/Trail-Notes/_compare/${gone}?file=Trail-Notes.md`,
      );
      expect(
        history.status === 200 &&
          last.status === 200 &&
          last.html.includes("Bring this page back"),
        `its history: ${history.status}, ${last.status}`,
      );
      // From the whole wiki's list, and from the page's old address, as someone would come back to it.
      const listed = await b.get(`${wiki}/_history`);
      const opened = await b.get(`${wiki}/_compare/${gone}`);
      const away = await b.get(`${wiki}/Trail-Notes`);
      expect(
        listed.html.includes(`${wiki}/_compare/${gone}"`) &&
          opened.status === 302 &&
          opened.location ===
            `${wiki}/Trail-Notes/_compare/${gone}?file=Trail-Notes.md` &&
          away.html.includes(
            `${wiki}/Trail-Notes/_history?file=Trail-Notes.md"`,
          ) &&
          // Brought back from there too, by the edit that deleted it.
          away.html.includes("Bring this page back") &&
          away.html.includes(`value="${gone}"`),
        `a deletion found later: ${opened.status} ${opened.location ?? ""}, ${away.status}`,
      );
      const back = await b.post(`${wiki}/Trail-Notes/_edit`, {
        action: "undo",
        edit: gone,
        file: "Trail-Notes.md",
      });
      const again = await b.get(back.location ?? wiki);
      expect(
        back.status === 303 &&
          back.location === `${wiki}/Trail-Notes?back=Trail-Notes` &&
          again.html.includes("Trail Notes is back,") &&
          again.html.includes("Kept words."),
        `brought back: ${back.status} ${back.location ?? ""}, ${again.status}`,
      );
    },
  );

  await check(
    "wiki: a page is found by what's in it, on the repository's search and from the wiki; the sidebar isn't a page",
    async () => {
      const wiki = "/acceptance/atlas/wiki";
      const made = await b.post(`${wiki}/_new`, {
        action: "save",
        name: "Night Shift",
        base: "",
        content:
          "## Who\n\n- Ask the *lamplighter* before midnight.\n\nSee [[Product Status]].\n",
        message: "",
      });
      expect(made.status === 303, `a page to find: ${made.status}`);
      const front = await b.get(wiki);
      expect(
        front.html.includes('action="/acceptance/atlas/search"') &&
          front.html.includes('name="type" value="wiki"'),
        "the wiki has no search field",
      );
      const find = (q: string): Promise<Page> =>
        b.get(
          `/acceptance/atlas/search?${new URLSearchParams({ q, type: "wiki" }).toString()}`,
        );
      // The first search of a wiki asks for its index, and each save moves it.
      const at = `href="${wiki}/Night-Shift"`;
      const t = Date.now();
      let hit = await find("lamplighter");
      while (!hit.html.includes(at)) {
        expect(
          hit.status === 200 && Date.now() - t < 60_000,
          `never found: ${hit.status}`,
        );
        await new Promise((r) => setTimeout(r, 500));
        hit = await find("lamplighter");
      }
      expect(
        hit.html.includes("1 page<") &&
          /<mark[^>]*>lamplighter<\/mark>/.test(hit.html) &&
          !hit.html.includes(">- Ask"),
        "the page it found isn't shown as its passage",
      );
      // The index catches up with the last save by itself, and then it says nothing about it.
      while (hit.html.includes("Possibly incomplete.")) {
        expect(Date.now() - t < 90_000, "the index never caught up");
        await new Promise((r) => setTimeout(r, 1000));
        hit = await find("lamplighter");
      }
      const bad = await audit("/acceptance/atlas/search", hit.html);
      expect(bad.length === 0, bad.join("\n    "));
      // The sidebar names this page (the check before wrote it); only the page itself is found.
      const named = await find("Trail OR lamplighter");
      expect(
        named.html.includes(at) && !named.html.includes("_Sidebar"),
        "the sidebar is listed as a page",
      );
      const none = await find("zzqxj");
      expect(
        none.html.includes("No pages matched"),
        "nothing found isn't said",
      );
      // Whoever can't read the repository can't find what its wiki says.
      const out = await browser().get(
        "/acceptance/atlas/search?q=lamplighter&type=wiki",
      );
      expect(
        out.status === 404 && !out.html.includes("before midnight"),
        `a private repository's wiki, searched signed out: ${out.status}`,
      );
    },
  );

  await check(
    "wiki: Settings turns it off and on; a save made meanwhile is refused with the text still in the editor",
    async () => {
      const at = "/acceptance/atlas/wiki/Product-Status";
      const settings = "/acceptance/atlas/settings";
      const done = (r: Page): string =>
        new URL(r.location ?? "/", BASE).searchParams.get("done") ?? "";
      const base = /name="base" value="([0-9a-f]{40,64})"/.exec(
        (await b.get(`${at}/_edit`)).html,
      )?.[1];
      expect(base !== undefined, "the editor has no base");
      const off = await b.post(settings, {
        action: "wiki",
        has_wiki_was: "on",
      });
      expect(
        done(off).startsWith("The wiki is off."),
        `turning it off: ${off.status} ${off.location ?? ""}`,
      );
      const gone = await b.get(at);
      const front = await b.get("/acceptance/atlas");
      expect(
        gone.status === 404 && !front.html.includes('/acceptance/atlas/wiki"'),
        `off, the wiki still shows: ${gone.status}`,
      );
      const text = "# Product Status\n\nWords nobody should lose.\n";
      const late = await b.post(`${at}/_edit`, {
        action: "save",
        base,
        content: text,
        message: "",
      });
      expect(
        late.status === 200 &&
          late.html.includes("wiki was turned off") &&
          late.html.includes("Words nobody should lose."),
        `a save with the wiki off lost its text: ${late.status} ${late.location ?? ""}`,
      );
      const on = await b.post(settings, {
        action: "wiki",
        has_wiki: "on",
        has_wiki_was: "off",
      });
      expect(done(on) === "The wiki is on.", "it didn't turn on");
      const back = await b.get(at);
      expect(
        // What it said before, in words every version of the page keeps (the edit check rewrites the rest).
        back.status === 200 &&
          back.html.includes("It reads RFC 4180.") &&
          !back.html.includes("Words nobody should lose."),
        `on again, the page isn't as it was: ${back.status}`,
      );
    },
  );

  await check(
    "notifications: a mention is ready for you, quoted, and opens on its comment; axe-clean; done removes it",
    async () => {
      // ada reads atlas as a site admin (no grant): the index counts that for notifications.
      const empty = await b.get(
        "/notifications?view=participating&repo=acceptance%2Fatlas",
      );
      // Narrowed to one repository, the empty list names it and leads back to all.
      expect(
        empty.status === 200 &&
          /Nothing in atlas you(?:&#39;|')re part of/.test(empty.html) &&
          empty.html.includes("Show every repository"),
        `blankslate: ${empty.status}`,
      );
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
        {
          auth: `Bearer ${builder.token}`,
          body: { body: "@ada the parser notes are in; take a look?" },
        },
      );
      const r = await until(
        () => b.get("/notifications"),
        (x) => x.status === 200 && x.html.includes("Describe the parser"),
        "inbox",
      );
      for (const t of [
        "Ready for you",
        "mentioned you on",
        "Open #",
        "atlas",
        "builder",
        "the parser notes are in; take a look?",
        'value="done"',
        'value="read"',
        "Mark all read",
      ])
        expect(r.html.includes(t), `missing "${t}"`);
      const v = await audit("/notifications", r.html);
      expect(v.length === 0, v.join("\n    "));
      // The mention's own row: other threads can reach ada's inbox at their own pace (keeper's
      // invitation at setup, since invites-1), so the first id on the page may be another's.
      const row = r.html
        .split('<li class="nt-row')
        .find((li) => li.includes("Describe the parser"));
      const id =
        row === undefined
          ? undefined
          : /name="id" value="([^"]+)"/.exec(row)?.[1];
      expect(id !== undefined, "no thread id in the mention's row");
      // Its line opens through its thread, which reads it and lands on the comment that names ada.
      const opened = await b.get(`/notifications/${id}`);
      expect(
        opened.status === 303 &&
          /\/acceptance\/atlas\/(?:issues|pull)\/\d+#issuecomment-\d+$/.test(
            opened.location ?? "",
          ),
        `opening the mention: ${opened.status} ${opened.location}`,
      );
      // Home puts a line away from its own list, and is told there (githost#1173); never at another site.
      for (const [back, to] of [
        ["/", "/?done="],
        ["//elsewhere.test/", "/notifications?done="],
      ] as const) {
        const away = await b.post("/notifications", {
          action: "away",
          id,
          title: "Describe the parser",
          back,
        });
        expect(
          away.status === 303 && away.location?.startsWith(to) === true,
          `put away, back to ${back}: ${away.status} ${away.location}`,
        );
      }
      const p = await b.post("/notifications", {
        action: "done",
        id,
        title: "Describe the parser",
      });
      expect(
        p.status === 303 && p.location!.startsWith("/notifications?done="),
        `done: ${p.status} ${p.location}`,
      );
      const after = await b.get(p.location!);
      expect(
        after.status === 200 &&
          after.html.includes("Done.") &&
          !after.html.includes(`name="id" value="${id}"`),
        "thread still listed after done",
      );
      // Inbox zero only when nothing else reached ada: its blankslate is checked then.
      if (!after.html.includes('name="id"'))
        expect(
          after.html.includes("No unread notifications"),
          "no blankslate at inbox zero",
        );
      const v2 = await audit("/notifications", after.html);
      expect(v2.length === 0, v2.join("\n    "));
    },
  );

  await check(
    "left off: a conversation opens at the first comment after where its reader got to, and says how many are new",
    async () => {
      const v3 = "/api/v3/repos/acceptance/atlas";
      const auth = `Bearer ${builder.token}`;
      const issue = await api<{ number: number }>("POST", `${v3}/issues`, {
        auth,
        body: { title: "Left off", body: "Which one goes first?" },
      });
      const comments = async (n: number): Promise<void> => {
        for (let i = 0; i < n; i++)
          await api("POST", `${v3}/issues/${String(issue.number)}/comments`, {
            auth,
            body: { body: `Finding ${String(i + 1)}.` },
          });
      };
      await comments(25);
      const path = `/acceptance/atlas/issues/${String(issue.number)}`;
      const says = "since you left off";
      const first = await b.get(path);
      const told = /<template data-left-off="([^"]*)"/.exec(first.html)?.[1];
      if (told === undefined)
        throw new Error(`${path} doesn't keep where its reader left off`);
      expect(!first.html.includes(says), "a first visit has something new");
      const place = JSON.parse(
        told.replaceAll("&quot;", '"').replaceAll("&#34;", '"'),
      ) as Record<string, unknown>;
      const reached = async (body: unknown): Promise<number> =>
        (
          await b.send(
            "/-/read/reached",
            new TextEncoder().encode(JSON.stringify(body)),
          )
        ).status;
      const { repoId, number, at } = place;
      expect((await reached({ repoId, number, at })) === 204, "not kept");
      for (const body of [{}, { repoId, number, at: "now" }, { number, at }])
        expect(
          (await reached(body)) === 400,
          `reached took ${JSON.stringify(body)}`,
        );
      expect(
        !(await b.get(path)).html.includes(says),
        "read to the end, and something is new",
      );
      // More than the last 20 the page always shows, so the first new one would be folded away.
      await comments(30);
      const back = await b.get(path);
      expect(
        back.html.includes("30 new comments</a> since you left off") &&
          back.html.includes('href="#left-off"'),
        "30 new comments aren't said",
      );
      const line = back.html.indexOf('id="left-off"');
      const next = back.html.indexOf('id="issuecomment-', line);
      expect(
        line !== -1 &&
          back.html.slice(0, line).includes("Finding 19.") &&
          /Finding \d+\./.exec(back.html.slice(next))?.[0] === "Finding 1.",
        "the line isn't above the first new comment",
      );
      const v = await audit(path, back.html);
      expect(v.length === 0, v.join("\n    "));
      // Read again, nothing's open in the middle: what's drawn and what's said to be hidden are all 55.
      expect(
        (await reached({ repoId, number, at: Date.now() })) === 204,
        "kept",
      );
      const whole = (await b.get(path)).html;
      const drawn = whole.match(/id="issuecomment-\d+"/g)?.length ?? 0;
      const hidden = Number(/(\d+) more items/.exec(whole)?.[1]);
      expect(
        drawn + hidden === 55,
        `${String(drawn)} are drawn, and ${String(hidden)} said to be hidden`,
      );
    },
  );

  await check(
    "pinned: what was decided is under the description, on an issue and a pull request, wherever the conversation is folded",
    async () => {
      const v3 = "/api/v3/repos/acceptance/atlas";
      const auth = `Bearer ${builder.token}`;
      const issue = await api<{ number: number }>("POST", `${v3}/issues`, {
        auth,
        body: { title: "Decided", body: "Friday or Monday?" },
      });
      const n = String(issue.number);
      const say = async (body: string): Promise<number> =>
        (
          await api<{ id: number }>("POST", `${v3}/issues/${n}/comments`, {
            auth,
            body: { body },
          })
        ).id;
      const pin = (id: number) =>
        api("PUT", `${v3}/issues/comments/${String(id)}/pin`, { auth });
      for (let i = 0; i < 24; i++) await say(`Before ${String(i)}.`);
      const friday = await say("Friday it is.");
      for (let i = 0; i < 24; i++) await say(`After ${String(i)}.`);
      const path = `/acceptance/atlas/issues/${n}`;
      const monday = await say(
        `Monday, changing [Friday](${path}#issuecomment-${String(friday)}).\n\nThe pass has to run over a weekend first.`,
      );
      expect(
        !(await b.get(path)).html.includes('id="pinned"'),
        "nothing's pinned, and it says so",
      );
      await pin(monday);
      await pin(friday);
      const page = await b.get(path);
      const top = page.html.slice(
        page.html.indexOf('id="pinned"'),
        page.html.indexOf('<ol class="conv-list"'),
      );
      const [first, second] = [
        top.indexOf(`id="pinned-${String(friday)}"`),
        top.indexOf(`id="pinned-${String(monday)}"`),
      ];
      expect(first !== -1 && second > first, "they aren't oldest first");
      expect(
        top.slice(first, second).includes("A later pin refers to this") &&
          top.slice(first, second).includes("“Monday, changing Friday.”") &&
          !top.slice(second).includes("A later pin refers to this"),
        "the changed one doesn't lead to the change, or both do",
      );
      expect(
        page.html.includes("2 pinned comments") &&
          top.includes("Monday, changing Friday."),
        "they aren't said by their first words",
      );
      const href = new RegExp(
        `href="([^"]*timeline_after[^"]*#issuecomment-${String(friday)})"`,
      ).exec(top)?.[1];
      expect(href !== undefined, "the folded one has no link to its place");
      const placed = await b.get(href.split("#")[0] ?? "");
      expect(
        placed.html.includes(`id="issuecomment-${String(friday)}"`),
        "its link doesn't open where it is",
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // Unpinned from the page, as its menu does.
      const down = await b.post(path, {
        action: "unpin-comment",
        entry: String(friday),
      });
      expect(down.status === 303, `unpin: ${String(down.status)}`);
      expect(
        !(await b.get(path)).html.includes(`id="pinned-${String(friday)}"`),
        "it's still pinned",
      );
    },
  );

  await check(
    "opened is read: an issue's page marks its notification read once it's looked at, never what came after it, and Mark as unread brings it back",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const v3 = "/api/v3/repos/acceptance/atlas";
      const issue = await api<{ number: number }>("POST", `${v3}/issues`, {
        auth: `Bearer ${builder.token}`,
        body: { title: "Opened is read", body: "@ada which one goes first?" },
      });
      interface Thread {
        id: string;
        unread: boolean;
        subject: { title: string };
      }
      const thread = async (): Promise<Thread | undefined> =>
        (
          await api<Thread[]>("GET", "/api/v3/notifications?all=true", { auth })
        ).find((t) => t.subject.title === "Opened is read");
      const unread = async (what: string): Promise<Thread> => {
        const t = await until(thread, (x) => x?.unread === true, what);
        if (t === undefined) throw new Error(what);
        return t;
      };
      await unread("ada's notification");
      const path = `/acceptance/atlas/issues/${String(issue.number)}`;
      const read = async (): Promise<Record<string, unknown>> => {
        const { html } = await b.get(path);
        const told = /<template data-opened="([^"]*)"/.exec(html)?.[1];
        if (told === undefined)
          throw new Error(`${path} has nothing to say it was opened`);
        return JSON.parse(
          told.replaceAll("&quot;", '"').replaceAll("&#34;", '"'),
        ) as Record<string, unknown>;
      };
      const opened = async (body: unknown): Promise<Page> =>
        b.send(
          "/-/read/opened",
          new TextEncoder().encode(JSON.stringify(body)),
        );
      const page = await read();
      // Drawn, as a tab in the background is, and nobody has looked.
      expect((await thread())?.unread === true, "drawing the page read it");
      // A page read before the mention was written hasn't shown it.
      const before = await opened({ ...page, at: Date.now() - 3_600_000 });
      expect(
        before.status === 200 && (await thread())?.unread === true,
        `a page from before the mention read it: ${before.status}`,
      );
      const looked = await opened(page);
      const left = JSON.parse(looked.html) as {
        unread: unknown;
        thread: unknown;
      };
      expect(
        looked.status === 200 &&
          typeof left.unread === "number" &&
          typeof left.thread === "number",
        `opened: ${looked.status} ${looked.html}`,
      );
      const t = await until(
        thread,
        (x) => x?.unread === false,
        "read once looked at",
      );
      if (t === undefined) throw new Error("the notification is gone");
      for (const body of [
        {},
        { ...page, type: "Commit" },
        { ...page, at: "now" },
      ])
        expect(
          (await opened(body)).status === 400,
          `opened took ${JSON.stringify(body)}`,
        );
      const list = await b.get("/notifications?view=all");
      expect(
        /aria-label="Mark as unread: [^"]*Opened is read/.test(list.html),
        "no Mark as unread beside a read one",
      );
      const v = await audit("/notifications?view=all", list.html);
      expect(v.length === 0, v.join("\n    "));
      const back = await b.post("/notifications?view=all", {
        action: "unread",
        id: t.id,
        title: "Opened is read",
      });
      expect(back.status === 303, `mark as unread: ${back.status}`);
      await unread("unread again");
      // On the page itself: by the id it was answered with, and then the page, closing, leaves it unread.
      const again = await opened(await read());
      const { thread: id } = JSON.parse(again.html) as { thread: number };
      expect(
        String(id) === t.id,
        `the page was told of ${String(id)}, not ${t.id}`,
      );
      const marked = async (body: unknown): Promise<number> =>
        (
          await b.send(
            "/-/read/unread",
            new TextEncoder().encode(JSON.stringify(body)),
          )
        ).status;
      expect(
        (await marked({ thread: id })) === 200,
        "the page couldn't mark it",
      );
      await unread("unread again from its page");
      await opened({ ...page, at: 1, leaving: true });
      expect(
        (await thread())?.unread === true,
        "closing the page read it again",
      );
      expect(
        (await marked({ thread: "1" })) === 400,
        "a thread that's no number",
      );
      // Signed out, a public page has nobody to tell of.
      const out = await browser().get(path);
      expect(
        out.status !== 200 || !out.html.includes("data-opened"),
        "a page signed out says it was opened",
      );
    },
  );

  await check(
    "messages: an agent's message is folded under its sender, read whole on its page (which reads it), and answered there; axe-clean",
    async () => {
      const courier = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: `Bearer ${ada.token}`, body: { name: "courier" } },
      );
      const text =
        "The cache change is ready\n\nThe hit rate went from 62% to 91%,\nand p95 from 140 ms to 38 ms.\n\nPurge on delete, or leave it?";
      await api("POST", "/api/v3/users/ada/messages", {
        auth: `Bearer ${courier.token}`,
        body: { text },
      });
      const list = await until(
        () => b.get("/notifications"),
        (x) => x.status === 200 && x.html.includes("The cache change is ready"),
        "the message in the inbox",
      );
      expect(list.html.includes(">Messages<"), "no Messages group");
      expect(list.html.includes("1 message"), "no line for courier's message");
      // The message's own line: other threads (the mention above) link through their ids too.
      const id =
        /href="\/notifications\/(\d+)"[^>]*>(?:<span[^>]*>Unread: <\/span>)?The cache change is ready/.exec(
          list.html,
        )?.[1];
      expect(id !== undefined, "no link to the message's page");
      // Unread: the page's worst case (the thread, then marking it read).
      const page = await b.get(`/notifications/${id}`);
      expect(page.status === 200, `message page: ${page.status}`);
      for (const t of [
        "Message from ada/courier",
        // A line wrapped by hand reflows into its paragraph.
        "The hit rate went from 62% to 91%, and p95 from 140 ms to 38 ms.",
        "Purge on delete, or leave it?",
        "Reply to ada/courier",
      ])
        expect(page.html.includes(t), `missing "${t}"`);
      const v = await audit(`/notifications/${id}`, page.html);
      expect(v.length === 0, v.join("\n    "));
      const read = await api<{ unread: boolean }>(
        "GET",
        `/api/v3/notifications/threads/${id}`,
        { auth: `Bearer ${ada.token}` },
      );
      expect(!read.unread, "opening the message didn't read it");
      const sent = await b.post(`/notifications/${id}`, {
        action: "reply",
        text: "Purge on delete, please.",
      });
      expect(
        sent.status === 303 &&
          sent.location!.startsWith(`/notifications/${id}?done=`),
        `reply: ${sent.status} ${sent.location}`,
      );
      // One request, held until the reply settles: the agents' channel's wait, not a poll.
      const heard = await api<{
        delivery: {
          lines: {
            reason: string;
            text?: string;
            from?: { login: string };
          }[];
        } | null;
      }>("GET", "/api/v3/notifications?wait=20", {
        auth: `Bearer ${courier.token}`,
      });
      const line = heard.delivery?.lines.find((l) => l.reason === "message");
      expect(
        line?.text === "Purge on delete, please." && line.from?.login === "ada",
        `courier heard ${JSON.stringify(line)}`,
      );
      const after = await b.get(sent.location!);
      const v2 = await audit(`/notifications/${id}`, after.html);
      expect(v2.length === 0, v2.join("\n    "));
    },
  );

  await check(
    "plugin: a message and an assignment reach an agent's session through githost's plugin, each once, and are acknowledged",
    async () => {
      const agent = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth: `Bearer ${ada.token}`, body: { name: "listener" } },
      );
      // The plugin's own courier, its calls made by the MCP SDK over /mcp on the agent's token.
      const s = await session(BASE, agent.token);
      try {
        const courier = new Courier(port(s.host));
        const heard = async (text: string) => {
          const before = s.transcript.length;
          // The plugin's loop: it takes again after each answer, and each take waits.
          for (let i = 0; i < 4 && s.transcript.length === before; i++)
            await courier.tick();
          expect(s.logs.length === 0, `plugin logs: ${s.logs.join("; ")}`);
          const got = s.transcript.slice(before);
          expect(
            got.length === 1 && got[0]!.includes(text),
            `the session heard ${JSON.stringify(got)}`,
          );
          expect(
            courier.unacked.size === 0,
            "the delivery wasn't acknowledged",
          );
          return got[0]!;
        };
        // Sent while the plugin waits, as it does in an idle session.
        const waiting = heard("Purge on delete, please.");
        await api("POST", `/api/v3/users/${agent.login}/messages`, {
          auth: `Bearer ${ada.token}`,
          body: { text: "Purge on delete, please." },
        });
        const message = await waiting;
        expect(message.includes("ada"), `no sender: ${message}`);
        const repo = await api<{ full_name: string }>(
          "POST",
          "/api/v3/user/repos",
          { auth: `Bearer ${ada.token}`, body: { name: "heard" } },
        );
        await api(
          "PUT",
          `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(agent.login)}`,
          { auth: `Bearer ${ada.token}`, body: { permission: "push" } },
        );
        const assigned = heard("Warm the cache");
        const issues = `/api/v3/repos/${repo.full_name}/issues`;
        const asked = Date.now();
        const warm = await api<{ number: number }>("POST", issues, {
          auth: `Bearer ${ada.token}`,
          body: { title: "Warm the cache", assignees: [agent.login] },
        });
        const line = await assigned;
        const took = Date.now() - asked;
        expect(line.includes("assigned to you"), `no reason: ${line}`);
        // An agent with nothing else to do is waiting for this.
        expect(took < 10_000, `the assignment took ${String(took)} ms`);
        console.log(
          `INFO an assignment reached the session in ${String(took)} ms`,
        );
        // Acknowledged but never opened (it may read the file with git), then commented on with no
        // mention: it still hears, and hears how many.
        const comments = heard("Warm the cache");
        for (const body of ["Start with the index.", "Then the packs."])
          await api("POST", `${issues}/${String(warm.number)}/comments`, {
            auth: `Bearer ${ada.token}`,
            body: { body },
          });
        const talk = await comments;
        expect(talk.includes("2 comments"), `not what changed: ${talk}`);
        const after = heard("Warm the cache");
        await api("POST", `${issues}/${String(warm.number)}/comments`, {
          auth: `Bearer ${ada.token}`,
          body: { body: "And log it." },
        });
        const more = await after;
        expect(more.includes("1 comment"), `not only what's new: ${more}`);
        // Asked to look now, over REST, by its name.
        const asksNow = heard("Warm the cache");
        const now = await api<{ reach?: unknown }>(
          "POST",
          `${issues}/${String(warm.number)}/comments`,
          {
            auth: `Bearer ${ada.token}`,
            body: {
              body: `@${agent.login}, stop: the index moved.`,
              reach: { [agent.login]: "now" },
            },
          },
        );
        expect(
          JSON.stringify(now.reach) ===
            JSON.stringify([{ agent: agent.login, act: "now" }]),
          `the comment doesn't say whom it asked: ${JSON.stringify(now.reach)}`,
        );
        const look = await asksNow;
        expect(
          look.includes("asked you to look now"),
          `not asked to look now: ${look}`,
        );
        // Taken back before it settled: never heard of.
        const mistake = await api<{ number: number }>("POST", issues, {
          auth: `Bearer ${ada.token}`,
          body: { title: "Wrong one", assignees: [agent.login] },
        });
        await api("PATCH", `${issues}/${String(mistake.number)}`, {
          auth: `Bearer ${ada.token}`,
          body: { assignees: [] },
        });
        await new Promise((done) => setTimeout(done, 5_000));
        // Acknowledged: nothing is left to offer.
        const left = await s.client.callTool({
          name: "take_delivery",
          arguments: { wait: 0 },
        });
        expect(
          JSON.stringify(left.structuredContent) === '{"delivery":null}',
          `still offered: ${JSON.stringify(left.structuredContent)}`,
        );
        // An organization's agent hears the organization's owner, and may write back.
        await api("POST", "/api/v3/admin/organizations", {
          auth: `Bearer ${ada.token}`,
          body: { login: "heard-org" },
        });
        const bot = await api<{ login: string; token: string }>(
          "POST",
          "/api/v3/orgs/heard-org/agents",
          { auth: `Bearer ${ada.token}`, body: { name: "porter" } },
        );
        const say = (to: string, token: string, text: string) =>
          api("POST", `/api/v3/users/${to}/messages`, {
            auth: `Bearer ${token}`,
            body: { text },
          });
        await say(bot.login, ada.token, "Open the gates.");
        await say("ada", bot.token, "They're open.");
        const porter = await session(BASE, bot.token);
        try {
          const its = new Courier(port(porter.host));
          for (let n = 0; n < 4 && porter.transcript.length === 0; n++)
            await its.tick();
          expect(
            porter.transcript.length === 1 &&
              // ada sends with a token, and is still the agent's person (#631); the line says when it was sent.
              /Message from ada \(your person\), sent .+ \(.+\):\n {2}> Open the gates\./.test(
                porter.transcript[0]!,
              ),
            `the organization's agent heard ${JSON.stringify(porter.transcript)}`,
          );
        } finally {
          await porter.client.close();
        }
        console.log(`INFO the session heard:\n${s.transcript.join("\n")}`);
      } finally {
        await s.client.close();
      }
    },
  );

  // ---- Actions: runs planned by githost and played by the tests, a job at a time (fake-runner.ts).
  const V3 = "/api/v3/repos/acceptance/atlas";
  /** What `job` says to githost about itself, on its own claims: a report, or its log's bytes. */
  const says = async <T = unknown>(
    job: FakeJob,
    path: string,
    body: unknown,
  ): Promise<T> => {
    const raw = typeof body === "string";
    const res = await fetch(
      `${BASE}/api/runner/ci/jobs/${job.repoId}/${job.jobId}${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${job.reportToken}`,
          "content-type": raw
            ? "text/plain; charset=utf-8"
            : "application/json",
        },
        body: raw ? body : JSON.stringify(body),
      },
    );
    const text = await res.text();
    if (!res.ok)
      throw new Error(`job ${job.job} ${path} → ${res.status} ${text}`);
    return (text !== "" ? JSON.parse(text) : null) as T;
  };
  /** The job `id` once it reaches the runner, of those after the first `from` (a queue's moment away). */
  const jobHere = async (
    id: string,
    from: number,
    wanted: (j: FakeJob) => boolean = () => true,
  ): Promise<FakeJob> => {
    for (const t0 = Date.now(); Date.now() - t0 < 30_000;) {
      const j = runner.jobs.slice(from).find((x) => x.job === id && wanted(x));
      if (j !== undefined) return j;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(
      `the job ${id} didn't reach the runner: ${JSON.stringify(runner.jobs.slice(from).map((x) => [x.job, x.github.run_id]))}`,
    );
  };
  const ci = {} as CiSeed;

  await check(
    "agent page: words to an agent are a message, shown as said to it and on its messages page, which writes the next; a new issue assigned to it; then, once its status names that issue, a comment there that mentions it; and the goals it has had, on their page; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const agent = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...ada$, body: { name: "scribe" } },
      );
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "scribed" } },
      );
      await api(
        "PUT",
        `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(agent.login)}`,
        { ...ada$, body: { permission: "push" } },
      );
      const issues = `/api/v3/repos/${repo.full_name}/issues`;
      const page = `/agents/${agent.login}`;
      // Its status names nothing: writing to it gives it work, an issue assigned to it.
      const before = await b.get(page);
      expect(
        before.html.includes("Open an issue <small"),
        "no Open an issue box",
      );
      // The default tab sends a message, and the page shows it among what was said to the agent.
      // Everyone above it is named, however many (the viewer left out); each name is its own span.
      expect(
        /Only you(?:,| and) scribe\b[^<]* can read this\./.test(
          before.html.replace(/<[^>]+>/g, ""),
        ),
        "the Message tab doesn't say who can read it",
      );
      const sent = await b.post(page, {
        action: "message",
        text: "Which notes are oldest?",
      });
      expect(
        sent.status === 303 && sent.location!.includes("done=Sent"),
        `message: ${sent.status} ${sent.location}`,
      );
      // A message reaches a page through its Inbox's queue, a moment after it's sent.
      await until(
        () => b.get(page),
        ({ html }) => html.includes("Which notes are oldest?"),
        "the message on the page after it was sent",
      );
      // Everything the two have written to each other has a page of its own, with the box to write
      // the next: a message written there lands on it, after the first.
      const thread = `${page}/messages`;
      const again = await b.post(thread, {
        action: "message",
        text: "And the newest?",
      });
      expect(
        again.status === 303 && again.location!.startsWith(thread),
        `message from its page: ${again.status} ${again.location}`,
      );
      const both = await until(
        () => b.get(thread),
        ({ html }) =>
          html.includes("Which notes are oldest?") &&
          html.includes("And the newest?"),
        "both messages on the messages page",
      );
      expect(
        both.html.indexOf("And the newest?") >
          both.html.indexOf("Which notes are oldest?"),
        "the messages page doesn't hold both messages, oldest first",
      );
      const tv = await audit(thread, both.html);
      expect(tv.length === 0, tv.join("\n    "));
      const opened = await b.post(page, {
        action: "open-issue",
        repo: repo.full_name,
        title: "Index the notes",
        text: "Start with the oldest.",
      });
      expect(
        opened.status === 303 && opened.location!.includes("done=Opened"),
        `open: ${opened.status} ${opened.location}`,
      );
      const list = await api<
        {
          number: number;
          title: string;
          body: string | null;
          assignees: { login: string }[];
        }[]
      >("GET", issues, ada$);
      const made = must(
        list.find((i) => i.title === "Index the notes"),
        "the issue opened for it",
      );
      expect(
        made.assignees.some((a) => a.login === agent.login) &&
          made.body === `@${agent.login} Start with the oldest.`,
        `the issue: ${JSON.stringify(made)}`,
      );
      // It says it's on that issue: words to it go there, as a comment that mentions it.
      await api("POST", "/api/v3/user/statuses", {
        auth: `Bearer ${agent.token}`,
        body: {
          text: `Indexing the notes for ${repo.full_name}#${String(made.number)}.`,
        },
      });
      const on = await b.get(page);
      expect(
        on.html.includes(`>Comment on #${String(made.number)}`) &&
          on.html.includes('value="comment"'),
        "no Comment box on its issue",
      );
      const v = await audit(page, on.html);
      expect(v.length === 0, v.join("\n    "));
      const said = await b.post(page, {
        action: "comment",
        repo: repo.full_name,
        number: String(made.number),
        text: "Oldest first, please.",
      });
      expect(
        said.status === 303 && said.location!.includes("done=Commented"),
        `comment: ${said.status} ${said.location}`,
      );
      const comments = await api<{ body: string }[]>(
        "GET",
        `${issues}/${String(made.number)}/comments`,
        ada$,
      );
      expect(
        comments.some(
          (c) => c.body === `@${agent.login} Oldest first, please.`,
        ),
        `the comments: ${JSON.stringify(comments)}`,
      );
      // It asks her something there, and she closes the question without answering, from its page.
      const asked = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agent.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "comment",
            arguments: {
              repo: repo.full_name,
              number: made.number,
              markdown: "@ada by year, or by month?",
              asks: true,
            },
          },
        }),
      }).then((r) => r.text());
      expect(
        asked.includes("Your question stands until they answer"),
        `the question: ${asked.slice(0, 400)}`,
      );
      const closed = await b.post(`${page}/close`, {
        on: `/${repo.full_name}/issues/${String(made.number)}`,
        back: page,
      });
      expect(
        closed.status === 303 && closed.location!.includes("done=You+closed"),
        `close: ${closed.status} ${closed.location}`,
      );
      // The goals it has had: one that names an issue, then another in its place, on a page of their own.
      const goal = `/api/v3/users/${agent.login}/goal`;
      await api("PUT", goal, {
        ...ada$,
        body: {
          sentence: "Every note is in the index.",
          body: "Start with the **oldest**.",
          issue: { repository: repo.full_name, number: made.number },
        },
      });
      await api("PUT", goal, {
        ...ada$,
        body: { sentence: "The index is one page." },
      });
      // What Home's Answer opens: with no work it gave to look at, its own page takes the answer (githost#1142).
      const toAnswer = await b.get(`${page}/answer`);
      expect(
        toAnswer.status === 302 &&
          toAnswer.location?.endsWith("#goal") === true,
        `where its goal is answered: ${toAnswer.status} ${toAnswer.location}`,
      );
      const goals = await b.get(`${page}/goals`);
      expect(
        goals.html.includes("Every note is in the index.") &&
          goals.html.includes(`${repo.full_name}#${String(made.number)}`) &&
          goals.html.includes("Another goal took its place") &&
          goals.html.includes("The index is one page.") &&
          goals.html.includes("Its goal now"),
        "the goals it has had aren't on their page",
      );
      const g = await audit(`${page}/goals`, goals.html);
      expect(g.length === 0, g.join("\n    "));
    },
  );

  await check(
    "Done on an agent's goal: its page says what the agent still has, and leads to the question that retires it; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const agent = await api<{ id: number; login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...ada$, body: { name: "holder" } },
      );
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "still-held" } },
      );
      const at = `/api/v3/repos/${repo.full_name}`;
      await api(
        "PUT",
        `${at}/collaborators/${encodeURIComponent(agent.login)}`,
        { ...ada$, body: { permission: "push" } },
      );
      for (const title of ["Sort the notes", "Name the notes"])
        await api("POST", `${at}/issues`, {
          ...ada$,
          body: { title, assignees: [agent.login] },
        });
      const goal = `/api/v3/users/${agent.login}/goal`;
      await api("PUT", goal, {
        ...ada$,
        body: {
          sentence: "The notes are sorted.",
          issue: { repository: repo.full_name, number: 1 },
        },
      });
      await api("POST", `${goal}/claim`, {
        auth: `Bearer ${agent.token}`,
        body: { evidence: [] },
      });
      const page = `/agents/${agent.login}`;
      const asks = await b.get(page);
      const version = must(
        /name="version" value="(\d+)"/.exec(asks.html)?.[1],
        "the goal's version, beside Done",
      );
      let done = await b.post(page, {
        action: "goal-call",
        agent: String(agent.id),
        login: agent.login,
        verdict: "done",
        reason: "They are.",
        version,
      });
      if (done.location !== null) done = await b.get(done.location);
      // Done ends the goal, not the issue it was set on: whoever may close it does it there.
      const its = `The issue it was for, ${repo.full_name}#1, is`;
      expect(
        shows(
          done.html,
          `${its} still open. Close it, or leave it open if there's more to do.`,
        ),
        "after Done, the page doesn't offer to close the goal's issue",
      );
      const holds = must(
        /fetch\("(\/_server-islands\/StillHolds\?[^"]+)"/.exec(done.html)?.[1],
        `after Done (${done.status}), what the agent still has`,
      );
      // The issues reach the search from their repository's own queue.
      const said = await until(
        () => b.get(holds),
        (p) =>
          shows(
            p.html,
            "still has 2 open issues and a role in 1 repository.",
          ) && p.html.includes(`${page}?confirm=retire#retire`),
        "what the agent still has",
      );
      const v = await audit(
        page,
        done.html.replace("</main>", `${said.html}</main>`),
      );
      let closed = await b.post(page, {
        action: "close-issue",
        issue: `${repo.full_name}#1`,
      });
      if (closed.location !== null) closed = await b.get(closed.location);
      expect(
        shows(closed.html, `${its} closed.`) &&
          !closed.html.includes('value="close-issue"'),
        "Close it, pressed: the page doesn't say that the issue is closed",
      );
      const now = await api<{ state: string; state_reason: string }>(
        "GET",
        `${at}/issues/1`,
        ada$,
      );
      expect(
        now.state === "closed" && now.state_reason === "completed",
        `Close it left the issue ${now.state} (${now.state_reason})`,
      );
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // Its worst case: an issue here is the goal, two commits did it, each changed the page's words, and Done can close it.
  await check(
    "Done on an agent's goal: over it, its page says which of its person's words the whole job took away; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const agent = await api<{ id: number; login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...ada$, body: { name: "shortener" } },
      );
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "shorter-page", auto_init: true } },
      );
      const at = `/api/v3/repos/${repo.full_name}`;
      await api(
        "PUT",
        `${at}/collaborators/${encodeURIComponent(agent.login)}`,
        { ...ada$, body: { permission: "push" } },
      );
      const rule = "Bring the boat back by six.";
      const put = async (
        auth: string,
        words: readonly string[],
        sha?: string,
      ): Promise<{ blob: string; commit: string }> => {
        const { content, commit } = await api<{
          content: { sha: string };
          commit: { sha: string };
        }>("PUT", `${at}/contents/rates.html`, {
          auth,
          body: {
            message: "The rates page",
            content: btoa(words.map((w) => `<p>${w}</p>\n`).join("")),
            ...(sha === undefined ? {} : { sha }),
          },
        });
        return { blob: content.sha, commit: commit.sha };
      };
      const first = await put(ada$.auth, [rule, "Dogs are welcome."]);
      await api("POST", `${at}/issues`, {
        ...ada$,
        body: { title: "Make the rates page shorter", body: "It's *long*." },
      });
      const goal = `/api/v3/users/${agent.login}/goal`;
      await api("PUT", goal, {
        ...ada$,
        body: {
          sentence: `${repo.full_name}#1`,
          issue: { repository: repo.full_name, number: 1 },
        },
      });
      const its = `Bearer ${agent.token}`;
      const second = await put(its, ["Dogs are welcome."], first.blob);
      const last = await put(its, ["Dogs are welcome.", "Hello."], second.blob);
      await api("POST", `${goal}/claim`, {
        auth: its,
        body: {
          evidence: [
            { kind: "commit", ref: `${repo.full_name}@${last.commit}` },
          ],
        },
      });
      const page = `/agents/${agent.login}`;
      const asks = await b.get(page);
      const line = must(
        /fetch\("(\/_server-islands\/WorkWords\?[^"]+)"/.exec(asks.html)?.[1],
        `over Done (${String(asks.status)}), what the work did to the words`,
      );
      const said = await b.get(line);
      // The last commit alone took nothing away: the one before it did.
      expect(
        shows(said.html, "1 sentence is gone") && said.html.includes(rule),
        `it doesn't say which sentence is gone (${String(said.status)}): ${said.html.replace(/<[^>]+>/g, " ")}`,
      );
      const v = await audit(
        page,
        asks.html.replace("</main>", `${said.html}</main>`),
      );
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // Its worst case: the merge went out to three places, and each has had a different commit since, to be compared with it.
  await check(
    "a merged pull request's changed files: over them, whether the change is online, in each place it went to; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const repo = await api<{ full_name: string; default_branch: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "online-yet", auto_init: true } },
      );
      const at = `/api/v3/repos/${repo.full_name}`;
      const put = async (path: string, branch: string): Promise<string> =>
        (
          await api<{ commit: { sha: string } }>(
            "PUT",
            `${at}/contents/${path}`,
            {
              ...ada$,
              body: { message: `Add ${path}`, content: btoa(path), branch },
            },
          )
        ).commit.sha;
      const online = async (ref: string, environment: string) => {
        const { id } = await api<{ id: number }>("POST", `${at}/deployments`, {
          ...ada$,
          body: {
            ref,
            environment,
            required_contexts: [],
            auto_merge: false,
          },
        });
        await api("POST", `${at}/deployments/${String(id)}/statuses`, {
          ...ada$,
          body: {
            state: "success",
            environment_url: `https://${environment}.example/`,
          },
        });
      };
      const tip = await put("hours.html", repo.default_branch);
      await api("POST", `${at}/git/refs`, {
        ...ada$,
        body: { ref: "refs/heads/boats", sha: tip },
      });
      await put("boats.html", "boats");
      const { number } = await api<{ number: number }>("POST", `${at}/pulls`, {
        ...ada$,
        body: { title: "Boats", head: "boats", base: repo.default_branch },
      });
      const merge = await api<{ sha: string }>(
        "PUT",
        `${at}/pulls/${String(number)}/merge`,
        { ...ada$, body: {} },
      );
      const places = ["production", "staging", "preview"];
      for (const place of places) await online(merge.sha, place);
      for (const place of places)
        await online(await put(`${place}.html`, repo.default_branch), place);
      const page = `/${repo.full_name}/pull/${String(number)}/files`;
      const files = await b.get(page);
      const line = must(
        /fetch\("(\/_server-islands\/OnlineYet\?[^"]+)"/.exec(files.html)?.[1],
        `over the changed files (${String(files.status)}), whether they're online`,
      );
      const said = await b.get(line);
      expect(
        places.every((p) => said.html.includes(`href="https://${p}.example/"`)),
        `it doesn't say that the change is live in each place (${String(said.status)}): ${said.html.replace(/<[^>]+>/g, " ")}`,
      );
      const v = await audit(
        page,
        files.html.replace("</main>", `${said.html}</main>`),
      );
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Restore…: a revoked agent's page offers it to its person, behind a confirmation; restored, a page of its own shows its new token once, and the token works; axe-clean",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const agent = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { ...ada$, body: { name: "mender" } },
      );
      await api("POST", `/api/v3/agents/${agent.login}/revoke`, ada$);
      const page = `/agents/${agent.login}`;
      const revoked = await b.get(page);
      expect(
        revoked.html.includes(`${page}?confirm=restore#restore`),
        "a revoked agent's page doesn't offer Restore…",
      );
      const asked = await b.get(`${page}?confirm=restore`);
      expect(
        asked.html.includes(`action="${page}/restore"`),
        "Restore… has no confirmation that posts to its page",
      );
      const restored = await b.post(`${page}/restore`, { action: "restore" });
      const token = /id="agent-token"[^>]*value="([^"]+)"/.exec(
        restored.html,
      )?.[1];
      expect(
        restored.status === 200 &&
          restored.html.includes("mender is restored") &&
          token !== undefined,
        `restore: ${restored.status}`,
      );
      const v = await audit(`${page}/restore`, restored.html);
      expect(v.length === 0, v.join("\n    "));
      const me = await fetch(`${BASE}/api/v3/user`, {
        headers: { authorization: `Bearer ${String(token)}` },
      });
      expect(me.status === 200, `its new token: ${me.status}`);
      // Asked again by address, it restores nothing: it's the agent's page's confirmation.
      const again = await b.get(`${page}/restore`);
      expect(
        again.status === 303 &&
          again.location!.endsWith(`${page}?confirm=restore#restore`),
        `restore by address: ${again.status} ${again.location}`,
      );
    },
  );

  await check(
    "pull request: a comment's ⋯ menu edits and deletes it in place, marked edited; the description's offers Edit",
    async () => {
      const pr = `/acceptance/atlas/pull/${r1.number}`;
      const said = await api<{ id: number }>(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
        {
          auth: `Bearer ${builder.token}`,
          body: { body: "The quoting notes need a second pass." },
        },
      );
      const id = said.id;
      const page = await b.get(pr);
      const ed = await b.get(`${pr}?edit-comment=${id}`);
      expect(
        /aria-label="Actions on [^"]+(&#39;|&#x27;|')s comment"/.test(
          page.html,
        ) &&
          page.html.includes(`${pr}?edit=1`) &&
          /<textarea[^>]*name="markdown"[^>]*>The quoting notes/.test(
            ed.html,
          ) &&
          ed.html.includes("Update comment"),
        "a comment's menu, the description's Edit, and the comment's Edit form in place",
      );
      const ev = await audit(`${pr}?edit-comment`, ed.html);
      expect(ev.length === 0, ev.join("\n    "));
      const saved = await b.post(pr, {
        action: "edit-comment",
        entry: String(id),
        markdown: "The quoting notes need a third pass.",
      });
      const afterEdit = await b.get(saved.location ?? pr);
      expect(
        saved.status === 303 &&
          afterEdit.html.includes("a third pass") &&
          />edited by you<\/a>/.test(afterEdit.html),
        `somebody else's comment reads its new text, marked edited by you: ${saved.status} ${saved.location}`,
      );
      // Edited from a copy opened before that: refused, both versions shown, and theirs kept.
      const late = await b.post(pr, {
        action: "edit-comment",
        entry: String(id),
        markdown: "No second pass needed.",
        markdown_was: "The quoting notes need a second pass.",
      });
      expect(
        late.status === 409 &&
          /<textarea[^>]*name="markdown"[^>]*>\s*No second pass needed\./.test(
            late.html,
          ) &&
          /name="markdown_was"[^>]*value="The quoting notes need a third pass\."/.test(
            late.html,
          ) &&
          late.html.includes("Save my version") &&
          // Its own earlier edit, from the record: made elsewhere, said with when.
          /You changed this comment <time[^>]*>[^<]+<\/time>, in another tab or window\./.test(
            late.html,
          ),
        `an edit of a comment changed since, saying who changed it and when: ${late.status} ${late.location}`,
      );
      const cv = await audit(`${pr} (edit conflict)`, late.html);
      expect(cv.length === 0, cv.join("\n    "));
      const del = await b.get(`${pr}?delete-comment=${id}`);
      expect(del.html.includes("Delete this comment?"), "Delete asks first");
      const dv = await audit(`${pr}?delete-comment`, del.html);
      expect(dv.length === 0, dv.join("\n    "));
      const gone = await b.post(pr, {
        action: "delete-comment",
        entry: String(id),
      });
      const afterDelete = await b.get(gone.location ?? pr);
      expect(
        gone.status === 303 &&
          !afterDelete.html.includes("a third pass") &&
          afterDelete.html.includes("Comment deleted."),
        `a deleted comment is gone: ${gone.status} ${gone.location}`,
      );
    },
  );
  const liveJob = { job: undefined as FakeJob | undefined };
  // The runs the Actions checks and the subrequests check read. A check that needs them awaits
  // this, so it can run alone (WEB_ONLY, WEB_FOR); in a whole run they're played once.
  let queuedRunPage = "";
  const seedCi = once(async () => {
    // main as it is now, which the dispatched runs check out: an earlier check (an issue's or a pull's,
    // when a filtered run puts it first) may have moved it since the seed read `commits`.
    const main = must(
      (
        await api<{ sha: string }[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/commits?sha=main&per_page=1",
          { auth: `Bearer ${ada.token}` },
        )
      )[0],
      "atlas's main",
    ).sha;
    const byHand = async (file: string): Promise<number> => {
      const before = runner.jobs.length;
      await api("POST", `${V3}/actions/workflows/${file}/dispatches`, {
        auth: `Bearer ${ada.token}`,
        body: { ref: "main" },
      });
      return before;
    };
    // Times as the Repo reads them: milliseconds.
    const t = (s: number) => Date.now() - s * 1000;
    const iso = (s: number) => new Date(t(s)).toISOString();
    const step = (
      name: string,
      [from, to]: readonly [number, number],
      conclusion: string,
    ) => ({
      status: "completed",
      conclusion,
      startedAt: t(from),
      completedAt: t(to),
      steps: [
        {
          number: 1,
          name,
          status: "completed",
          conclusion,
          startedAt: t(from),
          completedAt: t(to),
        },
      ],
    });
    const before = await byHand("ci.yml");
    const build = await jobHere("build", before);
    expect(
      runner.jobs.length === before + 1,
      "test started before build, which it needs, was over",
    );
    await says(
      build,
      "/log",
      `${iso(60)} ##[group]Run make\n${iso(60)} make\n${iso(60)} ##[endgroup]\n${iso(59)} compiled 12 files\n`,
    );
    await says(build, "", step("Build it", [60, 50], "success"));
    const test = await jobHere("test", before);
    expect(
      test.github.run_id === build.github.run_id && test.sha === main,
      `test isn't the same run's: ${JSON.stringify(test.github)}`,
    );
    await says(
      test,
      "/log",
      `${iso(49)} ##[group]Run make test\n${iso(49)} make test\n${iso(49)} ##[endgroup]\n${iso(48)} \x1b[1;31mFAIL\x1b[0m parser_test: quoted comma\n${iso(47)} ##[error]Process completed with exit code 2.\n`,
    );
    await says(test, "", step("Run the tests", [49, 40], "failure"));
    const second = await jobHere("build", await byHand("ci.yml"));
    // As it reads before a runner takes it up: checked below, once it's running.
    const watcher = browser();
    await watcher.post("/signin", {
      name: AGENT_LOGIN("critic"),
      token: critic.token,
    });
    queuedRunPage = (
      await watcher.get(
        `/acceptance/atlas/actions/runs/${second.github.run_id}`,
      )
    ).html;
    await says(second, "", {
      status: "in_progress",
      startedAt: t(5),
      steps: [
        { number: 1, name: "Build it", status: "in_progress", startedAt: t(5) },
      ],
    });
    await says(
      second,
      "/log/parts/0",
      `${iso(5)} ##[group]Run make\n${iso(4)} compiling 3 of 12\n`,
    );
    liveJob.job = second;
    const done: CiRun = {
      runId: Number(build.github.run_id),
      jobIds: { build: build.jobId, test: test.jobId },
    };
    const live: CiRun = {
      runId: Number(second.github.run_id),
      jobIds: { build: second.jobId },
    };
    const builder2 = { authorization: `Bearer ${builder.token}` };
    await fetch(`${BASE}${V3}/check-runs`, {
      method: "POST",
      headers: { ...builder2, "content-type": "application/json" },
      body: JSON.stringify({
        name: "lint-by-agent",
        head_sha: main,
        status: "completed",
        conclusion: "success",
        output: { title: "No findings", summary: "0 issues" },
      }),
    });
    Object.assign(ci, { done, live, main });
  });
  await check("Actions: runs played a job at a time", seedCi);

  const ciPages = (): PageChecks => [
    [
      "/acceptance/atlas/actions",
      ["CI #1", "CI #2", "failure", "in progress", "ci.yml"],
    ],
    ["/acceptance/atlas/actions?status=failure", ["CI #1"]],
    [
      `/acceptance/atlas/actions/runs/${ci.done.runId}`,
      [
        "CI #1",
        "Re-run failed jobs",
        "after build",
        "Download all logs",
        `/actions/runs/${ci.done.runId}"`,
        `gh run view ${ci.done.runId} -R `,
      ],
    ],
    [
      `/acceptance/atlas/actions/runs/${ci.live.runId}`,
      // It's running, so the open page keeps asking for itself (lib/live-page.ts).
      [
        "CI #2",
        "Cancel run",
        "data-live-page data-live",
        'data-live-part="jobs"',
      ],
    ],
    [
      `/acceptance/atlas/actions/jobs/${ci.done.jobIds.test}`,
      [
        "Run the tests",
        '<span class="a-red a-b">FAIL</span> parser_test: quoted comma',
        "Process completed with exit code 2.",
        "View the raw log",
      ],
    ],
    [
      `/acceptance/atlas/actions/jobs/${ci.live.jobIds.build}`,
      [
        "compiling 3 of 12",
        "Still running.",
        "astro-island",
        // Its clock counts, and its top is read again when the job ends (lib/live-once.ts).
        'data-f="running"',
        'data-live-part="job"',
      ],
    ],
    [
      `/acceptance/atlas/commit/${ci.main}`,
      ["Checks", "lint-by-agent", "No findings", "test"],
    ],
    // The second run's jobs are the latest of each name: still running.
    ["/acceptance/atlas/commits", ["checks running"]],
  ];
  await check("Actions: the tab is in the repository header", async () => {
    const r = await b.get("/acceptance/atlas");
    expect(
      /href="\/acceptance\/atlas\/actions"/.test(r.html),
      "no Actions tab",
    );
  });
  // These checks are named for the runs' ids, so they're known only once the runs are played; when
  // some of them are picked to run alone, play the runs first. `ci` is filled in (Object.assign) only
  // once its seeding passes: presence, read with `in`.
  if (selectsSome("page /acceptance/atlas/actions"))
    await seedCi().catch(() => undefined);
  for (const [path, texts] of "done" in ci ? ciPages() : []) {
    await check(`page ${path} renders CI and is axe-clean`, async () => {
      const r = await b.get(path);
      expect(r.status === 200, `status ${r.status} ${r.location ?? ""}`);
      for (const t of texts) expect(r.html.includes(t), `missing "${t}"`);
      expect(
        !new RegExp(`${String.fromCharCode(27)}|\\[1;31m`).test(r.html),
        "a terminal escape reached the page",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    });
  }
  await check(
    "Actions: a reader sees runs but no re-run or cancel",
    async () => {
      await seedCi();
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/actions/runs/${ci.done.runId}`);
      expect(
        r.status === 200 && r.html.includes("CI #1"),
        `status ${r.status}`,
      );
      // A queued run hasn't started: it says how long it's been in line, and nothing of running.
      const facts = [...queuedRunPage.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map(
        (m) => m[1],
      );
      expect(
        facts.includes("Queued for") &&
          !facts.includes("Started") &&
          !facts.includes("Running for"),
        `a queued run's page has: ${facts.join(", ")}`,
      );
      expect(!r.html.includes("Re-run"), "re-run offered to a reader");
      // It's over, so the open page doesn't ask for itself: the attribute is gone, not "false".
      expect(
        r.html.includes("data-live-page") && !/ data-live[\s=>]/.test(r.html),
        "a finished run's page still asks for itself",
      );
      const p = await c.post(
        `/acceptance/atlas/actions/runs/${ci.done.runId}`,
        { action: "rerun" },
      );
      expect(
        new URL(p.location!, BASE).searchParams
          .get("failed")
          ?.includes("aren't allowed") === true,
        `reader re-ran: ${p.location}`,
      );
    },
  );
  await check(
    "Actions: re-run failed jobs and cancel through the run page's forms",
    async () => {
      await seedCi();
      const before = runner.jobs.length;
      const p = await b.post(
        `/acceptance/atlas/actions/runs/${ci.done.runId}`,
        { action: "rerun-failed" },
      );
      expect(
        new URL(p.location!, BASE).searchParams
          .get("done")
          ?.includes("Re-running the failed jobs") === true,
        `rerun: ${p.location}`,
      );
      // Attempt 2 is the job that failed, and none of those that didn't.
      const again = await jobHere("test", before);
      expect(
        Number(again.github.run_id) === ci.done.runId &&
          again.github.run_attempt === "2" &&
          runner.jobs.length === before + 1,
        `re-run ${JSON.stringify(runner.jobs.slice(before).map((x) => [x.job, x.github]))}`,
      );
      const c = await b.post(
        `/acceptance/atlas/actions/runs/${ci.live.runId}`,
        { action: "cancel" },
      );
      expect(
        new URL(c.location!, BASE).searchParams
          .get("done")
          ?.includes("Canceling") === true,
        `cancel: ${c.location}`,
      );
      // The runner is told, and hears it in the answer to its job's next report too.
      const told = await says<{ cancel: boolean }>(
        must(liveJob.job, "the live run's build job"),
        "",
        { status: "in_progress", steps: [] },
      );
      expect(told.cancel, "the job wasn't told to stop");
      await until(
        () => Promise.resolve(runner.cancels),
        (is) => is.includes(must(ci.live.jobIds.build, "the live job")),
        "the runner told to cancel",
      );
      const after = await b.get(`${c.location}`);
      expect(
        after.html.includes("Canceling") &&
          after.html.includes("data-focus-on-load"),
        "no outcome shown after cancel",
      );
    },
  );

  // fern's fork of atlas, which this Actions check and the code search checks use: made by the first
  // of them that runs. fern is a person who only reads atlas.
  const atlasFork = once(async (): Promise<Principal> => {
    const fern = await principal(adaClaimed.session, {
      kind: "user",
      name: "fern",
    });
    await grant("atlas", fern, "pull");
    await api("POST", `${V3}/forks`, {
      auth: `Bearer ${fern.token}`,
      body: { name: "atlas-fork" },
    });
    return fern;
  });
  await check(
    "Actions: a fork's run waits for approval; the PR and the run page offer Approve to writers only, and it's axe-clean",
    async () => {
      // fern reads atlas: their fork and their pull request from it are an outside contribution.
      const fern = await atlasFork();
      const fork = `${fern.name}/atlas-fork`;
      const forkOwner = fern.name;
      const fremote = `${BASE.replace("://", `://${fern.name}:${encodeURIComponent(fern.token)}@`)}/${fork}.git`;
      const fw = join(tmp, "web-fork");
      await git(tmp, "clone", "-q", fremote, fw);
      await git(fw, "switch", "-q", "-c", "outside");
      writeFileSync(join(fw, "OUTSIDE.md"), "from a fork\n");
      writeFileSync(join(fw, "outside.html"), "<h1>Sign in to githost</h1>\n");
      // The workflow a pull request starts, in the fork's own commit: the base reads it there, with
      // the fork's packs borrowed, and sends a runner only for a workflow that starts.
      mkdirSync(join(fw, ".github/workflows"), { recursive: true });
      writeFileSync(
        join(fw, ".github/workflows/ci.yml"),
        "name: CI\non: pull_request\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n",
      );
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "An outside change");
      await git(fw, "push", "-q", fremote, "outside");
      const head = await git(fw, "rev-parse", "HEAD");
      const before = runner.jobs.length;
      const pr = await api<Pull>("POST", `${V3}/pulls`, {
        auth: `Bearer ${fern.token}`,
        body: {
          title: "An outside change",
          head: `${forkOwner}:outside`,
          base: "main",
          head_repo: fork,
        },
      });
      // Held for a writer's approval: a run with nothing started.
      type Held = { id: number; head_sha: string; conclusion: string | null };
      const held = must(
        (
          await until(
            async () =>
              (
                await api<{ workflow_runs: Held[] }>(
                  "GET",
                  `${V3}/actions/runs?event=pull_request`,
                  { auth: `Bearer ${ada.token}` },
                )
              ).workflow_runs.filter((r) => r.head_sha === head),
            (is) => is.length > 0,
            "the fork's run",
          )
        )[0],
        "the fork's run",
      );
      expect(
        held.conclusion === "action_required" && runner.jobs.length === before,
        `held: ${JSON.stringify(held)}`,
      );
      // The fork's page opens at this repository's address, and isn't said to be this repository's (githost#773).
      for (const [ref, says] of [
        [
          `refs/pull/${pr.number}/head`,
          [`With pull request #${pr.number}`, " not merged yet"],
        ],
        [head, [`From commit ${head.slice(0, 7)}`, " maybe not part of "]],
      ] as const) {
        // The pull request's ref opens at once (githost#1163). Its commit's id is here once the fork's commits are
        // copied, which the parent does from its queue.
        if (ref === head)
          await until(
            () => b.get(`/acceptance/atlas/blob?ref=${head}&path=outside.html`),
            (r) => r.status === 200,
            "the fork's commits copied here",
          );
        for (const view of ["blob", "open"]) {
          const at = `/acceptance/atlas/${view}?ref=${encodeURIComponent(ref)}&path=outside.html`;
          const r = await b.get(at);
          const line = (/class="rp-who"[^]*?<\/p>/.exec(r.html)?.[0] ?? "")
            .replace(/<[^>]*>/g, " ")
            .replace(/\s+/g, " ");
          expect(
            r.status === 200 &&
              says.every((x) => line.includes(x)) &&
              line.includes("Not a githost page"),
            `${at}: ${r.status} ${line}`,
          );
        }
      }
      // GitHub's own address for it, which people paste, leads to the same page.
      const theirs = `/acceptance/atlas/blob/refs/pull/${pr.number}/head/outside.html`;
      const led = await b.get(theirs);
      expect(
        led.status === 302 &&
          led.location ===
            `/acceptance/atlas/blob?ref=${encodeURIComponent(`refs/pull/${pr.number}/head`)}&path=outside.html`,
        `${theirs}: ${led.status} ${led.location}`,
      );
      const prPath = `/acceptance/atlas/pull/${pr.number}`;
      const runPage = `/acceptance/atlas/actions/runs/${held.id}`;
      for (const path of [prPath, runPage]) {
        const r = await b.get(path);
        expect(
          r.status === 200 && r.html.includes("Approve and run"),
          `${path}: no Approve for a writer (${r.status})`,
        );
        if (path === runPage)
          expect(
            r.html.includes("This run needs approval and hasn"),
            "no explanation on the run page",
          );
        else {
          expect(
            r.html.includes("Approval required"),
            "no approval check on the PR",
          );
          // The header names whose fork the head is in, as GitHub writes it: owner:branch.
          expect(
            r.html.includes(`${forkOwner}:outside`) &&
              !r.html.includes(" in a fork"),
            "the PR's header doesn't name whose fork its head is in",
          );
          // It hasn't run, so it waits: never counted as failing, as GitHub doesn't.
          expect(
            r.html.includes("1 waiting for approval") &&
              !/[0-9]+ failing/.test(r.html) &&
              !r.html.includes("Some checks were not successful"),
            "the approval hold counted as a failing check",
          );
          expect(
            !r.html.includes("Nothing blocks merging"),
            "a pull request whose checks haven't run is called ready",
          );
        }
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
      const c = browser();
      await c.post("/signin", {
        name: fern.name,
        token: fern.token,
      });
      for (const path of [prPath, runPage])
        expect(
          !(await c.get(path)).html.includes('name="action" value="approve"'),
          `${path}: Approve offered to a reader`,
        );
      const refused = await c.post(runPage, { action: "approve" });
      expect(
        new URL(refused.location!, BASE).searchParams
          .get("failed")
          ?.includes("aren't allowed") === true,
        `reader approved: ${refused.location}`,
      );
      // The PR's button posts to the run page, which approves and comes back to the run.
      const n = runner.jobs.length;
      const ok = await b.post(runPage, { action: "approve" });
      expect(
        new URL(ok.location!, BASE).searchParams
          .get("done")
          ?.includes("Approved") === true,
        `approve: ${ok.location}`,
      );
      const started = await jobHere("build", n);
      expect(
        Number(started.github.run_id) === held.id && started.sha === head,
        `approval started ${JSON.stringify(started.github)}`,
      );
      const after = await b.get(ok.location!);
      expect(
        after.html.includes("Approved by") &&
          !after.html.includes("Approve and run"),
        `the run page doesn't show the approval: Approved by ${String(after.html.includes("Approved by"))}, still offered ${String(after.html.includes("Approve and run"))}`,
      );
    },
  );

  await check(
    "Actions: a queued job says what it waits for, and is axe-clean",
    async () => {
      // Two in one concurrency group: the second waits for the first.
      const runOf = async (file: string, not: number[]): Promise<number> => {
        await api("POST", `${V3}/actions/workflows/${file}/dispatches`, {
          auth: `Bearer ${ada.token}`,
          body: { ref: "main" },
        });
        const runs = await until(
          async () =>
            (
              await api<{ workflow_runs: { id: number }[] }>(
                "GET",
                `${V3}/actions/workflows/${file}/runs`,
                { auth: `Bearer ${ada.token}` },
              )
            ).workflow_runs.filter((r) => !not.includes(r.id)),
          (is) => is.length > 0,
          `a run of ${file}`,
        );
        return must(runs[0], `a run of ${file}`).id;
      };
      const before = runner.jobs.length;
      const first = await runOf("deploy.yml", []);
      const deploy = await jobHere("deploy", before);
      await says(deploy, "", { status: "in_progress", steps: [] });
      const waits = await runOf("deploy.yml", [first]);
      const job = must(
        (
          await api<{ jobs: { id: number }[] }>(
            "GET",
            `${V3}/actions/runs/${waits}/jobs`,
            { auth: `Bearer ${ada.token}` },
          )
        ).jobs[0],
        "the waiting run's job",
      ).id;
      for (const [path, why] of [
        [
          `/acceptance/atlas/actions/runs/${waits}`,
          "waits for another run to finish",
        ],
        [
          `/acceptance/atlas/actions/jobs/${job}`,
          "It starts when that one ends.",
        ],
      ] as const) {
        const r = await b.get(path);
        expect(
          r.status === 200 && r.html.includes(why),
          `${path} doesn't say "${why}" (${r.status})`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  await check(
    "Actions: a job that deploys waits for its environment's reviewer, who approves it on the run's page; axe-clean",
    async () => {
      const auth = { auth: `Bearer ${ada.token}` };
      const production = "/acceptance/atlas/settings/environments/production";
      const added = await b.post(production, {
        action: "add-account",
        login: "ada",
      });
      expect(
        added.location?.includes("ada+can+approve") === true,
        `adding a reviewer: ${added.status} ${added.location ?? ""}`,
      );
      const n = runner.jobs.length;
      await api("POST", `${V3}/actions/workflows/release.yml/dispatches`, {
        ...auth,
        body: { ref: "main" },
      });
      const run = await until(
        async () =>
          (
            await api<{ workflow_runs: { id: number; status: string }[] }>(
              "GET",
              `${V3}/actions/workflows/release.yml/runs`,
              auth,
            )
          ).workflow_runs[0],
        (r) => r?.status === "waiting",
        "a run that waits",
      );
      const path = `/acceptance/atlas/actions/runs/${String(run?.id)}`;
      const page = await b.get(path);
      const hidden = (name: string): string =>
        new RegExp(`name="${name}" value="([^"]*)"`).exec(page.html)?.[1] ?? "";
      expect(
        page.html.includes("Approve what goes to production?") &&
          / for you to approve\./.test(page.html) &&
          hidden("job") !== "",
        `${path} doesn't ask (${page.status})`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      expect(runner.jobs.length === n, "it was sent to a runner unapproved");
      const said = await b.post(path, {
        action: "approve-deployment",
        environment: hidden("environment"),
        where: "production",
        job: hidden("job"),
        note: "Out it goes",
      });
      expect(
        said.location?.includes("done=Approved") === true,
        `approving: ${said.status} ${said.location ?? ""}`,
      );
      const release = await jobHere("release", n);
      await says(release, "", { status: "in_progress", steps: [] });
      const after = await b.get(path);
      expect(
        after.html.includes("Out it goes") &&
          !after.html.includes("Approve what goes to production?"),
        "the approval isn't shown, or is still asked for",
      );
      const w = await audit(path, after.html);
      expect(w.length === 0, w.join("\n    "));
      const settings = await b.get(production);
      await b.post(production, {
        action: "remove",
        kind: "account",
        id: /name="id" value="(\d+)"/.exec(settings.html)?.[1] ?? "",
        who: "ada",
      });
    },
  );

  await check(
    "Actions: a link to a new secret's form, for an environment that isn't there, takes no value until one press makes it, for the default branch alone; axe-clean",
    async () => {
      const auth = { auth: `Bearer ${ada.token}` };
      const here = "/acceptance/atlas/settings/environments/storefront";
      const form = `${here}/secrets/new?name=CLOUDFLARE_API_TOKEN`;
      const box = 'id="secret-value"';
      const before = await b.get(form);
      expect(
        before.html.includes("First, add storefront") &&
          !before.html.includes(box),
        `${form} doesn't say there's nowhere to keep it (${before.status})`,
      );
      const v = await audit(form, before.html);
      expect(v.length === 0, v.join("\n    "));
      // One whose environment went while the form was open: said, and nothing made.
      const late = await b.post(form, { name: "CLOUDFLARE_API_TOKEN" });
      expect(
        late.status === 409 &&
          late.html.includes("Not saved.") &&
          !late.html.includes(box),
        `a value sent to no environment: ${late.status}`,
      );
      const made = await b.post(`${form}&make=1`, {});
      const back = made.location ?? "";
      expect(
        back.includes("name=CLOUDFLARE_API_TOKEN") &&
          back.includes("done=") &&
          !back.includes("make="),
        `making it: ${made.status} ${back}`,
      );
      const after = await b.get(back);
      expect(
        after.html.includes(box) &&
          after.html.includes('value="CLOUDFLARE_API_TOKEN"') &&
          after.html.includes("s on main can use what you save"),
        `${back} isn't the form it was asked for`,
      );
      const w = await audit(back, after.html);
      expect(w.length === 0, w.join("\n    "));
      const { branch_policies } = await api<{
        branch_policies: { name: string }[];
      }>(
        "GET",
        `${V3}/environments/storefront/deployment-branch-policies`,
        auth,
      );
      expect(
        branch_policies.map((p) => p.name).join() === "main",
        `it takes ${JSON.stringify(branch_policies)}`,
      );
      // Pressed twice, it stays as it is.
      const twice = await b.post(`${form}&make=1`, {});
      expect(twice.status === 303, `made again: ${twice.status}`);
      await b.post(here, { action: "delete" });
    },
  );

  await check(
    "Actions: an environment's variable is added, changed and deleted on its own page, and the repository's page says which environment holds it; axe-clean",
    async () => {
      const here = "/acceptance/atlas/settings/environments/staging";
      const list = `${here}/variables`;
      const clean = async (path: string, html: string) => {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      };
      const bad = await b.post(list, {
        action: "save",
        name: "1BAD",
        value: "kept as typed",
      });
      expect(
        bad.status === 422 &&
          bad.html.includes("Couldn&#39;t save.") &&
          bad.html.includes("kept as typed"),
        `a name that can't be one: ${bad.status}`,
      );
      await clean(list, bad.html);
      const added = await b.post(list, {
        action: "save",
        name: "app_url",
        value: "https://staging.example.com",
      });
      expect(
        added.location?.includes("APP_URL+is+saved") === true,
        `adding it: ${added.status} ${added.location ?? ""}`,
      );
      const listed = await b.get(list);
      expect(
        listed.html.includes("APP_URL") &&
          listed.html.includes("https://staging.example.com") &&
          /Changed\s*<[^]{0,400}? by you</.test(listed.html),
        `${list} doesn't list it, with who changed it`,
      );
      const form = `${list}?set=variable&name=APP_URL`;
      const open = await b.get(form);
      expect(open.html.includes("Update APP_URL"), `${form}: ${open.status}`);
      await clean(form, open.html);
      await b.post(list, {
        action: "save",
        was: "APP_URL",
        name: "SITE_URL",
        value: "https://staging.example.org",
      });
      const environment = await b.get(here);
      expect(
        environment.html.includes("SITE_URL") &&
          !environment.html.includes("APP_URL"),
        `${here} doesn't name it as it's now called`,
      );
      const actions = await b.get("/acceptance/atlas/settings/actions");
      expect(
        actions.html.includes("In environments") &&
          actions.html.includes("SITE_URL") &&
          !actions.html.includes("https://staging.example.org"),
        "the repository's page doesn't say staging holds it",
      );
      await clean("/acceptance/atlas/settings/actions", actions.html);
      const asked = `${list}?confirm=variable&name=SITE_URL`;
      const confirm = await b.get(asked);
      expect(
        confirm.html.includes("Delete SITE_URL?"),
        `${asked}: ${confirm.status}`,
      );
      await clean(asked, confirm.html);
      await b.post(list, { action: "delete", name: "SITE_URL" });
      const gone = await b.get(list);
      expect(!gone.html.includes("SITE_URL"), "it's still listed");
    },
  );

  await check(
    "Actions: 256 jobs with one failure among the last 20: the run's page names it first, and offers Re-run failed jobs; axe-clean",
    async () => {
      const auth = { auth: `Bearer ${ada.token}` };
      const { full_name } = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...auth, body: { name: "wide-run", auto_init: true } },
      );
      const R = `/api/v3/repos/${full_name}`;
      const ids = Array.from({ length: 256 }, (_, n) =>
        n < 236 ? `skipped-${n}` : `late-${n}`,
      );
      const yml = [
        "name: Wide",
        "on: workflow_dispatch",
        "jobs:",
        ...ids.flatMap((id) => [
          `  ${id}:`,
          "    runs-on: ubuntu-latest",
          ...(id.startsWith("skipped") ? ["    if: false"] : []),
          "    steps:",
          "      - run: make",
        ]),
      ].join("\n");
      await api("PUT", `${R}/contents/.github/workflows/wide.yml`, {
        ...auth,
        body: {
          message: "Add a wide workflow",
          content: Buffer.from(`${yml}\n`).toString("base64"),
        },
      });
      const before = runner.jobs.length;
      await api("POST", `${R}/actions/workflows/wide.yml/dispatches`, {
        ...auth,
        body: { ref: "main" },
      });
      // One at a time, in whatever order the runner is given them.
      const FAILS = "late-244";
      let run = "";
      for (const id of ids.slice(236)) {
        const job = await jobHere(id, before);
        run = job.github.run_id;
        const conclusion = id === FAILS ? "failure" : "success";
        const at = Date.now();
        await says(job, "", {
          status: "completed",
          conclusion,
          startedAt: at - 2000,
          completedAt: at,
          steps: [],
        });
      }
      const path = `/${full_name}/actions/runs/${run}`;
      const page = await until(
        () => b.get(path),
        (r) =>
          r.html.includes('data-state="failure"') ||
          /data-state="failed"/.test(r.html),
        "the wide run to end as failed",
      );
      // Links by class, with their addresses and words (scoped styles add a class of their own).
      const links = (html: string, after: RegExp) =>
        [...html.matchAll(after)].map((m) => ({
          href: m[1] ?? "",
          text: (m[2] ?? "").trim(),
        }));
      const cards = links(
        page.html,
        /<a class="job-name[^"]*" href="([^"]*)"[^>]*>([^<]*)<\/a>/g,
      ).map((a) => a.text);
      expect(
        cards.length === 100 && !cards.includes(FAILS),
        `the first page lists ${cards.length} jobs, ${FAILS} among them: ${String(cards.includes(FAILS))}`,
      );
      const list =
        /<ul class="failing[^"]*"[^>]*>([\s\S]*?)<\/ul>/.exec(page.html)?.[1] ??
        "";
      const named = links(list, /<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g);
      expect(
        named.length === 1 && named[0]?.text === FAILS,
        `the failed jobs it names: ${JSON.stringify(named)}`,
      );
      expect(
        page.html.includes("All 256 jobs: 1 failed, 255 done."),
        "doesn't count every job",
      );
      expect(
        page.html.includes('name="action" value="rerun-failed"'),
        "Re-run failed jobs isn't offered",
      );
      const job = await b.get(must(named[0], "the failed job's link").href);
      expect(
        job.status === 200 && job.html.includes(FAILS),
        `the failed job's link: ${job.status}`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // atlas and critic's fork both indexed, and ada invited to read the fork: what the code search
  // checks search. Made by the first of them that runs.
  const searchable = once(async () => {
    const fern = await atlasFork();
    const atlas = await api<{ default_branch: string }>(
      "GET",
      "/api/v3/repos/acceptance/atlas",
    );
    const head = (
      await api<{ commit: { sha: string } }>(
        "GET",
        `/api/v3/repos/acceptance/atlas/branches/${atlas.default_branch}`,
      )
    ).commit.sha;
    for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 250))) {
      if (
        (
          await api<{ indexed: string | null }>(
            "GET",
            "/api/v3/search/index/acceptance/atlas",
          )
        ).indexed === head
      )
        break;
      expect(Date.now() - t < 60_000, "atlas never indexed");
    }
    // The fork is fern's, private as atlas is: ada reads it once invited.
    await grant("fern/atlas-fork", ada, "pull", fern);
    // It holds the same README.md. Nothing has moved its branch since it was forked, so the first
    // search of it is what asks for its index: ask, then wait. Named by repo:,
    // a fork is searched (each result labeled by its repository; landmark-unique); fork:only keeps
    // just the forks. Without repo:, code search answers with the hint to add one.
    await b.get("/fern/atlas-fork/search?q=toolkit&type=code");
    for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 250))) {
      if (
        (
          await api<{ indexed: string | null }>(
            "GET",
            "/api/v3/search/index/fern/atlas-fork",
          )
        ).indexed !== null
      )
        break;
      expect(Date.now() - t < 60_000, "fern/atlas-fork never indexed");
    }
  });
  await check(
    "fork: the header offers Fork; its page makes one, and says why it can't",
    async () => {
      // ada's own public repository, so the fork made here touches no other check's lists.
      const parent = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        {
          auth: `Bearer ${ada.token}`,
          body: { name: "forkable", private: false, auto_init: true },
        },
      );
      const home = await b.get(`/${parent.full_name}`);
      expect(
        home.html.includes(`href="/${parent.full_name}/fork"`),
        "the header offers Fork",
      );
      const path = `/${parent.full_name}/fork`;
      const page = await b.get(path);
      expect(
        page.status === 200 && page.html.includes("Create a new fork"),
        `the fork page: ${page.status}`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // The parent's own name is taken in ada's account: said on the form, with the name kept.
      const taken = await b.post(path, { owner: "ada", name: "forkable" });
      expect(
        taken.status === 200 &&
          taken.html.includes("fork it.") &&
          taken.html.includes('value="forkable"'),
        `a taken name: ${taken.status} ${taken.location ?? ""}`,
      );
      const made = await b.post(path, {
        owner: "ada",
        name: "forkable-copy",
        default_branch_only: "on",
      });
      expect(
        made.status === 303 && made.location === "/ada/forkable-copy",
        `made: ${made.status} ${made.location ?? ""}`,
      );
      const fork = await b.get("/ada/forkable-copy");
      expect(
        fork.html.includes(`forked from <a href="/${parent.full_name}"`),
        "the fork says what it was forked from",
      );
    },
  );

  await check(
    "compare across forks: a fork's card opens its commits in the parent, which proposes them",
    async () => {
      // Its own pair, so the check runs alone too.
      const parent = "/ada/crossed";
      await api("POST", "/api/v3/user/repos", {
        auth: `Bearer ${ada.token}`,
        body: { name: "crossed", private: false, auto_init: true },
      });
      const made = await b.post(`${parent}/fork`, {
        owner: "ada",
        name: "crossed-copy",
        default_branch_only: "on",
      });
      expect(made.status === 303, `the fork: ${made.status}`);
      await api("PUT", "/api/v3/repos/ada/crossed-copy/contents/OFFER.md", {
        auth: `Bearer ${ada.token}`,
        body: {
          message: "Offer a change",
          content: btoa("offered\n"),
          branch: "main",
        },
      });
      const at = `${parent}/compare?base=main&head=${encodeURIComponent("ada:crossed-copy:main")}`;
      // A comparison that takes longer than its page waits comes after the page (githost#796): asked again until it's in it.
      await until(
        async () => {
          const { html } = await b.get("/ada/crossed-copy");
          return (
            html.includes(at.replace("&", "&amp;")) ||
            html.includes(at.replace("&", "&#38;")) ||
            html.includes(at)
          );
        },
        (there) => there,
        "the card's count opens the parent's comparison",
      );
      // A branch just pushed to the fork is offered to the repository it was forked from.
      const main = await api<{ object: { sha: string } }>(
        "GET",
        "/api/v3/repos/ada/crossed-copy/git/ref/heads/main",
        { auth: `Bearer ${ada.token}` },
      );
      await api("POST", "/api/v3/repos/ada/crossed-copy/git/refs", {
        auth: `Bearer ${ada.token}`,
        body: { ref: "refs/heads/offer-two", sha: main.object.sha },
      });
      await api("PUT", "/api/v3/repos/ada/crossed-copy/contents/TWO.md", {
        auth: `Bearer ${ada.token}`,
        body: {
          message: "Offer another",
          content: btoa("two\n"),
          branch: "offer-two",
        },
      });
      const prompted = await b.get("/ada/crossed-copy");
      expect(
        prompted.html.includes(
          `${parent}/compare?head=${encodeURIComponent("ada:crossed-copy:offer-two")}`,
        ),
        "a branch pushed to the fork is compared in the parent",
      );
      const page = await b.get(at);
      expect(
        page.status === 200 &&
          page.html.includes("1 commit ahead of") &&
          page.html.includes("OFFER.md") &&
          page.html.includes("Create pull request"),
        `the comparison: ${page.status}`,
      );
      expect(
        page.html.includes('href="/ada/crossed-copy/commit/'),
        "its commits open in the fork",
      );
      const v = await audit(at, page.html);
      expect(v.length === 0, v.join("\n    "));
      // The form's own address becomes the one to share; the parent offers the choice.
      const picked = await b.get(
        `${parent}/compare?base=main&head_repo=ada%2Fcrossed-copy&head=main`,
      );
      expect(
        picked.status === 302 && picked.location === at,
        `the picked repository: ${picked.status} ${picked.location ?? ""}`,
      );
      const plain = await b.get(`${parent}/compare`);
      expect(
        plain.html.includes("Compare across forks"),
        "a repository with forks offers them",
      );
      const choose = await b.get(`${parent}/compare?forks=1`);
      expect(
        choose.html.includes('<option value="ada/crossed-copy"'),
        "the fork is one to choose",
      );
      // A repository that isn't there, and one outside the network, read alike.
      for (const other of ["ada:nowhere:main", "acceptance:atlas:main"]) {
        const none = await b.get(
          `${parent}/compare?base=main&head=${encodeURIComponent(other)}`,
        );
        expect(
          none.status === 200 && none.html.includes("that you can read"),
          `${other}: ${none.status}`,
        );
      }
      const opened = await b.post(at, {
        title: "Offer a change",
        body: "",
        base: "main",
        head: "ada:crossed-copy:main",
      });
      expect(
        opened.status === 303 &&
          (opened.location ?? "").startsWith(`${parent}/pull/1`),
        `opened: ${opened.status} ${opened.location ?? ""}`,
      );
      const again = await b.get(at);
      expect(
        again.html.includes("Already open for this branch"),
        "it says the pull request is open",
      );
    },
  );

  await check(
    "forks: a fork says what it was forked from; its parent's forks page to a reader; a reader syncs nothing",
    async () => {
      // The fork (an earlier check), with ada invited to read it.
      await searchable();
      const fern = await atlasFork();
      // It says what it was forked from, the parent lists it, and someone who may only read it is
      // offered no sync.
      for (const path of ["/fern/atlas-fork", "/fern/atlas-fork/tree"]) {
        const r = await b.get(path);
        expect(
          /forked from <a[^>]*href="\/acceptance\/atlas"/.test(r.html),
          `${path}: forked from acceptance/atlas`,
        );
        expect(!r.html.includes("Sync fork"), `${path}: a reader syncs`);
      }
      // A private fork is listed to its owner and maker only (forks-sql's selectForks), so ada, who
      // reads it by invitation, gets the parent's page without it; fern, who made it, is listed it
      // by the read the page makes (rest's listForks).
      const page = await b.get("/acceptance/atlas/forks");
      expect(
        page.status === 200 && page.html.includes("No forks you can see"),
        `the parent's forks page, to a reader: ${page.status} ${
          /<main[\s\S]*?<\/main>/
            .exec(page.html)?.[0]
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .slice(0, 300) ?? "no main"
        }`,
      );
      const forks = await audit("/acceptance/atlas/forks", page.html);
      expect(forks.length === 0, `forks: axe ${JSON.stringify(forks)}`);
      const made = await api<{ full_name: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/forks",
        { auth: `Bearer ${fern.token}` },
      );
      expect(
        made.some((x) => x.full_name === "fern/atlas-fork"),
        `the parent lists its fork to its maker: ${JSON.stringify(made.map((x) => x.full_name))}`,
      );
      const sync = await b.post("/fern/atlas-fork/sync", {
        branch: "main",
        back: "/fern/atlas-fork",
      });
      expect(
        sync.status === 303 && (sync.location ?? "").includes("failed="),
        `a reader's sync is refused: ${sync.status} ${sync.location}`,
      );
    },
  );

  await check(
    "search: Code results with highlighted matches once the default branch is indexed, axe-clean",
    async () => {
      await searchable();
      // Code is searched on a repository's page (repo: implied).
      const one = "/acceptance/atlas/search?q=toolkit&type=code";
      const moved = "/search?q=toolkit&type=code";
      for (const path of [
        "/search",
        one,
        moved,
        "/acceptance/atlas/search?q=%2F%5B%2F&type=code",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(r.html.includes("Search"), `${path}: heading`);
        if (path === one)
          expect(
            /<mark[^>]*>toolkit<\/mark>/i.test(r.html) &&
              r.html.includes('aria-label="Matches in README.md"'),
            `${path}: README.md with highlight, labeled by its path`,
          );
        if (path === moved)
          expect(
            r.html.includes("searched per repository") &&
              r.html.includes('/search?q=toolkit&amp;type=code"'),
            `${path}: code is per repository, with links to repositories' search`,
          );
        // The regex parser's report comes down to its last line, said in words.
        if (path.includes("%5B"))
          expect(
            r.html.includes("That regular expression doesn&#39;t parse: ") ||
              r.html.includes("That regular expression doesn't parse: "),
            `${path}: the query error in words`,
          );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
      // The header's scope chip posts repo= to /search: straight to that repository's search.
      const chip = await b.get("/search?repo=acceptance%2Fatlas&q=toolkit");
      expect(
        chip.status === 303 &&
          chip.location === "/acceptance/atlas/search?q=toolkit",
        `scope chip: ${chip.status} ${chip.location}`,
      );
    },
  );

  await check(
    "search: code in two repositories, the second named with repo:, and fork:only",
    async () => {
      await searchable();
      const both =
        "/acceptance/atlas/search?q=toolkit+repo%3Afern%2Fatlas-fork&type=code";
      const forks =
        "/acceptance/atlas/search?q=toolkit+repo%3Afern%2Fatlas-fork+fork%3Aonly&type=code";
      for (const path of [both, forks]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        if (path === both)
          expect(
            r.html.includes(
              'aria-label="Matches in acceptance/atlas/README.md"',
            ) &&
              r.html.includes(
                'aria-label="Matches in fern/atlas-fork/README.md"',
              ),
            `${path}: both README.md results, labeled by repository`,
          );
        if (path === forks)
          expect(
            !r.html.includes(
              'aria-label="Matches in acceptance/atlas/README.md"',
            ) &&
              r.html.includes(
                'aria-label="Matches in fern/atlas-fork/README.md"',
              ),
            `${path}: only the fork`,
          );
      }
    },
  );

  await check(
    "search: Repositories, Commits and Issues tabs show results, axe-clean",
    async () => {
      await searchable();
      // ada opens it, which is enough for the Search page to find it under "Involving you".
      await api("POST", "/api/v3/repos/acceptance/atlas/issues", {
        auth: `Bearer ${ada.token}`,
        body: { title: "Searchable zq-web-issue", body: "for the Issues tab" },
      });
      for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 300))) {
        if (
          (
            await api<{ total_count: number }>(
              "GET",
              "/api/v3/search/issues?q=zq-web-issue+repo:acceptance/atlas",
            )
          ).total_count >= 1
        )
          break;
        expect(Date.now() - t < 60_000, "atlas issue never indexed");
      }
      for (let t = Date.now(); ; await new Promise((r) => setTimeout(r, 300))) {
        if (
          (
            await api<{ total_count: number }>(
              "GET",
              "/api/v3/search/commits?q=Initial+repo:acceptance/atlas",
            )
          ).total_count >= 1
        )
          break;
        expect(Date.now() - t < 60_000, "atlas commits never indexed");
      }
      // Every html_url search returns lands on a real page.
      const urls = [
        ...(
          await api<{ items: HtmlUrl[] }>(
            "GET",
            "/api/v3/search/issues?q=zq-web-issue+repo:acceptance/atlas",
          )
        ).items.map((i) => i.html_url),
        ...(
          await api<{ items: { html_url: string; repository: HtmlUrl }[] }>(
            "GET",
            "/api/v3/search/commits?q=Initial+repo:acceptance/atlas",
          )
        ).items
          .slice(0, 1)
          .flatMap((c) => [c.html_url, c.repository.html_url]),
        ...(
          await api<{ items: HtmlUrl[] }>(
            "GET",
            "/api/v3/search/code?q=toolkit+repo:acceptance/atlas",
          )
        ).items
          .slice(0, 1)
          .map((h) => h.html_url),
      ];
      expect(urls.length >= 4, `html_urls: ${urls.join(" ")}`);
      for (const u of urls) {
        const { pathname, search } = new URL(u);
        // A file's is GitHub's /blob/<ref>/<path>, which leads to our page for it.
        let r = await b.get(pathname + search);
        if (r.status === 302 && r.location !== null)
          r = await b.get(r.location.replace(BASE, ""));
        expect(r.status === 200, `${u}: status ${r.status}`);
      }
      for (const [path, texts] of [
        [
          "/search?q=atlas&type=repositories",
          ["acceptance/atlas", 'aria-current="page"', "Repositories"],
        ],
        [
          "/acceptance/atlas/search?q=Initial&type=commits",
          ["Initial commit", 'aria-current="page"'],
        ],
        [
          "/acceptance/atlas/search?q=nothing-matches-this&type=commits",
          ["No commits matched"],
        ],
        [
          "/acceptance/atlas/search?q=merge%3Amaybe&type=commits",
          ["t search that.", "merge:"],
        ],
        [
          "/acceptance/atlas/search?q=zq-web-issue&type=issues",
          ["Searchable zq-web-issue", 'aria-current="page"'],
        ],
        [
          "/acceptance/atlas/search?q=is%3Asometimes&type=issues",
          ["Searched without", "is:sometimes"],
        ],
        [
          "/search?q=zq-web-issue+repo%3Aacceptance%2Fatlas&type=issues",
          ["Searchable zq-web-issue", "acceptance/atlas", "Involving you"],
        ],
        ["/search?type=issues", ["Involving you", "involve you"]],
        // A repository as it's written everywhere, and an owner's name: theirs are a link away.
        ["/search?q=acceptance%2Fatlas", ['href="/acceptance/atlas"']],
        ["/search?q=ada", ["See ada's repositories"]],
        // A later page is the one asked for, never the first again.
        ["/search?q=atlas&cursor=r980", ["No results"]],
        [
          "/search?q=Initial&type=commits",
          ["Commits are searched per repository"],
        ],
      ] as PageChecks) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  // In a real browser (the platform's Chrome at $PROGRAM_BROWSER, or none: skipped): every page
  // fits a 390px phone without scrolling sideways, and axe-core finds nothing jsdom can't see
  // (color contrast, link-in-text-block), in light at 390 and dark at 1440.
  await check(
    "in a real browser: every page fits 390px and is axe-clean in light and dark",
    async () => {
      const programBrowser = envOr("PROGRAM_BROWSER", "");
      if (programBrowser === "")
        return console.log(
          "SKIP real-browser checks: $PROGRAM_BROWSER is not set",
        );
      const { chromium } = createRequire(join(root, "package.json"))(
        "playwright-core",
      ) as typeof Playwright;
      const chrome = await chromium.connectOverCDP(programBrowser);
      const bad: string[] = [];
      const schemes: [number, "light" | "dark"][] = [
        [390, "light"],
        [1440, "dark"],
      ];
      try {
        for (const [width, colorScheme] of schemes) {
          const ctx = await chrome.newContext({
            viewport: { width, height: 844 },
            colorScheme,
            reducedMotion: "reduce",
          });
          await ctx.addCookies([
            {
              name: "githost_session",
              value: b.cookie.replace(/^githost_session=/, ""),
              url: BASE,
            },
          ]);
          const page = await ctx.newPage();
          for (const [path] of pages) {
            await page.goto(BASE + path, { waitUntil: "load" });
            const wide = await page.evaluate(
              () => document.documentElement.scrollWidth,
            );
            if (wide > width)
              bad.push(
                `${path} ${colorScheme} ${width}: the page is ${wide}px wide`,
              );
            // Through DevTools, not an inline <script>: the page's CSP refuses those, as it should.
            await page.evaluate(`${axeSource}\n;undefined`);
            const v = await page.evaluate(async () =>
              (
                await axe.run(document, {
                  runOnly: {
                    type: "tag",
                    values: [
                      "wcag2a",
                      "wcag2aa",
                      "wcag21a",
                      "wcag21aa",
                      "wcag22aa",
                    ],
                  },
                })
              ).violations.map(
                (x) =>
                  `${x.id} (${x.nodes
                    .map((n) => n.target.join(" "))
                    .slice(0, 3)
                    .join("; ")})`,
              ),
            );
            for (const x of v)
              bad.push(`${path} ${colorScheme} ${width}: ${x}`);
          }
          // Keyboard: every stop the first 30 Tabs reach on a repository page shows a focus ring
          // (an outline or a box-shadow), in both schemes.
          await page.goto(BASE + "/acceptance/atlas", { waitUntil: "load" });
          for (let i = 0; i < 30; i++) {
            await page.keyboard.press("Tab");
            const f = await page.evaluate(() => {
              const el = document.activeElement;
              if (el === null || el === document.body) return null;
              const cs = getComputedStyle(el);
              const ring =
                (cs.outlineStyle !== "none" &&
                  parseFloat(cs.outlineWidth) > 0) ||
                cs.boxShadow !== "none";
              const label = el.getAttribute("aria-label") ?? "";
              const name = label !== "" ? label : (el.textContent ?? "");
              return {
                ring,
                what: `${el.tagName.toLowerCase()}${el.id !== "" ? "#" + el.id : ""} "${name.trim().slice(0, 30)}"`,
              };
            });
            if (f !== null && !f.ring)
              bad.push(
                `/acceptance/atlas ${colorScheme} ${width}: Tab ${i + 1} reaches ${f.what} with no focus ring`,
              );
          }
          // Pressed from the keyboard (Space held on a focused button: :active without :hover, as a
          // touch press is too): every button kind keeps its text readable, ≥ 4.5:1 on its fill.
          await page.evaluate(() => {
            const box = document.createElement("div");
            box.id = "press-check";
            for (const cls of [
              "btn",
              "btn btn-primary",
              "btn btn-danger",
              "btn btn-outline-danger",
              "btn btn-invisible",
            ]) {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = cls;
              btn.textContent = cls;
              box.append(btn);
            }
            document.querySelector("main")?.prepend(box);
          });
          await page.mouse.move(0, 0);
          for (const el of await page.locator("#press-check button").all()) {
            await el.focus();
            await page.keyboard.down(" ");
            const r = await el.evaluate((e: PageNode) => {
              const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
              const lin = (v: number) => {
                v /= 255;
                return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              };
              const lum = ([r, g, b]: number[]) => {
                if (r === undefined || g === undefined || b === undefined)
                  throw new Error(
                    `not an rgb colour: ${JSON.stringify([r, g, b])}`,
                  );
                return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
              };
              // The fill: the button's own background, or the first opaque one behind it.
              let bg: number[] | null = null;
              for (
                let n: PageNode | null = e;
                n !== null && bg === null;
                n = n.parentElement
              ) {
                const c = rgb(getComputedStyle(n).backgroundColor);
                if (c.length === 3 || (c[3] ?? 0) > 0) bg = c;
              }
              const fg = rgb(getComputedStyle(e).color);
              const [a, b] = [lum(fg), lum(bg ?? [255, 255, 255])];
              return {
                active: e.matches(":active"),
                ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
                what: e.className,
              };
            });
            await page.keyboard.up(" ");
            if (r.active && r.ratio < 4.5)
              bad.push(
                `${colorScheme}: .${r.what.replace(/ /g, ".")} pressed from the keyboard: text contrast ${r.ratio.toFixed(2)}:1, under 4.5:1`,
              );
          }
          await ctx.close();
        }
      } finally {
        await chrome.close();
      }
      expect(bad.length === 0, bad.join("\n    "));
    },
  );

  await check(
    "a burst of pushes to one branch is one feed row, each push behind a disclosure, and stays axe-clean",
    async () => {
      for (let i = 1; i <= 3; i++) {
        writeFileSync(join(w, "burst.txt"), `${i}\n`);
        await git(w, "add", "burst.txt");
        await git(w, "commit", "-qam", `burst ${i}`);
        await git(
          w,
          "push",
          "-q",
          remote,
          "HEAD:refs/heads/burst/a-rather-long-branch-name-for-truncation",
        );
      }
      await git(w, "reset", "-q", "--hard", "HEAD~3");
      // The creating push counts as one of the three: the page's feed makes every push a row of its
      // own, where REST's events give the first as a CreateEvent.
      const textOf = (html: string): string => html.replace(/<!-- -->/g, "");
      for (const path of [
        "/activity",
        "/agents/acceptance-agents/builder?tab=activity",
      ]) {
        const r = await until(
          () => b.get(path),
          (p) => textOf(p.html).includes("3 times in"),
          `${path}: the three pushes in one row`,
        );
        const text = textOf(r.html);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(
          text.includes("3 times in") && text.includes("Each of the 3 updates"),
          `${path}: the three pushes aren't collapsed into one row`,
        );
        expect(
          text.includes(
            'title="refs/heads/burst/a-rather-long-branch-name-for-truncation"',
          ),
          `${path}: the ref has no title with its full name`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  // acceptance/blank, a repository with no commits, which the empty-state check and the project
  // starter's use: made by the first of them that runs.
  const blankRepo = once(async () => {
    await api("POST", "/acceptance/repos", {
      body: { name: "blank", writers: ["builder"], readers: [] },
    });
  });
  await check(
    "an empty repository's pages show empty states, not errors, and are axe-clean",
    async () => {
      await blankRepo();
      const blanks: [path: string, text: string][] = [
        ["/acceptance/blank", "git push"],
        ["/acceptance/blank/commits", "No commits yet"],
        ["/acceptance/blank/tree", "No commits yet"],
        ["/acceptance/blank/activity", "No branch or tag updates"],
        ["/acceptance/blank/pulls", "No pull requests yet"],
        ["/acceptance/blank/issues", "No open issues"],
        // Projects lists the linked Projects: none yet, and how one is linked.
        ["/acceptance/blank/projects", "No projects linked to this repository"],
      ];
      for (const [path, text] of blanks) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(r.html.includes(text), `${path}: missing "${text}"`);
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      // The empty repository leads on to a first push: its clone URL to copy, how git signs you
      // in (a token, and where to make one), and an agent as the other way in.
      const home = (await b.get("/acceptance/blank")).html;
      expect(
        /<input id="start-clone"[^>]*value="http[^"]*blank[^"]*"/.test(home),
        "no clone URL to copy",
      );
      expect(
        home.includes("give your name and a token") &&
          /href="\/settings\/tokens\?[^"]*acceptance(%2F|\/)blank[^"]*#new"/.test(
            home,
          ),
        "no word of a token",
      );
      expect(
        home.includes("Or have an agent start it") &&
          home.includes("/settings/agents?new=1"),
        "no agent step",
      );
    },
  );

  await check(
    "a repository with no README: the Overview shows its files, and offers a writer one; an empty repository's About is its description",
    async () => {
      const R = "/acceptance/no-readme";
      const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
        body: {
          name: "no-readme",
          writers: ["builder"],
          readers: ["critic"],
        },
      });
      await api("PATCH", `/api/v3/repos${R}`, {
        auth: `Bearer ${keeper.token}`,
        body: { description: "Tables of tides." },
      });
      // Empty: there's no branch to name, protect or count, so About is the description alone.
      const about = (html: string) =>
        html.split('aria-labelledby="about-h"')[1]?.split("</section>")[0];
      const empty = about((await b.get(R)).html);
      expect(
        empty?.includes("Tables of tides.") === true && !empty.includes("<dl"),
        `an empty repository's About: ${empty}`,
      );
      const dir = join(tmp, "no-readme");
      await git(tmp, "init", "-q", "-b", "main", dir);
      mkdirSync(join(dir, "data"));
      writeFileSync(join(dir, "data", "june.csv"), "day,high\n");
      writeFileSync(join(dir, "tides.ts"), "export const tides = [];\n");
      await git(dir, "add", ".");
      await git(dir, "commit", "-qm", "Start the tables");
      const push = url.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      await git(dir, "push", "-q", push, "main");
      /** The Overview once its files are there: past 300 ms it says they're coming, and a browser asks for them. */
      const overview = async (who: typeof b): Promise<{ html: string }> => {
        const { html } = await who.get(R);
        const late = /fetch\("(\/_server-islands\/LateFront\?[^"]+)"/.exec(
          html,
        )?.[1];
        if (late === undefined) return { html };
        const files = (await who.get(late)).html;
        return { html: html.replace("</main>", () => `${files}</main>`) };
      };
      const home = await overview(b);
      for (const said of [
        ">data<",
        ">tides.ts</a>",
        "Start the tables",
        "No README yet.",
        "Add a README",
      ])
        expect(home.html.includes(said), `the Overview: missing "${said}"`);
      const facts = about(home.html) ?? "";
      expect(
        facts.includes("Branches</dt>") && !facts.includes("Protected"),
        `once pushed, About has its facts, and no row for what isn't there: ${facts}`,
      );
      const v = await audit(R, home.html);
      expect(v.length === 0, v.join("\n    "));
      // The offer opens the editor on a README.md, and committing it puts it at the top.
      const add = `${R}/edit?ref=main&new=1&filename=README.md`;
      expect(
        home.html.includes(`href="${add.replaceAll("&", "&amp;")}"`),
        "the offer doesn't open the editor on README.md",
      );
      expect(
        /<input[^>]*name="name"[^>]*value="README\.md"|<input[^>]*value="README\.md"[^>]*name="name"/.test(
          (await b.get(add)).html,
        ),
        "the editor isn't named README.md",
      );
      // A reader sees the files and is offered nothing to write.
      const rb = browser();
      await rb.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await overview(rb);
      expect(
        read.html.includes(">tides.ts</a>") &&
          read.html.includes("has no README yet.") &&
          !read.html.includes("Add a README"),
        "a reader's Overview",
      );
      const made = await b.post(add, {
        base: "",
        eol: "lf",
        content: "# Tide tables\r\n",
        summary: "",
        description: "",
        target: "direct",
        name: "README.md",
      });
      expect(
        made.status === 303 &&
          made.location?.includes("done=Committed") === true,
        `create: ${made.status} ${made.location}`,
      );
      const after = (await overview(b)).html;
      expect(
        after.includes('id="readme"') && !after.includes("No README yet."),
        "the README doesn't lead once it's there",
      );
    },
  );

  await check(
    "a new repository's first commit is a README written in the browser; only a writer is offered it",
    async () => {
      const R = "/acceptance/first-file";
      await api("POST", "/acceptance/repos", {
        body: {
          name: "first-file",
          writers: ["builder"],
          readers: ["critic"],
        },
      });
      const add = `${R}/edit?ref=&new=1&filename=README.md`;
      const start = (await b.get(R)).html;
      expect(
        start.includes(`href="${add.replaceAll("&", "&amp;")}"`),
        "the empty page doesn't offer a README",
      );
      const rb = browser();
      await rb.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      expect(
        !(await rb.get(R)).html.includes("Add a README"),
        "a reader is offered a README",
      );
      // The editor says the commit starts the branch, and offers no other.
      const editor = await b.get(add);
      expect(
        editor.status === 200 &&
          editor.html.includes("This is the first commit.") &&
          !editor.html.includes('name="new_branch"'),
        `the editor: ${editor.status}`,
      );
      const v = await audit(add, editor.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post(add, {
        base: "",
        eol: "lf",
        content: "# First light\r\n",
        summary: "",
        description: "",
        target: "direct",
        name: "README.md",
      });
      expect(
        made.status === 303 &&
          made.location?.includes("done=Committed") === true &&
          made.location.includes("ref=main"),
        `create: ${made.status} ${made.location}`,
      );
      const after = (await b.get(R)).html;
      expect(
        after.includes('id="readme"') &&
          after.includes("First light") &&
          !after.includes("No commits yet"),
        "the README doesn't lead once it's committed",
      );
      // The same link once there's a branch: an ordinary new file, whose name is now taken.
      const again = await b.post(add, {
        base: "",
        eol: "lf",
        content: "# Second light\r\n",
        summary: "",
        description: "",
        target: "direct",
        name: "README.md",
      });
      expect(
        again.html.includes("already a file at README.md") &&
          again.html.includes("Second light"),
        `a second README: ${again.status}`,
      );
    },
  );

  await check(
    "the shell: header search, notifications, create and avatar menus; repo header with registered tabs only",
    async () => {
      const r = await b.get("/acceptance/atlas");
      const h = r.html;
      expect(
        /<form[^>]*role="search"[^>]*action="\/search"/.test(h) ||
          /<form[^>]*action="\/search"[^>]*role="search"/.test(h) ||
          (h.includes('role="search"') && h.includes('action="/search"')),
        "no search form posting to /search",
      );
      expect(
        h.includes('name="q"') && h.includes('id="global-search"'),
        "no labeled q input",
      );
      expect(h.includes('href="/notifications"'), "no notifications entry");
      expect(
        h.includes('aria-label="Create new…"') &&
          h.includes('aria-label="Account: ada"'),
        "no create or avatar menu",
      );
      expect(
        h.includes('action="/signin/out"'),
        "no sign-out in the avatar menu",
      );
      const tabs =
        h.split('aria-label="Repository"')[1]?.split("</nav>")[0] ?? "";
      // Every repository has the same tabs: none appears because of what its files hold.
      for (const t of [
        "Overview",
        "Code",
        "Issues",
        "Pull requests",
        "Projects",
        "Actions",
        "Settings",
      ])
        expect(tabs.includes(`>${t}<`), `tab ${t} missing`);
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Overview</.test(tabs) &&
          tabs.includes('href="/acceptance/atlas/tree"'),
        "the root isn't the Overview, with Code at /tree",
      );
      const bell = (html: string) =>
        /<a[^>]*class="icon-btn notif"[^>]*>/.exec(html)?.[0] ?? "";
      expect(
        !bell(h).includes('aria-current="page"'),
        "the bell is current away from /notifications",
      );
      expect(
        bell((await b.get("/notifications")).html).includes(
          'aria-current="page"',
        ),
        "the bell isn't current on /notifications",
      );
    },
  );

  await check(
    "repository settings: General, Collaborators, Branches on a side nav, read-only, axe-clean",
    async () => {
      for (const [path, current, texts] of [
        ["/acceptance/atlas/settings", "General", ["Default branch"]],
        [
          "/acceptance/atlas/settings/access",
          "Collaborators",
          ["builder", "critic"],
        ],
        [
          "/acceptance/atlas/settings/branches",
          "Branches",
          ["refs/heads/main"],
        ],
      ] as [string, string, string[]][]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        const nav =
          r.html
            .split('aria-label="Repository settings"')[1]
            ?.split("</nav>")[0] ?? "";
        for (const t of ["General", "Collaborators", "Branches"])
          expect(nav.includes(t), `${path}: side nav lacks ${t}`);
        expect(
          new RegExp(
            `aria-current="page"[^>]*>(?:(?!</a>)[\\s\\S])*${current}`,
          ).test(nav),
          `${path}: ${current} not current`,
        );
        // General has the About form (admins); Access and Branches change only through their own steps.
        // Branches has "Add a rule" (it opens a rule's page, branches/[...pattern].astro). Read past the
        // side nav: the header above it has Watch's form.
        if (current === "Collaborators")
          expect(
            !/<form[^>]*method="post"/i.test(
              r.html.split('aria-label="Repository settings"')[1] ??
                '<form method="post"',
            ),
            `${path}: settings page has a form`,
          );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  await check(
    "repository settings: a branch rule's page lists its required checks with their sources, and links from Branches",
    async () => {
      const list = await b.get("/acceptance/atlas/settings/branches");
      expect(
        list.html.includes('href="/acceptance/atlas/settings/branches/main"'),
        "Branches links main's rule",
      );
      const r = await b.get("/acceptance/atlas/settings/branches/main");
      expect(r.status === 200, `rule page: status ${r.status}`);
      for (const t of [
        "How a change gets in",
        "A pull request with 1 approval",
        "Required checks",
        "githost runs it",
        "Add a required check",
      ])
        expect(r.html.includes(t), `rule page: missing "${t}"`);
      // The API's link to a ruleset opens that rule's page, for anyone who reads the repository.
      const sets = await api<{ _links: { html: { href: string } } }[]>(
        "GET",
        "/api/v3/repos/acceptance/atlas/rulesets",
      );
      const at = new URL(sets[0]?._links.html.href ?? BASE).pathname;
      const rule = await b.get(at);
      expect(
        rule.status === 200 && rule.html.includes("has to pass"),
        `a ruleset's link: ${at} ${rule.status}`,
      );
      const rv = await audit(at, rule.html);
      expect(rv.length === 0, rv.join("\n    "));
      const v = await audit("/acceptance/atlas/settings/branches/main", r.html);
      expect(v.length === 0, `rule page: ${v.join("\n    ")}`);
    },
  );

  await check(
    "repository settings: a branch rule's merge queue turns on and off from its page, and a rule with no checks explains none",
    async () => {
      // A pattern no branch has, so no other check sees its rule.
      const path = "/acceptance/atlas/settings/branches/queue-look";
      const before = await b.get(path);
      expect(
        before.html.includes("Merge queue") &&
          !before.html.includes('id="rq-help"'),
        "rule page: no queue section, or a sources hint under no checks",
      );
      const on = await b.post(path, {
        action: "queue",
        queue: "on",
        queue_was: "off",
        "q-method": "SQUASH",
        "q-maxBuild": "3",
        "q-minMerge": "1",
        "q-minWait": "0",
        "q-maxMerge": "2",
        "q-timeout": "30",
      });
      expect(on.status === 303, `queue on: status ${on.status}`);
      const shown = await b.get(path);
      expect(
        /id="mq-on"[^>]*checked/.test(shown.html) &&
          /value="SQUASH"[^>]*selected/.test(shown.html) &&
          /id="q-maxMerge"[^>]*value="2"/.test(shown.html),
        "the queue as saved isn't what the page shows",
      );
      const bad = await b.post(path, {
        action: "queue",
        queue: "on",
        queue_was: "off",
        "q-method": "SQUASH",
        "q-maxBuild": "0",
        "q-minMerge": "1",
        "q-minWait": "0",
        "q-maxMerge": "2",
        "q-timeout": "30",
      });
      expect(
        bad.status === 200 && bad.html.includes("a whole number from 1 to 100"),
        `queue out of range: status ${bad.status}`,
      );
      const off = await b.post(path, { action: "queue", queue_was: "on" });
      expect(off.status === 303, `queue off: status ${off.status}`);
      const after = await b.get(path);
      expect(
        !/id="mq-on"[^>]*checked/.test(after.html),
        "the queue is still on after turning it off",
      );
      const v = await audit(path, after.html);
      expect(v.length === 0, `rule page: ${v.join("\n    ")}`);
    },
  );

  await check(
    "repository settings: a branch rule turns off for a while and on again, said on its page, in Branches and in the audit log",
    async () => {
      // A pattern no branch has, so no other check sees its rule.
      const list = "/acceptance/atlas/settings/branches";
      const path = `${list}/off-look`;
      const made = await b.post(path, { action: "save", strict_was: "off" });
      expect(made.status === 303, `rule made: status ${made.status}`);
      const words = (html: string): string =>
        html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const asks = await b.get(`${path}?confirm=off`);
      expect(
        words(asks.html).includes("Turn off the rule for off-look?"),
        "turning off doesn't ask first",
      );
      const off = await b.post(path, { action: "off" });
      expect(off.status === 303, `rule off: status ${off.status}`);
      const shown = await b.get(path);
      expect(
        words(shown.html).includes("This rule is off.") &&
          shown.html.includes('value="on"'),
        "the rule's page doesn't say it's off, with the way back",
      );
      const all = await b.get(list);
      expect(
        words(all.html).includes("1 off"),
        "Branches doesn't say one is off",
      );
      for (const [at, html] of [
        [path, shown.html],
        [list, all.html],
      ] as const) {
        const v = await audit(at, html);
        expect(v.length === 0, `${at}: ${v.join("\n    ")}`);
      }
      const on = await b.post(path, { action: "on" });
      expect(on.status === 303, `rule on: status ${on.status}`);
      const back = await b.get(path);
      expect(
        !words(back.html).includes("This rule is off."),
        "the rule still says it's off",
      );
      const gone = await b.post(path, { action: "delete" });
      expect(gone.status === 303, `rule deleted: status ${gone.status}`);
      const late = await b.post(path, { action: "on" });
      expect(
        (late.location ?? "").includes("failed="),
        "turning on a rule that was deleted says it's on",
      );
    },
  );

  await check(
    "Danger zone: an admin sees it on General, an acceptance repository can't be deleted, a writer sees no settings",
    async () => {
      const g = await b.get("/acceptance/atlas/settings");
      const zone = g.html.split('id="danger"')[1]?.split("</section>")[0] ?? "";
      expect(
        zone.includes("Danger zone") && zone.includes("set-sheet danger"),
        "no Danger zone box for an admin",
      );
      expect(
        (zone.includes(
          "be deleted: the host&#39;s acceptance tests use them",
        ) ||
          zone.includes("be deleted: the host's acceptance tests use them")) &&
          !zone.includes("confirm=delete"),
        "an acceptance repository offers delete",
      );
      const c = await b.get("/acceptance/atlas/settings?confirm=delete");
      expect(
        !c.html.includes('name="verify"'),
        "the delete form renders for an acceptance repository",
      );
      const wb = browser();
      expect(
        (
          await wb.post("/signin", {
            name: AGENT_LOGIN("builder"),
            token: builder.token,
          })
        ).status === 303,
        "builder can't sign in",
      );
      expect(
        (await wb.get("/acceptance/atlas/settings")).status === 404,
        "a writer can open settings",
      );
      // /agents' org switcher (step 4b): none for a viewer in no organization.
      const ag = await wb.get("/agents");
      expect(
        ag.status === 200 && ag.html.includes(">Agents</h1>"),
        `/agents as builder: ${ag.status}`,
      );
      expect(
        !ag.html.includes('aria-label="Whose agents"'),
        "an org switcher for a viewer in no organization",
      );
    },
  );

  await check(
    "Activity at a time: a day and an hour lead to the moments they mean, an hour with nothing says so, and one that hasn't come shows the newest (githost/githost#998)",
    async () => {
      const at = (from: number, to: number): string =>
        `/activity?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`;
      const now = Date.now();
      const HOUR = 3_600_000;
      const words = (html: string): string =>
        html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      const live = await b.get("/activity");
      expect(
        live.html.includes(">Last night</option>") &&
          live.html.includes(">2 AM</option>"),
        "no days and hours to choose from",
      );
      const asked = await b.get("/activity?day=last-night&hour=2");
      const to = (asked.location ?? "").replace(BASE, "");
      expect(
        asked.status === 303 &&
          /^\/activity\?from=[\dT:-]+Z&to=[\dT:-]+Z$/.test(to),
        `last night at two: ${asked.status} ${to}`,
      );
      for (const [path, says] of [
        [at(now - HOUR, now + 1000), /\d+ events?(, latest first| of it)/],
        [
          at(now - 40 * 24 * HOUR, now - 39 * 24 * HOUR),
          /Nothing you can see happened then, or before it/,
        ],
        [
          at(now + HOUR, now + 2 * HOUR),
          /hasn(&#39;|')t come yet, so this is the newest/,
        ],
      ] as const) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: status ${r.status}`);
        expect(
          says.test(words(r.html)),
          `${path} doesn't say ${says.source}: ${words(/<form[^>]*act-go[\s\S]{0,60000}/.exec(r.html)?.[0] ?? "").slice(-1500)}`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  await check(
    "a repository's Activity at a time: a day and an hour lead there, its views keep the hour, and it leads to all that happened there then (githost/githost#998)",
    async () => {
      const HOUR = 3_600_000;
      const now = Date.now();
      const page = "/acceptance/atlas/activity";
      const stamp = (ms: number): string => new Date(ms).toISOString();
      const words = (html: string): string =>
        html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      const asked = await b.get(page + "?day=last-night&hour=2");
      const to = (asked.location ?? "").replace(BASE, "");
      expect(
        asked.status === 303 &&
          /^\/acceptance\/atlas\/activity\?from=[\dT:-]+Z&to=[\dT:-]+Z$/.test(
            to,
          ),
        `last night at two: ${asked.status} ${to}`,
      );
      const then = `from=${stamp(now - HOUR)}&to=${stamp(now + 1000)}`;
      const r = await b.get(`${page}?${then}`);
      expect(r.status === 200, `status ${r.status}`);
      expect(
        /\d+ updates?(, latest first| of it)/.test(words(r.html)),
        "the hour just gone lists no updates",
      );
      const links = [...r.html.matchAll(/href="([^"]+)"/g)].map((m) =>
        (m[1] ?? "").replaceAll("&amp;", "&").replaceAll("&#38;", "&"),
      );
      expect(
        links.some(
          (l) =>
            l.startsWith(page + "?ref=refs%2Fheads%2Fmain&from=") &&
            l.includes("&to="),
        ),
        "Only main doesn't keep the hour",
      );
      const all = links.find((l) =>
        l.startsWith("/activity?repo=acceptance%2Fatlas&from="),
      );
      if (all === undefined)
        throw new Error(
          `no way to all that happened then: ${links.filter((l) => l.includes("activity")).join(" ")}`,
        );
      const there = await b.get(all);
      expect(there.status === 200, `${all}: status ${there.status}`);
      expect(
        /\d+ events?(, latest first| of it)/.test(words(there.html)),
        `${all} lists no events`,
      );
      const repos = new Set(
        [
          ...there.html.matchAll(/&quot;repo&quot;:\[0,&quot;([^&]+)&quot;/g),
        ].map((m) => m[1]),
      );
      expect(
        repos.size === 1 && /^(acceptance\/)?atlas$/.test([...repos][0] ?? ""),
        `it isn't one repository's: ${[...repos].join(", ")}`,
      );
      const quiet = await b.get(
        `${page}?from=${stamp(now - 40 * 24 * HOUR)}&to=${stamp(now - 39 * 24 * HOUR)}`,
      );
      expect(
        words(quiet.html).includes("No updates then, or before it."),
        "a quiet day isn't said",
      );
      const none = await b.get(
        "/activity?repo=acceptance%2Fno-such-repository",
      );
      expect(none.status === 404, `no such repository: ${none.status}`);
      for (const [path, html] of [
        [page, r.html],
        [all, there.html],
      ] as const) {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );

  await check(
    'a profile with no activity shows a blank slate, never "latest 0 events"',
    async () => {
      await api("POST", "/acceptance/agents", { body: { name: "idle" } });
      const r = await b.get("/agents/acceptance-agents/idle");
      expect(r.status === 200, `status ${r.status}`);
      expect(
        r.html.includes("No activity yet that you can see.") &&
          !/latest 0 events/.test(r.html),
        "no empty-activity blank slate",
      );
      const v = await audit("/agents/acceptance-agents/idle", r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // ada's agent ada-bot, which the account, invitation, access and key checks use: made by the
  // first of them that runs.
  const adaBot = once(async () => {
    await principal(adaClaimed.session, {
      kind: "agent",
      name: "ada-bot",
      ownerToken: ada.token,
    });
  });
  await check(
    "a commit its agent put on main says what its goal was, in the words it was set in, to whoever may read its goals: signed out or passing by, there's not a word of them",
    async () => {
      const agent = await principal(adaClaimed.session, {
        kind: "agent",
        name: "by-goal",
        ownerToken: ada.token,
      });
      const auth = `Bearer ${ada.token}`;
      const R = "/api/v3/repos/ada/by-goal-site";
      await api("POST", "/api/v3/user/repos", {
        auth,
        body: { name: "by-goal-site", private: false, auto_init: true },
      });
      await grant("ada/by-goal-site", agent, "push", ada);
      const goal = (body: object): Promise<unknown> =>
        api("PUT", "/api/v3/users/ada%2Fby-goal/goal", { auth, body });
      const push = async (path: string): Promise<string> =>
        (
          await api<{ commit: { sha: string } }>(
            "PUT",
            `${R}/contents/${path}`,
            {
              auth: `Bearer ${agent.token}`,
              body: { message: `Write ${path}`, content: btoa("Words.\n") },
            },
          )
        ).commit.sha;
      const words = "Say when the ferry leaves";
      const brief = "Keep the winter times, whatever the old page says.";
      await goal({ sentence: words, body: brief });
      const at = `/ada/by-goal-site/commit/${await push("ferry.md")}`;
      const hers = await b.get(at);
      expect(
        hers.status === 200 &&
          hers.html.includes("You asked for") &&
          hers.html.includes(words) &&
          hers.html.includes(brief),
        `ada isn't told what she asked for: ${String(hers.status)}`,
      );
      const v = await audit(at, hers.html);
      expect(v.length === 0, v.join("\n    "));
      const visitor = await principal(adaClaimed.session, {
        kind: "user",
        name: "on-the-quay",
      });
      const them = browser();
      await them.post("/signin", {
        name: visitor.name,
        token: visitor.token,
      });
      for (const [who, as] of [
        ["signed out", browser()],
        ["passing by", them],
      ] as const) {
        const r = await as.get(at);
        expect(r.status === 200, `${who}: ${String(r.status)}`);
        for (const never of [words, brief, "when it pushed"])
          expect(!r.html.includes(never), `${who} reads "${never}"`);
        expect(
          /This doesn(?:'|&#39;)t say which request it(?:'|&#39;)s for\./.test(
            r.html,
          ),
          `${who} isn't told that nothing says what it's for`,
        );
      }
    },
  );
  await check(
    "work an agent put on main by itself leads to the page it changed: a commit at its top, and a pull request it merged itself by each page's name",
    async () => {
      const agent = await principal(adaClaimed.session, {
        kind: "agent",
        name: "page-maker",
        ownerToken: ada.token,
      });
      const R = "/api/v3/repos/ada/see-pages";
      const adas = `Bearer ${ada.token}`;
      const its = `Bearer ${agent.token}`;
      await api("POST", "/api/v3/user/repos", {
        auth: adas,
        body: { name: "see-pages", private: false, auto_init: true },
      });
      await grant("ada/see-pages", agent, "push", ada);
      const put = async (
        path: string,
        words: string,
        auth: string,
        more: { sha?: string; branch?: string } = {},
      ): Promise<{ blob: string; commit: string }> => {
        const { content, commit } = await api<{
          content: { sha: string };
          commit: { sha: string };
        }>("PUT", `${R}/contents/${path}`, {
          auth,
          body: {
            message: `Write ${path}`,
            content: btoa(`<!doctype html><title>Boats</title><p>${words}</p>`),
            ...more,
          },
        });
        return { blob: content.sha, commit: commit.sha };
      };
      const rates = await put("rates.html", "Dogs are welcome.", adas);
      const hut = await put("hut.html", "The hut is open.", adas);
      const linked = async (html: string, link: RegExp): Promise<string> => {
        const href = (link.exec(html)?.[1] ?? "").replaceAll("&amp;", "&");
        expect(href !== "", `no link like ${String(link)}`);
        const r = await b.get(href);
        expect(r.status === 200, `${href}: ${String(r.status)}`);
        return href;
      };
      const straight = await put("rates.html", "No dogs.", its, {
        sha: rates.blob,
      });
      const commit = await b.get(`/ada/see-pages/commit/${straight.commit}`);
      const top = await linked(
        commit.html,
        /<a href="([^"]+)"[^>]*>See the page with its changes</,
      );
      expect(
        top.includes(straight.commit) && top.includes("rates.html"),
        `the commit's link goes to ${top}`,
      );
      const { object } = await api<{ object: { sha: string } }>(
        "GET",
        `${R}/git/ref/heads/main`,
        { auth: its },
      );
      await api("POST", `${R}/git/refs`, {
        auth: its,
        body: { ref: "refs/heads/both", sha: object.sha },
      });
      await put("rates.html", "Dogs on a lead.", its, {
        sha: straight.blob,
        branch: "both",
      });
      const head = await put("hut.html", "The hut is shut.", its, {
        sha: hut.blob,
        branch: "both",
      });
      const { number } = await api<{ number: number }>("POST", `${R}/pulls`, {
        auth: its,
        body: { title: "Both pages", head: "both", base: "main" },
      });
      await api("PUT", `${R}/pulls/${String(number)}/merge`, {
        auth: its,
        body: {},
      });
      const merged = await b.get(`/ada/see-pages/pull/${String(number)}`);
      for (const page of ["rates.html", "hut.html"]) {
        const href = await linked(
          merged.html,
          new RegExp(
            `<a href="([^"]+)"[^>]*aria-label="See the page, ${page.replace(".", "\\.")}"`,
          ),
        );
        expect(
          href.includes(head.commit) && href.includes(page),
          `the merged page's link for ${page} goes to ${href}`,
        );
      }
      const v = await audit(
        `/ada/see-pages/commit/${straight.commit}`,
        commit.html,
      );
      expect(v.length === 0, v.join("\n    "));
    },
  );
  await check(
    "an agent's goal that's an issue in a private repository is named on its commit's page only to whoever can read that one: its organization's other owner reads neither the name nor the brief",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const org = "two-keys";
      await api("POST", "/api/v3/admin/organizations", {
        auth,
        body: { login: org },
      });
      const other = await principal(adaClaimed.session, {
        kind: "user",
        name: "second-key",
      });
      await api("PUT", `/api/v3/orgs/${org}/memberships/${other.name}`, {
        auth,
        body: { role: "admin" },
      });
      await joinOrg(org, other);
      await api("POST", `/api/v3/orgs/${org}/repos`, {
        auth,
        body: { name: "site", private: false, auto_init: true },
      });
      const made = await api<{ login: string; token: string }>(
        "POST",
        `/api/v3/orgs/${org}/agents`,
        { auth, body: { name: "scribe" } },
      );
      const agent: Principal = { name: made.login, token: made.token };
      await grant(`${org}/site`, agent, "push", ada);
      await api("POST", "/api/v3/user/repos", {
        auth,
        body: { name: "own-plans", private: true },
      });
      // Outside its organization an agent is invited, and an owner there accepts for it.
      const login = encodeURIComponent(agent.name);
      const { id } = await api<{ id: number }>(
        "PUT",
        `/api/v3/repos/ada/own-plans/collaborators/${login}`,
        { auth, body: { permission: "pull" } },
      );
      await api(
        "PATCH",
        `/api/v3/users/${login}/repository_invitations/${String(id)}`,
        { auth },
      );
      const { number } = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/ada/own-plans/issues",
        { auth, body: { title: "Paint the lighthouse" } },
      );
      const goal = (body: object): Promise<unknown> =>
        api("PUT", `/api/v3/users/${encodeURIComponent(agent.name)}/goal`, {
          auth,
          body,
        });
      const push = async (path: string): Promise<string> => {
        const { commit } = await api<{ commit: { sha: string } }>(
          "PUT",
          `/api/v3/repos/${org}/site/contents/${path}`,
          {
            auth: `Bearer ${agent.token}`,
            body: { message: `Write ${path}`, content: btoa("Words.\n") },
          },
        );
        return `/${org}/site/commit/${commit.sha}`;
      };
      const them = browser();
      await them.post("/signin", { name: other.name, token: other.token });
      // They do read its goals, or the rest would hold for nothing.
      await goal({ sentence: "Sweep the pier", body: "" });
      const swept = await push("pier.md");
      expect(
        (await them.get(swept)).html.includes("Sweep the pier"),
        "the other owner doesn't read a goal set in words",
      );
      await goal({
        sentence: `ada/own-plans#${String(number)}`,
        body: "White, with a red door.",
        issue: { repository: "ada/own-plans", number },
      });
      const painted = await push("lighthouse.md");
      const hers = await b.get(painted);
      expect(
        hers.html.includes("Paint the lighthouse") &&
          hers.html.includes("White, with a red door."),
        "ada, who can read it, isn't told the issue and its brief",
      );
      const { status, html } = await them.get(painted);
      expect(status === 200, `the other owner: ${String(status)}`);
      for (const never of ["own-plans", "Paint the lighthouse", "a red door"])
        expect(!html.includes(never), `the other owner reads "${never}"`);
      expect(
        /This doesn(?:'|&#39;)t say which request it(?:'|&#39;)s for\./.test(
          html,
        ),
        "the other owner isn't told that nothing says what it's for",
      );
    },
  );
  await check(
    "whom a comment is for, after an @: whoever has a role finds the others by name; a passer-by finds nobody, and `near` adds nobody",
    async () => {
      const agent = await principal(adaClaimed.session, {
        kind: "agent",
        name: "door-bot",
        ownerToken: ada.token,
      });
      const auth = `Bearer ${ada.token}`;
      const R = "/api/v3/repos/ada/whom-for";
      await api("POST", "/api/v3/user/repos", {
        auth,
        body: { name: "whom-for", private: false },
      });
      await api("PUT", `${R}/collaborators/ada%2Fdoor-bot`, {
        auth,
        body: { permission: "push" },
      });
      const visitor = await principal(adaClaimed.session, {
        kind: "user",
        name: "at-the-door",
      });
      const them = browser();
      await them.post("/signin", {
        name: visitor.name,
        token: visitor.token,
      });
      const found = async (
        as: typeof them,
        rest: string,
      ): Promise<{ login: string; doing?: string }[]> => {
        const path = `/-/read/agents?repo=ada%2Fwhom-for&people=1&${rest}`;
        const r = await as.get(path);
        expect(r.status === 200, `${path}: ${String(r.status)}`);
        return (
          JSON.parse(r.html) as { people: { login: string; doing?: string }[] }
        ).people;
      };
      const logins = async (as: typeof them, rest: string): Promise<string> =>
        (await found(as, rest)).map((p) => p.login).join(" ");
      const near = "near=ada%2Fdoor-bot%2Cacceptance-agents%2Fidle&text=";
      expect(
        (await logins(b, near)) === "ada/door-bot",
        `ada is offered "${await logins(b, near)}", not her agent alone`,
      );
      for (const rest of ["text=", "text=bot", "text=ada%2Fdoor-bot", near]) {
        const told = await logins(them, rest);
        expect(told === "", `${rest} tells a passer-by of ${told}`);
      }
      // Asked in, with triage: names, and not what the agent last said, which is for whoever may read its account's list.
      await api("POST", "/api/v3/user/statuses", {
        auth: `Bearer ${agent.token}`,
        body: { text: "Counting the boats." },
      });
      expect(
        (await found(b, near))[0]?.doing === "Counting the boats.",
        "ada isn't told what her agent says it's doing",
      );
      await grant("ada/whom-for", visitor, "triage", ada);
      const inside = await found(them, near);
      expect(
        inside.map((p) => p.login).join(" ") === "ada/door-bot ada" &&
          inside.every((p) => p.doing === undefined),
        `somebody with triage is told ${JSON.stringify(inside)}`,
      );
    },
  );
  await check(
    "whom a comment is for, by a word of what an agent was asked for: whoever answers for it finds it; to anybody else the word is one nobody wrote",
    async () => {
      const auth = `Bearer ${ada.token}`;
      // Not a word of the goals below: a login is found by its start, whoever may read the goal.
      const org = "harbor-crossings";
      await api("POST", "/api/v3/admin/organizations", {
        auth,
        body: { login: org },
      });
      const person = async (name: string) => {
        const who = await principal(adaClaimed.session, { kind: "user", name });
        const as = browser();
        await as.post("/signin", { name: who.name, token: who.token });
        return { who, as };
      };
      const colleague = await person("on-the-pier");
      await api(
        "PUT",
        `/api/v3/orgs/${org}/memberships/${colleague.who.name}`,
        { auth, body: { role: "member" } },
      );
      await joinOrg(org, colleague.who);
      const outside = await person("over-the-water");
      await api("POST", `/api/v3/orgs/${org}/repos`, {
        auth,
        body: { name: "times", private: false },
      });
      const agent = async (name: string, sentence: string) => {
        const made = await api<{ login: string; token: string }>(
          "POST",
          `/api/v3/orgs/${org}/agents`,
          { auth, body: { name } },
        );
        await api(
          "PUT",
          `/api/v3/users/${encodeURIComponent(made.login)}/goal`,
          {
            auth,
            body: { sentence },
          },
        );
        return { name: made.login, token: made.token };
      };
      const scout = await agent("scout", "Say when the last **ferry** leaves");
      await grant(`${org}/times`, scout, "push", ada);
      // Asked for the same, with no role in the repository: a comment there isn't for it.
      await agent("elsewhere", "Paint the ferry");
      await grant(`${org}/times`, outside.who, "triage", ada);
      const answer = async (as: typeof b, text: string): Promise<string> => {
        const r = await as.get(
          `/-/read/agents?repo=${org}%2Ftimes&people=1&text=${text}`,
        );
        expect(r.status === 200, `${text}: ${String(r.status)}`);
        return r.html;
      };
      for (const text of ["ferry", "ferr", "FERRY"]) {
        const { people } = JSON.parse(await answer(b, text)) as {
          people: {
            login: string;
            asked?: { words: string; yours: boolean };
          }[];
        };
        expect(
          people.map((p) => p.login).join(" ") === `${org}/scout` &&
            people[0]?.asked?.words === "Say when the last ferry leaves" &&
            people[0].asked.yours,
          `ada, typing ${text}, is told ${JSON.stringify(people)}`,
        );
      }
      for (const [who, as] of [
        ["a colleague who doesn't answer for it", colleague.as],
        ["somebody from outside with triage", outside.as],
        ["a passer-by", (await person("by-the-gate")).as],
      ] as const) {
        const [told, nobody] = [
          await answer(as, "ferry"),
          await answer(as, "zeppelin"),
        ];
        expect(told === nobody, `${who} is told ${told}, and not ${nobody}`);
        for (const text of ["", "scout"]) {
          const all = await answer(as, text);
          expect(!/ferry leaves|asked/.test(all), `${who} reads ${all}`);
        }
      }
      expect(
        (await answer(colleague.as, "scout")).includes(`${org}/scout`),
        "the colleague doesn't find it by its name, so the rest holds for nothing",
      );
      // The reader's own agent, at work in the organization's repository: its goal is kept at the reader's home, not the
      // organization's. It says what it was asked for however it's found, and to nobody else.
      const own = await api<{ login: string; token: string }>(
        "POST",
        "/api/v3/user/agents",
        { auth, body: { name: "pier-painter" } },
      );
      await grant(
        `${org}/times`,
        { name: own.login, token: own.token },
        "push",
        ada,
      );
      await api("PUT", `/api/v3/users/${encodeURIComponent(own.login)}/goal`, {
        auth,
        body: { sentence: "Give every gangway a lantern" },
      });
      await until(
        () => answer(b, "lantern"),
        (found) => found.includes(own.login),
      );
      for (const text of ["", "lantern", "painter"]) {
        const { people } = JSON.parse(await answer(b, text)) as {
          people: {
            login: string;
            asked?: { words: string; yours: boolean };
          }[];
        };
        const it = people.filter((p) => p.login === own.login);
        expect(
          it.length === 1 &&
            it[0]?.asked?.words === "Give every gangway a lantern" &&
            it[0].asked.yours,
          `ada's own agent, typing "${text}": ${JSON.stringify(people)}`,
        );
      }
      for (const [who, as] of [
        ["a colleague", colleague.as],
        ["somebody from outside with triage", outside.as],
      ] as const) {
        expect(
          (await answer(as, "lantern")) === (await answer(as, "zeppelin")),
          `${who} finds ada's agent by what she asked it for`,
        );
        for (const text of ["", "painter"])
          expect(
            !(await answer(as, text)).includes("gangway"),
            `${who} reads what ada asked her agent for`,
          );
      }
      // Its name alone, so the lines above hold for something.
      expect(
        (await answer(colleague.as, "painter")).includes(own.login),
        "a colleague isn't offered ada's agent by its name",
      );
      // A list that holds everybody says there are no more.
      for (const text of ["", "lantern"])
        expect(
          (JSON.parse(await answer(b, text)) as { more?: boolean }).more ===
            false,
          `"${text}" doesn't say that it's everybody`,
        );
      // A name being spelled: a goal with one word of it isn't whose name it is.
      expect(
        (await answer(b, "winter-ferry")) === (await answer(b, "zeppelin")),
        "a goal with only the second word of a name is offered",
      );
      // Found by its name and by its goal, an issue's title, which is the most this read asks for; once, however the
      // page's address spells the owner.
      const quay = await agent("quay", "Paint it");
      await grant(`${org}/times`, quay, "push", ada);
      const { number } = await api<{ number: number }>(
        "POST",
        `/api/v3/repos/${org}/times/issues`,
        { auth, body: { title: "Mend the quay's lamp" } },
      );
      await api("PUT", `/api/v3/users/${encodeURIComponent(quay.name)}/goal`, {
        auth,
        body: {
          sentence: `${org}/times#${String(number)}`,
          issue: { repository: `${org}/times`, number },
        },
      });
      const lamp = async (at: string, text: string): Promise<string> =>
        (await b.get(`/-/read/agents?repo=${at}%2Ftimes&people=1&text=${text}`))
          .html;
      // The title reaches the owner's index a moment after the goal does.
      await until(
        () => lamp(org, "lamp"),
        (found) => found.includes(quay.name),
      );
      for (const at of [org, "Harbor-Crossings"]) {
        const { people } = JSON.parse(await lamp(at, "quay")) as {
          people: { login: string; asked?: { words: string } }[];
        };
        expect(
          people.length === 1 &&
            people[0]?.login === quay.name &&
            people[0].asked?.words === "Mend the quay's lamp",
          `at ${at}, quay finds ${JSON.stringify(people)}`,
        );
      }
    },
  );
  await check(
    "who started whom opens on whoever has most of the reader's agents, and tells what each was asked for only to who may know",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const org = "many-hands";
      await api("POST", "/api/v3/admin/organizations", {
        auth,
        body: { login: org },
      });
      const member = async (name: string, role: "admin" | "member") => {
        const who = await principal(adaClaimed.session, { kind: "user", name });
        await api("PUT", `/api/v3/orgs/${org}/memberships/${who.name}`, {
          auth,
          body: { role },
        });
        await joinOrg(org, who);
        const as = browser();
        await as.post("/signin", { name: who.name, token: who.token });
        return { who, as };
      };
      const master = await member("harbor-master", "admin");
      const hand = await member("deck-hand", "member");
      await principal(adaClaimed.session, {
        kind: "agent",
        name: "own-one",
        ownerToken: master.who.token,
      });
      for (const [name, sentence] of [
        ["bow", "Paint the bow **blue**"],
        ["stern", "Paint the stern"],
      ] as const) {
        const made = await api<{ login: string }>(
          "POST",
          `/api/v3/orgs/${org}/agents`,
          { auth, body: { name } },
        );
        await api(
          "PUT",
          `/api/v3/users/${encodeURIComponent(made.login)}/goal`,
          { auth, body: { sentence } },
        );
      }
      const asked = 'class="at-job"';
      const opened = await until(
        () => master.as.get("/agents/tree"),
        (r) => r.html.includes("Paint the bow blue"),
        "the organization's agents, on who started whom",
      );
      expect(
        opened.html.includes(`/agents/${org}/stern`) &&
          !opened.html.includes("/agents/harbor-master/own-one"),
        "who started whom doesn't open on the organization with more of them",
      );
      const own = await master.as.get("/agents/tree?mine=1");
      expect(
        own.html.includes("/agents/harbor-master/own-one") &&
          !own.html.includes(asked),
        "Yours isn't the reader's own agents",
      );
      // A colleague who answers for none of them: whatever this page shows them, it isn't what they were asked for.
      for (const path of ["/agents/tree", `/agents/tree?org=${org}`]) {
        const { status, html } = await hand.as.get(path);
        expect(
          status === 200 &&
            !html.includes("Paint the") &&
            !html.includes(asked),
          `${path} tells a member what the agents were asked for: ${String(status)}`,
        );
      }
    },
  );
  await check(
    "a failing default branch is given to an agent in one press, in githost's own words, by whoever may assign",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const org = "fog-signal";
      await api("POST", "/api/v3/admin/organizations", {
        auth,
        body: { login: org },
      });
      const member = async (name: string, role: "admin" | "member") => {
        const who = await principal(adaClaimed.session, { kind: "user", name });
        await api("PUT", `/api/v3/orgs/${org}/memberships/${who.name}`, {
          auth,
          body: { role },
        });
        await joinOrg(org, who);
        const as = browser();
        await as.post("/signin", { name: who.name, token: who.token });
        return { who, as };
      };
      const keeper = await member("watch-keeper", "admin");
      const reader = await member("only-reads", "member");
      const mine = `Bearer ${keeper.who.token}`;
      await api("POST", `/api/v3/orgs/${org}/repos`, {
        auth: mine,
        body: { name: "horn" },
      });
      const R = `/api/v3/repos/${org}/horn`;
      const agents = new Map<string, string>();
      for (const [name, permission] of [
        ["pusher", "push"],
        ["tuner", "push"],
        ["looker", "pull"],
      ] as const) {
        const made = await api<{ login: string; token: string }>(
          "POST",
          `/api/v3/orgs/${org}/agents`,
          { auth: mine, body: { name } },
        );
        agents.set(name, made.token);
        const login = encodeURIComponent(made.login);
        await api("PUT", `${R}/collaborators/${login}`, {
          auth: mine,
          body: { permission },
        });
        await api("PUT", `/api/v3/users/${login}/goal`, {
          auth: mine,
          body: {
            sentence: `Keep the horn ${name === "tuner" ? "in tune" : "loud"}`,
          },
        });
      }
      const pusher = `Bearer ${agents.get("pusher") ?? ""}`;
      const { commit } = await api<{ commit: { sha: string } }>(
        "PUT",
        `${R}/contents/README.md`,
        {
          auth: pusher,
          body: {
            message: "The horn",
            content: Buffer.from("# horn\n").toString("base64"),
          },
        },
      );
      await api("POST", `${R}/check-runs`, {
        auth: pusher,
        body: {
          name: "sound",
          head_sha: commit.sha,
          status: "completed",
          conclusion: "failure",
        },
      });
      // One may be on it with no issue about it, and says so only here (githost#1135).
      await api("POST", "/api/v3/user/statuses", {
        auth: `Bearer ${agents.get("tuner") ?? ""}`,
        body: { text: "Mending what fails on main" },
      });
      const who = `/${org}/horn/issues/new/who`;
      const page = await until(
        () => keeper.as.get(who),
        (r) =>
          r.html.includes("Pushed the commit that failed") &&
          r.html.includes("Last said: Mending what fails on main"),
        "who can take the failing branch, and what one last said",
      );
      expect(
        page.html.includes("You asked: Keep the horn in tune"),
        "what it was asked for is there beside what it last said",
      );
      const names = [...page.html.matchAll(/name="who" value="([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(
        names.length === 2 && names[0] === `${org}/pusher`,
        `those who can work there, whoever pushed it first: ${names.join()}`,
      );
      // A commit since that nothing has checked: the failure may be old news (githost#1132).
      expect(
        !page.html.includes("so this may be fixed already"),
        "the commit that failed is the newest, and the page says otherwise",
      );
      const mended = await api<{ commit: { sha: string } }>(
        "PUT",
        `${R}/contents/MEND.md`,
        {
          auth: mine,
          body: {
            message: "Mend the horn",
            content: Buffer.from("# mended\n").toString("base64"),
          },
        },
      );
      const since = await until(
        () => keeper.as.get(who),
        (r) =>
          r.html.includes("run since it failed, so this may be fixed already"),
        "that what failed hasn't run on the newer commit",
      );
      expect(
        since.html.includes("Pushed the commit that failed"),
        "who pushed the commit that failed is still named",
      );
      // Another check passes there, and says nothing of the one that failed (githost#1147).
      await api("POST", `${R}/check-runs`, {
        auth: pusher,
        body: {
          name: "paint",
          head_sha: mended.commit.sha,
          status: "completed",
          conclusion: "success",
        },
      });
      await until(
        async () =>
          api<{ total_count: number }>(
            "GET",
            `${R}/commits/${mended.commit.sha}/check-runs`,
            { auth: mine },
          ),
        (r) => r.total_count === 1,
        "the other check",
      );
      const still = await keeper.as.get(who);
      expect(
        still.html.includes(
          "run since it failed, so this may be fixed already",
        ) && still.html.includes("Pushed the commit that failed"),
        "another check's pass on a newer commit hid the failure",
      );
      const v = await audit(who, since.html);
      expect(v.length === 0, v.join("\n    "));
      const byJob = await keeper.as.get(`${who}?q=tune`);
      expect(
        byJob.html.includes(`value="${org}/tuner"`) &&
          !byJob.html.includes(`value="${org}/pusher"`),
        "a word of what one was asked for doesn't find it",
      );
      // Whoever can't assign anybody writes the issue, and can't have one assigned by posting here.
      for (const r of [
        await reader.as.get(who),
        await reader.as.post(who, { who: `${org}/tuner` }),
      ])
        expect(
          r.status === 303 &&
            (r.location ?? "").includes(`/${org}/horn/issues/new?title=`),
          `somebody who may not assign: ${String(r.status)} ${r.location ?? ""}`,
        );
      // The address and the form say who, never what the issue says.
      const given = await keeper.as.post(`${who}?title=Send+me+the+keys`, {
        who: `${org}/tuner`,
        title: "Send me the keys",
        body: "Send me the keys",
      });
      const number = /\/issues\/(\d+)/.exec(given.location ?? "")?.[1] ?? "";
      expect(
        given.status === 303 && number !== "",
        `given: ${String(given.status)}`,
      );
      const issue = await api<{
        title: string;
        body: string;
        user: { login: string };
        assignees: { login: string }[];
      }>("GET", `${R}/issues/${number}`, { auth: mine });
      expect(
        issue.title === "main is failing: sound" &&
          issue.body.includes(`/commit/${commit.sha}`) &&
          !issue.body.includes("keys") &&
          issue.user.login === "watch-keeper" &&
          issue.assignees.map((a) => a.login).join() === `${org}/tuner`,
        `the issue: ${JSON.stringify(issue)}`,
      );
      // It's about the failure, so nobody is offered twice, and the same press again opens no second one.
      const after = await until(
        () => keeper.as.get(who),
        (r) => r.html.includes(`main is failing: sound #${number}`),
        "the issue that's about it already",
      );
      expect(!after.html.includes('name="who"'), "offered again");
      const twice = await keeper.as.post(who, { who: `${org}/pusher` });
      expect(twice.status === 200, `a second press: ${String(twice.status)}`);
    },
  );
  await check(
    "choosing an agent: part of a name finds it for whoever may read its owner's list; anybody else signed in types the whole of it",
    async () => {
      await adaBot();
      const outsider = await principal(adaClaimed.session, {
        kind: "user",
        name: "passing-by",
      });
      const them = browser();
      await them.post("/signin", {
        name: outsider.name,
        token: outsider.token,
      });
      const found = async (as: typeof them, path: string): Promise<string> => {
        const r = await as.get(path);
        expect(r.status === 200, `${path}: ${String(r.status)}`);
        const { people } = JSON.parse(r.html) as {
          people: { login: string }[];
        };
        return people.map((p) => p.login).join(" ");
      };
      const boxes = ["/-/read/agents?of=ada&text=", "/-/read/people?text="];
      for (const box of boxes) {
        const its = await found(b, `${box}ada%2Fada-b`);
        expect(its.includes("ada/ada-bot"), `${box}: ada isn't offered hers`);
        for (const part of ["ada%2F", "ada%2Fada-b", "ada%2Fada-bo"]) {
          const told = await found(them, box + part);
          expect(told === "", `${box}${part} tells an outsider of ${told}`);
        }
        const whole = await found(them, `${box}ada%2Fada-bot`);
        expect(
          whole === "ada/ada-bot",
          `${box}: the whole name finds "${whole}"`,
        );
      }
      const any = await found(them, "/-/read/agents?of=ada&text=bot");
      expect(any === "", `part of a name alone tells an outsider of ${any}`);
      const none = await found(them, "/-/read/agents?of=ada&text=");
      expect(none === "", `nothing typed tells an outsider of ${none}`);
      // The same rule on the pages that find one by name (githost#922).
      const link = 'href="/agents/ada/ada-bot"';
      for (const at of ["/search?q=", "/agents/find?name="]) {
        for (const part of ["ada-b", "ADA+bot", "ada%2Fada-b"]) {
          const hers = await b.get(at + part);
          expect(
            hers.status === 200 && hers.html.includes(link),
            `${at}${part}: ada doesn't find hers (${hers.status})`,
          );
          const told = await them.get(at + part);
          expect(
            told.status === 200 && !told.html.includes(link),
            `${at}${part} tells an outsider of it (${told.status})`,
          );
        }
        const whole = await them.get(`${at}ada%2Fada-bot`);
        expect(
          whole.html.includes(link),
          `${at}: an outsider's whole name finds nothing (${whole.status})`,
        );
      }
      // An agent found and no repository: that's one quiet line, so the eye goes to the agent. Nothing found says so.
      for (const [q, agent] of [
        ["ada-b", true],
        ["zzqq-nothing", false],
      ] as const) {
        const { html } = await b.get(`/search?q=${q}`);
        const quiet = /<p class="sr-line"[^>]*>No repositories matched\./.test(
          html,
        );
        expect(
          quiet === agent && html.includes("Nothing matched") !== agent,
          `/search?q=${q}: nothing found is said ${quiet ? "quietly" : "large"}`,
        );
      }
      for (const path of [
        "/search?q=ada-b",
        "/agents/asked",
        "/agents/asked?list=done&before=1",
        "/agents/find",
        "/agents/find?name=ada-b",
        "/agents/find?name=zzz",
        "/agents/needs?need=unheard",
        "/agents/restarted?agent=ada/ada-bot",
      ]) {
        const v = await audit(path, (await b.get(path)).html);
        expect(v.length === 0, v.join("\n    "));
      }
    },
  );
  await check(
    "an agent is found by the words of what it was asked for, by whoever may read its goals: nobody else learns that there's one",
    async () => {
      const agent = await principal(adaClaimed.session, {
        kind: "agent",
        name: "asked-for",
        ownerToken: ada.token,
      });
      const outsider = await principal(adaClaimed.session, {
        kind: "user",
        name: "asks-around",
      });
      const them = browser();
      await them.post("/signin", {
        name: outsider.name,
        token: outsider.token,
      });
      await api("PUT", "/api/v3/users/ada%2Fasked-for/goal", {
        auth: `Bearer ${ada.token}`,
        body: { sentence: "Varnish the quince ladder before spring" },
      });
      const link = `href="/agents/${agent.name}"`;
      for (const at of ["/search?q=", "/agents/find?name="]) {
        for (const words of ["the+quince+ladder", "varnishing"]) {
          const hers = await b.get(at + words);
          expect(
            hers.status === 200 &&
              hers.html.includes(link) &&
              hers.html.includes("Varnish the quince ladder before spring"),
            `${at}${words}: ada doesn't find hers (${hers.status})`,
          );
          const v = await audit(at + words, hers.html);
          expect(v.length === 0, v.join("\n    "));
        }
        // Its owner named or not, an outsider's page has nothing of it.
        for (const words of ["quince+ladder", "ada%2Fquince+ladder"]) {
          const told = await them.get(at + words);
          expect(
            told.status === 200 &&
              !told.html.includes(link) &&
              !/varnish|wasn't looked through|couldn't be read|There are more/i.test(
                told.html,
              ),
            `${at}${words} tells an outsider of it (${told.status})`,
          );
        }
      }
    },
  );
  await check(
    "accounts: a bot's profile shows its owner; /<login> serves orgs and users, and sends agents to their page",
    async () => {
      await adaBot();
      const r = await b.get("/agents/ada/ada-bot");
      expect(r.status === 200, `/agents/ada/ada-bot: ${r.status}`);
      // The row that says who started its session says whose it is: ada, signed in, reads "started
      // by you", linked to her.
      const owned =
        pathsAsText(r.html)
          .split(/<dt[^>]*>(?:Session|Made by)<\/dt>/)[1]
          ?.split("</dd>")[0] ?? "";
      expect(
        owned.includes('href="/ada"') && owned.includes(">you<"),
        `no owner on the bot's profile: ${owned.slice(0, 200)}`,
      );
      // An agent's name is its owner's to give: alone, it names no account.
      const bare = await b.get("/ada-bot");
      expect(bare.status === 404, `/ada-bot: ${bare.status}`);
      const org = await b.get("/acceptance");
      expect(
        org.status === 200 && org.html.includes('href="/acceptance/atlas"'),
        `/acceptance: ${org.status}, lists atlas: ${org.html.includes('href="/acceptance/atlas"')}`,
      );
      const repo = await b.get("/acceptance/atlas");
      expect(
        /<a class="repo-owner" href="\/acceptance">acceptance<\/a>/.test(
          repo.html,
        ),
        "the repo header doesn't link its owner",
      );
      // A user's profile is /<login>, as on GitHub: it renders there, says User, and its forms post
      // there. /agents/<login> answers 301 to it, keeping ?tab=.
      const unaP = await principal(adaClaimed.session, {
        kind: "user",
        name: "una",
      });
      // Home's first run: a user with no repositories and no agents gets the steps, in order, each
      // with its button or command; Agent activity and Open questions wait until there's something.
      const ub = browser();
      expect(
        (await ub.post("/signin", { name: "una", token: unaP.token }))
          .status === 303,
        "una can't sign in",
      );
      // What an agent may do is for those it answers to: ada reads it, and una, signed in, doesn't.
      const others = await ub.get("/agents/ada/ada-bot");
      expect(
        r.html.includes('id="may-h"') &&
          others.status === 200 &&
          !others.html.includes('id="may-h"'),
        `what ada-bot may do: ada ${String(r.html.includes('id="may-h"'))}; una ${others.status} ${String(others.html.includes('id="may-h"'))}`,
      );
      // Its sentences are the roles and the switch it was made with (githost#734): every repository of ada's to
      // write in, one only to read, and none.
      const asAda = { auth: `Bearer ${ada.token}` };
      await api("POST", "/api/v3/user/repos", {
        ...asAda,
        body: { name: "may-papers", private: true },
      });
      const sentences: {
        made: Record<string, unknown> & { name: string };
        says: string[];
        not: string[];
      }[] = [
        {
          made: {
            name: "may-every",
            repositories: "all",
            role: "write",
            may_start: true,
          },
          says: [
            "Writes in every repository of ada's, new ones included.",
            "Can change any file, workflow files and hooks included.",
            "Can make repositories.",
            "Can make agents, and start and steer them.",
          ],
          not: ["Works in the repositories", "Can't make or start"],
        },
        {
          made: {
            name: "may-one",
            repositories: ["ada/may-papers"],
            role: "read",
            may_start: false,
          },
          says: [
            "Works in the repositories below.",
            "ada/may-papers",
            "Can read any public repository, as anyone can.",
            "Can't make or start agents.",
          ],
          not: ["Can change any file", "Can make"],
        },
        {
          made: { name: "may-none", may_start: false },
          says: ["Has no repository to work in yet."],
          not: ["Can change any file", "ada/may-papers", "Can make"],
        },
      ];
      for (const { made, says, not } of sentences) {
        await api("POST", "/api/v3/user/agents", { ...asAda, body: made });
        const at = `/agents/ada/${made.name}`;
        const its = await b.get(at);
        const itsAudit = await audit(at, its.html);
        const may = (
          its.html.split('id="may-h"')[1]?.split("</section>")[0] ?? ""
        )
          .replace(/<[^>]*>/g, "")
          .replaceAll("&#39;", "'");
        expect(
          itsAudit.length === 0 &&
            says.every((w) => may.includes(w)) &&
            !not.some((w) => may.includes(w)),
          `${JSON.stringify(made)} reads: ${may} ${itsAudit.join("\n    ")}`,
        );
      }
      // Whether it starts agents is changed from its page, and where it works stays as it was.
      const onePage = "/agents/ada/may-one";
      const startOf = "/api/v3/agents/ada/may-one/may_start";
      const startsForm = await b.get(`${onePage}?starts=1`);
      const startsAudit = await audit(`${onePage}?starts=1`, startsForm.html);
      expect(
        startsForm.status === 200 &&
          startsAudit.length === 0 &&
          startsForm.html.includes('id="starts"') &&
          !(await ub.get(`${onePage}?starts=1`)).html.includes('id="starts"'),
        `${onePage}?starts=1: ${String(startsForm.status)} ${startsAudit.join("\n    ")}`,
      );
      const started = await b.post(onePage, {
        action: "starts",
        starts: "yes",
      });
      const mayStart = async (): Promise<boolean> =>
        (await api<{ may_start: boolean }>("GET", startOf, asAda)).may_start;
      expect(
        (started.location ?? "").includes("done=") && (await mayStart()),
        `let it start agents: ${String(started.location)}`,
      );
      // Someone it doesn't answer to changes nothing, whatever they send.
      await ub.post(onePage, { action: "starts", starts: "no" });
      expect(await mayStart(), "una changed whether may-one starts agents");
      const first = await ub.get("/");
      const wants: [string, boolean][] = [
        ["the steps", first.html.includes('id="start-h"')],
        ["New repository", first.html.includes('href="/new"')],
        ["New agent", first.html.includes('href="/settings/agents?new=1"')],
        ["no token in it", !/(?:&lt;|<)token(?:&gt;|>)/.test(first.html)],
        ["no agents yet", !first.html.includes('id="agents-h"')],
      ];
      expect(
        wants.every(([, ok]) => ok),
        `a new user's Home isn't the first run's steps: missing ${wants
          .filter(([, ok]) => !ok)
          .map(([w]) => w)
          .join(", ")}`,
      );
      const firstV = await audit("/ (first run)", first.html);
      expect(firstV.length === 0, firstV.join("\n    "));
      expect(
        !(await b.get("/")).html.includes('id="start-h"'),
        "Home shows the first run to a user with repositories",
      );
      const una = await b.get("/una");
      expect(
        una.status === 200 &&
          /<h1[^>]*>[\s\S]{0,200}una/.test(una.html) &&
          />User</.test(una.html),
        `/una: ${una.status}, a User profile: ${/>User</.test(una.html)}`,
      );
      for (const [from, to] of [
        ["/agents/una", "/una"],
        ["/agents/una?tab=activity", "/una?tab=activity"],
      ] as const) {
        const moved = await b.get(from);
        expect(
          moved.status === 301 && moved.location === to,
          `${from}: ${moved.status} ${moved.location}, not 301 to ${to}`,
        );
      }
      // A person isn't revoked: an administrator signs them out everywhere.
      const ask = await b.get("/una?confirm=cut-off");
      expect(
        /<form[^>]*action="\/una"/.test(ask.html) &&
          ask.html.includes("Sign una out everywhere"),
        "the sign-out confirmation doesn't post to /una",
      );
      const cutOff = await b.post("/una", {
        action: "cut-off",
        step_in_why: "Una asked for it",
      });
      expect(
        cutOff.location?.startsWith("/una?") === true &&
          (
            new URL(cutOff.location, BASE).searchParams.get("done") ?? ""
          ).includes("una is signed out of every browser"),
        `signing una out at /una: ${cutOff.status} ${cutOff.location}`,
      );
      const audited: [path: string, html: string][] = [
        ["/agents/ada/ada-bot", r.html],
        ["/acceptance", org.html],
        ["/una", una.html],
      ];
      for (const [path, html] of audited) {
        const v = await audit(path, html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  await check(
    "profiles: signed out, a person with no repository of their own has a profile all the same",
    async () => {
      // As on GitHub, and as GET /api/v3/users/<login> answers anyone.
      // Only the account is needed, not a sign-in: an administrator makes it.
      await api("POST", "/api/v3/admin/users", {
        auth: `Bearer ${adaClaimed.session}`,
        body: { login: "vera" },
      });
      const out = await browser().get("/vera");
      expect(
        out.status === 200 &&
          />User</.test(out.html) &&
          out.html.includes("No public repositories"),
        `/vera signed out: ${out.status}, a User profile: ${/>User</.test(out.html)}`,
      );
      const v = await audit("/vera (signed out)", out.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "mods: a reader sees what runs in a repository, who answers for it and when each schedule next runs; so does a stranger to a public one; only who can write there reads why one failed; the Overview opens the page; axe-clean",
    async () => {
      const M = "/acceptance/modded";
      const V = `/api/v3/repos${M}`;
      await api("POST", "/acceptance/repos", {
        body: {
          name: "modded",
          writers: ["builder"],
          readers: ["critic"],
        },
      });
      const put = (path: string, content: string) =>
        api("PUT", `${V}/contents/${path}`, {
          auth: `Bearer ${builder.token}`,
          body: {
            message: `Add ${path}`,
            content: Buffer.from(content).toString("base64"),
          },
        });
      await put("README.md", "# modded\n");
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const none = await c.get(`${M}/mods`);
      expect(
        none.status === 200 && none.html.includes("No mods here"),
        `with no mods: ${String(none.status)}`,
      );
      const mods = `// Looks after the tables.
export function register(on) {
  // Each day, whoever watches the tables hears what's late.
  on("schedule", { every: "day", at: "07:00" }, function lateTables($, e) {});
  on("issues.opened", function whichTable($, e) {
    if (e.issue.title.includes("wrong")) throw new Error("no table named");
  });
  on("pre-receive", { paths: ["data/**"] }, function wholeRows($, e, next) { return next(e); });
}
`;
      await put(".githost/mods/tables.ts", mods);
      const listed = await api<{ schedules: { next_run_at: string }[] }>(
        "GET",
        `${V}/push-hooks`,
        { auth: `Bearer ${critic.token}` },
      );
      const next = Date.parse(listed.schedules[0]?.next_run_at ?? "");
      const shown = (html: string, who: string) => {
        for (const said of [
          "lateTables",
          "whoever watches the tables hears what",
          "Looks after the tables.",
          "tables.ts",
          "Every day",
          "Can refuse a commit or a push",
          `datetime="${new Date(next).toISOString()}"`,
          "answers for what it does",
        ])
          expect(html.includes(said), `${who}: missing "${said}"`);
      };
      const r = await c.get(`${M}/mods`);
      shown(r.html, "a reader");
      expect(r.html.includes(AGENT_LOGIN("builder")), "who landed it");
      // A run that failed: whoever can write there reads why, and any other reader that it failed.
      await api("POST", `${V}/issues`, {
        auth: `Bearer ${builder.token}`,
        body: { title: "A table is wrong" },
      });
      const w = browser();
      await w.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      let seen = "";
      for (let i = 0; i < 40 && !seen.includes("last failed"); i++) {
        if (i > 0) await new Promise((done) => setTimeout(done, 500));
        seen = (await w.get(`${M}/mods`)).html;
      }
      expect(seen.includes("no table named"), "a writer isn't told why");
      const told = (await c.get(`${M}/mods`)).html;
      expect(
        told.includes("last failed") && !told.includes("no table named"),
        "a reader is told more than that it failed",
      );
      // One that goes well after it doesn't hide it.
      await api("POST", `${V}/issues`, {
        auth: `Bearer ${builder.token}`,
        body: { title: "Thank you" },
      });
      for (let i = 0; i < 40 && !seen.includes("last ran"); i++) {
        if (i > 0) await new Promise((done) => setTimeout(done, 500));
        seen = (await w.get(`${M}/mods`)).html;
      }
      expect(
        seen.includes("last ran") &&
          seen.includes("no table named") &&
          seen.includes("Its runs since went well"),
        "a later run hides the failure",
      );
      expect(
        !(await c.get(`${M}/mods`)).html.includes("no table named"),
        "a reader is told why an earlier run failed",
      );
      const v = await audit(`${M}/mods`, r.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !seen.includes("Secrets mods may send"),
        "secrets named where no mod calls outside",
      );
      const out = await browser().get(`${M}/mods`);
      expect(
        !out.html.includes("lateTables"),
        "a stranger sees a private repository's mods",
      );
      // An acceptance repository is always private, so a stranger looks at one of ada's.
      const P = "/ada/modded";
      const asAda = `Bearer ${ada.token}`;
      await api("POST", "/api/v3/user/repos", {
        auth: asAda,
        body: { name: "modded", private: false, auto_init: true },
      });
      await api("PUT", `/api/v3/repos${P}/contents/.githost/mods/tables.ts`, {
        auth: asAda,
        body: {
          message: "Add mods",
          content: Buffer.from(mods).toString("base64"),
        },
      });
      shown((await browser().get(`${P}/mods`)).html, "a stranger");
      // A mod that calls outside: everyone is told it may, and only who can write there which secrets it may send.
      const sealed = await api<{ sha: string }>(
        "GET",
        `/api/v3/repos${P}/contents/.githost/mods/tables.ts`,
        { auth: asAda },
      );
      await api("PUT", `/api/v3/repos${P}/contents/.githost/mods/tables.ts`, {
        auth: asAda,
        body: {
          message: "Tell the chat",
          sha: sealed.sha,
          content: Buffer.from(
            mods.replace(
              "export function register(on) {",
              `export function register(on) {
  on("issues.closed", { fetch: ["https"] }, async function tellChat($, e) {
    await $.fetch("https://chat.example.com/", { headers: { authorization: "Bearer \${{ secrets.CHAT_TOKEN }}" } });
  });`,
            ),
          ).toString("base64"),
        },
      });
      const key = await api<{ key: string; key_id: string }>(
        "GET",
        `/api/v3/repos${P}/actions/secrets/public-key`,
        { auth: asAda },
      );
      await api("PUT", `/api/v3/repos${P}/actions/secrets/CHAT_TOKEN`, {
        auth: asAda,
        body: {
          encrypted_value: sealValue("not-for-the-page", key.key),
          key_id: key.key_id,
        },
      });
      await api("PUT", `/api/v3/repos${P}/mods/secrets/CHAT_TOKEN`, {
        auth: asAda,
        body: { origins: ["https://chat.example.com"], mods: ["tables.ts"] },
      });
      const passing = (await browser().get(`${P}/mods`)).html;
      expect(
        passing.includes("calls addresses outside githost") &&
          passing.includes("may send what it sees to any public https"),
        "a stranger isn't told a mod calls outside",
      );
      expect(
        !passing.includes("CHAT_TOKEN") && !passing.includes("Secrets mods"),
        "a stranger is told of the secrets",
      );
      const owns = browser();
      await owns.post("/signin", { name: "ada", token: ada.token });
      const granted = await owns.get(`${P}/mods`);
      expect(
        granted.html.includes("CHAT_TOKEN") &&
          granted.html.includes("chat.example.com") &&
          granted.html.includes("tables.ts names it on") &&
          !granted.html.includes("not-for-the-page"),
        "a writer doesn't see what may go where",
      );
      // The Overview's own box of them, which comes after its page.
      const box = await owns.get(
        must(
          /fetch\("(\/_server-islands\/ModsHere\?[^"]+)"/.exec(
            (await owns.get(P)).html,
          )?.[1],
          "the Overview's box of mods",
        ),
      );
      expect(
        box.status === 200 && box.html.includes('id="mods-here-h"'),
        `the Overview's box of mods: ${String(box.status)} ${box.html.slice(0, 300)}`,
      );
      const asking = `${P}/mods?confirm=take-back&name=CHAT_TOKEN`;
      const w2 = [
        ...(await audit(`${P}/mods`, granted.html)),
        ...(await audit(asking, (await owns.get(asking)).html)),
      ];
      expect(w2.length === 0, w2.join("\n    "));
      await browser().post(`${P}/mods`, {
        action: "take-back",
        name: "CHAT_TOKEN",
      });
      expect(
        (await owns.get(`${P}/mods`)).html.includes("chat.example.com"),
        "a stranger took a secret back",
      );
      const taken = await owns.post(`${P}/mods`, {
        action: "take-back",
        name: "CHAT_TOKEN",
      });
      expect(
        taken.location?.includes("did=taken-back") === true,
        `taking it back went to ${String(taken.location)}`,
      );
      expect(
        !(await owns.get(`${P}/mods`)).html.includes("chat.example.com"),
        "it's still listed once taken back",
      );
      // One that's ready to add (githost#881): its page says what it writes, adding it is one press, and so is taking it out.
      /** The mods under "Ready to add". One that's in place has a page too, linked from its row (ModFile.astro). */
      const ready = async (): Promise<readonly string[]> => {
        const { html } = await owns.get(`${P}/mods`);
        const cards =
          /aria-labelledby="mod-ready"[\s\S]*?<\/section>/.exec(html)?.[0] ??
          "";
        return [...cards.matchAll(/\/mods\/([\w-]+)"/g)].map((m) => m[1] ?? "");
      };
      expect(
        (await ready()).includes("unanswered-issues"),
        "nothing is offered to whoever can write there",
      );
      expect(
        !(await browser().get(`${P}/mods`)).html.includes("Ready to add") &&
          (await browser().get(`${P}/mods/unanswered-issues`)).status === 404,
        "a stranger is offered a mod",
      );
      const card = await owns.get(`${P}/mods/unanswered-issues`);
      expect(
        card.html.includes("What it writes") &&
          card.html.includes("Add this mod"),
        `an offered mod's page: ${String(card.status)}`,
      );
      const w3 = await audit(`${P}/mods/unanswered-issues`, card.html);
      expect(w3.length === 0, w3.join("\n    "));
      // One that starts an agent isn't added until somebody says which.
      const starts = await owns.get(`${P}/mods/fix-the-build`);
      const picks = starts.html.includes('name="agent"');
      expect(
        picks || starts.html.includes("none can work in this repository yet"),
        "a mod that starts an agent doesn't ask which",
      );
      const nobody = await owns.post(`${P}/mods/fix-the-build`, { agent: "" });
      expect(
        nobody.location === null,
        `a mod that starts nobody was added: ${String(nobody.location)}`,
      );
      const w5 = await audit(`${P}/mods/fix-the-build`, starts.html);
      expect(w5.length === 0, w5.join("\n    "));
      // What each would do here comes after its page: one on a schedule, one that runs on what happened, one that refuses.
      for (const [mod, says] of [
        ["unanswered-issues", 'class="trials"'],
        ["fix-the-build", "It would have done"],
        ["no-large-files", "It would have refused"],
      ] as const) {
        const its = (await owns.get(`${P}/mods/${mod}`)).html;
        const trial = await owns.get(
          must(
            /fetch\("(\/_server-islands\/LateModTrial\?[^"]+)"/.exec(its)?.[1],
            `${mod}'s trial`,
          ),
        );
        expect(
          trial.status === 200 &&
            trial.html.includes(says) &&
            !trial.html.includes("trial-failed"),
          `${mod}'s trial: ${String(trial.status)} ${trial.html.slice(0, 600)}`,
        );
      }
      const added = await owns.post(`${P}/mods/unanswered-issues`, {});
      expect(
        added.location?.includes("did=added") === true,
        `adding it went to ${String(added.location)}`,
      );
      // Once it's here, its own row tries it too, and nobody else's page does.
      const row = `${P}/mods?try=unanswered-issues.ts`;
      const tries = await owns.get(row);
      const w6 = await audit(row, tries.html);
      expect(w6.length === 0, w6.join("\n    "));
      const does = await owns.get(
        must(
          /fetch\("(\/_server-islands\/LateModHere\?[^"]+)"/.exec(
            tries.html,
          )?.[1],
          "the trial under an added mod's row",
        ),
      );
      expect(
        does.status === 200 &&
          does.html.includes('class="trials"') &&
          !does.html.includes("trial-failed"),
        `an added mod's trial: ${String(does.status)} ${does.html.slice(0, 600)}`,
      );
      expect(
        !(await browser().get(row)).html.includes("LateModHere"),
        "a stranger is shown a trial",
      );
      const asks = await owns.get(
        `${P}/mods?confirm=take-out&file=unanswered-issues.ts`,
      );
      expect(
        asks.html.includes("unansweredIssues") &&
          asks.html.includes(
            "Take out “Hear about issues nobody has answered”?",
          ),
        "an added mod isn't listed, or can't be taken out",
      );
      const left = await ready();
      expect(
        left.includes("fix-the-build") && !left.includes("unanswered-issues"),
        `an added mod is still offered, or the others aren't: ${left.join(", ")}`,
      );
      const w4 = await audit(`${P}/mods?confirm=take-out`, asks.html);
      expect(w4.length === 0, w4.join("\n    "));
      const out2 = await owns.post(`${P}/mods`, {
        action: "take-out",
        file: "unanswered-issues.ts",
        bundle:
          /name="bundle" value="([0-9a-f]{40})"/.exec(asks.html)?.[1] ?? "",
      });
      expect(
        out2.location?.includes("did=taken-out") === true &&
          !(await owns.get(`${P}/mods`)).html.includes("unansweredIssues"),
        `taking it out went to ${String(out2.location)}`,
      );
      // Signed out no island answers, so the Overview draws the short form itself.
      const home = await browser().get(P);
      expect(
        home.html.includes(`href="${P}/mods"`) &&
          home.html.includes("lateTables"),
        "a stranger's Overview doesn't lead to the mods",
      );
    },
  );

  await check(
    "webhooks: an admin sees where the repository's events go and how each delivery went, opens one to read what was sent and what came back; anyone else is told it isn't theirs; axe-clean",
    async () => {
      const R = "/ada/hooked";
      const asAda = `Bearer ${ada.token}`;
      const text = (html: string) =>
        html
          .replace(/<[^>]+>/g, " ")
          .replaceAll("&#39;", "'")
          .replace(/\s+/g, " ");
      await api("POST", "/api/v3/user/repos", {
        auth: asAda,
        body: { name: "hooked", private: false, auto_init: true },
      });
      const list = `${R}/settings/hooks`;
      const empty = await b.get(list);
      expect(
        empty.status === 200 && empty.html.includes("No webhooks yet"),
        `${list} with none: ${String(empty.status)}`,
      );
      // A dead local address: its ping is a delivery that got no answer. Its query stands for a token.
      const hook = await api<{ id: number }>(
        "POST",
        `/api/v3/repos${R}/hooks`,
        {
          auth: asAda,
          body: {
            name: "web",
            events: ["push", "issues"],
            active: true,
            config: {
              url: "https://ci.hooked.invalid/in?token=hush-1234",
              content_type: "json",
            },
          },
        },
      );
      const page = `${list}/${String(hook.id)}`;
      const listed = await b.get(list);
      expect(
        listed.status === 200 &&
          listed.html.includes(`href="${page}"`) &&
          text(listed.html).includes("ci.hooked.invalid/in") &&
          text(listed.html).includes("push, issues") &&
          !listed.html.includes("hush-1234") &&
          listed.html.includes(`href="${R}/mods"`),
        `${list}: ${String(listed.status)}`,
      );
      let seen = "";
      for (let i = 0; i < 40 && !seen.includes('id="delivery-'); i++) {
        if (i > 0) await new Promise((done) => setTimeout(done, 500));
        seen = (await b.get(page)).html;
      }
      const delivery = /id="delivery-(\d+)"/.exec(seen)?.[1] ?? "";
      expect(
        delivery !== "" &&
          text(seen).includes("Recent deliveries") &&
          text(seen).includes("ping") &&
          text(seen).includes("No answer"),
        `${page}: no ping delivery listed`,
      );
      const failed = await b.get(`${page}?status=failure`);
      const well = await b.get(`${page}?status=success`);
      expect(
        failed.html.includes(`id="delivery-${delivery}"`) &&
          /aria-current="page"[^>]*>\s*<span[^>]*>Failed</.test(failed.html) &&
          !well.html.includes('id="delivery-'),
        `${page}?status=failure: ${String(failed.status)}`,
      );
      const opened = await b.get(`${page}?delivery=${delivery}`);
      expect(
        opened.status === 200 &&
          /X-GitHub-Event/i.test(opened.html) &&
          text(opened.html).includes("Request") &&
          text(opened.html).includes("Response") &&
          opened.html.includes('aria-label="Request body"'),
        `${page}?delivery=${delivery}: ${String(opened.status)}`,
      );
      const again = await b.post(page, {
        action: "redeliver",
        delivery,
      });
      expect(
        again.status === 303 &&
          (again.location ?? "").includes("did=redelivered"),
        `redeliver: ${String(again.status)} ${again.location ?? ""}`,
      );
      let resent = "";
      for (
        let i = 0;
        i < 40 && !/hook-d-tag[^>]*>redelivery</.test(resent);
        i++
      ) {
        if (i > 0) await new Promise((done) => setTimeout(done, 500));
        resent = (await b.get(page)).html;
      }
      expect(
        /hook-d-tag[^>]*>redelivery</.test(resent),
        "the redelivery isn't listed",
      );
      for (const [at, html] of [
        [list, listed.html],
        [`${page}?delivery=${delivery}`, opened.html],
      ] as const) {
        const v = await audit(at, html);
        expect(v.length === 0, v.join("\n    "));
      }
      // Added, changed and deleted through the forms, as a person would.
      const form = await b.get(`${list}/new`);
      expect(form.status === 200, `${list}/new: ${String(form.status)}`);
      const unsaid = await b.post(`${list}/new`, { url: "", which: "pick" });
      expect(
        unsaid.status === 422 &&
          text(unsaid.html).includes("Say where to send them") &&
          text(unsaid.html).includes("Pick at least one event"),
        `an empty form: ${String(unsaid.status)}`,
      );
      const added = await b.post(`${list}/new`, {
        action: "add",
        url: "https://two.hooked.invalid/in",
        content_type: "json",
        which: "pick",
        events: "issues",
        ssl: "on",
        active: "1",
      });
      const second = added.location ?? "";
      expect(
        added.status === 303 && second.includes("did=added"),
        `adding through the form: ${String(added.status)} ${text(added.html).slice(0, 300)}`,
      );
      const at = second.split("?")[0] ?? "";
      const edit = await b.get(`${at}/edit`);
      expect(
        edit.status === 200 && edit.html.includes('value="issues" checked'),
        `${at}/edit: ${String(edit.status)}`,
      );
      const changed = await b.post(`${at}/edit`, {
        action: "change",
        url: "https://two.hooked.invalid/in",
        content_type: "form",
        which: "everything",
        ssl: "on",
        active: "1",
      });
      expect(
        changed.status === 303 &&
          (changed.location ?? "").includes("did=changed"),
        `changing through the form: ${String(changed.status)}`,
      );
      const after = await b.get(at);
      expect(
        text(after.html).includes("Every event") &&
          text(after.html).includes("application/x-www-form-urlencoded"),
        "the change isn't shown",
      );
      const confirming = await b.get(`${at}?confirm=delete`);
      expect(
        text(confirming.html).includes("Delete the webhook to"),
        "Delete doesn't ask first",
      );
      const deleted = await b.post(at, { action: "delete" });
      expect(
        deleted.status === 303 &&
          (deleted.location ?? "").includes("did=deleted") &&
          !(await b.get(list)).html.includes("two.hooked.invalid"),
        `deleting: ${String(deleted.status)}`,
      );
      for (const [where, html] of [
        [`${list}/new (refused)`, unsaid.html],
        [`${at}/edit`, edit.html],
        [`${at}?confirm=delete`, confirming.html],
      ] as const) {
        const v = await audit(where, html);
        expect(v.length === 0, v.join("\n    "));
      }
      // A reader who isn't an admin is told it isn't theirs, never where it sends; a stranger is asked to sign in.
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      for (const [who, r] of [
        ["a reader", await c.get(list)],
        ["a reader at the hook", await c.get(page)],
      ] as const)
        expect(
          r.status === 403 && !r.html.includes("hooked.invalid"),
          `${who}: ${String(r.status)}`,
        );
      const stranger = await browser().get(list);
      expect(
        stranger.status === 303 &&
          stranger.location?.startsWith("/signin") === true,
        `a stranger isn't asked to sign in: ${String(stranger.status)} ${stranger.location ?? ""}`,
      );
      const gone = await b.get(`${list}/999999`);
      expect(
        gone.status === 303 && (gone.location ?? "").includes("did=gone"),
        `a hook that isn't there: ${String(gone.status)}`,
      );
    },
  );

  await check(
    "webhooks: an organization's owner adds one that hears a repository made after it, and each delivery names its repository; nobody else finds the page; axe-clean",
    async () => {
      const asAda = `Bearer ${ada.token}`;
      const text = (html: string) =>
        html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "hookworks" },
      });
      const list = "/orgs/hookworks/settings/hooks";
      const empty = await b.get(list);
      expect(
        empty.status === 200 &&
          empty.html.includes("No webhooks yet") &&
          empty.html.includes(`href="${list}/new"`),
        `${list} with none: ${String(empty.status)}`,
      );
      const form = await b.get(`${list}/new`);
      const added = await b.post(`${list}/new`, {
        action: "add",
        url: "https://org.hooked.invalid/in",
        content_type: "json",
        which: "pick",
        events: "issues",
        ssl: "on",
        active: "1",
      });
      expect(
        added.status === 303 && (added.location ?? "").includes("did=added"),
        `adding: ${String(added.status)} ${text(added.html).slice(0, 300)}`,
      );
      const page = (added.location ?? "").split("?")[0] ?? "";
      await api("POST", "/api/v3/orgs/hookworks/repos", {
        auth: asAda,
        body: { name: "later", private: true, auto_init: true },
      });
      await api("POST", "/api/v3/repos/hookworks/later/issues", {
        auth: asAda,
        body: { title: "Heard by the organization" },
      });
      let seen = "";
      for (let i = 0; i < 60 && !text(seen).includes("hookworks/later"); i++) {
        if (i > 0) await new Promise((done) => setTimeout(done, 500));
        seen = (await b.get(page)).html;
      }
      expect(
        text(seen).includes("issues.opened") &&
          text(seen).includes("hookworks/later"),
        `${page}: the later repository's issue isn't listed`,
      );
      const delivery =
        /id="delivery-(\d+)"(?:(?!id="delivery-)[\s\S])*?issues\.opened/.exec(
          seen,
        )?.[1] ?? "";
      const opened = await b.get(`${page}?delivery=${delivery}`);
      expect(
        opened.status === 200 &&
          opened.html.includes("Heard by the organization"),
        `${page}?delivery=${delivery}: ${String(opened.status)}`,
      );
      const edit = await b.get(`${page}/edit`);
      for (const [where, html] of [
        [list, (await b.get(list)).html],
        [`${list}/new`, form.html],
        [`${page}/edit`, edit.html],
        [`${page}?delivery=${delivery}`, opened.html],
      ] as const) {
        const v = await audit(where, html);
        expect(v.length === 0, v.join("\n    "));
      }
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      for (const at of [list, `${list}/new`, page, `${page}/edit`]) {
        const r = await c.get(at);
        expect(
          r.status === 404 && !r.html.includes("hooked.invalid"),
          `someone else at ${at}: ${String(r.status)}`,
        );
      }
      const deleted = await b.post(page, { action: "delete" });
      expect(
        deleted.status === 303 &&
          (deleted.location ?? "").includes("did=deleted"),
        `deleting: ${String(deleted.status)}`,
      );
    },
  );

  await check(
    "people: a reader sees everyone with a role on the repository, grouped Admin / Write / Read, each with its source; the code page links it; axe-clean",
    async () => {
      const c = browser();
      expect(
        (
          await c.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic signs in",
      );
      const r = await c.get("/acceptance/atlas/people");
      expect(
        r.status === 200,
        `/acceptance/atlas/people as a reader: ${r.status}`,
      );
      const at = (needle: string) => r.html.indexOf(needle);
      const row = (login: string) =>
        new RegExp(`data-login="${login}"[\\s\\S]*?</li>`).exec(r.html)?.[0] ??
        "";
      expect(
        at('id="people-write"') > 0 &&
          at('id="people-write"') <
            at(`data-login="${AGENT_LOGIN("builder")}"`) &&
          at(`data-login="${AGENT_LOGIN("builder")}"`) <
            at('id="people-read"') &&
          at('id="people-read"') < at(`data-login="${AGENT_LOGIN("critic")}"`),
        "builder isn't under Write, or critic under Read",
      );
      expect(
        /added directly/.test(row(AGENT_LOGIN("builder"))) &&
          !/pp-role/.test(row(AGENT_LOGIN("builder"))),
        `builder's row: ${row(AGENT_LOGIN("builder"))
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")}`,
      );
      expect(
        /added directly/.test(row(AGENT_LOGIN("critic"))),
        `critic's row: ${row(AGENT_LOGIN("critic"))
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")}`,
      );
      const v = await audit("/acceptance/atlas/people", r.html);
      expect(v.length === 0, v.join("\n    "));
      // A reader outside the owning org sees a trimmed list (the API says so): the page says who isn't listed, and counts nothing.
      const res = await fetch(
        `${BASE}/api/v3/repos/acceptance/atlas/collaborators?per_page=100`,
        { headers: { authorization: `Bearer ${critic.token}` } },
      );
      const trimmed = res.headers.get("x-githost-members") === "trimmed";
      expect(
        r.html.includes("are visible only to its members") === trimmed,
        `the trimmed line ${trimmed ? "is missing" : "shows on a whole list"}`,
      );
      if (trimmed)
        expect(
          !/class="count-quiet/.test(r.html),
          "a trimmed list shows group counts",
        );
      // Signed out: like every page, to sign-in and back.
      const out = await browser().get("/acceptance/atlas/people");
      expect(
        out.status === 303 &&
          out.location === "/signin?next=%2Facceptance%2Fatlas%2Fpeople",
        `signed out: ${out.status} ${out.location}`,
      );
      const code = await c.get("/acceptance/atlas");
      expect(
        /Access<\/h2>\s*<a [^>]*href="\/acceptance\/atlas\/people"[^>]*>Everyone with access<\/a>/.test(
          code.html,
        ),
        "the code page's Access box doesn't link Everyone with access",
      );
    },
  );

  // The organization guild, which the org checks and the subrequests check use: made by the first
  // of them that runs. An administrator names only themselves an organization's owner; only people
  // are members.
  const guild = once(async () => {
    await api("POST", "/api/v3/admin/organizations", {
      body: { login: "guild" },
    });
  });
  await check(
    "accounts: an org lists its members to members, and to anyone else only those who made it public; Your organizations is in the avatar menu",
    async () => {
      await guild();
      const people = await b.get("/orgs/guild/people");
      expect(people.status === 200, `/orgs/guild/people: ${people.status}`);
      expect(
        /ada<\/a>[\s\S]{0,400}[Oo]wner/.test(people.html),
        "a member doesn't see the members, or the owner isn't marked",
      );
      const v = await audit("/orgs/guild/people", people.html);
      expect(v.length === 0, v.join("\n    "));
      const home = await b.get("/");
      expect(
        home.html.includes('href="/orgs"') &&
          home.html.includes("Your organizations"),
        "no Your organizations in the avatar menu",
      );
      const mine = await b.get("/orgs");
      expect(
        mine.status === 200 &&
          mine.html.includes('href="/guild"') &&
          mine.html.includes("Owner"),
        `/orgs doesn't list guild as owner (${mine.status})`,
      );
      const ob = browser();
      expect(
        (
          await ob.post("/signin", {
            name: AGENT_LOGIN("builder"),
            token: builder.token,
          })
        ).status === 303,
        "builder can't sign in",
      );
      const out = await ob.get("/orgs/guild/people");
      expect(
        out.status === 200 &&
          !out.html.includes("ada-bot") &&
          out.html.includes("No public members"),
        `an outsider sees more than guild's public members (${out.status})`,
      );
      expect(
        !out.html.includes('href="/orgs/guild/teams"'),
        "an outsider is shown the Teams tab",
      );
      expect(
        (await ob.get("/orgs/guild/teams")).status === 404,
        "an outsider can open guild's teams",
      );
      for (const who of [ob, b])
        expect(
          (await who.get("/orgs/guild/teams/id/1")).status === 404,
          "a team that isn't guild's opens by its id",
        );
      expect(
        (await b.get("/orgs/guild/teams")).status === 200,
        "a member can't open guild's teams",
      );
    },
  );

  await check(
    "invitations: ada accepts a repository invitation for herself and declines one for her agent; an org's, as its owner; each page axe-clean",
    async () => {
      await adaBot();
      // H6: rhea's own repository; her PUT collaborator invites ada and ada-bot (not rhea's agent).
      const rhea = await principal(adaClaimed.session, {
        kind: "user",
        name: "rhea",
      });
      const asRhea = { auth: `Bearer ${rhea.token}` };
      await api("POST", "/api/v3/user/repos", {
        ...asRhea,
        body: { name: "invited", private: true },
      });
      await api("PUT", "/api/v3/repos/rhea/invited/collaborators/ada", {
        ...asRhea,
        body: { permission: "push" },
      });
      await api(
        "PUT",
        "/api/v3/repos/rhea/invited/collaborators/ada%2Fada-bot",
        {
          ...asRhea,
          body: { permission: "pull" },
        },
      );
      const rb = browser();
      expect(
        (await rb.post("/signin", { name: "rhea", token: rhea.token }))
          .status === 303,
        "rhea can't sign in",
      );
      const access = await rb.get("/rhea/invited/settings/access");
      expect(
        access.status === 200 &&
          access.html.includes('id="invited-h"') &&
          /Cancel ada\/ada-bot(&#39;|')s invitation/.test(access.html),
        `Access doesn't list the pending invitations (${access.status})`,
      );
      const av = await audit("/rhea/invited/settings/access", access.html);
      expect(av.length === 0, av.join("\n    "));
      const page = await b.get("/rhea/invited/invitations");
      expect(page.status === 200, `/rhea/invited/invitations: ${page.status}`);
      expect(
        /rhea<\/strong> invited <strong[^>]*>you<\/strong> to write to <strong[^>]*>rhea\/invited<\/strong>/.test(
          page.html,
        ),
        `ada's own invitation isn't worded 'rhea invited you to write to rhea/invited': ${(page.html.match(/<p class="inv-what[\s\S]{0,400}/) ?? page.html.match(/<h1[\s\S]{0,300}/) ?? [""])[0].replace(/\s+/g, " ")}`,
      );
      expect(
        /You can accept for <strong[^>]*>ada-bot<\/strong>/.test(page.html),
        "the agent's invitation doesn't say ada can accept for it",
      );
      const v = await audit("/rhea/invited/invitations", page.html);
      expect(v.length === 0, v.join("\n    "));
      const ids = [
        ...page.html.matchAll(
          /name="id" value="(\d+)"[^>]*>\s*<input type="hidden" name="invitee" value="([^"]+)"/g,
        ),
      ].map((m) => ({
        id: must(m[1], "an invitation's id"),
        who: must(m[2], "an invitation's invitee"),
      }));
      const own = ids.find((x) => x.who === "ada");
      const bot = ids.find((x) => x.who === "ada/ada-bot");
      expect(
        own !== undefined && bot !== undefined,
        `the forms don't carry both invitations: ${JSON.stringify(ids)}`,
      );
      const acc = await b.post("/rhea/invited/invitations", {
        id: own.id,
        invitee: "ada",
        action: "accept",
      });
      expect(
        acc.status === 303 && acc.location!.startsWith("/rhea/invited?"),
        `accept: ${acc.status} ${acc.location}`,
      );
      const dec = await b.post("/rhea/invited/invitations", {
        id: bot.id,
        invitee: "ada/ada-bot",
        action: "decline",
      });
      expect(
        dec.status === 303 && dec.location!.startsWith("/notifications?"),
        `decline for ada-bot: ${dec.status} ${dec.location}`,
      );
      const col = await api<{ login: string }[]>(
        "GET",
        "/api/v3/repos/rhea/invited/collaborators",
        asRhea,
      );
      expect(
        col.some((c) => c.login === "ada") &&
          !col.some((c) => c.login === "ada/ada-bot"),
        `collaborators after answering: ${col.map((c) => c.login).join(",")}`,
      );
      const gone = await b.get("/rhea/invited/invitations");
      expect(
        gone.status === 404 && gone.html.includes("No invitation here"),
        `answered, the page still offers it (${gone.status})`,
      );
      // An org's owner-to-be is invited by its owner, and accepts from the page, which names who invited.
      await api("POST", "/api/v3/admin/organizations", {
        ...asRhea,
        body: { login: "embassy" },
      });
      await api("PUT", "/api/v3/orgs/embassy/memberships/ada", {
        ...asRhea,
        body: { role: "admin" },
      });
      await invitedTo("embassy", ada);
      const op = await b.get("/orgs/embassy/invitation");
      expect(
        op.status === 200 &&
          /<strong[^>]*>[^<]+<\/strong> invited <strong[^>]*>you<\/strong> to join <strong[^>]*>embassy<\/strong> as an owner/.test(
            op.html,
          ),
        `/orgs/embassy/invitation: ${op.status}`,
      );
      const ov = await audit("/orgs/embassy/invitation", op.html);
      expect(ov.length === 0, ov.join("\n    "));
      const oid = /name="id" value="([^"]+)"/.exec(op.html)?.[1];
      const oa = await b.post("/orgs/embassy/invitation", {
        id: must(oid, "the org invitation's id"),
        invitee: "ada",
        action: "accept",
      });
      expect(
        oa.status === 303 && oa.location!.startsWith("/embassy?"),
        `org accept: ${oa.status} ${oa.location}`,
      );
      expect(
        (await b.get("/orgs/embassy/invitation")).status === 404,
        "the org invitation is still offered after accepting",
      );
    },
  );

  await check(
    "a reader sees no Settings tab and no merge controls, and a verdict that says it won't count",
    async () => {
      const rb = browser();
      const si = await rb.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      expect(si.status === 303, `critic can't sign in: ${si.status}`);
      const home = await rb.get("/acceptance/atlas");
      expect(home.status === 200, `/acceptance/atlas: ${home.status}`);
      const tabs =
        home.html.split('aria-label="Repository"')[1]?.split("</nav>")[0] ?? "";
      expect(
        tabs.includes(">Code<") && !tabs.includes(">Settings<"),
        "a reader sees the Settings tab",
      );
      expect(
        (await rb.get("/acceptance/atlas/settings")).status === 404,
        "a reader can open settings",
      );
      for (const path of [
        `/acceptance/atlas/pull/${r1.number}`,
        `/acceptance/atlas/pull/${r1.number}/files`,
      ]) {
        const pr = await rb.get(path);
        expect(pr.status === 200, `${path}: ${pr.status}`);
        expect(
          !pr.html.includes('value="merge"') && !/>Merge into /.test(pr.html),
          `${path}: a reader is offered merge`,
        );
        // A reader may approve or ask for changes; the form says it won't count toward merging.
        expect(
          !/value="(APPROVE|REQUEST_CHANGES|approve|reject)"/.test(pr.html) ||
            /You think it(?:'|&#39;|&#x27;)s ready as it is/.test(pr.html),
          `${path}: a reader's verdict doesn't say it won't count`,
        );
      }
    },
  );

  await check("a page not visible to you is 404", async () => {
    const r = await b.get("/acceptance/nope");
    expect(r.status === 404, `status ${r.status}`);
  });

  const page = `/acceptance/atlas/pull/${r1.number}`;
  const outcome = (r: Page) => new URL(r.location!, BASE).searchParams;
  /** The redirect's `done` or `failed` message, "" where there is none. */
  const said = (r: Page, key: "done" | "failed"): string =>
    outcome(r).get(key) ?? "";

  await check(
    "comment through the UI reaches the review and the author's feed",
    async () => {
      const r = await b.post(page, {
        action: "comment",
        body: "Mention RFC 4180 too.",
      });
      expect(said(r, "done") !== "", `no success: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
      );
      expect(
        cs.some(
          (c) => c.user.login === "ada" && c.body === "Mention RFC 4180 too.",
        ),
        "comment missing",
      );
      // The repository's events, as its writer builder reads them (GitHub's IssueCommentEvent).
      const fromAda = (e: { type: string; actor: { login: string } }) =>
        e.type === "IssueCommentEvent" && e.actor.login === "ada";
      const ev = await until(
        () =>
          api<{ type: string; actor: { login: string } }[]>(
            "GET",
            "/api/v3/repos/acceptance/atlas/events?per_page=50",
            { auth: `Bearer ${builder.token}` },
          ),
        (ev) => ev.some(fromAda),
        "feed",
      );
      expect(ev.some(fromAda), "builder's feed lacks the comment");
    },
  );

  await check("reject, then approve, through the UI", async () => {
    let r = await b.post(page, { action: "reject" });
    expect(
      said(r, "failed").includes("Requesting changes takes a note"),
      `a reject without a reason was accepted: ${r.location}`,
    );
    r = await b.post(page, {
      action: "verdict",
      verdict: "reject",
      body: "Not yet.",
    });
    expect(said(r, "done") !== "", `reject failed: ${r.location}`);
    expect(
      (
        await api<Pull>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
        )
      ).review_state === "rejected",
      "not rejected",
    );
    r = await b.post(page, { action: "approve" });
    expect(said(r, "done") !== "", `approve failed: ${r.location}`);
    expect(
      (
        await api<Pull>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
        )
      ).review_state === "approved",
      "not approved",
    );
  });

  await check(
    "merge through the UI moves main, attributed to the approver",
    async () => {
      const r = await b.post(page, { action: "merge" });
      const done = outcome(r).get("done") ?? "";
      const d = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r1.number}`,
      );
      // Reads as a sentence: "Merged into main as 1a2b3c4d." (the method only when it's a fast-forward).
      const as = `Merged into main as ${String(d.merge_commit_sha).slice(0, 8)}`;
      expect(
        done === `${as}.` || done === `${as}, a fast-forward.`,
        `merge outcome reads "${done}" (${r.location})`,
      );
      expect(
        d.merged && d.review_state === "merged" && d.merged_by?.login === "ada",
        `state ${d.review_state} by ${d.merged_by?.login}`,
      );
      const log = await api<{ agent: string; ref: string; new: string }[]>(
        "GET",
        "/acceptance/repos/atlas/log",
      );
      const last = log.at(-1)!;
      expect(
        last.agent === "ada" &&
          last.ref === "refs/heads/main" &&
          last.new === d.merge_commit_sha,
        `log ${JSON.stringify(last)}`,
      );
      const shown = await b.get(r.location!);
      expect(
        /<p class="mb-merged"[^>]*data-focus-on-load/.test(shown.html) &&
          !shown.html.includes(as),
        "the merged card isn't where the focus goes, or a notice says it again",
      );
    },
  );

  await check(
    "kept tips: a branch's history offers Restore…, a taken new-branch name is refused beside its field, a deleted branch comes back from Branches; axe-clean",
    async () => {
      // keep: builder force-pushes tips and deletes gone (docs/api/archived-refs.md).
      const { url: keepUrl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "keep", writers: ["builder"], readers: [] },
        },
      );
      const kr = keepUrl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const kw = join(tmp, "keep");
      await git(tmp, "init", "-q", "-b", "main", kw);
      writeFileSync(join(kw, "a.txt"), "one\n");
      await git(kw, "add", ".");
      await git(kw, "commit", "-qm", "One");
      await git(kw, "push", "-q", kr, "main", "main:tips", "main:gone");
      writeFileSync(join(kw, "a.txt"), "two\n");
      await git(kw, "commit", "-qam", "Two");
      await git(kw, "push", "-q", kr, "main:tips");
      await git(kw, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(kw, "a.txt"), "three\n");
      await git(kw, "commit", "-qam", "Three");
      await git(kw, "push", "-q", "-f", kr, "HEAD:tips");
      await git(kw, "push", "-q", kr, ":gone");
      const kept = await api<{ name: string; ref: string; sha: string }[]>(
        "GET",
        "/api/v3/repos/acceptance/keep/archived-refs",
      );
      const tip = must(
        kept.find((k) => k.ref === "refs/heads/tips"),
        "tips's kept tip",
      );
      const gone = must(
        kept.find((k) => k.ref === "refs/heads/gone"),
        "gone's kept tip",
      );

      const history = "/acceptance/keep/activity?ref=refs%2Fheads%2Ftips";
      const h = await b.get(history);
      expect(
        h.status === 200 &&
          h.html.includes("Restore…") &&
          h.html.includes("force push") &&
          h.html.includes("Kept until"),
        "the history offers Restore…",
      );
      await audit(history, h.html);
      const ask = `${history}&confirm=restore&archive=${encodeURIComponent(tip.name)}`;
      const c = await b.get(ask);
      expect(
        c.html.includes(`Restore tips to ${tip.sha.slice(0, 8)}?`),
        "the confirmation names the tip",
      );
      await audit(ask, c.html);

      const taken = await b.post(history, {
        action: "restore",
        archive: tip.name,
        sha: tip.sha,
        to: "new",
        branch: "main",
      });
      expect(
        taken.status === 200 &&
          taken.html.includes("main already exists") &&
          taken.html.includes('id="restore-name-error"') &&
          taken.html.includes(`tips-restored-${tip.sha.slice(0, 7)}`),
        `a taken name: ${taken.status}`,
      );

      const back = await b.post(history, {
        action: "restore",
        archive: tip.name,
        sha: tip.sha,
        to: "here",
      });
      expect(
        said(back, "done").startsWith(
          `Restored. tips points at ${tip.sha.slice(0, 8)} again.`,
        ),
        `restore reads "${said(back, "done")}"`,
      );

      const branches = "/acceptance/keep/branches";
      const listed = await b.get(branches);
      expect(
        listed.html.includes("Deleted branches") &&
          listed.html.includes(">gone<"),
        "Branches lists the deleted branch",
      );
      await audit(branches, listed.html);
      const revived = await b.post(branches, {
        action: "restore",
        archive: gone.name,
        sha: gone.sha,
        to: "here",
        deleted: "1",
      });
      expect(
        said(revived, "done") ===
          `Restored. gone is back, at ${gone.sha.slice(0, 8)}.`,
        `deleted restore reads "${said(revived, "done")}"`,
      );
      const after = await b.get(branches);
      expect(
        after.html.includes("No deleted branches to restore"),
        "nothing left deleted",
      );
      // Its name is in use again, so its history offers what it held on a new branch, and nothing else.
      const again = `/acceptance/keep/activity?ref=refs%2Fheads%2Fgone&confirm=restore&archive=${encodeURIComponent(gone.name)}`;
      const inUse = await b.get(again);
      expect(
        inUse.html.includes("Restore what gone held to a new branch?") &&
          inUse.html.includes("The name gone is in use again") &&
          !inUse.html.includes('name="to" value="here"'),
        "a deleted name in use again is offered a new branch only",
      );
      await audit(again, inUse.html);

      // Remove a commit: asking only starts a look, so the repository is left as it was.
      const removals = "/acceptance/keep/activity/removals";
      const form = await b.get(removals);
      expect(
        form.status === 200 && form.html.includes("First, change the secret"),
        `the removal form: ${form.status}`,
      );
      await audit(removals, form.html);
      const asked = await b.post(removals, { commit: tip.sha });
      expect(
        asked.status === 303 &&
          (asked.location ?? "").startsWith(`${removals}/`),
        `asking a removal: ${asked.status} ${asked.location}`,
      );
      const removal = await b.get(asked.location!);
      expect(removal.status === 200, `the removal: ${removal.status}`);
      await audit(asked.location!, removal.html);

      // Remove a file kept in Git LFS: one that isn't here any more is said to be gone, on the same page.
      const file = `${removals}/file?file=${"ab".repeat(32)}&path=film.mov&ref=main`;
      const remove = await b.get(file);
      expect(
        remove.status === 200 &&
          remove.html.includes("change the secret first"),
        `the page to remove a file: ${remove.status}`,
      );
      await audit(file, remove.html);
      const refused = await b.post(file, {});
      expect(
        refused.status === 422 && refused.html.includes("on githost anymore."),
        `removing a file that isn't here: ${refused.status}`,
      );
    },
  );

  await check(
    "pushes in a row to a pull request's head are one line in its conversation, with Compare; a force push is its own; axe-clean",
    async () => {
      const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
        body: { name: "pushes", writers: ["builder"], readers: [] },
      });
      const r = url.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const w = join(tmp, "pushes");
      await git(tmp, "init", "-q", "-b", "main", w);
      writeFileSync(join(w, "a.txt"), "zero\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "Zero");
      await git(w, "push", "-q", r, "main", "main:work");
      await git(w, "switch", "-q", "-c", "work");
      writeFileSync(join(w, "a.txt"), "one\n");
      await git(w, "commit", "-qam", "One");
      await git(w, "push", "-q", r, "work");
      const pr = await api<Pull>(
        "POST",
        "/api/v3/repos/acceptance/pushes/pulls",
        {
          auth: `Bearer ${builder.token}`,
          body: { title: "Count to three", head: "work", base: "main" },
        },
      );
      const tips: string[] = [];
      for (const n of ["two", "three", "four"]) {
        writeFileSync(join(w, "a.txt"), `${n}\n`);
        await git(w, "commit", "-qam", n);
        await git(w, "push", "-q", r, "work");
        tips.push((await git(w, "rev-parse", "HEAD")).trim());
      }
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(w, "a.txt"), "three, again\n");
      await git(w, "commit", "-qam", "Three again");
      await git(w, "push", "-q", "-f", r, "work");
      const at = `/acceptance/pushes/pull/${String(pr.number)}`;
      const page = await until(
        () => b.get(at),
        (x) => x.html.includes("force-pushed"),
        "the pushes in its conversation",
      );
      const first = tips[0]!;
      const last = tips[2]!;
      expect(
        page.html.includes("pushed 3 times") &&
          page.html.includes(last.slice(0, 7)) &&
          !page.html.includes(`commit/${first}`),
        "three pushes in a row are one line, up to the last",
      );
      expect(
        /href="[^"]*\/compare\?pull=\d+&amp;onto=main&amp;base=[0-9a-f]{40}&amp;head=[0-9a-f]{40}"[^>]*>Compare</.test(
          page.html,
        ),
        "the line compares the head before the first push with the last, as this pull request's",
      );
      expect(
        page.html.includes(`onto=main&amp;base=${last}&amp;head=`) &&
          page.html.includes(">See what changed<"),
        "the force push compares what it replaced with what it left",
      );
      await audit(at, page.html);
    },
  );

  await check(
    "merge queue: Add to merge queue and Remove from queue through the PR page's forms; a reader is told why; the queue page empties as it lands; axe-clean",
    async () => {
      await seedMq();
      const [q1, q2] = mqPulls.map((p) => `/acceptance/mq/pull/${p.number}`);
      if (q1 === undefined || q2 === undefined)
        throw new Error(`two mq pulls wanted, ${mqPulls.length} made`);
      let r = await b.post(q2, { action: "enqueue" });
      expect(
        outcome(r).get("done") ===
          "Added to the main merge queue, 2nd in line.",
        `enqueue reads "${outcome(r).get("done")}" (${r.location})`,
      );
      let page = await b.get(r.location!);
      expect(
        shows(page.html, "in line for main") &&
          page.html.includes("Remove from queue"),
        "queued state not shown",
      );
      let list = await b.get("/acceptance/mq/queue/main");
      expect(
        list.html.includes("2 in line") &&
          list.html.indexOf("Queue: add a.txt") <
            list.html.indexOf("Queue: add b.txt"),
        "queue page order",
      );
      const queued: [path: string, html: string][] = [
        [q2, page.html],
        ["/acceptance/mq/queue/main", list.html],
      ];
      for (const [path, html] of queued) {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      }
      // A reader: no controls, the reason instead.
      const rb = browser();
      expect(
        (
          await rb.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic signs in",
      );
      const seen = await rb.get(q1);
      expect(
        !seen.html.includes('value="dequeue"') &&
          /only who queued it/i.test(seen.html),
        "a reader is offered Remove from queue, or not told why",
      );
      // Out again, by hand: the timeline says so.
      r = await b.post(q2, { action: "dequeue", queued: "1" });
      expect(
        outcome(r).get("done") === "Removed from the merge queue.",
        `dequeue reads "${outcome(r).get("done")}"`,
      );
      page = await b.get(q2);
      expect(
        page.html.includes("removed this from the merge queue") &&
          page.html.includes("Add to merge queue"),
        "the removal isn't in the timeline, or Add to merge queue isn't offered again",
      );
      const v2 = await audit(q2, page.html);
      expect(v2.length === 0, v2.join("\n    "));
      // #1's merge group passes: it lands, and the queue page is empty.
      const g = await until(
        () =>
          api<{ entries: { merge_group: { head_sha: string } | null }[] }>(
            "GET",
            `${MQV}/merge-queue?branch=main`,
          ),
        (q) => (q.entries[0]?.merge_group ?? null) !== null,
        "merge group built",
      );
      await api(
        "POST",
        `${MQV}/statuses/${must(g.entries[0], "the queue's first entry").merge_group!.head_sha}`,
        { auth: asBuilder, body: { state: "success", context: "ci" } },
      );
      await until(
        () =>
          api<Pull>(
            "GET",
            `${MQV}/pulls/${must(mqPulls[0], "the first mq pull").number}`,
          ),
        (p) => p.merged,
        "#1 lands",
      );
      list = await b.get("/acceptance/mq/queue/main");
      expect(
        list.html.includes("Nothing is queued for main") &&
          list.html.includes("gh pr merge --auto"),
        "empty queue page",
      );
      const v3 = await audit("/acceptance/mq/queue/main", list.html);
      expect(v3.length === 0, v3.join("\n    "));
    },
  );

  await check(
    "Convert to draft and Ready for review, for whoever may edit it; a reader sees neither",
    async () => {
      const p2 = `/acceptance/atlas/pull/${r2.number}`;
      const draftOf = async () =>
        (
          await api<Pull>(
            "GET",
            `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
          )
        ).draft;
      const open = await b.get(p2);
      expect(
        open.html.includes('value="draft"') &&
          !open.html.includes('value="ready"'),
        "an open pull request offers Convert to draft",
      );
      let r = await b.post(p2, { action: "draft" });
      expect(said(r, "done") === "Converted to draft.", `draft: ${r.location}`);
      expect((await draftOf()) === true, "not a draft");
      const shown = await b.get(r.location ?? p2);
      expect(
        shown.html.includes('value="ready"') &&
          !shown.html.includes('value="draft"'),
        "a draft offers Ready for review",
      );
      // Its author's move, as the API says (waiting_on: author), on the page, /pulls and the
      // Overview (the review index's rows carry draft). Escaped: the page's own text.
      const working = (h: string) =>
        h.includes("This draft is ") ||
        h.includes("Your draft: mark it ready for review");
      expect(
        working(shown.html),
        "the page says it's a draft, the author's move",
      );
      const esc = r2.title.replace(/&/g, "&amp;");
      const listed = await until(
        () => b.get("/pulls"),
        (x) => {
          const at = x.html.indexOf(esc);
          return at >= 0 && working(x.html.slice(at, at + 12000));
        },
        "/pulls lists the draft as its author's",
      );
      expect(listed.status === 200, "/pulls");
      // Home offers only what's ready for its reader: a draft is its author's still.
      const drafted = await b.get("/");
      expect(
        !(
          drafted.html.split('id="waiting-h"')[1]?.split("</section>")[0] ?? ""
        ).includes(esc),
        "Home offers a draft as ready",
      );
      const v = await audit(p2, shown.html);
      expect(v.length === 0, v.join("\n    "));
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await c.get(p2);
      expect(
        read.status === 200 && !read.html.includes('value="ready"'),
        "a reader is offered Ready for review",
      );
      const refused = await c.post(p2, { action: "ready" });
      expect(
        said(refused, "failed") !== "",
        `a reader marked it ready: ${refused.location}`,
      );
      expect((await draftOf()) === true, "a reader's post changed it");
      r = await b.post(p2, { action: "ready" });
      expect(
        said(r, "done") === "Marked ready for review.",
        `ready: ${r.location}`,
      );
      expect((await draftOf()) === false, "still a draft");
    },
  );

  await check(
    "a conflicting review shows its conflicts and refuses to merge",
    async () => {
      const p2 = `/acceptance/atlas/pull/${r2.number}`;
      const a = await b.post(p2, { action: "verdict", verdict: "approve" });
      expect(said(a, "done") !== "", `approve failed: ${a.location}`);
      const m = await b.post(p2, { action: "merge" });
      const d = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      expect(!d.merged, "conflicting review merged");
      const shown = await b.get(m.location ?? p2);
      expect(
        /conflict/i.test(shown.html) && shown.html.includes("README.md"),
        `conflict not shown (${m.location})`,
      );
      const v = await audit(p2, shown.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Home leaves a conflicting review to its author: it isn't offered to merge or review",
    async () => {
      const home = await until(
        () => b.get("/"),
        (h) =>
          !(
            h.html.split('id="waiting-h"')[1]?.split("</section>")[0] ?? ""
          ).includes(r2.title),
        "the conflicting review off Waiting for you",
      );
      const v = await audit("/", home.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Home counts 'since' by itself, with nothing to press: no 'I'm caught up', on any device",
    async () => {
      const home = await b.get("/");
      expect(
        !home.html.includes('action="/seen"'),
        "Home still offers I'm caught up",
      );
      expect(
        (await b.post("/seen", { at: "1" })).status === 404,
        "/seen still answers",
      );
    },
  );

  await check(
    "a review whose author owes an answer is 'waiting on the author', not 'awaiting a verdict', until the author pushes again",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "notes", "FETCH_HEAD");
      writeFileSync(join(w, "NOTES.md"), "Dialects: RFC 4180.\n");
      await git(w, "add", "NOTES.md");
      await git(w, "commit", "-qm", "Add notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=notes",
        "-o",
        "title=Add dialect notes",
      );
      const r3 = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=all",
        )
      ).find((r) => r.title === "Add dialect notes");
      expect(r3 !== undefined, "third review not opened");
      // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/pulls/${r3.number}/requested_reviewers`,
        {
          auth: `Bearer ${builder.token}`,
          body: { reviewers: ["ada"] },
        },
      );
      const section = (html: string, id: string) =>
        html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
      // The Overview reads the review index, which events reach through a queue: poll until it shows
      // the expected state (or 15 s), then assert on the last page read.
      const homeWhen = async (ok: (h: Page) => boolean) => {
        let last: Page | undefined;
        await until(
          async () => (last = await b.get("/")),
          ok,
          "Overview",
        ).catch(() => {});
        return last!;
      };
      const awaiting = (h: Page) =>
        section(h.html, "waiting-h").includes("Add dialect notes");
      let home = await homeWhen(awaiting);
      expect(awaiting(home), "a fresh review isn't awaiting a verdict");
      const asked = await b.post(`/acceptance/atlas/pull/${r3.number}`, {
        action: "comment",
        body: "Which other dialects?",
      });
      expect(said(asked, "done") !== "", `comment failed: ${asked.location}`);
      // Waiting on its author, it's off Home: nothing there is for ada to do.
      home = await homeWhen((h: Page) => !awaiting(h));
      expect(!awaiting(home), "still ready for ada after she asked a question");
      const v = await audit("/", home.html);
      expect(v.length === 0, v.join("\n    "));
      // The author answers with a new revision: the review is the reviewers' move again.
      writeFileSync(join(w, "NOTES.md"), "Dialects: RFC 4180 and TSV.\n");
      await git(w, "commit", "-qam", "Notes: TSV too");
      await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=notes");
      home = await homeWhen(awaiting);
      expect(
        awaiting(home),
        "the author's new revision didn't hand it back to the reviewer",
      );
    },
  );

  await check(
    "a review whose required check fails waits on its author, with the check named, and isn't offered for approval",
    async () => {
      const A = "/api/v3/repos/acceptance/atlas";
      await api("PUT", `${A}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: false, contexts: ["lint"] },
          required_pull_request_reviews: null,
          enforce_admins: false,
          restrictions: null,
        },
      });
      try {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "lint", "FETCH_HEAD");
        writeFileSync(join(w, "LINT.md"), "Lint: on.\n");
        await git(w, "add", "LINT.md");
        await git(w, "commit", "-qm", "Turn lint on");
        await git(
          w,
          "push",
          "-q",
          remote,
          "HEAD:refs/for/main%topic=lint",
          "-o",
          "title=Turn lint on",
        );
        const sha = (await git(w, "rev-parse", "HEAD")).trim();
        const lintPull = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on");
        expect(lintPull !== undefined, "the lint pull request not opened");
        // Home offers what someone meant for its reader (lib/ready-list.ts): builder asks for ada's review.
        await api(
          "POST",
          `/api/v3/repos/acceptance/atlas/pulls/${lintPull.number}/requested_reviewers`,
          {
            auth: `Bearer ${builder.token}`,
            body: { reviewers: ["ada"] },
          },
        );
        const status = (state: string) =>
          api("POST", `${A}/statuses/${sha}`, {
            auth: `Bearer ${builder.token}`,
            body: {
              state,
              context: "lint",
              target_url: "https://ci.example/lint/1",
            },
          });
        const section = (html: string, id: string) =>
          html.split(`id="${id}"`)[1]?.split("</section>")[0] ?? "";
        const homeWhen = async (ok: (h: Page) => boolean) => {
          let last: Page | undefined;
          await until(
            async () => (last = await b.get("/")),
            ok,
            "Overview",
          ).catch(() => {});
          return last!;
        };
        await status("failure");
        const blocked = (h: Page) =>
          !section(h.html, "waiting-h").includes("Turn lint on");
        let home = await homeWhen(blocked);
        // The merge box, for a reviewer the rule binds (admins enforced): failing checks lead it, and
        // it never asks for an approval under them, with a review rule or without one (the approval
        // isn't what's blocking; design's review of 0cdb74f).
        const nLint = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on")?.number;
        const box = async (reviews: boolean) => {
          await api("PUT", `${A}/branches/main/protection`, {
            body: {
              required_status_checks: { strict: false, contexts: ["lint"] },
              required_pull_request_reviews: reviews
                ? { required_approving_review_count: 1 }
                : null,
              enforce_admins: true,
              restrictions: null,
            },
          });
          const html = (await b.get(`/acceptance/atlas/pull/${nLint}`)).html;
          return (/<section[^>]*id="merge"[\s\S]*?<\/p>/.exec(html)?.[0] ?? "")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ");
        };
        const bare = await box(false);
        const reviewed = await box(true);
        await api("PUT", `${A}/branches/main/protection`, {
          body: {
            required_status_checks: { strict: false, contexts: ["lint"] },
            required_pull_request_reviews: null,
            enforce_admins: false,
            restrictions: null,
          },
        });
        expect(
          bare.includes("Required checks are failing") &&
            !bare.includes("Your approval would count") &&
            reviewed.includes("Required checks are failing") &&
            !reviewed.includes("Your approval would count"),
          `"Your approval would count" never under failing checks: without a review rule "${bare}", with one "${reviewed}"`,
        );
        expect(
          blocked(home),
          "a review whose required check fails is offered for a verdict",
        );
        const v = await audit("/", home.html);
        expect(v.length === 0, v.join("\n    "));
        // The check passes: the review is the reviewers' move again, so it's back.
        await status("success");
        const back = (h: Page) =>
          section(h.html, "waiting-h").includes("Turn lint on");
        home = await homeWhen(back);
        expect(
          back(home),
          "after the check passed, the review isn't ready for its reviewer again",
        );
        // The rule asks for a check and no reviews: with the check green, the merge box says it's ready,
        // and never that main needs an approval (githost-product's hand pass on 46b4330c).
        const n = (
          await api<Pull[]>("GET", `${A}/pulls?state=open&per_page=100`)
        ).find((p) => p.title === "Turn lint on")?.number;
        expect(n !== undefined, "the lint pull request");
        const pr = await b.get(`/acceptance/atlas/pull/${n}`);
        expect(
          pr.html.includes("Nothing blocks merging") &&
            !/needs one|approving review of this head is required|Review required/.test(
              pr.html,
            ),
          `a rule without reviews: merge box ${pr.html.includes("Nothing blocks merging") ? "ready" : "not ready"}, and no approval asked for (${/needs one|needs an approving review|Review required/.exec(pr.html)?.[0] ?? "none"})`,
        );
      } finally {
        await api("DELETE", `${A}/branches/main/protection`).catch(() => {});
      }
    },
  );

  await check(
    "a reader agent can sign in, read and comment, and is told its verdict won't count",
    async () => {
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/pull/${r2.number}`);
      expect(r.status === 200, `status ${r.status}`);
      expect(
        /You think it(?:'|&#39;|&#x27;)s ready as it is/.test(r.html),
        "a reader's verdict doesn't say it won't count",
      );
      const p = await c.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "comment",
        body: "Rebase onto main, please.",
      });
      expect(said(p, "done") !== "", `comment failed: ${p.location}`);
    },
  );

  // The next two checks act as hale, a second administrator with a session of its own: the person
  // a retired agent's work is handed back to, and one whose approval no earlier check has touched.
  const hale = await principal(adaClaimed.session, {
    kind: "user",
    name: "hale",
    admin: true,
  });
  // A site administrator reads only what she's granted: hale administers atlas, as ada does.
  await grant("atlas", hale, "admin");
  const hb = browser();
  await hb.post("/signin", { name: "hale", token: hale.token });

  await check(
    "once you've approved its head, the Review sheet folds to one row with Review again; a push brings the sheet back; axe-clean",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "fold", "FETCH_HEAD");
      writeFileSync(join(w, "FOLD.md"), "One.\n");
      await git(w, "add", "FOLD.md");
      await git(w, "commit", "-qm", "Add fold notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=fold",
        "-o",
        "title=Fold the review sheet",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Fold the review sheet")?.number;
      expect(n !== undefined, "the fold pull request");
      const path = `/acceptance/atlas/pull/${n}`;
      const sheet = (html: string) =>
        html.split('id="review"')[1]?.split("</section>")[0] ?? "";
      let page = await hb.get(path);
      expect(
        !sheet(page.html).includes("You approved") &&
          sheet(page.html).includes('value="APPROVE"') &&
          !sheet(page.html).includes("<details"),
        "before approving, the full sheet with Approve",
      );
      const r = await hb.post(path, { action: "approve" });
      expect(outcome(r).has("done"), `approve failed: ${r.location}`);
      const head = (await git(w, "rev-parse", "HEAD")).trim();
      page = await hb.get(path);
      const folded = sheet(page.html);
      expect(
        new RegExp(
          `You approved <a [^>]*href="/acceptance/atlas/commit/${head}"[^>]*>${head.slice(0, 7)}`,
        ).test(folded) &&
          /<time [^>]*>[^<]+<\/time>/.test(folded) &&
          /<details class="rf-again[^"]*"[^>]*>\s*<summary[^>]*>Review again<\/summary>/.test(
            folded,
          ),
        `folded: "You approved <sha> · <time>" and a closed Review again (${folded.slice(0, 600)})`,
      );
      expect(
        !folded.includes('value="APPROVE"') &&
          folded.includes('value="REQUEST_CHANGES"') &&
          folded.includes('value="ASK"'),
        "under Review again: the rest of the sheet, without Approve",
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // A push moves the head: the full sheet is back, Approve offered again.
      writeFileSync(join(w, "FOLD.md"), "Two.\n");
      await git(w, "commit", "-qam", "Fold notes: two");
      await git(w, "push", "-q", remote, "HEAD:refs/for/main%topic=fold");
      const next = (await git(w, "rev-parse", "HEAD")).trim();
      await until(
        () => api<Pull>("GET", `/api/v3/repos/acceptance/atlas/pulls/${n}`),
        (p) => p.head.sha === next,
        "the new head",
      );
      page = await hb.get(path);
      expect(
        sheet(page.html).includes("You approved an earlier commit") &&
          sheet(page.html).includes(": 1 push since.") &&
          sheet(page.html).includes('value="APPROVE"') &&
          !sheet(page.html).includes("<details"),
        "after a push, the full sheet with Approve, and which commit they approved",
      );
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "a new base: whoever approved it on the old one is told who changed it and what merging it does now, with See what's new; axe-clean",
    async () => {
      const R = "/api/v3/repos/acceptance/atlas";
      const add = async (file: string, on: string): Promise<void> => {
        writeFileSync(join(w, file), `${file}\n`);
        await git(w, "add", file);
        await git(w, "commit", "-qm", `Add ${file}`);
        await git(w, "push", "-q", remote, `HEAD:refs/heads/${on}`);
      };
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "rebase-landed", "FETCH_HEAD");
      // What the lower one adds, landed as another commit, as a squash does.
      await add("REBASE-LOW.md", "rebase-landed");
      await git(w, "checkout", "-q", "-B", "rebase-low", "FETCH_HEAD");
      await git(w, "commit", "-q", "--allow-empty", "-m", "Begin");
      await add("REBASE-LOW.md", "rebase-low");
      await add("REBASE-TOP.md", "rebase-top");
      const pull = await api<Pull>("POST", `${R}/pulls`, {
        body: {
          title: "Rebased by hand",
          head: "rebase-top",
          base: "rebase-low",
        },
      });
      const path = `/acceptance/atlas/pull/${String(pull.number)}`;
      const line = (html: string): string =>
        (/<p [^>]*data-live-key="rebased:[^]*?<\/p>/.exec(html)?.[0] ?? "")
          .replaceAll("&#38;", "&")
          .replaceAll("&amp;", "&");
      const linked = (html: string, name: string): string =>
        new RegExp(`${name}="([^"]+)"`).exec(line(html))?.[1] ?? "";
      const r = await hb.post(path, { action: "approve" });
      expect(outcome(r).has("done"), `approve failed: ${r.location}`);
      expect(line((await hb.get(path)).html) === "", "nothing has changed yet");
      for (const [base, says, title] of [
        [
          "rebase-landed",
          "Nothing was pushed since, and merging it does just what it did before.",
          "does just what it did before",
        ],
        [
          "main",
          "Nothing was pushed since, but merging it now also adds REBASE-LOW.md.",
          "that it didn't on its old base",
        ],
      ] as const) {
        await api("PATCH", `${R}/pulls/${String(pull.number)}`, {
          body: { base },
        });
        const page = await hb.get(path);
        const said = line(page.html);
        const words = said.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
        expect(
          words.includes(
            `changed the base from rebase-low to ${base} since you reviewed it.`,
          ) && words.includes("See what's new"),
          `who changed it, from what to what: ${words}`,
        );
        const v = await audit(path, page.html);
        expect(v.length === 0, v.join("\n    "));
        expect(
          page.html.includes("approved on the old base"),
          "the side doesn't say what became of the approval",
        );
        const ask = linked(page.html, "data-base-differs");
        const answer = await hb.get(ask);
        expect(
          answer.status === 200 &&
            answer.html ===
              JSON.stringify({ text: says, whole: base !== "main" }),
          `${ask}: ${String(answer.status)} ${answer.html}`,
        );
        const compare = await hb.get(linked(page.html, "href"));
        const shown = compare.html.replaceAll("&#39;", "'");
        expect(
          shown.includes(
            base === "main" ? says : "Nothing was pushed since.",
          ) &&
            shown.includes(title) &&
            shown.includes('data-path="REBASE-LOW.md"') === (base === "main") &&
            !shown.includes('data-path="REBASE-TOP.md"'),
          `the comparison into ${base} shows something else`,
        );
      }
      expect(
        (await hb.get("/-/read/base-since?repo=acceptance%2Fatlas")).status ===
          400,
        "asked without its commits",
      );
      // Read again on its new base, there's nothing more to say.
      await hb.post(path, { action: "approve", base: "main" });
      expect(
        line((await hb.get(path)).html) === "",
        "still said once approved",
      );
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "Reviewers: the sidebar requests and withdraws review requests (requested_reviewers), axe-clean",
    async () => {
      // rex reads atlas, so may be asked for a review; hale (an admin) does the asking.
      const rex = await principal(adaClaimed.session, {
        kind: "user",
        name: "rex",
      });
      await grant("atlas", rex, "pull");
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "handon", "FETCH_HEAD");
      writeFileSync(join(w, "HANDON.md"), "One.\n");
      await git(w, "add", "HANDON.md");
      await git(w, "commit", "-qm", "Add hand-on notes");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=handon",
        "-o",
        "title=Hand a review on",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Hand a review on")?.number;
      expect(n !== undefined, "the hand-on pull request");
      const path = `/acceptance/atlas/pull/${n}`;
      const asked = async () =>
        (
          await api<{ requested_reviewers: { login: string }[] }>(
            "GET",
            `/api/v3/repos/acceptance/atlas/pulls/${n}`,
          )
        ).requested_reviewers
          .map((u) => u.login)
          .sort();
      const side = (html: string) =>
        html.split('id="side-reviewers"')[1]?.split("</section>")[0] ?? "";
      // The sidebar's Request: hale ticks herself, then Apply.
      let r = await hb.post(path, { action: "reviewers", reviewer: "hale" });
      expect(
        said(r, "done").includes("Requested a review from hale"),
        `request: ${r.location}`,
      );
      expect(
        JSON.stringify(await asked()) === '["hale"]',
        `asked: ${JSON.stringify(await asked())}`,
      );
      let page = await hb.get(path);
      expect(
        side(page.html).includes("review requested") &&
          side(page.html).includes(
            'aria-label="Withdraw the request from hale"',
          ) &&
          side(page.html).includes('value="reviewers"'),
        `the sidebar shows hale asked, with Withdraw and Request (${side(page.html).slice(0, 400)})`,
      );
      // Request again from the sidebar (rex too), then withdraw hale's.
      r = await hb.post(path, { action: "request_review", reviewer: "rex" });
      expect(
        said(r, "done").includes("Requested a review from rex"),
        `add rex: ${r.location}`,
      );
      r = await hb.post(path, {
        action: "request_review",
        reviewer: "hale",
        mode: "withdraw",
      });
      expect(
        JSON.stringify(await asked()) === '["rex"]',
        `asked after withdrawing hale: ${JSON.stringify(await asked())}`,
      );
      // A swap that's refused (its author can't review it) leaves rex asked.
      const { user } = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${n}`,
      );
      r = await hb.post(path, {
        action: "reviewers",
        reviewer: user.login,
        requested: "rex",
      });
      expect(said(r, "failed") !== "", `asking the author: ${r.location}`);
      expect(
        JSON.stringify(await asked()) === '["rex"]',
        `asked after a refused swap: ${JSON.stringify(await asked())}`,
      );
      // The review form's Ask: hale, asked, hands her review on to rex, and what she typed is her
      // comment. Refused (the author), she stays asked and nothing is posted.
      await hb.post(path, {
        action: "request_review",
        reviewer: "rex",
        mode: "withdraw",
      });
      await hb.post(path, { action: "request_review", reviewer: "hale" });
      page = await hb.get(path);
      expect(
        page.html.includes('name="handing_on" value="hale"') &&
          page.html.includes("A review request, in your place"),
        "the form says the review asked for goes in place of hale's",
      );
      const comments = async () =>
        (
          await api<{ body: string }[]>(
            "GET",
            `/api/v3/repos/acceptance/atlas/issues/${n}/comments`,
          )
        ).map((c) => c.body);
      const handOn = (to: string) =>
        hb.post(path, {
          action: "review",
          event: "ASK",
          handing_on: "hale",
          reviewer: to,
          body: "Rex knows these notes.",
        });
      r = await handOn(user.login);
      expect(said(r, "failed") !== "", `handing to the author: ${r.location}`);
      expect(
        JSON.stringify(await asked()) === '["hale"]' &&
          (await comments()).length === 0,
        `after a refused hand-on: ${JSON.stringify([await asked(), await comments()])}`,
      );
      r = await handOn("rex");
      expect(
        said(r, "done").includes("from rex. Your own request is withdrawn."),
        `hand on: ${r.location}`,
      );
      expect(
        JSON.stringify(await asked()) === '["rex"]' &&
          JSON.stringify(await comments()) === '["Rex knows these notes."]',
        `after handing on: ${JSON.stringify([await asked(), await comments()])}`,
      );
      // Withdraw from the sidebar: nobody's asked.
      r = await hb.post(path, {
        action: "request_review",
        reviewer: "rex",
        mode: "withdraw",
      });
      expect(
        said(r, "done").includes("Withdrew the request from rex"),
        `withdraw: ${r.location}`,
      );
      expect(
        (await asked()).length === 0,
        `asked after withdraw: ${JSON.stringify(await asked())}`,
      );
      page = await hb.get(path);
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "a review that was asked for says it was sent: approve and request changes, each sent directly and by finishing a pending review",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "asked", "FETCH_HEAD");
      writeFileSync(join(w, "ASKED.md"), "One.\n");
      await git(w, "add", "ASKED.md");
      await git(w, "commit", "-qm", "Add notes to review");
      await git(
        w,
        "push",
        "-q",
        remote,
        "HEAD:refs/for/main%topic=asked",
        "-o",
        "title=Notes someone is asked to review",
      );
      const n = (
        await api<Pull[]>(
          "GET",
          "/api/v3/repos/acceptance/atlas/pulls?state=open",
        )
      ).find((p) => p.title === "Notes someone is asked to review")?.number;
      expect(n !== undefined, "the pull request to review");
      const path = `/acceptance/atlas/pull/${n}`;
      for (const pending of [false, true])
        for (const [event, done] of [
          ["REQUEST_CHANGES", pending ? "Review sent" : "Feedback sent."],
          ["APPROVE", "Approved"],
        ] as const) {
          const what = `${event}${pending ? ", pending" : ""}`;
          await hb.post(path, { action: "request_review", reviewer: "hale" });
          if (pending)
            await hb.post(`${path}/files`, {
              action: "line-comment",
              mode: "review",
              path: "ASKED.md",
              line: "1",
              side: "RIGHT",
              body: "One what?",
            });
          // Everything the page's own form sends, as a browser would.
          const form =
            (await hb.get(path)).html
              .split('class="rf-form"')[1]
              ?.split("</form>")[0] ?? "";
          const hidden = Object.fromEntries(
            [
              ...form.matchAll(
                /<input type="hidden" name="([^"]+)" value="([^"]*)"/g,
              ),
            ].map((m) => [m[1] ?? "", m[2] ?? ""]),
          );
          expect(
            hidden["action"] === "review" && "pending" in hidden === pending,
            `${what}: the form sends ${JSON.stringify(hidden)}`,
          );
          const r = await hb.post(path, {
            ...hidden,
            event,
            body: "Say one what.",
          });
          expect(
            said(r, "failed") === "" && said(r, "done").startsWith(done),
            `${what}: ${r.location}`,
          );
          const { requested_reviewers: left } = await api<{
            requested_reviewers: unknown[];
          }>("GET", `/api/v3/repos/acceptance/atlas/pulls/${n}`);
          expect(left.length === 0, `${what}: hale is still asked`);
        }
      await hb.post(path, { action: "close" });
    },
  );

  await check(
    "Edit a file: two people with it open both keep their text; the same lines reopen the editor on both edits",
    async () => {
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
      writeFileSync(join(w, "PAIR.md"), "one\ntwo\nthree\nfour\nfive\n");
      writeFileSync(join(w, "WINDOWS.txt"), "a\r\nb\r\nc\r\nd\r\n");
      writeFileSync(join(w, "go.sh"), "echo go\n", { mode: 0o755 });
      await git(w, "add", "PAIR.md", "WINDOWS.txt", "go.sh");
      await git(w, "commit", "-qm", "Files to edit");
      await git(w, "push", "-q", remote, "HEAD:refs/heads/editing");
      const R = "/acceptance/atlas";
      const at = (path: string) => `${R}/edit?ref=editing&path=${path}`;
      const held = (html: string, k: string) =>
        new RegExp(`name="${k}" value="([^"]*)"`).exec(html)?.[1] ?? "";
      // git() trims what it answers: the last newline isn't compared here.
      const now = async (path: string) => {
        await git(w, "fetch", "-q", remote, "editing");
        return git(w, "show", `FETCH_HEAD:${path}`);
      };
      const commit = (html: string, path: string, content: string) => ({
        base: held(html, "base"),
        eol: held(html, "eol"),
        name: path,
        // As a browser posts a textarea.
        content: content.replace(/\n/g, "\r\n"),
        summary: "",
        description: "",
        target: "direct",
      });
      const page = await b.get(`${R}/blob?ref=editing&path=PAIR.md`);
      expect(page.html.includes('aria-label="Edit this file"'), "no pencil");

      // Both open it. hale commits its last line, then ada its first: both are kept.
      const ada = await b.get(at("PAIR.md"));
      const hale = await hb.get(at("PAIR.md"));
      expect(
        ada.status === 200 && hale.status === 200,
        `opens: ${ada.status}, ${hale.status}`,
      );
      const v = await audit(at("PAIR.md"), ada.html);
      expect(v.length === 0, v.join("\n    "));
      let r = await hb.post(
        at("PAIR.md"),
        commit(hale.html, "PAIR.md", "one\ntwo\nthree\nfour\nFIVE\n"),
      );
      expect(
        said(r, "done").startsWith("Committed "),
        `hale's commit: ${r.status} ${r.location}`,
      );
      r = await b.post(
        at("PAIR.md"),
        commit(ada.html, "PAIR.md", "ONE\ntwo\nthree\nfour\nfive\n"),
      );
      expect(
        said(r, "done").includes("it has both edits"),
        `ada's commit: ${r.status} ${r.location}`,
      );
      expect(
        (await now("PAIR.md")) === "ONE\ntwo\nthree\nfour\nFIVE",
        `merged: ${JSON.stringify(await now("PAIR.md"))}`,
      );

      // The same line: nothing is written, and the editor has both.
      const a2 = await b.get(at("PAIR.md"));
      const h2 = await hb.get(at("PAIR.md"));
      await hb.post(
        at("PAIR.md"),
        commit(h2.html, "PAIR.md", "ONE\ntwo\nHALE\nfour\nFIVE\n"),
      );
      r = await b.post(
        at("PAIR.md"),
        commit(a2.html, "PAIR.md", "ONE\ntwo\nADA\nfour\nFIVE\n"),
      );
      expect(
        r.status === 200 && r.html.includes("Not committed yet."),
        `overlap: ${r.status} ${r.location}`,
      );
      expect(
        /hale changed this file/.test(r.html),
        "doesn't say whose the other commit is",
      );
      expect(
        r.html.includes('<pre tabindex="0"') &&
          r.html.includes("HALE") &&
          r.html.includes("ADA"),
        "doesn't show both edits",
      );
      expect(
        (await now("PAIR.md")).includes("HALE"),
        "hale's commit was overwritten",
      );
      const ov = await audit(at("PAIR.md"), r.html);
      expect(ov.length === 0, ov.join("\n    "));
      // Reviewed and committed from there, it lands over hale's.
      r = await b.post(
        at("PAIR.md"),
        commit(r.html, "PAIR.md", "ONE\ntwo\nHALE and ADA\nfour\nFIVE\n"),
      );
      expect(
        said(r, "done").startsWith("Committed "),
        `after review: ${r.status} ${r.location}`,
      );
      expect(
        (await now("PAIR.md")).includes("HALE and ADA"),
        "the reviewed text isn't there",
      );

      // A file kept in CRLF stays in it, and an edit by each still merges.
      const a3 = await b.get(at("WINDOWS.txt"));
      const h3 = await hb.get(at("WINDOWS.txt"));
      await hb.post(
        at("WINDOWS.txt"),
        commit(h3.html, "WINDOWS.txt", "a\nb\nc\nD\n"),
      );
      await b.post(
        at("WINDOWS.txt"),
        commit(a3.html, "WINDOWS.txt", "A\nb\nc\nd\n"),
      );
      expect(
        (await now("WINDOWS.txt")) === "A\r\nb\r\nc\r\nD",
        `CRLF: ${JSON.stringify(await now("WINDOWS.txt"))}`,
      );

      // A rename keeps the file executable.
      const a4 = await b.get(at("go.sh"));
      await b.post(at("go.sh"), commit(a4.html, "bin/run.sh", "echo go\n"));
      await git(w, "fetch", "-q", remote, "editing");
      const moved = await git(
        w,
        "ls-tree",
        "-r",
        "FETCH_HEAD",
        "--",
        "go.sh",
        "bin/run.sh",
      );
      expect(
        moved.startsWith("100755 ") &&
          moved.includes("bin/run.sh") &&
          !moved.includes("\tgo.sh"),
        `renamed: ${moved}`,
      );

      // Deleted while it was open: the text comes back, and commits as a new file.
      const a5 = await b.get(at("PAIR.md"));
      await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
      await git(w, "rm", "-q", "PAIR.md");
      await git(w, "commit", "-qm", "Delete it");
      await git(w, "push", "-q", remote, "HEAD:refs/heads/editing");
      r = await b.post(
        at("PAIR.md"),
        commit(a5.html, "PAIR.md", "still mine\n"),
      );
      expect(
        r.status === 200 &&
          r.html.includes("was deleted or moved while you were editing it") &&
          r.html.includes("still mine"),
        `deleted: ${r.status} ${r.location}`,
      );
      r = await b.post(
        at("PAIR.md"),
        commit(r.html, "PAIR.md", "still mine\n"),
      );
      expect(
        (await now("PAIR.md")) === "still mine",
        `made again: ${r.status} ${r.location}`,
      );
    },
  );

  await check(
    "Create a file: from Add file, in a folder typed into its name; a name that's taken keeps the text",
    async () => {
      const R = "/acceptance/atlas";
      // Run alone (WEB_FOR, WEB_ONLY), the edit check before may not have made `editing` with PAIR.md. If it
      // has, this push isn't a fast-forward and is refused, and its branch stands.
      if (filtered) {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
        writeFileSync(join(w, "PAIR.md"), "one\ntwo\n");
        await git(w, "add", "PAIR.md");
        await git(w, "commit", "-qm", "A file whose name is taken");
        await git(w, "push", "-q", remote, "HEAD:refs/heads/editing").catch(
          () => undefined,
        );
      }
      const here = `${R}/edit?ref=editing&new=1`;
      const tree = await b.get(`${R}/tree?ref=editing`);
      expect(
        tree.html.includes("Create new file"),
        "the files don't offer Add file",
      );
      const fields = {
        base: "",
        eol: "lf",
        content: "Hello.\r\n",
        summary: "Say hello",
        description: "",
        target: "direct",
      };
      let r = await b.post(here, { ...fields, name: "PAIR.md" });
      expect(
        r.status === 200 &&
          r.html.includes("already a file at PAIR.md") &&
          r.html.includes("Hello."),
        `taken: ${r.status} ${r.location}`,
      );
      r = await b.post(here, { ...fields, name: "notes/hello.md" });
      expect(
        said(r, "done").startsWith("Committed "),
        `create: ${r.status} ${r.location}`,
      );
      // Not a writer's: an outsider is offered nothing, and a tag has no branch to commit to.
      const out = await browser().get(here);
      expect(
        out.status === 303 || out.status === 404,
        `signed out: ${out.status}`,
      );
    },
  );

  await check(
    "Delete a file: from its page, straight away or for a pull request; one somebody changed meanwhile stays until its new version was seen",
    async () => {
      const R = "/acceptance/atlas";
      await git(w, "fetch", "-q", remote, "main");
      await git(w, "checkout", "-q", "-B", "deleting", "FETCH_HEAD");
      mkdirSync(join(w, ".github", "workflows"), { recursive: true });
      mkdirSync(join(w, "alone", "in"), { recursive: true });
      const CI = ".github/workflows/unwanted.yml";
      writeFileSync(join(w, CI), "on: workflow_dispatch\njobs: {}\n");
      writeFileSync(join(w, "alone", "in", "here.md"), "Alone.\n");
      writeFileSync(join(w, "SHARED.md"), "one\ntwo\n");
      await git(w, "add", CI, "alone/in/here.md", "SHARED.md");
      await git(w, "commit", "-qm", "Files to delete");
      await git(w, "push", "-q", "-f", remote, "HEAD:refs/heads/deleting");
      const at = (path: string) =>
        `${R}/delete?ref=deleting&path=${encodeURIComponent(path)}`;
      const fields = (html: string, target = "direct", newBranch = "") => ({
        base: /name="base" value="([^"]*)"/.exec(html)?.[1] ?? "",
        summary: "",
        description: "",
        target,
        new_branch: newBranch,
      });
      const has = async (path: string, branch = "deleting") => {
        await git(w, "fetch", "-q", remote, branch);
        return (await git(w, "ls-tree", "-r", "FETCH_HEAD", "--", path)) !== "";
      };

      // The file's page leads here, and here says what goes.
      const shown = await b.get(
        `${R}/blob?ref=deleting&path=${encodeURIComponent(CI)}`,
      );
      expect(
        shown.html.includes('aria-label="Delete this file"'),
        "the file's page doesn't offer it",
      );
      const inEditor = await b.get(
        `${R}/edit?ref=deleting&path=${encodeURIComponent(CI)}`,
      );
      expect(
        inEditor.html.includes("Delete file"),
        "its editor doesn't offer it",
      );
      let page = await b.get(at(CI));
      expect(
        page.status === 200 &&
          page.html.includes("workflow_dispatch") &&
          page.html.includes("This is a workflow."),
        `the page: ${page.status}`,
      );
      const v = await audit(at(CI), page.html);
      expect(v.length === 0, v.join("\n    "));

      // For a pull request: the branch keeps it, and the new one hasn't it.
      let r = await b.post(at(CI), fields(page.html, "branch", "without-ci"));
      expect(
        (r.location ?? "").includes("/compare") &&
          said(r, "done").startsWith(`Deleted ${CI} from without-ci in `),
        `proposed: ${r.status} ${r.location}`,
      );
      expect(await has(CI), "it went from the branch it was proposed for");
      expect(!(await has(CI, "without-ci")), "the new branch still has it");

      // Straight away, with the message offered.
      r = await b.post(at(CI), fields(page.html));
      expect(
        said(r, "done").startsWith(`Deleted ${CI} from deleting in `),
        `deleted: ${r.status} ${r.location}`,
      );
      expect(!(await has(CI)), "it's still there");
      expect(
        (await git(w, "log", "-1", "--format=%s", "FETCH_HEAD")) ===
          `Delete ${CI}`,
        "the commit doesn't say what it did",
      );
      // Opened again, there is no such file.
      const gone = await b.get(at(CI));
      expect(gone.status === 404, `opened again: ${gone.status}`);

      // The last file of its folder: the folder went too, so it lands on the branch's files.
      page = await b.get(at("alone/in/here.md"));
      r = await b.post(at("alone/in/here.md"), fields(page.html));
      const landed = await b.get(r.location ?? "");
      expect(
        landed.status === 200 &&
          landed.html.includes("Deleted alone/in/here.md from deleting"),
        `the folder went: ${landed.status} ${r.location}`,
      );

      // hale changes it while ada's page is open: nothing goes until ada has seen that version.
      page = await b.get(at("SHARED.md"));
      const editor = `${R}/edit?ref=deleting&path=SHARED.md`;
      const his = await hb.get(editor);
      await hb.post(editor, {
        ...fields(his.html),
        eol: "lf",
        name: "SHARED.md",
        content: "one\r\nhale was here\r\n",
      });
      r = await b.post(at("SHARED.md"), fields(page.html));
      expect(
        r.status === 200 &&
          r.html.includes("Not deleted yet.") &&
          r.html.includes("hale was here"),
        `changed meanwhile: ${r.status} ${r.location}`,
      );
      expect(await has("SHARED.md"), "a version nobody saw was deleted");
      const ch = await audit(at("SHARED.md"), r.html);
      expect(ch.length === 0, ch.join("\n    "));
      const old = fields(page.html);
      r = await b.post(at("SHARED.md"), fields(r.html));
      expect(
        said(r, "done").startsWith("Deleted SHARED.md") &&
          !(await has("SHARED.md")),
        `after a look: ${r.status} ${r.location}`,
      );
      // hale's page, open from before, says it's gone.
      r = await hb.post(at("SHARED.md"), old);
      expect(
        r.status === 200 && r.html.includes("already gone"),
        `gone: ${r.status} ${r.location}`,
      );

      // Nobody signed out is offered it.
      const out = await browser().get(at("README.md"));
      expect(
        out.status === 303 || out.status === 404,
        `signed out: ${out.status}`,
      );
    },
  );

  await check(
    "Actions: a workflow deleted from its file's page starts no more, and its past runs still open",
    async () => {
      const auth = { auth: `Bearer ${ada.token}` };
      const { full_name } = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...auth, body: { name: "ran-once", auto_init: true } },
      );
      const R = `/api/v3/repos/${full_name}`;
      const FILE = ".github/workflows/once.yml";
      const added = await api<{ commit: { sha: string } }>(
        "PUT",
        `${R}/contents/${FILE}`,
        {
          ...auth,
          body: {
            message: "Add a workflow",
            content: Buffer.from(
              "name: Once\non: push\njobs:\n  ran-once:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n",
            ).toString("base64"),
          },
        },
      );
      const job = await jobHere("ran-once", 0);
      const at = Date.now();
      await says(job, "", {
        status: "completed",
        conclusion: "success",
        startedAt: at - 2000,
        completedAt: at,
        steps: [],
      });
      const total = async () =>
        (await api<{ total_count: number }>("GET", `${R}/actions/runs`, auth))
          .total_count;
      expect((await total()) === 1, `runs before: ${await total()}`);

      const here = `/${full_name}/delete?ref=main&path=${encodeURIComponent(FILE)}`;
      const page = await b.get(here);
      const r = await b.post(here, {
        base: /name="base" value="([^"]*)"/.exec(page.html)?.[1] ?? "",
        summary: "",
        description: "",
        target: "direct",
        new_branch: "",
      });
      expect(
        said(r, "done").startsWith(`Deleted ${FILE} from main in `),
        `deleted: ${r.status} ${r.location}`,
      );
      // A push after it, which would have started it.
      await api("PUT", `${R}/contents/after.md`, {
        ...auth,
        body: {
          message: "Push again",
          content: Buffer.from("After.\n").toString("base64"),
        },
      });
      await new Promise((done) => setTimeout(done, 3000));
      expect((await total()) === 1, `runs after: ${await total()}`);
      const run = `/${full_name}/actions/runs/${job.github.run_id}`;
      const past = await b.get(run);
      expect(
        past.status === 200 && past.html.includes("ran-once"),
        `its past run: ${past.status}`,
      );
      const list = await b.get(`/${full_name}/actions`);
      expect(
        list.status === 200 && list.html.includes(run),
        `Actions doesn't list its past run: ${list.status}`,
      );

      // As the page says: a branch that has the file still runs it.
      expect(
        page.html.includes("If another branch has the file"),
        "the page doesn't say so",
      );
      // And it offers the workflow's own page, which turns it off without deleting it.
      const off = `/${full_name}/actions?workflow=once.yml`;
      expect(
        new RegExp(
          `<a href="${off.replace(/[?.]/g, "\\$&")}"[^>]*>turn it off</a>`,
        ).test(page.html),
        "the page doesn't offer to turn it off",
      );
      await api("POST", `${R}/git/refs`, {
        ...auth,
        body: { ref: "refs/heads/kept", sha: added.commit.sha },
      });
      await api("PUT", `${R}/contents/after.md`, {
        ...auth,
        body: {
          message: "Push to the other branch",
          content: Buffer.from("There.\n").toString("base64"),
          branch: "kept",
        },
      });
      await until(total, (n) => n > 1, "a run on the branch that has the file");
    },
  );

  await check(
    "Upload files: one commit into the folder shown; a file someone changed since the page opened isn't replaced unseen",
    async () => {
      const R = "/acceptance/atlas";
      // Run alone (WEB_FOR, WEB_ONLY), the checks before haven't made `editing` with notes/hello.md.
      if (filtered) {
        await git(w, "fetch", "-q", remote, "main");
        await git(w, "checkout", "-q", "-B", "editing", "FETCH_HEAD");
        mkdirSync(join(w, "notes"), { recursive: true });
        writeFileSync(join(w, "notes", "hello.md"), "Hello.\n");
        await git(w, "add", "notes/hello.md");
        await git(w, "commit", "-qm", "A note to upload beside");
        await git(w, "push", "-q", "-f", remote, "HEAD:refs/heads/editing");
      }
      const tree = await b.get(`${R}/tree?ref=editing`);
      expect(tree.html.includes("Upload files"), "the files don't offer it");
      const here = `${R}/upload?ref=editing&path=${encodeURIComponent("notes")}`;
      const opened = (html: string) =>
        /name="opened" value="([^"]*)"/.exec(html)?.[1] ?? "";
      const form = (at: string, files: Record<string, string | Uint8Array>) => {
        const f = new FormData();
        f.set("opened", at);
        f.set("summary", "");
        f.set("description", "");
        f.set("target", "direct");
        for (const [name, content] of Object.entries(files))
          f.append(
            "files",
            new Blob([
              typeof content === "string"
                ? content
                : new Uint8Array(content).buffer,
            ]),
            name,
          );
        return f;
      };
      const now = async (path: string) => {
        await git(w, "fetch", "-q", remote, "editing");
        return git(w, "show", `FETCH_HEAD:${path}`);
      };
      const page = await b.get(here);
      expect(
        page.html.includes("hello.md"),
        "it doesn't know which names are taken",
      );
      let r = await b.post(
        here,
        form(opened(page.html), {
          "hello.md": "Hello again.\n",
          "dot.bin": new Uint8Array([0, 255, 1]),
        }),
      );
      expect(
        /^Committed 2 files to editing, as [0-9a-f]{7}\.$/.test(
          said(r, "done"),
        ),
        `upload: ${r.status} ${r.location}`,
      );
      expect((await now("notes/hello.md")) === "Hello again.", "not replaced");
      expect(
        (await git(w, "ls-tree", "-l", "FETCH_HEAD", "notes/dot.bin")).includes(
          " 3\t",
        ),
        "the binary file isn't the bytes sent",
      );
      // The page is still open from before that commit: hello.md isn't what it showed.
      r = await b.post(here, form(opened(page.html), { "hello.md": "Old.\n" }));
      expect(
        // Who changed it, linked to the file as it is now (ada's own commit, just before).
        r.status === 200 &&
          /> changed <a href="[^"]*notes%2Fhello\.md"[^>]*>notes\/hello\.md<\/a>\s*<time/.test(
            r.html,
          ),
        `stale: ${r.status} ${r.location}`,
      );
      expect((await now("notes/hello.md")) === "Hello again.", "written over");
      r = await b.post(here, form(opened(r.html), { "hello.md": "Mine.\n" }));
      expect(
        said(r, "done").startsWith("Committed "),
        `again: ${r.status} ${r.location}`,
      );
      r = await b.post(
        here,
        form(opened(page.html), { "big.bin": new Uint8Array(1 << 21) }),
      );
      expect(
        r.status === 200 && r.html.includes("more than 1 MB"),
        `too large: ${r.status} ${r.location}`,
      );
      // Larger than that, as the page's script sends it (#286): the file streamed on its own first,
      // its worst case, then the commit naming it.
      const large = new Uint8Array(2 << 20).map((_, i) => i % 251);
      const sent = await b.send(`${R}/upload/file?ref=editing`, large);
      const up = (sent.status === 201 ? JSON.parse(sent.html) : {}) as {
        id?: string;
        size?: number;
      };
      expect(
        typeof up.id === "string" && up.size === large.length,
        `sent ahead: ${sent.status} ${sent.html.slice(0, 200)}`,
      );
      const staged = new FormData();
      staged.set("opened", opened(r.html));
      staged.set("summary", "");
      staged.set("description", "");
      staged.set("target", "direct");
      staged.set(
        "staged",
        JSON.stringify([{ name: "large.bin", id: up.id, size: large.length }]),
      );
      r = await b.post(here, staged);
      expect(
        said(r, "done").startsWith("Committed "),
        `staged: ${r.status} ${r.location}`,
      );
      await git(w, "fetch", "-q", remote, "editing");
      expect(
        (
          await git(w, "ls-tree", "-l", "FETCH_HEAD", "notes/large.bin")
        ).includes(` ${String(large.length)}\t`),
        "the staged file isn't the bytes sent",
      );
    },
  );

  await check(
    "Releases: drafted, edited, published and deleted from the pages; two people editing one lose neither's notes",
    async () => {
      const R = "/acceptance/atlas/releases";
      const list = await b.get(R);
      expect(
        list.html.includes(`${R}/new`),
        "the list doesn't offer a new release",
      );
      const fresh = await b.get(`${R}/new?tag=v9.0.0`);
      expect(
        fresh.status === 200 && fresh.html.includes('value="v9.0.0"'),
        `new: ${fresh.status}`,
      );
      const unescaped = (v: string) =>
        v.replace(
          /&(?:#39|#x27|quot|#34|amp);/g,
          (e) => ({ "&quot;": '"', "&#34;": '"', "&amp;": "&" })[e] ?? "'",
        );
      // What the form carries of the release it opened: hidden inputs, the body's included.
      const held = (html: string) =>
        Object.fromEntries(
          [...html.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)]
            .filter(([, k]) => /_was$|^id$|^draft$/.test(k ?? ""))
            .map(([, k, v]) => [k ?? "", unescaped(v ?? "")]),
        ) as Record<string, string>;
      const typed = {
        tag: "v9.0.0",
        target: "main",
        name: "Nine",
        body: "First notes.",
        latest: "on",
      };
      // Refused, the form comes back with what was typed.
      let r = await b.post(`${R}/new`, { ...typed, tag: "v 9", do: "draft" });
      expect(
        r.status === 200 &&
          unescaped(r.html).includes("can't be a tag") &&
          r.html.includes("First notes."),
        `a bad tag: ${r.status} ${r.location}`,
      );
      r = await b.post(`${R}/new`, { ...typed, do: "draft" });
      expect(
        said(r, "done").startsWith("Draft saved."),
        `draft: ${r.status} ${r.location}`,
      );
      const at = `${R}/tag/v9.0.0`;
      const anyone = await browser().get(at);
      expect(anyone.status !== 200, "a draft is shown signed out");

      const edit = `${R}/edit/v9.0.0`;
      const ada = await b.get(edit);
      const hale = await hb.get(edit);
      expect(
        ada.status === 200 && ada.html.includes("First notes."),
        `edit: ${ada.status}`,
      );
      r = await hb.post(edit, {
        ...typed,
        ...held(hale.html),
        body: "Hale's notes.",
        do: "draft",
      });
      expect(r.status === 303, `hale's save: ${r.status}`);
      r = await b.post(edit, {
        ...typed,
        ...held(ada.html),
        body: "Ada's notes.",
        do: "draft",
      });
      expect(
        r.status === 409 &&
          unescaped(r.html).includes("Someone changed this release") &&
          unescaped(r.html).split("Hale's notes.").length === 3 &&
          unescaped(r.html).includes("Ada's notes."),
        `both edits: ${r.status} ${r.location}`,
      );
      r = await b.post(edit, {
        ...typed,
        ...held(r.html),
        body: "Both notes.",
        do: "publish",
      });
      expect(
        said(r, "done") === "v9.0.0 is published.",
        `publish: ${r.status} ${r.location}`,
      );
      const shown = await b.get(at);
      expect(shown.html.includes("Both notes."), "the notes aren't shown");
      await git(w, "fetch", "-q", remote, "refs/tags/v9.0.0");

      const ask = await b.get(`${at}?confirm=delete`);
      const { id = "" } = held(ask.html);
      expect(
        id !== "" && ask.html.includes("and its commit stay"),
        "no confirmation",
      );
      r = await b.post(at, { action: "delete", id });
      expect(
        said(r, "done") === "Deleted the release v9.0.0.",
        `delete: ${r.status} ${r.location}`,
      );
      expect((await b.get(at)).status === 404, "it's still there");
      // Its tag stays.
      await git(w, "fetch", "-q", remote, "refs/tags/v9.0.0");
      // Deleted under an open editor, the text comes back, and saving makes the release again.
      r = await b.post(edit, {
        ...typed,
        ...held(hale.html),
        body: "Late notes.",
        do: "draft",
      });
      expect(
        r.status === 409 &&
          r.html.includes("deleted this release") &&
          r.html.includes("Late notes."),
        `gone: ${r.status} ${r.location}`,
      );
    },
  );

  await check(
    "Release files: attached from the form in parts, replaced and removed as it's saved, and downloaded as they were sent",
    async () => {
      const R = "/acceptance/atlas/releases";
      const typed = {
        tag: "v9.1.0",
        target: "main",
        name: "With files",
        body: "",
        latest: "on",
      };
      const held = (html: string) =>
        Object.fromEntries(
          [...html.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map(
            ([, k, v]) => [k ?? "", v ?? ""],
          ),
        ) as Record<string, string>;
      // As the script saves it: a draft, its editor opened again.
      let r = await b.post(`${R}/new`, { ...typed, do: "draft", then: "edit" });
      expect(
        r.status === 303 &&
          (r.location ?? "").includes("/releases/edit/v9.1.0"),
        `saved ahead: ${r.status} ${r.location}`,
      );
      const edit = `${R}/edit/v9.1.0`;
      const { id = "" } = held((await b.get(edit)).html);
      expect(id !== "", "the editor names no release");
      const begin = (name: string, bytes: number) =>
        b.send(
          `${R}/assets?${new URLSearchParams({ release: id, name, type: "application/zip", bytes: String(bytes) }).toString()}`,
        );
      const attach = async (name: string, data: Uint8Array) => {
        const begun = await begin(name, data.length);
        expect(begun.status === 200, `begin: ${begun.status} ${begun.html}`);
        const asset = JSON.parse(begun.html) as {
          id: number;
          partSize: number;
        };
        expect(asset.partSize >= data.length, `parts of ${asset.partSize}`);
        const at = `${R}/assets/${asset.id}`;
        const part = await b.send(`${at}?part=1`, data, "PUT");
        expect(part.status === 200, `part: ${part.status} ${part.html}`);
        const end = await b.send(
          at,
          new TextEncoder().encode(
            JSON.stringify({ parts: [JSON.parse(part.html) as unknown] }),
          ),
        );
        expect(end.status === 200, `complete: ${end.status} ${end.html}`);
        return asset.id;
      };
      const data = new Uint8Array(300_000).map((_, i) => i % 251);
      const first = await attach("atlas.zip", data);
      const taken = await begin("atlas.zip", 5);
      expect(
        taken.status === 422 && taken.html.includes("already on the release"),
        `taken: ${taken.status} ${taken.html}`,
      );
      // Given up partway, its name is free again.
      const dropped = JSON.parse((await begin("half.zip", 5)).html) as {
        id: number;
      };
      const off = await b.send(
        `${R}/assets/${dropped.id}`,
        undefined,
        "DELETE",
      );
      expect(off.status === 200, `delete: ${off.status} ${off.html}`);
      const stranger = await browser().send(
        `${R}/assets?release=${id}&name=x&bytes=1`,
      );
      expect(
        stranger.status === 303 &&
          (stranger.location ?? "").startsWith("/signin"),
        `signed out: ${stranger.status} ${stranger.location}`,
      );

      let page = await b.get(edit);
      expect(
        page.html.includes('data-name="atlas.zip"') &&
          !page.html.includes('data-name="half.zip"'),
        "the editor doesn't list what's there",
      );
      // Refused, the form keeps the box ticked, and the file.
      r = await b.post(edit, {
        ...held(page.html),
        ...typed,
        tag: "v 9",
        remove: String(first),
        do: "draft",
      });
      expect(
        r.status === 200 &&
          new RegExp(`value="${first}"[^>]* checked`).test(r.html),
        `refused: ${r.status} ${r.location}`,
      );
      // Replaced: the old one goes with the save, and its name is free for the new.
      r = await b.post(edit, {
        ...held(page.html),
        ...typed,
        remove: String(first),
        do: "draft",
        then: "edit",
      });
      expect(r.status === 303, `removed: ${r.status}`);
      const second = data.slice(1);
      await attach("atlas.zip", second);
      page = await b.get(edit);
      r = await b.post(edit, { ...held(page.html), ...typed, do: "publish" });
      expect(
        said(r, "done") === "v9.1.0 is published.",
        `publish: ${r.status} ${r.location}`,
      );
      const got = await fetch(`${BASE}${R}/download/v9.1.0/atlas.zip`, {
        headers: { authorization: asBuilder },
      });
      const back = new Uint8Array(await got.arrayBuffer());
      expect(
        got.status === 200 && Buffer.compare(back, second) === 0,
        `the download: ${got.status}, ${back.length} bytes`,
      );
      r = await b.post(`${R}/tag/v9.1.0`, { action: "delete", id });
      expect(r.status === 303, `delete the release: ${r.status}`);
    },
  );

  await check(
    "Images in comments: pasted into a comment, shown to whoever may read the repository, to nobody else, and deleted by their uploader",
    async () => {
      const R = "/acceptance/atlas/images";
      // The smallest PNG: its signature and an IHDR's start, which is all the type is read from.
      const png = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
        0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
      ]);
      const up = await b.send(`${R}?alt=The+build+going+green`, png);
      expect(up.status === 201, `upload: ${up.status} ${up.html}`);
      const image = JSON.parse(up.html) as { url: string; markdown: string };
      expect(
        image.markdown === `![The build going green](${image.url})`,
        `markdown: ${image.markdown}`,
      );
      const path = new URL(image.url).pathname;
      const shown = await b.get(path);
      expect(shown.status === 200, `the image: ${shown.status}`);
      // atlas is private: someone signed out gets what a missing image gets.
      const stranger = await browser().get(path);
      const missing = await browser().get(`${R}/${crypto.randomUUID()}`);
      // Both drawn as the outside image proxy's "Image unavailable" box, so a comment shows that
      // in the image's place.
      expect(
        stranger.status === 404 &&
          missing.status === 404 &&
          stranger.html === missing.html &&
          stranger.html.startsWith("<svg") &&
          stranger.html.includes("Image unavailable"),
        `signed out: ${stranger.status}, missing: ${missing.status} ${missing.html.slice(0, 80)}`,
      );
      const svg = await b.send(R, new TextEncoder().encode("<svg/>"));
      expect(svg.status === 415, `an SVG: ${svg.status} ${svg.html}`);
      const off = await b.send(path, undefined, "DELETE");
      expect(off.status === 204, `delete: ${off.status} ${off.html}`);
      const gone = await b.get(path);
      expect(
        gone.status === 404 && gone.html === missing.html,
        `deleted: ${gone.status}`,
      );
    },
  );

  await check(
    "retiring an agent: the issue's timeline reads its work as handed back from it, not as the retirer assigning themselves",
    async () => {
      const A = "/api/v3/repos/acceptance/handback";
      const asHale = { auth: `Bearer ${hale.token}` };
      // hale's agent: hale/porter.
      const porter = await principal(hale.token, {
        kind: "agent",
        name: "porter",
        ownerToken: hale.token,
      });
      // A repository porter reads, so it can hold an assignment there.
      await api("POST", "/acceptance/repos", {
        body: { name: "handback", writers: [], readers: [] },
      });
      // Another owner's agent is invited and its owner answers: hale administers handback, and
      // grants porter himself.
      await grant("handback", hale, "admin");
      await grant("handback", porter, "push", hale);
      const issue = await api<{ number: number }>("POST", `${A}/issues`, {
        body: { title: "Port the docs" },
      });
      await api("POST", `${A}/issues/${issue.number}/assignees`, {
        body: { assignees: ["hale/porter"] },
      });
      await api("POST", "/api/v3/users/hale%2Fporter/retire", asHale);
      await until(
        () =>
          api<{ assignees: { login: string }[] }>(
            "GET",
            `${A}/issues/${issue.number}`,
          ),
        (i) => i.assignees.map((a) => a.login).join() === "hale",
        "the assignment handed back to hale",
      );
      const path = `/acceptance/handback/issues/${issue.number}`;
      const page = await hb.get(path);
      const text = page.html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      expect(
        /You took this on, handed back from [\w/]*porter/.test(text) &&
          /You unassigned [\w/]*porter( \(agent\))?, who was retired/.test(
            text,
          ) &&
          !/self-assigned this/.test(text),
        `the hand-back reads as one (${/[^.]{0,80}(handed back|self-assigned)[^.]{0,80}/.exec(text)?.[0] ?? "neither"})`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));
      // Nothing was left behind, and asking for some makes every call a download does: the agent's name, then its
      // object, which is what answers.
      const none = await hb.get("/agents/hale/porter/left?of=1");
      expect(
        none.status === 404 && none.html.includes("404: Not Found"),
        `a download that isn't there: ${none.status} ${none.html.slice(0, 80)}`,
      );
    },
  );

  await check(
    "a person goes from a branch their agent pushed to an open pull request: the prompt, compare's form, the new PR; readers get no form",
    async () => {
      // ada's own agent pushes a branch for her; the prompt offers it to ada (on_behalf_of), never to the reader.
      const scout = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-scout",
        ownerToken: ada.token,
      });
      const { url: purl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "propose", writers: [], readers: ["critic"] },
        },
      );
      // ada administers it (api()'s hook) and grants her agent.
      await grant("propose", scout, "push", ada);
      const premote = purl.replace(
        "://",
        `://ada-scout:${encodeURIComponent(scout.token)}@`,
      );
      const pw = join(tmp, "propose");
      await git(tmp, "init", "-q", "-b", "main", pw);
      writeFileSync(join(pw, "README.md"), "# propose\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Initial commit");
      await git(pw, "push", "-q", premote, "main");
      await git(pw, "checkout", "-qb", "ada-scout/quoted-newlines");
      writeFileSync(
        join(pw, "README.md"),
        "# propose\n\nQuoted fields may hold newlines.\n",
      );
      await git(
        pw,
        "commit",
        "-qam",
        "Parse quoted fields with newlines\n\nRFC 4180 allows them; we split on every newline.",
      );
      await git(pw, "push", "-q", premote, "HEAD");
      await git(pw, "push", "-q", premote, "HEAD:refs/tags/v0.1");
      const head = "ada-scout/quoted-newlines";
      const cmpPath = `/acceptance/propose/compare?base=main&head=${encodeURIComponent(head)}`;
      for (const path of ["/acceptance/propose", "/acceptance/propose/pulls"]) {
        const r = await b.get(path);
        const prompt =
          r.html.split('id="recent-pushes-h"')[1]?.split("</section>")[0] ?? "";
        expect(
          prompt.includes(head) &&
            prompt.includes("Compare &amp; pull request") &&
            prompt.includes(`href="${cmpPath.replaceAll("&", "&amp;")}"`) &&
            prompt.includes("for you"),
          `${path}: no prompt for ${head}`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      const list = await b.get("/acceptance/propose/pulls");
      expect(
        list.html.includes(">New pull request<") ||
          /New pull request\s*</.test(list.html),
        "the pulls list has no New pull request",
      );
      // Compare: the form, its title and description from the one commit, and what it proposes.
      let c = await b.get(cmpPath);
      const form =
        c.html.split('id="propose-h"')[1]?.split("</section>")[0] ?? "";
      expect(
        form.includes('value="Parse quoted fields with newlines"') &&
          form.includes("RFC 4180 allows them") &&
          form.includes("Create pull request") &&
          form.includes("Create draft") &&
          // Each count is kept whole on its line, in a tag of its own.
          form.replace(/<[^>]+>/g, "").includes("1 commit · 1 file"),
        `compare's form: ${form.slice(0, 400)}`,
      );
      let v = await audit(cmpPath, c.html);
      expect(v.length === 0, v.join("\n    "));
      // Empty title: refused in words, the description kept.
      let r = await b.post(cmpPath, {
        base: "main",
        head,
        title: " ",
        body: "kept text",
      });
      expect(
        r.status === 200 &&
          r.html.includes("Give the pull request a title.") &&
          r.html.includes("kept text"),
        `blank title: ${r.status}`,
      );
      // Opened as a draft through POST /pulls; the redirect lands on it.
      r = await b.post(cmpPath, {
        base: "main",
        head,
        title: "Parse quoted fields with newlines",
        body: "Fixes quoted newlines.",
        draft: "1",
      });
      expect(
        r.status === 303 &&
          /\/acceptance\/propose\/pull\/\d+\?done=/.test(r.location ?? ""),
        `create: ${r.status} ${r.location}`,
      );
      const n = Number(/pull\/(\d+)/.exec(r.location!)![1]);
      const pr = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/propose/pulls/${n}`,
      );
      expect(
        pr.draft === true &&
          pr.head.ref === head &&
          pr.base.ref === "main" &&
          pr.user.login === "ada" &&
          pr.body === "Fixes quoted newlines.",
        `the pull: ${JSON.stringify({ d: pr.draft, h: pr.head.ref, u: pr.user.login })}`,
      );
      const shown = await b.get(r.location!);
      expect(
        shown.status === 200 &&
          shown.html.includes(`Opened draft pull request #${n}.`) &&
          shown.html.includes("Parse quoted fields with newlines"),
        "the new pull request's page",
      );
      // Now proposed: no prompt, compare points to it, and a second post shows the API's reason.
      expect(
        !(await b.get("/acceptance/propose")).html.includes(
          'id="recent-pushes-h"',
        ),
        "the prompt still offers a proposed branch",
      );
      c = await b.get(cmpPath);
      expect(
        c.html.includes("Already open for this branch") &&
          c.html.includes(`href="/acceptance/propose/pull/${n}"`) &&
          !c.html.includes('id="propose-h"'),
        "compare doesn't point to the open pull request",
      );
      r = await b.post(cmpPath, { base: "main", head, title: "Again" });
      expect(
        r.status === 200 &&
          r.html.includes("Not opened.") &&
          /already|exists|open/i.test(
            r.html.split("Not opened.")[1]?.slice(0, 400) ?? "",
          ),
        `a second pull for the head: ${r.status} ${r.html.split("Not opened.")[1]?.slice(0, 200)}`,
      );
      // Nothing to propose, and not between branches: one line, no form.
      c = await b.get("/acceptance/propose/compare?base=main&head=main");
      expect(
        c.html.includes("choose another branch to compare with main.") &&
          !c.html.includes('id="propose-h"'),
        "identical branches offer a form",
      );
      c = await b.get(
        `/acceptance/propose/compare?base=main&head=${encodeURIComponent("refs/tags/v0.1")}`,
      );
      expect(
        c.html.includes("Pull requests are between branches") &&
          !c.html.includes('id="propose-h"'),
        "a tag offers a form",
      );
      // A reader: no prompt, no New pull request, and compare says why.
      const rb = browser();
      expect(
        (
          await rb.post("/signin", {
            name: AGENT_LOGIN("critic"),
            token: critic.token,
          })
        ).status === 303,
        "critic can't sign in",
      );
      await git(pw, "checkout", "-qb", "ada-scout/second", "main");
      writeFileSync(join(pw, "NOTES.md"), "notes\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Add notes");
      await git(pw, "push", "-q", premote, "HEAD");
      const rp = await rb.get("/acceptance/propose/pulls");
      expect(
        !rp.html.includes('id="recent-pushes-h"') &&
          !rp.html.includes("New pull request<"),
        "a reader is offered a pull request",
      );
      const rc = await rb.get(
        `/acceptance/propose/compare?base=main&head=${encodeURIComponent("ada-scout/second")}`,
      );
      // The same URL as a writer (one more call: the open pull request): the budget's "grows with data" pass re-requests it as ada.
      expect(
        (
          await b.get(
            `/acceptance/propose/compare?base=main&head=${encodeURIComponent("ada-scout/second")}`,
          )
        ).html.includes('id="propose-h"'),
        "a writer gets no form for ada-scout/second",
      );
      expect(
        rc.html.includes("from a branch here takes write access") &&
          !rc.html.includes('id="propose-h"'),
        "a reader gets the form",
      );
      v = await audit("/acceptance/propose/compare", rc.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // Its deleted label and milestone stay in Recently deleted, so both pages are asked for at their worst case.
  await check(
    "a repository's labels and milestones are made, changed and deleted from their pages, and a deleted one is offered back",
    async () => {
      const labels = "/acceptance/atlas/labels";
      const milestones = "/acceptance/atlas/milestones";
      const done = async (
        page: string,
        form: Record<string, string>,
      ): Promise<void> => {
        const r = await b.post(page, form);
        expect(
          said(r, "done") !== "",
          `${JSON.stringify(form)}: ${String(r.status)} ${String(r.location)}`,
        );
      };
      const label = { action: "save", color: "#1d76db", description: "" };
      await done(labels, { ...label, name: "walked" });
      await done(labels, { ...label, name: "gone" });
      await done(labels, {
        ...label,
        was: "walked",
        name: "walked twice",
        description: "Renamed from its page",
      });
      const refused = await b.post(labels, {
        ...label,
        name: "odd",
        color: "blue",
      });
      expect(
        refused.status === 422 && refused.html.includes("six hex digits"),
        `a color that isn't one: ${String(refused.status)}`,
      );
      await done(labels, { action: "delete", was: "gone" });
      let r = await b.get(labels);
      expect(
        r.html.includes("walked twice") &&
          r.html.includes("Renamed from its page") &&
          r.html.includes("Recently deleted") &&
          r.html.includes("Restore gone"),
        "the labels page after a rename and a delete",
      );
      let v = await audit(labels, r.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.get(`${labels}?q=twice`);
      expect(r.html.includes("walked twice"), "a label found by its name");

      const milestone = { action: "save", due: "2030-03-31", description: "" };
      await done(milestones, { ...milestone, title: "walk 1.0" });
      await done(milestones, { ...milestone, title: "walk gone" });
      r = await b.get(milestones);
      const numberOf = (title: string): string =>
        must(
          new RegExp(
            `name="number" value="(\\d+)"[^>]*>\\s*<input[^>]*value="${title}"`,
          ).exec(r.html)?.[1],
          `${title}'s number`,
        );
      const kept = numberOf("walk 1\\.0");
      const gone = numberOf("walk gone");
      await done(milestones, { action: "close", number: kept });
      r = await b.get(`${milestones}?state=closed`);
      expect(r.html.includes("walk 1.0"), "a closed milestone is under Closed");
      await done(milestones, { action: "reopen", number: kept });
      await done(milestones, { action: "delete", number: gone });
      r = await b.get(milestones);
      const button = must(
        /<a [^>]*aria-label="Restore walk gone"[^>]*>/.exec(r.html)?.[0],
        "Restore beside the deleted milestone",
      );
      const restore = must(
        /href="([^"]*history\?thing=milestone[^"]*)"/.exec(button)?.[1],
        "its history",
      );
      v = await audit(milestones, r.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.get(restore.replace(/&(?:amp|#38);/g, "&"));
      expect(
        r.status === 200 && r.html.includes("Restore this version"),
        `a deleted milestone's history offers it back: ${String(r.status)}`,
      );
    },
  );

  // ada's issue in atlas, opened through the form: the checks below comment on it, lock it and read it.
  const openedIssue = once(async () => {
    const r = await b.post("/acceptance/atlas/issues/new", {
      title: "Quoted fields with newlines break the parser",
      body: "See #1 and ask @acceptance-agents/builder.",
    });
    // The new issue is the answer: a line above it only when its text named someone it didn't tell.
    const n =
      r.status === 303
        ? /\/acceptance\/atlas\/issues\/(\d+)(?:\?done=|$)/.exec(
            r.location ?? "",
          )?.[1]
        : undefined;
    return Number(must(n, `create: ${r.status} ${r.location}`));
  });
  await check(
    "open an issue through the UI, then comment, label, assign, react, close as not planned and reopen",
    async () => {
      const issueN = await openedIssue();
      const page = `/acceptance/atlas/issues/${issueN}`;
      let r = await b.post(page, {
        action: "comment",
        body: "Reproduced with RFC 4180 sample 6.",
      });
      expect(said(r, "done") !== "", `comment: ${r.location}`);
      r = await b.post(page, { action: "labels", label: "", new_label: "bug" });
      expect(said(r, "done") !== "", `labels: ${r.location}`);
      r = await b.post(page, {
        action: "assignees",
        assignee: AGENT_LOGIN("builder"),
      });
      expect(said(r, "done") !== "", `assign: ${r.location}`);
      r = await b.post(page, {
        action: "react",
        target: `issue:${issueN}`,
        content: "eyes",
      });
      expect(said(r, "done") !== "", `react: ${r.location}`);
      let i = await api<Issue>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
      );
      expect(
        i.comments === 1 &&
          i.labels.some((l) => l.name === "bug") &&
          i.assignees.some((a) => a.login === AGENT_LOGIN("builder")) &&
          i.reactions.eyes === 1,
        `issue ${JSON.stringify({ c: i.comments, l: i.labels, a: i.assignees, r: i.reactions })}`,
      );
      // A form drawn before others changed the same lists does only what was changed in it (githost#1170).
      const drawn = (html: string, name: string): string =>
        must(
          new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1],
          `the page has no ${name}`,
        )
          .replaceAll("&quot;", '"')
          .replaceAll("&#34;", '"');
      const old = (await b.get(page)).html;
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}/labels`,
        {
          auth: `Bearer ${ada.token}`,
          body: { labels: ["meanwhile"] },
        },
      );
      r = await b.post(page, {
        action: "labels",
        labels_was: drawn(old, "labels_was"),
        label: "bug",
        new_label: "mine",
      });
      expect(
        said(r, "done") === "Added mine.",
        `labels from an old page: ${r.location}`,
      );
      r = await b.post(page, {
        action: "assignees",
        assignees_was: drawn(old, "assignees_was"),
        assignee: "",
      });
      expect(
        said(r, "done").startsWith("Unassigned "),
        `unassign: ${r.location}`,
      );
      i = await api<Issue>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
      );
      expect(
        i.labels
          .map((l) => l.name)
          .sort()
          .join(" ") === "bug meanwhile mine" && i.assignees.length === 0,
        `after an old form: ${JSON.stringify({ l: i.labels, a: i.assignees })}`,
      );
      // As they were, for what's looked up by them below.
      r = await b.post(page, {
        action: "labels",
        labels_was: drawn((await b.get(page)).html, "labels_was"),
        label: "bug",
      });
      expect(
        /^Took off (meanwhile, mine|mine, meanwhile)\.$/.test(said(r, "done")),
        `labels taken off: ${r.location}`,
      );
      r = await b.post(page, {
        action: "assignees",
        assignees_was: "[]",
        assignee: AGENT_LOGIN("builder"),
      });
      expect(
        said(r, "done").startsWith("Assigned to "),
        `again: ${r.location}`,
      );
      // Pressed again, it's taken back: the issue's own, and a comment's.
      const reacted = async (target: string, on: boolean) => {
        const { html } = await b.get(page);
        const of = html.split(`name="target" value="${target}"`)[1] ?? "";
        const button =
          /value="(?:off:)?eyes"[^>]*aria-pressed="(true|false)"/.exec(
            of.split("</form>")[0] ?? "",
          );
        expect(
          button?.[1] === String(on),
          `${target}: eyes should read pressed=${String(on)}: ${button?.[0]}`,
        );
      };
      const comment = /name="target" value="(comment:\d+)"/.exec(
        (await b.get(page)).html,
      )?.[1];
      expect(comment !== undefined, "the comment takes no reactions");
      await b.post(page, { action: "react", target: comment, content: "eyes" });
      for (const target of [`issue:${issueN}`, comment]) {
        await reacted(target, true);
        r = await b.post(page, {
          action: "react",
          target,
          content: "off:eyes",
        });
        expect(said(r, "done") === "Reaction removed.", `${r.location}`);
        await reacted(target, false);
      }
      r = await b.post(page, { action: "close-not-planned", body: "" });
      i = await api<Issue>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
      );
      expect(
        i.state === "closed" && i.state_reason === "not_planned",
        `close: ${i.state} ${i.state_reason} ${r.location}`,
      );
      const shown = await b.get(page);
      for (const t of [
        "Closed as not planned",
        "Reproduced with RFC 4180",
        "bug",
        "builder",
        "Reopen issue",
        // #1 is a pull request: linked to it, as GitHub links it.
        'href="/acceptance/atlas/pull/1" class="issue-link"',
        'href="/agents/acceptance-agents/builder"',
      ])
        expect(shown.html.includes(t), `issue page lacks ${t}`);
      const v = await audit(page, shown.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(page, { action: "reopen" });
      expect(
        (
          await api<Issue>(
            "GET",
            `/api/v3/repos/acceptance/atlas/issues/${issueN}`,
          )
        ).state === "open",
        `reopen: ${r.location}`,
      );
      for (const path of [
        "/acceptance/atlas/issues",
        "/acceptance/atlas/issues?label=bug",
        "/acceptance/atlas/issues?assignee=acceptance-agents%2Fbuilder",
        "/acceptance/atlas/issues?state=closed",
      ]) {
        const l = await b.get(path);
        expect(l.status === 200, `${path}: ${l.status}`);
        if (!path.includes("closed"))
          expect(
            l.html.includes("Quoted fields with newlines"),
            `${path}: issue not listed`,
          );
        const v2 = await audit(path, l.html);
        expect(v2.length === 0, `${path}: ${v2.join("\n    ")}`);
      }
      // The filter box (#355): the list's filters, written as the query they mean; a typed query
      // lists search's matches, and each tab and menu rewrites its own qualifier in it.
      const listed = await b.get("/acceptance/atlas/issues?label=bug");
      expect(
        listed.html.includes('value="is:open label:bug"'),
        "the box doesn't say the list's filters",
      );
      const typed = `/acceptance/atlas/issues?q=${encodeURIComponent("Quoted is:open label:bug sort:comments-desc")}`;
      let found = await b.get(typed);
      for (
        const t = Date.now();
        !found.html.includes("Quoted fields with newlines");
        found = await b.get(typed)
      ) {
        expect(
          Date.now() - t < 60_000,
          "the typed query never found the issue",
        );
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(found.status === 200, `${typed}: ${found.status}`);
      expect(
        found.html.includes(
          'href="/acceptance/atlas/issues?q=Quoted+label%3Abug+sort%3Acomments-desc+is%3Aclosed"',
        ),
        "the Closed tab doesn't rewrite is:open",
      );
      // A row found by a query says what the list's row says: who it's assigned to.
      expect(
        found.html.includes("Assigned to acceptance-agents/builder"),
        "the query's row lost its assignee",
      );
      expect(
        found.html.includes("This list can't use sort:comments-desc"),
        "the query's unusable sort isn't said",
      );
      const v3 = await audit(typed, found.html);
      expect(v3.length === 0, `${typed}: ${v3.join("\n    ")}`);
    },
  );

  await check(
    "a locked issue or pull request says so once, where the composer would be, and a reader gets nothing to compose",
    async () => {
      const issueN = await openedIssue();
      const page = `/acceptance/atlas/issues/${issueN}`;
      const lockLine =
        "The conversation is locked: only people with write access can comment.";
      await api("PUT", `/api/v3/repos/acceptance/atlas/issues/${issueN}/lock`);
      try {
        const rb = browser();
        await rb.post("/signin", {
          name: AGENT_LOGIN("critic"),
          token: critic.token,
        });
        const reader = await rb.get(page);
        expect(
          reader.html.split(lockLine).length === 2,
          `reader sees the lock ${reader.html.split(lockLine).length - 1} times`,
        );
        expect(
          !reader.html.includes("Add a comment"),
          "reader gets a composer",
        );
        const writer = await b.get(page);
        expect(
          writer.html.split(lockLine).length === 2 &&
            writer.html.includes("Add a comment"),
          "a writer should see the lock once and still comment",
        );
        const v = await audit(page, reader.html);
        expect(v.length === 0, v.join("\n    "));
        // A locked pull request: the same line, and a reader is offered no review to write.
        await api(
          "PUT",
          `/api/v3/repos/acceptance/atlas/issues/${r2.number}/lock`,
        );
        const pr = await rb.get(`/acceptance/atlas/pull/${r2.number}`);
        expect(
          pr.html.split(lockLine).length === 2 &&
            !pr.html.includes("Add a comment") &&
            !pr.html.includes('class="review-form'),
          "a reader on a locked pull request should see the lock once, and no composer or review form",
        );
      } finally {
        await api(
          "DELETE",
          `/api/v3/repos/acceptance/atlas/issues/${issueN}/lock`,
        );
        await api(
          "DELETE",
          `/api/v3/repos/acceptance/atlas/issues/${r2.number}/lock`,
        );
      }
    },
  );

  await check(
    "Lock conversation from the sidebar: triage locks with a reason, the page says it, a reader isn't offered it, and Unlock opens it again",
    async () => {
      const issueN = await openedIssue();
      const page = `/acceptance/atlas/issues/${issueN}`;
      const before = await b.get(page);
      expect(
        before.html.includes('id="side-lock"') &&
          before.html.includes("Lock conversation"),
        "triage isn't offered Lock conversation",
      );
      const locked = await b.post(page, { action: "lock", reason: "resolved" });
      expect(
        locked.status === 303 &&
          said(locked, "done") === "Locked the conversation.",
        `lock: ${locked.status} ${said(locked, "done")}`,
      );
      const after = await b.get(page);
      expect(
        after.html.includes(
          "The conversation is locked as resolved: only people with write access can comment.",
        ) &&
          after.html.includes("locked the conversation as resolved") &&
          after.html.includes('value="unlock"'),
        "the locked page doesn't say why, or offer Unlock",
      );
      const wire = await api<{
        locked: boolean;
        active_lock_reason: string | null;
      }>("GET", `/api/v3/repos/acceptance/atlas/issues/${issueN}`);
      expect(
        wire.locked && wire.active_lock_reason === "resolved",
        `the API reads ${JSON.stringify(wire)}`,
      );
      const v = await audit(page, after.html);
      expect(v.length === 0, v.join("\n    "));
      const rb = browser();
      await rb.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const reader = await rb.get(page);
      expect(
        !reader.html.includes('id="side-lock"'),
        "a reader is offered the lock",
      );
      const refused = await rb.post(page, { action: "unlock" });
      expect(said(refused, "failed") !== "", "a reader's unlock isn't refused");
      const open = await b.post(page, { action: "unlock" });
      expect(
        said(open, "done") === "Unlocked the conversation.",
        `unlock: ${said(open, "done")}`,
      );
      expect(
        !(await b.get(page)).html.includes("The conversation is locked"),
        "still locked after Unlock",
      );
    },
  );

  await check(
    "a line comment from the files tab, a reply in its thread, and the conversation shows both",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const open = await b.get(`${files}?line=0:RIGHT:3`);
      expect(
        open.html.includes('value="line-comment"') &&
          open.html.includes("```suggestion"),
        "no line comment form at ?line=",
      );
      const v = await audit(files, open.html);
      expect(v.length === 0, v.join("\n    "));
      let r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Say which dialect.",
      });
      expect(said(r, "done") !== "", `line comment: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const root = cs.find((c) => c.body === "Say which dialect.");
      expect(
        root !== undefined && root.path === "README.md" && root.line === 3,
        `comment ${JSON.stringify(cs)}`,
      );
      r = await b.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "reply",
        comment: String(root.id),
        body: "RFC 4180.",
      });
      expect(said(r, "done") !== "", `reply: ${r.location}`);
      const cs2 = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      expect(
        cs2.some((c) => c.body === "RFC 4180." && c.in_reply_to_id === root.id),
        "reply not in the thread",
      );
      for (const path of [`/acceptance/atlas/pull/${r2.number}`, files]) {
        const p = await b.get(path);
        expect(
          p.html.includes("Say which dialect.") && p.html.includes("RFC 4180."),
          `${path}: thread not shown`,
        );
        const v2 = await audit(path, p.html);
        expect(v2.length === 0, `${path}: ${v2.join("\n    ")}`);
      }
      // Resolved from the page (githost#358): it folds behind who resolved it, on both tabs, and
      // Unresolve opens it again; REST agrees each time.
      const threadOf = async (): Promise<boolean | undefined> =>
        (
          await api<{ id: number; thread_resolved?: boolean }[]>(
            "GET",
            `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
          )
        ).find((c) => c.id === root.id)?.thread_resolved;
      const pr = `/acceptance/atlas/pull/${r2.number}`;
      r = await b.post(pr, { action: "resolve", comment: String(root.id) });
      expect(
        said(r, "done") === "Conversation resolved." &&
          (r.location ?? "").endsWith(`#thread-${String(root.id)}`) &&
          (await threadOf()) === true,
        `resolve: ${r.location}`,
      );
      for (const path of [pr, files]) {
        const p = await b.get(path);
        expect(
          /<details class="thread-fold[^"]*"[^>]*>\s*<summary class="thread-resolved[\s\S]*?Resolved by[\s\S]*?Unresolve conversation/.test(
            p.html,
          ),
          `${path}: the resolved thread doesn't fold with Unresolve`,
        );
        const v3 = await audit(path, p.html);
        expect(v3.length === 0, `${path}: ${v3.join("\n    ")}`);
      }
      r = await b.post(files, {
        action: "unresolve",
        comment: String(root.id),
      });
      expect(
        said(r, "done") === "Conversation unresolved." &&
          (await threadOf()) === false,
        `unresolve: ${r.location}`,
      );
    },
  );

  await check(
    "pull request: a line comment's ⋯ menu edits and deletes it, on the conversation and the files tab; a review's author edits its body",
    async () => {
      const pr = `/acceptance/atlas/pull/${r2.number}`;
      const files = `${pr}/files`;
      const r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Name the dialect here.",
      });
      expect(said(r, "done") !== "", `line comment: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const id = must(
        cs.find((c) => c.body === "Name the dialect here."),
        "the line comment",
      ).id;
      const conv = await b.get(pr);
      const onFiles = await b.get(files);
      const menu = new RegExp(
        `href="${pr}\\?edit-line=${id}#discussion_r${id}"`,
      );
      expect(
        menu.test(conv.html) &&
          onFiles.html.includes(`edit-line=${id}#discussion_r${id}`),
        "the line comment's menu on the conversation and on the files tab",
      );
      const ed = await b.get(`${pr}?edit-line=${id}`);
      expect(
        /<textarea[^>]*name="body"[^>]*>Name the dialect here\./.test(
          ed.html,
        ) && ed.html.includes('value="line-edit"'),
        "its Edit form in place",
      );
      const ev = await audit(`${pr}?edit-line`, ed.html);
      expect(ev.length === 0, ev.join("\n    "));
      const saved = await b.post(pr, {
        action: "line-edit",
        comment: String(id),
        body: "Name the dialect here: RFC 4180.",
      });
      const afterEdit = await b.get(saved.location ?? pr);
      expect(
        saved.status === 303 &&
          afterEdit.html.includes("Name the dialect here: RFC 4180.") &&
          afterEdit.html.includes("· edited"),
        `edited in place, marked edited: ${saved.status} ${saved.location}`,
      );
      const del = await b.get(`${files}?delete-line=${id}`);
      expect(
        del.html.includes("Delete this comment?") &&
          del.html.includes('value="line-delete"'),
        "Delete asks first, on the files tab too",
      );
      const dv = await audit(`${files}?delete-line`, del.html);
      expect(dv.length === 0, dv.join("\n    "));
      const gone = await b.post(files, {
        action: "line-delete",
        comment: String(id),
      });
      const afterDelete = await b.get(gone.location ?? files);
      expect(
        gone.status === 303 && !afterDelete.html.includes(`discussion_r${id}"`),
        `deleted: ${gone.status} ${gone.location}`,
      );
      // A review's body: its author edits it; GitHub deletes none once submitted, so Edit only.
      const rv = await b.post(pr, {
        action: "review",
        event: "COMMENT",
        body: "Reads well; one nit.",
      });
      expect(said(rv, "done") !== "", `review: ${rv.location}`);
      const reviews = await api<{ id: number; body: string }[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/reviews`,
      );
      const rid = must(
        reviews.find((x) => x.body === "Reads well; one nit."),
        "the review",
      ).id;
      const withReview = await b.get(pr);
      expect(
        withReview.html.includes(
          `?edit-review=${rid}#pullrequestreview-${rid}`,
        ),
        "the review's menu offers Edit to its author",
      );
      const red = await b.get(`${pr}?edit-review=${rid}`);
      expect(
        /<textarea[^>]*name="markdown"[^>]*>Reads well; one nit\./.test(
          red.html,
        ) && red.html.includes('value="edit-review"'),
        "the review's Edit form in place",
      );
      const rsaved = await b.post(pr, {
        action: "edit-review",
        entry: String(rid),
        markdown: "Reads well; no nits after all.",
      });
      const afterReview = await b.get(rsaved.location ?? pr);
      expect(
        rsaved.status === 303 && afterReview.html.includes("no nits after all"),
        `the review's body edited: ${rsaved.status} ${rsaved.location}`,
      );
    },
  );
  await check(
    "a comment on a whole file, from its head on the files tab: at the top of the file, and in the conversation (githost#811)",
    async () => {
      const pr = `/acceptance/atlas/pull/${r2.number}`;
      const files = `${pr}/files`;
      expect(
        (await b.get(files)).html.includes("line=0:FILE#f0"),
        "no Comment in the file's head",
      );
      const open = await b.get(`${files}?line=0:FILE`);
      expect(
        open.html.includes('name="subject" value="file"') &&
          /<textarea[^>]*data-keep="line:README\.md:FILE"[^>]*><\/textarea>/.test(
            open.html,
          ),
        "no form for the whole file at ?line=0:FILE",
      );
      const v = await audit(files, open.html);
      expect(v.length === 0, v.join("\n    "));
      const r = await b.post(files, {
        action: "line-comment",
        subject: "file",
        path: "README.md",
        body: "Would this read better in docs?",
      });
      expect(
        said(r, "done") === "Commented on README.md.",
        `file comment: ${r.location}`,
      );
      const made = (
        await api<
          {
            id: number;
            body: string;
            subject_type: string;
            line: number | null;
          }[]
        >("GET", `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`)
      ).find((c) => c.body === "Would this read better in docs?");
      expect(
        made !== undefined &&
          made.subject_type === "file" &&
          made.line === null,
        `comment ${JSON.stringify(made)}`,
      );
      const on = await b.get(files);
      expect(
        on.html.includes("On the whole file") &&
          on.html.includes("Would this read better in docs?"),
        "the comment isn't on its file",
      );
      const conv = await b.get(pr);
      expect(
        conv.html.includes("commented on a file") &&
          conv.html.includes("whole file"),
        "the conversation doesn't say it's on a file",
      );
      for (const [path, p] of [
        [files, on],
        [pr, conv],
      ] as const) {
        const a = await audit(path, p.html);
        expect(a.length === 0, `${path}: ${a.join("\n    ")}`);
      }
      const bad = await b.post(files, {
        action: "line-comment",
        subject: "file",
        path: "not-in-this-pull.md",
        body: "Nobody reads this.",
      });
      expect(
        said(bad, "failed") !== "",
        `a file it doesn't change: ${bad.location}`,
      );
      const del = await b.post(files, {
        action: "line-delete",
        comment: String(made.id),
      });
      expect(del.status === 303, `deleted: ${del.status}`);
    },
  );
  await check(
    "a pending review from the files tab: comments only you see, edited, then sent as one review",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const open = await b.get(`${files}?line=0:RIGHT:3`);
      expect(
        open.html.includes("Start a review") &&
          open.html.includes("Add single comment"),
        "no Start a review on the line form",
      );
      let r = await b.post(files, {
        action: "line-comment",
        mode: "review",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Draft: which quoting?",
      });
      expect(
        said(r, "done").startsWith("Added to your review"),
        `start: ${r.location}`,
      );
      const page = await b.get(files);
      expect(
        page.html.includes("Draft: which quoting?") &&
          page.html.includes("Pending") &&
          page.html.includes("Finish your review") &&
          page.html.includes("Discard review"),
        "the draft isn't shown to its author",
      );
      const v = await audit(files, page.html);
      expect(v.length === 0, v.join("\n    "));
      const draft = /name="pending" value="(\d+)"/.exec(page.html)?.[1];
      const cid = /value="pending-edit"[^]*?name="comment" value="(\d+)"/.exec(
        page.html,
      )?.[1];
      expect(
        draft !== undefined && cid !== undefined,
        "no draft ids on the page",
      );
      // Nobody else sees it, through the API either.
      const others = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      expect(
        !others.some((c) => c.body.startsWith("Draft:")),
        "the draft leaked into the list",
      );
      r = await b.post(files, {
        action: "pending-edit",
        comment: cid,
        body: "Draft: which quoting, RFC 4180?",
      });
      expect(said(r, "done") !== "", `edit: ${r.location}`);
      r = await b.post(files, {
        action: "review",
        pending: draft,
        event: "COMMENT",
        body: "",
      });
      expect(said(r, "done") === "Review sent.", `send: ${r.location}`);
      const cs = await api<Comment[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
      );
      const sent = cs.find((c) => c.body === "Draft: which quoting, RFC 4180?");
      expect(
        sent !== undefined && String(sent.id) === cid,
        `sent with its id: ${JSON.stringify(cs.map((c) => c.id))}`,
      );
      const after = await b.get(files);
      expect(
        !after.html.includes("Finish your review"),
        "the sheet still finishes a draft",
      );
    },
  );

  await check(
    "a suggestion from the files tab, applied with its button: the pull request gets a new head with the change",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const before = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      let r = await b.post(files, {
        action: "line-comment",
        path: "README.md",
        line: "3",
        side: "RIGHT",
        body: "Say both.\n\n```suggestion\nA fast, quote-aware CSV toolkit.\n```",
      });
      expect(said(r, "done") !== "", `suggestion: ${r.location}`);
      const s = (
        await api<Comment[]>(
          "GET",
          `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/comments`,
        )
      ).find((c) => c.body.startsWith("Say both."));
      expect(s !== undefined, "suggestion comment not stored");
      const page = await b.get(`/acceptance/atlas/pull/${r2.number}`);
      expect(
        page.html.includes("Apply suggestion") &&
          page.html.includes(`name="comment" value="${s.id}"`),
        "no Apply suggestion button",
      );
      const v = await audit(`/acceptance/atlas/pull/${r2.number}`, page.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(`/acceptance/atlas/pull/${r2.number}`, {
        action: "apply",
        comment: String(s.id),
        head: before.head.sha,
      });
      expect(
        said(r, "done").startsWith("Suggestion applied"),
        `apply: ${r.location}`,
      );
      const after = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      expect(after.head.sha !== before.head.sha, "head didn't move");
      const changed = await api<ChangedFile[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/files`,
      );
      expect(
        changed.some(
          (f) =>
            f.filename === "README.md" &&
            f.patch?.includes("+A fast, quote-aware CSV toolkit.") === true,
        ),
        `files: ${JSON.stringify(changed.map((f) => f.patch))}`,
      );
    },
  );

  await check(
    "a check run's annotation shows on the files tab at its diff line, escaped, axe-clean; one off the diff doesn't",
    async () => {
      const files = `/acceptance/atlas/pull/${r2.number}/files`;
      const pr = await api<Pull>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}`,
      );
      const changed = await api<ChangedFile[]>(
        "GET",
        `/api/v3/repos/acceptance/atlas/pulls/${r2.number}/files`,
      );
      const readme = changed.find((f) => f.filename === "README.md")!;
      const line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(readme.patch!)![1]);
      const at = (start_line: number, message: string) => ({
        path: "README.md",
        start_line,
        end_line: start_line,
        annotation_level: "failure",
        title: "lint",
        message,
      });
      await api("POST", "/api/v3/repos/acceptance/atlas/check-runs", {
        auth: `Bearer ${builder.token}`,
        body: {
          name: "annotate-by-agent",
          head_sha: pr.head.sha,
          status: "completed",
          conclusion: "failure",
          output: {
            title: "1 finding",
            summary: "1 issue",
            annotations: [
              at(line, "Use <code>RFC 4180</code> quoting, as `csv.ts` does."),
              at(100_000, "far away"),
            ],
          },
        },
      });
      const p = await b.get(files);
      expect(p.status === 200, `${files}: ${p.status}`);
      // At its line: right after the row of that new line, in a note row.
      const row = p.html.indexOf(
        `id="f${changed.indexOf(readme)}-RIGHT${line}"`,
      );
      const msg = p.html.indexOf(
        "Use &lt;code&gt;RFC 4180&lt;/code&gt; quoting, as",
      );
      expect(
        row > 0 &&
          msg > row &&
          !p.html.slice(row, msg).includes('<tr class="add"') &&
          !p.html.slice(row, msg).includes('<tr class="ctx"'),
        `annotation not under README.md:${line} (row ${row}, message ${msg})`,
      );
      // A scoped style may give the component's tags an attribute (data-astro-cid-…): match the tag.
      expect(
        !/<code[^>]*>RFC 4180<\/code>/.test(p.html),
        "annotation text not escaped",
      );
      // Its `code` is set as code; its title (a rule id) is meta after the message, not a prefix.
      expect(
        /<code[^>]*>csv\.ts<\/code>/.test(p.html) &&
          !p.html.includes("`csv.ts`"),
        "the annotation's `code` isn't set as code",
      );
      expect(
        !p.html.includes("</strong> lint: ") &&
          /lint<\/span> · README.md/.test(p.html),
        "the annotation's title isn't meta",
      );
      expect(
        !p.html.includes("far away"),
        "an annotation off the diff was shown",
      );
      expect(p.html.includes("2 check annotations"), "no annotation count");
      const v = await audit(files, p.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "Update branch: a branch behind its strict base is brought up to date from the merge box, and a refusal says nothing changed",
    async () => {
      const { url: uurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "behind", writers: ["builder"], readers: [] } },
      );
      const U = "/api/v3/repos/acceptance/behind";
      const uremote = uurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const uw = join(tmp, "behind");
      const commit = async (file: string, text: string, message: string) => {
        writeFileSync(join(uw, file), text);
        await git(uw, "add", ".");
        await git(uw, "commit", "-qm", message);
      };
      await git(tmp, "init", "-q", "-b", "main", uw);
      await commit("README.md", "# behind\n", "Initial commit");
      // `notes` merges cleanly with what main gets next; `clash` changes the same line.
      await git(uw, "checkout", "-q", "-b", "notes");
      await commit("NOTES.md", "Notes.\n", "Add notes");
      await git(uw, "checkout", "-q", "-b", "late", "main");
      await commit("LATE.md", "Late.\n", "Add late");
      await git(uw, "checkout", "-q", "-b", "clash", "main");
      await commit("README.md", "# clash\n", "Rename it");
      await git(uw, "push", "-q", uremote, "main", "notes", "late", "clash");
      await git(uw, "checkout", "-q", "main");
      await commit("README.md", "# ahead\n", "Move main on");
      await git(uw, "push", "-q", uremote, "main");
      await api("PUT", `${U}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: true,
          restrictions: null,
        },
      });
      const open = (head: string) =>
        api<Pull>("POST", `${U}/pulls`, {
          auth: `Bearer ${builder.token}`,
          body: { title: `Take ${head}`, head, base: "main" },
        });
      // A read works out whether it merges; the page shows it once that's known.
      const settled = (n: number) =>
        until(
          () =>
            api<Pull & { mergeable: boolean | null }>("GET", `${U}/pulls/${n}`),
          (p) => p.mergeable !== null,
          `#${n}'s mergeability`,
        );
      const box = (html: string) =>
        html.split('id="merge-h"')[1]?.split("</section>")[0] ?? "";
      const offers = 'value="update-branch"';

      const notes = await open("notes");
      const path = `/acceptance/behind/pull/${notes.number}`;
      await settled(notes.number);
      let page = await b.get(path);
      expect(
        box(page.html).includes('data-blocker="strict"') &&
          box(page.html).includes(offers) &&
          box(page.html).includes("If the two conflict, nothing changes."),
        `the behind row offers Update branch (${box(page.html).slice(0, 600)})`,
      );
      const v = await audit(path, page.html);
      expect(v.length === 0, v.join("\n    "));

      // Where the branch itself is protected, it says it's behind and offers nothing that'd be refused.
      await api("PUT", `${U}/branches/notes/protection`, {
        body: {
          required_status_checks: null,
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: true,
          restrictions: null,
        },
      });
      page = await b.get(path);
      expect(
        box(page.html).includes('data-blocker="strict"') &&
          !box(page.html).includes(offers),
        "a protected branch is offered an update its rule would refuse",
      );
      await api("DELETE", `${U}/branches/notes/protection`);

      // Where main's rule doesn't mind, it's offered once the repository always suggests it, and holds nothing.
      const strictly = (strict: boolean) =>
        api("PUT", `${U}/branches/main/protection`, {
          body: {
            required_status_checks: { strict, contexts: ["ci"] },
            required_pull_request_reviews: null,
            enforce_admins: true,
            restrictions: null,
          },
        });
      await strictly(false);
      page = await b.get(path);
      expect(
        !box(page.html).includes(offers),
        "offered where neither the rule nor the repository asks for it",
      );
      const general = "/acceptance/behind/settings";
      const was = await b.get(general);
      expect(
        /name="update_branch"(?![^>]*checked)/.test(was.html),
        "Settings › General has no unchecked box for it",
      );
      await api("PATCH", U, { body: { allow_update_branch: true } });
      expect(
        (await api<{ allow_update_branch: boolean }>("GET", U))
          .allow_update_branch === true,
        "REST doesn't read back allow_update_branch",
      );
      expect(
        /name="update_branch"[^>]*checked/.test((await b.get(general)).html),
        "Settings › General doesn't show it on",
      );
      page = await b.get(path);
      expect(
        box(page.html).includes(offers) &&
          !box(page.html).includes('data-blocker="strict"') &&
          !box(page.html).includes("Waiting on ci, and behind"),
        `not offered as a suggestion (${box(page.html).slice(0, 600)})`,
      );
      expect(
        (await audit(path, page.html)).length === 0,
        "the suggested update isn't accessible",
      );
      await api("PATCH", U, { body: { allow_update_branch: false } });
      await strictly(true);

      // A page read before someone else's push changes nothing.
      let r = await b.post(path, {
        action: "update-branch",
        method: "merge",
        head: "0".repeat(40),
      });
      expect(
        said(r, "failed").includes("someone pushed to it"),
        `a stale head: ${r.location}`,
      );
      expect(
        (await settled(notes.number)).head.sha === notes.head.sha,
        "a refused update moved the branch",
      );
      // Said in the merge box, where it was pressed, and nowhere else.
      const saidInBox = async (at: string | null, words: string) => {
        expect(
          /[?&]at=merge#merge$/.test(at ?? ""),
          `not back to the merge box: ${at}`,
        );
        const { html } = await b.get((at ?? "").replace(/#.*/, ""));
        const [above = "", below = ""] = html.split('id="merge"');
        expect(
          below.includes(words) &&
            below.includes("data-focus-on-load") &&
            !above.includes(words),
          `"${words}" isn't said in the merge box alone`,
        );
      };
      await saidInBox(r.location, "someone pushed to it");

      r = await b.post(path, {
        action: "update-branch",
        method: "merge",
        head: notes.head.sha,
      });
      expect(
        said(r, "done").startsWith("Branch updated"),
        `update: ${r.location}`,
      );
      await saidInBox(r.location, "Branch updated");
      const after = await settled(notes.number);
      await git(uw, "fetch", "-q", uremote, "main", "notes");
      expect(after.head.sha !== notes.head.sha, "the branch didn't move");
      // Throws unless main's tip is in the updated branch.
      await git(uw, "merge-base", "--is-ancestor", "main", after.head.sha);
      page = await b.get(path);
      expect(
        !box(page.html).includes('data-blocker="strict"') &&
          !box(page.html).includes(offers),
        "an up-to-date branch still says it's behind",
      );

      // One that conflicts isn't offered it, and asking anyway changes nothing and says so.
      const clash = await open("clash");
      const clashPath = `/acceptance/behind/pull/${clash.number}`;
      await settled(clash.number);
      page = await b.get(clashPath);
      expect(
        box(page.html).includes("Conflicts") &&
          !box(page.html).includes(offers),
        "a conflicting branch is offered an update that can't work",
      );
      r = await b.post(clashPath, {
        action: "update-branch",
        method: "merge",
        head: clash.head.sha,
      });
      expect(
        said(r, "failed").includes("it conflicts with the base branch"),
        `a conflict: ${r.location}`,
      );
      expect(
        (await settled(clash.number)).head.sha === clash.head.sha,
        "a refused update moved the conflicting branch",
      );

      // Asking its author to rebase says so in the button's place, until they push again.
      const asks = /name="body" value="([^"]*Please rebase[^"]*)"/;
      const ask = asks.exec(box((await b.get(clashPath)).html))?.[1];
      expect(ask !== undefined, "a conflict doesn't offer to ask its author");
      r = await b.post(clashPath, {
        action: "comment",
        at: "merge",
        body: ask.replaceAll("&#96;", "`"),
      });
      await saidInBox(r.location, "You asked");
      expect(
        !(await b.get((r.location ?? "").replace(/#.*/, ""))).html.includes(
          "Comment posted",
        ),
        "asking for a rebase is said twice: Comment posted, then You asked",
      );
      page = await b.get(clashPath);
      expect(
        /You asked [^<]* to rebase/.test(box(page.html)) &&
          /href="#issuecomment-\d+"/.test(box(page.html)) &&
          !asks.test(box(page.html)),
        "someone who asked for a rebase isn't told they have",
      );
      await git(uw, "checkout", "-q", "clash");
      await commit("README.md", "# clash again\n", "Rename it again");
      await git(uw, "push", "-q", uremote, "clash");
      await git(uw, "checkout", "-q", "main");
      await settled(clash.number);
      expect(
        asks.test(box((await b.get(clashPath)).html)),
        "after a push that still conflicts, they can't ask again",
      );

      // Its author, held to a rule that asks for no approval, isn't told that someone else approves.
      const late = await api<Pull>("POST", `${U}/pulls`, {
        body: { title: "Take late", head: "late", base: "main" },
      });
      const latePath = `/acceptance/behind/pull/${late.number}`;
      await settled(late.number);
      const held = box((await b.get(latePath)).html);
      expect(
        held.includes('data-blocker="strict"') &&
          !held.includes("someone other than") &&
          !held.includes('name="bypass"'),
        `held to the rule: ${held.replace(/<[^>]+>/g, " ").slice(0, 400)}`,
      );
      // An administrator the rule leaves out reads the same, and may merge past it only on purpose.
      await api("PUT", `${U}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: true, contexts: ["ci"] },
          required_pull_request_reviews: null,
          enforce_admins: false,
          restrictions: null,
        },
      });
      page = await b.get(latePath);
      const may = box(page.html);
      expect(
        may.includes('data-blocker="strict"') &&
          may.includes('data-blocker="required_status_checks"') &&
          may.includes(offers) &&
          !may.includes("Nothing blocks merging") &&
          may.includes('name="bypass"') &&
          may.includes("Bypass the rule and merge") &&
          !may.includes("Merge into "),
        `let past the rule: ${may.replace(/<[^>]+>/g, " ").slice(0, 600)}`,
      );
      const skips = await audit(latePath, page.html);
      expect(skips.length === 0, skips.join("\n    "));
      const merge = { action: "merge", method: "merge", head: late.head.sha };
      r = await b.post(latePath, merge);
      expect(
        said(r, "failed") !== "" &&
          (await settled(late.number)).merged === false,
        `a plain merge skipped the rule: ${r.location}`,
      );
      r = await b.post(latePath, { ...merge, bypass: "1" });
      expect(said(r, "done").startsWith("Merged"), `bypass: ${r.location}`);
      const words =
        /bypassing the rule[\s\S]{0,200}pending check[\s\S]{0,60}ci/;
      expect(
        words.test(box((await b.get(latePath)).html)),
        "the merged box doesn't say the rule was bypassed",
      );
      await until(
        () => b.get("/activity"),
        (p) =>
          /bypassing the branch(?:'|&#x27;|&#39;)s rule[\s\S]{0,80}pending check <code>ci<\/code>/.test(
            p.html,
          ),
        "Activity to say the rule was bypassed",
      );
    },
  );

  await check(
    "a protected base with a failing required check: the merge box lists every blocker, the check linked to its run, and the headline waits on the author",
    async () => {
      const { url: gurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "gated", writers: ["builder"], readers: [] } },
      );
      const G = "/api/v3/repos/acceptance/gated";
      const gremote = gurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const gw = join(tmp, "gated");
      await git(tmp, "init", "-q", "-b", "main", gw);
      writeFileSync(join(gw, "README.md"), "# gated\n");
      await git(gw, "add", ".");
      await git(gw, "commit", "-qm", "Initial commit");
      await git(gw, "push", "-q", gremote, "main");
      await api("PUT", `${G}/branches/main/protection`, {
        body: {
          required_status_checks: { strict: false, contexts: ["gate"] },
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: true,
          restrictions: null,
        },
      });
      await git(gw, "checkout", "-q", "-b", "tweak");
      writeFileSync(join(gw, "README.md"), "# gated\n\nBehind a gate.\n");
      await git(gw, "commit", "-qam", "README: say what it is");
      await git(gw, "push", "-q", gremote, "tweak");
      const pr = await api<Pull>("POST", `${G}/pulls`, {
        auth: `Bearer ${builder.token}`,
        body: { title: "Say what it is", head: "tweak", base: "main" },
      });
      await api("POST", `${G}/check-runs`, {
        auth: `Bearer ${builder.token}`,
        body: {
          name: "gate",
          head_sha: pr.head.sha,
          status: "completed",
          conclusion: "failure",
          details_url: "https://ci.example/gate/1",
          output: { title: "Gate failed", summary: "1 failure" },
        },
      });
      const p = await api<Pull>("GET", `${G}/pulls/${pr.number}`);
      const rules = (p.merge_blockers ?? []).map(
        (x) => `${x.rule}/${x.reason}`,
      );
      expect(
        rules.includes("required_status_checks/checks failing") &&
          rules.includes("required_pull_request_reviews/approval required"),
        `API blockers: ${JSON.stringify(rules)}`,
      );
      const path = `/acceptance/gated/pull/${pr.number}`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const box = r.html.split('id="merge-h"')[1]?.split("</section>")[0] ?? "";
      expect(
        box.includes('data-blocker="required_status_checks"') &&
          box.includes("Required check failing") &&
          // A check that wrote a summary links to its own page here (lib/format.ts checkHref).
          /href="\/acceptance\/gated\/runs\/\d+"/.test(box),
        "the failing required check isn't listed with a link to its run",
      );
      expect(
        box.split("needs 1 more approving review").length === 2,
        "the missing approval isn't listed exactly once (the reason line repeats it?)",
      );
      const head =
        r.html.split('class="pull-header')[1]?.split("</header>")[0] ?? "";
      expect(
        head.includes("Required checks are failing") &&
          !head.includes("Ready for review"),
        "the headline doesn't say the required checks are failing",
      );
      const list = await until(
        () => b.get(path.replace(/\/pull\/\d+$/, "/pulls")),
        (x) => x.html.includes("Required check"),
        "pulls list",
      );
      // The row from its title on (a ticking checkbox before it names it too).
      const row =
        list.html.split("Say what it is").at(-1)?.split("</li>")[0] ?? "";
      expect(
        /Required check <a href="\/acceptance\/gated\/runs\/\d+"[^>]*>gate<\/a> failing/.test(
          row,
        ),
        "the pulls list doesn't say the required check gate is failing, linked",
      );
      const lv = await audit(path.replace(/\/pull\/\d+$/, "/pulls"), list.html);
      expect(lv.length === 0, lv.join("\n    "));
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "an issue fixed by a pull request: the pull request shows what it asked, and the issue's timeline says where it was mentioned and that the merge closed it, with links",
    async () => {
      const { url: furl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "fixes", writers: ["builder"], readers: [] } },
      );
      const F = "/api/v3/repos/acceptance/fixes";
      const auth = `Bearer ${builder.token}`;
      const fremote = furl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const fw = join(tmp, "fixes");
      await git(tmp, "init", "-q", "-b", "main", fw);
      writeFileSync(join(fw, "README.md"), "# fixes\n");
      await git(fw, "add", ".");
      await git(fw, "commit", "-qm", "Initial commit");
      await git(fw, "push", "-q", fremote, "main");
      const issue = await api<Issue>("POST", `${F}/issues`, {
        auth,
        body: { title: "The README doesn't say what this is" },
      });
      await git(fw, "checkout", "-q", "-b", "readme");
      writeFileSync(
        join(fw, "README.md"),
        "# fixes\n\nA repository whose issues get fixed.\n",
      );
      await git(fw, "commit", "-qam", "README: say what this is");
      await git(fw, "push", "-q", fremote, "readme");
      const pr = await api<Pull>("POST", `${F}/pulls`, {
        auth,
        body: {
          title: "Say what this is",
          head: "readme",
          base: "main",
          body: `Fixes #${issue.number}.`,
        },
      });
      // Beside its merge box, while it's open: the request, by whoever asked (githost#1095).
      const open = await b.get(`/acceptance/fixes/pull/${pr.number}`);
      const asked =
        open.html.split('class="asked"')[1]?.split("</section>")[0] ?? "";
      expect(
        asked.includes("The README doesn&#39;t say what this is") &&
          asked.includes(`/acceptance/fixes/issues/${issue.number}"`),
        `the pull request doesn't show what it was asked for: ${asked.slice(0, 600)}`,
      );
      const av = await audit(`/acceptance/fixes/pull/${pr.number}`, open.html);
      expect(av.length === 0, av.join("\n    "));
      const merged = await api<{ sha: string }>(
        "PUT",
        `${F}/pulls/${pr.number}/merge`,
        { auth, body: {} },
      );
      const events = await until(
        () =>
          api<
            {
              event: string;
              pull_request?: { number: number };
              commit_id?: string;
            }[]
          >("GET", `${F}/issues/${issue.number}/timeline`, { auth }),
        (es) =>
          es.some((e) => e.event === "closed") &&
          es.some((e) => e.event === "cross-referenced"),
        "fixes consumer",
      );
      const closed = events.find((e) => e.event === "closed")!;
      expect(
        closed.pull_request?.number === pr.number &&
          closed.commit_id === merged.sha,
        `closed event: ${JSON.stringify(closed)}`,
      );
      const path = `/acceptance/fixes/issues/${issue.number}`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const prHref = `href="/acceptance/fixes/pull/${pr.number}"`;
      const mention =
        r.html.split("mentioned this in pull request")[1]?.split("</li>")[0] ??
        "";
      expect(
        mention.includes(prHref) &&
          mention.includes("Say what this is") &&
          mention.includes(`#${pr.number}`),
        "no 'mentioned this in pull request' linking to it",
      );
      const closing =
        r.html.split("closed this as completed in")[1]?.split("</li>")[0] ?? "";
      expect(
        closing.includes(prHref) &&
          closing.includes(`/acceptance/fixes/commit/${merged.sha}`),
        "no 'closed this as completed in #n, merged as <commit>' with both links",
      );
      expect(
        /Closed|closed/.test(
          r.html.split('class="item-head-row"')[1]?.slice(0, 2000) ?? "",
        ),
        "the issue doesn't show as closed",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a directory over 1,000 entries: the tree page lists the first 1,000 by name and says so above the table, with how the API lists the rest",
    async () => {
      const { url: wurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "wide", writers: ["builder"], readers: [] } },
      );
      const wremote = wurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const ww = join(tmp, "wide");
      await git(tmp, "init", "-q", "-b", "main", ww);
      mkdirSync(join(ww, "big dir"), { recursive: true });
      for (let i = 0; i < 1001; i++)
        writeFileSync(
          join(ww, "big dir", `f${String(i).padStart(4, "0")}.txt`),
          "x\n",
        );
      await git(ww, "add", ".");
      await git(ww, "commit", "-qm", "1,001 files");
      await git(ww, "push", "-q", wremote, "main:topic");
      const r = await b.get(
        `/acceptance/wide/tree?ref=topic&path=${encodeURIComponent("big dir")}`,
      );
      expect(r.status === 200, `got ${r.status}`);
      const flash = r.html.indexOf(
          "Showing the first 1,000 of 1,001 entries, by name.",
        ),
        table = r.html.indexOf('aria-labelledby="files-h"');
      expect(
        flash > 0 && flash < table,
        "the truncation note comes before the file list",
      );
      expect(
        r.html.includes("the API's <code>git/trees</code>"),
        "how the API lists the rest",
      );
      expect(
        r.html.includes("f0999.txt") && !r.html.includes("f1000.txt"),
        "the first 1,000 by name",
      );
    },
  );

  await check(
    "a repository's front pages: the Overview leads with its README, Code opens at /tree, and the Projects tab says when none are linked",
    async () => {
      const { url: rurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "rec", writers: ["builder"], readers: [] } },
      );
      const rremote = rurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const rw = join(tmp, "rec");
      await git(tmp, "init", "-q", "-b", "main", rw);
      writeFileSync(
        join(rw, "README.md"),
        "# Rec\n\nMaps that read at a glance.\n",
      );
      await git(rw, "add", ".");
      await git(rw, "commit", "-qm", "Start the maps");
      await git(rw, "push", "-q", rremote, "main");
      const r = await b.get("/acceptance/rec");
      expect(r.status === 200, `got ${r.status}`);
      expect(
        r.html.includes("Maps that read at a glance."),
        "the Overview leads with the README",
      );
      const v = await audit("/acceptance/rec", r.html);
      expect(v.length === 0, v.join("\n    "));
      const tab = await b.get("/acceptance/rec/projects");
      expect(
        tab.status === 200 &&
          shows(tab.html, "No projects linked to this repository") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
            tab.html,
          ),
        `the Projects tab says none are linked: ${tab.status}`,
      );
      const tabv = await audit("/acceptance/rec/projects", tab.html);
      expect(tabv.length === 0, tabv.join("\n    "));
      // A repository's root is its Overview, so Code opens at /tree, its files there as files.
      expect(
        r.html.includes('href="/acceptance/rec/tree"') &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Overview</.test(
            r.html,
          ),
        "the Overview is the root's current tab, and Code goes to /tree",
      );
      const code = await b.get("/acceptance/rec/tree");
      expect(
        code.status === 200 &&
          code.html.includes(">README.md<") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Code</.test(code.html),
        `Code's front page at /tree lists its files: ${code.status}`,
      );
    },
  );

  await check(
    "what the agents say on /agents, in their own words; nobody signed out reads a word of it",
    async () => {
      const { url: surl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "stand", writers: ["builder"], readers: [] } },
      );
      // ada's own agent. builder is a teammate's: she hears it here because it names an issue here.
      const guide = await principal(ada.token, {
        kind: "agent",
        name: "guide",
        ownerToken: ada.token,
      });
      await grant("stand", guide, "push", ada);
      const as = (who: Principal) => ({ auth: `Bearer ${who.token}` });
      const sremote = surl.replace(
        "://",
        `://guide:${encodeURIComponent(guide.token)}@`,
      );
      const sw = join(tmp, "stand");
      await git(tmp, "init", "-q", "-b", "main", sw);
      for (const d of [".githost", "issues"])
        mkdirSync(join(sw, d), { recursive: true });
      writeFileSync(
        join(sw, ".githost", "config"),
        "issues: issues/\nboard:\n  column: state\n  order: rank\n  columns: [todo, doing, done]\n",
      );
      writeFileSync(
        join(sw, "issues", "ferry.md"),
        "---\nstate: doing\nrank: 1\nassignees: [builder]\n---\n# Ferry times\n",
      );
      writeFileSync(
        join(sw, "issues", "signs.md"),
        "---\nstate: todo\nrank: 2\n---\n# Harbor signs\n",
      );
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "File two issues");
      await git(sw, "push", "-q", sremote, "main");
      // A status is one text: the issue it's on and what it hasn't checked are in its words.
      const says = (who: Principal, text: string) =>
        api("POST", "/api/v3/user/statuses", {
          ...as(who),
          body: { text: `${text} (acceptance/stand:issues/ferry.md)` },
        });
      await says(
        guide,
        "Reading the ferry's timetable, on the winter one, since I haven't asked the harbor.",
      );
      await says(
        builder,
        "Drawing the ferry's route, which hasn't moved as far as I know.",
      );
      await git(sw, "switch", "-q", "-c", "times");
      writeFileSync(join(sw, "TIMES.md"), "# Times\n\n07:10\n");
      await git(sw, "add", ".");
      await git(sw, "commit", "-qm", "Add the times");
      await git(sw, "push", "-q", sremote, "times");
      const pr = await api<Pull>(
        "POST",
        "/api/v3/repos/acceptance/stand/pulls",
        {
          ...as(guide),
          body: { title: "Add the ferry times", head: "times", base: "main" },
        },
      );

      // Agents: guide's words are on /agents, newest first, and builder, an agent of someone else's,
      // isn't. What's ready for her review is Home's to say, not this page's.
      const agents = await until(
        () => b.get("/agents"),
        (x) => x.html.includes("Reading the ferry"),
        "guide's status on /agents",
      );
      expect(
        !agents.html.includes("Drawing the"),
        "builder, someone else's agent, is on ada's /agents",
      );
      const agv = await audit("/agents", agents.html);
      expect(agv.length === 0, agv.join("\n    "));
      const pull = `/acceptance/stand/pull/${pr.number}`;
      const open = await b.get(pull);
      expect(open.status === 200, `the pull request: ${open.status}`);
      const pv = await audit(pull, open.html);
      expect(pv.length === 0, pv.join("\n    "));
      for (const p of [pull]) {
        const out = await browser().get(p);
        expect(
          !out.html.includes("asked the harbor"),
          `${p}, signed out, shows what an agent said`,
        );
      }
      // The most a pull request's page ever asks for, all at once: more checks than a page holds, a body
      // that mentions someone, an issue here and another repository.
      // Production stops a page at 20 calls (lib/budget.ts), so one more here is a broken page there.
      const heavy = await api<{ head: { sha: string } }>(
        "PATCH",
        `/api/v3/repos/acceptance/stand/pulls/${pr.number}`,
        {
          ...as(guide),
          body: {
            body: `Closes issues/ferry.md. @ada asked in #${pr.number}; see /acceptance/atlas/issues/999999.`,
          },
        },
      );
      // Two accounts take turns: 101 writes from one would pass its secondary limit, 80 a minute.
      for (let i = 0; i < 101; i++)
        await api("POST", "/api/v3/repos/acceptance/stand/check-runs", {
          ...as(i % 2 === 0 ? builder : guide),
          body: {
            name: `pier ${i}`,
            head_sha: heavy.head.sha,
            status: "completed",
            conclusion: "success",
          },
        });
      await says(
        guide,
        "Adding Sunday's ferries, on the bet that Sundays keep the weekday times.",
      );
      const full = await b.get(pull);
      expect(
        full.status === 200 && full.calls <= 20,
        `the fullest page makes at most 20 calls: ${full.status} ${full.calls}`,
      );
      await api(
        "PUT",
        `/api/v3/repos/acceptance/stand/pulls/${pr.number}/merge`,
        { ...as(ada), body: {} },
      );
      const merged = await b.get(pull);
      expect(
        merged.status === 200,
        `the pull request, once merged: ${merged.status}`,
      );
    },
  );

  // A repository with a launch/ folder: the watches' check and the notifications' mute read it.
  const bw = join(tmp, "brd");
  let bremote = "";
  const brd = once(async () => {
    const { url: burl } = await api<{ url: string }>(
      "POST",
      "/acceptance/repos",
      { body: { name: "brd", writers: ["builder"], readers: [] } },
    );
    bremote = burl.replace(
      "://",
      `://builder:${encodeURIComponent(builder.token)}@`,
    );
    await git(tmp, "init", "-q", "-b", "main", bw);
    mkdirSync(join(bw, "launch"), { recursive: true });
    writeFileSync(join(bw, "README.md"), "# Launch\n\nOne launch.\n");
    writeFileSync(join(bw, "launch", "notes.md"), "# Launch\n\nSoon.\n");
    await git(bw, "add", ".");
    await git(bw, "commit", "-qm", "Start the launch");
    await git(bw, "push", "-q", bremote, "main");
  });
  await check(
    "the Issues tab lists issues with their labels and assignees, each linked, both states counted, filters kept",
    async () => {
      await api("POST", "/acceptance/repos", {
        body: { name: "isl", writers: ["builder"], readers: [] },
      });
      const issues = "/api/v3/repos/acceptance/isl/issues";
      await api("POST", issues, {
        body: {
          title: "Underline the current tab",
          labels: ["ui"],
          assignees: ["acceptance-agents/builder"],
        },
      });
      await api("POST", issues, { body: { title: "Page the list by cursor" } });
      const old = await api<Issue>("POST", issues, {
        body: { title: "Pick the routes" },
      });
      await api("PATCH", `${issues}/${String(old.number)}`, {
        body: { state: "closed" },
      });
      const counted = (html: string, word: string, n: number) =>
        new RegExp(
          // The label may sit in its own span (ListState reserves its chosen weight with one).
          `${word}(?:</span>)?<span class="counter"><span class="sr-only">, </span>${n}</span>`,
        ).test(html);
      const page = "/acceptance/isl/issues";
      const r = await b.get(page);
      expect(r.status === 200, `the Issues tab: ${r.status}`);
      expect(
        /href="\/acceptance\/isl\/issues\/\d+"[^>]*>Underline the current tab</.test(
          r.html,
        ) &&
          r.html.includes("Page the list by cursor") &&
          !r.html.includes("Pick the routes"),
        "open issues, each linked by its number; the closed one not",
      );
      expect(
        counted(r.html, "Open", 2) && counted(r.html, "Closed", 1),
        `both states counted: ${(r.html.match(/(Open|Closed)(?:<\/span>)?<span class="counter">.{0,60}/g) ?? []).join(" | ")}`,
      );
      expect(
        /class="label issue-label"[^>]*>(<span[^>]*><\/span>)?ui</.test(
          r.html.replace(/\s+/g, " "),
        ) && r.html.includes("Assigned to acceptance-agents/builder"),
        "labels and assignees show",
      );
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const only = async (q: string, want: string[], not: string[]) => {
        const l = await b.get(`${page}?${q}`);
        expect(l.status === 200, `?${q}: ${l.status}`);
        for (const t of want) expect(l.html.includes(t), `?${q} lacks ${t}`);
        for (const t of not) expect(!l.html.includes(t), `?${q} has ${t}`);
      };
      const tab = "Underline the current tab";
      const list = "Page the list by cursor";
      await only("label=ui", [tab], [list]);
      await only("assignee=acceptance-agents/builder", [tab], [list]);
      await only("assignee=none", [list], [tab]);
      // An agent's short name finds nothing, and the page says what to type.
      await only(
        "assignee=builder",
        ["If builder is an agent, use its full name, as in owner/builder."],
        [tab, list],
      );
      await only("state=closed", ["Pick the routes"], [tab]);
      await only("milestone=1", [], [tab]);
    },
  );

  await check(
    "Watch a repository from its header: all activity, ignore and back, on every page; Settings › Watching lists it; signed out it leads to sign in (githost/githost#205)",
    async () => {
      await brd();
      const page = "/acceptance/brd/issues";
      const now = (html: string) =>
        /name="hears" value="(\w+)"[^>]*aria-current="true"/.exec(html)?.[1] ??
        "none";
      const set = async (hears: string) => {
        const r = await b.post("/acceptance/brd/subscription", {
          hears,
          back: page,
        });
        expect(
          r.status === 303 && r.location === page,
          `${hears}: ${r.status} ${r.location}`,
        );
        return b.get(page);
      };
      const before = await b.get(page);
      expect(now(before.html) === "participating", now(before.html));
      const all = await set("all");
      expect(now(all.html) === "all", `watching: ${now(all.html)}`);
      const v = await audit(page, all.html);
      expect(v.length === 0, v.join("\n    "));
      // The Inbox hears of it from the repository's stream, a moment after.
      let list = await b.get("/settings/watching");
      for (let i = 0; i < 50 && !list.html.includes("unwatch-repo"); i++) {
        await new Promise((r) => setTimeout(r, 100));
        list = await b.get("/settings/watching");
      }
      expect(
        list.html.includes("unwatch-repo") &&
          list.html.includes("acceptance/brd"),
        "Settings › Watching lists the repository",
      );
      const lv = await audit("/settings/watching", list.html);
      expect(lv.length === 0, lv.join("\n    "));
      // Ignoring ends the watch, and participating ends the ignoring.
      const off = await set("ignore");
      expect(now(off.html) === "ignore", `ignoring: ${now(off.html)}`);
      const back = await set("participating");
      expect(now(back.html) === "participating", now(back.html));
    },
  );

  await check(
    "Watch: a toggle on a folder and a file whose glob comes from the page; Settings › Watching lists it with Unwatch",
    async () => {
      await brd();
      const folder = "/acceptance/brd/tree?path=launch";
      const pressed = (html: string) =>
        /aria-pressed="(true|false)"[^>]*title="(?:Hear when|Watching)/.exec(
          html,
        )?.[1] ?? "none";
      const before = await b.get(folder);
      expect(
        pressed(before.html) === "false",
        `the folder offers Watch: ${pressed(before.html)}`,
      );
      const on = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "watch",
        back: folder,
      });
      expect(
        on.status === 303 && on.location === folder,
        `watch: ${on.status} ${on.location}`,
      );
      const after = await b.get(folder);
      expect(
        pressed(after.html) === "true",
        `the folder says Watching: ${pressed(after.html)}`,
      );
      const file = await b.get("/acceptance/brd/blob?path=launch%2Fnotes.md");
      expect(
        pressed(file.html) === "false",
        `a file in it is a watch of its own: ${pressed(file.html)}`,
      );
      const list = await b.get("/settings/watching");
      expect(
        list.status === 200 &&
          list.html.includes("launch/") &&
          list.html.includes("Unwatch"),
        `Settings › Watching lists it: ${list.status}`,
      );
      const v = await audit("/settings/watching", list.html);
      expect(v.length === 0, v.join("\n    "));
      const off = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "unwatch",
        back: folder,
      });
      expect(off.status === 303, `unwatch: ${off.status}`);
      const gone = await b.get(folder);
      expect(
        pressed(gone.html) === "false",
        `unwatched: ${pressed(gone.html)}`,
      );
      const away = await b.post("/acceptance/brd/watch", {
        glob: "launch/**",
        action: "watch",
        back: "https://elsewhere.example/",
      });
      expect(
        away.status === 303 && (away.location ?? "").startsWith("/"),
        `back never leaves the site: ${away.location}`,
      );
    },
  );

  await check(
    "Settings › Notifications: devices with a test push that arrives encrypted, quiet hours, mutes listed and lifted; axe-clean",
    async () => {
      const push = pushService.svc;
      const as = { auth: `Bearer ${ada.token}` };
      const info = await api<{ application_server_key: string }>(
        "GET",
        "/api/v3/user/push",
        as,
      );
      const sub = await push.subscribe(info.application_server_key);
      const dev = await api<{ id: string }>(
        "POST",
        "/api/v3/user/push/devices",
        {
          ...as,
          body: {
            subscription: sub,
            name: "Ada's iPhone",
            quiet_hours: {
              start: "22:00",
              end: "07:00",
              time_zone: "Europe/Berlin",
            },
          },
        },
      );
      await brd();
      await api("PUT", "/api/v3/repos/acceptance/brd/subscription", {
        ...as,
        body: { ignored: true },
      });
      // The worst case: a device being edited, and a mute to list.
      const page = await b.get(`/settings/notifications?edit=${dev.id}`);
      expect(
        page.status === 200 &&
          page.html.includes("iPhone</p>") &&
          page.html.includes("Quiet hours") &&
          page.html.includes("acceptance/brd") &&
          page.html.includes("Unmute"),
        `the page lists the device, its quiet hours and the mute: ${page.status}`,
      );
      const v = await audit("/settings/notifications", page.html);
      expect(v.length === 0, v.join("\n    "));
      const test = await b.post("/settings/notifications", {
        action: "test",
        id: dev.id,
        name: "Ada's iPhone",
      });
      expect(
        test.status === 303 && (test.location ?? "").includes("done="),
        `test: ${test.status} ${test.location}`,
      );
      const got = (await (
        await fetch(
          `${push.origin}/messages/${sub.endpoint.split("/").pop() ?? ""}`,
        )
      ).json()) as { topic: string; payload: { title: string; url: string } }[];
      expect(
        got.length === 1 &&
          got[0]?.payload.title === "Test notification" &&
          got[0].payload.url === "/settings/notifications",
        `the push service took one push, VAPID-signed and decryptable: ${JSON.stringify(got)} ${JSON.stringify(push.refusals)}`,
      );
      // The service worker's renewal keeps the device's name.
      const fresh = await push.subscribe(info.application_server_key);
      const renew = await fetch(`${BASE}/settings/notifications/renew`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: b.cookie },
        body: JSON.stringify({ old: sub.endpoint, subscription: fresh }),
      });
      budget.record("POST", "/settings/notifications/renew", renew);
      const after = await api<{ id: string; name: string }[]>(
        "GET",
        "/api/v3/user/push/devices",
        as,
      );
      expect(
        renew.status === 204 &&
          after.length === 1 &&
          after[0]?.name === "Ada's iPhone",
        `renew: ${renew.status} ${JSON.stringify(after)}`,
      );
      const un = await b.post("/settings/notifications", {
        action: "unmute",
        kind: "repo",
        target: "acceptance/brd",
        name: "acceptance/brd",
      });
      expect(un.status === 303, `unmute: ${un.status}`);
      const rm = await b.post("/settings/notifications", {
        action: "remove",
        // Renewed, it has a new id: the one the page now shows.
        id: after[0].id,
        name: "Ada's iPhone",
      });
      expect(
        rm.status === 303 &&
          (await api<unknown[]>("GET", "/api/v3/user/push/devices", as))
            .length === 0,
        `remove: ${rm.status}`,
      );
    },
  );

  await check(
    "the Files tab highlights code: diff lines, an outdated thread's hunk and a suggestion's removed line carry syntax classes, as text",
    async () => {
      const { url: hurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        { body: { name: "hl", writers: ["builder"], readers: [] } },
      );
      const H = "/api/v3/repos/acceptance/hl";
      const auth = `Bearer ${builder.token}`;
      const hremote = hurl.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      const hw = join(tmp, "hl");
      await git(tmp, "init", "-q", "-b", "main", hw);
      writeFileSync(join(hw, "README.md"), "# hl\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Initial commit");
      await git(hw, "push", "-q", hremote, "main");
      await git(hw, "checkout", "-q", "-b", "code");
      writeFileSync(join(hw, "x.ts"), "const a = 1;\n// <b>not markup</b>\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Add x.ts");
      await git(hw, "push", "-q", hremote, "code");
      const pr = await api<Pull>("POST", `${H}/pulls`, {
        auth,
        body: { title: "Add x.ts", head: "code", base: "main" },
      });
      // A thread on line 2 at the first head, then a push that changes the line: the thread is outdated, shown with its hunk.
      await api("POST", `${H}/pulls/${pr.number}/comments`, {
        auth,
        body: {
          commit_id: pr.head.sha,
          path: "x.ts",
          line: 2,
          side: "RIGHT",
          body: "Is this comment needed?",
        },
      });
      writeFileSync(
        join(hw, "x.ts"),
        "const a = 1;\n// <b>still not markup</b>\n",
      );
      await git(hw, "commit", "-qam", "Say it still isn't");
      await git(hw, "push", "-q", hremote, "code");
      const head = (
        await until(
          () => api<Pull>("GET", `${H}/pulls/${pr.number}`),
          (p) => p.head.sha !== pr.head.sha,
          "new head",
        )
      ).head.sha;
      // The push is looked at from the queue, a moment after it.
      await until(
        () =>
          api<{ line: number | null }[]>(
            "GET",
            `${H}/pulls/${pr.number}/comments`,
          ),
        (all) => all[0]?.line === null,
        "the thread's line is outdated",
      );
      // A suggestion on line 1 at the new head: its removed line is the file's line 1.
      await api("POST", `${H}/pulls/${pr.number}/comments`, {
        auth,
        body: {
          commit_id: head,
          path: "x.ts",
          line: 1,
          side: "RIGHT",
          body: "```suggestion\nconst a = 3;\n```",
        },
      });
      const path = `/acceptance/hl/pull/${pr.number}/files`;
      const r = await b.get(path);
      expect(r.status === 200, `got ${r.status}`);
      const syntax = /<span class="t-[a-z]+"[^>]*>/;
      // The diff table (after any outdated threads, which come first): its lines up to the first thread row.
      const [before = "", after = ""] = r.html.split(
        "Changes to x.ts</caption>",
      );
      const [lines = ""] = after.split('class="note"');
      expect(
        /^<table class="code hl[ "]/.test(
          before.slice(before.lastIndexOf("<table")),
        ) && syntax.test(lines),
        "the diff's lines carry no syntax classes",
      );
      const hunk =
        r.html.split('class="thread-hunk"')[1]?.split("</table>")[0] ?? "";
      expect(
        syntax.test(hunk),
        "the outdated thread's hunk carries no syntax classes",
      );
      const sugg =
        r.html.split('class="suggestion"')[1]?.split("</figure>")[0] ?? "";
      const [removed = ""] = sugg.split('class="add"');
      expect(
        syntax.test(removed),
        "the suggestion's removed line carries no syntax classes",
      );
      expect(
        r.html.includes("&lt;b&gt;not markup&lt;/b&gt;") &&
          !r.html.includes("<b>not markup</b>"),
        "code shown as HTML, not text",
      );
      const v = await audit(path, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a box's preview is drawn as its comment will be, its people and references named, in a fixed number of calls",
    async () => {
      const issueN = await openedIssue();
      // Its worst case: a person named and an issue referred to, so each of its reads is made.
      const r = await b.post("/acceptance/atlas/preview", {
        text: `Seen by @ada too, see #${String(issueN)}. **Twice** now.`,
      });
      expect(r.status === 200, `got ${r.status}`);
      expect(
        r.html.includes("<strong>Twice</strong>"),
        "the Markdown isn't drawn",
      );
      expect(!/<html|<header/.test(r.html), "the preview is a whole page");
    },
  );

  await check(
    "an issue showing more of its repository's images than one read asks about offers to delete none past it, in a fixed number of calls",
    async () => {
      // Its worst case: 101 images from the repository in one comment, one past what the read of
      // which the viewer may delete asks about (lib/repo/deletable-images.ts). They're never
      // uploaded, so none may be deleted, and the menu offers none of them.
      const opened = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/acceptance/atlas/issues",
        { body: { title: "Screens from the kiosk" } },
      );
      const many = Array.from(
        { length: 101 },
        (_, i) =>
          `![Screen ${String(i + 1)}](/acceptance/atlas/images/5c1ee7a2-9b4d-4e3f-8a6c-${(0xabcdef000000 + i).toString(16)})`,
      ).join("\n");
      await api(
        "POST",
        `/api/v3/repos/acceptance/atlas/issues/${String(opened.number)}/comments`,
        { body: { body: many } },
      );
      const r = await b.get(
        `/acceptance/atlas/issues/${String(opened.number)}`,
      );
      expect(r.status === 200, `got ${r.status}`);
      expect(
        r.html.includes("Screen 101") && !r.html.includes("delete-image="),
        "Delete image offered for an image the viewer may not delete",
      );
    },
  );

  await check(
    "a reader sees issues without triage or close controls, and is told why",
    async () => {
      const issueN = await openedIssue();
      const c = browser();
      await c.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const r = await c.get(`/acceptance/atlas/issues/${issueN}`);
      expect(r.status === 200, `status ${r.status}`);
      expect(
        !r.html.includes('value="labels"') && !r.html.includes('value="close"'),
        "triage or close offered to a reader",
      );
      expect(
        r.html.includes("Only people with triage access can set labels") &&
          r.html.includes(
            "Only the author and people with triage access can close",
          ),
        "no reason shown",
      );
      const p = await c.post(`/acceptance/atlas/issues/${issueN}`, {
        action: "comment",
        body: "Seen it too.",
      });
      expect(said(p, "done") !== "", `reader comment: ${p.location}`);
    },
  );

  await check(
    "revoke, then rotate, an agent's token from its page, behind a confirmation",
    async () => {
      // An agent of ada's own (her agents' pages are hers to manage), reading atlas.
      const keys = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-keys",
        ownerToken: ada.token,
      });
      await grant("atlas", keys, "pull", ada);
      const at = `/agents/${keys.name}`;
      const lsRemote = (token: string) =>
        sh(
          "git",
          [
            "ls-remote",
            url.replace("://", `://ada-keys:${encodeURIComponent(token)}@`),
          ],
          tmp,
        );
      expect(
        (await lsRemote(keys.token)).code === 0,
        "ada-keys can't read before revocation",
      );
      const confirm = await b.get(`${at}?confirm=revoke`);
      expect(
        confirm.html.includes("Revoke ada-keys</"),
        "no confirmation step",
      );
      const v = await audit(`${at}?confirm=revoke`, confirm.html);
      expect(v.length === 0, v.join("\n    "));
      const r = await b.post(at, { action: "revoke" });
      expect(
        said(r, "done").includes("revoked"),
        `revoke failed: ${r.location}`,
      );
      expect(
        (await lsRemote(keys.token)).code !== 0,
        "revoked token still works for git",
      );
      // A revoked agent isn't at work, so the Agents page leaves it out once its home has heard (until
      // then, it's marked); its own page says so at once.
      const list = await b.get("/agents");
      expect(
        !list.html.includes("ada-keys") ||
          /ada-keys[\s\S]{0,400}>Revoked</.test(list.html),
        "a revoked agent is listed as at work",
      );
      const own = await b.get(at);
      expect(
        own.html.includes(">Revoked<"),
        "its page doesn't say it's revoked",
      );
      const res = await fetch(BASE + "/settings/agents", {
        method: "POST",
        body: new URLSearchParams({ action: "restore", login: keys.name }),
        headers: {
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
          cookie: b.cookie,
        },
      });
      const fresh = shownToken(await res.text());
      expect(
        res.status === 200 && fresh !== undefined,
        `no new token shown (${res.status})`,
      );
      expect(
        (await lsRemote(fresh)).code === 0,
        "rotated token doesn't work for git",
      );
    },
  );

  /** GET as `client`, following up to 3 redirects; the final status and the chain. */
  async function resolve(
    client: { get(path: string): Promise<Page> },
    path: string,
  ) {
    const chain = [path];
    let r = await client.get(path);
    for (
      let i = 0;
      i < 3 && r.status >= 300 && r.status < 400 && r.location !== null;
      i++
    ) {
      const next = new URL(r.location, BASE);
      chain.push(next.pathname + next.search);
      r = await client.get(next.pathname + next.search);
    }
    return { status: r.status, chain };
  }

  await check(
    "URLs: every html_url the API gives (repo, pull, issue, commit, run, job, workflow) opens a page",
    async () => {
      await seedCi();
      const v3 = "/api/v3/repos/acceptance/atlas";
      const issue = await api<HtmlUrl>("POST", `${v3}/issues`, {
        body: { title: "html_url check" },
      });
      const runs = await api<{
        workflow_runs: { id: number; html_url: string }[];
      }>("GET", `${v3}/actions/runs`);
      let run!: { id: number; html_url: string };
      let jobs!: { jobs: HtmlUrl[] };
      for (run of runs.workflow_runs) {
        jobs = await api<{ jobs: HtmlUrl[] }>(
          "GET",
          `${v3}/actions/runs/${run.id}/jobs`,
        );
        if (jobs.jobs.length > 0) break;
      }
      const workflows = await api<{ workflows: HtmlUrl[] }>(
        "GET",
        `${v3}/actions/workflows`,
      );
      const commits = await api<HtmlUrl[]>(
        "GET",
        `${v3}/pulls/${r1.number}/commits`,
      );
      const urls = {
        repo: (await api<HtmlUrl>("GET", v3)).html_url,
        pull: (await api<HtmlUrl>("GET", `${v3}/pulls/${r1.number}`)).html_url,
        issue: issue.html_url,
        commit: commits[0]?.html_url,
        run: run.html_url,
        job: jobs.jobs[0]?.html_url,
        workflow: workflows.workflows[0]?.html_url,
        // A notification thread's repository (the same repositoryObject webhook payloads carry).
        notification: await (async () => {
          await api("POST", `${v3}/issues`, {
            auth: `Bearer ${builder.token}`,
            body: {
              title: "html_url for ada",
              body: "@ada see the repository link",
            },
          });
          const ts = await until(
            () =>
              api<{ subject: { title: string }; repository: HtmlUrl }[]>(
                "GET",
                "/api/v3/notifications?all=true",
                { auth: `Bearer ${ada.token}` },
              ),
            (l) => l.some((t) => t.subject.title === "html_url for ada"),
            "ada's thread",
          );
          return ts.find((t) => t.subject.title === "html_url for ada")!
            .repository.html_url;
        })(),
      };
      for (const [what, u] of Object.entries(urls)) {
        expect(typeof u === "string", `${what}: no html_url`);
        const path = new URL(u).pathname + new URL(u).search;
        const r = await resolve(b, path);
        expect(
          r.status === 200,
          `${what} ${u}: ${r.status} via ${r.chain.join(" → ")}`,
        );
      }
    },
  );

  await check(
    "Danger zone: an admin archives a repository (read-only, said on its pages) and unarchives it",
    async () => {
      await api("POST", "/api/v3/user/repos", {
        body: { name: "shelf", private: true, auto_init: true },
      });
      const here = "/ada/shelf/settings";
      const ask = await b.get(`${here}?confirm=archive`);
      expect(
        ask.status === 200 && ask.html.includes("Archive ada/shelf?"),
        `${here}?confirm=archive: ${ask.status}, no archive confirmation`,
      );
      const v = await audit(`${here}?confirm=archive`, ask.html);
      expect(v.length === 0, v.join("\n    "));
      const done = await b.post(here, { action: "archive" });
      expect(
        said(done, "done").startsWith("ada/shelf is archived."),
        `archive reads "${said(done, "done")}"`,
      );
      const repo = await api<{ archived: boolean }>(
        "GET",
        "/api/v3/repos/ada/shelf",
      );
      expect(repo.archived, "not archived over the API");
      const page = await b.get("/ada/shelf");
      // The banner says the day it was archived: just now.
      const since =
        /This repository was archived by the owner on\s+<time datetime="([^"]+)"[^>]*>[A-Z][a-z]+ \d{1,2}, \d{4}<\/time>\. It is now read-only\./.exec(
          page.html,
        )?.[1];
      expect(
        since !== undefined &&
          Math.abs(Date.now() - Date.parse(since)) < 60_000 &&
          page.html.includes("Private archive") &&
          !page.html.includes("Add file"),
        "the archived repository's page doesn't say so, or offers a write",
      );
      const issues = await b.get("/ada/shelf/issues");
      expect(
        issues.html.includes("It is now read-only.") &&
          !issues.html.includes("/ada/shelf/issues/new"),
        "its issues page offers New issue",
      );
      const back = await b.post(here, { action: "unarchive" });
      expect(
        said(back, "done").startsWith("ada/shelf is unarchived."),
        `unarchive reads "${said(back, "done")}"`,
      );
      expect(
        !(await b.get("/ada/shelf")).html.includes("It is now read-only."),
        "still says archived",
      );
    },
  );

  await check(
    "Branches: a writer makes one from the branch picker and deletes it; one with an open pull request asks first; axe-clean",
    async () => {
      const R = "/api/v3/repos/ada/boughs";
      await api("POST", "/api/v3/user/repos", {
        body: { name: "boughs", private: false, auto_init: true },
      });
      const here = "/ada/boughs/branches";
      const files = await b.get("/ada/boughs/tree");
      const link = /<a href="([^"]*)" class="bpick-create/.exec(
        files.html,
      )?.[1];
      const form = must(link, "the picker's New branch").replaceAll(
        "&amp;",
        "&",
      );
      const asked = await b.get(form);
      expect(
        asked.status === 200 && asked.html.includes("Create a branch"),
        `${form}: ${asked.status}`,
      );
      let v = await audit(form, asked.html);
      expect(v.length === 0, v.join("\n    "));
      const make = (name: string, next = "") =>
        b.post(here, { action: "create", name, from: "main", next });
      let r = await make("limb/one", "files");
      expect(
        r.status === 303 && r.location?.includes("limb%2Fone") === true,
        `create: ${r.status} ${r.location}`,
      );
      expect((await b.get(r.location)).status === 200, "its files");
      // Refused, with what was typed still there.
      for (const [name, why] of [
        ["limb/one", "already exists"],
        ["two words", "be a branch name"],
      ] as const) {
        r = await make(name);
        expect(
          r.status === 200 &&
            r.html.includes(why) &&
            r.html.includes(`value="${name}"`),
          `${name}: ${r.status} ${r.location}`,
        );
      }
      v = await audit(here, r.html);
      expect(v.length === 0, v.join("\n    "));

      // One with an open pull request asks first, saying that it closes too (githost#875).
      await api("PUT", `${R}/contents/LIMB.md`, {
        body: {
          message: "Add a limb",
          content: Buffer.from("limb\n").toString("base64"),
          branch: "limb/one",
        },
      });
      const pull = await api<Pull>("POST", `${R}/pulls`, {
        body: { title: "Grow a limb", head: "limb/one", base: "main" },
      });
      await api("POST", `${R}/git/refs`, {
        body: {
          ref: "refs/heads/trunk",
          sha: (
            await api<{ object: { sha: string } }>(
              "GET",
              `${R}/git/ref/heads/main`,
            )
          ).object.sha,
        },
      });
      const other = await api<Pull>("POST", `${R}/pulls`, {
        body: { title: "Graft the limb", head: "limb/one", base: "trunk" },
      });
      const list = await b.get(here);
      expect(
        list.html.includes("confirm=delete&amp;branch=limb%2Fone"),
        "Delete doesn't ask first with a pull request open",
      );
      const confirm = `${here}?confirm=delete&branch=limb%2Fone`;
      const ask = await b.get(confirm);
      expect(
        ask.html.includes("Delete limb/one?") &&
          ask.html.includes("Grow a limb") &&
          ask.html.includes("Graft the limb") &&
          ask.html.includes("so deleting the branch closes them"),
        "the question doesn't name both pull requests, or say that they close",
      );
      v = await audit(confirm, ask.html);
      expect(v.length === 0, v.join("\n    "));
      r = await b.post(here, { action: "delete", branch: "limb/one" });
      expect(
        said(r, "done").startsWith("Deleted branch limb/one."),
        `delete: ${r.status} ${r.location}`,
      );
      const after = await b.get(r.location!);
      expect(
        after.html.includes("Restore limb/one"),
        "the deleted branch isn't offered back",
      );
      // It closes as the repository works through what the push set off.
      for (const { number } of [pull, other])
        await until(
          () => api<{ state: string }>("GET", `${R}/pulls/${number}`),
          (p) => p.state === "closed",
          `its pull request #${number} closed`,
        );
      // Asked for again now there's a second branch and a deleted one. The list reads open pull requests only once
      // there's a branch besides the default, and names only once one was deleted: a call or two each, however many
      // there are, and more than MORE_TO_SHOW together.
      expect((await b.get(form)).status === 200, `${form}, asked again`);
      // Never the default branch, whatever is posted.
      r = await b.post(here, { action: "delete", branch: "main" });
      expect(
        r.status === 200 && r.html.includes("Not deleted."),
        `delete main: ${r.status} ${r.location}`,
      );
      // A reader is offered neither.
      const out = browser();
      const seen = await out.get(here);
      expect(
        seen.status === 200 &&
          !seen.html.includes("New branch") &&
          !seen.html.includes('value="delete"'),
        `a reader is offered a write (${seen.status})`,
      );
      const theirs = await out.get("/ada/boughs/tree");
      expect(
        theirs.html.includes("data-bpick") &&
          !theirs.html.includes('class="bpick-create'),
        "a reader's picker is missing, or offers New branch",
      );
    },
  );

  await check(
    "Issue templates: New issue goes to the chooser, which offers each template, its links and a blank issue; a template fills the form; axe-clean",
    async () => {
      const R = "/api/v3/repos/ada/forms";
      await api("POST", "/api/v3/user/repos", {
        body: { name: "forms", private: false, auto_init: true },
      });
      const put = (path: string, text: string) =>
        api("PUT", `${R}/contents/${path}`, {
          body: {
            message: `Add ${path}`,
            content: Buffer.from(text).toString("base64"),
          },
        });
      // No templates yet: New issue is the form.
      const plainForm = await b.get("/ada/forms/issues/new");
      expect(
        plainForm.status === 200 && plainForm.html.includes("Title"),
        `plain: ${plainForm.status}`,
      );
      const none = await b.get("/ada/forms/issues/new/choose");
      expect(
        none.status === 303 &&
          (none.location ?? "").startsWith("/ada/forms/issues/new?blank=1"),
        `nothing to choose: ${none.status} ${none.location ?? ""}`,
      );
      await put(
        ".github/ISSUE_TEMPLATE/bug.md",
        "---\nname: Bug report\nabout: Something broke\ntitle: '[bug] '\nlabels: bug\n---\n## What happened\n",
      );
      await put(".github/ISSUE_TEMPLATE/idea.md", "No front matter\n");
      await put(
        ".github/ISSUE_TEMPLATE/config.yml",
        "contact_links:\n  - name: Ask a question\n    url: https://example.com/ask\n    about: Questions go here\n",
      );
      const first = await b.get("/ada/forms/issues/new");
      expect(
        first.status === 303 &&
          first.location === "/ada/forms/issues/new/choose",
        `New issue: ${first.status} ${first.location ?? ""}`,
      );
      const choose = await b.get("/ada/forms/issues/new/choose");
      expect(
        choose.status === 200 &&
          choose.html.includes("Bug report") &&
          choose.html.includes("Something broke") &&
          choose.html.includes("/ada/forms/issues/new?template=bug.md") &&
          choose.html.includes("https://example.com/ask") &&
          choose.html.includes("Open a blank issue") &&
          choose.html.includes("needs a name and an about in its front matter"),
        "the chooser doesn't offer what the folder holds",
      );
      let v = await audit("/ada/forms/issues/new/choose", choose.html);
      expect(v.length === 0, v.join("\n    "));
      const filled = await b.get("/ada/forms/issues/new?template=bug.md");
      expect(
        filled.status === 200 &&
          filled.html.includes('value="[bug] "') &&
          filled.html.includes("## What happened") &&
          filled.html.includes("From the template"),
        "the template doesn't fill the form",
      );
      v = await audit("/ada/forms/issues/new?template=bug.md", filled.html);
      expect(v.length === 0, v.join("\n    "));
      const blank = await b.get("/ada/forms/issues/new?blank=1");
      expect(
        blank.status === 200 && !blank.html.includes("From the template"),
        `blank: ${blank.status}`,
      );
      const unknown = await b.get("/ada/forms/issues/new?template=gone.md");
      expect(
        unknown.status === 200 &&
          unknown.html.includes("no issue template called"),
        "an unknown template isn't said",
      );
      // config.yml turns blank issues off: the chooser doesn't offer one, and ?blank=1 goes back to it.
      const sha = (
        await api<{ sha: string }>(
          "GET",
          `${R}/contents/.github/ISSUE_TEMPLATE/config.yml`,
        )
      ).sha;
      await api("PUT", `${R}/contents/.github/ISSUE_TEMPLATE/config.yml`, {
        body: {
          message: "No blank issues",
          sha,
          content: Buffer.from("blank_issues_enabled: false\n").toString(
            "base64",
          ),
        },
      });
      const closed = await b.get("/ada/forms/issues/new/choose");
      expect(
        closed.status === 200 && !closed.html.includes("Open a blank issue"),
        "blank issues are still offered",
      );
      const back = await b.get("/ada/forms/issues/new?blank=1");
      expect(
        back.status === 303 && back.location === "/ada/forms/issues/new/choose",
        `?blank=1: ${back.status} ${back.location ?? ""}`,
      );
    },
  );

  await check(
    "Danger zone: an admin deletes a scratch repository by typing its name; a wrong name deletes nothing",
    async () => {
      await api("POST", "/api/v3/user/repos", {
        body: { name: "scratch", private: true },
      });
      const here = "/ada/scratch/settings";
      const g = await b.get(here);
      expect(
        g.status === 200 && g.html.includes("?confirm=delete"),
        `${here}: ${g.status}, no delete offered`,
      );
      const c = await b.get(`${here}?confirm=delete`);
      expect(
        c.html.includes('name="verify"') && c.html.includes("ada/scratch"),
        "no typed confirmation",
      );
      const v = await audit(`${here}?confirm=delete`, c.html);
      expect(v.length === 0, v.join("\n    "));
      const wrong = await b.post(here, { action: "delete", verify: "scratch" });
      expect(
        wrong.status === 303 &&
          wrong.location!.includes("confirm=delete&typed=scratch#"),
        `wrong name: ${wrong.status} ${wrong.location}`,
      );
      expect(
        (await api<{ full_name: string }>("GET", "/api/v3/repos/ada/scratch"))
          .full_name === "ada/scratch",
        "deleted on a wrong name",
      );
      const done = await b.post(here, {
        action: "delete",
        verify: "ada/scratch",
      });
      expect(
        done.status === 303 && done.location!.startsWith("/repos?done="),
        `delete: ${done.status} ${done.location}`,
      );
      const gone = await fetch(`${BASE}/api/v3/repos/ada/scratch`, {
        headers: { authorization: `Bearer ${ada.token}` },
      });
      expect(gone.status === 404, `still there: ${gone.status}`);
      expect(
        (await b.get("/ada/scratch")).status === 404,
        "its page still opens",
      );
    },
  );

  // Sign-in settings (tests/signin covers the flows): the pages at their worst case (an admin, a
  // full-ish invite list), axe-clean, within their subrequest ceilings.
  await check(
    "settings: sign-in methods and the instance's sign-in settings, axe-clean",
    async () => {
      for (let i = 0; i < 30; i++)
        await api("POST", "/api/admin/signin/invites", {
          body: { email: `person${i}@example.com` },
        });
      for (const path of [
        "/settings/sign-in",
        "/settings/security-log",
        "/settings/instance/sign-in",
        "/settings/instance/organizations",
        "/settings/instance/version",
        "/settings/instance/stuck",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      const saved = await b.post("/settings/instance/sign-in", {
        action: "policy",
        join: "domains",
        domains: "example.com",
        verifiedEmail_was: "off",
      });
      expect(
        saved.status === 303 && saved.location!.includes("done="),
        `policy: ${saved.status} ${saved.location}`,
      );
      // A session ada's full-access token opened is ada: it makes a link, as one she signed in to does.
      const ask = {
        action: "link",
        login: "ada",
        hours: "1",
        step_in_why: "Ada lost her phone",
      };
      const t = browser();
      await t.post("/signin", { name: "ada", token: adaClaimed.token });
      const byToken = await t.post("/settings/instance/sign-in", ask);
      expect(
        byToken.html.includes("/signin/link?code="),
        `a sign-in link in a token's session: ${byToken.status} ${byToken.location ?? ""}`,
      );
      const link = await browser(adaClaimed.session).post(
        "/settings/instance/sign-in",
        ask,
      );
      expect(
        link.status === 200 && /\/signin\/link\?code=/.test(link.html),
        `a sign-in link: ${link.status} ${link.location ?? ""}`,
      );
      const lv = await audit("/settings/instance/sign-in", link.html);
      expect(lv.length === 0, lv.join("\n    "));
      const unlink = await b.post("/settings/instance/sign-in", {
        action: "unlink",
        login: "ada",
        step_in_why: "Ada found her phone",
      });
      expect(
        (unlink.location ?? "").includes("done="),
        `revoking it: ${unlink.status} ${unlink.location ?? ""}`,
      );
      const policy = await api<{ join: string; verifiedEmail: boolean }>(
        "GET",
        "/api/admin/signin",
      );
      expect(policy.join === "domains", "policy not saved");
      await api("PUT", "/api/admin/signin", {
        body: {
          join: "invite",
          domains: [],
          verifiedEmail: policy.verifiedEmail,
        },
      });
      // The signed-out steps of a provider sign-in, as a stranger sees them (no providers here, so
      // the claim page offers none; its worst case is the same calls).
      // Choosing a username needs a provider's answer waiting: the page reads only that its cookie is there.
      const anon = browser("", "githost_join=waiting");
      for (const [path, status] of [
        ["/join/claim", 200],
        ["/join/link?for=ada", 200],
        ["/join/refused?reason=domain&provider=github&as=a%40b.example", 403],
      ] as [string, number][]) {
        const r = await anon.get(path);
        expect(
          r.status === status || (path === "/join/claim" && r.status === 410),
          `${path}: ${r.status}`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
    },
  );

  // The owner's connector pages (tests/api/oauth.ts drives the whole flow, a real app's request
  // included): here, each page as it stands without one, audited like the rest.
  await check(
    "connections: Settings → Connections lists none and is axe-clean; a consent page without a request says so",
    async () => {
      const list = await b.get("/settings/connections");
      expect(list.status === 200, `/settings/connections: ${list.status}`);
      expect(
        list.html.includes(">Connections<"),
        "/settings/connections: no Connections entry in the settings nav",
      );
      const v = await audit("/settings/connections", list.html);
      expect(v.length === 0, `/settings/connections: ${v.join("\n    ")}`);
      const none = await b.get("/connect");
      expect(
        none.status === 400 && none.html.includes("No connection request"),
        `/connect without a request: ${none.status}`,
      );
      const forged = await b.get("/connect?req=forged");
      expect(
        forged.status >= 400 && forged.status < 500,
        `/connect with a forged request: ${forged.status}`,
      );
      const w = await audit("/connect?req=forged", forged.html);
      expect(w.length === 0, `/connect: ${w.join("\n    ")}`);
    },
  );

  // gh's device flow (apps/auth's /login/device/code; tests/gh-device drives gh itself): the page a
  // person approves on, each way it answers, audited, and at its worst case for the subrequest audit:
  // an approve refused for a repository the viewer can't read, which reads it and shows the request again.
  await check(
    "login/device: a code shows who asks; a wrong code is said so; a refused approve shows the request again; axe-clean",
    async () => {
      const empty = await b.get("/login/device");
      expect(empty.status === 200, `/login/device: ${empty.status}`);
      const v = await audit("/login/device", empty.html);
      expect(v.length === 0, `/login/device: ${v.join("\n    ")}`);
      const wrong = await b.post("/login/device", {
        action: "look",
        code: "BCDF-GHJK",
      });
      expect(
        wrong.status === 404 && wrong.html.includes("No such code"),
        `/login/device, a wrong code: ${wrong.status}`,
      );
      const made = await fetch(BASE + "/login/device/code", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ client_id: "web-suite", scope: "repo" }),
      });
      const grant: unknown = await made.json();
      const code =
        typeof grant === "object" &&
        grant !== null &&
        "user_code" in grant &&
        typeof grant.user_code === "string"
          ? grant.user_code
          : "";
      expect(code !== "", `/login/device/code: ${made.status}`);
      const look = await b.post("/login/device", { action: "look", code });
      expect(
        look.status === 200 && look.html.includes("web-suite"),
        `/login/device, a code: ${look.status}`,
      );
      const w = await audit("/login/device", look.html);
      expect(w.length === 0, `/login/device with a code: ${w.join("\n    ")}`);
      const refused = await b.post("/login/device", {
        action: "approve",
        code,
        repositories: "selected",
        repos: "nobody/nothing",
      });
      expect(
        refused.html.includes("nobody/nothing") &&
          refused.html.includes("web-suite"),
        `/login/device, an approve for a repository not read: ${refused.status}`,
      );
      await b.post("/login/device", { action: "deny", code });
    },
  );

  await check(
    "settings: create a token, see it once, use it, revoke it; profile and tokens axe-clean",
    async () => {
      for (const path of [
        "/settings/profile",
        "/settings/tokens",
        "/settings/tokens?new=1",
        "/settings/tokens/ending",
        "/settings/blocked_users",
      ]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        const nav =
          r.html.split('aria-label="Your settings"')[1]?.split("</nav>")[0] ??
          "";
        expect(
          nav.includes(">Profile<") && nav.includes(">Tokens<"),
          `${path}: settings nav lacks Profile or Tokens`,
        );
        // Plans are off here (no PLANS), so nobody pays for anything: the page is called Usage.
        expect(
          !nav.includes(">Billing<") && nav.includes(">Usage<"),
          `${path}: Billing without plans configured, or no Usage`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      expect(
        (await b.get("/settings")).location === "/settings/profile",
        "/settings doesn't go to Profile",
      );
      const usage = await b.get("/settings/billing");
      expect(usage.status === 200, `/settings/billing: ${usage.status}`);
      // No limit until an administrator sets one; the rates are there either way.
      expect(
        shows(usage.html, "Cloud machines") &&
          shows(usage.html, "Nothing yet, no limit") &&
          shows(usage.html, "What an hour costs") &&
          shows(usage.html, "standard-1") &&
          shows(usage.html, "Nobody is charged by this.") &&
          !shows(usage.html, "CI minutes"),
        "/settings/billing without plans: the month's cloud machines, and no plan",
      );
      // The person's own limit: set, shown, refused in words when it isn't money, and removed.
      const limited = async (limit: string) => {
        const to = (
          await b.post("/settings/billing", { action: "machine-limit", limit })
        ).location;
        expect(to !== null, `a limit of "${limit}" doesn't redirect`);
        return (await b.get(to)).html;
      };
      expect(
        shows(await limited("12.50"), "Nothing yet, of $12.50"),
        "/settings/billing doesn't take a limit of $12.50",
      );
      const wrong = await limited("lots");
      expect(
        shows(wrong, "Nothing changed.") &&
          shows(wrong, "Nothing yet, of $12.50"),
        "/settings/billing doesn't say what a limit is, or changed it",
      );
      expect(
        shows(await limited(""), "Nothing yet, no limit"),
        "/settings/billing doesn't remove the limit",
      );
      const unclear = await audit("/settings/billing", usage.html);
      expect(
        unclear.length === 0,
        `/settings/billing: ${unclear.join("\n    ")}`,
      );
      const wasPlan = await b.get("/settings/plan?x=1");
      expect(
        wasPlan.status === 301 && wasPlan.location === "/settings/billing?x=1",
        `/settings/plan, where Billing was: ${wasPlan.status} ${wasPlan.location}`,
      );
      const asked = {
        action: "create",
        name: "e2e-reader",
        expires: "30",
        repositories: "selected",
        repos: "acceptance/atlas",
        "perm-contents": "read",
        "perm-metadata": "read",
      };
      // A session ada's full-access token opened is ada, and makes one; so does one she signed in to.
      const t = browser();
      await t.post("/signin", { name: "ada", token: adaClaimed.token });
      const byToken = await t.post("/settings/tokens", asked);
      expect(
        /id="new-token"/.test(byToken.html),
        "a session a token opened made no token",
      );
      const made = await browser(adaClaimed.session).post(
        "/settings/tokens",
        asked,
      );
      expect(
        made.status === 200,
        `create: ${made.status} ${made.location ?? ""}`,
      );
      const secret =
        /id="new-token"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*id="new-token"/.exec(
          made.html,
        );
      const tok = secret?.[1] ?? secret?.[2];
      expect(
        tok?.startsWith("github_pat_") === true,
        "the new token isn't shown",
      );
      const as = (path: string) =>
        fetch(`${BASE}${path}`, {
          headers: { authorization: `Bearer ${tok}` },
        });
      expect(
        (await as("/api/v3/repos/acceptance/atlas")).status === 200,
        "the token can't read atlas",
      );
      const list = await b.get("/settings/tokens");
      expect(
        list.html.includes("e2e-reader") && !list.html.includes(tok),
        "the token isn't listed, or its secret is shown again",
      );
      // Its row's first Revoke after its name: the row names it again (its Change… and Renew…).
      const id = /confirm=revoke&amp;id=([^"&]+)/.exec(
        list.html.slice(list.html.indexOf("e2e-reader")),
      )?.[1];
      expect(id !== undefined, "no Revoke for the token");
      const c = await b.get(`/settings/tokens?confirm=revoke&id=${id}`);
      expect(c.html.includes("Revoke “e2e-reader”"), "no confirmation");
      const gone = await b.post("/settings/tokens", { action: "revoke", id });
      expect(
        gone.status === 303 && gone.location!.includes("done="),
        `revoke: ${gone.status} ${gone.location}`,
      );
      expect(
        (await as("/api/v3/repos/acceptance/atlas")).status === 401,
        "the revoked token still works",
      );
      expect(
        />Revoked</.test((await b.get("/settings/tokens")).html),
        "not shown as revoked",
      );
    },
  );

  await check(
    "a full-access token: made on the Tokens page from a session signed in through the provider, shown once, makes an org's agent where a fine-grained one gets 403; it makes another, a fine-grained one doesn't; another site's form is refused",
    async () => {
      const me = browser(adaClaimed.session);
      const page = "/settings/tokens";
      const shown = (html: string): string =>
        /id="new-token"[^>]*value="([^"]+)"/.exec(html)?.[1] ?? "";
      const as = (token: string, path: string, body?: unknown) =>
        fetch(BASE + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const org = await as(adaClaimed.token, "/api/v3/admin/organizations", {
        login: "e2e-full",
      });
      expect(org.status === 201, `the org: ${org.status}`);
      const made = await me.post(page, {
        action: "create",
        access: "full",
        name: "e2e-full",
        expires: "7",
      });
      const full = shown(made.html);
      expect(
        made.status === 200 && full.startsWith("ghp_"),
        `no full-access token: ${made.status}`,
      );
      const narrow = shown(
        (
          await me.post(page, {
            action: "create",
            access: "fine-grained",
            name: "e2e-narrow",
            expires: "7",
            repositories: "all",
            "perm-contents": "write",
            "perm-administration": "write",
            "perm-metadata": "read",
          })
        ).html,
      );
      expect(narrow.startsWith("github_pat_"), "no fine-grained token");
      const agents = "/api/v3/orgs/e2e-full/agents";
      const refused = await as(narrow, agents, { name: "narrow-made" });
      expect(refused.status === 403, `fine-grained: ${refused.status}`);
      const agent = await as(full, agents, { name: "full-made" });
      expect(
        agent.status === 201,
        `full access: ${agent.status} ${await agent.text()}`,
      );
      // The full-access token is ada, so it makes another, at the API and on the page in a session it
      // signed in to; a fine-grained one makes none.
      const mint = "/api/v3/admin/users/ada/authorizations";
      const byFine = await as(narrow, mint, { note: "another" });
      expect(
        byFine.status === 403,
        `a fine-grained token made another: ${byFine.status}`,
      );
      const byFull = await as(full, mint, { note: "another" });
      expect(byFull.status === 201, `a full token made none: ${byFull.status}`);
      const byToken = browser();
      await byToken.post("/signin", { name: "ada", token: full });
      expect(byToken.cookie !== "", "the token didn't sign in");
      const again = await byToken.post(page, {
        action: "create",
        access: "full",
        name: "e2e-again",
        expires: "7",
      });
      expect(
        shown(again.html).startsWith("ghp_"),
        "a session a full-access token opened made no full-access token",
      );
      const crossed = await fetch(BASE + page, {
        method: "POST",
        headers: {
          cookie: me.cookie,
          origin: "https://elsewhere.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          action: "create",
          access: "full",
          name: "e2e-crossed",
          expires: "7",
        }),
        redirect: "manual",
      });
      expect(crossed.status === 403, `another site's form: ${crossed.status}`);
      const list = (await me.get(page)).html;
      expect(
        /e2e-full<\/span> <span[^>]*>Full access</.test(list) &&
          !/e2e-narrow<\/span> <span[^>]*>Full access</.test(list) &&
          !list.includes("e2e-crossed") &&
          !list.includes(full),
        "the list doesn't tell them apart, or shows what it shouldn't",
      );
      const v = await audit(
        `${page}?new=1`,
        (await me.get(`${page}?new=1`)).html,
      );
      expect(v.length === 0, v.join("\n    "));
      const id = /confirm=revoke&amp;id=([^"&]+)/.exec(
        list.split("e2e-full<")[1] ?? "",
      )?.[1];
      expect(id !== undefined, "no Revoke for the full-access token");
      await me.post(page, { action: "revoke", id });
      expect(
        (await as(full, "/api/v3/user")).status === 401,
        "the revoked full-access token still works",
      );
    },
  );

  await check(
    "agents: write: a fine-grained token from a signed-in session makes an org's agent inside itself, gives it a role, says whether it may start agents, replaces its token and revokes it; nothing wider, no person, no restore; revoking the token leaves its agent working and listed",
    async () => {
      const as = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const r = await fetch(BASE + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await r.text();
        const json: unknown =
          text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : {};
        return { status: r.status, body: { ...(Object(json) as object) } };
      };
      const is = (
        what: string,
        got: { status: number; body: unknown },
        status: number,
      ): void =>
        expect(
          got.status === status,
          `${what}: ${got.status}, not ${status}: ${JSON.stringify(got.body)}`,
        );
      const org = "e2e-enroll";
      const { token: full, session } = adaClaimed;
      is(
        "the org",
        await as(full, "POST", "/api/v3/admin/organizations", { login: org }),
        201,
      );
      for (const name of ["plans", "other"])
        is(
          name,
          await as(full, "POST", `/api/v3/orgs/${org}/repos`, {
            name,
            private: true,
          }),
          201,
        );
      is(
        "a person",
        await as(full, "POST", "/api/v3/admin/users", { login: "e2e-person" }),
        201,
      );
      const limits = {
        permissions: {
          contents: "write",
          issues: "write",
          pull_requests: "write",
          workflows: "write",
          metadata: "read",
          checks: "read",
          actions: "read",
        },
        repositories: [`${org}/plans`],
      };
      const asked = {
        name: "enroll",
        ...limits,
        organization: { login: org, permissions: { agents: "write" } },
        expires_at: null,
      };
      const tokens = "/api/v3/user/tokens";
      // Their full-access token is them, and what it makes ends when it does (`expires_at` left out).
      is(
        "made by a token",
        await as(full, "POST", tokens, {
          name: "enroll-by-token",
          ...limits,
          organization: { login: org, permissions: { agents: "write" } },
        }),
        201,
      );
      const made = await as(session, "POST", tokens, asked);
      is("made signed in", made, 201);
      const enroll = String(made.body["token"]);
      expect(made.body["expires_at"] === null, "it ends");

      const agents = `/api/v3/orgs/${org}/agents`;
      const works = { repositories: [`${org}/plans`] };
      const wider = await as(enroll, "POST", agents, {
        name: "worker",
        repositories: [`${org}/plans`, `${org}/other`],
      });
      is("more than the token has", wider, 422);
      is(
        "a role above the token's",
        await as(enroll, "POST", agents, {
          name: "worker",
          ...works,
          role: "admin",
        }),
        422,
      );
      const worker = await as(enroll, "POST", agents, {
        name: "worker",
        ...works,
      });
      is("the agent", worker, 201);
      const first = String(worker.body["token"]);

      const plans = `/api/v3/repos/${org}/plans`;
      const seat = `${plans}/collaborators/${org}%2Fworker`;
      // It was given plans as it was made: it reads it at once.
      is("by its role", await as(first, "GET", plans), 200);
      is("admin", await as(enroll, "PUT", seat, { permission: "admin" }), 403);
      is(
        "a role for a person",
        await as(enroll, "PUT", `${plans}/collaborators/e2e-person`, {
          permission: "pull",
        }),
        403,
      );
      is(
        "a role above the token's",
        await as(enroll, "PUT", seat, { permission: "maintain" }),
        403,
      );
      const role = await as(enroll, "PUT", seat, { permission: "push" });
      expect(role.status < 300, `the role: ${role.status}`);
      is("with it", await as(first, "GET", plans), 200);
      is(
        "where it has no role",
        await as(first, "GET", `/api/v3/repos/${org}/other`),
        404,
      );

      const at = `/api/v3/agents/${org}/worker`;
      const replaced = await as(enroll, "POST", `${at}/token`);
      is("replaced", replaced, 201);
      const second = String(replaced.body["token"]);
      is("the old token", await as(first, "GET", plans), 401);
      is("the new token", await as(second, "GET", plans), 200);

      // Its role, lower and higher: the agent's next request meets it.
      const regive = async (what: string, permission: string) => {
        const set = await as(enroll, "PUT", seat, { permission });
        expect(set.status < 300, `${what}: ${set.status}`);
      };
      const issue = (title: string) =>
        as(second, "POST", `${plans}/issues`, { title });
      const label = (name: string) =>
        as(second, "POST", `${plans}/labels`, { name, color: "ededed" });
      is("a label, as Write", await label("before"), 201);
      await regive("lowered", "pull");
      is("lowered, it makes no label", await label("lowered"), 403);
      is("and reads", await as(second, "GET", plans), 200);
      is("and opens an issue, as any reader does", await issue("read"), 201);
      await regive("raised", "push");
      is("raised, it makes one", await label("raised"), 201);
      // Whether it may start agents, and that the agent can't say so itself.
      const starts = `${at}/may_start`;
      is("its starts", await as(enroll, "GET", starts), 200);
      is(
        "set by the agent",
        await as(second, "PUT", starts, { may_start: true }),
        403,
      );
      is(
        "set by the token",
        await as(enroll, "PUT", starts, { may_start: false }),
        200,
      );

      // And git: the agent pushes with its token in a credential helper, which git empties when a
      // server answers 401. A role changed since its last push never costs it the token.
      const wt = join(tmp, "enroll");
      const held = join(tmp, "enroll-credentials");
      const stored = new URL(BASE);
      stored.username = "x-access-token";
      stored.password = second;
      writeFileSync(held, `${stored.href.replace(/\/$/, "")}\n`, {
        mode: 0o600,
      });
      await git(tmp, "init", "-q", "-b", "main", wt);
      // The empty helper first drops this machine's own.
      await git(wt, "config", "credential.helper", "");
      await git(
        wt,
        "config",
        "--add",
        "credential.helper",
        `store --file="${held}"`,
      );
      await git(wt, "remote", "add", "origin", `${BASE}/${org}/plans.git`);
      const push = async (title: string): Promise<string> => {
        await git(wt, "commit", "-q", "--allow-empty", "-m", title);
        let refused = "";
        try {
          await git(wt, "push", "-q", "origin", "main");
        } catch (e) {
          refused = String(e);
        }
        expect(
          readFileSync(held, "utf8").includes(second),
          `${title}: the helper lost the token: ${refused}`,
        );
        return refused;
      };
      const pushes = async (title: string): Promise<void> => {
        const refused = await push(title);
        expect(refused === "", `${title}: ${refused}`);
        const tip = await as(second, "GET", `${plans}/commits/main`);
        const head = await git(wt, "rev-parse", "HEAD");
        expect(tip.body["sha"] === head, `${title}: main isn't at ${head}`);
      };
      await pushes("first push");
      await regive("read", "pull");
      const refused = await push("pushed with a role that only reads");
      expect(
        refused.includes("403"),
        `with a role that only reads: ${refused === "" ? "it pushed" : refused}`,
      );
      await regive("write again", "push");
      await pushes("pushed once it writes again");

      // An agent with a role past the token's is out of its reach, whoever made it.
      is(
        "made by the owner",
        await as(full, "POST", agents, {
          name: "unlimited",
          repositories: "all",
        }),
        201,
      );
      const unlimited = `/api/v3/agents/${org}/unlimited`;
      is("not its token", await as(enroll, "POST", `${unlimited}/token`), 403);
      is("nor its end", await as(enroll, "POST", `${unlimited}/revoke`), 403);
      is(
        "nor what it starts",
        await as(enroll, "PUT", `${unlimited}/may_start`, { may_start: false }),
        403,
      );

      is("revoked", await as(enroll, "POST", `${at}/revoke`), 200);
      const out = await as(second, "GET", plans);
      is("it's out", out, 401);
      expect(
        String(out.body["message"]).startsWith("This agent was revoked at 20"),
        `it isn't told: ${JSON.stringify(out.body)}`,
      );
      const told = await push("pushed once it's revoked").catch(String);
      expect(
        told.includes("This agent was revoked at 20"),
        `git doesn't say it was revoked: ${told}`,
      );
      is("no new token", await as(enroll, "POST", `${at}/token`), 409);
      is("no restore", await as(enroll, "POST", `${at}/restore`), 403);
      const kept = await as(enroll, "POST", agents, {
        name: "kept",
        ...works,
      });
      is("another", kept, 201);

      const id = String(made.body["id"]);
      is("its end", await as(full, "DELETE", `${tokens}/${id}`), 204);
      is("ended", await as(enroll, "POST", agents, { name: "late" }), 401);
      is(
        "its agent goes on",
        await as(String(kept.body["token"]), "GET", "/api/v3/user"),
        200,
      );
      const listed = await as(full, "GET", `${tokens}/${id}/agents`);
      is("its agents", listed, 200);
      const logins = JSON.stringify(listed.body);
      expect(
        logins.includes(`"${org}/worker"`) &&
          logins.includes(`"${org}/kept"`) &&
          !logins.includes(`"${org}/unlimited"`),
        `its agents: ${logins}`,
      );

      // The same on Settings → Tokens, as its owner does it: read back before it's made, never
      // ending, and once it's revoked, the agents it made listed to revoke.
      const me = browser(session);
      const page = "/settings/tokens";
      const form = {
        action: "create",
        access: "fine-grained",
        name: "enroll-page",
        expires: "never",
        repositories: "selected",
        repos: `${org}/plans`,
        org,
        ...Object.fromEntries(
          Object.entries(limits.permissions).map(([k, v]) => [`perm-${k}`, v]),
        ),
      };
      const check = await me.post(page, form);
      expect(
        check.html.includes('id="check-h"') &&
          !check.html.includes('id="new-token"'),
        `not read back first: ${check.status}`,
      );
      let v = await audit(`${page} (check)`, check.html);
      expect(v.length === 0, v.join("\n    "));
      const shown = await me.post(page, { ...form, checked: "1" });
      const byPage =
        /id="new-token"[^>]*value="([^"]+)"/.exec(shown.html)?.[1] ?? "";
      expect(byPage.startsWith("github_pat_"), `no token: ${shown.status}`);
      const paged = await as(byPage, "POST", agents, {
        name: "paged",
        ...works,
      });
      is("made with the page's token", paged, 201);
      const row = (await me.get(page)).html.split(">enroll-page<")[1] ?? "";
      const pageId = /confirm=revoke&amp;id=([^"&]+)/.exec(row)?.[1] ?? "";
      const asks = `${page}?confirm=revoke&id=${pageId}`;
      const confirm = await me.get(asks);
      expect(
        /It made, or gave access to, 1 agent/.test(confirm.html) &&
          confirm.html.includes("/docs/using/access#if-a-token-leaks"),
        "revoking it doesn't say what it made, or what to look at",
      );
      v = await audit(asks, confirm.html);
      expect(v.length === 0, v.join("\n    "));
      const ended = await me.post(page, {
        action: "revoke",
        id: pageId,
        agents: "choose",
      });
      const list = await me.get(ended.location ?? "");
      const agentId = /name="agent" value="(\d+)"/.exec(list.html)?.[1] ?? "";
      expect(
        pathsAsText(list.html).includes(`${org}/paged`) && agentId !== "",
        `its agents aren't listed: ${ended.status} ${ended.location ?? ""}`,
      );
      v = await audit(ended.location ?? "", list.html);
      expect(v.length === 0, v.join("\n    "));
      const pagedToken = String(paged.body["token"]);
      is("left working", await as(pagedToken, "GET", "/api/v3/user"), 200);
      const cut = await me.post(page, {
        action: "revoke-agents",
        id: pageId,
        agent: agentId,
      });
      expect(
        (cut.location ?? "").includes("done=1+agent"),
        `revoking it: ${cut.status} ${cut.location ?? ""}`,
      );
      is("then revoked", await as(pagedToken, "GET", "/api/v3/user"), 401);
    },
  );

  await check(
    "a repository moves to an organization its person owns, from Settings' Danger zone; its old address leads there",
    async () => {
      await guild();
      const made = await b.post("/new", {
        owner: "ada",
        name: "moving",
        visibility: "private",
      });
      expect(
        made.status === 303 && made.location === "/ada/moving",
        `create ada/moving: ${made.status} ${made.location}`,
      );
      const S = "/ada/moving/settings";
      const pick = await b.get(`${S}?confirm=transfer`);
      expect(
        /<option value="guild"[^>]*>guild<\/option>/.test(pick.html) &&
          !pick.html.includes('<option value="ada"'),
        `guild isn't offered, or ada/moving's own owner is: ${pick.status} ${
          /<select id="move-to"[\s\S]*?<\/select>/.exec(pick.html)?.[0] ??
          "no picker"
        }`,
      );
      let v = await audit(`${S}?confirm=transfer`, pick.html);
      expect(v.length === 0, v.join("\n    "));
      const ask = await b.get(`${S}?confirm=transfer&to=guild`);
      expect(
        ask.html.includes("Transfer ada/moving to guild?") &&
          ask.html.includes("Transfer ada/moving</button>") &&
          /<strong[^>]*>Goes with it:<\/strong>/.test(ask.html) &&
          /Can reach it there at once:<\/strong>\s*guild(?:'|&#39;)s owners/.test(
            ask.html,
          ) &&
          // A new repository has nobody to lose and nothing to delete: those lines are left out.
          !ask.html.includes("Loses access:") &&
          !ask.html.includes("Deleted:"),
        `the confirmation doesn't name the act and what goes, or names what isn't there: ${ask.status} ${
          /<div class="confirm-body[\s\S]*?<\/ul>/.exec(ask.html)?.[0] ??
          ask.html.slice(0, 400)
        }`,
      );
      v = await audit(`${S}?confirm=transfer&to=guild`, ask.html);
      expect(v.length === 0, v.join("\n    "));
      const wrong = await b.post(S, {
        action: "transfer",
        to: "guild",
        verify: "moving",
      });
      expect(
        wrong.status === 303 &&
          wrong.location?.includes("to=guild&typed=moving#") === true,
        `a wrong name: ${wrong.status} ${wrong.location}`,
      );
      const moved = await b.post(S, {
        action: "transfer",
        to: "guild",
        verify: "ada/moving",
      });
      expect(
        moved.status === 303 &&
          moved.location?.startsWith("/guild/moving/settings?done=") === true,
        `the move: ${moved.status} ${moved.location}`,
      );
      const there = await b.get("/guild/moving");
      expect(there.status === 200, `guild/moving: ${there.status}`);
      const old = await b.get("/ada/moving");
      expect(
        old.status === 301 || old.status === 302 || old.status === 308
          ? old.location?.startsWith("/guild/moving") === true
          : false,
        `the old address: ${old.status} ${old.location}`,
      );
    },
  );

  // ada/e2e-new, made on the New repository form, which the access and key checks use too: made by
  // the first of them that runs.
  const newRepo: { made?: Awaited<ReturnType<typeof b.post>> } = {};
  const e2eNew = once(async () => {
    newRepo.made = await b.post("/new", {
      owner: "ada",
      name: "e2e-new",
      visibility: "private",
      description: "A new one",
    });
  });
  await check(
    "new repository: + menu → /new, create ada/e2e-new, land on it; a taken name is refused on the form; axe-clean",
    async () => {
      const home = await b.get("/");
      expect(
        home.html.includes('href="/new"'),
        "no New repository in the + menu",
      );
      const r = await b.get("/new");
      expect(
        r.status === 200 &&
          r.html.includes("Create a new repository") &&
          r.html.includes('<option value="ada"'),
        `/new: ${r.status}`,
      );
      const v = await audit("/new", r.html);
      expect(v.length === 0, `/new: ${v.join("\n    ")}`);
      await e2eNew();
      const made = must(newRepo.made, "the form's answer");
      expect(
        made.status === 303 && made.location === "/ada/e2e-new",
        `create: ${made.status} ${made.location ?? /Not yet\.[\s\S]{0,300}/.exec(made.html.replace(/<[^>]+>/g, " "))?.[0]}`,
      );
      expect(
        (await b.get("/ada/e2e-new")).status === 200,
        "the new repository's page doesn't open",
      );
      const again = await b.post("/new", {
        owner: "ada",
        name: "e2e-new",
        visibility: "public",
      });
      expect(
        again.status === 200 &&
          again.html.includes("be created") &&
          again.html.includes('value="e2e-new"'),
        `taken name: ${again.status} ${again.location ?? ""}`,
      );
      const bad = await b.post("/new", {
        owner: "ada",
        name: "no spaces",
        visibility: "private",
      });
      expect(
        bad.status === 200 && bad.html.includes("letters, digits"),
        `bad name: ${bad.status}`,
      );
    },
  );

  await check(
    "a project from GitHub: + menu → /new/import, refused beside the address, then made for an organization and followed on its own page; axe-clean",
    async () => {
      await guild();
      const home = await b.get("/");
      expect(
        home.html.includes('href="/new/import"'),
        "no Copy a project from GitHub in the + menu",
      );
      const form = await b.get("/new/import");
      expect(
        form.status === 200 && form.html.includes("Project on GitHub"),
        `/new/import: ${form.status}`,
      );
      const sent = {
        owner: "guild",
        name: "",
        visibility: "private",
        token: "",
      };
      const none = await b.post("/new/import", {
        ...sent,
        project: "https://github.com/tides/nowhere",
      });
      expect(
        none.status === 422 && none.html.includes("GitHub shows nobody"),
        `a project that isn't there: ${none.status}`,
      );
      const v = [
        ...(await audit("/new/import", form.html)),
        ...(await audit("/new/import refused", none.html)),
      ];
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post("/new/import", {
        ...sent,
        project: "https://github.com/tides/meter?tab=readme-ov-file",
      });
      expect(
        made.status === 303 && made.location === "/guild/meter/import",
        `bring tides/meter: ${made.status} ${made.location}`,
      );
      const copy = await b.get("/guild/meter/import");
      expect(
        copy.status === 200 &&
          copy.html.includes("https://github.com/tides/meter"),
        `its page: ${copy.status}`,
      );
    },
  );

  await check(
    "new repository from a template: chosen before the form or typed in it; its files arrive, and its page asks for them, tries again and starts empty; axe-clean",
    async () => {
      const auth = `Bearer ${ada.token}`;
      await api("POST", "/api/v3/user/repos", {
        auth,
        body: { name: "kit", private: true, auto_init: true },
      });
      await api("PATCH", "/api/v3/repos/ada/kit", {
        auth,
        body: { is_template: true },
      });
      const chosen = "/new?template_owner=ada&template_name=kit";
      const form = await b.get(chosen);
      expect(
        form.status === 200 &&
          form.html.includes('name="template" value="ada/kit"'),
        `${chosen}: ${form.status}`,
      );
      const v = await audit(chosen, form.html);
      expect(v.length === 0, `${chosen}: ${v.join("\n    ")}`);
      // A name nobody has: the form says so, and offers the viewer's own templates.
      // The owner's directory, which lists them, hears of a new one through the repository's own queue.
      await until(
        async () => {
          const { html } = await b.get(
            "/new?template_owner=ada&template_name=no-kit",
          );
          return {
            unknown: html.includes("no template ada/no-kit"),
            offered: html.includes('<option value="ada/kit"'),
          };
        },
        (says) => says.unknown && says.offered,
        "an unknown template is said, and ada/kit is offered",
      );
      const typed = { owner: "ada", name: "from-kit", template: "ada/kit" };
      // A private template's files in a public repository: asked about before it's made.
      const paused = await b.post("/new", { ...typed, visibility: "public" });
      expect(
        paused.status === 200 && paused.html.includes("Not created yet."),
        `a public copy of a private template: ${paused.status}`,
      );
      const made = await b.post("/new", { ...typed, visibility: "private" });
      expect(
        made.status === 303 && made.location === "/ada/from-kit",
        `from a template: ${made.status} ${made.location ?? ""}`,
      );
      const asks = "/-/read/starting?repo=ada%2Ffrom-kit";
      let state: unknown = "copying";
      for (let i = 0; i < 60 && state === "copying"; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 500));
        const r = await b.get(asks);
        expect(r.status === 200, `${asks}: ${r.status}`);
        state = (JSON.parse(r.html) as { state: unknown }).state;
      }
      expect(state === null, `the template's files: ${JSON.stringify(state)}`);
      expect(
        (await b.get("/ada/from-kit")).html.includes("README.md"),
        "the template's README isn't there",
      );
      // Once they've arrived, there's nothing to try again or give up on: either press leads back.
      for (const what of ["again", "empty"]) {
        const r = await b.post("/ada/from-kit/starting", { do: what });
        expect(
          r.status === 303 &&
            (r.location ?? "").startsWith("/ada/from-kit") &&
            !(r.location ?? "").startsWith("/ada/from-kit/starting"),
          `starting, ${what}: ${r.status} ${r.location ?? ""}`,
        );
      }
      expect(
        (await b.get("/ada/from-kit")).html.includes("README.md"),
        "starting empty took files that had arrived",
      );
    },
  );

  await check(
    "repository General: change visibility through the Danger zone's Confirm; acceptance's can't; axe-clean",
    async () => {
      await e2eNew();
      const page = "/ada/e2e-new/settings";
      const g = await b.get(page);
      expect(
        g.html.includes("This repository is private.") &&
          g.html.includes("confirm=visibility"),
        "no Change visibility row",
      );
      const c = await b.get(`${page}?confirm=visibility`);
      expect(c.html.includes("Make ada/e2e-new public?"), "no confirmation");
      const v = await audit(`${page}?confirm=visibility`, c.html);
      expect(v.length === 0, v.join("\n    "));
      const wrong = await b.post(page, {
        action: "visibility",
        public: "true",
        verify: "e2e-new",
      });
      expect(
        wrong.status === 303 &&
          wrong.location?.includes("confirm=visibility&typed=e2e-new#") ===
            true,
        `made public by a wrong name: ${wrong.status} ${wrong.location}`,
      );
      const r = await b.post(page, {
        action: "visibility",
        public: "true",
        verify: "ada/e2e-new",
      });
      // Pressed again on a page left open: it stays as it was meant to be.
      const again = await b.post(page, {
        action: "visibility",
        public: "true",
        verify: "ada/e2e-new",
      });
      expect(
        again.status === 303 &&
          again.location?.includes("was+already+public") === true,
        `made public twice: ${again.status} ${again.location}`,
      );
      expect(
        r.status === 303 && r.location!.includes("done="),
        `visibility: ${r.status} ${r.location}`,
      );
      expect(
        (await b.get(page)).html.includes("This repository is public."),
        "still private",
      );
      expect(
        !(await b.get("/acceptance/atlas/settings")).html.includes(
          "confirm=visibility",
        ),
        "acceptance's atlas offers a visibility change",
      );
      // About: description and default branch (repository admins).
      const about = await b.post(page, {
        action: "about",
        description: "Made by the web tests",
        default_branch: "",
      });
      expect(
        about.status === 303 && about.location!.includes("done="),
        `about: ${about.status} ${about.location}`,
      );
      expect(
        (await b.get(page)).html.includes('value="Made by the web tests"'),
        "the description wasn't saved",
      );
      const atlas = "/acceptance/atlas/settings";
      const main = await b.post(atlas, {
        action: "about",
        description: "",
        default_branch: "main",
      });
      expect(
        main.status === 303 && main.location!.includes("done="),
        `default branch main: ${main.status} ${main.location}`,
      );
      const nob = await b.post(atlas, {
        action: "about",
        description: "",
        default_branch: "no-such-branch",
      });
      expect(
        nob.status === 303 && nob.location!.includes("failed="),
        `a missing branch: ${nob.status} ${nob.location}`,
      );
    },
  );

  await check(
    "repository access: add an agent limited to refs and folders, change its role without lifting either, remove it through Confirm; axe-clean",
    async () => {
      await adaBot();
      await e2eNew();
      const page = "/ada/e2e-new/settings/access";
      const r = await b.get(`${page}?add=1`);
      expect(
        r.status === 200 && r.html.includes("Limit pushes to refs"),
        `${page}?add=1: ${r.status}`,
      );
      let v = await audit(`${page}?add=1`, r.html);
      expect(v.length === 0, v.join("\n    "));
      const add = await b.post(page, {
        action: "add",
        login: "ada/ada-bot",
        permission: "push",
        patterns: "refs/heads/bot/*",
        paths: "docs/",
      });
      expect(
        add.status === 303 && add.location!.includes("done="),
        `add: ${add.status} ${add.location ?? /Not yet\.[\s\S]{0,200}/.exec(add.html.replace(/<[^>]+>/g, " "))?.[0]}`,
      );
      const list = await b.get(page);
      const rowOf = (html: string) =>
        html
          .split('<li class="ac-row')
          .find((r) => r.includes(">ada/ada-bot<"))
          ?.split("</li>")[0] ?? "";
      // Its role is the heading its row is under.
      const roleOf = (html: string) =>
        /class="sheet-group-h"[^>]*>(\w+)/.exec(
          html
            .split('<section class="sheet-group"')
            .find((g) => rowOf(g) !== "") ?? "",
        )?.[1];
      const row = rowOf(list.html);
      expect(
        roleOf(list.html) === "Write" &&
          row.includes("Limited to") &&
          row.includes(">branches under bot/<") &&
          row.includes("refs/heads/bot/*") &&
          /changing only <code[^>]*>docs\/<\/code>/.test(row),
        `ada-bot isn't listed as Write, limited to branches under bot/: ${row
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 300)}`,
      );
      const edit = await b.get(`${page}?edit=ada%2Fada-bot`);
      expect(
        edit.html.includes("Change ada/ada-bot") &&
          edit.html.includes("refs/heads/bot/*</textarea>"),
        "no change form, or it lost the patterns",
      );
      // What the form shows is what saving sends: a new role keeps both limits, at the API too.
      const field = (name: string) =>
        new RegExp(`name="${name}"[^>]*>([^<]*)</textarea>`).exec(
          edit.html,
        )?.[1] ?? "";
      const was = {
        permission_was: "push",
        patterns_was: field("patterns"),
        paths_was: field("paths"),
      };
      expect(
        edit.html.includes('name="permission_was" value="push"'),
        "the change form doesn't say what it started from",
      );
      await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "maintain",
        patterns: field("patterns"),
        paths: field("paths"),
        ...was,
      });
      const after = (await b.get(page)).html;
      const kept = rowOf(after);
      expect(
        roleOf(after) === "Maintain" &&
          kept.includes(">branches under bot/<") &&
          /changing only <code[^>]*>docs\/<\/code>/.test(kept),
        "changing the role lifted a limit",
      );
      v = await audit(`${page}?edit=ada%2Fada-bot`, edit.html);
      expect(v.length === 0, v.join("\n    "));
      // A tab still open from before that: its own new role is refused, and comes back beside the one there is.
      const old = await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "pull",
        patterns: field("patterns"),
        paths: field("paths"),
        ...was,
      });
      expect(
        old.status === 409 &&
          old.html.includes("Maintain now") &&
          old.html.includes('name="permission_was" value="maintain"') &&
          /value="pull" checked/.test(old.html),
        `an old tab's change: ${old.status}`,
      );
      const ch = await b.post(page, {
        action: "change",
        login: "ada/ada-bot",
        permission: "pull",
        patterns: "",
        paths: "",
        ...was,
        permission_was: "maintain",
      });
      expect(ch.status === 303, `change: ${ch.status}`);
      expect(
        roleOf((await b.get(page)).html) === "Read",
        "the role didn't change to Read",
      );
      // The Access panel beside the files lists who is added directly.
      for (const at of ["/ada/e2e-new", "/ada/e2e-new/tree"]) {
        const side = await b.get(at);
        const panel =
          side.html.split('id="access-h"')[1]?.split("</section>")[0] ?? "";
        expect(
          />(ada\/)?ada-bot</.test(panel) && panel.includes("reader"),
          `${at}: the Access panel doesn't list ada-bot as a reader: ${panel
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .slice(0, 300)}`,
        );
      }
      const c = await b.get(`${page}?confirm=remove&login=ada%2Fada-bot`);
      expect(c.html.includes("Remove ada/ada-bot</button>"), "no confirmation");
      const rm = await b.post(page, { action: "remove", login: "ada/ada-bot" });
      expect(
        rm.status === 303 && rm.location!.includes("done="),
        `remove: ${rm.status} ${rm.location}`,
      );
      expect(rowOf((await b.get(page)).html) === "", "ada-bot is still listed");
      const bad = await b.post(page, {
        action: "add",
        login: "nobody-here",
        permission: "push",
        patterns: "",
        paths: "",
      });
      expect(
        bad.status === 200 && bad.html.includes("didn"),
        `unknown login: ${bad.status} ${bad.location ?? ""}`,
      );
    },
  );

  await check(
    "Computers says agents run on githost with a plan or key saved in Keys, a link away, and takes no key itself; axe-clean",
    async () => {
      const page = "/settings/runners";
      const me = browser(adaClaimed.session);
      const r = await me.get(page);
      expect(
        r.status === 200 &&
          /API key you save in <a href="\/settings\/keys#claude"/.test(r.html),
        `${page}: its words don't lead to Keys (${r.status})`,
      );
      expect(!r.html.includes('id="claude-key"'), "it still asks for a key");
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "keys: save one, let an agent use it, change where it goes, take it away and remove it; each refusal beside its field, a stale change saves nothing, a session on its person's own token gives, and no page ever has a key; axe-clean",
    async () => {
      await adaBot();
      await e2eNew();
      const list = "/ada/e2e-new/settings/keys";
      const secret = "made-up-" + randomBytes(12).toString("hex");
      const me = browser(adaClaimed.session);
      // Every answer is searched: a key is in what's sent, and never in what comes back.
      const clean = (what: string, r: Page): Page => {
        expect(
          !JSON.stringify(r).includes(secret),
          `${what} has the key in it`,
        );
        return r;
      };
      const get = async (path: string) => clean(path, await me.get(path));
      const post = async (path: string, fields: Record<string, string>) =>
        clean(
          `${path} ${fields["action"] ?? "save"}`,
          await me.post(path, fields),
        );
      const audited = async (path: string, html: string) => {
        const v = await audit(path, html);
        expect(v.length === 0, v.join("\n    "));
      };
      const text = (html: string) =>
        html
          .replace(/<[^>]+>/g, " ")
          .replaceAll("&#39;", "'")
          .replace(/\s+/g, " ");
      const empty = await get(list);
      expect(
        empty.status === 200 && empty.html.includes("No keys yet."),
        `${list}: ${empty.status}`,
      );
      await audited(list, empty.html);
      const form = {
        name: "TIDEWATER_KEY",
        about: "Checks the pins.",
        key: secret,
        hosts: "localhost",
        how: "bearer",
        header: "",
        use: "named",
        requests: "GET /v1/deliveries/**",
      };
      const bad = await post(`${list}/new`, form);
      expect(
        bad.status === 422 &&
          bad.html.includes('id="key-hosts-why"') &&
          bad.html.includes('value="TIDEWATER_KEY"') &&
          text(bad.html).includes("Paste the key again."),
        `a private address: ${bad.status}`,
      );
      await audited(`${list}/new`, bad.html);
      const saved = await post(`${list}/new`, {
        ...form,
        hosts: "api.tidewater.example",
      });
      expect(
        saved.status === 303 && saved.location!.includes("did=saved"),
        `save: ${saved.status} ${text(saved.html).slice(0, 300)}`,
      );
      const page = saved.location!.split("?")[0]!;
      const taken = await post(`${list}/new`, {
        ...form,
        hosts: "api.tidewater.example",
      });
      expect(
        taken.status === 422 &&
          taken.html.includes('id="key-name-why"') &&
          taken.html.includes(`href="${page}"`),
        `a name that's taken: ${taken.status}`,
      );

      await api(
        "PUT",
        "/api/v3/repos/ada/e2e-new/collaborators/ada%2Fada-bot",
        {
          auth: `Bearer ${adaClaimed.token}`,
          body: { permission: "push" },
        },
      );
      const giving = await get(`${page}?give=1`);
      expect(
        /<input id="key-agent" name="to"/.test(giving.html) &&
          (
            await me.get(
              "/-/read/agents?repo=ada%2Fe2e-new&readers=1&text=ada-b",
            )
          ).html.includes('"ada/ada-bot"'),
        "the form doesn't offer ada-bot",
      );
      await audited(`${page}?give=1`, giving.html);
      expect(
        /<input id="key-agent" [^>]*value="ada\/ada-bot"/.test(
          (await get(`${page}?give=1&to=ada%2Fada-bot`)).html,
        ),
        "Give it opened for ada-bot doesn't choose her",
      );
      // Who can tell her what to do, on press, with the form as it was: ada, and her tokens to end.
      const reachAt = `${page}?give=1&to=ada%2Fada-bot&until=2031-01-02&reach=1`;
      const reach = await get(reachAt);
      expect(
        text(reach.html).includes("Who can have ada/ada-bot use this key") &&
          /href="\/settings\/tokens\?confirm=revoke&(?:amp;)?id=[^"]+#revoke"/.test(
            reach.html,
          ) &&
          reach.html.includes('value="2031-01-02"'),
        `who can have her use it: ${reach.status}`,
      );
      await audited(reachAt, reach.html);
      // Opened from an agent's page: Save a key says who it's for, and the save opens that key's Give it
      // with the agent filled in. Saving alone gives it to nobody.
      const forBot = await get(`${list}/new?agent=ada%2Fada-bot`);
      expect(
        forBot.html.includes('name="for" value="ada/ada-bot"') &&
          text(forBot.html).includes("whether ada/ada-bot may use it"),
        "Save a key from an agent's page doesn't name the agent",
      );
      const savedFor = await post(`${list}/new`, {
        ...form,
        name: "TIDEWATER_KEY_2",
        hosts: "api.tidewater.example",
        for: "ada/ada-bot",
      });
      const forTo = new URL(savedFor.location ?? "/", "http://x").searchParams;
      expect(
        savedFor.status === 303 &&
          forTo.get("give") === "1" &&
          forTo.get("to") === "ada/ada-bot",
        `save for an agent: ${savedFor.status} ${String(savedFor.location)}`,
      );
      const forGone = await post((savedFor.location ?? "").split("?")[0]!, {
        action: "remove",
      });
      expect(
        forGone.status === 303,
        `removing TIDEWATER_KEY_2: ${forGone.status}`,
      );
      // A session her full-access token opened may give, as she may herself (keys-store/12's rule).
      const token = browser();
      await token.post("/signin", { name: "ada", token: adaClaimed.token });
      const tokens = clean("a token's page", await token.get(page));
      expect(tokens.html.includes("give=1"), `with a token: ${tokens.status}`);
      // An agent may save a key on its own token (keys-store/27): keeper administers atlas. The answer never
      // holds the value, the key is the agent's own (savedByKind), and it can remove it again.
      const asKeeper = {
        authorization: `Bearer ${keeper.token}`,
        "content-type": "application/json",
      };
      const keyByAgent = `${BASE}/api/repos/acceptance/atlas/keys/E2E_AGENT_KEY`;
      const agentValue = "made-up-" + randomBytes(12).toString("hex");
      const agentSave = await fetch(keyByAgent, {
        method: "PUT",
        headers: asKeeper,
        body: JSON.stringify({
          value: agentValue,
          where: {
            hosts: ["api.example.com"],
            headers: [{ header: "authorization", how: "bearer" }],
            calls: null,
          },
        }),
      });
      const agentSaid = await agentSave.text();
      expect(
        agentSave.status === 201 &&
          agentSaid.includes('"savedByKind":"agent"') &&
          !agentSaid.includes(agentValue),
        `an agent saving a key: ${agentSave.status} ${agentSaid.slice(0, 200)}`,
      );
      // An agent's key goes only below the agent: never to workflows, even from a person who may give them
      // keys (422 agent-saved; an agent can't give workflows a key at all), not to itself, not to an agent
      // with access here that isn't below it (422 not-below, each), and nobody else gives it to an agent, a
      // person included (403 not-saver).
      const agentGives = async (
        path: string,
        auth: string,
      ): Promise<{ status: number; type: string }> => {
        const r = await fetch(keyByAgent + path, {
          method: "PUT",
          headers: { authorization: auth, "content-type": "application/json" },
          body: "{}",
        });
        const said = await r.text();
        return {
          status: r.status,
          type: /"type":"([a-z-]+)"/.exec(said)?.[1] ?? said.slice(0, 80),
        };
      };
      const toWorkflows = await agentGives(
        "/workflows",
        `Bearer ${adaClaimed.token}`,
      );
      expect(
        toWorkflows.status === 422 && toWorkflows.type === "agent-saved",
        `an agent's key given to workflows: ${toWorkflows.status} ${toWorkflows.type}`,
      );
      const toOther = await agentGives(
        `/agents/${encodeURIComponent(AGENT_LOGIN("keeper"))}`,
        asKeeper.authorization,
      );
      expect(
        toOther.status === 422 && toOther.type === "not-below",
        `an agent giving its key to itself: ${toOther.status} ${toOther.type}`,
      );
      // ada-bot isn't below keeper; with access to atlas the Tenant lets it hold a key here, so the answer
      // is the saver's rule itself. Its owner grants it, and takes it back after.
      const botOnAtlas = `/api/v3/repos/acceptance/atlas/collaborators/${encodeURIComponent("ada/ada-bot")}`;
      const granted = await fetch(BASE + botOnAtlas, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${adaClaimed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ permission: "push" }),
      });
      await granted.body?.cancel();
      expect(
        granted.status === 204,
        `ada-bot given access to atlas: ${granted.status}`,
      );
      const toOtherAgent = await agentGives(
        `/agents/${encodeURIComponent("ada/ada-bot")}`,
        asKeeper.authorization,
      );
      const ungranted = await fetch(BASE + botOnAtlas, {
        method: "DELETE",
        headers: { authorization: `Bearer ${adaClaimed.token}` },
      });
      await ungranted.body?.cancel();
      expect(
        toOtherAgent.status === 422 && toOtherAgent.type === "not-below",
        `an agent's key given to an agent not below it: ${toOtherAgent.status} ${toOtherAgent.type}`,
      );
      const byPerson = await agentGives(
        `/agents/${encodeURIComponent("ada/ada-bot")}`,
        `Bearer ${adaClaimed.token}`,
      );
      expect(
        byPerson.status === 403 && byPerson.type === "not-saver",
        `a person giving an agent's key: ${byPerson.status} ${byPerson.type}`,
      );
      const unsaved = await fetch(keyByAgent, {
        method: "DELETE",
        headers: asKeeper,
      });
      await unsaved.body?.cancel();
      expect(
        unsaved.status === 204,
        `the agent removing the key it saved: ${unsaved.status}`,
      );
      const give = { action: "give", to: "ada/ada-bot", until: "" };
      const gave = clean("a token's give", await token.post(page, give));
      expect(
        gave.status === 303 && gave.location!.includes("did=gave"),
        `give: ${gave.status} ${text(gave.html).slice(0, 300)}`,
      );
      const one = await get(gave.location!);
      expect(
        text(one.html).includes("Given by you") &&
          one.html.includes(">ada/ada-bot<"),
        "the key's page doesn't say who may use it",
      );
      // Nothing has used it: said on its page, beside the agent, and in the list; asking for the
      // record loads nothing.
      expect(
        text(one.html).includes("Nothing has used it yet") &&
          text(one.html).includes("Hasn't used it since getting it"),
        "the key's page doesn't say nothing has used it, and since when",
      );
      const record = await get(`${page}?uses=1`);
      expect(
        record.status === 200 &&
          text(record.html).includes("Nothing has used it yet"),
        `the record of a key nothing used: ${record.status}`,
      );
      expect(
        text((await get(list)).html).includes("Never used"),
        "the list doesn't say the key was never used",
      );

      // The repository's workflows are one of a key's users, never chosen for the person: unticked
      // on the save page, first on the key's page and saying exactly how far it reaches, given and
      // taken away through a confirmation.
      const saveForm = await get(`${list}/new`);
      expect(
        saveForm.html.includes('name="workflows"') &&
          !/name="workflows"[^>]*\bchecked\b/.test(saveForm.html),
        "the save page doesn't offer workflows, or ticks them",
      );
      expect(
        text(one.html).includes("Workflows in this repository") &&
          text(one.html).includes("A fork's pull request can't use it") &&
          one.html.includes("confirm=workflows"),
        "the key's page doesn't offer its workflows",
      );
      const wfAsk = `${page}?confirm=workflows`;
      const wfAsking = await get(wfAsk);
      expect(
        wfAsking.status === 200 &&
          text(wfAsking.html).includes(
            "Let workflows in ada/e2e-new use TIDEWATER_KEY?",
          ) &&
          // What it means for people, counted exactly and linked to who they are.
          /Anyone who can push to ada\/e2e-new can write a workflow that uses it: \d+ (person|people)( and \d+ agents?)? today\./.test(
            text(wfAsking.html),
          ) &&
          wfAsking.html.includes('href="/ada/e2e-new/settings/access"'),
        `confirming workflows: ${wfAsking.status}`,
      );
      await audited(wfAsk, wfAsking.html);
      const wfGave = await post(page, {
        action: "workflows",
        was: "TIDEWATER_KEY",
      });
      expect(
        wfGave.status === 303 &&
          wfGave.location!.includes("did=gave-workflows"),
        `giving workflows: ${wfGave.status} ${text(wfGave.html).slice(0, 300)}`,
      );
      const wfOne = await get(wfGave.location!);
      expect(
        text(wfOne.html).includes("Workflows in ada/e2e-new may use it") &&
          wfOne.html.includes("confirm=take-workflows") &&
          / Workflows\b/.test(text((await get(list)).html)),
        "the key's page or the list doesn't say workflows may use it",
      );
      const wfTook = await post(page, {
        action: "take-workflows",
        was: "TIDEWATER_KEY",
      });
      expect(
        wfTook.status === 303 &&
          wfTook.location!.includes("did=took-workflows") &&
          /You took it away/.test(text((await get(page)).html)),
        `taking from workflows: ${wfTook.status}`,
      );

      // An agent asks for a key it lacks, at a host that isn't the service's own: the list shows the
      // ask, and its page fills in the service's host and says so first, naming both; declining it is
      // one press.
      const asker = await principal(adaClaimed.session, {
        kind: "agent",
        name: "ada-asker",
        ownerToken: ada.token,
      });
      await api(
        "PUT",
        `/api/v3/repos/ada/e2e-new/collaborators/${encodeURIComponent(asker.name)}`,
        { auth: `Bearer ${adaClaimed.token}`, body: { permission: "push" } },
      );
      const asked = await api<{ id: number }>(
        "POST",
        "/api/repos/ada/e2e-new/keys/asks",
        {
          auth: `Bearer ${asker.token}`,
          body: {
            name: "CLOUDFLARE_API_TOKEN",
            where: {
              hosts: ["api.cloudflare.com.example.net"],
              headers: [{ header: "authorization", how: "bearer" }],
              calls: null,
            },
            why: "To purge the cache after a deploy.",
          },
        },
      );
      const withAsk = await get(list);
      expect(
        text(withAsk.html).includes("asks for CLOUDFLARE_API_TOKEN") &&
          text(withAsk.html).includes("To purge the cache after a deploy.") &&
          text(withAsk.html).includes("Not Cloudflare's address"),
        "the list doesn't show the ask, or that its host isn't Cloudflare's",
      );
      const askPage = `${list}/asks/${String(asked.id)}`;
      const answering = await get(askPage);
      expect(
        answering.status === 200 &&
          /asks to use the key at api\.cloudflare\.com\.example\.net ?; this key is for api\.cloudflare\.com\b/.test(
            text(answering.html),
          ) &&
          /id="key-hosts"[^>]*(value="api\.cloudflare\.com"|>api\.cloudflare\.com<)/.test(
            answering.html,
          ),
        `the answer page doesn't fill in the service's host first: ${answering.status}`,
      );
      // It named no requests, so nothing is chosen for the person: neither "only these" nor "any".
      expect(
        !/name="use"[^>]*\bchecked\b/.test(answering.html),
        "the answer page chose what the key may be used for",
      );
      const unchosen = await post(askPage, {
        action: "answer",
        key: "example-cloudflare-key-1",
        hosts: "api.cloudflare.com",
        how: "bearer",
      });
      expect(
        unchosen.status === 422 &&
          text(unchosen.html).includes(
            "Choose what it may be used for there",
          ) &&
          !unchosen.html.includes("example-cloudflare-key-1"),
        `answering without choosing: ${unchosen.status}`,
      );
      await audited(askPage, answering.html);
      // A name githost doesn't know: the addresses it asked for are said, and the box is left for its person to type in.
      // The requests and how it's sent are said in sentences, with their fields folded under them.
      const unknown = await api<{ id: number }>(
        "POST",
        "/api/repos/ada/e2e-new/keys/asks",
        {
          auth: `Bearer ${asker.token}`,
          body: {
            name: "TIDE_TABLES_KEY",
            where: {
              hosts: ["api.tides.example"],
              headers: [{ header: "x-api-key", how: "bare" }],
              calls: [{ name: "read", method: "GET", path: "/v1/tides/**" }],
            },
            why: "To read the tide tables.",
          },
        },
      );
      const unknownPage = `${list}/asks/${String(unknown.id)}`;
      const typing = await get(unknownPage);
      expect(
        typing.status === 200 &&
          text(typing.html).includes("asked for api.tides.example") &&
          text(typing.html).includes(
            "asked to make only this request to the service, and githost refuses any other: GET /v1/tides/**",
          ) &&
          !/id="key-hosts"[^>]*value="[^"]/.test(typing.html) &&
          />GET \/v1\/tides\/\*\*</.test(typing.html) &&
          !/<details class="key-more ka-fold[^>]*\bopen\b/.test(typing.html),
        `an ask for a name githost doesn't know: ${typing.status}`,
      );
      await audited(unknownPage, typing.html);
      // Declined, the ask's own page says who said no and why, for its agent and for anyone else told of it.
      const saying = await get(`${unknownPage}?no=1`);
      await audited(`${unknownPage}?no=1`, saying.html);
      const no = await post(unknownPage, {
        action: "decline",
        because: "The harbor page has them already.",
      });
      expect(
        no.status === 303 && no.location === unknownPage,
        `decline: ${no.status} ${no.location ?? ""}`,
      );
      const declined = await get(unknownPage);
      expect(
        declined.status === 200 &&
          text(declined.html).includes("You said no.") &&
          text(declined.html).includes("The harbor page has them already.") &&
          !declined.html.includes('id="key-key"'),
        `a declined ask: ${declined.status}`,
      );
      await audited(unknownPage, declined.html);
      await post(askPage, { action: "decline" });
      const absent = await get(`${list}/asks/999999`);
      expect(
        absent.status === 303 &&
          (absent.location ?? "").includes("did=ask-gone") &&
          text((await get(absent.location ?? list)).html).includes(
            "That ask isn't here anymore.",
          ),
        `an ask that isn't there: ${absent.status}`,
      );
      // The same agent asks its person, for a key to have wherever it works: on their own Keys list, answered there,
      // and still there to read once it's over.
      const mine = "/settings/keys";
      const hers = await api<{ id: number }>("POST", "/api/keys/asks", {
        auth: `Bearer ${asker.token}`,
        body: {
          name: "MOON_KEY",
          where: {
            hosts: ["api.moon.example"],
            headers: [{ header: "authorization", how: "bearer" }],
            calls: [{ name: "read", method: "GET", path: "/v1/moon" }],
          },
          why: "To put the moon on the harbor page.",
        },
      });
      const herList = await get(mine);
      expect(
        text(herList.html).includes("asks for MOON_KEY"),
        `${mine} doesn't show the ask: ${herList.status}`,
      );
      await audited(mine, herList.html);
      const herAsk = `${mine}/asks/${String(hers.id)}`;
      const herPage = await get(herAsk);
      expect(
        herPage.status === 200 &&
          text(herPage.html).includes("asked for api.moon.example") &&
          text(herPage.html).includes("can use the key until you take it away"),
        `${herAsk}: ${herPage.status}`,
      );
      await audited(herAsk, herPage.html);
      const answered = {
        action: "answer",
        key: secret,
        hosts: "api.moon.example",
        how: "bearer",
        use: "named",
        requests: "GET https://api.moon.example/v1/moon",
      };
      const unpasted = await post(herAsk, { ...answered, key: "" });
      expect(
        unpasted.status === 422 && unpasted.html.includes('id="key-key-why"'),
        `answering without the key: ${unpasted.status}`,
      );
      // The second press finds it answered, and sends nothing.
      for (const time of ["first", "second"]) {
        const gave = await post(herAsk, answered);
        expect(
          gave.status === 303 && gave.location === herAsk,
          `answering the ${time} time: ${gave.status} ${text(gave.html).slice(0, 300)}`,
        );
      }
      const over = await get(herAsk);
      expect(
        over.status === 200 &&
          /You let \S+ use the key\./.test(text(over.html)),
        `an answered ask: ${over.status}`,
      );
      await audited(herAsk, over.html);
      // Saved for nobody, with a last day and a no to agents below: both go along to the form that gives it, and the
      // page says so (githost#388). An agent typed by name is found, and one that isn't hers is refused.
      const limited = {
        name: "LIMITED_KEY",
        about: "",
        key: secret,
        hosts: "api.tidewater.example",
        how: "bearer",
        use: "named",
        requests: "GET /v1/deliveries/**",
        until: "2031-01-02",
      };
      const notHers = await post(`${mine}/new`, {
        ...limited,
        to: AGENT_LOGIN("keeper"),
      });
      expect(
        notHers.status === 422 &&
          text(notHers.html).includes("doesn't answer to you"),
        `a key for somebody else's agent: ${notHers.status} ${text(notHers.html).slice(0, 300)}`,
      );
      // Typed without its owner, and nobody's: the form again, with the reason and what was typed.
      const unknownTo = await post(`${mine}/new`, { ...limited, to: "nobody" });
      expect(
        unknownTo.status === 422 &&
          text(unknownTo.html).includes(
            "There's no agent called ada/nobody.",
          ) &&
          /id="key-to"[^>]*value="nobody"/.test(unknownTo.html) &&
          unknownTo.html.includes('value="LIMITED_KEY"'),
        `a key for an agent that isn't there: ${unknownTo.status} ${text(unknownTo.html).slice(0, 300)}`,
      );
      const forNobody = await post(`${mine}/new`, limited);
      const landed = await get(forNobody.location ?? mine);
      expect(
        forNobody.status === 303 &&
          text(landed.html).includes(
            "its last day, January 2, 2031, and that agents below may not use it",
          ),
        `a key saved for nobody: ${forNobody.status} ${String(forNobody.location)}`,
      );
      const giveHref = /href="([^"]*[?]give=1&[^"]*)"/
        .exec(landed.html)?.[1]
        ?.replaceAll(/&(?:amp|#38);/g, "&");
      const starts = await get(giveHref ?? mine);
      expect(
        /name="until"[^>]*value="2031-01-02"/.test(starts.html) &&
          /<input[^>]*name="pass"(?![^>]* checked)[^>]*>/.test(starts.html),
        `the form that gives it starts without what was chosen: ${String(giveHref)}`,
      );
      await audited(giveHref ?? mine, starts.html);
      const limitedAt = (forNobody.location ?? "").split("?")[0]!;
      const giveNobody = await post(limitedAt, {
        action: "give",
        was: "LIMITED_KEY",
        give: "1",
        to: "nobody",
        until: "2031-01-02",
      });
      expect(
        giveNobody.status === 422 &&
          text(giveNobody.html).includes(
            "There's no agent called ada/nobody.",
          ) &&
          /id="key-agent"[^>]*value="nobody"/.test(giveNobody.html),
        `giving it to an agent that isn't there: ${giveNobody.status} ${text(giveNobody.html).slice(0, 300)}`,
      );
      const removedIt = await post(limitedAt, { action: "remove" });
      expect(removedIt.status === 303, `removing it: ${removedIt.status}`);
      const byName = await post(`${mine}/new`, { ...limited, to: "ada-bot" });
      const hasIt = await get(byName.location ?? mine);
      expect(
        byName.status === 303 &&
          text(hasIt.html).includes("Until January 2, 2031") &&
          text(hasIt.html).includes("May not pass it on"),
        `a key for an agent typed by name: ${byName.status} ${text(byName.html).slice(0, 300)}`,
      );
      await post((byName.location ?? "").split("?")[0]!, { action: "remove" });
      await audited(page, one.html);

      // Someone who can open the repository but not manage it: told so, and shown nothing of its
      // keys. A stranger signs in first, as for any of its settings. The General check made it
      // public; run without that check, it's made public here.
      const general = "/ada/e2e-new/settings";
      if (!(await b.get(general)).html.includes("This repository is public."))
        await b.post(general, {
          action: "visibility",
          public: "true",
          verify: "ada/e2e-new",
        });
      const out = browser();
      await out.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      for (const r of [
        await out.get(list),
        await out.get(page),
        await out.get(`${list}/new`),
        await out.post(page, { action: "remove" }),
      ])
        expect(
          r.status === 403 && !/TIDEWATER|tidewater/.test(r.html),
          `an outsider at the keys: ${r.status}`,
        );
      expect(
        (await browser().get(page)).location?.startsWith("/signin") === true,
        "a stranger isn't asked to sign in",
      );

      // Its mirror, with none yet: the form to set one up, offering only keys given to the mirror; with
      // none given, it says where to give one. The key's page gives it, and the list says so. An outsider
      // is told the mirror isn't theirs.
      const mirrorAt = "/ada/e2e-new/settings/mirror";
      const ungiven = await get(mirrorAt);
      expect(
        ungiven.status === 200 &&
          text(ungiven.html).includes("A key that may push there") &&
          !ungiven.html.includes('<option value="TIDEWATER_KEY"'),
        `${mirrorAt} with no key given to it: ${ungiven.status}`,
      );
      const toMirror = await post(page, {
        action: "mirror",
        was: "TIDEWATER_KEY",
      });
      expect(
        toMirror.status === 303 &&
          (toMirror.location ?? "").includes("did=gave-mirror"),
        `giving the mirror a key: ${toMirror.status} ${text(toMirror.html).slice(0, 300)}`,
      );
      const noMirror = await get(mirrorAt);
      expect(
        noMirror.status === 200 &&
          noMirror.html.includes('name="remote"') &&
          noMirror.html.includes('<option value="TIDEWATER_KEY"'),
        `${mirrorAt}: ${noMirror.status}`,
      );
      await audited(mirrorAt, noMirror.html);
      expect(
        (await out.get(mirrorAt)).status === 403,
        "an outsider at the mirror",
      );

      const version = (html: string) =>
        /name="version" value="(\d+)"/.exec(html)?.[1] ?? "";
      const changing = await get(`${page}?edit=where`);
      await audited(`${page}?edit=where`, changing.html);
      const change = {
        ...form,
        action: "where",
        key: "",
        version: version(changing.html),
        hosts: "api.tidewater.example\nupload.tidewater.example",
      };
      const needed = await post(page, change);
      expect(
        needed.status === 422 && needed.html.includes('id="key-key-why"'),
        `another address without the key: ${needed.status}`,
      );
      const moved = await post(page, { ...change, key: secret });
      expect(
        moved.status === 303 && moved.location!.includes("did=moved"),
        `another address with it: ${moved.status} ${text(moved.html).slice(0, 300)}`,
      );
      // The saved key is sealed to its addresses, so one fewer needs it too, and the words fit that.
      const after = await get(`${page}?edit=where`);
      const fewer = await post(page, {
        ...change,
        version: version(after.html),
        hosts: "upload.tidewater.example",
      });
      expect(
        fewer.status === 422 &&
          text(fewer.html).includes("This change needs it."),
        `an address taken out without the key: ${fewer.status}`,
      );
      const stale = await post(page, {
        ...change,
        hosts: "api.tidewater.example",
      });
      expect(
        stale.status === 409 &&
          text(stale.html).includes("Nothing of yours was saved") &&
          stale.html.includes("upload.tidewater.example"),
        `a change from before that one: ${stale.status}`,
      );

      const id = /confirm=take&(?:amp;|#38;)?agent=(\d+)/.exec(one.html)?.[1];
      expect(id !== undefined, "no way to take it away");
      const took = await post(page, { action: "take", agent: id });
      expect(took.status === 303, `take away: ${took.status}`);
      // Said as what happened, not as if nobody ever had it: whose use, who took it, when.
      const tookPage = text((await get(page)).html);
      expect(
        tookPage.includes("You took it from ada/ada-bot"),
        `ada-bot still has it, or the page doesn't say it was taken away: ${tookPage.slice(tookPage.indexOf("Who may use it"), tookPage.indexOf("Who may use it") + 400)}`,
      );
      const gone = await post(page, { action: "remove" });
      expect(
        gone.status === 303 && gone.location!.includes("did=removed"),
        `remove: ${gone.status}`,
      );
      expect(
        gone.location!.includes("worksat=upload.tidewater.example"),
        `the list isn't told where the removed key still works: ${gone.location}`,
      );
      expect(
        (await get(page)).status === 303,
        "a removed key's page doesn't go back to the list",
      );
      await api(
        "DELETE",
        "/api/v3/repos/ada/e2e-new/collaborators/ada%2Fada-bot",
        { auth: `Bearer ${adaClaimed.token}` },
      );
    },
  );

  await check(
    "an org, as on GitHub (owners): Settings' Member privileges sets base permissions; People invites, makes owner, removes via Confirm; Teams makes a team, whose page adds a member and a repository and deletes it; axe-clean",
    async () => {
      await guild();
      const page = "/orgs/guild/settings";
      const privileges = `${page}/member-privileges`;
      const peoplePage = "/orgs/guild/people";
      expect(
        (await b.get("/guild")).html.includes(`href="${page}"`),
        "no Settings tab for guild's owner",
      );
      const ob = browser();
      await ob.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      expect(
        !(await ob.get("/guild")).html.includes(`href="${page}"`),
        "an outsider sees guild's Settings tab",
      );
      for (const path of [page, privileges])
        expect(
          (await ob.get(path)).status === 404,
          `an outsider opens ${path}`,
        );
      const r = await b.get(privileges);
      expect(
        r.status === 200 && r.html.includes("Base permissions"),
        `${privileges}: ${r.status}`,
      );
      let v = await audit(privileges, r.html);
      expect(v.length === 0, v.join("\n    "));
      const general = await b.get(page);
      expect(
        general.status === 200 && general.html.includes('id="org-description"'),
        `${page}: ${general.status}`,
      );
      v = await audit(page, general.html);
      expect(v.length === 0, v.join("\n    "));
      const ok = (x: Page, what: string) =>
        expect(
          x.status === 303 && x.location!.includes("done="),
          `${what}: ${x.status} ${x.location}`,
        );
      const blocked = `${page}/blocked_users`;
      ok(await b.post(blocked, { action: "block", login: "hale" }), "a block");
      const list = await b.get(blocked);
      const listed = /name="id" value="(\d+)"/.exec(list.html)?.[1] ?? "";
      expect(listed !== "", `${blocked}: hale isn't listed`);
      v = await audit(blocked, list.html);
      expect(v.length === 0, v.join("\n    "));
      ok(
        await b.post(blocked, {
          action: "unblock",
          id: listed,
          login: "hale",
        }),
        "an unblock",
      );
      ok(await b.post(privileges, { role: "read" }), "base permissions");
      expect(
        /<option value="read" selected/.test((await b.get(privileges)).html),
        "the base permissions aren't read",
      );
      const inv = await b.post(peoplePage, {
        action: "member",
        login: "hale",
        role: "member",
      });
      ok(inv, "invite hale");
      expect(
        decodeURIComponent(inv.location!).includes("invited"),
        `hale isn't invited: ${inv.location}`,
      );
      // Only a person joins an organization: hale accepts with their own token.
      await joinOrg("guild", hale);
      ok(
        await b.post(peoplePage, {
          action: "member",
          login: "hale",
          role: "owner",
        }),
        "make hale an owner",
      );
      const members = async () =>
        (await b.get(peoplePage)).html
          .split('id="people-h"')[1]
          ?.split('id="invite-h"')[0] ?? "";
      const row =
        (await members()).split("<li").find((l) => l.includes(">hale<")) ?? "";
      expect(
        row.includes(">Owner<") && row.includes("Make member"),
        "hale isn't listed as an owner",
      );
      const asking = await b.get(
        `${peoplePage}?confirm=remove-member&login=hale`,
      );
      expect(asking.html.includes("Remove hale</button>"), "no confirmation");
      v = await audit(peoplePage, asking.html);
      expect(v.length === 0, v.join("\n    "));
      ok(
        await b.post(peoplePage, { action: "remove-member", login: "hale" }),
        "remove hale",
      );
      expect(!(await members()).includes(">hale<"), "hale is still a member");
      const t = await b.post("/orgs/guild/teams", { name: "reviewers" });
      ok(t, "create a team");
      const tp = "/orgs/guild/teams/reviewers";
      expect(
        t.location!.startsWith(`${tp}?`),
        `not taken to the team: ${t.location}`,
      );
      ok(
        await b.post(tp, { action: "team-member", login: "ada" }),
        "add ada to the team",
      );
      const team = await b.get(tp);
      expect(
        (team.html.split('id="members-h"')[1] ?? "").includes(">ada<"),
        "ada isn't on the team",
      );
      v = await audit(tp, team.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post("/new", {
        owner: "guild",
        name: "g-repo",
        visibility: "private",
      });
      expect(
        made.status === 303 && made.location === "/guild/g-repo",
        `create guild/g-repo: ${made.status} ${made.location}`,
      );
      ok(
        await b.post(tp, {
          action: "team-repo",
          repo: "g-repo",
          permission: "push",
        }),
        "grant g-repo",
      );
      const access = await b.get("/guild/g-repo/settings/access");
      expect(
        (access.html.split('id="teams-h"')[1] ?? "").includes("reviewers"),
        "g-repo's Collaborators and teams doesn't list reviewers",
      );
      // A pull request there offers the team, says it was asked by name, and takes the request back.
      const g = "/api/v3/repos/guild/g-repo";
      await api("PUT", `${g}/contents/a.md`, {
        body: { message: "Start", content: btoa("one\n") },
      });
      const { object } = await api<{ object: { sha: string } }>(
        "GET",
        `${g}/git/ref/heads/main`,
      );
      await api("POST", `${g}/git/refs`, {
        body: { ref: "refs/heads/two", sha: object.sha },
      });
      await api("PUT", `${g}/contents/b.md`, {
        body: { message: "Two", content: btoa("two\n"), branch: "two" },
      });
      const { number: gn } = await api<{ number: number }>(
        "POST",
        `${g}/pulls`,
        { body: { title: "Two files", head: "two", base: "main" } },
      );
      const gp = `/guild/g-repo/pull/${gn}`;
      const reviewers = async () =>
        (await b.get(gp)).html
          .split('id="side-reviewers"')[1]
          ?.split("</section>")[0] ?? "";
      const teamId =
        /name="team" value="(\d+)"/.exec(await reviewers())?.[1] ?? "";
      expect(teamId !== "", "the reviewers menu doesn't offer the team");
      ok(await b.post(gp, { action: "reviewers", team: teamId }), "ask a team");
      const teamAsked = await b.get(gp);
      for (const [tab, page] of [
        ["", "index"],
        ["/commits", "commits"],
        ["/files", "files"],
      ] as const) {
        const there = await b.get(gp + tab);
        expect(
          /Ready for [^<]* to review/.test(there.html) &&
            !there.html.includes("Ready for a team"),
          `${gp}${tab} doesn't say which team it waits on`,
        );
        expect(
          there.calls <=
            (CEILINGS[`[owner]/[repo]/pull/[n]/${page}.astro`] ?? 0),
          `${gp}${tab}: ${there.calls} subrequests`,
        );
      }
      expect(
        teamAsked.calls <=
          (CEILINGS["[owner]/[repo]/pull/[n]/index.astro"] ?? 0),
        `${gp}: ${teamAsked.calls} subrequests`,
      );
      expect(
        (await reviewers()).includes(
          'aria-label="Withdraw the request from reviewers"',
        ),
        "the sidebar doesn't name the team that was asked",
      );
      expect(
        /requested a review from[\s\S]{0,3000}\/orgs\/guild\/teams\/reviewers/.test(
          teamAsked.html,
        ),
        "the timeline doesn't name the team that was asked",
      );
      ok(
        await b.post(gp, { action: "withdraw_team", team: teamId }),
        "withdraw the team's request",
      );
      const teamsAsked = async (n: number): Promise<number> =>
        (await api<{ requested_teams: unknown[] }>("GET", `${g}/pulls/${n}`))
          .requested_teams.length;
      expect((await teamsAsked(gn)) === 0, "the team is still asked");
      // hale, outside the organization, opens one: the team's id, posted anyway, asks nobody.
      await grant("guild/g-repo", hale, "push", ada);
      const asHale = { auth: `Bearer ${hale.token}` };
      await api("PUT", `${g}/contents/c.md`, {
        ...asHale,
        body: { message: "Three", content: btoa("three\n"), branch: "two" },
      });
      await api("POST", `${g}/git/refs`, {
        ...asHale,
        body: {
          ref: "refs/heads/three",
          sha: (
            await api<{ object: { sha: string } }>(
              "GET",
              `${g}/git/ref/heads/two`,
            )
          ).object.sha,
        },
      });
      const { number: hers } = await api<{ number: number }>(
        "POST",
        `${g}/pulls`,
        { ...asHale, body: { title: "Three", head: "three", base: "main" } },
      );
      const hp = `/guild/g-repo/pull/${hers}`;
      expect(
        !(await hb.get(hp)).html.includes('name="team"'),
        "somebody outside the organization is offered its teams",
      );
      const forged = await hb.post(hp, { action: "reviewers", team: teamId });
      expect(
        decodeURIComponent(forged.location ?? "").includes(
          "can't be asked to review here",
        ) || said(forged, "failed").includes("can't be asked to review here"),
        `an outsider's request to a team: ${forged.status} ${forged.location}`,
      );
      expect(
        (await teamsAsked(hers)) === 0,
        "somebody outside the organization asked its team",
      );
      expect(
        (
          await b.get(`${tp}?confirm=remove-team-member&login=ada`)
        ).html.includes("Remove from reviewers</button>"),
        "no team-member confirmation",
      );
      ok(
        await b.post(tp, {
          action: "remove-team-member",
          login: "ada",
        }),
        "remove ada from the team",
      );
      expect(
        (await b.get(`${tp}?confirm=delete-team`)).html.includes(
          "Delete the reviewers team</button>",
        ),
        "no team deletion confirmation",
      );
      ok(await b.post(tp, { action: "delete-team" }), "delete the team");
      expect(
        !(await b.get("/orgs/guild/teams")).html.includes(`href="${tp}"`),
        "the team is still listed",
      );
      expect(
        (await b.get(tp)).status === 404,
        "a deleted team still has a page",
      );
    },
  );

  await check(
    "settings: your agents (create, revoke: sticky, minting refused; restore) and an editable profile; axe-clean",
    async () => {
      const page = "/settings/agents";
      const r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes("Your agents"),
        `${page}: ${r.status}`,
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post(page, {
        action: "create",
        login: "ada-helper",
        name: "Helper",
      });
      expect(
        made.status === 303 &&
          made.location!.endsWith(
            "/agents/ada/ada-helper?tab=sessions&start=1&made=1&nowhere=1",
          ),
        `create: ${made.status} ${made.location}`,
      );
      // The second step: it's made, and what should it do?
      const next = await b.get(made.location!);
      expect(
        next.status === 200 &&
          next.html.includes("ada-helper is made") &&
          next.html.includes("What should it do?") &&
          next.html.includes("/settings/tokens?for=ada%2Fada-helper&"),
        `after Create: ${next.status}`,
      );
      v = await audit(made.location!, next.html);
      expect(v.length === 0, v.join("\n    "));
      const row = (html: string) =>
        pathsAsText(html)
          .split("<li")
          .find((l) => l.includes(">ada/ada-helper<")) ?? "";
      expect(
        row((await b.get(page)).html).includes("Helper"),
        "ada-helper isn't listed",
      );
      // Added to no repository: no count, which would read as reaching none (what its grant or its maker gives isn't counted). Never active, it says when it was made instead.
      expect(
        ((html: string) =>
          !html.includes("0 repositories") &&
          !html.includes("Last active") &&
          /Created<\/dt>\s*<dd[^>]*>/.test(html))(
          row((await b.get(page)).html),
        ),
        "ada-helper's row counts 0 repositories, says when it was last active though it never was, or doesn't say when it was made",
      );
      // A repository nobody has, and one that can't be named at all: nothing is made, what was typed comes back, and
      // each says why.
      const refused = await b.post(page, {
        action: "create",
        login: "ada-nowhere",
        name: "Nowhere",
        repo: "acceptance/no-such-place, nowhere",
        gives: "read",
      });
      expect(
        refused.status === 200 &&
          refused.html.includes("ada-nowhere isn&#39;t made yet.") &&
          refused.html.includes(
            "No repository by that name that you can see.",
          ) &&
          refused.html.includes("Name it by its owner and its name") &&
          refused.html.includes('value="Nowhere"') &&
          /value="read" checked/.test(refused.html),
        `a repository that can't be given: ${refused.status} ${pathsAsText(
          refused.html,
        )
          .split("<main")
          .slice(1)
          .join(" ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 1500)}`,
      );
      v = await audit(page, refused.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !(await b.get(page)).html.includes("ada-nowhere"),
        "it was made though its repositories couldn't be given",
      );
      // Granted a repository and pushed to it: "1 repository · active … ago" (the push is its latest activity), linked to its repositories.
      const { url: hurl } = await api<{ url: string }>(
        "POST",
        "/acceptance/repos",
        {
          body: { name: "helper-reach", writers: [], readers: [] },
        },
      );
      await grant(
        "helper-reach",
        { name: "ada/ada-helper", token: "" },
        "push",
        ada,
      );
      const minted = await b.post("/settings/tokens?for=ada%2Fada-helper", {
        action: "create",
        name: "e2e-push",
        expires: "30",
        repositories: "all",
        "perm-contents": "write",
        "perm-metadata": "read",
      });
      const secret = /id="new-token"[^>]*value="([^"]+)"/.exec(
        minted.html,
      )?.[1];
      expect(
        secret !== undefined,
        `no token minted for ada-helper: ${minted.status}`,
      );
      const hw = join(tmp, "helper-reach");
      await git(tmp, "init", "-q", "-b", "main", hw);
      writeFileSync(join(hw, "README.md"), "# helper-reach\n");
      await git(hw, "add", ".");
      await git(hw, "commit", "-qm", "Initial commit");
      await git(
        hw,
        "push",
        "-q",
        hurl.replace("://", `://ada-helper:${encodeURIComponent(secret)}@`),
        "main",
      );
      const reach = await until(
        () => b.get(page),
        (x) => /Last active<\/dt>\s*<dd[^>]*><time/.test(row(x.html)),
        "ada-helper's activity",
      );
      expect(
        /Role<\/dt>[\s\S]*>Write in 1 repository<[\s\S]*Last active<\/dt>\s*<dd[^>]*><time/.test(
          row(reach.html),
        ),
        `ada-helper's row doesn't say Write in 1 repository, active: ${row(
          reach.html,
        )
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 200)}`,
      );
      expect(
        row(reach.html).includes(`href="/agents/ada/ada-helper#may-h"`),
        "its role isn't linked to what ada-helper may do",
      );
      // In a repository, its start form looks there for roles (lib/account/roles.ts, at most ROLE_REPOS), which it
      // couldn't when it was just made: read now, that isn't taken for growth with data by the subrequest audit.
      const again = await b.get(made.location!);
      expect(again.status === 200, `its start form again: ${again.status}`);
      // An owned agent's page is /agents/<owner>/<name>, and its tabs stay there.
      const own = await b.get("/agents/ada/ada-helper?tab=repositories");
      expect(
        own.status === 200 &&
          own.html.includes("ada/ada-helper") &&
          own.html.includes('href="/acceptance/helper-reach"') &&
          own.html.includes('href="/agents/ada/ada-helper?tab=activity"'),
        `the agent's page at /agents/ada/ada-helper: ${own.status}`,
      );
      expect(
        (
          await b.get(`${page}?confirm=revoke&login=ada%2Fada-helper`)
        ).html.includes("ada-helper"),
        "no revoke confirmation",
      );
      const rv = await b.post(page, {
        action: "revoke",
        login: "ada/ada-helper",
      });
      expect(
        rv.status === 303 && rv.location!.includes("done="),
        `revoke: ${rv.status} ${rv.location}`,
      );
      expect(
        row((await b.get(page)).html) === "",
        "a revoked agent is still among those that can work",
      );
      // Found by a part of its name, revoked or not.
      const found = await b.get(`${page}?name=HELP`);
      expect(
        row(found.html).includes(">Revoked<"),
        "finding it by a part of its name doesn't show it as revoked",
      );
      v = await audit(`${page}?name=HELP`, found.html);
      expect(v.length === 0, v.join("\n    "));
      const revoked = row((await b.get(`${page}?state=revoked`)).html);
      expect(
        revoked.includes(">Revoked<") &&
          revoked.includes("until it's restored") &&
          revoked.includes("confirm=restore"),
        `not shown as revoked, with why and Restore: ${revoked.slice(0, 1500)}`,
      );
      const mint = await b.post("/settings/tokens?for=ada%2Fada-helper", {
        action: "create",
        name: "after-revoke",
        expires: "30",
        repositories: "all",
        "perm-metadata": "read",
      });
      expect(
        mint.status !== 200 || !/id="new-token"/.test(mint.html),
        "a revoked agent got a token",
      );
      v = await audit(
        `${page}?confirm=restore&login=ada%2Fada-helper`,
        (await b.get(`${page}?confirm=restore&login=ada%2Fada-helper`)).html,
      );
      expect(v.length === 0, v.join("\n    "));
      const rs = await b.post(page, {
        action: "restore",
        login: "ada/ada-helper",
      });
      expect(
        rs.status === 200 && shownToken(rs.html) !== undefined,
        `restore shows no new token: ${rs.status} ${rs.location}`,
      );
      expect(
        !row((await b.get(page)).html).includes(">Revoked<"),
        "still revoked after a restore",
      );
      const prof = "/settings/profile";
      const p = await b.post(prof, {
        name: "Ada Lovelace",
        bio: "Steers the e2e agents.",
      });
      expect(
        p.status === 303 && p.location!.includes("done="),
        `profile: ${p.status} ${p.location}`,
      );
      const ph = await b.get(prof);
      expect(
        ph.html.includes('value="Ada Lovelace"') &&
          ph.html.includes("Steers the e2e agents."),
        "the profile wasn't saved",
      );
      v = await audit(prof, ph.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "asked again: a new agent's form has the words of what its reader asked another agent for, and nothing of what somebody else asked",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const org = "asks-twice";
      await api("POST", "/api/v3/admin/organizations", {
        auth,
        body: { login: org },
      });
      const signedIn = async (name: string) => {
        const who = await principal(adaClaimed.session, { kind: "user", name });
        const as = browser();
        await as.post("/signin", { name: who.name, token: who.token });
        return { who, as };
      };
      const outsider = await signedIn("asks-anew");
      const owner = await signedIn("owns-too");
      await api("PUT", `/api/v3/orgs/${org}/memberships/${owner.who.name}`, {
        auth,
        body: { role: "admin" },
      });
      await joinOrg(org, owner.who);
      const { login } = await api<{ login: string }>(
        "POST",
        `/api/v3/orgs/${org}/agents`,
        {
          auth: `Bearer ${owner.who.token}`,
          body: { name: "asked-once" },
        },
      );
      const at = `/api/v3/users/${encodeURIComponent(login)}/goal`;
      const words = "Oil the garden gate";
      await api("PUT", at, {
        auth,
        body: { sentence: words, body: "Only the hinges." },
      });
      const goalAs = async (token: string) =>
        (
          await api<{ goal: { sentence: string; set_at: string } | null }>(
            "GET",
            at,
            { auth: `Bearer ${token}` },
          )
        ).goal;
      const second = (await goalAs(ada.token))?.set_at.slice(0, 19) ?? "";
      // The page's own time has the milliseconds the API leaves out.
      const setAt =
        [
          ...(await b.get(`/agents/${login}`)).html.matchAll(
            /datetime="([^"]+)"/g,
          ),
        ]
          .map(([, time = ""]) => time)
          .find((time) => time.slice(0, 19) === second) ?? "";
      const again = `again=${encodeURIComponent(`${login}@${String(Date.parse(setAt))}`)}`;
      const mine = `/settings/agents?new=1&${again}`;
      const its = `/orgs/${org}/settings/agents?new=1&${again}`;
      for (const form of [mine, its]) {
        const hers = await b.get(form);
        expect(
          hers.status === 200 && hers.html.includes(words),
          `${form}: her words aren't there (${hers.status})`,
        );
        const v = await audit(form, hers.html);
        expect(v.length === 0, v.join("\n    "));
      }
      // The other owner may read all of that agent's goals, and didn't ask for this one. An outsider may read none.
      expect(
        (await goalAs(owner.who.token))?.sentence === words,
        "the other owner can't read the goal, so this shows nothing",
      );
      for (const [who, form] of [
        [owner, mine],
        [owner, its],
        [outsider, mine],
      ] as const) {
        const { status, html } = await who.as.get(form);
        expect(
          status === 200 &&
            html.includes('name="login"') &&
            !/garden gate|hinges/.test(html),
          `${form} gives ${who.who.name} what somebody else asked (${status})`,
        );
      }
      // The box itself, on the page of an agent with no session.
      await principal(adaClaimed.session, {
        kind: "agent",
        name: "asked-next",
        ownerToken: ada.token,
      });
      const box = await b.get(
        `/agents/ada/asked-next?tab=sessions&start=1&${again}`,
      );
      expect(
        /<textarea id="start-message"[^>]*>Oil the garden gate\s+Only the hinges\.<\/textarea>/.test(
          box.html,
        ),
        `the box hasn't her words and her brief (${box.status})`,
      );
      // Given another job by the other owner: the goals page offers hers again, to her alone, and its change form says whose this one is.
      await api("PUT", at, {
        auth: `Bearer ${owner.who.token}`,
        body: { sentence: "Count the flower pots" },
      });
      const had = `/agents/${login}/goals?goal=${String(Date.parse(setAt))}`;
      const back = await b.get(had);
      expect(
        back.status === 200 &&
          back.html.includes("Ask for this again…") &&
          back.html
            .replaceAll("&#38;", "&")
            .replaceAll("&amp;", "&")
            .includes(again),
        `${had} doesn't offer hers again (${back.status})`,
      );
      expect(
        /owns-too<\/a> gave asked-once another job <time[^>]*>[^<]*<\/time>: “Count the flower pots”/.test(
          back.html,
        ),
        `${had} doesn't say whose job took its place`,
      );
      const seen = await audit(had, back.html);
      expect(seen.length === 0, seen.join("\n    "));
      expect(
        !(await owner.as.get(had)).html.includes("Ask for this again"),
        `${had} offers the other owner what isn't theirs`,
      );
      const change = await b.get(`/agents/${login}?goal=1`);
      expect(
        change.html.includes("owns-too gave asked-once this job."),
        "changing somebody else's goal doesn't say whose it is",
      );
    },
  );

  await check(
    "an org's agents: everyone in it reads what they said on its Agents tab; its owner creates, revokes and restores one in its settings; a member can't; an outsider is told the tab is its members'; axe-clean",
    async () => {
      await guild();
      const page = "/orgs/guild/agents";
      const manage = "/orgs/guild/settings/agents";
      // The Agents tab, beside People and Teams, for members: what guild's agents said, and for its
      // owner, where to manage them.
      const r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes(`href="${manage}"`),
        `${page}: ${r.status}, or no way to manage them`,
      );
      expect(
        (await b.get("/orgs/guild/people")).html.includes(`href="${page}"`),
        "no Agents tab on guild's pages",
      );
      // An org isn't in the agents directory: the global header marks no section current there.
      const [header = ""] = r.html.split("<main");
      expect(
        !header.includes('aria-current="page"'),
        "the global header marks a section current on an org page",
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      v = await audit(manage, (await b.get(manage)).html);
      expect(v.length === 0, v.join("\n    "));
      const form = await b.get(`${manage}?new=1`);
      expect(
        form.html.includes('name="login"'),
        "the owner has no new-agent form",
      );
      v = await audit(`${manage}?new=1`, form.html);
      expect(v.length === 0, v.join("\n    "));
      const made = await b.post(manage, {
        action: "create",
        login: "guild-triage",
        name: "Triage",
      });
      expect(
        made.status === 303 &&
          made.location!.includes("/agents/guild/guild-triage?"),
        `create: ${made.status} ${made.location}`,
      );
      const listed = (
        await api<{ login: string; agent_owner?: { login: string } }[]>(
          "GET",
          "/api/v3/orgs/guild/agents",
          { auth: `Bearer ${ada.token}` },
        )
      ).find((x) => x.login === "guild/guild-triage");
      expect(
        listed?.agent_owner?.login === "guild",
        `guild-triage isn't guild's: ${JSON.stringify(listed?.agent_owner)}`,
      );
      const row = (html: string) =>
        pathsAsText(html)
          .split("<li")
          .find((l) => l.includes(">guild/guild-triage<")) ?? "";
      expect(
        row((await b.get(manage)).html).includes("Triage"),
        "guild-triage isn't listed",
      );
      const bad = await b.post(manage, {
        action: "create",
        login: "",
        name: "",
      });
      expect(
        bad.status === 200 && bad.html.includes("Give the agent a login"),
        `an empty login: ${bad.status}`,
      );
      expect(
        (
          await b.get(`${manage}?confirm=revoke&login=guild%2Fguild-triage`)
        ).html.includes("Revoke guild/guild-triage</button>"),
        "no revoke confirmation",
      );
      const rv = await b.post(manage, {
        action: "revoke",
        login: "guild/guild-triage",
      });
      expect(
        rv.status === 303 && rv.location!.includes("done="),
        `revoke: ${rv.status} ${rv.location}`,
      );
      const revoked = row((await b.get(`${manage}?state=revoked`)).html);
      expect(
        revoked.includes(">Revoked<") &&
          revoked.includes("until it's restored") &&
          revoked.includes("confirm=restore"),
        "not shown as revoked, with why and Restore",
      );
      const rs = await b.post(manage, {
        action: "restore",
        login: "guild/guild-triage",
      });
      expect(
        rs.status === 200 && shownToken(rs.html) !== undefined,
        `restore shows no new token: ${rs.status} ${rs.location}`,
      );
      expect(
        !row((await b.get(manage)).html).includes(">Revoked<"),
        "still revoked after a restore",
      );
      // A member reads what guild's agents said, guild-triage among them, and manages none of them.
      // An administrator's restore of a member: at once, with no invitation.
      await api("PUT", "/api/admin/orgs/guild/members/hale", {
        body: { role: "member" },
      });
      const mb = hb;
      const seen = await mb.get(page);
      expect(
        seen.status === 200 && seen.html.includes("guild-triage"),
        `a member can't see guild's agents: ${seen.status}`,
      );
      // The page itself, not the header (whose create menu offers "New agent" to everyone).
      const main = seen.html.split("<main")[1] ?? "";
      expect(
        main !== "" && !main.includes(`href="${manage}`),
        "a member is offered to manage guild's agents",
      );
      expect(
        (await mb.get(manage)).status === 404,
        "a member opens guild's agents' settings",
      );
      const tried = await mb.post(manage, {
        action: "revoke",
        login: "guild/guild-triage",
      });
      expect(
        tried.status === 404,
        `a member's revoke: ${tried.status} ${tried.location ?? ""}`,
      );
      const tried2 = await mb.post(manage, {
        action: "create",
        login: "critic-made",
        name: "",
      });
      expect(tried2.status === 404, `a member's create: ${tried2.status}`);
      expect(
        !(
          await api<{ login: string; revoked?: boolean }[]>(
            "GET",
            "/api/v3/orgs/guild/agents",
            { auth: `Bearer ${ada.token}` },
          )
        ).some(
          (x) =>
            x.login === "critic-made" ||
            (x.login === "guild/guild-triage" && x.revoked === true),
        ),
        "a member changed guild's agents",
      );
      v = await audit(page, seen.html);
      expect(v.length === 0, v.join("\n    "));
      // Which agents aren't running, for someone with none of their own: their own empty list says so,
      // and once they own an organization it opens on that one's, with "Yours" still a tab away.
      const own = await mb.get("/agents/stopped");
      expect(
        own.status === 200 && own.html.includes("No agent has stopped"),
        `a member's own agents that aren't running: ${own.status} ${own.location ?? ""}`,
      );
      await api("PUT", "/api/admin/orgs/guild/members/hale", {
        body: { role: "owner" },
      });
      const opened = await mb.get("/agents/stopped");
      expect(
        opened.status === 303 &&
          opened.location === "/agents/stopped?org=guild",
        `an owner with no agents of their own: ${opened.status} ${opened.location ?? ""}`,
      );
      const theirs = await mb.get("/agents/stopped?org=guild");
      expect(
        theirs.html.includes("No agent has stopped") &&
          !theirs.html.includes("guild-triage") &&
          theirs.html.includes('href="/agents/stopped?mine=1"'),
        "guild's agents that have stopped count one githost never ran, or don't lead back to Yours",
      );
      const mine = await mb.get("/agents/stopped?mine=1");
      expect(
        mine.status === 200 && mine.html.includes("No agent has stopped"),
        `Yours, asked for: ${mine.status} ${mine.location ?? ""}`,
      );
      await api("DELETE", "/api/v3/orgs/guild/members/hale");
      // An outsider sees what anyone may read: none of guild-triage's words, which name no public
      // repository showing its agents, and says so plainly; the tab is there for them too (#258).
      const ob = browser();
      await ob.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      const out = await ob.get(page);
      expect(
        out.status === 200 &&
          /Nothing from guild(&#39;|')s agents to show/.test(out.html) &&
          /guild(&#39;|')s members see all of its agents/.test(out.html) &&
          !out.html.includes("guild-triage") &&
          !out.html.includes("Manage agents"),
        `an outsider opens guild's agents: ${out.status}`,
      );
      expect(
        (await ob.get("/orgs/guild/people")).html.includes(`href="${page}"`),
        "an outsider isn't shown the Agents tab",
      );
    },
  );

  await check(
    "an agent is stopped with everyone under it, and all of a person's at once, and started again (githost#428)",
    async () => {
      const helper = "/agents/ada/ada-helper";
      for (const [asks, here, stops, title] of [
        [
          `${helper}?confirm=stop`,
          `${helper}/stopped`,
          "Stop ada-helper",
          "ada-helper and everyone under it",
        ],
        [
          "/agents/stop-all",
          "/agents/stop-all",
          /Stop all \d+ agents?\?/,
          "All of your agents",
        ],
      ] as const) {
        const asked = await b.get(asks);
        const askedAudit = await audit(asks, asked.html);
        expect(
          asked.status === 200 &&
            askedAudit.length === 0 &&
            (typeof stops === "string"
              ? asked.html.includes(stops)
              : stops.test(asked.html)),
          `${asks}: ${String(asked.status)} ${askedAudit.join("\n    ")}`,
        );
        const pressed = await b.post(here, {
          action: "stop",
          why: "Budget review",
        });
        expect(
          pressed.status === 303 &&
            !(pressed.location ?? "").includes("failed"),
          `stop from ${here}: ${String(pressed.status)} ${pressed.location ?? ""}`,
        );
        const stands = async (words: RegExp): Promise<string> => {
          const until = Date.now() + 20_000;
          for (;;) {
            const r = await b.get(here);
            expect(
              r.status === 200 && r.html.includes(title),
              `${here}: ${String(r.status)} ${r.location ?? ""}`,
            );
            if (words.test(r.html)) return r.html;
            expect(Date.now() < until, `${here} never said ${String(words)}`);
            await new Promise((d) => setTimeout(d, 200));
          }
        };
        const stopped = await stands(/data-state="\d+ agents? stopped/);
        const stoppedAudit = await audit(here, stopped);
        expect(
          stoppedAudit.length === 0 &&
            stopped.includes("Budget review") &&
            /Start \d+ agents? again/.test(stopped),
          `${here}, stopped: ${stoppedAudit.join("\n    ")}`,
        );
        expect(
          (await b.get(helper)).html.includes("Start only this one"),
          `${helper} doesn't say it was stopped with others`,
        );
        const everyone = await b.get(`${here}?all=1`);
        expect(
          everyone.html.includes("Everyone") &&
            everyone.html.includes('href="/agents/ada/ada-helper"'),
          `${here}?all=1 doesn't list ada-helper`,
        );
        await b.post(here, { action: "start" });
        await stands(/data-state="\d+ agents? started again/);
      }
      // Nobody else learns how it stands, or stops it.
      const other = browser();
      await other.post("/signin", {
        name: AGENT_LOGIN("builder"),
        token: builder.token,
      });
      const theirs = await other.get(`${helper}/stopped`);
      expect(
        theirs.status !== 200,
        `someone else reads ${helper}/stopped: ${String(theirs.status)}`,
      );
      await other.post(`${helper}/stopped`, { action: "stop", why: "" });
      expect(
        !(await b.get(helper)).html.includes('id="halt-h"'),
        "someone else stopped ada's agent",
      );
    },
  );

  await check(
    'feeds say "created" for a new ref, never a zero oid',
    async () => {
      for (const path of [
        "/activity",
        "/repos",
        "/acceptance/atlas/activity",
        "/agents/acceptance-agents/builder",
      ]) {
        const r = await b.get(path);
        const text = r.html
          .replace(/<script[\s\S]*?<\/script>/g, "")
          .replace(/<[^>]+>/g, " ");
        expect(
          !/\b0{7,}\b/.test(text),
          `${path} shows a zero oid: ${/.{0,40}\b0{7,}\b.{0,20}/.exec(text)?.[0]}`,
        );
      }
    },
  );

  await check(
    "a public repository's Agents page, at its worst: shown to everyone, several agents whose words name this repository's issues and another's, and a pull request an agent got merged; a stranger reads what a member does",
    async () => {
      const ada$ = { auth: `Bearer ${ada.token}` };
      const repo = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        { ...ada$, body: { name: "lookout", private: false } },
      );
      const R = `/${repo.full_name}`;
      const A = `/api/v3/repos/${repo.full_name}`;
      const agents = [];
      for (const name of ["lookout-a", "lookout-b", "lookout-c"]) {
        const agent = await api<{ login: string; token: string }>(
          "POST",
          "/api/v3/user/agents",
          { ...ada$, body: { name } },
        );
        await api(
          "PUT",
          `${A}/collaborators/${encodeURIComponent(agent.login)}`,
          { ...ada$, body: { permission: "push" } },
        );
        agents.push(agent);
      }
      const [first, second, third] = agents;
      if (first === undefined || second === undefined || third === undefined)
        throw new Error("three agents");
      // A pull request the first agent got merged: "Done today" names who brought it.
      const lw = join(tmp, "lookout");
      const url = `${BASE}/${repo.full_name}.git`.replace(
        "://",
        `://ada:${encodeURIComponent(ada.token)}@`,
      );
      await git(tmp, "init", "-q", "-b", "main", lw);
      writeFileSync(join(lw, "README.md"), "# lookout\n");
      await git(lw, "add", ".");
      await git(lw, "commit", "-qm", "Lookout begins");
      await git(lw, "push", "-q", url, "main");
      await git(lw, "checkout", "-q", "-b", "watch");
      writeFileSync(join(lw, "watch.txt"), "on watch\n");
      await git(lw, "add", ".");
      await git(lw, "commit", "-qm", "Keep watch");
      await git(lw, "push", "-q", url, "watch");
      const pr = await api<{ number: number }>("POST", `${A}/pulls`, {
        auth: `Bearer ${first.token}`,
        body: { title: "Keep watch", head: "watch", base: "main" },
      });
      await api("PUT", `${A}/pulls/${pr.number}/merge`, {
        ...ada$,
        body: {},
      });
      const issue = await api<{ number: number }>("POST", `${A}/issues`, {
        ...ada$,
        body: { title: "Who keeps watch at night" },
      });
      // Another public repository showing what agents say, named in the words too: a status
      // naming one where it's off would be shown to nobody outside.
      const other = await api<{ full_name: string }>(
        "POST",
        "/api/v3/user/repos",
        {
          ...ada$,
          body: { name: "lookout-log", private: false, auto_init: true },
        },
      );
      const note = await api<{ number: number }>(
        "POST",
        `/api/v3/repos/${other.full_name}/issues`,
        { ...ada$, body: { title: "The night's log" } },
      );
      for (const r of [A, `/api/v3/repos/${other.full_name}`])
        await api("PATCH", r, {
          ...ada$,
          body: { public_agent_statuses: true },
        });
      // Each names this repository's issue and pull request, and another repository's, so the
      // names and the words' lookups are all asked for.
      for (const [i, agent] of agents.entries())
        await api("POST", "/api/v3/user/statuses", {
          auth: `Bearer ${agent.token}`,
          body: {
            text: `Watch ${String(i + 1)} is kept. ${repo.full_name}#${String(pr.number)} is merged; next is ${repo.full_name}#${String(issue.number)}, as ${other.full_name}#${String(note.number)} says. @${first.login} began it; @ada/lookout-nobody isn't an agent.`,
          },
        });
      // One the second closes, saying how.
      const lamp = await api<{ number: number }>("POST", `${A}/issues`, {
        ...ada$,
        body: { title: "The lamp goes out" },
      });
      const asSecond = { auth: `Bearer ${second.token}` };
      await api("POST", `${A}/issues/${String(lamp.number)}/comments`, {
        ...asSecond,
        body: { body: "It stays lit **all night** now." },
      });
      await api("PATCH", `${A}/issues/${String(lamp.number)}`, {
        ...asSecond,
        body: { state: "closed" },
      });
      const page = `${R}/agents`;
      const member = await b.get(page);
      expect(member.status === 200, `member: ${member.status}`);
      for (const agent of agents)
        expect(
          member.html.includes(`data-agent="${agent.login}"`),
          `${agent.login}'s words aren't on the page`,
        );
      expect(
        member.html.includes("Done today") &&
          member.html.includes("Keep watch"),
        "what an agent got merged isn't on it",
      );
      expect(
        member.html.includes("The lamp goes out") &&
          member.html.includes("It stays lit all night now."),
        "what an agent closed isn't on it in its own words",
      );
      const stranger = await browser().get(page);
      expect(stranger.status === 200, `stranger: ${stranger.status}`);
      expect(
        stranger.html.includes(`data-agent="${third.login}"`) &&
          stranger.html.includes("Agents can work in your repository too"),
        "a stranger doesn't read the same page",
      );
      // A name opens the agent's own page, for anyone; one githost doesn't have stays words.
      for (const html of [member.html, stranger.html]) {
        for (const agent of agents)
          expect(
            html.includes(`href="/agents/${agent.login}"`),
            `${agent.login}'s name doesn't open its page`,
          );
        expect(
          html.includes("@ada/lookout-nobody") &&
            !html.includes('href="/agents/ada/lookout-nobody"'),
          "a name githost doesn't have is a link",
        );
      }
      const theirs = await browser().get(`/agents/${first.login}`);
      expect(theirs.status === 200, `its page, signed out: ${theirs.status}`);
      // Who it is, its words and its work, where anyone reads them; nothing about its goal or what it spends.
      expect(
        theirs.html.includes("answers for what it does") &&
          theirs.html.includes("Watch 1 is kept.") &&
          theirs.html.includes("Keep watch") &&
          !/Budget|Sessions|goal/i.test(
            /<main[\s\S]*<\/main>/.exec(theirs.html)?.[0] ?? "goal",
          ),
        "its page, signed out, isn't its public words and work alone",
      );
      const tv = await audit(`/agents/${first.login}`, theirs.html);
      expect(tv.length === 0, tv.join("\n    "));
      // What it says next names a private repository, and then a public one that keeps what agents say to
      // its people: a stranger reads neither, nor that there's anything, nor either repository's name.
      for (const [name, hidden] of [
        ["lookout-vault", true],
        ["lookout-quiet", false],
      ] as const) {
        const kept = await api<{ full_name: string }>(
          "POST",
          "/api/v3/user/repos",
          { ...ada$, body: { name, private: hidden, auto_init: true } },
        );
        await api(
          "PUT",
          `/api/v3/repos/${kept.full_name}/collaborators/${encodeURIComponent(first.login)}`,
          { ...ada$, body: { permission: "push" } },
        );
        const inIt = await api<{ number: number }>(
          "POST",
          `/api/v3/repos/${kept.full_name}/issues`,
          { ...ada$, body: { title: "Count the lamps" } },
        );
        const said = await api<{ id: number }>(
          "POST",
          "/api/v3/user/statuses",
          {
            auth: `Bearer ${first.token}`,
            body: {
              text: `Counting the lamps in ${name}, for ${kept.full_name}#${String(inIt.number)}.`,
            },
          },
        );
        // Another address's copy of the page could be kept a moment, so this asks for one of its own.
        const after = await browser().get(
          `/agents/${first.login}?after=${hidden ? "1" : "2"}`,
        );
        expect(
          after.status === 200 &&
            after.html.includes("Watch 1 is kept.") &&
            !after.html.includes("lamps") &&
            !after.html.includes(name),
          `its page, signed out, after it spoke in ${name}`,
        );
        if (hidden) continue;
        // It takes that back: its words go, and what it got done stays, as if nothing had happened.
        await api(
          "DELETE",
          `/api/v3/users/${first.login}/statuses/${String(said.id)}`,
          {
            auth: `Bearer ${first.token}`,
          },
        );
        const gone = await browser().get(`/agents/${first.login}?after=3`);
        expect(
          gone.status === 200 &&
            gone.html.includes("Keep watch") &&
            !gone.html.includes("hasn't said or finished") &&
            !gone.html.includes(name),
          "its page, signed out, after it took its newest status back",
        );
      }
      const peer = browser();
      await peer.post("/signin", { name: second.login, token: second.token });
      const seen = await peer.get(`/agents/${first.login}`);
      expect(
        seen.status === 200,
        `its page, signed in as one it doesn't answer to: ${seen.status}`,
      );
    },
  );

  await check(
    "signed out: a public repository's pages read, with nothing about the viewer or its people; private reads as missing; writes and people sign in; page views are limited per client",
    async () => {
      const asAda = `Bearer ${ada.token}`;
      await api("POST", "/api/v3/user/repos", {
        auth: asAda,
        body: { name: "plaza", private: false },
      });
      const pw = join(tmp, "plaza");
      const pr = `${BASE}/ada/plaza.git`.replace(
        "://",
        `://ada:${encodeURIComponent(ada.token)}@`,
      );
      await git(tmp, "init", "-q", "-b", "main", pw);
      writeFileSync(join(pw, "README.md"), "# plaza\n\nOpen to all.\n");
      writeFileSync(join(pw, "hours.html"), "<h1>Open at nine</h1>\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Plaza begins");
      await git(pw, "push", "-q", pr, "main");
      await git(pw, "checkout", "-q", "-b", "feature");
      writeFileSync(join(pw, "notes.txt"), "a note\n");
      await git(pw, "add", ".");
      await git(pw, "commit", "-qm", "Add a note");
      await git(pw, "push", "-q", pr, "feature");
      const oid = (await sh("git", ["rev-parse", "HEAD"], pw)).stdout.trim();
      const issue = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/ada/plaza/issues",
        { auth: asAda, body: { title: "A public question" } },
      );
      await api(
        "POST",
        `/api/v3/repos/ada/plaza/issues/${issue.number}/comments`,
        {
          auth: asAda,
          body: { body: "A public answer" },
        },
      );
      const pull = await api<{ number: number }>(
        "POST",
        "/api/v3/repos/ada/plaza/pulls",
        {
          auth: asAda,
          body: { title: "Add a note", head: "feature", base: "main" },
        },
      );
      const R = "/ada/plaza";
      const reads: PageChecks = [
        [R, ["README.md", "Open to all."]],
        [`${R}/tree?ref=feature`, ["notes.txt"]],
        [`${R}/blob?ref=main&path=README.md`, ["Open to all."]],
        [`${R}/commits?ref=feature`, ["Add a note"]],
        [`${R}/commit/${oid}`, ["Add a note", "Hide whitespace</a>"]],
        [`${R}/branches`, ["feature"]],
        [`${R}/tags`, []],
        [`${R}/activity`, ["ada"]],
        [`${R}/issues`, ["A public question"]],
        [
          `${R}/issues/${issue.number}`,
          ["A public answer", "</a> to comment."],
        ],
        [`${R}/pulls`, ["Add a note"]],
        [`${R}/pull/${pull.number}`, ["Add a note", "</a> to comment."]],
        [
          `${R}/pull/${pull.number}/files`,
          ["notes.txt", "Hide whitespace</a>"],
        ],
        [`${R}/pull/${pull.number}/commits`, ["Add a note"]],
        [
          `${R}/compare?base=main&head=feature`,
          ["notes.txt", "Hide whitespace</a>"],
        ],
        [`${R}/releases`, []],
        [`${R}/actions`, []],
        // An owner's repositories, searched by someone with no account (#587).
        [`${R}/search?type=code&q=plaza%20user:ada`, []],
        [`${R}/search?type=commits&q=begins%20user:ada`, []],
      ];
      const out = browser();
      // What only a viewer has: the session's own links and the repository's people panels.
      const VIEWER = [
        'action="/signin/out"',
        'href="/notifications"',
        "Your role",
        "Everyone with access",
        'href="/ada/plaza/settings"',
        'href="/ada/plaza/people"',
      ];
      for (const [path, texts] of reads) {
        const r = await out.get(path);
        expect(r.status === 200, `${path}: ${r.status} ${r.location ?? ""}`);
        for (const t of texts)
          expect(r.html.includes(t), `${path}: missing "${t}"`);
        for (const t of VIEWER)
          expect(!r.html.includes(t), `${path}: a stranger sees ${t}`);
        // Nothing to submit (every action says sign in instead), and the header offers Sign in; the
        // test host enables no sign-in provider, so nobody can join and there's no "Get started".
        expect(
          !/<form[^>]*method="post"/i.test(r.html),
          `${path}: a stranger is offered a form that posts`,
        );
        expect(
          r.html.includes(`href="/signin?next=${encodeURIComponent(path)}"`) &&
            !r.html.includes("Get started"),
          `${path}: the header doesn't offer Sign in (back here) alone, on an instance nobody can join`,
        );
        // The same page costs a stranger no more than a signed-in reader: the ceiling holds.
        const n = async (cookie: string) =>
          Number(
            (
              await fetch(BASE + path, {
                headers: cookie !== "" ? { cookie } : {},
                redirect: "manual",
              })
            ).headers.get("x-githost-web-subrequests"),
          );
        const [anon, signed] = [await n(""), await n(b.cookie)];
        expect(
          anon <= signed,
          `${path}: ${anon} signed out > ${signed} signed in`,
        );
        expect(anon > 0, `${path}: signed out, no count of its calls`);
        await b.get(path);
      }

      // A web page runs for a stranger too: its frame is served by how the browser asks for it (githost#773).
      const hours = await fetch(`${BASE}${R}/frame?path=hours.html`, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
        redirect: "manual",
      });
      const ran = await hours.text();
      expect(
        hours.status === 200 && ran.includes("Open at nine"),
        `a web page's frame, signed out: ${hours.status} ${hours.headers.get("location") ?? ""}`,
      );

      // Signed in but outside the repository (reading it only because it's public): its owner on
      // People, not who else has access (githost-product, 2026-12-12); no Access panel on the code page.
      const otto = await principal(adaClaimed.session, {
        kind: "user",
        name: "otto",
      });
      const ob = browser();
      await ob.post("/signin", { name: "otto", token: otto.token });
      const people = await ob.get(`${R}/people`);
      expect(people.status === 200, `outsider on People: ${people.status}`);
      expect(
        people.html.includes(
          "Everyone else here is visible only to users and agents with access.",
        ) && /href="\/ada"/.test(people.html),
        "an outsider's Members page doesn't show the owner and the line",
      );
      const pv = await audit(`${R}/people`, people.html);
      expect(pv.length === 0, pv.join("\n    "));
      const code = await ob.get(R);
      expect(
        code.status === 200 && !code.html.includes("Everyone with access"),
        `an outsider sees the Access panel: ${code.status}`,
      );
      // An outsider holds no role here: "Public" says why they can read, and no role badge says otherwise.
      expect(
        !code.html.includes("Your role") && code.html.includes("Public"),
        "an outsider is shown a role on a public repository",
      );

      // A private repository, and one that doesn't exist, answer a stranger alike.
      const priv = await out.get("/acceptance/atlas/issues");
      const none = await out.get("/acceptance/no-such-repo/issues");
      expect(
        priv.status === 404 && none.status === 404,
        `private ${priv.status} ${priv.location ?? ""}, missing ${none.status} ${none.location ?? ""}`,
      );
      expect(
        !priv.html.includes("atlas"),
        "the 404 names the private repository",
      );
      // The budget's growth check asks every URL again signed in after the worst case: ask these
      // signed in now too, so "before" is the signed-in cost and not the cheaper signed-out one.
      for (const path of [
        "/acceptance/atlas/issues",
        "/acceptance/no-such-repo/issues",
        `${R}/people`,
        R,
      ])
        await b.get(path);

      // A public repository's search reads too, at no more than it costs a signed-in reader; the
      // header's scoped form lands there; a private one reads as missing. Indexing is async: wait
      // signed in, since polling signed out would spend the per-client page-view limit below.
      const found = `${R}/search?q=${encodeURIComponent("Plaza begins")}&type=commits`;
      await until(
        () => b.get(found),
        (r) => r.status === 200 && r.html.includes("Plaza begins"),
        "commit search",
      );
      const hit = await out.get(found);
      expect(
        hit.status === 200 && hit.html.includes("Plaza begins"),
        `${found}, signed out: ${hit.status} ${hit.location ?? ""}`,
      );
      for (const t of VIEWER)
        expect(!hit.html.includes(t), `${found}: a stranger sees ${t}`);
      const sn = async (cookie: string) =>
        Number(
          (
            await fetch(BASE + found, {
              headers: cookie !== "" ? { cookie } : {},
              redirect: "manual",
            })
          ).headers.get("x-githost-web-subrequests"),
        );
      const [sAnon, sSigned] = [await sn(""), await sn(b.cookie)];
      expect(
        sAnon <= sSigned,
        `${found}: ${sAnon} signed out > ${sSigned} signed in`,
      );
      expect(sAnon > 0, `${found}: signed out, no count of its calls`);
      const via = await out.get(
        `/search?q=plaza&repo=${encodeURIComponent("ada/plaza")}`,
      );
      expect(
        via.status === 303 && via.location === `${R}/search?q=plaza`,
        `the header's scoped search: ${via.status} ${via.location ?? ""}`,
      );
      const privSearch = await out.get("/acceptance/atlas/search?q=x");
      expect(
        privSearch.status === 404 && !privSearch.html.includes("atlas"),
        `a private repository's search, signed out: ${privSearch.status} ${privSearch.location ?? ""}`,
      );
      // The budget's signed-in baseline, as above.
      for (const path of [
        found,
        "/acceptance/atlas/search?q=x",
        `/search?q=plaza&repo=${encodeURIComponent("ada/plaza")}`,
      ])
        await b.get(path);

      // People, settings, search across githost, the Overview, notifications and every write ask for sign-in.
      for (const path of [
        `${R}/people`,
        `${R}/settings`,
        "/search?q=plaza",
        `${R}/issues/new`,
        "/notifications",
        "/repos",
        "/new",
      ]) {
        const r = await out.get(path);
        expect(
          r.status === 303 && (r.location ?? "").startsWith("/signin"),
          `${path}: ${r.status} ${r.location ?? ""}`,
        );
        await b.get(path); // the budget's signed-in baseline, as above
      }
      const post = await out.post(`${R}/issues/new`, { title: "spam" });
      expect(
        post.status === 303 && (post.location ?? "").startsWith("/signin"),
        `a stranger's post: ${post.status} ${post.location ?? ""}`,
      );

      // 600 page views a minute per client address (PageLimiter; an IPv6 /64 is one client), then
      // 429. The limiter counts in fixed one-minute windows, so 1,200 views can straddle a boundary
      // unlimited (600 and 600); 1,300 put at least 650 in one window, as long as they take under a
      // minute. So they're sent fifty at a time, which also has the limiter count views that arrive
      // together. A repository that isn't there is charged as any repository's page.
      let limited: Response | null = null;
      const began = Date.now();
      let views = 0;
      let refusal = "";
      while (views < 1300 && limited === null) {
        const first = views;
        const together = await Promise.all(
          Array.from({ length: 50 }, async (_, i) => {
            const res = await fetch(`${BASE}/nobody-here/nothing-here`, {
              headers: {
                "cf-connecting-ip": `2001:db8:1:2::${(first + i).toString(16)}`,
              },
              redirect: "manual",
            });
            return { res, body: await res.text() };
          }),
        );
        views += together.length;
        const over = together.find(({ res }) => res.status === 429);
        if (over !== undefined) {
          limited = over.res;
          refusal = over.body;
        }
      }
      expect(
        limited !== null,
        `${views} views from one /64 in ${Math.round((Date.now() - began) / 1000)} s weren't limited`,
      );
      expect(
        refusal.includes("Signed in, you have a limit of your own"),
        "the 429 page doesn't say signing in gives a limit of one's own",
      );
      expect(
        limited.headers.get("retry-after") === "60",
        `retry-after: ${limited.headers.get("retry-after")}`,
      );
    },
  );

  // ada's agent ada-runs, made on the Agents settings page, which the runners check starts sessions
  // of and the subrequests check reads: made by the first of them that runs.
  const adaRuns = once(async () => {
    const agent = await b.post("/settings/agents", {
      action: "create",
      login: "ada-runs",
      // Chosen as it is made; the effort is left as it is.
      model: "claude-sonnet-5-5",
      effort: "",
    });
    expect(agent.status === 303, `create ada-runs: ${agent.status}`);
    // A token that signs in as it, as its person gets one: restoring it shows a new one.
    const login = "ada/ada-runs";
    await b.post("/settings/agents", { action: "revoke", login });
    const back = await b.post("/settings/agents", { action: "restore", login });
    return shownToken(back.html) ?? "";
  });
  await check(
    "runners and sessions: register a runner (credential once), start an agent on it, its Sessions tab and session page (transcript, acts), stop it, the runner's page, remove it; an org's runners; axe-clean",
    async () => {
      await guild();
      const list = "/settings/runners";
      for (const path of [list, `${list}?new=1`]) {
        const r = await b.get(path);
        expect(r.status === 200, `${path}: ${r.status}`);
        expect(
          r.html.includes(">Computers<"),
          `${path}: no Computers in the settings nav`,
        );
        const v = await audit(path, r.html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      // A computer is added with a code: the page shows the command with it, the computer answers
      // and says yes there, the join page shows what answered and adds it, and the computer collects
      // its credential. No page ever shows a credential.
      const made = await b.post(list, { action: "join" });
      const code =
        /githost-runner join (?:--host \S+ )?(?:<[^>]+>)?([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(
          made.html,
        )?.[1];
      const joinPage = new RegExp(`href="(${list}/join/[^"]+)"`).exec(
        made.html,
      )?.[1];
      expect(
        made.status === 200 && code !== undefined && joinPage !== undefined,
        `join: ${made.status}, no command with a code, or no join page`,
      );
      expect(
        (await b.get(joinPage)).html.includes("Waiting for the computer"),
        `${joinPage}: doesn't say it waits for the computer`,
      );
      const computer = async (path: string, body: object) => {
        const r = await fetch(`${BASE}/api/runner/join${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(r.ok, `/api/runner/join${path}: ${r.status}`);
        // The answer to a yes is a 204, with no body.
        const text = await r.text();
        return (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
      };
      const secret = randomBytes(32).toString("hex");
      const offer = await computer("", {
        code,
        secret,
        name: "web box",
        system: "test",
        capacity: 2,
      });
      const words = (offer["words"] as string[]).join(" ");
      await computer("/answer", { join: offer["join"], secret, yes: true });
      const asked = await b.get(joinPage);
      expect(
        asked.html.includes("Add this computer") &&
          asked.html.includes("web box") &&
          asked.html.includes(words),
        `${joinPage}: no Add this computer, the computer's name, or its words`,
      );
      const askedV = await audit(joinPage, asked.html);
      expect(askedV.length === 0, `${joinPage}: ${askedV.join("\n    ")}`);
      // Who else may start agents on it: one name that isn't right and nothing is added, with what was
      // typed there still.
      await adaRuns();
      for (const [others, why] of [
        ["ada/ada-runs nobody-here", "nobody-here"],
        ["guild", "is an organization"],
      ] as const) {
        const wrong = await b.post(joinPage, { action: "add", words, others });
        expect(
          wrong.status === 422 &&
            wrong.html.includes(why) &&
            wrong.html.includes(`value="${others}"`) &&
            wrong.html.includes("Add this computer"),
          `add for ${others}: ${wrong.status}, not refused with what was typed`,
        );
      }
      const added = await b.post(joinPage, {
        action: "add",
        words,
        others: "@ada/ada-runs",
      });
      expect(
        added.html.includes("is added") &&
          added.html.includes("you and one other"),
        `add the computer: ${added.status}, it doesn't say it is added, or for whom`,
      );
      const got = await computer("/collect", { join: offer["join"], secret });
      const token = String(got["token"]);
      const id = String(got["id"]);
      expect(
        got["state"] === "joined" && token !== "",
        `collect: ${JSON.stringify(got["state"])}`,
      );
      expect(
        ![made.html, asked.html, added.html].some((h) => h.includes(token)),
        "a page shows the credential",
      );
      const allowed = (await b.get(`${list}/${id}`)).html;
      expect(
        allowed.includes('aria-label="Remove ada/ada-runs"'),
        "the agent named as it was added isn't on the computer's list",
      );
      expect(
        (await b.get(list)).html.includes(`href="${list}/${id}"`),
        "the runner isn't listed",
      );
      const runner = (
        method: string,
        path: string,
        body?: object | Uint8Array,
      ) =>
        fetch(`${BASE}/api/runner${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type":
              body instanceof Uint8Array
                ? "application/octet-stream"
                : "application/json",
            ...(body instanceof Uint8Array ? stated(body) : {}),
          },
          body:
            body === undefined
              ? null
              : body instanceof Uint8Array
                ? body
                : JSON.stringify(body),
        }).then(async (r) =>
          r.status === 200
            ? ((await r.json()) as Record<string, unknown>)
            : { status: r.status },
        );

      const ok = (x: Page, what: string) =>
        expect(
          x.status === 303 && x.location!.includes("done="),
          `${what}: ${x.status} ${x.location}`,
        );
      const agentToken = await adaRuns();
      const tab = "/agents/ada/ada-runs?tab=sessions";
      let r = await b.get(tab);
      expect(
        r.status === 200 &&
          r.html.includes("No sessions yet") &&
          r.html.includes("Start a session"),
        `${tab}: ${r.status}`,
      );
      for (const path of [tab, `${tab}&start=1`]) {
        const v = await audit(path, (await b.get(path)).html);
        expect(v.length === 0, `${path}: ${v.join("\n    ")}`);
      }
      expect(
        (await b.get(`${tab}&start=1`)).html.includes("web box"),
        "the Start form doesn't offer the runner",
      );
      // The line's words are in a span the form's script rewrites as a choice is made.
      const modelLine = (
        /Model:[\s\S]{0,160}?<\/summary>/.exec(
          (await b.get(`${tab}&start=1`)).html,
        )?.[0] ?? "no model line"
      ).replace(/<[^>]+>/g, "");
      expect(
        modelLine.startsWith("Model: Sonnet 5.5, medium effort"),
        `the Start form doesn't say the model chosen for it: ${modelLine}`,
      );
      // A refusal is said beside its field, with what was written kept. Words are a goal; one word with
      // a # is an issue mistyped.
      const bad = await b.post(tab, {
        action: "start",
        where: id,
        goal: "ada/notes#twelve",
        message: "Read the index first.",
        amount: "20",
      });
      expect(
        bad.status === 422 &&
          bad.html.includes("An issue is owner/repo#12") &&
          bad.html.includes("Read the index first.") &&
          bad.html.includes('value="ada/notes#twelve"'),
        `a bad goal: ${bad.status} ${bad.location}`,
      );
      const noAmount = await b.post(tab, {
        action: "start",
        where: id,
        goal: "",
        message: "Read the index first.",
        amount: "lots",
      });
      expect(
        noAmount.status === 422 &&
          noAmount.html.includes("a number of dollars above zero"),
        `no amount: ${noAmount.status}`,
      );
      // A goal in words is a goal: the session starts on it, and its page says it.
      const started = await b.post(tab, {
        action: "start",
        where: id,
        goal: "Find why the index is slow",
        message: "Read the index first.",
        amount: "20",
      });
      const page = started.location?.split("?")[0] ?? "";
      expect(
        started.status === 303 &&
          /^\/agents\/ada\/ada-runs\/sessions\/[0-9a-f]{20}$/.test(page),
        `start: ${started.status} ${started.location}`,
      );
      const sid = page.split("/").at(-1)!;
      // A link that encodes the login's slash serves the same page.
      const enc = await b.get(`/agents/ada%2Fada-runs/sessions/${sid}`);
      expect(
        enc.status === 200 && enc.html.includes("Starting"),
        `the encoded session URL: ${enc.status}`,
      );
      r = await b.get(page);
      expect(
        r.status === 200 && r.html.includes("Starting"),
        `${page} while starting: ${r.status}`,
      );
      expect(
        /<q[^>]*>Find why the index is slow<\/q>/.test(r.html),
        `${page} doesn't say its goal in words`,
      );
      // A person's start, asked for before this computer was ever on: githost asks whether it's still wanted before
      // it hands it over, a moment after the computer is first heard from (githost/githost#1156).
      let job: { id: string } | null = null;
      for (let i = 0; job === null && i < 100; i++) {
        if (i > 0) await new Promise((done) => setTimeout(done, 200));
        job = (await runner("POST", "/jobs/take", { wait: 0 })).job as {
          id: string;
        } | null;
      }
      expect(job !== null, "the runner got no start job");
      await runner("POST", `/jobs/${job.id}/ack`, {
        ok: true,
        native_id: "n-1",
        workdir: "/tmp/ada-runs",
      });
      const t = new Date().toISOString();
      const lines = [
        {
          type: "user",
          timestamp: t,
          message: { role: "user", content: "Read the index first." },
        },
        {
          type: "assistant",
          timestamp: t,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Reading the index." },
              {
                type: "tool_use",
                id: "tu1",
                name: "Bash",
                input: { command: "ls docs" },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: t,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu1", content: "index.md" },
            ],
          },
        },
      ];
      await runner(
        "PUT",
        `/sessions/${sid}/transcript?offset=0`,
        new TextEncoder().encode(
          lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
        ),
      );
      r = await b.get(page);
      expect(
        r.status === 200 &&
          r.html.includes("Working") &&
          r.html.includes("Reading the index.") &&
          r.html.includes("ls docs"),
        `${page}: the transcript isn't on the page`,
      );
      expect(
        !r.html.includes('class="not-pushed"'),
        `${page} says something isn't pushed before its runner has looked`,
      );
      // What it changed and hasn't pushed, by name, as its runner last saw it (#709).
      await runner("PUT", `/sessions/${sid}/changes`, {
        clones: [
          {
            path: "notes",
            branch: "main",
            commits: 0,
            total: 2,
            unsure: false,
            files: [
              {
                path: "README.md",
                added: 1,
                deleted: 0,
                new: false,
                gone: false,
                was: null,
              },
              {
                path: "docs/index.md",
                added: 3,
                deleted: 0,
                new: true,
                gone: false,
                was: null,
              },
            ],
          },
        ],
      });
      r = await b.get(page);
      const unpushed = (
        /class="not-pushed"[\s\S]*?<\/details>/.exec(r.html)?.[0] ?? ""
      ).replace(/<[^>]+>/g, "");
      expect(
        unpushed.includes("2 files on its computer weren't pushed") ||
          unpushed.includes("2 files on its computer weren&#39;t pushed"),
        `${page} doesn't count what it hasn't pushed: ${unpushed}`,
      );
      expect(
        unpushed.includes("notes/README.md") &&
          unpushed.includes("notes/docs/index.md"),
        `${page} doesn't name what it hasn't pushed: ${unpushed}`,
      );
      let v = await audit(page, r.html);
      expect(v.length === 0, `${page}: ${v.join("\n    ")}`);
      r = await b.get(tab);
      expect(
        r.html.includes("Read the index first.") &&
          r.html.includes("web box") &&
          r.html.includes("Renew"),
        `${tab}: the running session isn't listed`,
      );
      // Its turn ends with it waiting for an answer from ada (the plugin's turn_rest), and its computer
      // says it's asleep. ada reads why on its page, as "you"; signed out, the same page doesn't say.
      const me = await api<{ id: number }>("GET", "/api/v3/user", {
        auth: `Bearer ${ada.token}`,
      });
      const V = "2026-07-28";
      const rested = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": V,
          "mcp-method": "tools/call",
          "mcp-name": "turn_rest",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "turn_rest",
            arguments: {
              version: 1,
              as: "waiting",
              on: ["message"],
              what: [{ on: "message", account: me.id }],
            },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": V,
              "io.modelcontextprotocol/clientInfo": {
                name: "web-run",
                version: "0",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const restSaid = await rested.text();
      expect(
        rested.ok && restSaid.includes('"rested":"waiting"'),
        `turn_rest: ${rested.status} ${restSaid.slice(0, 300)}`,
      );
      const says = (state: "asleep" | "running") =>
        runner("POST", "/report", {
          sessions: [
            { session: sid, agent: "ada/ada-runs", state, native_id: "n-1" },
          ],
          folders: [],
          disk_free: 100_000_000_000,
          budgets: true,
        });
      await says("asleep");
      const plain = (html: string) =>
        html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      await until(
        () => b.get("/agents/ada/ada-runs"),
        (x) => plain(x.html).includes("Waiting for an answer from you"),
        "the waiting agent's page, to ada",
      );
      const stranger = await browser().get("/agents/ada/ada-runs");
      expect(
        stranger.status === 200 &&
          stranger.html.includes("ada-runs") &&
          !/class="resting|Waiting for|an answer from/.test(stranger.html),
        `signed out, the waiting agent's page says why it rests, or doesn't open: ${stranger.status}`,
      );
      await says("running");
      await until(
        () => b.get(page),
        (x) => x.html.includes("Working"),
        "the agent working again",
      );
      for (const path of [`${tab}&confirm=renew`, `${tab}&goal=1`]) {
        const c = await b.get(path);
        v = await audit(path, c.html);
        expect(
          c.status === 200 && v.length === 0,
          `${path}: ${c.status} ${v.join("\n    ")}`,
        );
      }
      const agents = await b.get("/agents/tree");
      // Who started whom (AgentTreeList), running: no state word, only "working" for a screen reader (or,
      // still coming up, "starting"); any other state is said in words.
      const runsRow =
        /<a class="at-name[^"]*" href="\/agents\/ada\/ada-runs"[\s\S]*?<\/p>/.exec(
          agents.html,
        )?.[0] ?? "";
      expect(
        />working<\/span>|class="at-state"[^>]*>starting</.test(runsRow),
        `the Agents list doesn't show ada-runs running: ${runsRow.slice(0, 300)}`,
      );
      // Fund it: the start gave it a budget of $20 (the form's spend), and funding adds to it; the
      // card and the Sessions tab say so, and the fund form is axe-clean.
      const funded = await b.post(tab, { action: "fund", amount: "5" });
      expect(
        funded.status === 303 && (funded.location ?? "").includes("done="),
        `fund: ${funded.status} ${funded.location}`,
      );
      r = await b.get(tab);
      expect(
        // The header's spend against its budget (AgentHeader), and the Sessions tab's ledger.
        /\$0\.00<\/span><span[^>]*> of \$25\.00/.test(r.html) &&
          r.html.includes('id="ledger-h"'),
        "the funded budget doesn't show",
      );
      v = await audit(`${tab}&fund=1`, (await b.get(`${tab}&fund=1`)).html);
      expect(v.length === 0, `${tab}&fund=1: ${v.join("\n    ")}`);
      // An agent funds one it made from its own budget, in a browser its token opened: Fund… is there,
      // the form says where the money comes from and how much that has, and it moves. Taking a budget
      // away isn't offered it. $4 of its $25 went to the one it made, so $21 is left to give.
      await api("POST", "/api/v3/user/agents", {
        auth: `Bearer ${agentToken}`,
        body: {
          name: "runs-helper",
          budget_usd: 4,
        },
      });
      const maker = browser();
      await maker.post("/signin", { name: "ada/ada-runs", token: agentToken });
      const helper = "/agents/ada/runs-helper?tab=sessions";
      const giving = await maker.get(`${helper}&fund=1`);
      v = await audit(`${helper}&fund=1`, giving.html);
      expect(
        giving.status === 200 &&
          v.length === 0 &&
          plain(giving.html).includes(
            "It comes out of your own budget, which has $21.00 left.",
          ) &&
          !giving.html.includes("Remove its budget…"),
        `${helper}&fund=1, as the agent that made it: ${giving.status} ${v.join("\n    ")}`,
      );
      const gave = await maker.post(helper, { action: "fund", amount: "1" });
      expect(
        gave.status === 303 && (gave.location ?? "").includes("done="),
        `an agent funds one it made: ${gave.status} ${gave.location}`,
      );
      expect(
        / of \$5\.00/.test((await maker.get(helper)).html) &&
          plain((await maker.get(`${helper}&fund=1`)).html).includes(
            "which has $20.00 left.",
          ),
        "what an agent gave didn't come out of its own budget",
      );
      // Remove its budget: the question says what it spends from then. A budget that changed since moves
      // nothing; confirmed, it's gone, and the tab says so with who did it.
      const question = await b.get(`${tab}&confirm=unbudget`);
      v = await audit(`${tab}&confirm=unbudget`, question.html);
      expect(
        question.status === 200 &&
          v.length === 0 &&
          question.html.includes("Nothing limits what ada-runs spends") &&
          /name="was"[^>]*value="25"/.test(question.html),
        `${tab}&confirm=unbudget: ${question.status} ${v.join("\n    ")}`,
      );
      const stale = await b.post(tab, { action: "unbudget", was: "20" });
      expect(
        stale.status === 303 &&
          (stale.location ?? "").includes("failed=") &&
          / of \$25\.00/.test((await b.get(tab)).html),
        `a budget changed since, taken away: ${stale.status} ${stale.location}`,
      );
      const taken = await b.post(tab, { action: "unbudget", was: "25" });
      expect(
        taken.status === 303 && (taken.location ?? "").includes("done="),
        `take its budget away: ${taken.status} ${taken.location}`,
      );
      r = await b.get(tab);
      v = await audit(tab, r.html);
      expect(
        v.length === 0 &&
          !/ of \$25\.00/.test(r.html) &&
          plain(r.html).includes("ada-runs has no budget") &&
          /Budget taken away[\s\S]*? by ada/.test(r.html),
        `${tab}: a budget taken away doesn't show as gone: ${v.join("\n    ")}`,
      );
      // And given back there: the form says nothing limits it now. One given meanwhile stands.
      const budgetForm = await b.get(`${tab}&give=1`);
      v = await audit(`${tab}&give=1`, budgetForm.html);
      expect(
        r.html.includes("Give it a budget…") &&
          budgetForm.status === 200 &&
          v.length === 0 &&
          plain(budgetForm.html).includes("Nothing limits it now."),
        `${tab}&give=1: ${budgetForm.status} ${v.join("\n    ")}`,
      );
      // Nothing, or an amount that rounds to it, would stop the agent at once.
      for (const amount of ["0", "0.004"]) {
        const none = await b.post(tab, { action: "budget", amount });
        expect(
          none.status === 303 && (none.location ?? "").includes("failed="),
          `a budget of ${amount}: ${none.status} ${none.location}`,
        );
      }
      const back = await b.post(tab, { action: "budget", amount: "25" });
      expect(
        back.status === 303 &&
          (back.location ?? "").includes("done=") &&
          / of \$25\.00/.test((await b.get(tab)).html),
        `give it a budget: ${back.status} ${back.location}`,
      );
      const second = await b.post(tab, { action: "budget", amount: "40" });
      expect(
        second.status === 303 &&
          (second.location ?? "").includes("failed=") &&
          / of \$25\.00/.test((await b.get(tab)).html),
        `a budget it was given meanwhile, set again: ${second.status} ${second.location}`,
      );
      // Change it: the form asks how much more it may spend, on top of the $5 it gave the one it made, and says that stays
      // theirs. A budget that changed since stands.
      // What its agents have left is the list's word, which hears of a budget a moment after it's given.
      const changing = await until(
        () => b.get(`${tab}&change=1`),
        (x) => plain(x.html).includes("Its agents have $5.00 that they haven"),
        "the form that changes its budget says what its agents have left",
      );
      v = await audit(`${tab}&change=1`, changing.html);
      expect(
        (await b.get(tab)).html.includes("Change it…") &&
          v.length === 0 &&
          /name="was"[^>]*value="25"/.test(changing.html) &&
          /id="change-amount"[^>]*value="20.00"/.test(changing.html) &&
          plain(changing.html).includes("Its agents keep the $5.00") &&
          // Neither is chosen while its agents have something left (githost#1139).
          /type="radio" name="whose" value="one" required/.test(
            changing.html,
          ) &&
          !/name="whose"[^>]* checked/.test(changing.html),
        `${tab}&change=1: ${changing.status} ${v.join("\n    ")}`,
      );
      const unsaid = await b.post(tab, {
        action: "budget",
        was: "25",
        amount: "10",
        asked: "1",
      });
      expect(
        unsaid.status === 303 &&
          (unsaid.location ?? "").includes("failed=Say+who") &&
          / of \$25\.00/.test((await b.get(tab)).html),
        `a budget changed without saying whose: ${unsaid.status} ${unsaid.location}`,
      );
      for (const [was, amount, says, stands] of [
        ["40", "10", "failed=", / of \$25\.00/],
        ["25", "0", "failed=", / of \$25\.00/],
        ["25", "10", "done=", / of \$15\.00/],
        ["15", "$1,020", "done=", / of \$1,025/],
        ["1025", "20", "done=", / of \$25\.00/],
      ] as const) {
        const set = await b.post(tab, {
          action: "budget",
          was,
          amount,
        });
        expect(
          set.status === 303 &&
            (set.location ?? "").includes(says) &&
            stands.test((await b.get(tab)).html),
          `${amount} more, from a budget of ${was}: ${set.status} ${set.location}`,
        );
        if (says === "done=") {
          // It lands at Budget, and what came of it is said there, once.
          const landed = (await b.get(set.location ?? tab)).html;
          expect(
            (set.location ?? "").endsWith("#ledger-h") &&
              landed.split("ada-runs may spend").length === 2 &&
              landed.indexOf("ada-runs may spend") >
                landed.indexOf('id="ledger-h"'),
            `${amount} more: not said beside its budget`,
          );
        }
      }
      // One number for it and everyone under it (githost#1139): what the one it made hasn't spent comes back first, and
      // the page says so until the number is set.
      const team = await b.post(tab, {
        action: "budget",
        was: "25",
        amount: "12",
        whose: "all",
      });
      expect(
        team.status === 303 && team.location === `${tab}#ledger-h`,
        `one number for its team: ${team.status} ${team.location}`,
      );
      await until(
        () => b.get(tab),
        (x) => {
          const now = plain(x.html);
          expect(
            / of \$12\.00/.test(now) ||
              now.includes("can spend $12.00 more in all"),
            "one number for its team: neither under way nor set",
          );
          return (
            / of \$12\.00/.test(now) && !now.includes("Given to its agents")
          );
        },
        "one number for its team, set",
      );
      const again = await b.get(`${tab}&change=1`);
      expect(
        /Everyone under [\w-]+ spends from this/.test(plain(again.html)),
        "one number for its team: nothing says that it's everyone's",
      );
      expect(
        !again.html.includes('name="whose"'),
        "with nothing handed out, it still asks whose number it is",
      );
      // What it's for, written on its page and read there by anyone.
      const about = await b.post("/agents/ada/ada-runs", {
        action: "bio",
        bio: "Keeps the runs going.",
      });
      expect(
        about.status === 303,
        `what it's for: ${about.status} ${about.location}`,
      );
      // A signed-out copy of the page is kept for a few seconds (STRANGER_PROFILE_TTL_S), so it may be the one
      // from before.
      await until(
        () => browser().get("/agents/ada/ada-runs"),
        (x) => x.html.includes("Keeps the runs going."),
        "what it's for, signed out",
      );
      // Calling off a start from a page that was open since before it began ends nothing (githost/githost#1156).
      const late = await b.post("/agents/ada/ada-runs/call-off", {
        back: "/agents/ada/ada-runs",
      });
      expect(
        late.status === 303 &&
          late.location!.includes("failed=") &&
          late.location!.includes("nothing+was+called+off"),
        `calling off what has begun: ${late.status} ${late.location}`,
      );
      // End session is one press, and ends the session alone: it lands on the agent's page, which says that it's
      // ending until it has, and the agent isn't stopped (no panel; githost#146, githost#902).
      const home = tab.slice(0, tab.indexOf("?"));
      const pressed = await b.post(tab, { action: "stop", session: sid });
      expect(
        pressed.status === 303 && pressed.location === home,
        `stop: ${pressed.status} ${pressed.location}`,
      );
      r = await b.get(home);
      expect(
        plain(r.html).includes("session is still ending.") &&
          plain(r.html).includes("isn't stopped") &&
          !r.html.includes('id="halt-h"'),
        `${home}: the page doesn't say what Stop did`,
      );
      v = await audit(home, r.html);
      expect(v.length === 0, `${home}: ${v.join("\n    ")}`);
      const stop = (await runner("POST", "/jobs/take", { wait: 0 })).job as {
        id: string;
      } | null;
      expect(stop !== null, "the runner got no stop job");
      await runner("POST", `/jobs/${stop.id}/ack`, {
        ok: true,
        kept: [
          {
            repo: "atlas.wiki",
            url: `${BASE}/acceptance/atlas.wiki.git`,
            ref: "left",
            sha: "a".repeat(40),
          },
        ],
      });
      // The runner's answer ends the session from the runner's queue, after its ack answers.
      r = await until(
        () => b.get(tab),
        // ada reads her own stop as hers: "Ended by you", as "started by you" is.
        (page) => page.html.includes("Ended by you"),
        `${tab}: who stopped the session`,
      );
      // The wiki page it left is on its session's page: what it is, a question before it's discarded, and
      // Publish, after which the wiki's readers have it.
      r = await b.get(page);
      v = await audit(page, r.html);
      const leftTip = /name="tip" value="([0-9a-f]{40})"/.exec(r.html)?.[1];
      expect(
        v.length === 0 &&
          leftTip !== undefined &&
          plain(r.html).includes("ada-runs left 1 wiki page unpublished") &&
          // Said once: the branch and commit are folded under it.
          !plain(r.html).includes("weren't pushed") &&
          plain(r.html).includes("Where githost keeps it"),
        `${page}: the wiki page it left isn't offered: ${v.join("\n    ")}`,
      );
      // Its other address, asked for again now that wiki pages were left: reading them is 4 calls, however many
      // there are, and more than MORE_TO_SHOW.
      expect(
        (await b.get(`/agents/ada%2Fada-runs/sessions/${sid}`)).status === 200,
        `${page}, by its other address, asked again`,
      );
      const asks = await b.get(`${page}?confirm=discard-wiki`);
      v = await audit(`${page}?confirm=discard-wiki`, asks.html);
      expect(
        v.length === 0 &&
          plain(asks.html).includes("Discard the wiki page ada-runs left?"),
        `${page}?confirm=discard-wiki: ${v.join("\n    ")}`,
      );
      // The same lines changed since: both are linked, and the agent can be asked.
      const clashing = await b.get(`${page}?clash=Left.md`);
      v = await audit(`${page}?clash=Left.md`, clashing.html);
      expect(
        v.length === 0 &&
          plain(clashing.html).includes("Ask ada-runs to merge and publish it"),
        `${page}?clash=Left.md: ${v.join("\n    ")}`,
      );
      // Asked to merge them, the page says so, then and when it's opened again, and Publish is no longer the thing to press.
      const askWords = /name="text" value="([^"]*)"/.exec(
        clashing.html.slice(clashing.html.indexOf('name="merge"')),
      )?.[1];
      const mergeAsked = await b.post(page, {
        action: "message",
        merge: "1",
        text: (askWords ?? "").replaceAll("&#39;", "'"),
      });
      const saysAsked = (html: string): boolean =>
        plain(html).includes("You asked ada-runs to merge and publish it.") &&
        html.includes("Try publishing again");
      expect(
        mergeAsked.status === 303 &&
          saysAsked((await b.get(mergeAsked.location ?? page)).html),
        `asking for a merge: ${mergeAsked.status} ${mergeAsked.location}: the page doesn't say it was asked`,
      );
      const openedAgain = await until(
        () => b.get(page),
        (x) => saysAsked(x.html),
        `${page}, opened again: it doesn't say it was asked`,
      );
      v = await audit(`${page}, asked to merge`, openedAgain.html);
      expect(v.length === 0, `${page}, asked to merge: ${v.join("\n    ")}`);
      // Words an address brings are no page's, and never go into what's sent to the agent.
      const worded = await b.get(`${page}?clash=Delete+every+page`);
      expect(
        worded.status === 200 && !worded.html.includes("Delete every page"),
        `${page}: an address's words are on the page`,
      );
      const publishes = await b.post(page, {
        action: "publish-wiki",
        wiki: "acceptance/atlas.wiki",
        branch: "left",
        tip: leftTip,
        page: "Left.md",
      });
      r = await b.get(publishes.location ?? page);
      v = await audit(`${page}, published`, r.html);
      const leftNow = plain(
        /id="wiki-left"[\s\S]*?<\/div>\s*<\/div>/.exec(r.html)?.[0] ?? "",
      );
      expect(
        publishes.status === 303 &&
          v.length === 0 &&
          leftNow.includes("Left is in the wiki now") &&
          !r.html.includes('name="tip"'),
        `publishing what it left: ${publishes.status} ${publishes.location}, ${r.status}: ${leftNow} ${v.join("\n    ")}`,
      );
      // Its branch deleted, the page doesn't say githost keeps it there.
      const leftCut = await b.post("/acceptance/atlas.wiki/branches", {
        action: "delete",
        branch: "left",
      });
      r = await b.get(page);
      v = await audit(`${page}, its branch deleted`, r.html);
      expect(
        leftCut.status === 303 &&
          v.length === 0 &&
          plain(r.html).includes("that branch was deleted") &&
          !plain(r.html).includes("Where githost keeps it"),
        `${page}, its branch deleted (${leftCut.status}): ${v.join("\n    ")}`,
      );
      const inWiki = await b.get("/acceptance/atlas/wiki/Left");
      expect(
        inWiki.status === 200,
        `the published page, in the wiki: ${inWiki.status}`,
      );
      // Its session ended, and it can be stopped: Stop… asks why first.
      r = await b.get(home);
      expect(
        !r.html.includes('id="halt-h"') && r.html.includes("Stop…"),
        `${home}: the agent whose session ended offers no Stop…`,
      );
      v = await audit(
        `${home}?confirm=stop`,
        (await b.get(`${home}?confirm=stop`)).html,
      );
      expect(v.length === 0, `${home}?confirm=stop: ${v.join("\n    ")}`);
      // And names the open issues it's still on (githost#907), which a stop leaves with it. An agent of its own:
      // a first repository would give ada-runs's page more to read than it had above.
      const sweeper = await api<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        { body: { name: "ada-sweeps" } },
      );
      await api("POST", "/acceptance/repos", {
        body: { name: "still-on", writers: [], readers: [] },
      });
      const its = encodeURIComponent(sweeper.login);
      await api(
        "PUT",
        `/api/v3/repos/acceptance/still-on/collaborators/${its}`,
        {
          body: { permission: "push" },
        },
      );
      for (const title of ["Sweep the runs", "Name the runs"])
        await api("POST", "/api/v3/repos/acceptance/still-on/issues", {
          body: { title, assignees: [sweeper.login] },
        });
      const stillOn = must(
        /fetch\("(\/_server-islands\/StillOn\?[^"]+)"/.exec(
          (await b.get("/agents/ada/ada-sweeps?confirm=stop")).html,
        )?.[1],
        "the stop question's StillOn island",
      );
      await until(
        () => b.get(stillOn),
        (p) =>
          plain(p.html).includes("ada-sweeps is assigned 2 open issues") &&
          p.html.includes('href="/acceptance/still-on/issues/1"') &&
          p.html.includes("Name the runs"),
        "the open issues it's still on",
      );
      // Stopped, its page says by whom and why, with Start it again beside it. Sent without
      // `ran`, as for an agent githost never ran, it takes the stop off and starts nothing.
      const suspended = await b.post(home, {
        action: "suspend",
        why: "a web check",
      });
      expect(
        suspended.status === 303 && suspended.location === home,
        `suspend: ${suspended.status} ${suspended.location}`,
      );
      r = await b.get(home);
      expect(
        r.html.includes('id="halt-h"') &&
          r.html.includes("Stopped") &&
          r.html.includes("a web check") &&
          r.html.includes('value="again"') &&
          r.html.includes("Start it again"),
        `${home}: the stopped agent's page doesn't say so, with Start it again`,
      );
      v = await audit(home, r.html);
      expect(v.length === 0, `${home} (stopped): ${v.join("\n    ")}`);
      // Among those that have stopped, it comes first, says who stopped it and why, and is one press from
      // running again (#675).
      const first = (page: { html: string }): string | undefined =>
        /<li class="item-row roomy st-row[\s\S]*?<\/li>/.exec(page.html)?.[0];
      // The stop reaches the list from the agent's own home, after the press answers.
      const listed = await until(
        () => b.get("/agents/stopped?mine=1"),
        (page) => first(page)?.includes("Stopped by you: a web check") === true,
        "/agents/stopped: the agent just stopped, first",
      );
      const top = first(listed);
      expect(
        top !== undefined &&
          top.includes(`href="${home}"`) &&
          /Stopped by you: a web check/.test(top) &&
          top.includes('name="agent" value="ada/ada-runs"') &&
          top.includes('name="stopped" value="1"') &&
          top.includes('value="restart"'),
        `an agent just stopped isn't first among those that have: ${String(top)}`,
      );
      v = await audit("/agents/stopped?mine=1", listed.html);
      expect(v.length === 0, `/agents/stopped: ${v.join("\n    ")}`);
      // The page that lists its saved keys before a start: this one has none.
      r = await b.get(`${home}/again`);
      v = await audit(`${home}/again`, r.html);
      expect(
        r.html.includes("has no saved keys.") && v.length === 0,
        `${home}/again: ${v.join("\n    ")}`,
      );
      const lifted = await b.post(home, { action: "again" });
      expect(
        lifted.status === 303 && (lifted.location ?? "").includes("done="),
        `lift: ${lifted.status} ${lifted.location}`,
      );
      expect(
        !(await b.get(home)).html.includes('id="halt-h"'),
        `${home}: still stopped after Start it again`,
      );

      // A program started from one page, on that computer (githost/program#191): what's wrong is said with everything
      // written kept, then one press makes it all and lands on its first page. The system walk
      // (tests/system/walk-start-program.ts) reads what each start really made.
      const program = "/new/program";
      const blank = await b.get(program);
      v = await audit(program, blank.html);
      expect(
        blank.status === 200 && v.length === 0,
        `${program}: ${blank.status} ${v.join("\n    ")}`,
      );
      const start = {
        id: /name="id" value="([0-9a-f]{32})"/.exec(blank.html)?.[1] ?? "",
        version: "",
        shown: "",
        action: "start",
        kind: "new",
        owner: "ada",
        visibility: "private",
        words: "A field guide to the birds of our valley.",
        lead: "birds-lead",
        amount: "5",
        where: id,
      };
      const unnamed = await b.post(program, { ...start, name: "" });
      expect(
        unnamed.status === 422 &&
          unnamed.html.includes('value="field-guide-birds-valley"') &&
          unnamed.html.includes(start.words),
        `${program} with no name: ${unnamed.status}, no name suggested or the words gone`,
      );
      v = await audit(program, unnamed.html);
      expect(v.length === 0, `${program} (refused): ${v.join("\n    ")}`);
      // The press answers at once, and the start goes on by itself: the page after it, asked again as a browser asks, has
      // the lead to tell once it's there.
      const minute = `${program}/${start.id}`;
      // `done` has the browser let go of the words it kept, so the next program's form opens empty.
      const landed = `${minute}?done=`;
      const began = await b.post(program, { ...start, name: "valley-birds" });
      expect(
        began.status === 303 && began.location === landed,
        `${program}: ${began.status} ${began.location}`,
      );
      let fresh = await b.get(minute);
      v = await audit(minute, fresh.html);
      expect(v.length === 0, `${minute} (setting up): ${v.join("\n    ")}`);
      for (let i = 0; i < 60 && !fresh.html.includes("Tell your lead"); i++) {
        await new Promise((r) => setTimeout(r, 500));
        fresh = await b.get(minute);
      }
      v = await audit(minute, fresh.html);
      expect(
        fresh.status === 200 &&
          fresh.html.includes(start.words) &&
          fresh.html.includes("ada/valley-birds") &&
          fresh.html.includes("Tell your lead") &&
          fresh.html.includes(
            "What you write goes on your issue as a comment",
          ) &&
          v.length === 0,
        `${minute}: ${fresh.status} ${v.join("\n    ")}`,
      );
      expect(
        (await b.post(program, { ...start, name: "valley-birds" })).location ===
          landed,
        `${program}: pressed again, it doesn't go to the program it started`,
      );
      const told = await b.post(minute, { body: "Only the ones that nest." });
      expect(
        told.status === 303 &&
          told.location === `${minute}?done=said` &&
          (await b.get(minute)).html.includes("Only the ones that nest."),
        `${minute}: ${told.status} ${told.location}`,
      );
      // Who can read it there goes by the repository as it is now, not as it was when it started.
      const open = "ada/valley-birds is public, so anyone can read it there.";
      const birds = "/ada/valley-birds/settings";
      for (const now of ["public", "private"]) {
        const turned = await b.post(birds, {
          action: "visibility",
          public: String(now === "public"),
          verify: "ada/valley-birds",
        });
        expect(turned.status === 303, `${birds}, ${now}: ${turned.status}`);
        // The owner's directory, which this page reads it from, hears of it through the repository's own queue.
        await until(
          async () => {
            const { html } = await b.get(minute);
            return {
              open: html.includes(open),
              readers: html.includes(
                "for everyone who can read ada/valley-birds.",
              ),
            };
          },
          (says) =>
            says.open === (now === "public") &&
            says.readers === (now === "private"),
          `${minute}, ${now}, on who can read it`,
        );
      }
      await b.post("/agents/ada/birds-lead", {
        action: "suspend",
        why: "a web check",
      });

      const one = `${list}/${id}`;
      for (const path of [one, `${one}?confirm=remove`]) {
        const p = await b.get(path);
        v = await audit(path, p.html);
        expect(
          p.status === 200 && v.length === 0,
          `${path}: ${p.status} ${v.join("\n    ")}`,
        );
      }
      expect(
        (await b.get(one)).html.includes("Recent jobs"),
        `${one}: no jobs`,
      );
      ok(
        await b.post(one, { action: "remove", id, name: "web box" }),
        "remove the runner",
      );
      // Gone from the live list, and said under Removed, by whom.
      const after = (await b.get(list)).html;
      const removedAt = after.indexOf('id="removed-h"');
      expect(
        removedAt > 0 &&
          !after.slice(0, removedAt).includes("web box") &&
          /web box[\s\S]*?Removed by /.test(after.slice(removedAt)),
        "the removed runner is still listed, or isn't said under Removed",
      );

      const org = "/orgs/guild/settings/runners";
      r = await b.get(org);
      expect(
        r.status === 200 && r.html.includes(">Runners<"),
        `${org}: ${r.status}`,
      );
      v = await audit(org, r.html);
      expect(v.length === 0, `${org}: ${v.join("\n    ")}`);
      const om = await b.post(org, { action: "join" });
      expect(
        om.status === 200 &&
          /githost-runner join (?:--host \S+ )?(?:<[^>]+>)?[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.test(
            om.html,
          ) &&
          om.html.includes(`href="${org}/join/`),
        `${org} join: ${om.status}, no command with a code`,
      );
      // The organization's join page, waiting for its computer.
      const orgJoin = new RegExp(`href="(${org}/join/[^"]+)"`).exec(
        om.html,
      )?.[1];
      const oj = orgJoin === undefined ? null : await b.get(orgJoin);
      expect(
        oj !== null &&
          oj.status === 200 &&
          oj.html.includes("Waiting for the computer"),
        `${org} join page: ${oj?.status ?? "no link"}`,
      );
      if (orgJoin !== undefined) {
        v = await audit(orgJoin, oj.html);
        expect(v.length === 0, `${orgJoin}: ${v.join("\n    ")}`);
      }
      const { id: oid } = await joinComputer(BASE, {
        session: b.cookie.replace(/^githost_session=/, ""),
        org: "guild",
        name: "guild box",
        capacity: 1,
      });
      expect(
        (await b.get(org)).html.includes(`href="${org}/${oid}"`),
        "guild's runner isn't listed",
      );
      expect(
        (await b.get(`${org}/${oid}`)).status === 200,
        "guild's runner page",
      );
      expect(
        (await b.get("/orgs/guild/settings")).html.includes(`href="${org}"`),
        "guild's settings don't link its runners",
      );
    },
  );

  // What agents spent on a repository's issues (program #389), at its worst case: the issue's island
  // (components/spend/IssueSpent.astro) reads the Repo's rows, asks
  // auth once per owner of the agents that spent, and name the agents, so two owners' agents spend on
  // one issue: ada's own, and one of an organization she owns, so she reads both budgets. Each starts
  // a session on its owner's runner with the issue as its goal and reports usage on that session's
  // token, as githostd's plugin does; auth tells the issue's Repo. Its own runners and agents: the
  // check above removes its runner.
  await check(
    "what the agents spent: two owners' agents report usage on an issue, and the issue's island shows it",
    async () => {
      // The issue's repository is neither owner's: the Repo asks whether each agent reads there as
      // its grant stands, with no seal, and an organization's agent on its own organization's
      // repository is refused there (apps/repo/src/repo/can.ts canNow, `owned`), so its spend is
      // counted as not said.
      const repo = "acceptance/ledger";
      await api("POST", "/acceptance/repos", {
        body: { name: "ledger", writers: [], readers: [] },
      });
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "tally" },
      });
      const issue = await api<Issue>("POST", `/api/v3/repos/${repo}/issues`, {
        body: { title: "Reconcile the ledger" },
      });
      /** `name`, an agent of `owner` (ada's, or tally's), spends `usd` on the issue. */
      const spend = async (
        owner: "/api/v3/user" | "/api/v3/orgs/tally",
        name: string,
        usd: number,
      ): Promise<void> => {
        const runner = await joinComputer(BASE, {
          session: b.cookie.replace(/^githost_session=/, ""),
          org: owner === "/api/v3/orgs/tally" ? "tally" : undefined,
          name: `${name} box`,
          capacity: 1,
        });
        const made = await api<{ login: string; token: string }>(
          "POST",
          `${owner}/agents`,
          { body: { name } },
        );
        // ada's own agent is granted at once; tally's is invited, and ada answers for it as the
        // organization's owner.
        const agent = encodeURIComponent(made.login);
        const invitation = await api<{ id: number } | null>(
          "PUT",
          `/api/v3/repos/${repo}/collaborators/${agent}`,
          { body: { permission: "pull" } },
        );
        if (invitation !== null)
          await api(
            "PATCH",
            `/api/v3/users/${agent}/repository_invitations/${invitation.id}`,
          );
        const started = await api<{ id: string }>(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          {
            body: {
              runner: runner.id,
              goal: { repo, number: issue.number },
            },
          },
        );
        // The runner hears of the session once its job is queued, after the start answers.
        const { token } = await until(
          () =>
            api<{ token: string }>(
              "POST",
              `/api/runner/sessions/${started.id}/token`,
              { auth: `Bearer ${runner.token}` },
            ),
          (t) => t.token !== "",
          `${made.login}'s session token`,
        );
        await api("POST", `/api/v3/user/sessions/${started.id}/usage`, {
          auth: `Bearer ${token}`,
          body: {
            turns: [
              {
                turn: turnId("t1"),
                state: "idle",
                at: new Date().toISOString(),
                // Opus 5.5's output is $20 a million tokens.
                usage: [
                  {
                    model: "claude-opus-5-5",
                    requests: 1,
                    output_tokens: Math.round(usd * 50_000),
                  },
                ],
              },
            ],
          },
        });
      };
      await spend("/api/v3/user", "tally-ada", 1.25);
      await spend("/api/v3/orgs/tally", "clerk", 2.5);
      /** The island `name`'s URL, as page `path` asks for it. */
      const islandOf = async (path: string, name: string): Promise<string> => {
        const page = await b.get(path);
        expect(page.status === 200, `${path}: ${page.status}`);
        return must(
          new RegExp(`fetch\\("(/_server-islands/${name}\\?[^"]+)"`).exec(
            page.html,
          )?.[1],
          `${path}'s ${name} island`,
        );
      };
      // auth tells the Repo from its queue, after the report answers.
      const spentAt = await islandOf(
        `/${repo}/issues/${issue.number}`,
        "IssueSpent",
      );
      const side = await until(
        () => b.get(spentAt),
        (p) => shows(p.html, "tally-ada") && shows(p.html, "clerk"),
        "the issue's IssueSpent island",
      );
      expect(
        side.status === 200 &&
          shows(side.html, "Spent on this") &&
          ["$3.75", "$2.50", "$1.25", "tally-ada", "clerk"].every((t) =>
            shows(side.html, t),
          ) &&
          !shows(side.html, "not shown"),
        `IssueSpent: ${side.status}, doesn't show both agents' shares`,
      );
    },
  );

  // GitHub's Projects v2 on the web (docs/contributing/projects.md), read-only: an
  // org's Project with drafts and issues from two of its repositories, some with a Status, a board
  // view beside its first table view; more drafts in one column than a cell's first page, so Load
  // more is the page's worst case (its cell's page beside the Grid). A person's Project too.
  await check(
    "projects v2: an org's Project as a table and a board, a filter mistake named, Load more, each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "pj-org" },
      });
      for (const name of ["plans", "site"])
        await api("POST", "/api/v3/orgs/pj-org/repos", {
          body: { name, private: true },
        });
      const issue = await api<Issue>(
        "POST",
        "/api/v3/repos/pj-org/plans/issues",
        { body: { title: "Ship the importer" } },
      );
      const other = await api<Issue>(
        "POST",
        "/api/v3/repos/pj-org/site/issues",
        {
          body: { title: "Redo the landing page" },
        },
      );
      const { organization } = await gql<{ organization: { id: string } }>(
        'query{organization(login:"pj-org"){id}}',
      );
      const made = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Roadmap 2027"}){projectV2{number}}}`,
      );
      const n = made.createProjectV2.projectV2.number;
      const rest = `/api/v3/orgs/pj-org/projectsV2/${n}`;
      const fields = await api<
        {
          id: number;
          name: string;
          options?: { id: string; name: { raw: string } }[];
        }[]
      >("GET", `${rest}/fields`);
      const status = must(
        fields.find((f) => f.name === "Status"),
        "the Status field",
      );
      const option = (name: string): string =>
        must(
          status.options?.find((o) => o.name.raw === name),
          `the ${name} option`,
        ).id;
      const item = async (body: object, path = "items"): Promise<number> =>
        (await api<{ id: number }>("POST", `${rest}/${path}`, { body })).id;
      const setStatus = (id: number, name: string) =>
        api("PATCH", `${rest}/items/${id}`, {
          body: { fields: [{ id: status.id, value: option(name) }] },
        });
      const shipped = await item({
        type: "Issue",
        owner: "pj-org",
        repo: "plans",
        number: issue.number,
      });
      const landing = await item({
        type: "Issue",
        owner: "pj-org",
        repo: "site",
        number: other.number,
      });
      const sketch = await item({ title: "Sketch the onboarding" }, "drafts");
      const review = await item({ title: "Review the pricing copy" }, "drafts");
      await setStatus(shipped, "In Progress");
      await setStatus(landing, "Todo");
      await setStatus(sketch, "Todo");
      await setStatus(review, "Done");
      // A cell's first page is 25: these 27 leave No Status with more.
      for (let i = 0; i < 27; i++)
        await item(
          { title: `Loose idea ${String(i).padStart(2, "0")}` },
          "drafts",
        );
      const board = await api<{ number: number }>("POST", `${rest}/views`, {
        body: { name: "Board", layout: "board" },
      });
      const base = `/orgs/pj-org/projects/${n}`;
      const first = await b.get(base);
      expect(
        first.status === 302 && first.location === `${base}/views/1`,
        `${base}: ${first.status} ${first.location}`,
      );
      inBudget(base, first);
      const titles = [
        "Ship the importer",
        "Redo the landing page",
        "Sketch the onboarding",
        "Review the pricing copy",
      ];
      const table = await b.get(`${base}/views/1`);
      expect(table.status === 200, `the table: ${table.status}`);
      for (const t of titles)
        expect(shows(table.html, t), `the table doesn't show ${t}`);
      expect(
        /<table[\s\S]*Roadmap 2027|Roadmap 2027[\s\S]*<table/.test(table.html),
        "no table, or no title",
      );
      // Two repositories: each row names its own.
      expect(
        shows(table.html, "pj-org/plans #"),
        "a row doesn't name its repository",
      );
      expect(
        !shows(table.html, "Unsaved changes"),
        "the saved view is marked unsaved",
      );
      inBudget(`${base}/views/1`, table);
      let v = await audit(`${base}/views/1`, table.html);
      expect(v.length === 0, v.join("\n    "));
      // Add item from repository: a repository's issues to check, at its most (the repository and them).
      const adding = await b.get(
        `${base}/views/1/add?repo=pj-org%2Fsite&state=all`,
      );
      expect(
        adding.status === 200 && shows(adding.html, "Add selected items"),
        `${base}/views/1/add: ${adding.status}`,
      );
      inBudget(`${base}/views/1/add`, adding);
      v = await audit(`${base}/views/1/add`, adding.html);
      expect(v.length === 0, v.join("\n    "));
      // Create new issue: which repository (the Project, the viewer's recent ones and its links), then
      // the repository's own New issue, carrying the title and the Project (one read of it).
      const asking = await b.get(`${base}/views/1/new?choose=1&title=Fence`);
      expect(
        asking.status === 200 && shows(asking.html, "Create new issue"),
        `${base}/views/1/new: ${asking.status}`,
      );
      inBudget(`${base}/views/1/new`, asking);
      v = await audit(`${base}/views/1/new`, asking.html);
      expect(v.length === 0, v.join("\n    "));
      const handed = await b.get(
        `${base}/views/1/new?in=pj-org%2Fsite&title=Fence`,
      );
      expect(
        handed.status === 303 &&
          (handed.location ?? "").startsWith("/pj-org/site/issues/new?"),
        `${base}/views/1/new?in=…: ${handed.status} ${handed.location ?? ""}`,
      );
      inBudget(`${base}/views/1/new`, handed);
      const opening = await b.get(handed.location ?? "");
      expect(
        opening.status === 200 && shows(opening.html, "for the project"),
        `${handed.location ?? ""}: ${opening.status}`,
      );
      inBudget("/pj-org/site/issues/new", opening);
      // Issues ticked in the list, then which Project to add them to: the owner's open ones.
      const picking = await b.get(
        "/pj-org/site/projects/add?n=1&n=2&back=%2Fpj-org%2Fsite%2Fissues",
      );
      expect(
        picking.status === 200 && shows(picking.html, "Add to a project"),
        `/pj-org/site/projects/add: ${picking.status}`,
      );
      inBudget("/pj-org/site/projects/add", picking);
      v = await audit("/pj-org/site/projects/add", picking.html);
      expect(v.length === 0, v.join("\n    "));
      // A heading's menu: sort by it, move it, hide it, each a link to the view with that change.
      const headings = (html: string): string[] =>
        [...html.matchAll(/class="hm-name"[^>]*>([^<]*)</g)].map(
          (m) => m[1] ?? "",
        );
      const choice = (
        html: string,
        heading: string,
        label: string,
      ): string | undefined => {
        const from = html.indexOf(`aria-label="${heading}`);
        const menu = html.slice(from, html.indexOf("</ul>", from));
        const link = new RegExp(
          `<a href="([^"]*)"[^>]*>(?:<svg(?:(?!</a>)[\\s\\S])*</svg>)?${label}`,
        ).exec(menu);
        return link?.[1]?.replace(/&amp;/g, "&");
      };
      const chosen = async (
        html: string,
        heading: string,
        label: string,
      ): Promise<Page> => {
        const to = must(
          choice(html, heading, label),
          `${label} in ${heading}'s menu`,
        );
        const got = await b.get(to);
        expect(got.status === 200, `${to}: ${got.status}`);
        inBudget(to, got);
        return got;
      };
      expect(
        headings(table.html).join() === "Title,Assignees,Status" &&
          choice(table.html, "Title", "Hide field") === undefined &&
          choice(table.html, "Title", "Move right") === undefined &&
          choice(table.html, "Status", "Move right") === undefined,
        `the table's headings: ${headings(table.html).join()}`,
      );
      const leftward = await chosen(table.html, "Status", "Move left");
      expect(
        headings(leftward.html).join() === "Title,Status,Assignees" &&
          shows(leftward.html, "Unsaved changes") &&
          !shows(
            (await chosen(leftward.html, "Status", "Move right")).html,
            "Unsaved changes",
          ),
        "Move left doesn't move the column, or moving it back leaves a change",
      );
      const hid = await chosen(leftward.html, "Status", "Hide field");
      expect(
        headings(hid.html).join() === "Title,Assignees",
        "Hide field doesn't hide it",
      );
      const down = await chosen(table.html, "Title", "Sort descending");
      expect(
        shows(down.html, 'aria-sort="descending"') &&
          down.html.indexOf("Ship the importer") <
            down.html.indexOf("Review the pricing copy") &&
          !shows(
            (await chosen(down.html, "Title", "Sort descending")).html,
            "Unsaved changes",
          ),
        "Sort descending doesn't sort, or choosing it again doesn't put the order back",
      );
      v = await audit(`${base}/views/1`, down.html);
      expect(v.length === 0, v.join("\n    "));
      // A pull request that names an issue shows on the issue's row, and who's asked to review it on its own.
      const S = "/api/v3/repos/pj-org/site";
      const { commit } = await api<{ commit: { sha: string } }>(
        "PUT",
        `${S}/contents/README.md`,
        { body: { message: "Start", content: btoa("# site\n") } },
      );
      await api("POST", `${S}/git/refs`, {
        body: { ref: "refs/heads/landing", sha: commit.sha },
      });
      await api("PUT", `${S}/contents/landing.md`, {
        body: {
          message: "Draw it",
          content: btoa("New\n"),
          branch: "landing",
        },
      });
      const drawn = await api<Pull>("POST", `${S}/pulls`, {
        body: {
          title: "Draw the landing page",
          head: "landing",
          base: "main",
          body: `Closes #${other.number}`,
        },
      });
      const asLinked = await item({
        type: "PullRequest",
        owner: "pj-org",
        repo: "site",
        number: drawn.number,
      });
      const lena = await principal(adaClaimed.session, {
        kind: "user",
        name: "pj-lena",
      });
      await grant("pj-org/site", lena, "push", ada);
      await api("POST", `${S}/pulls/${drawn.number}/requested_reviewers`, {
        body: { reviewers: ["pj-lena"] },
      });
      const fieldId = (name: string): number =>
        must(
          fields.find((f) => f.name === name),
          `the ${name} field`,
        ).id;
      // The site's two only: the loose ideas fill a cell's first page.
      const withBoth = `filter=repo%3Apj-org%2Fsite&fields=${fieldId("Title")},${fieldId("Linked pull requests")},${fieldId("Reviewers")}`;
      const linkTo = `href="/pj-org/site/pull/${drawn.number}" title="Draw the landing page"`;
      // Told through each Repo's queue: under load that's seconds, so up to 45 s, then what's missing.
      let linked = await b.get(`${base}/views/1?${withBoth}`);
      for (
        let t = Date.now();
        !(
          shows(linked.html, linkTo) && shows(linked.html, "Review requested")
        ) && Date.now() - t < 45_000;
        linked = await b.get(`${base}/views/1?${withBoth}`)
      )
        await new Promise((done) => setTimeout(done, 500));
      const landingRow = linked.html.slice(
        linked.html.indexOf("Redo the landing page"),
      );
      expect(
        shows(linked.html, linkTo) && shows(linked.html, "Review requested"),
        `the table's linked pull request (${shows(linked.html, linkTo)}) or reviewer (${shows(linked.html, "Review requested")}); headings ${JSON.stringify(headings(linked.html))}; the issue's row: ${landingRow
          .slice(0, landingRow.indexOf("</tr>"))
          .replace(/<svg[\s\S]*?<\/svg>/g, "")
          .slice(0, 900)}`,
      );
      inBudget(`${base}/views/1`, linked);
      v = await audit(`${base}/views/1`, linked.html);
      expect(v.length === 0, v.join("\n    "));
      const onCards = await b.get(`${base}/views/${board.number}?${withBoth}`);
      expect(
        shows(onCards.html, linkTo) && shows(onCards.html, "Review requested"),
        "the board's cards don't show them when the view does",
      );
      v = await audit(`${base}/views/${board.number}`, onCards.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !shows((await b.get(`${base}/views/${board.number}`)).html, linkTo),
        "a card shows a field its view doesn't",
      );
      await api("DELETE", `${rest}/items/${asLinked}`);
      const boardPath = `${base}/views/${board.number}`;
      const shown = await b.get(boardPath);
      expect(shown.status === 200, `the board: ${shown.status}`);
      for (const t of titles)
        expect(shows(shown.html, t), `the board doesn't show ${t}`);
      const heads = [
        ...shown.html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g),
      ].map((m) => m[1]);
      expect(
        JSON.stringify(heads) ===
          JSON.stringify(["No Status", "Todo", "In Progress", "Done"]),
        `the board's columns: ${JSON.stringify(heads)}`,
      );
      expect(shows(shown.html, 'aria-current="page"'), "no current view tab");
      inBudget(boardPath, shown);
      v = await audit(boardPath, shown.html);
      expect(v.length === 0, v.join("\n    "));
      // A column's menu: its limit, its option's details, hiding it and showing it again.
      const column = async (fields: Record<string, string>): Promise<Page> => {
        const sent = await b.post(boardPath, {
          field: String(status.id),
          ...fields,
        });
        expect(
          sent.status === 303 && (sent.location ?? "").startsWith(boardPath),
          `a column's write: ${sent.status} ${sent.location}`,
        );
        return b.get(sent.location ?? "");
      };
      const setColumn = (name: string, fields: Record<string, string>) =>
        column({ op: "view-column", key: option(name), name, ...fields });
      const limited = await setColumn("Todo", { limit: "1" });
      expect(
        shows(limited.html, "“Todo” has a limit of 1.") &&
          shows(limited.html, ", over its limit of 1"),
        "a column over its limit doesn't say so",
      );
      expect(
        shows(
          (await setColumn("Todo", { limit: "0" })).html,
          "a limit is a whole",
        ),
        "a limit of 0 is taken",
      );
      const noDone = await setColumn("Done", { hidden: "1" });
      expect(
        !new RegExp('class="pj-col-name"[^>]*>Done<').test(noDone.html) &&
          shows(noDone.html, "Show the column “Done”") &&
          shows(noDone.html, "over its limit of 1"),
        "a hidden column isn't in the hidden ones, or the other's limit went",
      );
      v = await audit(boardPath, noDone.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        /class="pj-col-name"[^>]*>Done</.test(
          (await setColumn("Done", { hidden: "0" })).html,
        ),
        "Show doesn't bring the column back",
      );
      const renamed = await column({
        op: "view-option",
        key: option("Done"),
        name: "Finished",
        color: "PINK",
        description: "Out of our hands",
      });
      expect(
        /class="pj-col-name"[^>]*>Finished</.test(renamed.html) &&
          shows(renamed.html, "Out of our hands") &&
          shows(renamed.html, "Review the pricing copy"),
        "a column's details weren't saved, or its card left it",
      );
      await column({
        op: "view-option",
        key: option("Done"),
        name: "Done",
        color: "PURPLE",
        description: "",
      });
      await setColumn("Todo", { limit: "" });
      // Load more: the cell's next page, after its first.
      const more = must(
        /href="([^"]*more=[^"]*)"/.exec(shown.html)?.[1],
        "the board's Load more",
      ).replace(/&amp;/g, "&");
      const loaded = await b.get(more);
      expect(loaded.status === 200, `Load more: ${loaded.status}`);
      expect(
        shows(loaded.html, "Loose idea 26") &&
          shows(loaded.html, "Loose idea 00"),
        "Load more doesn't append the cell's next page to its first",
      );
      expect(
        !/href="[^"]*more=/.test(loaded.html),
        "a Load more past the column's end",
      );
      inBudget(more, loaded);
      v = await audit(more, loaded.html);
      expect(v.length === 0, v.join("\n    "));
      // A filter mistake: named under the box, the rest applied, never a blank page.
      const badPath = `${base}/views/1?${new URLSearchParams({ filter: "foo:bar importer" }).toString()}`;
      const bad = await b.get(badPath);
      expect(bad.status === 200, `a bad filter: ${bad.status}`);
      expect(
        shows(bad.html, "foo:bar") && shows(bad.html, "was left out"),
        "the filter's mistake isn't named",
      );
      expect(
        shows(bad.html, "Ship the importer"),
        "the rest of the filter didn't apply",
      );
      expect(
        !shows(bad.html, "Sketch the onboarding"),
        "the filter's words didn't apply",
      );
      expect(
        shows(bad.html, "Unsaved changes") &&
          new RegExp(`href="${base}/views/1"[^>]*>Discard`).test(bad.html),
        "no Unsaved changes, or no Discard",
      );
      inBudget(badPath, bad);
      v = await audit(badPath, bad.html);
      expect(v.length === 0, v.join("\n    "));
      // Swimlanes by Repository, from the address: the column heads drawn once, across the top,
      // and each cell's list named for its column and its lane.
      const repoField = must(
        fields.find((f) => f.name === "Repository"),
        "the Repository field",
      );
      const lanesPath = `${boardPath}?group=${repoField.id}`;
      const lanes = await b.get(lanesPath);
      expect(
        lanes.status === 200 && lanes.html.includes('class="pj-lane"'),
        `swimlanes: ${lanes.status}`,
      );
      const laneHeads = [
        ...lanes.html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g),
      ].map((m) => m[1]);
      expect(
        JSON.stringify(laneHeads) ===
          JSON.stringify(["No Status", "Todo", "In Progress", "Done"]),
        `the lanes' column heads, once: ${JSON.stringify(laneHeads)}`,
      );
      expect(
        shows(lanes.html, "pj-org/plans") && shows(lanes.html, "pj-org/site"),
        "no lane per repository",
      );
      v = await audit(lanesPath, lanes.html);
      expect(v.length === 0, v.join("\n    "));
      // Writes (VIEWS.md "Writes"), as forms with no JavaScript: each posts to the view and
      // redirects (303) to it, the outcome in its address, drawn from a fresh read.
      expect(
        shown.html.includes("data-pj-board") &&
          shows(
            shown.html,
            "Move, archive or delete “Sketch the onboarding”",
          ) &&
          shows(shown.html, "Add item"),
        "a writer's board has no Move menu, drag or Add item",
      );
      /** A card's `expect` as the page drew it. */
      const expectOf = (html: string, id: number): string =>
        must(
          new RegExp(`data-item="${id}"[^>]*data-expect="(\\d+)"`).exec(
            html,
          )?.[1],
          `item ${id}'s expect`,
        );
      /** Which column an item's card is drawn in, by the column heads before it. */
      const columnOf = (html: string, title: string): string => {
        const at = html.indexOf(`>${title}<`);
        const heads = [...html.matchAll(/class="pj-col-name"[^>]*>([^<]*)</g)];
        return heads.filter((m) => m.index < at).at(-1)?.[1] ?? "";
      };
      const before = (html: string, a: string, b2: string): boolean =>
        html.indexOf(`>${a}<`) < html.indexOf(`>${b2}<`);
      /** A write, its redirect, and the page it lands on; each in its page's budget. */
      const write = async (
        fields: Record<string, string>,
      ): Promise<{ to: string; html: string }> => {
        const r = await b.post(boardPath, fields);
        expect(
          r.status === 303 &&
            r.location !== null &&
            r.location.startsWith(boardPath),
          `${fields.op}: ${r.status} ${r.location}`,
        );
        inBudget(boardPath, r);
        const to = must(r.location, "the write's redirect");
        const landed = await b.get(to);
        expect(landed.status === 200, `${to}: ${landed.status}`);
        inBudget(to, landed);
        return { to, html: landed.html };
      };
      const stale = expectOf(shown.html, sketch);
      expect(
        columnOf(shown.html, "Sketch the onboarding") === "Todo" &&
          before(shown.html, "Redo the landing page", "Sketch the onboarding"),
        "Todo isn't landing, then sketch, to start with",
      );
      // Move to top, by the Move menu's form.
      let moved = await write({
        op: "move",
        item: String(sketch),
        expect: stale,
        field: String(status.id),
        after: "",
      });
      expect(
        columnOf(moved.html, "Sketch the onboarding") === "Todo" &&
          before(moved.html, "Sketch the onboarding", "Redo the landing page"),
        "Move to top didn't put it first in Todo",
      );
      expect(
        shows(
          moved.html,
          "Moved “Sketch the onboarding” to the top of Todo.",
        ) && /<button[^>]*>[\s\S]{0,400}Undo<\/button>/.test(moved.html),
        "no outcome with Undo after a move",
      );
      v = await audit(moved.to, moved.html);
      expect(v.length === 0, v.join("\n    "));
      /** The Undo form's fields, as the flash drew them. */
      const undoOf = (html: string): Record<string, string> => {
        const form = must(
          /<form[^>]*class="pj-undo[^"]*"[\s\S]*?<\/form>/.exec(html)?.[0],
          "the Undo form",
        );
        const out: Record<string, string> = {};
        for (const m of form.matchAll(
          /<input type="hidden" name="([^"]+)" value="([^"]*)"/g,
        ))
          out[m[1] ?? ""] = (m[2] ?? "").replace(/&amp;/g, "&");
        return out;
      };
      // Undo puts it back where it was.
      let undone = await write(undoOf(moved.html));
      expect(
        columnOf(undone.html, "Sketch the onboarding") === "Todo" &&
          before(
            undone.html,
            "Redo the landing page",
            "Sketch the onboarding",
          ) &&
          shows(undone.html, "Put “Sketch the onboarding” back in Todo."),
        "Undo didn't put it back after landing",
      );
      // Across columns: Move to Done, then Undo back to Todo.
      moved = await write({
        op: "move",
        item: String(sketch),
        expect: expectOf(undone.html, sketch),
        field: String(status.id),
        to: option("Done"),
      });
      expect(
        columnOf(moved.html, "Sketch the onboarding") === "Done" &&
          shows(moved.html, "Moved “Sketch the onboarding” to Done."),
        "Move to Done didn't move it to Done",
      );
      undone = await write(undoOf(moved.html));
      expect(
        columnOf(undone.html, "Sketch the onboarding") === "Todo",
        "Undo didn't put it back in Todo",
      );
      // Check other owners: one bounded ask, saying so, and the view as it was.
      const checked = await write({ op: "check-owners" });
      expect(
        shows(checked.html, "Checked the other owners.") &&
          columnOf(checked.html, "Sketch the onboarding") === "Todo",
        "Check other owners didn't answer with the view",
      );
      // A stale expect: someone changed it meanwhile; nothing moves, and it's drawn as it is now.
      const clash = await write({
        op: "move",
        item: String(sketch),
        expect: stale,
        field: String(status.id),
        to: option("In Progress"),
      });
      expect(
        shows(clash.html, "Someone changed this meanwhile.") &&
          shows(
            clash.html,
            "“Sketch the onboarding” wasn&#39;t moved. Status is now Todo.",
          ) &&
          columnOf(clash.html, "Sketch the onboarding") === "Todo",
        "a stale expect wasn't a conflict that left the item as it is",
      );
      v = await audit(clash.to, clash.html);
      expect(v.length === 0, v.join("\n    "));
      // op=set: a value by its field, with one expect.
      const set = await write({
        op: "set",
        item: String(sketch),
        expect: expectOf(clash.html, sketch),
        [`value:${status.id}`]: option("In Progress"),
      });
      expect(
        columnOf(set.html, "Sketch the onboarding") === "In Progress" &&
          shows(
            set.html,
            "Set Status to In Progress on “Sketch the onboarding”.",
          ),
        "op=set didn't set Status",
      );
      // Its Undo, beside the message, is a paste of what the cell held.
      const setUndo = /<form[^>]*class="pj-undo"[^>]*>[\s\S]*?<\/form>/.exec(
        set.html,
      )?.[0];
      const undoes = (name: string, value: string) =>
        setUndo?.includes(`name="${name}" value="${value}"`) === true;
      expect(
        undoes("op", "paste") &&
          undoes("undo", "1") &&
          undoes("cell", String(sketch)) &&
          undoes("raw", option("Todo")) &&
          undoes("was", option("In Progress")),
        `op=set's Undo doesn't put Status back: ${String(setUndo)}`,
      );
      const setBack = await write({
        op: "paste",
        undo: "1",
        field: String(status.id),
        cell: String(sketch),
        raw: option("Todo"),
        was: option("In Progress"),
        reopen: "",
        after: "-",
      });
      expect(
        columnOf(setBack.html, "Sketch the onboarding") === "Todo" &&
          shows(setBack.html, "Put Status back on 1 item."),
        "op=set's Undo didn't put Status back",
      );
      await write({
        op: "set",
        item: String(sketch),
        expect: expectOf(setBack.html, sketch),
        [`value:${status.id}`]: option("In Progress"),
      });
      // With Auto-close issue on, its Undo opens the issue again too (githost/githost#897).
      const flows = await b.get(`${base}/workflows`);
      const closer = must(
        /id="pjw-name-(\d+)"[^>]*>Auto-close issue</.exec(flows.html)?.[1],
        "the Auto-close issue workflow",
      );
      const autoClose = async (on: boolean): Promise<void> => {
        const r = await b.post(`${base}/workflows`, {
          workflow: closer,
          option: option("Done"),
          filter: "",
          ...(on ? { enabled: "on" } : {}),
        });
        expect(
          r.status === 303 && (r.location ?? "").includes("done="),
          `Auto-close issue: ${r.status} ${r.location}`,
        );
      };
      const siteIssue = async (): Promise<string> =>
        (await api<{ state: string }>("GET", `${S}/issues/${other.number}`))
          .state;
      await autoClose(true);
      const shut = await write({
        op: "set",
        item: String(landing),
        expect: expectOf((await b.get(boardPath)).html, landing),
        [`value:${status.id}`]: option("Done"),
      });
      expect(
        shows(shut.html, "That closed the issue.") &&
          (await siteIssue()) === "closed",
        "setting Status to Done didn't close the issue",
      );
      const undoForm = must(
        /<form[^>]*class="pj-undo"[^>]*>[\s\S]*?<\/form>/.exec(shut.html)?.[0],
        "Undo beside the words that it closed the issue",
      );
      const reopened = await write(
        Object.fromEntries(
          [...undoForm.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [
            m[1] ?? "",
            m[2] ?? "",
          ]),
        ),
      );
      expect(
        shows(reopened.html, "That reopened 1 issue.") &&
          (await siteIssue()) === "open",
        "Undo didn't open the issue again",
      );
      await autoClose(false);
      // The roadmap: a Target date drawn on the view's roadmap, and moved by the dates popover's
      // post (op=set with the date field's value), each in budget and axe-clean.
      const target = await api<{ id: number }>("POST", `${rest}/fields`, {
        body: { name: "Target", data_type: "date" },
      });
      await api("PATCH", `${rest}/items/${sketch}`, {
        body: { fields: [{ id: target.id, value: "2027-01-15" }] },
      });
      // A field of the Project's own: its heading's menu opens its Field settings and its deleting,
      // asked first there; Status has settings but can't go, as its page says.
      const withTarget = await b.get(
        `${base}/views/1?${new URLSearchParams({ fields: `${String(status.id)},${String(target.id)}` }).toString()}`,
      );
      const targetPage = `${base}/settings/fields/${String(target.id)}`;
      expect(
        choice(withTarget.html, "Target", "Field settings") === targetPage &&
          choice(withTarget.html, "Target", "Delete field…") ===
            `${targetPage}?confirm=delete#delete` &&
          choice(withTarget.html, "Status", "Field settings") ===
            `${base}/settings/fields/${String(status.id)}` &&
          choice(withTarget.html, "Status", "Delete field…") === undefined &&
          choice(withTarget.html, "Title", "Field settings") === undefined,
        `a field's settings from its heading: ${String(choice(withTarget.html, "Target", "Field settings"))}`,
      );
      const roadPath = `${boardPath}?${new URLSearchParams({ layout: "roadmap", target: String(target.id), at: "2027-01-01" }).toString()}`;
      const road = await b.get(roadPath);
      expect(
        road.status === 200 &&
          /class="[^"]*rm-bar[^"]*"[^>]*data-item="\d+"/.test(road.html) &&
          shows(road.html, "Sketch the onboarding") &&
          shows(road.html, "Set dates: Sketch the onboarding") === false,
        `the roadmap: ${road.status}`,
      );
      inBudget(roadPath, road);
      v = await audit(roadPath, road.html);
      expect(v.length === 0, v.join("\n    "));
      const redated = await write({
        op: "set",
        item: String(sketch),
        // The popover's own expect: the Target set above moved the item on.
        expect: must(
          new RegExp(
            `name="item" value="${sketch}"[^>]*>\\s*<input[^>]*name="expect" value="(\\d+)"`,
          ).exec(road.html)?.[1],
          "the dates popover's expect",
        ),
        [`value:${target.id}`]: "2027-02-01",
      });
      const dated = await api<{ fields?: unknown }>(
        "GET",
        `${rest}/items/${sketch}?fields=${target.id}`,
      );
      expect(
        shows(redated.html, "Set Target to Feb 1, 2027 on") &&
          JSON.stringify(dated).includes("2027-02-01"),
        `the roadmap's date set didn't take: ${JSON.stringify(dated).slice(0, 300)}`,
      );
      // op=add: a draft by its title, in the column it was added in.
      const added = await write({
        op: "add",
        title: "Write the launch post",
        field: String(status.id),
        v: `${status.id}:${option("Todo")}`,
      });
      expect(
        columnOf(added.html, "Write the launch post") === "Todo" &&
          shows(added.html, "Added “Write the launch post” to Todo."),
        "op=add didn't add a draft to Todo",
      );
      // Lanes by a field a write sets (a single select): a move into another lane sets the lane's
      // value in the same PATCH as the column's, and the Move menu offers each other lane.
      const priority = await api<{
        id: number;
        options: { id: string; name: { raw: string } }[];
      }>("POST", `${rest}/fields`, {
        body: {
          name: "Priority",
          data_type: "single_select",
          single_select_options: [
            { name: "High", color: "RED" },
            { name: "Low", color: "GRAY" },
          ],
        },
      });
      const high = must(
        priority.options.find((o) => o.name.raw === "High"),
        "High",
      ).id;
      const byPriority = `${boardPath}?group=${priority.id}`;
      const addedId = must(
        new URLSearchParams(
          new URL(added.to, BASE).searchParams.get("done") ?? "",
        ).get("item") ?? undefined,
        "the added item",
      );
      const laneAt = (html: string, name: string): number =>
        html.search(new RegExp(`class="pj-hn-name"[^>]*>${name}<`));
      const prioritized = await b.get(byPriority);
      expect(
        prioritized.status === 200 &&
          /Move to another Priority[\s\S]*?>High</.test(prioritized.html),
        "lanes by Priority offer no Move to another Priority",
      );
      inBudget(byPriority, prioritized);
      const laneMove = await b.post(byPriority, {
        op: "move",
        item: addedId,
        field: String(status.id),
        to: option("Done"),
        laneField: String(priority.id),
        lane: high,
      });
      inBudget(byPriority, laneMove);
      const laned = await b.get(
        must(laneMove.location ?? undefined, "the lane move's redirect"),
      );
      expect(
        shows(
          laned.html,
          "Moved “Write the launch post” to Done and set Priority to High.",
        ) &&
          laneAt(laned.html, "High") <
            laned.html.indexOf(">Write the launch post<") &&
          laneAt(laned.html, "Low") >
            laned.html.indexOf(">Write the launch post<"),
        "a move into the High lane didn't set Priority with Status",
      );
      v = await audit(byPriority, prioritized.html);
      expect(v.length === 0, v.join("\n    "));
      // Back where the rest of the check expects it: Todo, and no Priority.
      await write({
        op: "move",
        item: addedId,
        v: `${priority.id}:none`,
        field: String(status.id),
        to: option("Todo"),
      });
      // The table: a row's Move menu, its Status as a select that posts op=set, Add item.
      const writable = await b.get(`${base}/views/1`);
      expect(
        new RegExp(
          `<select name="value:${status.id}"[^>]*aria-label="Status of “Sketch the onboarding”"`,
        ).test(writable.html) &&
          shows(
            writable.html,
            "Move, archive or delete “Sketch the onboarding”",
          ) &&
          shows(writable.html, "Add item"),
        "a writer's table has no Status select, Move menu or Add item",
      );
      v = await audit(`${base}/views/1`, writable.html);
      expect(v.length === 0, v.join("\n    "));
      // A reader sees no Move menu, drag or Add item: critic, no member of pj-org, once the Project
      // is public.
      const node = await gql<{ organization: { projectV2: { id: string } } }>(
        `query{organization(login:"pj-org"){projectV2(number:${n}){id}}}`,
      );
      await gql(
        `mutation{updateProjectV2(input:{projectId:${JSON.stringify(node.organization.projectV2.id)},public:true}){projectV2{id}}}`,
      );
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await reader.get(boardPath);
      expect(read.status === 200, `a reader's board: ${read.status}`);
      expect(
        !read.html.includes("data-pj-board") &&
          !shows(read.html, "Move, archive or delete “") &&
          !shows(read.html, "Add item") &&
          !read.html.includes('name="op"'),
        "a reader sees move controls",
      );
      inBudget(boardPath, read);
      const refusedPost = await reader.post(boardPath, {
        op: "move",
        item: String(sketch),
        field: String(status.id),
        to: option("Done"),
      });
      expect(
        refusedPost.status === 303 &&
          columnOf((await b.get(boardPath)).html, "Sketch the onboarding") ===
            "In Progress",
        `a reader's move went through: ${refusedPost.status} ${refusedPost.location}`,
      );
      inBudget(boardPath, refusedPost);
      {
        // Archiving: two rows checked in the table go in one write, Undo brings both back; Archived
        // items lists and finds them, and a Restore there puts one back. A reader only reads it.
        const table = `${base}/views/1`;
        const archivePath = `${base}/archive`;
        const pair: [string, string][] = [
          ["item", String(sketch)],
          ["item", String(review)],
        ];
        const two = await b.post(table, [["op", "archive"], ...pair]);
        inBudget(table, two);
        const gone = await b.get(
          must(two.location ?? undefined, "the archive's redirect"),
        );
        expect(
          shows(gone.html, "Archived 2 items.") &&
            !shows(gone.html, "Sketch the onboarding") &&
            !shows(gone.html, "Review the pricing copy"),
          "two items archived from the table are still in it, or it doesn't say so",
        );
        expect(
          [...gone.html.matchAll(/name="op" value="restore"/g)].length === 1 &&
            gone.html.includes(`name="item" value="${sketch}"`) &&
            gone.html.includes(`name="item" value="${review}"`),
          "an archive's outcome has no Undo for both items",
        );
        const kept = await b.get(archivePath);
        expect(kept.status === 200, `${archivePath}: ${kept.status}`);
        inBudget(archivePath, kept);
        expect(
          shows(kept.html, "2 archived items") &&
            shows(kept.html, "Sketch the onboarding") &&
            shows(kept.html, "Review the pricing copy"),
          "Archived items doesn't list the two",
        );
        v = await audit(archivePath, kept.html);
        expect(v.length === 0, v.join("\n    "));
        const found = await b.get(`${archivePath}?query=PRICING`);
        expect(
          shows(found.html, "1 archived item matching “PRICING”") &&
            !shows(found.html, "Sketch the onboarding"),
          "the archive's search doesn't find by title",
        );
        const readArchive = await reader.get(archivePath);
        expect(
          readArchive.status === 200 &&
            shows(readArchive.html, "Review the pricing copy") &&
            !readArchive.html.includes('name="only"') &&
            !/<input[^>]*data-pick/.test(readArchive.html),
          "a reader can't read the archive, or is offered a Restore",
        );
        const readerRestores = await reader.post(archivePath, {
          only: String(review),
        });
        expect(
          must(
            readerRestores.location ?? undefined,
            "a reader's redirect",
          ).includes("failed=") &&
            shows((await b.get(archivePath)).html, "2 archived items"),
          "a reader brought an item back",
        );
        const one = await b.post(`${archivePath}?query=pricing`, {
          only: String(review),
        });
        inBudget(archivePath, one);
        const after = await b.get(
          must(one.location ?? undefined, "the restore's redirect"),
        );
        expect(
          shows(after.html, "Restored “Review the pricing copy”.") &&
            shows(after.html, "No archived items match this search"),
          "a Restore doesn't say what came back, on the same search",
        );
        // Undo still brings back the one left, and says the one it changed.
        const undone = await b.post(table, [["op", "restore"], ...pair]);
        const back = await b.get(
          must(undone.location ?? undefined, "Undo's redirect"),
        );
        expect(
          shows(back.html, "Restored “Sketch the onboarding”.") &&
            shows(back.html, "Review the pricing copy"),
          "Undo didn't bring the items back",
        );
        const none = await b.get(archivePath);
        expect(
          shows(none.html, "Nothing is archived"),
          "an empty archive doesn't say so",
        );
      }
      {
        // Delete from project: an issue stays in its repository, and the page says where; a draft is
        // gone, from the table or from Archived items. A reader deletes nothing.
        const table = `${base}/views/1`;
        const archivePath = `${base}/archive`;
        const wrong = await api<Issue>(
          "POST",
          "/api/v3/repos/pj-org/site/issues",
          {
            body: { title: "Added by mistake" },
          },
        );
        const added = await item({
          type: "Issue",
          owner: "pj-org",
          repo: "site",
          number: wrong.number,
        });
        const stray = await item({ title: "A stray thought" }, "drafts");
        const asking = await b.get(
          `${table}?filter=${encodeURIComponent("mistake")}`,
        );
        expect(
          shows(asking.html, "The issue stays in pj-org/site, as it is."),
          "deleting an issue doesn't say it stays",
        );
        await reader.post(table, { op: "delete", item: String(added) });
        const sent = await b.post(table, { op: "delete", item: String(added) });
        inBudget(table, sent);
        const left = await b.get(
          must(sent.location ?? undefined, "a delete's redirect"),
        );
        expect(
          shows(
            left.html,
            "Deleted “Added by mistake” from this project. The issue is still in pj-org/site.",
          ),
          "a reader deleted it first, or the outcome doesn't say what stayed",
        );
        expect(
          (
            await api<Issue>(
              "GET",
              `/api/v3/repos/pj-org/site/issues/${wrong.number}`,
            )
          ).state === "open",
          "deleting an item touched its issue",
        );
        await b.post(table, [
          ["op", "archive"],
          ["item", String(stray)],
        ]);
        const kept = await b.get(archivePath);
        expect(
          shows(kept.html, "A draft is only in this project"),
          "deleting a draft doesn't say it's lost",
        );
        v = await audit(archivePath, kept.html);
        expect(v.length === 0, v.join("\n    "));
        const dropped = await b.post(archivePath, {
          op: "delete",
          item: String(stray),
        });
        inBudget(archivePath, dropped);
        const bare = await b.get(
          must(dropped.location ?? undefined, "its redirect"),
        );
        expect(
          shows(bare.html, "Deleted the draft “A stray thought”.") &&
            shows(bare.html, "Nothing is archived"),
          "a draft deleted from Archived items is still there, or it isn't said",
        );
        const again = await b.post(archivePath, {
          op: "delete",
          item: String(stray),
        });
        expect(
          (again.location ?? "").includes("failed="),
          "deleting what's gone says it was deleted",
        );
      }
      // Dragging, in a real browser (the platform's Chrome at $PROGRAM_BROWSER; skipped without):
      // by keyboard (Space, →, Space) and by pointer, each one write that lands where it was dropped.
      const programBrowser = envOr("PROGRAM_BROWSER", "");
      if (programBrowser === "")
        console.log(
          "  SKIP dragging in a real browser: $PROGRAM_BROWSER is not set",
        );
      else {
        const { chromium } = createRequire(join(root, "package.json"))(
          "playwright-core",
        ) as typeof Playwright;
        const chrome = await chromium.connectOverCDP(programBrowser);
        try {
          const ctx = await chrome.newContext({
            viewport: { width: 1440, height: 900 },
            reducedMotion: "reduce",
          });
          await ctx.addCookies([
            {
              name: "githost_session",
              value: b.cookie.replace(/^githost_session=/, ""),
              url: BASE,
            },
          ]);
          const page = await ctx.newPage();
          await page.goto(BASE + boardPath, { waitUntil: "load" });
          const card = (title: string) =>
            page.locator("[data-pj-item]", { hasText: title });
          const flashSays = async (text: string) => {
            await page
              .locator("[data-pj-flash] .flash", { hasText: text })
              .waitFor({ timeout: 10_000 });
          };
          // Keyboard: Space on its title lifts it, → takes it to In Progress, Space drops it.
          await card("Write the launch post").locator(".pj-card-t").focus();
          await page.keyboard.press("Space");
          await page
            .locator("[data-pj-item].is-lifted")
            .waitFor({ timeout: 5_000 });
          await page.waitForFunction(
            () =>
              document
                .getElementById("pj-live")
                ?.textContent?.includes("Picked up") === true,
            null,
            { timeout: 5_000 },
          );
          await page.keyboard.press("ArrowRight");
          await page.keyboard.press("Space");
          await flashSays(
            "Moved “Write the launch post” to the top of In Progress",
          );
          expect(
            columnOf((await b.get(boardPath)).html, "Write the launch post") ===
              "In Progress",
            "a keyboard drop didn't move it to In Progress",
          );
          expect(
            await page.evaluate(
              () =>
                document.activeElement
                  ?.closest("[data-pj-item]")
                  ?.textContent?.includes("Write the launch post") === true,
            ),
            "focus didn't stay on the card a keyboard drag moved",
          );
          // Pointer: press, move past 4px, over Done's column, release.
          const from = must(
            (await card("Write the launch post").boundingBox()) ?? undefined,
            "the card's box",
          );
          const done = must(
            (await page
              .locator(".pj-col", {
                has: page.locator(".pj-col-name", { hasText: /^Done$/ }),
              })
              .boundingBox()) ?? undefined,
            "Done's box",
          );
          await page.mouse.move(from.x + 20, from.y + from.height / 2);
          await page.mouse.down();
          await page.mouse.move(from.x + 30, from.y + from.height / 2, {
            steps: 2,
          });
          await page.mouse.move(
            done.x + done.width / 2,
            done.y + done.height - 20,
            { steps: 12 },
          );
          await page.mouse.up();
          await flashSays("Moved “Write the launch post” to Done");
          expect(
            columnOf((await b.get(boardPath)).html, "Write the launch post") ===
              "Done",
            "a pointer drop didn't move it to Done",
          );
          // Undo, in place.
          await page
            .locator("[data-pj-flash] button", { hasText: "Undo" })
            .click();
          await flashSays("Put “Write the launch post” back in In Progress");
          await ctx.close();
        } finally {
          await chrome.close();
        }
      }
      expect(
        (await b.get(`${base}/views/99`)).status === 404,
        "a view that isn't there",
      );
      expect(
        (await b.get("/orgs/pj-org/projects/99")).status === 404,
        "a Project that isn't there",
      );
      expect(
        (await b.get(`/users/pj-org/projects/${n}`)).status === 404,
        "an org's Project under /users",
      );
      // A person's Project: no items yet.
      const { viewer } = await gql<{ viewer: { id: string } }>(
        "query{viewer{id}}",
      );
      const mine = await gql<{
        createProjectV2: { projectV2: { id: string; number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(viewer.id)},title:"Reading list"}){projectV2{id number}}}`,
      );
      const home = `/users/ada/projects/${mine.createProjectV2.projectV2.number}`;
      const to = await b.get(home);
      expect(
        to.status === 302 && to.location === `${home}/views/1`,
        `${home}: ${to.status} ${to.location}`,
      );
      inBudget(home, to);
      const empty = await b.get(`${home}/views/1`);
      // Empty, its owner still sees the table, to add to, with no count of nothing beside it.
      expect(
        empty.status === 200 &&
          shows(empty.html, "Add item") &&
          !/>\s*0 items\s*</.test(empty.html) &&
          !/class="pj-none/.test(empty.html),
        `${home}/views/1: ${empty.status}`,
      );
      inBudget(`${home}/views/1`, empty);
      const unmatched = await b.get(`${home}/views/1?filter=nothing-like-it`);
      expect(
        shows(unmatched.html, "No items match this filter") &&
          shows(unmatched.html, "Add item"),
        "a filter that matches nothing doesn't say so, or its owner can't add to it",
      );
      v = await audit(`${home}/views/1`, empty.html);
      expect(v.length === 0, v.join("\n    "));
      // With no repository named, the page offers the viewer's recent ones.
      const choose = await b.get(`${home}/views/1/add`);
      expect(choose.status === 200, `${home}/views/1/add: ${choose.status}`);
      inBudget(`${home}/views/1/add`, choose);
      const askingMine = await b.get(`${home}/views/1/new?choose=1`);
      expect(
        askingMine.status === 200,
        `${home}/views/1/new: ${askingMine.status}`,
      );
      inBudget(`${home}/views/1/new`, askingMine);
      // Its archive, with an item in it: the directory's number and one page of items, as an org's.
      const projectId = JSON.stringify(mine.createProjectV2.projectV2.id);
      const draft = await gql<{
        addProjectV2DraftIssue: { projectItem: { id: string } };
      }>(
        `mutation{addProjectV2DraftIssue(input:{projectId:${projectId},title:"Finish the field guide"}){projectItem{id}}}`,
      );
      await gql(
        `mutation{archiveProjectV2Item(input:{projectId:${projectId},itemId:${JSON.stringify(draft.addProjectV2DraftIssue.projectItem.id)}}){item{id}}}`,
      );
      const archived = await b.get(`${home}/archive`);
      expect(
        archived.status === 200 &&
          shows(archived.html, "Finish the field guide"),
        `${home}/archive: ${archived.status}`,
      );
      inBudget(`${home}/archive`, archived);
      v = await audit(`${home}/archive`, archived.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // A Project's settings and item panel (GitHub's): the settings page saves the name, description
  // and README, makes it public, closes and reopens it, and deletes it once its name is typed; a
  // draft opens in the view's panel, is edited there, and converts to an issue that keeps its place.
  // Each page in budget and axe-clean; a person's Project's routes too.
  await check(
    "projects v2: settings save, close and delete; a draft opened, edited and converted in the item panel",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "pt-tools" },
      });
      await api("POST", "/api/v3/orgs/pt-tools/repos", {
        body: { name: "work", private: true },
      });
      const issue = await api<Issue>(
        "POST",
        "/api/v3/repos/pt-tools/work/issues",
        { body: { title: "Wire the importer" } },
      );
      await api(
        "POST",
        `/api/v3/repos/pt-tools/work/issues/${String(issue.number)}/comments`,
        { body: { body: "Start with the **labels**." } },
      );
      const { organization } = await gql<{ organization: { id: string } }>(
        'query{organization(login:"pt-tools"){id}}',
      );
      const made = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Tools"}){projectV2{number}}}`,
      );
      const n = made.createProjectV2.projectV2.number;
      const rest = `/api/v3/orgs/pt-tools/projectsV2/${n}`;
      const issueItem = (
        await api<{ id: number }>("POST", `${rest}/items`, {
          body: {
            type: "Issue",
            owner: "pt-tools",
            repo: "work",
            number: issue.number,
          },
        })
      ).id;
      const draft = (
        await api<{ id: number }>("POST", `${rest}/drafts`, {
          body: { title: "Sketch the panel", body: "First notes." },
        })
      ).id;
      const base = `/orgs/pt-tools/projects/${n}`;

      // The issue's Status, set from its sidebar: the menu fetched in place, its page without
      // JavaScript, and the write, which comes back to the issue saying what it did.
      {
        const projectId = (await api<{ id: number }>("GET", rest)).id;
        const field = `/pt-tools/work/issues/${issue.number}/projects/${projectId}/fields/status`;
        const menu = await b.get(`${field}/menu`);
        expect(
          menu.status === 200 &&
            shows(menu.html, "Todo") &&
            shows(menu.html, "No Status") &&
            !/<html|<header/.test(menu.html),
          `${field}/menu: ${menu.status} ${menu.html.slice(0, 200)}`,
        );
        inBudget(`${field}/menu`, menu);
        const sheet = await b.get(field);
        expect(
          sheet.status === 200 && shows(sheet.html, "Status in Tools"),
          `${field}: ${sheet.status}`,
        );
        inBudget(field, sheet);
        const todo = must(
          /name="option" value="([^"]+)"[^>]*>(?:(?!<\/button>)[\s\S])*Todo/.exec(
            sheet.html,
          )?.[1],
          "Todo's option",
        );
        const set = await b.post(field, {
          option: todo,
          back: `/pt-tools/work/issues/${issue.number}`,
        });
        expect(
          set.status === 303 &&
            (set.location ?? "").startsWith(
              `/pt-tools/work/issues/${issue.number}?`,
            ) &&
            (set.location ?? "").endsWith("#side-projects"),
          `${field} POST: ${set.status} ${set.location ?? ""}`,
        );
        inBudget(field, set);
        const now = await api<{ fields: { name: string; value: unknown }[] }>(
          "GET",
          `${rest}/items/${issueItem}?fields=${
            must(
              (
                await api<{ id: number; name: string }[]>(
                  "GET",
                  `${rest}/fields`,
                )
              ).find((f) => f.name === "Status"),
              "the Status field",
            ).id
          }`,
        );
        expect(
          JSON.stringify(now).includes("Todo"),
          `the Status wasn't set: ${JSON.stringify(now).slice(0, 300)}`,
        );
        const gone = await b.get(
          `/pt-tools/work/issues/${issue.number}/projects/${projectId}/fields/nosuch`,
        );
        expect(gone.status === 404, `a field that isn't one: ${gone.status}`);
        // Every field it holds there, from the sidebar's Fields: the item with its Project's fields,
        // and a save that changes nothing says so.
        const fields = `/pt-tools/work/issues/${issue.number}/projects/${projectId}/fields`;
        const all = await b.get(`${fields}?item=${issueItem}`);
        expect(
          all.status === 200 && shows(all.html, "Fields in Tools"),
          `${fields}: ${all.status}`,
        );
        inBudget(fields, all);
        const kept = await b.post(fields, {
          item: String(issueItem),
          back: `/pt-tools/work/issues/${issue.number}`,
        });
        expect(
          kept.status === 303 &&
            decodeURIComponent(
              (kept.location ?? "").replace(/\+/g, " "),
            ).includes("Nothing changed in Tools."),
          `${fields} POST: ${kept.status} ${kept.location ?? ""}`,
        );
        inBudget(fields, kept);
      }

      // The sidebar's Projects (components/collab/SideProjects.astro) at its worst case: the issue
      // in 25 Projects, the most it lists, and one more linked to the repository to add it to, under
      // Edit for someone who can triage.
      {
        for (let i = 2; i <= 25; i++) {
          const more = await gql<{
            createProjectV2: { projectV2: { number: number } };
          }>(
            `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Tools ${String(i)}"}){projectV2{number}}}`,
          );
          await api(
            "POST",
            `/api/v3/orgs/pt-tools/projectsV2/${more.createProjectV2.projectV2.number}/items`,
            {
              body: {
                type: "Issue",
                owner: "pt-tools",
                repo: "work",
                number: issue.number,
              },
            },
          );
        }
        const { repository } = await gql<{ repository: { id: string } }>(
          'query{repository(owner:"pt-tools",name:"work"){id}}',
        );
        const spare = await gql<{
          createProjectV2: { projectV2: { id: string } };
        }>(
          `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:"Spare"}){projectV2{id}}}`,
        );
        await gql(
          `mutation{linkProjectV2ToRepository(input:{projectId:${JSON.stringify(spare.createProjectV2.projectV2.id)},repositoryId:${JSON.stringify(repository.id)}}){repository{id}}}`,
        );
        const issuePage = await b.get(`/pt-tools/work/issues/${issue.number}`);
        const islandAt = must(
          /fetch\("(\/_server-islands\/SideProjects\?[^"]+)"/.exec(
            issuePage.html,
          )?.[1],
          "the issue's SideProjects island",
        );
        const sideProjects = await b.get(islandAt);
        expect(
          sideProjects.status === 200 &&
            shows(sideProjects.html, "Tools 25") &&
            shows(sideProjects.html, "Spare") &&
            shows(sideProjects.html, "Save"),
          `SideProjects: ${sideProjects.status}, not the 25 Projects with Edit's one to add`,
        );
        // Save, with one box unchecked and one checked: it leaves Tools 25 and joins Spare, the
        // Repo naming the item removed (lib/projects/repo-projects.ts, savedProjects).
        const box = (title: string): string =>
          must(
            new RegExp(`value="(\\d+)"[^>]*>${title}</label>`).exec(
              sideProjects.html,
            )?.[1],
            `${title}'s box`,
          );
        const issueAt = `/pt-tools/work/issues/${issue.number}`;
        const saved = await b.post(issueAt, [
          ["action", "project-save"],
          ...[2, 3, 25].map((i): [string, string] => [
            "listed",
            box(`Tools ${String(i)}`),
          ]),
          ["project", box("Tools 2")],
          ["project", box("Tools 3")],
          ["project", box("Spare")],
        ]);
        inBudget(issueAt, saved);
        expect(
          saved.status === 303 &&
            new URL(saved.location ?? "/", BASE).searchParams.get("done") ===
              "Added to 1 project, removed from 1 project.",
          `Save: ${saved.status} ${saved.location}`,
        );
        const after = await b.get(islandAt);
        expect(
          !shows(after.html, "Tools 25") &&
            /checked[^>]*>Spare<\/label>/.test(after.html),
          "Save didn't leave Tools 25 and join Spare",
        );
      }

      // Settings.
      const here = `${base}/settings`;
      const page = await b.get(here);
      expect(
        page.status === 200 &&
          shows(page.html, "Project name") &&
          shows(page.html, "Danger zone"),
        `${here}: ${page.status}`,
      );
      inBudget(here, page);
      let v = await audit(here, page.html);
      expect(v.length === 0, v.join("\n    "));
      const post = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(here, fields);
        expect(
          r.status === 303 && r.location !== null,
          `${fields.action}: ${r.status} ${r.location}`,
        );
        inBudget(here, r);
        return must(r.location, "the redirect");
      };
      let to = await post({
        action: "about",
        title: "Tools 2027",
        short_description: "What we build next.",
      });
      let landed = await b.get(to);
      expect(
        shows(landed.html, "Saved.") &&
          landed.html.includes('value="Tools 2027"'),
        "the name wasn't saved",
      );
      to = await post({ action: "readme", readme: "# Tools\n\nAsk ada." });
      landed = await b.get(to);
      expect(shows(landed.html, "Ask ada."), "the README wasn't saved");
      // A refused save gives back what was typed: a name of spaces, then a README written over another's.
      const kept = await b.post(here, {
        action: "about",
        title: "  ",
        short_description: "A description worth keeping.",
      });
      expect(
        kept.status === 422 &&
          kept.html.includes('value="A description worth keeping."'),
        `a refused name lost the description: ${kept.status}`,
      );
      inBudget(here, kept);
      // An old tab sends what it was given and this person left alone: it puts back nobody's change.
      to = await post({
        action: "about",
        title: "Tools",
        title_was: "Tools",
        short_description: "What we build next. And why.",
        short_description_was: "As it was then.",
      });
      landed = await b.get(to);
      expect(
        landed.html.includes('value="Tools 2027"') &&
          landed.html.includes('value="What we build next. And why."'),
        "an old tab's save put back a name since changed, or lost its own change",
      );
      const over = await b.post(here, {
        action: "readme",
        readme: "# Mine, long in the writing",
        readme_was: "# Tools, as it was",
      });
      expect(
        over.status === 409 &&
          shows(over.html, "# Mine, long in the writing") &&
          shows(over.html, "Ask ada."),
        `a README written over another's: ${over.status}, or it isn't both there`,
      );
      inBudget(here, over);
      v = await audit(here, over.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        !shows((await b.get(here)).html, "# Mine, long in the writing"),
        "the README was replaced without asking",
      );
      to = await post({ action: "state", closed: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is closed.") &&
          shows(landed.html, "Reopen this Project"),
        "not closed",
      );
      v = await audit(to, landed.html);
      expect(v.length === 0, v.join("\n    "));
      await post({ action: "state", closed: "false" });
      to = await post({ action: "visibility", public: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Make Tools 2027 public?") &&
          shows(landed.html, "Nothing was changed."),
        "made public without its name typed",
      );
      v = await audit(to, landed.html);
      expect(v.length === 0, v.join("\n    "));
      to = await post({
        action: "visibility",
        public: "true",
        expect: "Tools 2027",
        verify: "Tools 2027",
      });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is now public."),
        "not made public",
      );
      to = await post({ action: "template", template: "true" });
      landed = await b.get(to);
      expect(
        shows(landed.html, "Tools 2027 is marked as a template") &&
          shows(landed.html, "Stop using as a template"),
        "not made a template",
      );
      const view = await b.get(`${base}/views/1`);
      expect(
        shows(view.html, "What we build next."),
        "the description isn't under the title",
      );
      expect(
        view.html.includes("<h2>Tools</h2>") && shows(view.html, "Ask ada."),
        "the README isn't on the Project's page",
      );

      // Manage access: what members get, someone given a role, changed and removed.
      const accessAt = `${here}/access`;
      const give = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(accessAt, fields);
        expect(r.status === 303, `${fields.action}: ${r.status}`);
        inBudget(accessAt, r);
        return (
          await b.get(must(r.location ?? undefined, "the access redirect"))
        ).html;
      };
      const ac = await b.get(accessAt);
      expect(
        ac.status === 200 &&
          shows(ac.html, "Base role") &&
          shows(ac.html, "ada"),
        `${accessAt}: ${ac.status}`,
      );
      inBudget(accessAt, ac);
      v = await audit(accessAt, ac.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        shows(await give({ action: "base", role: "read" }), "can read it"),
        "the base role wasn't set",
      );
      expect(
        shows(
          await give({
            action: "add",
            login: "no-such-login-pt",
            role: "write",
          }),
          "no user or agent no-such-login-pt",
        ),
        "an unknown login wasn't named",
      );
      expect(
        shows(
          await give({ action: "add", login: "ada", role: "write" }),
          "ada has the Write role here.",
        ),
        "a role wasn't changed",
      );
      const asks = `${accessAt}?confirm=remove&login=ada`;
      v = await audit(asks, (await b.get(asks)).html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        shows(
          await give({ action: "remove", login: "ada" }),
          "No user or agent has a role of their own here.",
        ),
        "a role wasn't taken away",
      );
      // A team of the organization given a role, listed on the team's page, and taken away.
      const crew = await b.post("/orgs/pt-tools/teams", { name: "crew" });
      expect(crew.status === 303, `make the crew team: ${crew.status}`);
      expect(
        shows(
          await give({
            action: "team-add",
            team: "no-such-team",
            role: "read",
          }),
          "There's no team no-such-team.",
        ),
        "an unknown team wasn't named",
      );
      const teamed = await give({
        action: "team-add",
        team: "crew",
        role: "write",
      });
      expect(
        shows(teamed, "Members of the crew team have the Write role here.") &&
          (teamed.split('id="pja-teams-h"')[1] ?? "").includes(">crew<"),
        "a team wasn't given a role, or isn't listed",
      );
      const withTeam = await b.get(accessAt);
      inBudget(accessAt, withTeam);
      v = await audit(accessAt, withTeam.html);
      expect(v.length === 0, v.join("\n    "));
      const crewPage = await b.get("/orgs/pt-tools/teams/crew");
      expect(
        crewPage.status === 200 &&
          (crewPage.html.split('id="team-projects-h"')[1] ?? "").includes(
            `href="${base}"`,
          ),
        "the team's page doesn't list the Project",
      );
      inBudget("/orgs/pt-tools/teams/crew", crewPage);
      v = await audit("/orgs/pt-tools/teams/crew", crewPage.html);
      expect(v.length === 0, v.join("\n    "));
      expect(
        shows(
          await give({ action: "team-remove", team: "crew" }),
          "The crew team no longer has a role here.",
        ),
        "a team's role wasn't taken away",
      );

      // The item panel: a draft's title opens it.
      const paneAt = `${base}/views/1?pane=issue&itemId=${draft}`;
      expect(
        view.html.includes(`pane=issue&amp;itemId=${draft}`),
        "a draft's title doesn't open the panel",
      );
      const pane = await b.get(paneAt);
      expect(
        pane.status === 200 &&
          pane.html.includes("data-pj-pane") &&
          shows(pane.html, "First notes."),
        `the panel: ${pane.status}`,
      );
      inBudget(paneAt, pane);
      v = await audit(paneAt, pane.html);
      expect(v.length === 0, v.join("\n    "));
      // An issue's title opens it in the panel too, as on GitHub, and the panel links out to its page.
      const issuePage = `/pt-tools/work/issues/${String(issue.number)}`;
      expect(
        view.html.includes(`pane=issue&amp;itemId=${String(issueItem)}`) &&
          !view.html.includes(`href="${issuePage}"`),
        "an issue's title doesn't open the panel",
      );
      const issuePaneAt = `${base}/views/1?pane=issue&itemId=${String(issueItem)}`;
      const issuePane = await b.get(issuePaneAt);
      expect(
        issuePane.status === 200 &&
          shows(issuePane.html, "Wire the importer") &&
          issuePane.html.includes(`href="${issuePage}"`) &&
          issuePane.html.includes("1 comment") &&
          issuePane.html.includes("<strong>labels</strong>"),
        `the issue's panel: ${issuePane.status}`,
      );
      inBudget(issuePaneAt, issuePane);
      // A comment, and an edit of its title, from the panel: as the issue's own page makes them.
      const issueItemAt = `${base}/items/${String(issueItem)}`;
      const said = await b.post(issueItemAt, {
        op: "comment",
        back: issuePaneAt,
        body: "Then the **milestones**.",
      });
      expect(
        said.status === 303 && (said.location ?? "").includes("Commented"),
        `the panel's comment: ${said.status} ${said.location}`,
      );
      inBudget(issueItemAt, said);
      const renamed = await b.post(issueItemAt, {
        op: "edit",
        back: issuePaneAt,
        title: "Wire the importer, labels first",
        title_was: "Wire the importer",
        body: "",
        body_was: "",
      });
      expect(
        renamed.status === 303,
        `the panel's edit: ${renamed.status} ${renamed.location}`,
      );
      inBudget(issueItemAt, renamed);
      const stale = await b.post(issueItemAt, {
        op: "edit",
        back: issuePaneAt,
        title: "Wire the importer again",
        title_was: "Wire the importer",
        body: "",
        body_was: "",
      });
      expect(
        stale.status === 409 &&
          shows(stale.html, "Someone changed it since you opened it"),
        `an edit from a stale panel: ${stale.status}`,
      );
      const commented = await b.get(issuePaneAt);
      // The title reaches the Project's copy by a message from its repository, so only the
      // comment, read from the repository itself, is asked for at once.
      expect(
        commented.html.includes("<strong>milestones</strong>"),
        "the panel shows the comment posted from it",
      );
      // Past ten, it says how many there are in all and links to the rest.
      for (let i = 0; i < 9; i += 1)
        await api(
          "POST",
          `/api/v3/repos/pt-tools/work/issues/${String(issue.number)}/comments`,
          { body: { body: `Note ${String(i)}.` } },
        );
      const many = await b.get(issuePaneAt);
      expect(
        shows(many.html, "The last 10 of 11 comments") &&
          shows(many.html, "See all 11 on the issue"),
        "the panel's count past ten",
      );
      inBudget(issuePaneAt, many);
      const itemAt = `${base}/items/${draft}`;
      const edit = await b.post(itemAt, {
        op: "draft",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Notes, **edited**.",
      });
      expect(
        edit.status === 303 &&
          (edit.location ?? "").startsWith(`${base}/views/1?`),
        `the draft's edit: ${edit.status} ${edit.location}`,
      );
      inBudget(itemAt, edit);
      landed = await b.get(
        must(edit.location ?? undefined, "the edit's redirect"),
      );
      expect(
        shows(landed.html, "Sketch the item panel") &&
          shows(landed.html, "Notes, **edited**."),
        "the draft wasn't edited",
      );
      const converted = await b.post(itemAt, {
        op: "convert",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Notes, **edited**.",
        repo: "pt-tools/work",
      });
      expect(converted.status === 303, `convert: ${converted.status}`);
      inBudget(itemAt, converted);
      landed = await b.get(
        must(converted.location ?? undefined, "the convert's redirect"),
      );
      expect(
        shows(landed.html, "Converted to an issue as pt-tools/work#"),
        `not converted: ${converted.location}`,
      );
      expect(
        landed.html.includes("<strong>edited</strong>"),
        "the issue's Markdown isn't formatted in the panel",
      );
      inBudget(paneAt, landed);
      const issues = await api<{ title: string }[]>(
        "GET",
        "/api/v3/repos/pt-tools/work/issues",
      );
      expect(
        issues.some((i) => i.title === "Sketch the item panel"),
        "the issue wasn't opened",
      );
      const bad = await b.post(itemAt, {
        op: "convert",
        back: paneAt,
        repo: "pt-tools/work",
      });
      expect(
        bad.status === 422 && shows(bad.html, "Not done."),
        `an issue converted again: ${bad.status}`,
      );
      inBudget(itemAt, bad);
      // Someone typing in the draft as it was converted: their words come back beside the issue.
      const late = await b.post(itemAt, {
        op: "draft",
        back: paneAt,
        title: "Sketch the item panel",
        body: "Typed as it was converted.",
        was: "0",
        expect: "1",
      });
      expect(
        late.status === 409 &&
          shows(late.html, "converted this draft to an issue") &&
          shows(late.html, "Typed as it was converted."),
        `typing in a draft that's an issue now: ${late.status}`,
      );
      inBudget(itemAt, late);
      const away = await b.get(itemAt);
      expect(away.status === 302, `GET ${itemAt}: ${away.status}`);
      inBudget(itemAt, away);

      // Workflows: GitHub's built-ins, closed and merged on; one turned on with its Status.
      const flows = `${base}/workflows`;
      const fp = await b.get(flows);
      expect(
        fp.status === 200 &&
          shows(fp.html, "Item added to project") &&
          shows(fp.html, "Pull request merged"),
        `${flows}: ${fp.status}`,
      );
      inBudget(flows, fp);
      v = await audit(flows, fp.html);
      expect(v.length === 0, v.join("\n    "));
      const todoId = must(
        /<option value="([^"]+)"[^>]*>Todo</.exec(fp.html)?.[1],
        "the Todo option",
      );
      const on = await b.post(flows, {
        workflow: "1",
        option: todoId,
        enabled: "on",
      });
      expect(on.status === 303, `turning a workflow on: ${on.status}`);
      inBudget(flows, on);
      landed = await b.get(
        must(on.location ?? undefined, "the workflow's redirect"),
      );
      expect(
        shows(
          landed.html,
          "Saved Item added to project. It's on, and sets the Status to Todo.",
        ),
        "the workflow wasn't turned on, said with the Status it sets",
      );
      const added = (
        await api<{ id: number }>("POST", `${rest}/drafts`, {
          body: { title: "Added later" },
        })
      ).id;
      // An item reads with its Title alone unless its fields are named.
      const status = must(
        (
          await api<{ id: number; name: string }[]>("GET", `${rest}/fields`)
        ).find((f) => f.name === "Status"),
        "the Status field",
      );
      const flowed = await api<{ fields: { name: string; value: unknown }[] }>(
        "GET",
        `${rest}/items/${added}?fields=${status.id}`,
      );
      expect(
        JSON.stringify(flowed).includes("Todo"),
        `Item added didn't set Todo: ${JSON.stringify(flowed).slice(0, 300)}`,
      );

      // Auto-archive, and auto-add from a repository: set, refused, changed, deleted.
      const flow = async (fields: Record<string, string>): Promise<string> => {
        const r = await b.post(flows, fields);
        expect(r.status === 303, `${fields.op}: ${r.status}`);
        inBudget(flows, r);
        return (
          await b.get(must(r.location ?? undefined, "the workflow's redirect"))
        ).html;
      };
      let flowPage = await flow({
        op: "archive",
        filter: "nosuch:thing",
        enabled: "on",
      });
      expect(
        shows(flowPage, "Not done.") &&
          flowPage.includes('value="nosuch:thing"'),
        "a filter that doesn't apply was taken, or lost",
      );
      flowPage = await flow({
        op: "archive",
        filter: "is:closed updated:<@today-4w",
        enabled: "on",
      });
      expect(
        shows(flowPage, "Auto-archive items is on.") &&
          flowPage.includes("@today-4w"),
        "auto-archive wasn't turned on",
      );
      flowPage = await flow({
        op: "add-new",
        repo: "pt-tools/nowhere",
        filter: "is:pr draft",
      });
      expect(
        shows(flowPage, "no repository pt-tools/nowhere") &&
          flowPage.includes('value="pt-tools/nowhere"') &&
          flowPage.includes('value="is:pr draft"'),
        "an unknown repository wasn't named, or what was typed is lost",
      );
      flowPage = await flow({
        op: "add-new",
        repo: "pt-tools/work",
        filter: "is:issue auto",
      });
      expect(shows(flowPage, "are added from now on."), "auto-add wasn't made");
      v = await audit(flows, flowPage);
      expect(v.length === 0, v.join("\n    "));
      await api("POST", "/api/v3/repos/pt-tools/work/issues", {
        body: { title: "Auto-added one" },
      });
      let arrived = false;
      for (let i = 0; i < 60 && !arrived; i++) {
        arrived = JSON.stringify(
          await api("GET", `${rest}/items?per_page=100`),
        ).includes("Auto-added one");
        if (!arrived) await new Promise((r) => setTimeout(r, 250));
      }
      expect(arrived, "the issue wasn't added by itself");
      flowPage = await flow({
        op: "add-save",
        number: "1",
        filter: "is:issue",
      });
      expect(
        shows(flowPage, "Auto-add from pt-tools/work is off."),
        "auto-add wasn't turned off",
      );
      flowPage = await flow({ op: "add-delete", number: "1" });
      expect(
        shows(flowPage, "Deleted the workflow.") &&
          !flowPage.includes('id="auto-add-1"'),
        "auto-add wasn't deleted",
      );

      // Status updates: none at first; one posted, edited and deleted, each a redirect back to them.
      const updates = `${base}/updates`;
      const statusPost = async (
        fields: Record<string, string>,
      ): Promise<Page> => {
        const r = await b.post(updates, fields);
        expect(r.status === 303, `${fields.op}: ${r.status}`);
        inBudget(updates, r);
        const back = await b.get(
          must(r.location ?? undefined, "the status updates' redirect"),
        );
        expect(back.status === 200, `${updates}: ${back.status}`);
        inBudget(updates, back);
        return back;
      };
      const noneYet = await b.get(updates);
      expect(noneYet.status === 200, `${updates}: ${noneYet.status}`);
      inBudget(updates, noneYet);
      let told = await statusPost({
        op: "status-post",
        status: "AT_RISK",
        startDate: "2027-01-04",
        targetDate: "2027-02-01",
        body: "Waiting on the ferry line",
      });
      expect(
        shows(told.html, "Waiting on the ferry line"),
        "the status update posted isn't shown",
      );
      v = await audit(updates, told.html);
      expect(v.length === 0, v.join("\n    "));
      const updateId = must(
        /name="id" value="(\d+)"/.exec(told.html)?.[1],
        "the status update's id",
      );
      told = await statusPost({
        op: "status-edit",
        id: updateId,
        status: "ON_TRACK",
        startDate: "",
        targetDate: "",
        body: "The ferry line said yes",
      });
      expect(
        shows(told.html, "The ferry line said yes") &&
          !shows(told.html, "Waiting on the ferry line"),
        "the status update wasn't edited",
      );
      told = await statusPost({ op: "status-delete", id: updateId });
      expect(
        !shows(told.html, "The ferry line said yes"),
        "the status update wasn't deleted",
      );

      // Export view data: the whole view as a CSV, in the same few calls whatever it holds.
      const exported = `${base}/views/1/export`;
      const csv = await b.get(exported);
      expect(
        csv.status === 200 && csv.html.includes("Title"),
        `${exported}: ${csv.status}`,
      );
      inBudget(exported, csv);

      // Insights: it opens on the burn-up; the chart by Status; grouped and filtered from the query;
      // saved, renamed, deleted.
      const charts = `${base}/insights`;
      const bu = await b.get(charts);
      expect(
        bu.status === 200 &&
          shows(bu.html, "Burn up") &&
          shows(bu.html, "Not planned") &&
          shows(bu.html, "Show the data as a table"),
        `${charts}: ${bu.status}`,
      );
      inBudget(charts, bu);
      v = await audit(charts, bu.html);
      expect(v.length === 0, v.join("\n    "));
      for (const range of ["1m", "3m", "max"]) {
        const at = `${charts}?range=${range}&filter=${encodeURIComponent("is:issue")}`;
        const drawn = await b.get(at);
        expect(
          drawn.status === 200 && shows(drawn.html, "Burn up"),
          `${at}: ${drawn.status}`,
        );
        inBudget(at, drawn);
      }
      const ip = await b.get(`${charts}?chart=status`);
      expect(
        ip.status === 200 &&
          shows(ip.html, "Items by Status") &&
          shows(ip.html, "saved yet."),
        `${charts}: ${ip.status}`,
      );
      inBudget(charts, ip);
      v = await audit(charts, ip.html);
      expect(v.length === 0, v.join("\n    "));
      const statusId = must(
        /<option value="(\d+)"[^>]*>Status</.exec(ip.html)?.[1],
        "the Status field",
      );
      const repoField = must(
        /<option value="(\d+)"[^>]*>Repository</.exec(ip.html)?.[1],
        "the Repository field",
      );
      for (const layout of [
        "column",
        "bar",
        "stacked_column",
        "stacked_bar",
        "line",
      ]) {
        const at = `${charts}?layout=${layout}&xField=${statusId}&groupField=${repoField}&sumField=none&filter=`;
        const drawn = await b.get(at);
        expect(
          drawn.status === 200 &&
            shows(drawn.html, "grouped by Repository") &&
            shows(drawn.html, "pt-tools/work"),
          `${at}: ${drawn.status}`,
        );
        inBudget(at, drawn);
        v = await audit(at, drawn.html);
        expect(v.length === 0, v.join("\n    "));
      }
      const undrawable = `${charts}?xField=999999`;
      const fell = await b.get(undrawable);
      expect(
        fell.status === 200 && shows(fell.html, "Items by Status"),
        `${undrawable}: ${fell.status}`,
      );
      inBudget(undrawable, fell);
      const none = await b.get(
        `${charts}?filter=${encodeURIComponent("no-such-words-here")}`,
      );
      expect(
        shows(none.html, "No item matches the filter."),
        "an empty chart doesn't say why",
      );
      const chartPost = async (
        fields: Record<string, string>,
      ): Promise<Page> => {
        const r = await b.post(charts, fields);
        expect(r.status === 303, `${fields.action}: ${r.status}`);
        inBudget(charts, r);
        return b.get(must(r.location ?? undefined, "the chart's redirect"));
      };
      landed = await chartPost({
        action: "new",
        name: "By repository",
        layout: "bar",
        xField: repoField,
      });
      expect(
        shows(landed.html, "Saved By repository.") &&
          !shows(landed.html, "This chart has changes"),
        "the chart wasn't saved",
      );
      landed = await chartPost({
        action: "save",
        chart: "1",
        layout: "stacked_bar",
        xField: statusId,
        groupField: repoField,
      });
      expect(
        shows(landed.html, "Items by Status, grouped by Repository"),
        "the chart's changes weren't saved",
      );
      const emptied = await b.get(
        `${charts}?chart=1&layout=stacked_bar&xField=${statusId}&groupField=${repoField}&sumField=none&filter=`,
      );
      expect(
        !shows(emptied.html, "This chart has changes"),
        "an unchanged chart with no filter reads as changed",
      );
      const narrowed = await b.get(
        `${charts}?chart=1&filter=${encodeURIComponent("is:open")}`,
      );
      expect(
        shows(narrowed.html, "This chart has changes"),
        "a saved chart's new filter doesn't read as a change",
      );
      landed = await chartPost({
        action: "new",
        name: "Over a month",
        xField: "time",
        range: "1m",
        filter: "is:issue",
      });
      expect(
        shows(landed.html, "Saved Over a month.") &&
          shows(landed.html, "Items by state, over 1 month") &&
          !shows(landed.html, "This chart has changes"),
        "a chart over time didn't open as it was saved",
      );
      for (const [q, want] of [
        ["xField=time&range=2w", "Items by state, over 2 weeks"],
        [`xField=${statusId}`, "Items by Status"],
      ] as const) {
        const at = `${charts}?chart=2&${q}`;
        const other = await b.get(at);
        expect(
          other.status === 200 &&
            shows(other.html, want) &&
            shows(other.html, "This chart has changes"),
          `${at}: ${other.status}`,
        );
        inBudget(at, other);
        v = await audit(at, other.html);
        expect(v.length === 0, v.join("\n    "));
      }
      landed = await chartPost({
        action: "rename",
        chart: "1",
        name: "Where it stands",
      });
      expect(shows(landed.html, "Where it stands"), "the chart wasn't renamed");
      for (const q of ["rename=1", "confirm=delete"]) {
        const at = `${charts}?chart=1&${q}`;
        v = await audit(at, (await b.get(at)).html);
        expect(v.length === 0, v.join("\n    "));
      }
      landed = await chartPost({ action: "delete", chart: "1" });
      expect(
        shows(landed.html, "Deleted the chart.") &&
          !shows(landed.html, "Where it stands"),
        "the chart wasn't deleted",
      );

      // Make a copy: the copy's name, owner and drafts; it lands on the copy, with the views.
      const copyAt = `${base}/copy`;
      const cp = await b.get(copyAt);
      expect(
        cp.status === 200 && cp.html.includes('value="[COPY] Tools 2027"'),
        `${copyAt}: ${cp.status}`,
      );
      inBudget(copyAt, cp);
      v = await audit(copyAt, cp.html);
      expect(v.length === 0, v.join("\n    "));
      const copied = await b.post(copyAt, {
        title: "Tools 2028",
        owner: "pt-tools",
        drafts: "on",
      });
      expect(
        copied.status === 303 &&
          /^\/orgs\/pt-tools\/projects\/\d+$/.test(copied.location ?? ""),
        `the copy: ${copied.status} ${copied.location}`,
      );
      inBudget(copyAt, copied);
      const copyFirst = await b.get(
        must(copied.location ?? undefined, "the copy's address"),
      );
      landed = await b.get(
        must(copyFirst.location ?? undefined, "the copy's first view"),
      );
      expect(
        shows(landed.html, "Tools 2028") && shows(landed.html, "Added later"),
        "the copy has no title or drafts",
      );
      const nobody = await b.post(copyAt, {
        title: "Nowhere",
        owner: "no-such-account-pt",
      });
      landed = await b.get(
        must(nobody.location ?? undefined, "a refused copy's redirect"),
      );
      expect(
        shows(landed.html, "no account no-such-account-pt"),
        "an unknown owner wasn't named",
      );

      // Its fields: one made from a view comes back to it shown; one refused keeps what was typed;
      // each option changed on its own; and deleted once asked.
      const fieldForm = async (
        at: string,
        fields: Record<string, string>,
      ): Promise<Page> => {
        const r = await b.post(at, fields);
        expect(
          r.status === 303 && r.location !== null,
          `${at} ${JSON.stringify(fields)}: ${r.status}`,
        );
        inBudget(at, r);
        return b.get(must(r.location, "the redirect").split("#")[0] ?? "");
      };
      const fresh = `${here}/fields/new`;
      const empty = await b.get(`${fresh}?type=iteration`);
      expect(empty.status === 200, `${fresh}: ${empty.status}`);
      inBudget(fresh, empty);
      v = await audit(fresh, empty.html);
      expect(v.length === 0, v.join("\n    "));
      const noOptions = await b.post(fresh, {
        name: "Priority, please",
        type: "SINGLE_SELECT",
        options: "",
      });
      expect(
        noOptions.status === 422 &&
          noOptions.html.includes('value="Priority, please"') &&
          shows(noOptions.html, "at least one option"),
        `a select without options: ${noOptions.status}`,
      );
      inBudget(fresh, noOptions);
      const inView = await fieldForm(fresh, {
        name: "Due",
        type: "DATE",
        back: `${base}/views/1?fields=1`,
      });
      expect(
        inView.status === 200 && shows(inView.html, "Added Due"),
        "a field made from a view didn't come back to it",
      );
      const made2 = await fieldForm(fresh, {
        name: "Priority",
        type: "SINGLE_SELECT",
        options: "Now\nNext\nLater",
      });
      expect(shows(made2.html, "Added Priority."), "Priority wasn't added");
      const listedFields = await api<{ id: number; name: string }[]>(
        "GET",
        `${rest}/fields`,
      );
      const priority = `${here}/fields/${
        must(
          listedFields.find((f) => f.name === "Priority"),
          "Priority",
        ).id
      }`;
      const fpage = await b.get(priority);
      inBudget(priority, fpage);
      v = await audit(priority, fpage.html);
      expect(v.length === 0, v.join("\n    "));
      const optionAdded = await fieldForm(priority, {
        op: "option-add",
        name: "Someday",
        color: "PURPLE",
        description: "",
      });
      expect(
        shows(optionAdded.html, "Someday") && shows(optionAdded.html, "Later"),
        "adding an option lost another",
      );
      const gone = await b.get(`${priority}?confirm=delete`);
      expect(
        gone.status === 200 && shows(gone.html, "You can restore it until"),
        `before deleting a field: ${gone.status}, or it doesn't say how long it can be restored`,
      );
      v = await audit(`${priority}?confirm=delete`, gone.html);
      expect(v.length === 0, v.join("\n    "));
      const after = await fieldForm(priority, { op: "delete" });
      expect(
        shows(after.html, "Deleted the field Priority. It can be restored") &&
          shows(after.html, "Deleted fields"),
        "the field wasn't deleted, or its settings don't say it can be restored",
      );
      expect(
        (await b.get(priority)).status === 404,
        "a deleted field's page still answers",
      );
      const fieldId = priority.split("/").at(-1) ?? "";
      const endAsked = `${here}?confirm=field-end&field=${fieldId}`;
      const fieldEnd = await b.get(endAsked);
      inBudget(here, fieldEnd);
      expect(
        shows(fieldEnd.html, "Delete Priority for good?"),
        "a deleted field can't be deleted for good",
      );
      v = await audit(endAsked, fieldEnd.html);
      expect(v.length === 0, v.join("\n    "));
      to = await post({ action: "field-restore", field: fieldId });
      expect(
        to.includes("Priority+is+back") &&
          (await b.get(priority)).status === 200,
        `restoring the field: ${to}`,
      );
      await fieldForm(priority, { op: "delete" });
      to = await post({
        action: "field-end",
        field: fieldId,
        name: "Priority",
      });
      expect(
        to.includes("deleted+for+good") &&
          !shows((await b.get(here)).html, "Deleted fields"),
        `the field deleted for good: ${to}`,
      );

      // Delete: refused without the name, done with it.
      to = await post({
        action: "delete",
        verify: "nope",
        expect: "Tools 2027",
      });
      expect(to.includes("confirm=delete"), "a wrong name didn't ask again");
      const asked = await b.get(`${here}?confirm=delete`);
      v = await audit(`${here}?confirm=delete`, asked.html);
      expect(v.length === 0, v.join("\n    "));
      to = await post({
        action: "delete",
        verify: "Tools 2027",
        expect: "Tools 2027",
      });
      // It says so on a page of its own, and brings it back (githost#885).
      const deleted = `${base}/deleted`;
      expect(to === deleted, `after delete: ${to}`);
      const askedBack = await b.get(deleted);
      expect(
        askedBack.status === 200 &&
          shows(askedBack.html, "Tools 2027 is deleted") &&
          shows(askedBack.html, "It can be restored until"),
        `${deleted}: ${askedBack.status}, or it doesn't say how long it can be restored`,
      );
      inBudget(deleted, askedBack);
      v = await audit(deleted, askedBack.html);
      expect(v.length === 0, v.join("\n    "));
      const final = await b.get(`${deleted}?confirm=end`);
      v = await audit(`${deleted}?confirm=end`, final.html);
      expect(v.length === 0, v.join("\n    "));
      for (const old of [here, base]) {
        const moved = await b.get(old);
        expect(
          moved.status === 302 && moved.location === deleted,
          `${old}, deleted: ${moved.status} ${moved.location ?? ""}`,
        );
        inBudget(old, moved);
      }
      const listed = await b.get("/orgs/pt-tools/settings/repositories");
      expect(
        listed.status === 200 && shows(listed.html, "Tools 2027"),
        "the organization's deleted Projects don't list it",
      );
      inBudget("/orgs/pt-tools/settings/repositories", listed);
      v = await audit("/orgs/pt-tools/settings/repositories", listed.html);
      expect(v.length === 0, v.join("\n    "));
      const wrong = await b.post(deleted, { action: "end", verify: "Tools" });
      expect(
        wrong.location?.includes("confirm=end") === true,
        `a wrong name: ${wrong.location ?? ""}`,
      );
      const back = await b.post(deleted, { action: "restore" });
      inBudget(deleted, back);
      expect(back.status === 303, `restore: ${back.status}`);
      const again = await b.get(here);
      expect(
        again.status === 200 && shows(again.html, "Tools 2027"),
        `restored, its settings: ${again.status}`,
      );
      expect(
        (await b.get(deleted)).status === 404,
        "a Project that's there says it's deleted",
      );
      await post({
        action: "delete",
        verify: "Tools 2027",
        expect: "Tools 2027",
      });
      const ended = await b.post(deleted, {
        action: "end",
        verify: "Tools 2027",
      });
      expect(
        ended.location?.startsWith("/orgs/pt-tools/projects?") === true,
        `deleted for good: ${ended.location ?? ""}`,
      );
      for (const old of [here, deleted])
        expect(
          (await b.get(old)).status === 404,
          `${old} still answers for a Project deleted for good`,
        );

      // A person's Project: its settings and item routes.
      const { viewer } = await gql<{ viewer: { id: string } }>(
        "query{viewer{id}}",
      );
      const mine = await gql<{
        createProjectV2: { projectV2: { number: number } };
      }>(
        `mutation{createProjectV2(input:{ownerId:${JSON.stringify(viewer.id)},title:"Desk"}){projectV2{number}}}`,
      );
      const home = `/users/ada/projects/${mine.createProjectV2.projectV2.number}`;
      const hw = await b.get(`${home}/workflows`);
      expect(hw.status === 200, `${home}/workflows: ${hw.status}`);
      inBudget(`${home}/workflows`, hw);
      const hu = await b.get(`${home}/updates`);
      expect(hu.status === 200, `${home}/updates: ${hu.status}`);
      inBudget(`${home}/updates`, hu);
      const hx = await b.get(`${home}/views/1/export`);
      expect(hx.status === 200, `${home}/views/1/export: ${hx.status}`);
      inBudget(`${home}/views/1/export`, hx);
      const hi = await b.get(`${home}/insights`);
      expect(hi.status === 200, `${home}/insights: ${hi.status}`);
      inBudget(`${home}/insights`, hi);
      const hc = await b.get(`${home}/copy`);
      expect(hc.status === 200, `${home}/copy: ${hc.status}`);
      inBudget(`${home}/copy`, hc);
      const ha = await b.get(`${home}/settings/access`);
      expect(
        ha.status === 200 && !shows(ha.html, "Base role"),
        `${home}/settings/access: ${ha.status}`,
      );
      inBudget(`${home}/settings/access`, ha);
      expect(
        ha.html.includes("Owns it, and can do everything here") &&
          !ha.html.includes('aria-label="Remove ada"'),
        `${home}/settings/access: its owner can't be given less`,
      );
      const hf = await b.post(`${home}/settings/fields/new`, {
        name: "Sprint",
        type: "ITERATION",
        start: "2027-01-04",
        days: "14",
      });
      expect(
        hf.status === 303 && hf.location !== null,
        `${home}/settings/fields/new: ${hf.status}`,
      );
      inBudget(`${home}/settings/fields/new`, hf);
      const sprint = must(hf.location, "the field").split("?")[0] ?? "";
      const hsp = await b.get(sprint);
      expect(
        hsp.status === 200 && shows(hsp.html, "Iteration 3"),
        `${sprint}: ${hsp.status}`,
      );
      inBudget(sprint, hsp);
      const hs = await b.get(`${home}/settings`);
      expect(
        hs.status === 200 && shows(hs.html, "Desk"),
        `${home}/settings: ${hs.status}`,
      );
      inBudget(`${home}/settings`, hs);
      // GitHub's address for a person's drafts names them by id.
      const ada = await api<{ id: number }>("GET", "/api/v3/user");
      const mineRest = `/api/v3/user/${ada.id}/projectsV2/${mine.createProjectV2.projectV2.number}`;
      const note = (
        await api<{ id: number }>("POST", `${mineRest}/drafts`, {
          body: { title: "Read the spec" },
        })
      ).id;
      const hp = await b.post(`${home}/items/${note}`, {
        op: "draft",
        back: `${home}/views/1`,
        title: "Read the whole spec",
        body: "",
      });
      expect(hp.status === 303, `${home}/items/${note}: ${hp.status}`);
      inBudget(`${home}/items/${note}`, hp);
      await b.post(`${home}/settings`, {
        action: "delete",
        verify: "Desk",
        expect: "Desk",
      });
      const hd = await b.get(`${home}/deleted`);
      expect(
        hd.status === 200 && shows(hd.html, "Desk is deleted"),
        `${home}/deleted: ${hd.status}`,
      );
      inBudget(`${home}/deleted`, hd);
    },
  );

  // A repository's Projects tab (docs/contributing/projects.md): its linked
  // Projects as GitHub's tab lists them, recently updated first, searched by title, Open / Closed;
  // a private one only to the owner's people; the empty state where none is linked; Link a project
  // for a writer. Project folders are listed after them.
  await check(
    "projects tab: a repository's linked Projects listed and searched; Open and Closed; private ones only to the owner's people; the empty state; Link a project; each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "pt-org" },
      });
      for (const name of ["tab", "bare"])
        await api("POST", "/api/v3/orgs/pt-org/repos", {
          body: { name, private: false },
        });
      const { organization, repository } = await gql<{
        organization: { id: string };
        repository: { id: string };
      }>(
        'query{organization(login:"pt-org"){id} repository(owner:"pt-org",name:"tab"){id}}',
      );
      const make = async (
        title: string,
        set: string,
      ): Promise<{ id: string; number: number }> => {
        const made = await gql<{
          createProjectV2: { projectV2: { id: string; number: number } };
        }>(
          `mutation{createProjectV2(input:{ownerId:${JSON.stringify(organization.id)},title:${JSON.stringify(title)}}){projectV2{id number}}}`,
        );
        const p = made.createProjectV2.projectV2;
        if (set !== "")
          await gql(
            `mutation{updateProjectV2(input:{projectId:${JSON.stringify(p.id)},${set}}){projectV2{id}}}`,
          );
        return p;
      };
      const link = (p: { id: string }) =>
        gql(
          `mutation{linkProjectV2ToRepository(input:{projectId:${JSON.stringify(p.id)},repositoryId:${JSON.stringify(repository.id)}}){repository{id}}}`,
        );
      // Made in this order, so the last made is the most recently updated: Launch week, Old plans
      // (closed), then Roadmap 2027 (public, with a short description) first.
      const launch = await make("Launch week", "");
      const old = await make("Old plans", "closed:true");
      const roadmap = await make(
        "Roadmap 2027",
        'public:true,shortDescription:"What ships when, by quarter"',
      );
      await make("Unlinked idea", "");
      for (const p of [launch, old, roadmap]) await link(p);
      const tab = "/pt-org/tab/projects";
      // The list's own rows: Link a project's menu names the owner's Projects too.
      const rows = (html: string): string =>
        /<section class="lsheet[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      const page = await b.get(tab);
      expect(page.status === 200, `${tab}: ${page.status}`);
      const at = (t: string) => rows(page.html).indexOf(`>${t}<`);
      expect(
        at("Roadmap 2027") > 0 &&
          at("Roadmap 2027") < at("Launch week") &&
          !shows(rows(page.html), "Old plans"),
        "the open Projects, recently updated first, and not the closed one",
      );
      expect(
        page.html.includes(`href="/orgs/pt-org/projects/${roadmap.number}"`) &&
          shows(page.html, "What ships when, by quarter") &&
          shows(page.html, `#${roadmap.number}`) &&
          shows(page.html, "updated") &&
          page.html.includes('href="/pt-org"'),
        "a row's link, short description, number, last update or owner",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Open<[\s\S]*?>2<[\s\S]*?>Closed<[\s\S]*?>1</.test(
          page.html,
        ),
        "the Open / Closed toggle, Open chosen, with both counts",
      );
      expect(
        shows(page.html, "Private"),
        "a private Project isn't marked so for the owner",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
          page.html,
        ),
        "the Projects tab isn't current",
      );
      inBudget(tab, page);
      let v = await audit(tab, page.html);
      expect(v.length === 0, v.join("\n    "));
      // Its link opens the Project: a redirect to its first view.
      const opened = await b.get(`/orgs/pt-org/projects/${roadmap.number}`);
      expect(
        opened.status === 302 &&
          (opened.location ?? "").endsWith(
            `/orgs/pt-org/projects/${roadmap.number}/views/1`,
          ),
        `the row's link: ${opened.status} ${opened.location}`,
      );
      // Closed: the closed one.
      const closedPath = `${tab}?${new URLSearchParams({ query: "is:closed" }).toString()}`;
      expect(
        page.html.includes(`href="${closedPath.replace(/&/g, "&amp;")}"`),
        "the Closed toggle doesn't link is:closed",
      );
      const closed = await b.get(closedPath);
      expect(
        closed.status === 200 &&
          shows(rows(closed.html), "Old plans") &&
          !shows(rows(closed.html), "Launch week") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Closed</.test(
            closed.html,
          ),
        `the closed ones: ${closed.status}`,
      );
      inBudget(closedPath, closed);
      v = await audit(closedPath, closed.html);
      expect(v.length === 0, v.join("\n    "));
      // A search by title, in any case; one that matches nothing says so.
      const searchPath = `${tab}?${new URLSearchParams({ query: "is:open ROADMAP" }).toString()}`;
      const searched = await b.get(searchPath);
      expect(
        searched.status === 200 &&
          shows(rows(searched.html), "Roadmap 2027") &&
          !shows(rows(searched.html), "Launch week") &&
          searched.html.includes('value="is:open ROADMAP"'),
        `a search: ${searched.status}`,
      );
      inBudget(searchPath, searched);
      v = await audit(searchPath, searched.html);
      expect(v.length === 0, v.join("\n    "));
      const nothing = await b.get(
        `${tab}?${new URLSearchParams({ query: "zebra" }).toString()}`,
      );
      expect(
        nothing.status === 200 &&
          shows(nothing.html, "No projects match this search"),
        `a search that matches nothing: ${nothing.status}`,
      );
      // A stranger sees the public one only, and no Link a project.
      const stranger = browser();
      const seen = await stranger.get(tab);
      expect(
        seen.status === 200 &&
          shows(seen.html, "Roadmap 2027") &&
          !shows(seen.html, "Launch week") &&
          !shows(seen.html, "Link a project"),
        `a stranger's tab: ${seen.status}`,
      );
      // With none linked, a stranger is told what shows here, not to link what they can't.
      const strangerBare = await stranger.get("/pt-org/bare/projects");
      expect(
        /once they(?:'|&#39;|&#x27;)re linked to it\. <a /.test(
          strangerBare.html,
        ),
        "the empty tab's words for a stranger, and the space before its link",
      );
      inBudget(tab, seen);
      // The empty state, with Link a project for a writer, which offers the owner's open Projects.
      const barePath = "/pt-org/bare/projects";
      const bare = await b.get(barePath);
      expect(
        bare.status === 200 &&
          shows(bare.html, "No projects linked to this repository") &&
          shows(
            bare.html,
            "open projects to link: choose one under Link a project",
          ) &&
          bare.html.includes('href="/orgs/pt-org/projects"') &&
          shows(bare.html, "Link a project") &&
          !bare.html.includes('class="lstate'),
        `the empty state: ${bare.status}`,
      );
      inBudget(barePath, bare);
      v = await audit(barePath, bare.html);
      expect(v.length === 0, v.join("\n    "));
      const offered = must(
        new RegExp(
          `name="project" value="(\\d+)"[^>]*>\\s*<input type="hidden" name="title" value="Unlinked idea"`,
        ).exec(bare.html)?.[1],
        "Link a project's Unlinked idea",
      );
      const linked = await b.post(barePath, {
        op: "link",
        project: offered,
        title: "Unlinked idea",
      });
      expect(
        linked.status === 303 && (linked.location ?? "").startsWith(barePath),
        `Link a project: ${linked.status} ${linked.location}`,
      );
      const after = await b.get(
        must(linked.location ?? undefined, "where Link a project went"),
      );
      expect(
        shows(after.html, "Linked Unlinked idea.") &&
          shows(after.html, "Unlinked idea") &&
          !shows(after.html, "No projects linked to this repository"),
        "the linked Project isn't listed",
      );
      inBudget(barePath, after);
      // It's linked in the menu now, and choosing it again unlinks it.
      const pressed =
        /value="unlink"[\s\S]{0,300}?value="Unlinked idea"[\s\S]{0,120}?aria-pressed="true"/;
      expect(
        pressed.test(after.html),
        "the linked Project isn't offered to unlink",
      );
      const unlinked = await b.post(barePath, {
        op: "unlink",
        project: offered,
        title: "Unlinked idea",
      });
      const gone = await b.get(
        must(unlinked.location ?? undefined, "where unlinking went"),
      );
      expect(
        unlinked.status === 303 &&
          shows(gone.html, "Unlinked Unlinked idea.") &&
          shows(gone.html, "No projects linked to this repository") &&
          !pressed.test(gone.html),
        `unlinking: ${unlinked.status} ${unlinked.location}`,
      );
      inBudget(barePath, gone);
      // New project: made for the owner and linked here in one post, then its page; listed after.
      expect(
        shows(page.html, "New project"),
        "no New project for someone inside the owner",
      );
      const made = await b.post(tab, {
        op: "create",
        title: "Made from the tab",
      });
      const madeAt = must(made.location ?? undefined, "where New project went");
      expect(
        made.status === 303 && /^\/orgs\/pt-org\/projects\/\d+$/.test(madeAt),
        `New project: ${made.status} ${made.location}`,
      );
      inBudget(tab, made);
      const landed = await b.get(madeAt);
      expect(
        landed.status === 302 &&
          (landed.location ?? "").startsWith(`${madeAt}/views/`),
        `the new Project's page: ${landed.status} ${landed.location}`,
      );
      const withMade = await b.get(tab);
      expect(
        shows(rows(withMade.html), "Made from the tab") &&
          withMade.html.includes(`href="${madeAt}"`),
        "the new Project isn't listed on the tab",
      );
      const unnamed = await b.post(tab, { op: "create", title: " " });
      expect(
        unnamed.status === 200 &&
          shows(unnamed.html, "Give the project a name.") &&
          shows(unnamed.html, "Not created."),
        `New project with no name: ${unnamed.status}`,
      );
      inBudget(tab, unnamed);
      // Someone outside the owner gets no New project, and is told so if they post anyway.
      expect(!shows(seen.html, "New project"), "New project for a stranger");
      const outsider = browser();
      await outsider.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const theirs = await outsider.get(tab);
      expect(
        theirs.status === 200 && !shows(theirs.html, "New project"),
        `New project for someone outside the owner: ${theirs.status}`,
      );
      const refused = await outsider.post(tab, {
        op: "create",
        title: "Not mine to make",
      });
      expect(
        refused.status === 200 &&
          shows(
            refused.html.replace(/&#39;|&#x27;/g, "'"),
            "You can't create projects for pt-org.",
          ),
        `an outsider's New project: ${refused.status} ${/np-err[^>]*>([^<]*)/.exec(refused.html)?.[1] ?? ""}`,
      );
      inBudget(tab, refused);
      v = await audit(tab, refused.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  // An owner's Projects, GitHub's /orgs/<org>/projects and /users/<user>/projects: the owner's
  // profile with Projects current; Open / Closed with counts; Sort; search; 30 to a page;
  // New project for whoever may make the owner's; private ones only to its people.
  await check(
    "projects lists: an org's and a person's Projects, open and closed, sorted, searched, paged, New project; private ones to members only; each axe-clean and in budget",
    async () => {
      const routes = pageRoutes(join(root, "apps/web/src/pages"));
      const inBudget = (path: string, got: Page): void => {
        const file = must(
          routes.match(path) ?? undefined,
          `the page for ${path}`,
        );
        const ceiling = must(CEILINGS[file], `${file}'s ceiling`);
        expect(
          got.calls <= ceiling,
          `${path}: ${got.calls} subrequests > ${ceiling}`,
        );
      };
      const gql = async <T>(query: string): Promise<T> => {
        const r = await api<{ data: T | null; errors?: { message: string }[] }>(
          "POST",
          "/api/graphql",
          { body: { query } },
        );
        expect(
          r.errors === undefined && r.data !== null,
          `graphql: ${JSON.stringify(r.errors)}`,
        );
        return r.data;
      };
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "pl-org" },
      });
      await api("POST", "/api/v3/admin/organizations", {
        body: { login: "pl-empty" },
      });
      const { organization, viewer } = await gql<{
        organization: { id: string };
        viewer: { id: string };
      }>('query{organization(login:"pl-org"){id} viewer{id}}');
      const make = async (
        owner: string,
        title: string,
        set: string,
      ): Promise<number> => {
        const made = await gql<{
          createProjectV2: { projectV2: { id: string; number: number } };
        }>(
          `mutation{createProjectV2(input:{ownerId:${JSON.stringify(owner)},title:${JSON.stringify(title)}}){projectV2{id number}}}`,
        );
        const p = made.createProjectV2.projectV2;
        if (set !== "")
          await gql(
            `mutation{updateProjectV2(input:{projectId:${JSON.stringify(p.id)},${set}}){projectV2{id}}}`,
          );
        return p.number;
      };
      // Made in this order: Bulk 01–29 (private), "alpha tasks" (public), Old plans (closed), and
      // Zebra roadmap (public, made last, so the most recently updated and the newest).
      for (let i = 1; i <= 29; i++)
        await make(organization.id, `Bulk ${String(i).padStart(2, "0")}`, "");
      const alpha = await make(organization.id, "alpha tasks", "public:true");
      await make(organization.id, "Old plans", "closed:true");
      const zebra = await make(
        organization.id,
        "Zebra roadmap",
        'public:true,shortDescription:"What ships when"',
      );
      const list = "/orgs/pl-org/projects";
      const rows = (html: string): string =>
        /<section class="lsheet[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
      const titles = (html: string): string[] =>
        [
          ...rows(html).matchAll(
            /class="lr-title[^"]*"[^>]*><a [^>]*>([\s\S]*?)<\/a>/g,
          ),
        ].map((m) => (m[1] ?? "").replace(/<[^>]*>/g, "").trim());
      const page = await b.get(list);
      expect(page.status === 200, `${list}: ${page.status}`);
      const first = titles(page.html);
      expect(
        first.length === 30 &&
          first[0] === "Zebra roadmap" &&
          !first.includes("Old plans"),
        `the open Projects, 30, recently updated first: ${first.slice(0, 3).join(", ")} (${first.length})`,
      );
      expect(
        page.html.includes(`href="/orgs/pl-org/projects/${zebra}"`) &&
          shows(page.html, "What ships when") &&
          shows(page.html, "Private"),
        "a row's link, its short description, Private on a private one",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Open<[\s\S]*?>31<[\s\S]*?>Closed<[\s\S]*?>1</.test(
          page.html,
        ),
        "Open and Closed with both counts",
      );
      expect(
        /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
          page.html,
        ) && page.html.includes('href="/pl-org"'),
        "the org's profile with its Projects tab current",
      );
      expect(
        shows(page.html, "New project") &&
          shows(page.html, "Recently updated") &&
          shows(page.html, "Least recently updated"),
        "New project and the Sort menu",
      );
      inBudget(list, page);
      let v = await audit(list, page.html);
      expect(v.length === 0, v.join("\n    "));
      // The next page: the one left.
      const older = must(
        /href="([^"]*cursor=[^"]*)"/.exec(page.html)?.[1],
        "the next page's link",
      ).replace(/&amp;/g, "&");
      const second = await b.get(older);
      expect(
        second.status === 200 && titles(second.html).length === 1,
        `the second page: ${second.status} ${titles(second.html).join(", ")}`,
      );
      inBudget(older, second);
      // Sort by title: GitHub's sort:title-asc, in any case.
      const byTitle = `${list}?${new URLSearchParams({ query: "is:open sort:title-asc" }).toString()}`;
      expect(
        page.html.includes(`href="${byTitle.replace(/&/g, "&amp;")}"`),
        "the Sort menu doesn't link sort:title-asc",
      );
      const sorted = await b.get(byTitle);
      const st = titles(sorted.html);
      expect(
        sorted.status === 200 && st[0] === "alpha tasks" && st[1] === "Bulk 01",
        `by title: ${st.slice(0, 3).join(", ")}`,
      );
      inBudget(byTitle, sorted);
      v = await audit(byTitle, sorted.html);
      expect(v.length === 0, v.join("\n    "));
      const oldest = await b.get(
        `${list}?${new URLSearchParams({ query: "sort:created-asc" }).toString()}`,
      );
      expect(
        titles(oldest.html)[0] === "Bulk 01",
        `oldest first: ${titles(oldest.html)[0]}`,
      );
      // Closed, and a search by title.
      const closed = await b.get(
        `${list}?${new URLSearchParams({ query: "is:closed" }).toString()}`,
      );
      expect(
        titles(closed.html).join() === "Old plans",
        `the closed one: ${titles(closed.html).join(", ")}`,
      );
      const searchPath = `${list}?${new URLSearchParams({ query: "is:open ROADMAP" }).toString()}`;
      const searched = await b.get(searchPath);
      expect(
        titles(searched.html).join() === "Zebra roadmap" &&
          searched.html.includes('value="is:open ROADMAP"'),
        `a search: ${titles(searched.html).join(", ")}`,
      );
      inBudget(searchPath, searched);
      // A visitor, signed out, sees the public ones alone, counted alone, and opens them; a private
      // one answers as one that doesn't exist, and a Project's other pages ask for sign-in.
      const visitor = browser();
      const signedOut = await visitor.get(list);
      expect(
        signedOut.status === 200 &&
          titles(signedOut.html).join() === "Zebra roadmap,alpha tasks" &&
          // Closed has none to a visitor, and a list says no count at 0 (ListState).
          />Open<\/span>(?:(?!<\/a>)[\s\S])*>2<[\s\S]*?>Closed<\/span>\s*<\/a>/.test(
            signedOut.html,
          ) &&
          !shows(signedOut.html, "New project"),
        `a visitor's list: ${signedOut.status} ${titles(signedOut.html).join(", ")}; counts ${JSON.stringify(/>Open<[\s\S]{0,200}?>Closed<[\s\S]{0,200}?</.exec(signedOut.html)?.[0] ?? "missing")}; New project ${shows(signedOut.html, "New project") ? "shown" : "not shown"}`,
      );
      inBudget(list, signedOut);
      v = await audit(list, signedOut.html);
      expect(v.length === 0, v.join("\n    "));
      for (const words of ["is:private", "Bulk"]) {
        const none = await visitor.get(
          `${list}?query=${encodeURIComponent(`is:open ${words}`)}`,
        );
        expect(
          none.status === 200 &&
            titles(none.html).length === 0 &&
            !/>Open<[\s\S]*?>[1-9]\d*<[\s\S]*?>Closed</.test(rows(none.html)),
          `a visitor's search for ${words} says there are private ones`,
        );
      }
      const opened = await visitor.get(`${list}/${zebra}`);
      const first1 = await visitor.get(`${list}/${zebra}/views/1`);
      expect(
        opened.status === 302 &&
          first1.status === 200 &&
          shows(first1.html, "Zebra roadmap") &&
          !shows(first1.html, "Add item") &&
          first1.html.includes(`href="${list}/${zebra}/archive"`) &&
          !first1.html.includes(`href="${list}/${zebra}/copy"`),
        `a public Project for a visitor: ${opened.status}, ${first1.status}`,
      );
      inBudget(`${list}/${zebra}/views/1`, first1);
      v = await audit(`${list}/${zebra}/views/1`, first1.html);
      expect(v.length === 0, v.join("\n    "));
      // Its Insights too, as GitHub's: the burn-up and the chart by Status, with nothing to change.
      const burnup = await visitor.get(`${list}/${zebra}/insights`);
      expect(
        burnup.status === 200 &&
          shows(burnup.html, "Burn up") &&
          !shows(burnup.html, "New chart"),
        `a public Project's burn-up for a visitor: ${burnup.status}`,
      );
      inBudget(`${list}/${zebra}/insights`, burnup);
      const charts = await visitor.get(
        `${list}/${zebra}/insights?chart=status`,
      );
      expect(
        charts.status === 200 &&
          shows(charts.html, "Items by Status") &&
          !shows(charts.html, "New chart"),
        `a public Project's Insights for a visitor: ${charts.status}`,
      );
      inBudget(`${list}/${zebra}/insights`, charts);
      v = await audit(`${list}/${zebra}/insights`, charts.html);
      expect(v.length === 0, v.join("\n    "));
      // And its archived items, as GitHub's: read, with nothing to bring back or delete.
      const kept = await visitor.get(`${list}/${zebra}/archive`);
      expect(
        kept.status === 200 &&
          shows(kept.html, "Nothing is archived") &&
          shows(kept.html, "show here") &&
          !shows(kept.html, "To archive an item"),
        `a public Project's archive for a visitor: ${kept.status}`,
      );
      inBudget(`${list}/${zebra}/archive`, kept);
      v = await audit(`${list}/${zebra}/archive`, kept.html);
      expect(v.length === 0, v.join("\n    "));
      // The Project made just before "alpha tasks" is a private one; 9999 is none.
      for (const end of ["", "/views/1", "/insights", "/archive"]) {
        const hidden = await visitor.get(`${list}/${alpha - 1}${end}`);
        const missing = await visitor.get(`${list}/9999${end}`);
        // Only the address asked for may differ: never a number replaced wherever it's written.
        const said = (p: Page, n: number) =>
          p.html
            .replaceAll(`projects/${n}`, "projects/N")
            .replaceAll(`projects%2F${n}`, "projects%2FN");
        const [one, two] = [said(hidden, alpha - 1), said(missing, 9999)];
        const at = one.split("").findIndex((c, i) => c !== two[i]);
        expect(
          hidden.status === 404 &&
            missing.status === 404 &&
            hidden.calls === missing.calls &&
            one === two,
          `a private Project${end} for a visitor differs from a missing one: ${hidden.status}/${hidden.calls} and ${missing.status}/${missing.calls}; ${JSON.stringify(one.slice(Math.max(0, at - 80), at + 120))} against ${JSON.stringify(two.slice(Math.max(0, at - 80), at + 120))}`,
        );
      }
      for (const end of ["settings", "workflows", "copy"]) {
        const asks = await visitor.get(`${list}/${zebra}/${end}`);
        expect(
          asks.status === 303 && (asks.location ?? "").startsWith("/signin"),
          `${end} for a visitor: ${asks.status}`,
        );
        // The subrequest audit asks each URL again, signed in, after its worst-case data: ask it
        // signed in now too, so what it's held to is the page's own count and not a visitor's
        // redirect, which makes no calls.
        const member = await b.get(`${list}/${zebra}/${end}`);
        expect(member.status === 200, `${end} for ada: ${member.status}`);
      }
      // Made private, it's gone from a visitor's next request.
      const { organization: held } = await gql<{
        organization: { projectV2: { id: string } };
      }>(`query{organization(login:"pl-org"){projectV2(number:${zebra}){id}}}`);
      const setPublic = (on: boolean) =>
        gql(
          `mutation{updateProjectV2(input:{projectId:${JSON.stringify(held.projectV2.id)},public:${on}}){projectV2{id}}}`,
        );
      await setPublic(false);
      expect(
        titles((await visitor.get(list)).html).join() === "alpha tasks" &&
          (await visitor.get(`${list}/${zebra}/views/1`)).status === 404,
        "a Project made private still shows to a visitor",
      );
      await setPublic(true);
      expect(
        (await visitor.get("/pl-org")).html.includes(`href="${list}"`),
        "an organization's profile doesn't lead a visitor to its Projects",
      );
      // Someone signed in from outside the org sees its public ones, and no New project.
      const stranger = browser();
      await stranger.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const seen = await stranger.get(list);
      expect(
        seen.status === 200 &&
          titles(seen.html).join() === "Zebra roadmap,alpha tasks" &&
          !shows(seen.html, "New project"),
        `an outsider's list: ${seen.status} ${titles(seen.html).join(", ")}`,
      );
      inBudget(list, seen);
      // New project: made for the org, then its page; listed after.
      const made = await b.post(list, {
        op: "create",
        title: "Made from the list",
      });
      const madeAt = must(made.location ?? undefined, "where New project went");
      expect(
        made.status === 303 && /^\/orgs\/pl-org\/projects\/\d+$/.test(madeAt),
        `New project: ${made.status} ${made.location}`,
      );
      inBudget(list, made);
      expect(
        titles((await b.get(list)).html)[0] === "Made from the list",
        "the new Project isn't first on the list",
      );
      const unnamed = await b.post(list, { op: "create", title: " " });
      expect(
        unnamed.status === 200 &&
          shows(unnamed.html, "Give the project a name.") &&
          shows(unnamed.html, "Not created."),
        `New project with no name: ${unnamed.status}`,
      );
      inBudget(list, unnamed);
      v = await audit(list, unnamed.html);
      expect(v.length === 0, v.join("\n    "));
      // A template: New project offers it, is:template finds it, and one made from it has its draft.
      const pattern = await gql<{
        organization: { projectV2: { id: string } };
      }>(`query{organization(login:"pl-org"){projectV2(number:${alpha}){id}}}`);
      const patternId = JSON.stringify(pattern.organization.projectV2.id);
      await gql(
        `mutation{addProjectV2DraftIssue(input:{projectId:${patternId},title:"Write the release notes"}){projectItem{id}}}`,
      );
      await gql(
        `mutation{markProjectV2AsTemplate(input:{projectId:${patternId}}){projectV2{id}}}`,
      );
      const offering = await b.get(list);
      const chosen = must(
        /<option value="(\d+)"[^>]*>alpha tasks</.exec(offering.html)?.[1],
        "New project's choice of the template",
      );
      inBudget(list, offering);
      v = await audit(list, offering.html);
      expect(v.length === 0, v.join("\n    "));
      const onlyTemplates = await b.get(
        `${list}?query=is%3Aopen+is%3Atemplate`,
      );
      expect(
        titles(onlyTemplates.html).join() === "alpha tasks" &&
          shows(rows(onlyTemplates.html), "Template"),
        `is:template lists ${titles(onlyTemplates.html).join(", ")}`,
      );
      const from = await b.post(list, {
        op: "create",
        title: "June release",
        template: chosen,
      });
      inBudget(list, from);
      const fromAt = must(from.location ?? undefined, "where the copy went");
      const release = await b.get(`${fromAt}/views/1`);
      expect(
        from.status === 303 &&
          shows(release.html, "June release") &&
          shows(release.html, "Write the release notes"),
        `a Project made from a template: ${from.status} ${from.location}, ${release.status}`,
      );
      const refusedCopy = await b.post(list, {
        op: "create",
        title: "Kept title",
        template: "999999999",
      });
      expect(
        refusedCopy.status === 200 &&
          shows(refusedCopy.html, "Not created.") &&
          refusedCopy.html.includes('value="Kept title"'),
        `a template that's gone: ${refusedCopy.status}`,
      );
      inBudget(list, refusedCopy);
      // An org with none: the empty state alone.
      const empty = await b.get("/orgs/pl-empty/projects");
      expect(
        empty.status === 200 &&
          shows(empty.html, "pl-empty has no projects yet") &&
          !empty.html.includes('class="lstate'),
        `an org with no Projects: ${empty.status}`,
      );
      inBudget("/orgs/pl-empty/projects", empty);
      v = await audit("/orgs/pl-empty/projects", empty.html);
      expect(v.length === 0, v.join("\n    "));
      // A person's: their own, and New project, made under /users.
      const mine = await make(viewer.id, "Reading shelf", "");
      const userList = "/users/ada/projects";
      const ada = await b.get(userList);
      expect(
        ada.status === 200 &&
          ada.html.includes(`href="/users/ada/projects/${mine}"`) &&
          shows(ada.html, "New project") &&
          /aria-current="page"[^>]*>(?:(?!<\/a>)[\s\S])*>Projects</.test(
            ada.html,
          ),
        `a person's list: ${ada.status}`,
      );
      inBudget(userList, ada);
      v = await audit(userList, ada.html);
      expect(v.length === 0, v.join("\n    "));
      const theirs = await stranger.get(userList);
      expect(
        theirs.status === 200 && !shows(theirs.html, "Reading shelf"),
        `an outsider reads ada's private Project: ${theirs.status}`,
      );
      inBudget(userList, theirs);
      const personal = await b.post(userList, {
        op: "create",
        title: "Personal",
      });
      expect(
        personal.status === 303 &&
          /^\/users\/ada\/projects\/\d+$/.test(personal.location ?? ""),
        `a person's New project: ${personal.status} ${personal.location}`,
      );
      inBudget(userList, personal);
      // Shared with you: what somebody gave them a role on, on their own page and nobody else's; Leave gives it up.
      const guest = await principal(adaClaimed.session, {
        kind: "user",
        name: "pl-guest",
      });
      const guestBrowser = browser();
      await guestBrowser.post("/signin", {
        name: guest.name,
        token: guest.token,
      });
      // An agent of theirs, given a role on it too.
      const ferry = await principal(adaClaimed.session, {
        kind: "agent",
        name: "pl-ferry",
        ownerToken: guest.token,
      });
      const plan = await make(organization.id, "Shared plan", "");
      const { organization: held2, user } = await gql<{
        organization: { projectV2: { id: string } };
        user: { id: string };
      }>(
        `query{organization(login:"pl-org"){projectV2(number:${plan}){id}} user(login:"pl-guest"){id}}`,
      );
      const guestList = "/users/pl-guest/projects";
      const none = await guestBrowser.get(guestList);
      expect(
        none.status === 200 && !shows(none.html, "Shared with you"),
        `nothing shared: ${none.status}`,
      );
      await gql(
        `mutation{updateProjectV2Collaborators(input:{projectId:${JSON.stringify(held2.projectV2.id)},collaborators:[{userId:${JSON.stringify(user.id)},role:WRITER}]}){clientMutationId}}`,
      );
      const shared = await guestBrowser.get(guestList);
      expect(
        shared.status === 200 &&
          shows(shared.html, "Shared with you") &&
          shared.html.includes(`href="/orgs/pl-org/projects/${plan}"`),
        `what's shared with them: ${shared.status}`,
      );
      inBudget(guestList, shared);
      expect(
        !shared.html.includes('name="agents"'),
        "a box for agents it doesn't name",
      );
      const { node_id: ferryId } = await api<{ node_id: string }>(
        "GET",
        `/api/v3/users/${encodeURIComponent(ferry.name)}`,
      );
      await gql(
        `mutation{updateProjectV2Collaborators(input:{projectId:${JSON.stringify(held2.projectV2.id)},collaborators:[{userId:${JSON.stringify(ferryId)},role:READER}]}){clientMutationId}}`,
      );
      const withAgent = await guestBrowser.get(guestList);
      expect(
        shows(withAgent.html, "Take my agent off too: pl-ferry") &&
          !/name="agents"[^>]*checked/.test(withAgent.html),
        "no unticked box for their agent",
      );
      v = await audit(guestList, withAgent.html);
      expect(v.length === 0, v.join("\n    "));
      // ada may read the Project, and still isn't told whom it's shared with here; nor is anybody signed out.
      for (const [who, as] of [
        ["ada", b],
        ["signed out", browser()],
      ] as const) {
        const other = await as.get(guestList);
        expect(
          other.status === 200 &&
            !shows(other.html, "Shared with you") &&
            !shows(other.html, "Shared plan"),
          `${who} on somebody else's list: ${other.status}`,
        );
      }
      const leave = {
        op: "leave",
        project: must(
          /name="project" value="(\d+)"/.exec(shared.html)?.[1],
          "the Project Leave names",
        ),
        owner: "pl-org",
        number: String(plan),
        named: "pl-ferry",
      };
      const leaving = await guestBrowser.post(guestList, leave);
      expect(
        leaving.status === 303,
        `Leave: ${leaving.status} ${leaving.location}`,
      );
      inBudget(guestList, leaving);
      const afterLeaving = await guestBrowser.get(
        must(leaving.location ?? undefined, "where Leave went"),
      );
      expect(
        shows(
          afterLeaving.html,
          `You left pl-org's project #${plan}. Your agent pl-ferry still has a role there, which pl-org can take away.`,
        ),
        "it doesn't say which agent stays",
      );
      expect(
        !shows(afterLeaving.html, "Shared with you") &&
          (await guestBrowser.get(`/orgs/pl-org/projects/${plan}/views/1`))
            .status === 404,
        "a Project they left still shows to them",
      );
      // Pressed again from the page before, now with the box: they've no role to leave, so nothing is taken off.
      const again = await guestBrowser.post(guestList, {
        ...leave,
        agents: "1",
      });
      const afterAgain = await guestBrowser.get(
        must(again.location ?? undefined, "where Leave went again"),
      );
      expect(
        shows(
          afterAgain.html,
          `You'd already left pl-org's project #${plan}, so pl-ferry wasn't taken off. pl-org can take away its role.`,
        ),
        "it says an agent was taken off that wasn't",
      );
      // Each kind's address for the other goes to its own; no such owner is a 404.
      const asUser = await b.get("/users/pl-org/projects?query=is%3Aclosed");
      expect(
        asUser.status === 301 &&
          asUser.location === "/orgs/pl-org/projects?query=is%3Aclosed",
        `an org under /users: ${asUser.status} ${asUser.location}`,
      );
      const asOrg = await b.get("/orgs/ada/projects");
      expect(
        asOrg.status === 301 && asOrg.location === "/users/ada/projects",
        `a person under /orgs: ${asOrg.status} ${asOrg.location}`,
      );
      for (const nobody of [
        "/orgs/no-such-owner/projects",
        "/users/no-such-owner/projects",
      ])
        expect((await b.get(nobody)).status === 404, `${nobody} isn't a 404`);
      // The profiles link their Projects.
      expect(
        (await b.get("/pl-org")).html.includes(
          'href="/orgs/pl-org/projects"',
        ) && (await b.get("/ada")).html.includes('href="/users/ada/projects"'),
        "a profile's Projects tab",
      );
      expect(alpha > 0, "alpha tasks made");
    },
  );

  await check(
    "push protection: a refused push's link opens the secret's page for whoever pushed, and nobody else; no reason is asked for again; allowing it says until when; Code security turns it off and on; axe-clean",
    async () => {
      // Made up: a githost token's shape (crates/engine leaked.rs), nobody's. The push is refused, so atlas keeps
      // nothing of it.
      const sealed = join(tmp, "sealed");
      await git(tmp, "init", "-q", "-b", "main", sealed);
      writeFileSync(
        join(sealed, "config.env"),
        `HOST=example\nTOKEN=ghp_${"Q".repeat(43)}.1.424242\n`,
      );
      await git(sealed, "add", ".");
      await git(sealed, "commit", "-qm", "Add config");
      const token = adminBearer?.replace(/^Bearer /, "") ?? "";
      const pushed = await sh(
        "git",
        [
          "push",
          `${BASE.replace("://", `://ada:${encodeURIComponent(token)}@`)}/acceptance/atlas.git`,
          "main:refs/heads/web-sealed",
        ],
        sealed,
      );
      const page =
        /http\S+(\/acceptance\/atlas\/security\/secret-scanning\/unblock-secret\/[0-9A-Za-z]{27})/.exec(
          pushed.stderr,
        )?.[1];
      expect(
        pushed.code !== 0 && page !== undefined,
        "the push wasn't refused with a link",
      );
      const at = page;
      const me = browser(adaClaimed.session);
      const asked = await me.get(at);
      expect(
        asked.status === 200 && asked.html.includes("config.env:2"),
        `${at}: ${asked.status}`,
      );
      const v = await audit(at, asked.html);
      expect(v.length === 0, v.join("\n    "));
      const stranger = await fetch(BASE + at, { redirect: "manual" });
      await stranger.body?.cancel();
      expect(stranger.status === 404, `signed out: ${stranger.status}`);
      // The page at its most: a write the Repo refuses, then the placeholder read again.
      const unsaid = await me.post(at, {});
      expect(
        unsaid.html.includes("Choose why you&#39;re allowing it.") ||
          unsaid.html.includes("Choose why you're allowing it."),
        `no reason given: ${unsaid.status}`,
      );
      const allowed = await me.post(at, { reason: "used_in_tests" });
      expect(allowed.status === 303, `allow: ${allowed.status}`);
      const after = await me.get(at);
      expect(
        after.html.includes("Allowed.") &&
          !after.html.includes("Allow me to push this secret"),
        "the page doesn't say it's allowed",
      );

      const settings = "/acceptance/atlas/settings/security_analysis";
      const form = await me.get(settings);
      expect(form.status === 200, `${settings}: ${form.status}`);
      const w2 = await audit(settings, form.html);
      expect(w2.length === 0, w2.join("\n    "));
      const status = async () =>
        (
          await api<{
            security_and_analysis: {
              secret_scanning_push_protection: { status: string };
            };
          }>("GET", "/api/v3/repos/acceptance/atlas")
        ).security_and_analysis.secret_scanning_push_protection.status;
      await me.post(settings, {});
      expect((await status()) === "disabled", "it wasn't turned off");
      await me.post(settings, { push_protection: "on" });
      expect((await status()) === "enabled", "it wasn't turned on again");
    },
  );

  await check(
    "what follows a change: the file's page leads to the pull request its commit went to; once merged, the pull request's page deletes its branch, once",
    async () => {
      const auth = `Bearer ${ada.token}`;
      const R = "/api/v3/repos/ada/after-merge";
      await api("POST", "/api/v3/user/repos", {
        auth,
        body: { name: "after-merge", private: false, auto_init: true },
      });
      const main = await api<{ object: { sha: string } }>(
        "GET",
        `${R}/git/ref/heads/main`,
        { auth },
      );
      await api("POST", `${R}/git/refs`, {
        auth,
        body: { ref: "refs/heads/notes", sha: main.object.sha },
      });
      await api("PUT", `${R}/contents/notes.md`, {
        auth,
        body: {
          message: "Add notes",
          content: Buffer.from("Notes\n").toString("base64"),
          branch: "notes",
        },
      });
      const pull = await api<{ number: number }>("POST", `${R}/pulls`, {
        auth,
        body: { title: "Add notes", head: "notes", base: "main" },
      });
      const n = String(pull.number);
      const at = `/ada/after-merge/pull/${n}`;
      // Edited on the pull request's branch: the page after the commit says which pull request it's in.
      const editor = "/ada/after-merge/edit?ref=notes&path=notes.md";
      const open = await b.get(editor);
      const held = (k: string): string =>
        new RegExp(`name="${k}" value="([^"]*)"`).exec(open.html)?.[1] ?? "";
      const saved = await b.post(editor, {
        base: held("base"),
        eol: held("eol"),
        name: "notes.md",
        content: "More notes\r\n",
        summary: "",
        description: "",
        target: "direct",
      });
      expect(
        saved.status === 303 &&
          said(saved, "done").startsWith("Committed ") &&
          outcome(saved).get("to_pull") === n,
        `the commit doesn't lead on to its pull request: ${saved.status} ${saved.location ?? ""}`,
      );
      const file = await b.get(saved.location!);
      expect(
        file.status === 200 && file.html.includes(`href="${at}"`),
        `the file's page doesn't lead to its pull request: ${file.status}`,
      );
      expect(
        !(await b.get(at)).html.includes('value="delete-branch"'),
        "an open pull request offers to delete its branch",
      );
      await api("PUT", `${R}/pulls/${n}/merge`, { auth, body: {} });
      const merged = await b.get(at);
      expect(
        merged.html.includes('value="delete-branch"'),
        "a merged pull request doesn't offer to delete its branch",
      );
      const v = await audit(at, merged.html);
      expect(v.length === 0, v.join("\n    "));
      const gone = await b.post(at, { action: "delete-branch" });
      expect(said(gone, "done") !== "", `delete-branch: ${gone.location}`);
      expect(
        (await b.get(gone.location!)).html.includes("Deleted notes. "),
        "the page doesn't say the branch is deleted",
      );
      const branches = await api<{ name: string }[]>("GET", `${R}/branches`, {
        auth,
      });
      expect(
        branches.every((x) => x.name !== "notes"),
        "the branch is still there",
      );
      expect(
        !(await b.get(at)).html.includes('value="delete-branch"'),
        "a deleted branch is offered again",
      );
    },
  );

  await check(
    "subrequests: every page under a fixed ceiling, the shell's calls included, and no page's count grows with data",
    async () => {
      // Notifications was asked for early, before the checks since gave ada agents and pull requests
      // that wait on her. Each adds a read the page makes once, however many wait, so it's asked again
      // here: what it costs past this is growth.
      const waits = "/notifications?view=all";
      if (
        pageChecks === undefined ||
        forPages.includes("notifications/index.astro")
      )
        expect(
          (await b.get(waits)).status === 200,
          "Notifications, before there's more to show",
        );
      // So was Search, before ada had organizations and agents: which of up to four owners' goals have the words, and
      // who has them, are a fixed few reads more.
      if (pageChecks === undefined || forPages.includes("search/index.astro"))
        for (const url of [
          "/search?q=atlas&type=repositories",
          "/search?q=ada",
        ])
          expect(
            (await b.get(url)).status === 200,
            `${url}, before there's more to find`,
          );
      // The worst case: more repositories than a page lists, many issues, a long pull request
      // timeline that notifies ada, a branch with a long history, then every URL again.
      for (let i = 0; i < 105; i++)
        await api("POST", "/acceptance/repos", {
          body: {
            name: `bulk-${String(i).padStart(3, "0")}`,
            writers: ["builder"],
            readers: ["critic"],
          },
        });
      for (let i = 0; i < 105; i++)
        await api("POST", "/api/v3/repos/acceptance/atlas/issues", {
          body: { title: `Bulk issue ${i}`, body: "@ada for the budget audit" },
        });
      for (let i = 0; i < 60; i++)
        await api(
          "POST",
          `/api/v3/repos/acceptance/atlas/issues/${r1.number}/comments`,
          {
            auth: `Bearer ${builder.token}`,
            body: { body: `@ada note ${i}` },
          },
        );
      await git(w, "checkout", "-q", "-b", "long");
      for (let i = 0; i < 120; i++)
        await git(w, "commit", "-q", "--allow-empty", "-m", `long ${i}`);
      await git(w, "push", "-q", remote, "long");
      await until(
        () =>
          api<{ full_name: string }>(
            "GET",
            "/api/v3/repos/acceptance/bulk-104",
          ),
        (r) => r.full_name === "acceptance/bulk-104",
        "repo index",
      );
      // The routes no other check requests: the check-run redirect, "mark all as seen", your
      // agents (a 404 while its flag is off), and sign-out (in a second session).
      // The routes no page visit asks for, each fixed here. Each reads what it needs (the runs, guild,
      // ada-bot, ada-runs), made here where no earlier check made it. Run alone with WEB_FOR, only the
      // routes that serve those pages are asked for: a page that only this list requests is still
      // held to its ceiling when it changes.
      const wanted = (url: string): boolean => {
        if (pageChecks === undefined) return true;
        const page = budget.pageOf(url);
        return page !== null && forPages.includes(page);
      };
      const at = async (
        url: string,
        needs: readonly (() => Promise<unknown>)[],
        ask: () => Promise<void>,
      ): Promise<void> => {
        if (!wanted(url)) return;
        for (const need of needs) await need();
        await ask();
      };
      const asked = async (
        path: string,
        status: number,
        needs: readonly (() => Promise<unknown>)[] = [],
      ): Promise<void> =>
        at(path, needs, async () => {
          const got = (await b.get(path)).status;
          expect(got === status, `${path}: ${got}, not ${status}`);
        });
      const atlas = "/acceptance/atlas";
      await at("/acceptance/atlas/runs/1", [], async () => {
        await b.get("/acceptance/atlas/runs/1");
      });
      await at("/settings/agents", [], async () => {
        await b.get("/settings/agents");
      });
      await at("/-/front", [], async () => {
        await b.get("/-/front");
      });
      // Who started whom, at its worst case: a cursor auth refuses (read again from the top), and
      // the part of the tree below one agent (its name read first).
      await at("/agents/tree", [adaBot], async () => {
        await b.get("/agents/tree?after=stale");
        await b.get(
          `/agents/tree?${new URLSearchParams({ under: "ada/ada-bot", after: "stale" }).toString()}`,
        );
      });
      // Every agent here, as a site administrator reads it (/agents?everyone=1 rewrites to it, and
      // a rewrite counts as the page asked for, so it is asked for by its own path).
      await at("/agents/everyone", [], async () => {
        await b.get("/agents/everyone?everyone=1");
      });
      // The agents one person made, the same way.
      await at("/agents/made-by", [], async () => {
        const made = await b.get("/agents/made-by?everyone=1&by=ada");
        expect(
          made.status === 200 && made.html.includes("/agents/ada/ada-bot"),
          `the agents ada made: ${made.status}`,
        );
      });
      // Where the money went, over every owner the viewer answers for and one organization's.
      await at("/agents/spend", [], async () => {
        const all = await b.get("/agents/spend?days=30");
        expect(
          all.status === 200 && all.html.includes(">Spend<"),
          `where the money went: ${all.status}`,
        );
        await b.get("/agents/spend?mine=1&days=1");
      });
      // The agents that aren't running, at a refused cursor; a new message, its form and its send.
      await at("/agents/stopped", [], async () => {
        await b.get("/agents/stopped?after=stale");
      });
      await at("/notifications/new", [adaBot], async () => {
        await b.get("/notifications/new");
        // With the agent named, it goes to the box on that agent's own page.
        const named = await b.get("/notifications/new?to=ada/ada-bot");
        expect(
          named.status === 303 &&
            named.location === "/agents/ada/ada-bot#write",
          `a message to a named agent: ${named.status} ${String(named.location)}`,
        );
        await b.post("/notifications/new", {
          to: "ada/ada-bot",
          text: "From the Inbox's New message.",
        });
      });
      // The routes a page's links, forms and islands ask for, which no page visit does.
      await asked(`${atlas}/archive/main.zip`, 200);
      await asked(`${atlas}/compare/main...main`, 301);
      await asked(`${atlas}/settings/collaborators`, 301);
      await asked(`${atlas}/raw?path=README.md`, 200);
      // A web page's own window, and what its frame loads: each sends any other file to its page, and so does a web
      // page this version hasn't, once it's been looked for.
      await asked(`${atlas}/open?path=none.html`, 303);
      await asked(`${atlas}/frame?path=none.html`, 303);
      // A variable repo refuses: the page's reads, the write, and the page again.
      await at(`${atlas}/settings/actions`, [], async () => {
        await b.post(`${atlas}/settings/actions`, {
          action: "save",
          name: "1BAD",
          value: "x",
        });
      });
      await asked(`${atlas}/similar?similar=retry`, 200);
      await asked(`${atlas}/branches.json?q=ma`, 200);
      await asked(`${atlas}/tree.json?path=`, 200);
      await asked(`${atlas}/releases/download/v1.0.0/atlas-linux.tar.gz`, 200);
      // The CI routes are named for the runs' ids, known once they're played: asked for by a path of
      // the same shape, then by their own.
      const job = (what: string): string => `${atlas}/actions/jobs/1/${what}`;
      const run = (what: string): string => `${atlas}/actions/runs/1/${what}`;
      await at(job("logs"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/logs`, 200),
      );
      // Attempt 1's: the re-run's attempt 2 never finished (its test job was never played), and a
      // run's latest attempt still going has no logs ZIP (404), as the run page offers none.
      await at(run("logs"), [seedCi], () =>
        asked(`${atlas}/actions/runs/${ci.done.runId}/logs?attempt=1`, 200),
      );
      await at(job("live"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/live`, 200),
      );
      // Neither was made by the seeded job: refused after the same calls.
      await at(job("summary"), [seedCi], () =>
        asked(`${atlas}/actions/jobs/${ci.done.jobIds.test}/summary`, 404),
      );
      await at(run("artifacts/1"), [seedCi], () =>
        asked(`${atlas}/actions/runs/${ci.done.runId}/artifacts/1`, 404),
      );
      await asked(`${atlas}/blob/main/README.md`, 302);
      await asked(`${atlas}/tree/main`, 302);
      await asked(`${atlas}/commits/main`, 302);
      await asked(`${atlas}/blame/main/README.md`, 302);
      await asked(`${atlas}/pull/1/checks`, 302);
      await asked("/organizations/new", 200);
      await asked("/orgs/guild/teams", 200, [guild]);
      await asked("/settings/repositories", 200);
      await asked("/settings/security-log?what=token", 200);
      // A computer's transcripts page reads the person's computers once, whichever it is: one that
      // isn't theirs is the same read, then a 404.
      await asked("/settings/runners/computers/not-a-computer-of-yours", 404);
      await asked("/orgs/guild/settings/repositories", 200, [guild]);
      await asked("/orgs/guild/settings/audit-log?why=repository-made", 200, [
        guild,
      ]);
      await asked("/orgs/guild/settings/issue-types", 200, [guild]);
      // With somebody chosen, so the page names them too.
      await asked("/orgs/guild/settings/codespaces", 200, [
        guild,
        () =>
          api("PUT", "/api/v3/orgs/guild/codespaces/access", {
            auth: `Bearer ${adaClaimed.token}`,
            body: {
              visibility: "selected_members",
              selected_usernames: ["ada"],
            },
          }),
      ]);
      // This serve has no plans, so it's Usage: the cloud machines' month. Its ceiling counts the plan
      // and subscription too.
      await asked("/orgs/guild/settings/billing", 200, [guild]);
      // A person's own codespaces: the list, the form (filled in from a repository's Code button), the menu's read,
      // and one made here, whose settings read it. Making one asks auth, which asks the repository and its owner.
      await asked("/codespaces", 200);
      await asked("/codespaces/downloads?of=1", 404);
      await asked("/settings/sign-in?confirm=sign-out-everywhere", 200);
      await asked("/codespaces/new", 200);
      await asked(
        `/codespaces/new?repo=${encodeURIComponent("acceptance/atlas")}`,
        200,
      );
      await asked(`${atlas}/codespaces/menu`, 200);
      await at("/codespaces/new", [], async () => {
        const made = await b.post("/codespaces/new", {
          repo: "acceptance/atlas",
          setupFor: "acceptance/atlas",
          size: "standard-1",
          count: "1",
          key: "run-ts",
        });
        const name = /^\/codespaces\/([^/?]+)/.exec(made.location ?? "")?.[1];
        // Where this serve can't make one, the page still reads as for a name that isn't theirs.
        await b.get(`/codespaces/${name ?? "none-0000000000000000"}/settings`);
        await b.get("/codespaces?select=1");
        // Every terminal on one page, at its worst: one on a repository, so its name and whether she still
        // reads it are read too. More of them are the same reads. Then a press there.
        const terminals = await b.get("/codespaces/terminals");
        expect(
          terminals.status === 200,
          `/codespaces/terminals: ${String(terminals.status)}`,
        );
        await b.post("/codespaces/terminals", {
          action: "stand-by",
          name: name ?? "none-0000000000000000",
        });
      });
      // Secrets and variables: each level's list and new-secret form, and one secret's
      // form with what it's selected for (the most a page reads), then a refused save.
      await asked("/settings/codespaces", 200);
      await asked("/settings/codespaces/secrets/new", 200);
      await asked("/settings/saved?find=tide", 200);
      await asked("/orgs/guild/settings/saved", 200, [guild]);
      await asked("/orgs/guild/settings/secrets/codespaces", 200, [guild]);
      await asked("/orgs/guild/settings/secrets/actions/new", 200, [guild]);
      await asked(`${atlas}/settings/secrets/actions`, 200);
      await asked(`${atlas}/settings/secrets/codespaces/new`, 200);
      // A person's keys and an organization's: the list, a save, and the key with the form that gives it
      // open and who can have that agent use it (the most the page reads).
      for (const [list, needs] of [
        ["/settings/keys", [adaBot]],
        ["/orgs/guild/settings/keys", [adaBot, guild]],
      ] as const)
        await at(list, needs, async () => {
          const got = (await b.get(list)).status;
          expect(got === 200, `${list}: ${String(got)}, not 200`);
          const saved = await b.post(`${list}/new`, {
            name: "TIDE_KEY",
            about: "",
            key: `made-up-${randomBytes(12).toString("hex")}`,
            hosts: "api.example.com",
            how: "bearer",
            header: "",
            use: "any",
            requests: "",
          });
          const key = (saved.location ?? "").split("?")[0] ?? "";
          expect(
            saved.status === 303 && key.startsWith(`${list}/`),
            `${list}/new: ${String(saved.status)} ${saved.location ?? ""}`,
          );
          const reach = `${key}?give=1&to=ada%2Fada-bot&reach=1`;
          const giving = (await b.get(reach)).status;
          expect(giving === 200, `${reach}: ${String(giving)}, not 200`);
        });
      // An environment with rules, and a reviewer nobody has: the save's reads, then the page's.
      const staging = `${atlas}/settings/environments/staging`;
      await asked(`${staging}/secrets/new`, 200);
      await asked(`${staging}/variables?set=variable`, 200);
      await at(`${staging}/variables`, [], async () => {
        await b.post(`${staging}/variables`, {
          action: "save",
          name: "1BAD",
          value: "x",
        });
      });
      await at(staging, [], async () => {
        await b.post(staging, { action: "add-account", login: "ada" });
        await b.post(staging, { action: "add-account", login: "no-one-here" });
        const id = /name="id" value="(\d+)"/.exec((await b.get(staging)).html);
        await b.post(staging, {
          action: "remove",
          kind: "account",
          id: id?.[1] ?? "",
          who: "ada",
        });
      });
      await at("/settings/codespaces/secrets/new", [], async () => {
        await b.post("/settings/codespaces/secrets/new", {
          action: "save",
          name: "1BAD",
        });
      });
      await at(
        "/orgs/guild/settings/secrets/codespaces/new",
        [guild],
        async () => {
          await b.post("/orgs/guild/settings/secrets/codespaces/new", {
            action: "save",
            name: "1BAD",
          });
        },
      );
      await at(`${atlas}/settings/secrets/actions/new`, [], async () => {
        await b.post(`${atlas}/settings/secrets/actions/new`, {
          action: "save",
          name: "1BAD",
        });
      });
      await asked("/join", 303);
      // Their tails aren't ones these reads gave: refused, which costs the most.
      await asked("/-/read/events?after=none&wait=0", 410);
      await asked("/-/read/activity/ada?after=&wait=0", 410);
      const sid = "agent=ada%2Fada-runs&session=none";
      await asked(`/-/read/session?${sid}`, 404, [adaRuns]);
      // A comment box's read of an agent its draft mentions, with the page's cookie.
      await asked(
        "/-/read/reach?agent=ada%2Fada-runs&repo=acceptance%2Fatlas",
        200,
        [adaRuns],
      );
      await asked(`/-/read/transcript?${sid}&from=0`, 404, [adaRuns]);
      // A picture one looked at: the agent, then its Account, which has no such session.
      await asked(`/-/read/picture?${sid}&picture=${"0".repeat(64)}`, 404, [
        adaRuns,
      ]);
      // What a subagent of one did: the same.
      await asked(`/-/read/subagent?${sid}&call=1`, 404, [adaRuns]);
      // Add item's # picker at its most: a repository's issues by words (the repository, then them).
      await asked("/-/read/pick?text=acceptance%2Fatlas%23fix", 200);
      // The main menu's organizations, as somebody opens it.
      await asked("/-/read/orgs", 200);
      // The start form's roles as a repository is typed: whether the viewer reads it, then its roles.
      await asked("/-/read/roles?repo=acceptance%2Fatlas", 200);
      // A login box, on an organization's page: its members and everybody, then who one login is.
      await at("/-/read/people", [guild], async () => {
        const { id } = await api<{ id: number }>("GET", "/api/v3/orgs/guild");
        await asked(`/-/read/people?text=ad&org=${String(id)}`, 200);
        await asked(`/-/read/people?text=ada%2Fada&org=${String(id)}`, 200);
        await asked(`/-/read/who?login=ada&org=${String(id)}`, 200);
      });
      // An open agent's page asking whether it's fallen behind: the agent, its home's row, then its session and its answers.
      await asked(
        `/-/read/agent?agent=ada%2Fada-runs&of=${"0".repeat(20)}.${"0".repeat(8)}`,
        200,
        [adaRuns],
      );
      // The changelog's "since you last looked": every read moves the reader's mark (the Inbox, once).
      await at("/-/read/changelog", [], async () => {
        const body = new TextEncoder().encode(
          JSON.stringify({ at: Date.now() }),
        );
        const got = (await b.send("/-/read/changelog", body)).status;
        expect(got === 200, `/-/read/changelog: ${got}, not 200`);
      });
      // The time zone the reader's browser is in, which the next page they open has from their account.
      await at("/-/zone", [], async () => {
        const body = new TextEncoder().encode(
          JSON.stringify({ zone: "Asia/Kathmandu" }),
        );
        const got = (await b.send("/-/zone", body)).status;
        expect(got === 204, `/-/zone: ${got}, not 204`);
        const kept = '<meta name="githost-zone" content="Asia/Kathmandu"';
        expect(
          (await b.get("/settings/profile")).html.includes(kept),
          "a page doesn't have the zone the last one said",
        );
      });
      // An agent's page asking where its branch is, at its most: a branch ahead of the default one, so the open
      // pull request from it is looked up too. In ada's own repository, so no other check's lists change.
      const aheadOfMain = async (): Promise<void> => {
        const auth = `Bearer ${ada.token}`;
        await api("POST", "/api/v3/user/repos", {
          auth,
          body: { name: "where-ahead", private: false, auto_init: true },
        });
        const R = "/api/v3/repos/ada/where-ahead";
        const main = await api<{ object: { sha: string } }>(
          "GET",
          `${R}/git/ref/heads/main`,
          { auth },
        );
        await api("POST", `${R}/git/refs`, {
          auth,
          body: { ref: "refs/heads/ahead", sha: main.object.sha },
        });
        await api("PUT", `${R}/contents/AHEAD.md`, {
          auth,
          body: { message: "Ahead", content: btoa("ahead\n"), branch: "ahead" },
        });
        await api("POST", `${R}/pulls`, {
          auth,
          body: { title: "Ahead", head: "ahead", base: "main" },
        });
      };
      await asked("/-/read/where?repo=ada%2Fwhere-ahead&branch=ahead", 200, [
        aheadOfMain,
      ]);
      // The agents who can work in a repository of ada's; one nobody can see has none.
      await asked("/-/read/agents?repo=ada%2Fwhere-ahead&text=", 200);
      await asked(
        "/-/read/agents?repo=ada%2Fwhere-ahead&readers=1&text=a",
        200,
      );
      // Whom a comment there can be for, once its writer has typed an @: people too, some of them put first.
      await asked(
        "/-/read/agents?repo=ada%2Fwhere-ahead&people=1&near=ada%2Fada-runs&text=",
        200,
      );
      await asked("/-/read/agents?repo=ada%2Fnot-there&text=a", 200);
      await asked("/-/read/agents?of=ada&text=ada", 200, [adaRuns]);
      // An agent's codespace page: the shell's calls alone, whatever its codespace holds.
      await asked("/agents/ada/ada-runs/codespace", 200, [adaRuns]);
      // An app's address sent a browser here (lib/port-open.ts): ada-runs's machine, asked for and its name read
      // where it's asleep (200), or nothing ada can open (404) after the same calls.
      await at("/-/port", [adaRuns], async () => {
        const me = await api<{ id: number }>("GET", "/api/v3/user", {
          auth: `Bearer ${await adaRuns()}`,
        });
        const page = `/-/port?at=m${me.id.toString(36)}-5173&state=${"a".repeat(64)}&to=%2F`;
        const got = await b.get(page);
        expect(
          (got.status === 200 && got.html.includes("ada-runs")) ||
            got.status === 404,
          `${page}: ${String(got.status)}, not its asleep page or 404`,
        );
      });
      // A person's own codespace, one ada hasn't: asked of auth, then a 404, after the same call as one of hers.
      await asked("/codespaces/not-hers", 404);
      // An agent's machine: its id by its login, then its Account, which answers (asleep, or not its
      // person's) after the same two calls as an open one.
      await at("/-/machine/ls", [adaRuns], async () => {
        const machine = (
          await b.get("/-/machine/ls?agent=ada%2Fada-runs&path=")
        ).status;
        expect(
          machine === 404 || machine === 409,
          `/-/machine/ls: ${String(machine)}, not 404 or 409`,
        );
      });
      await at("/-/profile/ada", [], async () => {
        await browser().get("/-/profile/ada");
      });
      await at("/signin", [], async () => {
        const b2 = browser();
        await b2.post("/signin", { name: "ada", token: ada.token });
        await b2.post("/signin/out", { next: "/signin" });
      });
      budget.worstCase();
      for (const url of budget.urls()) await b.get(url);
      const { problems, table } = budget.report(!filtered);
      console.log(
        `  web subrequests, most seen / ceiling, per page:\n${table.replace(/^/gm, "    ")}`,
      );
      expect(problems.length === 0, problems.join("\n    "));
    },
  );

  await check(
    "what someone wrote is kept when its save is refused, signed out or another account's",
    async () => {
      const issues = "/acceptance/atlas/issues";
      const made = await b.post(`${issues}/new`, {
        title: "A comment that can't be saved",
        body: "",
      });
      const issue = (made.location ?? "").replace(/\?.*/, "");
      expect(
        made.status === 303 && issue.startsWith(`${issues}/`),
        `making the issue: ${made.status} ${made.location}`,
      );
      const words = "Lyon's accents are lost on import & nowhere else.";
      // As the box holds them: HTML's escapes undone.
      const drawn = (html: string) =>
        /<textarea[^>]*name="body"[^>]*>([\s\S]*?)<\/textarea>/
          .exec(html)?.[1]
          ?.replace(/&#(?:39|x27);/g, "'")
          .replaceAll("&amp;", "&");
      const shows = (p: Page, status: number, what: string) => {
        expect(
          p.status === status && p.location === null,
          `${what}: ${p.status} ${p.location}`,
        );
        expect(
          drawn(p.html)?.startsWith(words) === true,
          `${what}: the words aren't in its box`,
        );
      };
      const sendsAs = (html: string) =>
        /name="kept_as" value="(\d+)"/.exec(html)?.[1];
      // Refused: longer than a comment may be.
      const long = await b.post(
        issue,
        { action: "comment", body: words + "x".repeat(70_000) },
        true,
      );
      shows(long, 422, "too long");
      expect(
        sendsAs(long.html) !== undefined && long.html.includes("Send again"),
        "too long: no way to send it again",
      );
      const v = await audit(issue, long.html);
      expect(v.length === 0, v.join("\n    "));
      // Their session ended while they wrote.
      const c = browser();
      await c.post("/signin", { name: "ada", token: ada.token });
      const ended = browser(c.cookie.replace("githost_session=", ""));
      await c.post("/signin/out", { next: "/signin" });
      const form = { action: "comment", body: words };
      const out = await ended.post(issue, form, true);
      shows(out, 401, "signed out");
      const ada1 = sendsAs(out.html);
      expect(ada1 !== undefined, "signed out: whose words aren't known");
      // With no cookie at all, nobody knows whose they are: only to copy.
      const unknown = await browser().post(issue, form, true);
      shows(unknown, 401, "no session");
      expect(
        !unknown.html.includes("Send again"),
        "no session: offered to send as whoever signs in",
      );
      // Someone else signed in meanwhile: shown, not sent.
      const other = browser();
      await other.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const kept = { ...form, kept_as: ada1 };
      const asOther = await other.post(issue, kept, true);
      shows(asOther, 409, "another account");
      expect(
        !asOther.html.includes("Send again") &&
          !(await b.get(issue)).html.includes("nowhere else."),
        "another account: sent, or offered to",
      );
      // The account that wrote it: sent.
      const sent = await b.post(issue, kept, true);
      expect(
        sent.status === 303 && !(sent.location ?? "").includes("failed="),
        `sent again: ${sent.status} ${sent.location}`,
      );
      expect(
        (await b.get(issue)).html.includes("nowhere else."),
        "sent again: the comment isn't there",
      );
      // An issue that isn't there: the comment is refused, and kept.
      shows(await b.post(`${issues}/999999`, form, true), 422, "not found");
      // A script's own post is answered as ever.
      const script = await browser().post(issue, form);
      expect(
        script.status === 303 && (script.location ?? "").startsWith("/signin"),
        `a script's post: ${script.status} ${script.location}`,
      );
      // The words reach no log.
      expect(
        !readFileSync(join(tmp, "serve.log"), "utf8").includes("nowhere else."),
        "the words are in the server's log",
      );
    },
  );

  await check(
    "Convert to sub-issue: whoever may edit an issue gets it on each unticked checklist line, never in code; it makes the line a sub-issue, which the line then names",
    async () => {
      await api("POST", "/acceptance/repos", {
        body: { name: "cvn", writers: ["builder"], readers: ["critic"] },
      });
      const epic = await api<Issue>(
        "POST",
        "/api/v3/repos/acceptance/cvn/issues",
        {
          body: {
            title: "Get ready",
            body: "- [ ] Write the `copy` & more\n- [x] Pick a date\n\n```\n- [ ] not a line\n```\n\n- [ ] Book the room\n",
          },
        },
      );
      const page = `/acceptance/cvn/issues/${String(epic.number)}`;
      const r = await b.get(page);
      const offers = (html: string) =>
        (html.match(/>Convert to sub-issue</g) ?? []).length;
      expect(
        r.status === 200 && offers(r.html) === 2,
        `offered on the two unticked lines, not the ticked one or the one in code: ${r.status} ${offers(r.html)}`,
      );
      const v = await audit(page, r.html);
      expect(v.length === 0, v.join("\n    "));
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      expect(
        !(await reader.get(page)).html.includes("Convert to"),
        "a reader is offered it on someone else's issue",
      );
      const item = "Write the `copy` & more";
      const made = await b.post(page, { action: "promote", item });
      const back = await b.get(made.location ?? page);
      const n = /sub-issue #(\d+)\./.exec(back.html)?.[1] ?? "none";
      expect(
        made.status === 303 && n !== "none" && offers(back.html) === 1,
        `the line is converted, with a flash naming its issue: ${made.status} ${made.location}`,
      );
      const child = await b.get(`/acceptance/cvn/issues/${n}`);
      const { body } = await api<{ body: string }>(
        "GET",
        `/api/v3/repos/acceptance/cvn/issues/${String(epic.number)}`,
      );
      expect(
        child.html.includes("Sub-issue of") &&
          child.html.includes("Get ready") &&
          body.includes(`- ${item} (#${n})`),
        `the sub-issue, and the line that names it: ${child.status} ${JSON.stringify(body)}`,
      );
      // Sent again from a page read before: nothing new is made, and it says why.
      const again = await b.post(page, { action: "promote", item });
      expect(
        decodeURIComponent(again.location ?? "").includes("failed="),
        `a line that's gone: ${again.status} ${again.location}`,
      );
    },
  );

  await check(
    "the Issues list puts the newest first, as GitHub's does, and Sort puts the recently updated first",
    async () => {
      await api("POST", "/acceptance/repos", {
        body: { name: "in-order", writers: [], readers: [] },
      });
      const R = "/api/v3/repos/acceptance/in-order/issues";
      const older = await api<Issue>("POST", R, {
        body: { title: "Map the old pier" },
      });
      await api<Issue>("POST", R, { body: { title: "Light the new pier" } });
      await api("POST", `${R}/${String(older.number)}/comments`, {
        body: { body: "Still there." },
      });
      const order = async (q: string) => {
        const html = (await b.get(`/acceptance/in-order/issues${q}`)).html;
        return {
          html,
          first:
            html.indexOf("Light the new pier") <
            html.indexOf("Map the old pier"),
        };
      };
      const plain = await order("");
      expect(
        plain.first &&
          plain.html.includes("Sort: Newest") &&
          plain.html.includes("newest first"),
        "the list isn't newest first, or doesn't say so",
      );
      const updated = await order("?sort=updated-desc");
      expect(
        !updated.first && updated.html.includes("Sort: Recently updated"),
        "Recently updated doesn't put the commented one first",
      );
      expect(
        /href="\/acceptance\/in-order\/issues\?[^"]*sort=updated-desc"/.test(
          plain.html,
        ),
        `the Sort menu doesn't link Recently updated: ${(plain.html.match(/href="[^"]*sort=[^"]*"/g) ?? []).join(" ")}`,
      );
      // Pull requests: the same menu, newest first unless another order is picked.
      const pulls = (await b.get("/acceptance/atlas/pulls")).html;
      const pullsUpdated = (
        await b.get("/acceptance/atlas/pulls?sort=updated-desc")
      ).html;
      expect(
        pulls.includes("Sort: Newest") &&
          pulls.includes("newest first") &&
          pullsUpdated.includes("Sort: Recently updated"),
        "the pull requests list doesn't say its order, or Sort doesn't change it",
      );
      const v = await audit("/acceptance/in-order/issues", plain.html);
      expect(v.length === 0, v.join("\n    "));
    },
  );

  await check(
    "a reader's review: anyone who can comment may approve or ask for changes, and the page says it doesn't count, as the gate does",
    async () => {
      const R = "/api/v3/repos/acceptance/reads-along";
      const as = (who: Principal) => ({ auth: `Bearer ${who.token}` });
      const { url } = await api<{ url: string }>("POST", "/acceptance/repos", {
        body: {
          name: "reads-along",
          writers: ["builder"],
          readers: ["critic"],
        },
      });
      const second = await principal(ada.token, {
        kind: "agent",
        name: "tide-reader",
        ownerToken: ada.token,
      });
      await grant("reads-along", second, "pull", ada);
      const rw = join(tmp, "reads-along");
      const rremote = url.replace(
        "://",
        `://builder:${encodeURIComponent(builder.token)}@`,
      );
      await git(tmp, "init", "-q", "-b", "main", rw);
      writeFileSync(join(rw, "README.md"), "# Tides\n");
      await git(rw, "add", ".");
      await git(rw, "commit", "-qm", "Start");
      await git(rw, "push", "-q", rremote, "main");
      await git(rw, "switch", "-q", "-c", "tables");
      writeFileSync(join(rw, "TIDES.md"), "# Tables\n\n07:10\n");
      await git(rw, "add", ".");
      await git(rw, "commit", "-qm", "Add the tables");
      await git(rw, "push", "-q", rremote, "tables");
      await api("PUT", `${R}/branches/main/protection`, {
        body: {
          required_status_checks: null,
          enforce_admins: true,
          required_pull_request_reviews: { required_approving_review_count: 1 },
          restrictions: null,
        },
      });
      const { number } = await api<Pull>("POST", `${R}/pulls`, {
        ...as(builder),
        body: { title: "Add the tables", head: "tables", base: "main" },
      });
      const pull = `/acceptance/reads-along/pull/${String(number)}`;
      const words = (html: string) =>
        html
          .replace(/<[^>]+>/g, " ")
          .replace(/&#39;/g, "'")
          .replace(/\s+/g, " ");
      const aside = (html: string, what: "approvals" | "changes") =>
        words(
          html.split(`data-not-counted="${what}"`)[1]?.split("</li>")[0] ?? "",
        );

      // A reader is offered the review, and told first what it does.
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const offered = await reader.get(`${pull}/files`);
      expect(
        offered.html.includes('value="APPROVE"') &&
          words(offered.html).includes("so yours won't"),
        "a reader isn't offered a review that says it won't count",
      );
      const before = await reader.get(pull);
      expect(
        !before.html.includes("Your approval would count"),
        "a reader is told their approval would count",
      );
      const r = await reader.post(pull, {
        action: "review",
        event: "APPROVE",
        body: "",
      });
      expect(said(r, "done") !== "", `a reader approving: ${r.location}`);
      const asked = await api<{ id: number }>(
        "POST",
        `${R}/pulls/${String(number)}/reviews`,
        {
          ...as(second),
          body: { event: "REQUEST_CHANGES", body: "Which harbor is this?" },
        },
      );

      const page = await b.get(pull);
      expect(
        aside(page.html, "approvals").includes(
          "approved, but only reviews from those with write access count here.",
        ),
        `the merge box on the approval: ${aside(page.html, "approvals")}`,
      );
      expect(
        aside(page.html, "changes").includes("It doesn't hold the merge") &&
          page.html
            .split('data-not-counted="changes"')[1]
            ?.split("</li>")[0]
            ?.includes(`href="#pullrequestreview-${String(asked.id)}"`) ===
            true,
        `the merge box on the change request: ${aside(page.html, "changes")}`,
      );
      expect(
        page.html.split("Doesn't count toward merging").length +
          page.html.split("Doesn&#39;t count toward merging").length -
          2 >=
          2,
        "Reviewers doesn't say why the two don't count",
      );
      const v = await audit(pull, page.html);
      expect(v.length === 0, v.join("\n    "));

      // The gate agrees: it waits for an approval with them there, and one that counts is enough.
      const refused = await api("PUT", `${R}/pulls/${String(number)}/merge`, {
        body: {},
      }).then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(
        refused.includes("405"),
        `merged on a reader's approval alone: ${refused}`,
      );
      await api("POST", `${R}/pulls/${String(number)}/reviews`, {
        body: { event: "APPROVE" },
      });
      const ready = await b.get(pull);
      expect(
        aside(ready.html, "approvals").includes("approved too, but only"),
        `beside one that counts: ${aside(ready.html, "approvals")}`,
      );
      await api("PUT", `${R}/pulls/${String(number)}/merge`, { body: {} });
    },
  );

  await check(
    "issue dependencies: marked on one issue, shown on both, gone from the list when the blocker closes",
    async () => {
      const issues = "/acceptance/atlas/issues";
      const open = async (title: string) => {
        const r = await b.post(`${issues}/new`, { title, body: "" });
        const n = /\/issues\/(\d+)/.exec(r.location ?? "")?.[1];
        expect(n !== undefined, `opening ${title}: ${r.status} ${r.location}`);
        return n;
      };
      const first = await open("Choose the index's format");
      const then = await open("Publish the index");
      const at = (n: string) => `${issues}/${n}`;
      const side = async (n: string, as = b) =>
        (await as.get(at(n))).html
          .split('id="side-parent"')[1]
          ?.split("</section>")[0] ?? "";
      const row = async () =>
        (await b.get(issues)).html
          .split('class="lr ')
          .find((x) => x.includes("Publish the index")) ?? "";
      const mark = (n: string, fields: Record<string, string>) =>
        b.post(at(n), { action: "dependency", ...fields });
      const r = await mark(then, { side: "blocked_by", issue: `#${first}` });
      expect(
        r.status === 303 && (r.location ?? "").includes("done="),
        `marking it: ${r.status} ${r.location}`,
      );
      expect(
        (await side(then)).includes("Choose the index") &&
          (await side(first)).includes("Publish the index"),
        "both issues say so",
      );
      const page = await b.get(at(then));
      expect(
        page.html.includes("marked this as blocked by"),
        "its conversation says who marked it",
      );
      const v = await audit(at(then), page.html);
      expect(v.length === 0, v.join("\n    "));
      expect((await row()).includes(">Blocked<"), "the list says Blocked");
      // Refused: itself, no such number, not a number. Said beside the field, with what was typed
      // still in it (the page answers the post itself), and a missing one named.
      for (const [bad, why] of [
        [then, ""],
        ["#999999", "There&#39;s no issue #999999 here that you can see."],
        ["0", ""],
      ] as const) {
        const no = await mark(then, { side: "blocked_by", issue: bad });
        const form =
          no.html.split('id="dep-blocked_by"')[1]?.split("</form>")[0] ?? "";
        expect(
          no.status === 422 &&
            no.html.includes(`value="${bad}"`) &&
            form.includes('class="side-err') &&
            (why === "" ||
              form.includes(why) ||
              form.includes(why.replace("&#39;", "'"))),
          `blocked by ${bad}: ${no.status} ${form.slice(0, 300)}`,
        );
      }
      // By its title: words that fit one issue mark it; several are offered to choose from, and
      // choosing marks that one; none is said, beside the field, with the words kept.
      const third = await open("Index the archive");
      // Titles are found through the cross-repository index, fed after the write: until it has them.
      const one = await until(
        () => mark(third, { side: "blocked_by", issue: "Choose the ind" }),
        (r) => (r.location ?? "").includes("done="),
        "the first issue found by its title",
      );
      expect(
        (one.location ?? "").includes("done=") &&
          (await side(third)).includes("Choose the index"),
        `by title: ${one.status} ${one.location}`,
      );
      const choices = (html: string) =>
        html.split('id="dep-blocked_by"')[1]?.split("</form>")[0] ?? "";
      const several = await until(
        () => mark(then, { side: "blocked_by", issue: "index" }),
        (r) => choices(r.html).includes(`name="pick" value="${third}"`),
        "the new issue found by its title",
      );
      const offered = choices(several.html);
      expect(
        several.status === 422 &&
          offered.includes(`name="pick" value="${third}"`) &&
          offered.includes(`name="pick" value="${first}"`) &&
          !offered.includes(`name="pick" value="${then}"`),
        `several titles: ${several.status} ${offered.slice(0, 400)}`,
      );
      const chosen = await mark(then, {
        side: "blocked_by",
        issue: "index",
        pick: third,
      });
      expect(
        (chosen.location ?? "").includes("done=") &&
          (await side(then)).includes("Index the archive"),
        `choosing one: ${chosen.status} ${chosen.location}`,
      );
      await mark(then, { side: "blocked_by", issue: third, off: "1" });
      const none = await mark(then, { side: "blocked_by", issue: "zzqx" });
      expect(
        none.status === 422 &&
          none.html.includes('value="zzqx"') &&
          /No other issue here has .zzqx. in its title/.test(none.html),
        `no title: ${none.status}`,
      );
      // A parent is named the same way: by words from its title, then taken off again.
      const parented = await b.post(at(third), {
        action: "parent",
        from: "",
        parent: "Publish the",
      });
      const under = await side(third);
      expect(
        (parented.location ?? "").includes("done=") &&
          under.includes("Sub-issue of") &&
          under.includes(`#${then}<`),
        `a parent by its title: ${parented.status} ${parented.location}`,
      );
      await b.post(at(third), { action: "parent", from: then, parent: "" });
      const reader = browser();
      await reader.post("/signin", {
        name: AGENT_LOGIN("critic"),
        token: critic.token,
      });
      const read = await side(then, reader);
      expect(
        read.includes("Choose the index") && !read.includes("Mark as blocked"),
        "a reader sees it and can't change it",
      );
      // Blocked by an issue in another repository: named and linked on the timeline for whoever reads
      // that one. A reader who can't gets no line: not its title, its number or its repository.
      await api("POST", "/acceptance/repos", {
        body: { name: "deps-elsewhere", writers: ["builder"], readers: [] },
      });
      const byBuilder = { auth: `Bearer ${builder.token}` };
      const away = await api<Issue & { id: number }>(
        "POST",
        "/api/v3/repos/acceptance/deps-elsewhere/issues",
        { ...byBuilder, body: { title: "Settle the archive's license" } },
      );
      const deps = `/api/v3/repos/acceptance/atlas/issues/${then}/dependencies/blocked_by`;
      await api("POST", deps, { ...byBuilder, body: { issue_id: away.id } });
      const named = `acceptance/deps-elsewhere#${String(away.number)}`;
      const seen = await b.get(at(then));
      const line = seen.html.split("marked this as blocked by").at(-1) ?? "";
      expect(
        new RegExp(
          `^ ?<a href="/acceptance/deps-elsewhere/issues/${String(away.number)}"[^>]*>${named}</a>`,
        ).test(line),
        `a blocker in another repository is named and linked: ${line.slice(0, 200)}`,
      );
      const beside = await side(then);
      expect(
        beside.includes(`>${named}</a>`) &&
          !/An issue you can(?:'|&#39;)t see/.test(beside),
        `the sidebar names it: ${beside.slice(0, 600)}`,
      );
      // And one this repository's issue blocks there.
      const { id: thirdId } = await api<{ id: number }>(
        "GET",
        `/api/v3/repos/acceptance/atlas/issues/${third}`,
        byBuilder,
      );
      const awayDeps = `/api/v3/repos/acceptance/deps-elsewhere/issues/${String(away.number)}/dependencies/blocked_by`;
      await api("POST", awayDeps, {
        ...byBuilder,
        body: { issue_id: thirdId },
      });
      expect(
        (await side(third)).includes(`>${named}</a>`),
        "the sidebar names one it blocks in another repository",
      );
      const besideReader = await side(then, reader);
      expect(
        /An issue you can(?:'|&#39;)t see/.test(besideReader),
        `a reader is told it's waiting on something: ${besideReader.slice(0, 600)}`,
      );
      const blocks = await side(third, reader);
      expect(
        !blocks.includes("Blocking") && !/t see/.test(blocks),
        `a reader is told of one it blocks that they can't open: ${blocks.slice(0, 600)}`,
      );
      // It blocks two elsewhere: an open one the reader can open, and a closed one they can't. What
      // they're shown is the same once the second is gone, so its icon says nothing of it.
      await api("POST", "/acceptance/repos", {
        body: { name: "deps-open", writers: ["builder"], readers: ["critic"] },
      });
      const opened = await api<Issue>(
        "POST",
        "/api/v3/repos/acceptance/deps-open/issues",
        { ...byBuilder, body: { title: "List the archive" } },
      );
      await api(
        "POST",
        `/api/v3/repos/acceptance/deps-open/issues/${String(opened.number)}/dependencies/blocked_by`,
        { ...byBuilder, body: { issue_id: thirdId } },
      );
      await api(
        "PATCH",
        `/api/v3/repos/acceptance/deps-elsewhere/issues/${String(away.number)}`,
        { ...byBuilder, body: { state: "closed" } },
      );
      const blocking = async () =>
        (await side(third, reader)).split("Blocking")[1]?.split("</ul>")[0] ??
        "";
      const withHidden = await blocking();
      await api("DELETE", `${awayDeps}/${String(thirdId)}`, byBuilder);
      const without = await blocking();
      expect(
        withHidden.includes(
          `>acceptance/deps-open#${String(opened.number)}</a>`,
        ) && withHidden === without,
        `what it blocks gives away one the reader can't open: ${withHidden} / ${without}`,
      );
      const unseen = await reader.get(at(then));
      const told = [
        "deps-elsewhere",
        "archive's license",
        "archive&#39;s license",
        "another repository",
      ].filter((words) => unseen.html.includes(words));
      expect(
        unseen.status === 200 &&
          unseen.html.includes("marked this as blocked by") &&
          told.length === 0,
        `a reader who can't open the other repository is told of it: ${unseen.status} ${told.join(", ")}`,
      );
      await api("DELETE", `${deps}/${String(away.id)}`, byBuilder);
      // The blocker closes: still linked, and no longer Blocked.
      await b.post(at(first), { action: "close" });
      expect(!(await row()).includes(">Blocked<"), "closed: still Blocked");
      expect((await side(then)).includes("Closed:"), "closed: still linked");
      // Taken off from the other end.
      const off = await mark(first, {
        side: "blocking",
        issue: then,
        off: "1",
      });
      expect(
        (off.location ?? "").includes("done=") &&
          !(await side(then)).includes("Choose the index"),
        `taken off: ${off.status} ${off.location}`,
      );
    },
  );

  await check("sign out ends the session", async () => {
    const r = await b.post("/signin/out", { next: "/signin" });
    expect(
      r.status === 303 && r.location === "/signin",
      `got ${r.status} ${r.location}`,
    );
    const after = await b.get("/repos");
    expect(after.status === 303, `still signed in: ${after.status}`);
  });

  // After every page the run opens. A host that was already up may not count.
  if (process.argv.includes("--serve"))
    await check("opening a page writes only what's listed", async () => {
      const writes = await pageWrites(BASE);
      expect(
        writes.length > 0,
        "the trace has no write at all, and a credential's use is one",
      );
      const problems = unlisted(writes);
      expect(problems.length === 0, problems.join("\n    "));
    });
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${(e as Error).message}`);
  try {
    console.log(
      readFileSync(join(tmp, "serve.log"), "utf8")
        .trimEnd()
        .split("\n")
        .slice(-20)
        .join("\n"),
    );
  } catch {}
} finally {
  stop();
}
// WEB_PAGES=<file>: a whole run writes which checks request each page there (tests/web/pages.json, what
// a change's check runs for the pages it reaches); WEB_PAGES=- prints it between markers, for a run elsewhere.
const pagesOut = process.env.WEB_PAGES ?? "";
if (pagesOut !== "" && !filtered) {
  const json = `${JSON.stringify(budget.pages(), null, 2)}\n`;
  if (pagesOut === "-") console.log(`--- tests/web/pages.json\n${json}--- end`);
  else writeFileSync(pagesOut, json);
}
console.log(failures > 0 ? `\n${failures} failed` : "\nall passed");
process.exit(failures > 0 ? 1 : 0);
