// The mods in `.githost/mods/` on `pnpm serve:system`, as docs/using/mods.md teaches it: the page's own
// examples are read from the page and pushed by writers who administer nothing, so an example that
// stops working fails here. The whole path is real: git, the engine, the sandbox each hook runs in,
// the repository's queue, and what its readers see.
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
/** What the first administrator claims the instance with. */
const CODE = randomBytes(32).toString("base64url");
const MAIN = "refs/heads/main";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-hooks-"));
let serve: ChildProcess | undefined;
let base = "";

/** An agent's login on this host, by its name: its owner's, then its own. */
const login = (name: string): string => `acceptance-agents/${name}`;

interface Agent {
  readonly name: string;
  readonly token: string;
}
let ana: Agent;
let cy: Agent;
let bo: Agent;
/** Two people: ada, with a public repository, and max, who is somebody from outside there. */
let ada: Agent;
let max: Agent;
/** ada's signed-in session, for what a person does on a page. */
let adaSession = "";
let idp: Awaited<ReturnType<typeof claimIdp>> | undefined;

const field = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, k) =>
      typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined,
    v,
  );
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** The page's TypeScript examples, in order. */
const EXAMPLES = [
  ...readFileSync(join(ROOT, "docs/using/mods.md"), "utf8").matchAll(
    /^ *```ts\n([\s\S]*?)^ *```$/gm,
  ),
].map((m) => m[1] ?? "");

/** The page's one example that holds `text`. */
function example(text: string): string {
  const found = EXAMPLES.filter((e) => e.includes(text));
  strictEqual(found.length, 1, `examples on the page with ${text}`);
  return found[0] ?? "";
}

/** The file of a mod a repository is offered (apps/web/src/content/mods). */
function offered(name: string): string {
  const page = readFileSync(
    join(ROOT, "apps/web/src/content/mods", `${name}.md`),
    "utf8",
  );
  const code = /^```ts\n([\s\S]*?)^```$/m.exec(page)?.[1];
  ok(code !== undefined, name);
  return code;
}

/** `code` with `from` as `to`, which has to be there. */
function swapped(code: string, from: string, to: string): string {
  ok(code.includes(from), from);
  return code.replaceAll(from, to);
}

/** One call a mod makes, under `/repos/{owner}/{repo}`. */
type Call = readonly [method: string, path: string, body?: unknown];

/**
 * What the page says a mod can call ("What a mod can call"), by its table's own words, with the calls that
 * say it, at most 4 to a hook (contract.ts DOOR_CALLS). Changing a cell on the page fails here until its calls
 * say the same. Issue 1, pull request 2 (from `topic`), pull request 3 (from `other`) and milestone 1 are there.
 */
const MOD_CALLS: Readonly<Record<string, readonly (readonly Call[])[]>> = {
  "`GET` the repository, `/issues`, `/issues/{n}` and its `/comments`, `/events` and `/timeline`, `/issues/comments`, `/pulls`, `/pulls/{n}` and its `/reviews`, `/labels`, `/milestones`":
    [
      [
        ["GET", ""],
        ["GET", "/issues"],
        ["GET", "/issues/1"],
        ["GET", "/issues/1/comments"],
      ],
      [
        ["GET", "/issues/1/events"],
        ["GET", "/issues/1/timeline"],
        ["GET", "/issues/comments"],
        ["GET", "/pulls"],
      ],
      [
        ["GET", "/pulls/2"],
        ["GET", "/pulls/2/reviews"],
        ["GET", "/labels"],
        ["GET", "/milestones"],
      ],
    ],
  "`POST /issues`, `POST /issues/{n}/comments`": [
    [
      ["POST", "/issues", { title: "Opened by a mod" }],
      ["POST", "/issues/1/comments", { body: "Said by a mod" }],
    ],
  ],
  "`PATCH /issues/{n}` with `state`, `state_reason`, `labels`, `assignees` or `milestone`":
    [
      [
        ["PATCH", "/issues/1", { state: "closed", state_reason: "completed" }],
        ["PATCH", "/issues/1", { labels: ["bug"] }],
        ["PATCH", "/issues/1", { assignees: [login("cy")] }],
        ["PATCH", "/issues/1", { milestone: 1 }],
      ],
    ],
  "`POST`, `PUT` and `DELETE` on `/issues/{n}/labels`, `POST` and `DELETE` on `/issues/{n}/assignees`":
    [
      [
        ["POST", "/issues/2/labels", { labels: ["one", "two"] }],
        ["PUT", "/issues/2/labels", { labels: ["one"] }],
        ["DELETE", "/issues/2/labels/one"],
      ],
      [
        ["POST", "/issues/2/assignees", { assignees: [login("cy")] }],
        ["DELETE", "/issues/2/assignees", { assignees: [login("cy")] }],
      ],
    ],
  "`PATCH /pulls/{n}` with `state`": [
    [
      ["PATCH", "/pulls/3", { state: "closed" }],
      ["PATCH", "/pulls/3", { state: "open" }],
    ],
  ],
  "`POST /pulls/{n}/requested_reviewers`": [
    [["POST", "/pulls/2/requested_reviewers", { reviewers: [login("ana")] }]],
  ],
};

/** The second column of the page's table of what a mod can call. */
function callsOnPage(): readonly string[] {
  const page = readFileSync(join(ROOT, "docs/using/mods.md"), "utf8");
  const table = /^\| To +\| Calls, .*\n\| -.*\n((?:\|.*\n)+)/m.exec(page)?.[1];
  ok(table !== undefined, "the page has no table of what a mod can call");
  return table
    .trim()
    .split("\n")
    .map((row) => row.split("|")[2]?.trim() ?? "");
}

/** A request with a bearer token: its JSON, or undefined without a body. */
async function call(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
  return text === "" ? undefined : JSON.parse(text);
}

/** `read`'s first answer that isn't undefined, asked each half second for 60 s. */
async function until<T>(
  what: string,
  read: () => Promise<T | undefined>,
  otherwise: () => Promise<unknown>,
): Promise<T> {
  const end = Date.now() + 60_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() >= end)
      throw new Error(
        `no ${what} in 60 s: ${JSON.stringify(await otherwise())}`,
      );
    await sleep(500);
  }
}

const run = promisify(execFile);

async function git(
  cwd: string,
  ...args: string[]
): Promise<{ ok: boolean; said: string }> {
  try {
    const { stdout, stderr } = await run("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "system",
        GIT_AUTHOR_EMAIL: "system@example.invalid",
        GIT_COMMITTER_NAME: "system",
        GIT_COMMITTER_EMAIL: "system@example.invalid",
      },
      timeout: 120_000,
    });
    return { ok: true, said: stdout + stderr };
  } catch (e) {
    return { ok: false, said: String(field(e, "stderr") ?? e) };
  }
}

/** A clone of `repo` as `who`. */
async function clone(
  repo: string,
  who: Agent,
  owner = "acceptance",
): Promise<string> {
  const dir = join(tmp, `${repo}-${who.name}`);
  const url = `${base.replace("//", `//${who.name}:${who.token}@`)}/${owner}/${repo}.git`;
  const r = await git(tmp, "clone", "-q", url, dir);
  ok(r.ok, r.said);
  return dir;
}

/**
 * `bytes` as `name`, uploaded to `main` on the repository's page as its script does it: the file sent ahead, in a
 * pack of its own, then the commit that names it. What the page says then, or "" when it's in.
 */
async function upload(
  repo: string,
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const as = { cookie: `githost_session=${adaSession}`, origin: base };
  const page = `${base}/${repo}/upload?ref=main`;
  const shown = await (await fetch(page, { headers: as })).text();
  const opened = /name="opened" value="([^"]*)"/.exec(shown)?.[1];
  ok(opened !== undefined, shown.slice(0, 300));
  const sent = await fetch(`${base}/${repo}/upload/file?ref=main`, {
    method: "POST",
    headers: { ...as, "content-type": "application/octet-stream" },
    body: bytes,
  });
  const stored: unknown = JSON.parse(await sent.text());
  strictEqual(sent.status, 201, JSON.stringify(stored));
  const form = new FormData();
  form.set("opened", opened);
  form.set("summary", "");
  form.set("description", "");
  form.set("target", "direct");
  form.set(
    "staged",
    JSON.stringify([{ name, id: field(stored, "id"), size: bytes.length }]),
  );
  const made = await fetch(page, {
    method: "POST",
    headers: as,
    body: form,
    redirect: "manual",
  });
  const said = await made.text();
  if (made.status === 303 || made.status === 302) return "";
  ok(said !== "", String(made.status));
  return said;
}

/** Commit `files` on what `branch` holds now and push it. */
async function push(
  dir: string,
  branch: string,
  files: Readonly<Record<string, string>>,
): Promise<{ ok: boolean; said: string }> {
  await git(dir, "fetch", "-q", "origin");
  const at = await git(dir, "checkout", "-q", "-B", branch, "origin/main");
  if (!at.ok) await git(dir, "checkout", "-q", "-B", branch);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  await git(dir, "add", "-A");
  const made = await git(dir, "commit", "-qm", "a change");
  ok(made.ok, made.said);
  return git(dir, "push", "origin", `HEAD:refs/heads/${branch}`);
}

const runsOf = (repo: string, owner = "acceptance") =>
  call(
    owner === "ada" ? ada.token : ana.token,
    "GET",
    `/api/v3/repos/${owner}/${repo}/push-hooks`,
  );

/** The comment on `number` that says what `says` matches. */
const commentOn = (repo: string, number: unknown, says: RegExp) =>
  until(
    `comment saying ${String(says)}`,
    async () =>
      list(
        await call(
          ana.token,
          "GET",
          `/api/v3/repos/acceptance/${repo}/issues/${String(number)}/comments`,
        ),
      ).find((c) => says.test(String(field(c, "body")))),
    () => runsOf(repo),
  );

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  idp = await claimIdp(base, ["ada", "max"]);
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: TOKEN,
      ADMIN_CLAIM: CODE,
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
    if (process.env.SYSTEM_LOG === "1") console.error(l);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(ready, `serve exited before ready:\n${tail}`);
  const agent = async (name: string): Promise<Agent> => {
    const token = field(
      await call(TOKEN, "POST", "/acceptance/agents", { name }),
      "token",
    );
    ok(typeof token === "string");
    return { name, token };
  };
  ana = await agent("ana");
  cy = await agent("cy");
  bo = await agent("bo");
  for (const name of [
    "notes",
    "tracker",
    "fixes",
    "calls",
    "trials",
    "judged",
    "several",
  ])
    await call(TOKEN, "POST", "/acceptance/repos", {
      name,
      writers: ["ana", "cy"],
      readers: ["bo"],
    });
  const admin = await claimFirstAdminSession(base, CODE, "ada");
  ada = { name: "ada", token: admin.token };
  adaSession = admin.session;
  await call(ada.token, "POST", "/api/v3/admin/users", { login: "max" });
  // A sign-in link is made in a session the administrator signed in to, never with a token.
  const url = field(
    await call(admin.session, "POST", "/api/admin/signin/links", {
      login: "max",
    }),
    "url",
  );
  ok(typeof url === "string");
  max = {
    name: "max",
    token: (await signInByLink(base, url, "max", "max")).token,
  };
  await call(ada.token, "POST", "/api/v3/user/repos", {
    name: "offered",
    private: false,
  });
  await call(ada.token, "POST", "/api/v3/user/repos", {
    name: "twice",
    private: true,
  });
});

after(async () => {
  await idp?.close();
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
});

void describe("mods on serve:system, from docs/using/mods.md", () => {
  void it("refuses a push, and once one lands comments as the repository's mods bot and tells a reader", async () => {
    const V3 = "/api/v3/repos/acceptance/notes";
    const anas = await clone("notes", ana);
    const landed = await push(anas, "main", {
      "README.md": "# Notes\n",
      ".githost/mods/migrations.ts": example("function dropsSayWhere"),
    });
    ok(landed.ok, landed.said);

    const cys = await clone("notes", cy);
    const topic = await push(cys, "topic", { "topic.md": "a topic\n" });
    ok(topic.ok, topic.said);
    const pull = field(
      await call(cy.token, "POST", `${V3}/pulls`, {
        title: "A topic",
        head: "topic",
        base: "main",
      }),
      "number",
    );

    const refused = await push(cys, "main", {
      "migrations/0002-tags.sql": "DROP TABLE tags;\n",
    });
    ok(!refused.ok, refused.said);
    match(refused.said, /mod migrations\/dropsSayWhere refused/);
    match(
      refused.said,
      /migrations\/0002-tags\.sql: this drops data, so say where it went/,
    );

    const pushed = await push(cys, "main", {
      "migrations/0002-tags.sql":
        "-- moved: each note's tags are in notes.tags since 0001\nDROP TABLE tags;\n",
    });
    ok(pushed.ok, pushed.said);
    const comment = await commentOn(
      "notes",
      pull,
      /Migrations on main changed/,
    );
    strictEqual(field(comment, "user", "login"), "githost-mods[bot]");
    match(
      String(field(comment, "body")),
      /^<sub>\*\*Automatic message, set up by \S+\*\* · mod \[migrations\/migrationsChanged\]\(http\S+\/blob\/[0-9a-f]{40}\/\.githost\/mods\/migrations\.ts\)<\/sub>/,
    );
    const notice = await until(
      "notice",
      async () =>
        list(await call(bo.token, "GET", "/api/v3/notifications")).find(
          (n) => field(n, "reason") === "hook",
        ),
      () => runsOf("notes"),
    );
    strictEqual(
      field(notice, "subject", "title"),
      `${login("cy")} changed migrations/0002-tags.sql`,
    );
  });

  void it("comments when an issue is labeled, and lets only who it names change its own file", async () => {
    const V3 = "/api/v3/repos/acceptance/tracker";
    const anas = await clone("tracker", ana);
    const guarded = example("function needsSteps").replace(
      /\}\s*$/,
      `${example("function askAna").replace('"ana"', `"${login("ana")}"`)}}\n`,
    );
    const landed = await push(anas, "main", {
      ".githost/mods/triage.ts": guarded,
    });
    ok(landed.ok, landed.said);

    const issue = field(
      await call(cy.token, "POST", `${V3}/issues`, { title: "It stops" }),
      "number",
    );
    await call(cy.token, "POST", `${V3}/issues/${String(issue)}/labels`, {
      labels: ["bug"],
    });
    const comment = await commentOn("tracker", issue, /steps to reproduce/);
    strictEqual(field(comment, "user", "login"), "githost-mods[bot]");
    match(
      String(field(comment, "body")),
      /^<sub>\*\*Automatic message, set up by acceptance-agents\/ana\*\* · mod \[triage\/needsSteps\]\(\S+\)<\/sub>/,
    );

    const cys = await clone("tracker", cy);
    const refused = await push(cys, "main", {
      ".githost/mods/triage.ts": "export function register() {}\n",
    });
    ok(!refused.ok, refused.said);
    match(refused.said, /ana looks after \.githost\//);
    ok(
      list(field(await runsOf("tracker"), "runs")).some(
        (r) =>
          field(r, "hook") === "triage/askAna" &&
          field(r, "outcome") === "refuse" &&
          field(r, "ref") === MAIN,
      ),
    );
    const own = await push(anas, "main", {
      ".githost/mods/triage.ts": `// ana's\n${guarded}`,
    });
    ok(own.ok, own.said);
  });

  void it("keeps a hook's start when its file is pushed, and asks for the start on a label", async () => {
    const V3 = "/api/v3/repos/acceptance/fixes";
    const anas = await clone("fixes", ana);
    const landed = await push(anas, "main", {
      ".githost/mods/fixes.ts": example('start: "acme/fixer"').replaceAll(
        "acme/fixer",
        login("bo"),
      ),
    });
    ok(landed.ok, landed.said);
    // A push's verdict once lost `start`: every run then said its matcher named no agent.
    const hooks = list(
      field(list(field(await runsOf("fixes"), "mods"))[0], "hooks"),
    ).filter((h) => field(h, "start") === login("bo"));
    strictEqual(hooks.length, 2, JSON.stringify(await runsOf("fixes")));

    const issue = field(
      await call(cy.token, "POST", `${V3}/issues`, { title: "It stops" }),
      "number",
    );
    await call(cy.token, "POST", `${V3}/issues/${String(issue)}/labels`, {
      labels: ["bug"],
    });
    // auth answers: started, or why not (bo is acceptance's, not ana's to start).
    const said = await until(
      "the start's answer on its run",
      async () =>
        list(field(await runsOf("fixes"), "runs"))
          .map((r) => String(field(r, "message")))
          .find((m) => m.includes(login("bo"))),
      () => runsOf("fixes"),
    );
    match(said, /^(started|didn't start) acceptance-agents\/bo/);
    ok(!said.includes("names no agent"), said);
  });

  void it("runs several mods side by side, and leaves the others as they were when one changes (githost#573)", async () => {
    const V3 = "/api/v3/repos/acceptance/several";
    const anas = await clone("several", ana);
    const cys = await clone("several", cy);
    const releases = (word: string): string => `export function register(on) {
  on("schedule", { every: "week", at: "07:00" }, function monday($) { $.log("Monday"); });
  on("pre-receive", { paths: ["docs/**"] }, function docs($, e, next) {
    return e.changes.some((c) => c.path === "docs/${word}.md") ? { refuse: "docs: no ${word}" } : next(e);
  });
}
`;
    const triage = (
      said: string,
    ): string => `export const permissions = { issues: "write" };
export function register(on) {
  on("issues.opened", { from: "anyone" }, function greet($, e) { $.comment({ issue: e.issue.number }, "${said}"); });
  on("pre-receive", { paths: ["docs/**"] }, function docs($, e, next) {
    return e.changes.some((c) => c.path === "docs/two.md") ? { refuse: "triage: no two" } : next(e);
  });
}
`;
    /** The mods, by file, without the runs. */
    const mods = async (): Promise<Record<string, unknown>> =>
      Object.fromEntries(
        list(field(await runsOf("several"), "mods")).map((m) => [
          String(field(m, "file")),
          m,
        ]),
      );
    const put = async (
      dir: string,
      files: Readonly<Record<string, string>>,
    ): Promise<void> => {
      const pushed = await push(dir, "main", files);
      ok(pushed.ok, pushed.said);
    };
    await put(anas, { ".githost/mods/releases.ts": releases("one") });
    const alone = await mods();
    await put(cys, { ".githost/mods/triage.ts": triage("Hello") });

    // Each has who landed it and what it may do.
    const both = await mods();
    deepStrictEqual(Object.keys(both).sort(), ["releases.ts", "triage.ts"]);
    deepStrictEqual(both["releases.ts"], alone["releases.ts"]);
    strictEqual(
      field(both["releases.ts"], "landed", "by", "login"),
      login("ana"),
    );
    strictEqual(field(both["triage.ts"], "landed", "by", "login"), login("cy"));
    strictEqual(field(both["triage.ts"], "permissions", "issues"), "write");
    const planned = field(await runsOf("several"), "schedules");
    strictEqual(list(planned).length, 1, JSON.stringify(planned));

    // Either may refuse a push, whatever the other says.
    for (const [path, says] of [
      ["one", /mod releases\/docs refused[\s\S]*docs: no one/],
      ["two", /mod triage\/docs refused[\s\S]*triage: no two/],
    ] as const) {
      const refused = await push(anas, "main", { [`docs/${path}.md`]: "x\n" });
      ok(!refused.ok, refused.said);
      match(refused.said, says);
    }
    await put(anas, { "docs/three.md": "x\n" });

    // One changes, and the other keeps all it had, its schedule too.
    await put(cys, { ".githost/mods/triage.ts": triage("Welcome") });
    const changed = await mods();
    deepStrictEqual(changed["releases.ts"], alone["releases.ts"]);
    ok(
      field(changed["triage.ts"], "sha") !== field(both["triage.ts"], "sha"),
      JSON.stringify(changed),
    );
    deepStrictEqual(field(await runsOf("several"), "schedules"), planned);
    const issue = field(
      await call(bo.token, "POST", `${V3}/issues`, { title: "It stops" }),
      "number",
    );
    match(
      String(field(await commentOn("several", issue, /Welcome/), "body")),
      /^<sub>\*\*Automatic message, set up by acceptance-agents\/cy\*\* · mod \[triage\/greet\]\(\S+\/\.githost\/mods\/triage\.ts\)<\/sub>/,
    );

    // A file that doesn't load is refused by its name, and the mods stay.
    const broken = await push(cys, "main", {
      ".githost/mods/broken.ts": "export const nothing = 1;\n",
    });
    ok(!broken.ok, broken.said);
    match(broken.said, /broken\.ts/);
    deepStrictEqual(await mods(), changed);

    // The place they were before takes no more, and says where to put them.
    const old = await push(cys, "main", {
      ".githost/register.ts": triage("Hello"),
    });
    ok(!old.ok, old.said);
    match(old.said, /git mv \.githost\/register\.ts \.githost\/mods\//);

    // Deleting one ends it, and only it.
    await git(cys, "fetch", "-q", "origin");
    await git(cys, "checkout", "-q", "-B", "main", "origin/main");
    await git(cys, "rm", "-q", ".githost/mods/triage.ts");
    await git(cys, "commit", "-qm", "no triage");
    const gone = await git(cys, "push", "origin", "HEAD:refs/heads/main");
    ok(gone.ok, gone.said);
    deepStrictEqual(await mods(), alone);
    deepStrictEqual(field(await runsOf("several"), "schedules"), planned);
    await put(anas, { "docs/two.md": "x\n" });
  });

  void it("tries the page's mods before the repository runs them, and does nothing (githost#880)", async () => {
    const V3 = "/api/v3/repos/acceptance/trials";
    const tryIt = (body: unknown) =>
      call(ana.token, "POST", `${V3}/mods/try`, body);
    const hookOf = (trial: unknown, name: string): unknown => {
      const found = list(field(trial, "hooks")).find(
        (h) => field(h, "hook") === name,
      );
      ok(found !== undefined, JSON.stringify(trial));
      return found;
    };
    const cys = await clone("trials", cy);
    const first = await push(cys, "main", {
      "migrations/0001-notes.sql": "CREATE TABLE notes (id INTEGER);\n",
    });
    ok(first.ok, first.said);
    await call(cy.token, "POST", `${V3}/issues`, { title: "It stops" });

    // One that comments, on a label nobody has put on yet.
    const steps = hookOf(
      await tryIt({
        code: example("function needsSteps"),
        on: {
          event: "issues.labeled",
          number: 1,
          payload: { label: { name: "bug" } },
        },
      }),
      "needsSteps",
    );
    strictEqual(field(steps, "outcome"), "pass", JSON.stringify(steps));
    match(
      String(field(list(field(steps, "comments"))[0], "body")),
      /needsSteps<\/sub>\n\nWhat are the steps to reproduce it\?$/,
    );

    // The same from an agent's own tools, which give it no token to send that route.
    const byTool = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ana.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "try_mod",
          arguments: {
            repo: "acceptance/trials",
            code: example("function needsSteps"),
            on: {
              event: "issues.labeled",
              number: 1,
              payload: { label: { name: "bug" } },
            },
          },
        },
      }),
    });
    const told = field(await byTool.json(), "result", "structuredContent");
    deepStrictEqual(
      field(hookOf(told, "needsSteps"), "comments"),
      field(steps, "comments"),
    );

    // One that reacts to somebody else, who can only read here.
    const theirs = await tryIt({
      code: example("function needsSteps"),
      on: { event: "issues.opened", number: 1, by: login("bo") },
    });
    strictEqual(field(theirs, "on", "from"), "made-up");
    strictEqual(field(theirs, "on", "by", "can_write"), false);
    strictEqual(field(hookOf(theirs, "tellBo"), "ran"), true);

    // One on a schedule, whose agent isn't there to start.
    const stale = hookOf(
      await tryIt({
        code: example("function staleStatus"),
        on: { schedule: true },
      }),
      "staleStatus",
    );
    strictEqual(
      field(stale, "start", "agent"),
      "acme/clerk",
      JSON.stringify(stale),
    );
    ok(typeof field(stale, "start", "refused") === "string");

    // One that calls githost: read for real, then stopped at the label it would put on.
    const triage = hookOf(
      await tryIt({
        code: example("function triage"),
        on: { event: "issues.opened" },
      }),
      "triage",
    );
    strictEqual(field(triage, "outcome"), "stopped", JSON.stringify(triage));
    deepStrictEqual(
      list(field(triage, "calls")).map((c) => [
        field(c, "method"),
        field(c, "status"),
        field(c, "message"),
      ]),
      [
        ["GET", 200, null],
        ["POST", 409, "allowed, and not done: this is a trial"],
      ],
    );

    // One that hears a push, read from a branch, on the push that was made above.
    const branch = await push(cys, "mods", {
      ".githost/mods/migrations.ts": example("function dropsSayWhere"),
    });
    ok(branch.ok, branch.said);
    const moved = await tryIt({
      file: "migrations.ts",
      ref: "mods",
      on: { event: "push", ref: "main" },
    });
    strictEqual(field(moved, "on", "from"), "past");
    const changed = hookOf(moved, "migrationsChanged");
    strictEqual(field(changed, "outcome"), "pass", JSON.stringify(changed));
    match(
      String(field(list(field(changed, "notices"))[0], "text")),
      /changed migrations\/0001-notes\.sql$/,
    );
    strictEqual(field(hookOf(moved, "dropsSayWhere"), "outcome"), "pass");

    // And on everything of the past month that one of them hears: the issue, and the push.
    const past = await tryIt({
      code: `export function register(on) {
        on("issues.opened", function opened($, e) { $.log(e.issue.title); });
        on("push", { ref: "${MAIN}", paths: ["migrations/**"] }, function moved($, e) { $.log(e.changes.map((c) => c.path).join()); });
      }`,
      on: { past: {} },
    });
    deepStrictEqual(
      list(field(past, "events")).map((e) =>
        list(field(e, "hooks")).map((h) => field(h, "logs")),
      ),
      [[["It stops"]], [["migrations/0001-notes.sql"]]],
      JSON.stringify(past),
    );
    strictEqual(field(past, "next"), null);

    // Nothing was said, labeled, told or run.
    deepStrictEqual(
      list(await call(ana.token, "GET", `${V3}/issues/1/comments`)),
      [],
    );
    const issue = await call(ana.token, "GET", `${V3}/issues/1`);
    deepStrictEqual(list(field(issue, "labels")), []);
    deepStrictEqual(list(field(await runsOf("trials"), "runs")), []);
  });

  void it("tries a mod that refuses pushes on one that went in, one not made yet, and the past (githost#880)", async () => {
    const tryIt = (body: unknown) =>
      call(ana.token, "POST", "/api/v3/repos/acceptance/judged/mods/try", body);
    const cys = await clone("judged", cy);
    const drops = "DROP TABLE tags;\n";
    for (const [branch, files] of [
      ["main", { "README.md": "# Judged\n" }],
      ["tags", { "migrations/0002-tags.sql": drops }],
      // main goes on meanwhile: what it has had since isn't the branch's doing.
      ["main", { "data/big.bin": "\0".repeat(200_000), "a.txt": "12345" }],
    ] as const) {
      const pushed = await push(cys, branch, files);
      ok(pushed.ok, pushed.said);
    }

    // The guide's, on a branch as it would be pushed to main.
    const mine = await tryIt({
      code: example("function dropsSayWhere"),
      on: { event: "pre-receive", head: "tags" },
    });
    strictEqual(field(mine, "on", "event"), "push");
    strictEqual(field(mine, "on", "from"), "made-up");
    const refused = list(field(mine, "hooks")).find(
      (h) => field(h, "hook") === "dropsSayWhere",
    );
    strictEqual(field(refused, "outcome"), "refuse", JSON.stringify(mine));
    match(
      String(field(refused, "message")),
      /^migrations\/0002-tags\.sql: this drops data/,
    );

    // One that goes by each file's size: past 64 KiB, and of what isn't text.
    const sizes = `export function register(on) {
      on("pre-receive", { ref: "${MAIN}" }, function small($, e) {
        $.log(e.pusher.name, e.pusher.kind, e.changes.map((c) => c.path + " " + c.size).join());
        if (e.changes.some((c) => c.size > 100000)) return { refuse: "too large" };
      });
    }`;
    const now = list(
      field(await tryIt({ code: sizes, on: { event: "push" } }), "hooks"),
    )[0];
    deepStrictEqual(
      [field(now, "outcome"), field(now, "message"), field(now, "logs")],
      [
        "refuse",
        "too large",
        [`${login("cy")} agent a.txt 5,data/big.bin 200000`],
      ],
      JSON.stringify(now),
    );
    const branch = list(
      field(await tryIt({ code: sizes, on: { head: "tags" } }), "hooks"),
    )[0];
    deepStrictEqual(field(branch, "logs"), [
      `${login("ana")} agent migrations/0002-tags.sql ${String(drops.length)}`,
    ]);

    // Asked for one of two that judge, only it does.
    const two = await tryIt({
      code: `export function register(on) {
        on("pre-receive", function first($, e) { return { refuse: "no" }; });
        on("pre-receive", { paths: ["docs/**"] }, function docs($, e) { return { refuse: "no docs" }; });
        on("pre-receive", function last($, e, next) { return next(e); });
      }`,
      hook: "last",
      on: { event: "push", ref: "main" },
    });
    deepStrictEqual(
      list(field(two, "hooks")).map((h) => [
        field(h, "outcome"),
        field(h, "why_not"),
      ]),
      [
        [null, "you asked for last alone"],
        [null, "you asked for last alone"],
        ["pass", null],
      ],
    );
    const three = await tryIt({
      code: `export function register(on) {
        on("pre-receive", { paths: ["docs/**"] }, function docs($, e) { return { refuse: "no docs" }; });
      }`,
      on: { event: "push", ref: "main" },
    });
    strictEqual(
      field(list(field(three, "hooks"))[0], "why_not"),
      "it covers docs/**, and this push changed none of them",
    );

    // Every push to main of the past month, newest first.
    const past = await tryIt({ code: sizes, on: { past: {} } });
    deepStrictEqual(
      list(field(past, "events")).map((e) =>
        list(field(e, "hooks")).map((h) => field(h, "outcome")),
      ),
      [["refuse"], ["pass"]],
      JSON.stringify(past),
    );
    strictEqual(field(past, "next"), null);
    deepStrictEqual(list(field(await runsOf("judged"), "runs")), []);

    // What it said is what a push then meets.
    const mod = await push(cys, "main", { ".githost/mods/sizes.ts": sizes });
    ok(mod.ok, mod.said);
    const real = await push(cys, "main", { "b.bin": "\0".repeat(200_000) });
    ok(!real.ok, real.said);
    match(
      real.said,
      /b\.bin 200000[\s\S]*mod sizes\/small refused[\s\S]*too large/,
    );
  });

  void it("keeps out of the default branch a mod whose folder lists its name twice, and says how to mend it", async () => {
    const adas = await clone("twice", ada, "ada");
    const says = (what: string): string =>
      `export const permissions = {};\nexport function register(on) { on("pre-receive", function says($, e) { return { refuse: "${what}" }; }); }\n`;
    const first = await push(adas, "main", { "README.md": "# Twice\n" });
    ok(first.ok, first.said);
    const file = join(adas, ".git", "one-side");
    const blob = async (text: string): Promise<string> => {
      writeFileSync(file, text);
      return (await git(adas, "hash-object", "-w", file)).said.trim();
    };
    // `git mktree` makes what `git add` never would: a folder with one name for two files.
    const tree = async (...entries: string[]): Promise<string> => {
      writeFileSync(file, entries.map((e) => e + "\n").join(""));
      const { stdout } = await run(
        "sh",
        ["-c", 'exec git mktree < "$1"', "sh", file],
        { cwd: adas },
      );
      return stdout.trim();
    };
    const mods = await tree(
      `100644 blob ${await blob(says("one"))}\ta.ts`,
      `100644 blob ${await blob(says("two"))}\ta.ts`,
    );
    const root = await tree(
      `040000 tree ${await tree(`040000 tree ${mods}\tmods`)}\t.githost`,
      `100644 blob ${await blob("# Twice\n")}\tREADME.md`,
    );
    const commit = (
      await git(adas, "commit-tree", root, "-p", "origin/main", "-m", "Twice")
    ).said.trim();
    const refused = await git(
      adas,
      "push",
      "origin",
      `${commit}:refs/heads/main`,
    );
    ok(!refused.ok, refused.said);
    ok(
      refused.said
        .replace(/\s*\nremote:\s*/g, " ")
        .includes(".githost/mods lists a.ts twice"),
      refused.said,
    );
    // Another branch may hold it, and nothing there is run; nor does a trial choose one of the two.
    const beside = await git(
      adas,
      "push",
      "origin",
      `${commit}:refs/heads/beside`,
    );
    ok(beside.ok, beside.said);
    // Whoever pushed it is told (githost#1022).
    match(
      beside.said.replace(/\s*\nremote:\s*/g, " "),
      /warning: folder [0-9a-f]{10} lists "a\.ts" twice\. git show gives one/,
    );
    const tried = await fetch(`${base}/api/v3/repos/ada/twice/mods/try`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        file: "a.ts",
        ref: "beside",
        on: { files: [{ path: "a.txt", text: "a" }] },
      }),
    });
    const answer = await tried.text();
    strictEqual(tried.status, 422, answer);
    ok(answer.includes("lists a.ts twice"), answer);
    // What the refusal says to run mends it.
    await git(adas, "checkout", "-q", "-B", "main", commit);
    await git(adas, "rm", "-rq", "--cached", ".githost");
    await git(adas, "add", ".githost");
    await git(adas, "commit", "-q", "--allow-empty", "-m", "List each once");
    const mended = await git(adas, "push", "origin", "HEAD:refs/heads/main");
    ok(mended.ok, mended.said);
    const now = await push(adas, "main", { "b.txt": "b\n" });
    ok(!now.ok, now.said);
  });

  void it("runs the mods a repository is offered, as they say on their cards (githost#881)", async () => {
    const V3 = "/api/v3/repos/ada/offered";
    const adas = await clone("offered", ada, "ada");
    const first = await push(adas, "main", { "README.md": "# Offered\n" });
    ok(first.ok, first.said);
    const hookOf = async (code: string): Promise<unknown> =>
      list(
        field(
          await call(ada.token, "POST", `${V3}/mods/try`, {
            code,
            on: { schedule: true },
          }),
          "hooks",
        ),
      )[0];

    // A day with nothing waiting says nothing.
    const waiting = swapped(
      swapped(offered("unanswered-issues"), "your-login", "ada"),
      "DAYS = 3",
      "DAYS = 0",
    );
    const none = await hookOf(waiting);
    strictEqual(field(none, "outcome"), "pass", JSON.stringify(none));
    deepStrictEqual(field(none, "notices"), []);

    // An issue from somebody outside, one by somebody who works here, and one that's answered.
    await call(max.token, "POST", `${V3}/issues`, {
      title: "It stops",
      body: "After the second step.",
    });
    await call(ada.token, "POST", `${V3}/issues`, { title: "Our own" });
    await call(max.token, "POST", `${V3}/issues`, { title: "Answered" });
    await call(ada.token, "POST", `${V3}/issues/3/comments`, { body: "Yes." });
    // One that a mod asked about, and whoever opened it answered, still waits for somebody who works here.
    const asks = await push(adas, "main", {
      ".githost/mods/asks.ts": `export const permissions = { issues: "write" };
export function register(on) {
  on("issues.opened", { from: "anyone" }, function asks($, e) {
    if (e.issue.title === "Help") $.comment({ issue: e.issue.number }, "What happened?");
  });
}
`,
    });
    ok(asks.ok, asks.said);
    await call(max.token, "POST", `${V3}/issues`, { title: "Help" });
    const asked = () => call(ada.token, "GET", `${V3}/issues/4/comments`);
    const asker = await until(
      "question from the mod",
      async () => field(list(await asked())[0], "user", "login"),
      () => call(ada.token, "GET", `${V3}/push-hooks`),
    );
    strictEqual(asker, "githost-mods[bot]");
    await call(max.token, "POST", `${V3}/issues/4/comments`, {
      body: "It stops after the second step.",
    });
    const told = await hookOf(waiting);
    deepStrictEqual(
      list(field(told, "notices")).map((n) => [
        field(n, "to"),
        field(n, "text"),
      ]),
      // The newer one says nothing under its title, so it comes last.
      [[["ada"], "No answer in 0 days: #1 It stops, #4 Help"]],
      JSON.stringify(told),
    );
    deepStrictEqual(field(list(field(told, "notices"))[0], "unheard"), []);

    // A file over 10 MB is refused by name on any branch, and the same content only moved isn't.
    const large = await push(adas, "main", {
      "big.bin": "\0".repeat(10_000_001),
    });
    ok(large.ok, large.said);
    const files = offered("no-large-files");
    const sizes = await call(ada.token, "POST", `${V3}/mods/try`, {
      code: files,
      on: { past: {} },
    });
    const refused = list(field(sizes, "events")).flatMap((x) =>
      list(field(x, "hooks"))
        .map((h) => field(h, "message"))
        .filter((m) => typeof m === "string"),
    );
    strictEqual(refused.length, 1, JSON.stringify(sizes));
    match(
      refused[0] ?? "",
      /^big\.bin is 10\.0 MB, and files here stay under 10 MB\.\nLeave it out, or attach it to a release, on the repository's Releases page\. If you're pushing with git, take it out of the commit that adds it/,
    );
    // What each of the two that refuse says of a file somebody makes up, before it's committed.
    for (const [mod, file, says] of [
      [
        "no-large-files",
        { path: "video.mov", size: 50_000_000 },
        /^video\.mov is 50\.0 MB/,
      ],
      [
        "no-home-paths",
        { path: "notes.md", text: `Photos:\n${"/Users/"}maria/Pictures\n` },
        /^notes\.md:2 names a folder/,
      ],
    ] as const) {
      const said = await call(ada.token, "POST", `${V3}/mods/try`, {
        code: offered(mod),
        on: { files: [file, { path: "fine.md", text: "~/Pictures\n" }] },
      });
      const [hook] = list(field(said, "hooks"));
      strictEqual(field(hook, "outcome"), "refuse", JSON.stringify(said));
      match(String(field(hook, "message")), says);
    }
    // On a branch that adds one and takes it out again: a trial says what the push would have met (githost#988).
    const goes = await push(adas, "topic-5", {
      "gone.bin": "\0".repeat(11_000_000),
    });
    ok(goes.ok, goes.said);
    await git(adas, "rm", "-q", "gone.bin");
    await git(adas, "commit", "-qm", "take it out");
    const gone = await git(adas, "push", "origin", "HEAD:refs/heads/topic-5");
    ok(gone.ok, gone.said);
    const tried = await call(ada.token, "POST", `${V3}/mods/try`, {
      code: files,
      on: { head: "topic-5" },
    });
    match(
      String(field(list(field(tried, "hooks"))[0], "message")),
      /^gone\.bin in [0-9a-f]{7} is 11\.0 MB/,
      JSON.stringify(tried),
    );
    const kept = await push(adas, "main", {
      ".githost/mods/no-large-files.ts": files,
    });
    ok(kept.ok, kept.said);
    const again = await push(adas, "topic-2", {
      "a.bin": "\0".repeat(10_000_002),
      "b.bin": "\0".repeat(12_000_000),
      "small.txt": "small\n",
    });
    ok(!again.ok, again.said);
    match(
      again.said,
      /a\.bin is 10\.0 MB, b\.bin is 12\.0 MB, and files here stay under 10 MB\.\s+remote: {3}Leave them out, or attach them to a release, on the repository's Releases page\. If you're pushing with git, take them out of the commits that add them/,
    );
    // Deleting them in a commit on top leaves them in the history, so it's refused as well, naming the commit
    // that adds them (githost#988). One commit that never had them goes in.
    const adds = (await git(adas, "rev-parse", "--short=7", "HEAD")).said;
    await git(adas, "rm", "-q", "a.bin", "b.bin");
    await git(adas, "commit", "-qm", "take them out");
    const onTop = await git(adas, "push", "origin", "HEAD:refs/heads/topic-2");
    ok(!onTop.ok, onTop.said);
    ok(onTop.said.includes(`a.bin in ${adds.trim()} is 10.0 MB`), onTop.said);
    await git(adas, "reset", "-q", "--soft", "origin/main");
    await git(adas, "commit", "-qm", "small alone");
    const squashed = await git(
      adas,
      "push",
      "origin",
      "HEAD:refs/heads/topic-2",
    );
    ok(squashed.ok, squashed.said);
    await git(adas, "checkout", "-q", "-B", "main", "origin/main");
    await git(adas, "mv", "big.bin", "moved.bin");
    await git(adas, "commit", "-qm", "move it");
    const moved = await git(adas, "push", "origin", "HEAD:refs/heads/main");
    ok(moved.ok, moved.said);

    // Uploaded on the page it's the same: refused by its size, and a small one goes in (githost#1020).
    // Content never pushed here: the engine would know the size of a blob the repository has already.
    const uploaded = await upload(
      "ada/offered",
      "video.bin",
      new Uint8Array(11_500_000),
    );
    ok(uploaded.includes("video.bin is 11.5 MB"), uploaded);
    strictEqual(
      await upload("ada/offered", "tiny.bin", new Uint8Array(1_000)),
      "",
    );

    // Somebody's home folder is refused by its place and not its words, on a line the push adds.
    const old = await push(adas, "main", {
      "notes.md": "Notes\nIn /Users/zoe/web/\n", // paths-ok
    });
    ok(old.ok, old.said);
    const paths = await push(adas, "main", {
      ".githost/mods/no-home-paths.ts": offered("no-home-paths"),
    });
    ok(paths.ok, paths.said);
    // An uploaded file's text is read as a pushed one's, and so is what the contents API writes. A hook that reads
    // text and doesn't take part of a push refuses what it can't see, so it says the uploads were all seen.
    const strict = await push(adas, "main", {
      ".githost/mods/strict.ts": `export const permissions = {};
export function register(on) {
  on("pre-receive", { content: true, paths: ["**/*.txt"] }, function strict($, e, next) {
    return e.changes.some((c) => c.new?.includes("secret plan")) ? { refuse: "that's a secret plan" } : next(e);
  });
}
`,
    });
    ok(strict.ok, strict.said);
    const bytesOf = (text: string) => new Uint8Array(Buffer.from(text));
    const home = "cd /Users/zoe\n"; // paths-ok
    const lines = await upload("ada/offered", "up.sh", bytesOf(home));
    ok(lines.includes("up.sh:1 names a folder"), lines);
    // Every line is named at once, with what Windows calls a home, and a mark that a page doesn't show (githost#881).
    const table = (name: string, mark: string) =>
      bytesOf(
        `| Mac | /Users/${name}/a.txt |${mark}\n| Windows | C:\\Users\\${name}\\a.txt |${mark}\n\n| Linux | /home/${name}/a.txt |${mark}\n`,
      );
    const where = await upload("ada/offered", "where.md", table("sam", ""));
    ok(where.includes("where.md:1, 2, 4 each name a folder"), where);
    ok(where.includes("%USERPROFILE%\\"), where);
    ok(where.includes("!-- paths-ok --"), where);
    // Both ways that the refusal gives to keep them go in.
    strictEqual(await upload("ada/offered", "where.md", table("you", "")), "");
    strictEqual(
      await upload(
        "ada/offered",
        "sams.md",
        table("sam", " <!-- paths-ok -->"),
      ),
      "",
    );
    // So is a long page's, such as one with a photo pasted into it (githost#881).
    const pasted = `<img src="data:image/jpeg;base64,${"QUJD".repeat(20_000)}">\n`;
    const page = await upload(
      "ada/offered",
      "seeds.html",
      bytesOf(`${pasted}<img src="/Users/zoe/seeds.jpg">\n`), // paths-ok
    );
    ok(page.includes("seeds.html:2 names a folder"), page);
    // A photo has no text to miss, whatever its size, so one goes in past a hook that has to see everything.
    strictEqual(
      await upload("ada/offered", "big.txt", new Uint8Array(3_000_000)),
      "",
    );
    const photo = list(
      field(await call(ada.token, "GET", `${V3}/push-hooks`), "runs"),
    ).filter((r) =>
      ["strict/strict", "no-home-paths/noHomePaths"].includes(
        String(field(r, "hook")),
      ),
    );
    deepStrictEqual(
      photo.slice(0, 2).map((r) => [field(r, "outcome"), field(r, "message")]),
      [
        ["pass", null],
        ["pass", null],
      ],
      JSON.stringify(photo.slice(0, 2)),
    );
    // Text put in a photo's place is read like any other.
    const instead = await upload("ada/offered", "big.txt", bytesOf(home));
    ok(instead.includes("big.txt:1 names a folder"), instead);
    const plan = await upload(
      "ada/offered",
      "a.txt",
      bytesOf("a secret plan\n"),
    );
    ok(plan.includes("a secret plan"), plan);
    strictEqual(await upload("ada/offered", "b.txt", bytesOf("a plan\n")), "");
    const over = await fetch(`${base}${V3}/contents/api.sh`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ada.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "By the API",
        content: Buffer.from(home).toString("base64"),
      }),
    });
    const why = await over.text();
    strictEqual(over.status, 422, why);
    ok(why.includes("api.sh:1 names a folder"), why);
    const named = await push(adas, "topic-3", {
      "notes.md": "More\nIn /Users/zoe/web/\n", // paths-ok
      "run.sh": "cd ~/web\ncd /Users/zoe\n", // paths-ok
    });
    ok(!named.ok, named.said);
    match(
      named.said,
      /run\.sh:2 names a folder on somebody's computer\. Either:\s+remote: {3}- write `~\/` there, or a path/,
    );
    ok(!named.said.includes("zoe"), named.said);
    const put = (await git(adas, "rev-parse", "--short=7", "HEAD")).said.trim();
    writeFileSync(join(adas, "run.sh"), "cd ~/web\n");
    await git(adas, "commit", "-qam", "take it out");
    const later = await git(adas, "push", "origin", "HEAD:refs/heads/topic-3");
    ok(!later.ok, later.said);
    ok(later.said.includes(`run.sh:2 in ${put} names a folder`), later.said);
    // One still there at the end, in a file changed again since, is named once, by the commit that adds it.
    await git(adas, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(adas, "run.sh"), "cd ~/web\ncd /Users/zoe\nls\n"); // paths-ok
    await git(adas, "commit", "-qam", "more");
    const still = await git(adas, "push", "origin", "HEAD:refs/heads/topic-3");
    ok(!still.ok, still.said);
    // "names", not "each name": it's the only place the refusal gives.
    ok(
      still.said.includes(`remote:   run.sh:2 in ${put} names a folder`),
      still.said,
    );
    const passes = await push(adas, "topic-4", {
      "notes.md": "More\nIn /Users/zoe/web/\n", // paths-ok
      "run.sh":
        "cd /home/runner/web/\ncd /home/zoe/ # paths-ok\ncurl https://example.com/home/zoe/\n",
    });
    ok(passes.ok, passes.said);

    // A release with work on issues still open: whoever one is assigned to hears, or whoever wrote the commit.
    await git(adas, "fetch", "-q", "origin");
    await git(adas, "checkout", "-q", "-B", "main", "origin/main");
    writeFileSync(join(adas, "work.txt"), "Done.\n");
    await git(adas, "add", "-A");
    // The address with no id in it, which the pages read as max's too (githost#881).
    const by = `Max <max@noreply.${new URL(base).host}>`;
    const words = "Keep going (#1)\n\nPart of ada/offered#2. Not other#3.";
    const wrote = await git(adas, "commit", "-qm", words, "--author", by);
    ok(wrote.ok, wrote.said);
    const work = await git(adas, "push", "origin", "HEAD:refs/heads/main");
    ok(work.ok, work.said);
    await call(ada.token, "POST", `${V3}/issues/2/assignees`, {
      assignees: ["ada"],
    });
    const release = await call(ada.token, "POST", `${V3}/releases`, {
      tag_name: "v1",
      generate_release_notes: true,
    });
    const notes = field(release, "body");
    ok(typeof notes === "string");
    match(
      notes,
      /## Issues its commits name\n\nOpen when [^\n]+:\n\n\* Our own in \S+\/issues\/2, assigned to @ada\n {2}\* \S+ Keep going \(#1\), by Max\n\* It stops in \S+\/issues\/1\n/,
    );
    ok(!notes.includes("/issues/3"), notes);
    const out = list(
      field(
        await call(ada.token, "POST", `${V3}/mods/try`, {
          code: offered("work-is-out"),
          on: { event: "release.published" },
        }),
        "hooks",
      ),
    )[0];
    deepStrictEqual(
      list(field(out, "notices")).map((n) => [
        field(n, "to"),
        field(n, "text"),
        field(n, "unheard"),
      ]),
      // Whoever published it wouldn't be told.
      [
        [
          ["ada"],
          "v1 is out, with work on #2. Look at it, and close it if it's done.",
          ["ada"],
        ],
        [
          ["max"],
          "v1 is out, with work on #1. Look at it, and close it if it's done.",
          [],
        ],
      ],
      JSON.stringify(out),
    );

    // Each person their own words, as that mod tells them: the limit is on people told, not on notices.
    const telling = (body: string): Promise<unknown> =>
      hookOf(
        `export const permissions = {};\nexport function register(on) { on("schedule", { every: "day" }, function tell($) { ${body} }); }\n`,
      );
    const many = await telling(
      'for (let i = 0; i < 250; i++) $.notify("p" + i, "Yours is #" + i);',
    );
    strictEqual(field(many, "outcome"), "pass", JSON.stringify(many));
    strictEqual(list(field(many, "notices")).length, 250);
    for (const [body, why] of [
      ['for (let i = 0; i < 251; i++) $.notify("p" + i, "x");', /at most 250/],
      ['for (let i = 0; i < 6; i++) $.notify("ada", "x");', /any one person/],
    ] as const) {
      const over = await telling(body);
      strictEqual(field(over, "outcome"), "threw", JSON.stringify(over));
      match(String(field(over, "message")), why);
    }
  });

  void it("answers every call the page says a mod can make, made as a mod makes it (githost#877)", async () => {
    deepStrictEqual(callsOnPage(), Object.keys(MOD_CALLS));
    const V3 = "/api/v3/repos/acceptance/calls";
    const hooks = Object.values(MOD_CALLS).flat();
    const anas = await clone("calls", ana);
    const landed = await push(anas, "main", {
      "README.md": "# Calls\n",
      ".githost/mods/calls.ts": `export const permissions = { contents: "read", issues: "write", pull_requests: "write" };
export function register(on) {
  for (const [n, calls] of ${JSON.stringify(hooks)}.entries())
    on("issues.labeled", { name: "calls" + n, fetch: ["githost"] }, async ($, e) => {
      for (const [method, path, body] of calls) {
        const res = await $.fetch(e.repository.url + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        $.log(res.status, method, path, res.ok ? "" : (await res.text()).slice(0, 120));
      }
    });
}
`,
    });
    ok(landed.ok, landed.said);
    await call(cy.token, "POST", `${V3}/issues`, { title: "Read me" });
    const cys = await clone("calls", cy);
    for (const branch of ["topic", "other"]) {
      const pushed = await push(cys, branch, { [`${branch}.md`]: branch });
      ok(pushed.ok, pushed.said);
      await call(cy.token, "POST", `${V3}/pulls`, {
        title: branch,
        head: branch,
        base: "main",
      });
    }
    await call(cy.token, "POST", `${V3}/milestones`, { title: "One" });
    await call(cy.token, "POST", `${V3}/issues/1/labels`, { labels: ["go"] });
    const runs = await until(
      "end of every run",
      async () => {
        const all = list(field(await runsOf("calls"), "runs")).filter((r) =>
          String(field(r, "hook")).startsWith("calls/calls"),
        );
        return all.length === hooks.length &&
          all.every((r) => field(r, "outcome") !== "running")
          ? all
          : undefined;
      },
      () => runsOf("calls"),
    );
    const said = runs
      .flatMap((r) => String(field(r, "message")).split("\n"))
      .map((line) => line.replace(/^(?:calls\/)?calls\d+: /, "").trim());
    const wrong = said.filter((line) => !/^2\d\d /.test(line));
    deepStrictEqual(wrong, []);
    strictEqual(said.length, hooks.flat().length, said.join("\n"));
  });
});
