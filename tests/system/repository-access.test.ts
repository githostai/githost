// What a credential reaches of a private repository, on the whole system with real credentials.
//
// Outside it (signed out, a stranger, its owner's own token made for another repository, an agent's
// grant that leaves it out) it's as if it didn't exist: every route in api's table, every page, MCP
// tool and GraphQL query, and git answer just as they do for a name nothing has, and no list or search
// shows its name or a word of it. Inside it, a token does what its permissions say and no more, and
// what its maker's role there is now.
//
// The routes come from api's own table and the pages from their files, so one added later is held to
// this without anyone adding it here.
import { ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { API_ROUTES } from "../../apps/api/src/routes.ts";
import { sealValue } from "../../apps/web/src/lib/secrets/seal.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const MEMBER = "bob";
const STRANGER = "rex";
const tag = randomBytes(6).toString("hex");
/** The private repository, and a name of the same length nothing has. */
const DEN = "den" + tag;
const NONE = "nix" + randomBytes(6).toString("hex");
/** What a third private one was called before it was renamed. */
const WAS = "was" + tag;
/** A repository they're given, and the agent whose grant is for it. */
const LISTED = "listed" + tag;
const GRANTED = "granted" + tag;
/** In every word the repository holds, and in no request an outsider makes. */
const MARK = "ramark" + randomBytes(8).toString("hex");
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-access-"));
const run = promisify(execFile);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/** Who asks: a token, a signed-in session's cookie, or neither (signed out). */
interface Who {
  readonly name: string;
  readonly token: string | null;
  readonly cookie?: string;
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly location: string | null;
  /** What it says the request would have taken (docs/api/auth.md). */
  readonly accepted: string | null;
  /** Its headers, but for the request's own: its id, the time, its count of a limit, a body's tag. */
  readonly headers: string;
}

/** Every permission a token may carry, to write. */
const EVERYTHING: Readonly<Record<string, string>> = Object.fromEntries(
  [
    "contents",
    "issues",
    "pull_requests",
    "checks",
    "actions",
    "secrets",
    "variables",
    "repository_hooks",
    "administration",
    "workflows",
    "deployments",
  ].map((p) => [p, "write"]),
);

const REPO_ROUTES = API_ROUTES.filter((r) =>
  /^\/api\/(v3\/)?repos\/:(owner|repo)\b/.test(r.path),
);

void describe("what a credential reaches of a private repository", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let tip = "";
  let ada: Who = { name: OWNER, token: null };
  let adaSession: Who = { name: OWNER, token: null };
  let bob: Who = { name: MEMBER, token: null };
  let bobSession: Who = { name: MEMBER, token: null };
  const outsiders: Who[] = [];
  /** The stranger, the owner and the member signed in, for pages. */
  let strangerPage: Who = { name: STRANGER, token: null };
  let adaPage: Who = { name: OWNER, token: null };
  let bobPage: Who = { name: MEMBER, token: null };
  /** What's in the repository, by the route parameter that names it. */
  const ids = new Map<string, string>();
  let rexToken = "";
  /** A visitor's address, a new one each request: strangers are limited by address. */
  let address = 0;

  async function ask(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    more: Readonly<Record<string, string>> = {},
  ): Promise<Answer> {
    const signedOut = who.token === null && who.cookie === undefined;
    const once = (): Promise<Response> =>
      fetch(base + path, {
        method,
        redirect: "manual",
        headers: {
          ...(who.token === null
            ? {}
            : { Authorization: "Bearer " + who.token }),
          ...(who.cookie === undefined
            ? {}
            : { cookie: "githost_session=" + who.cookie }),
          ...(signedOut
            ? {
                "CF-Connecting-IP": `10.7.${String((++address >> 8) & 255)}.${String(address & 255)}`,
              }
            : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...more,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    let res = await once();
    // A credential may ask only so often in ten seconds, and a fast machine does: wait as told.
    for (let i = 0; res.status === 429 && i < 5; i++) {
      await res.arrayBuffer();
      await sleep(1000 * Number(res.headers.get("retry-after") ?? "10"));
      res = await once();
    }
    const text = await res.text();
    ok(res.status !== 429, `${who.name} was limited: ${method} ${path}`);
    return {
      status: res.status,
      text,
      location: res.headers.get("location"),
      accepted: res.headers.get("x-accepted-github-permissions"),
      headers: [...res.headers]
        .filter(
          ([name]) =>
            !/^(x-ratelimit-.*|date|etag|cf-ray|x-github-request-id|set-cookie)$/.test(
              name,
            ),
        )
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n"),
    };
  }

  async function did(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await ask(who, method, path, body);
    ok(
      r.status < 300,
      `${who.name} ${method} ${path}: ${String(r.status)} ${r.text.slice(0, 500)}`,
    );
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  }

  const mcp = (who: Who, method: string, params: unknown): Promise<Answer> =>
    ask(
      who,
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 1, method, params },
      {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
    );

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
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
    return stdout.trim();
  }

  /** A route's path with the owner's `repo` in it, and everything it names one that's in the den. */
  function fill(path: string, repo: string): string {
    return path
      .replace(/:owner\b/, OWNER)
      .replace(/^(\/api\/repos\/):repo\b/, "$1" + OWNER + "%2F" + repo)
      .replace(/:repo\b/, repo)
      .replace(/^(.*\/issues\/):number\b/, "$1" + (ids.get("issue") ?? "1"))
      .replace(/^(.*\/pulls\/):number\b/, "$1" + (ids.get("pull") ?? "1"))
      .replace(/^(.*\/hooks\/):hook_id\b/, "$1" + (ids.get("hook") ?? "1"))
      .replace(
        /^(.*\/pulls\/comments\/):comment_id\b/,
        "$1" + (ids.get("pull comment") ?? "1"),
      )
      .replace(
        /^(.*\/codespaces\/secrets\/):secret_name\b/,
        "$1" + (ids.get("codespace secret") ?? "X"),
      )
      .replace(/:(sha|oid|commit_sha|tree_sha)\b(\([^)]*\))?/g, tip)
      .replace(/:ref\/check-suites$/, tip + "/check-suites")
      .replace(/:(ref|branch|base)\b(\([^)]*\))?/g, "main")
      .replace(/\*(branch|ref)$/, (_, p: string) =>
        path.includes("/git/ref") && p === "ref" ? "heads/main" : "main",
      )
      .replace(/\*basehead$/, "main...side")
      .replace(/\*dir$/, "src")
      .replace(/\*\w+$/, "README.md")
      .replace(/:(\w+)(\([^)]*\))?/g, (_, p: string) => ids.get(p) ?? "1");
  }

  /** An answer with the repository's name and what no two answers share taken out. */
  const bare = (r: Answer): Answer => {
    const of = (s: string): string =>
      s
        .replaceAll(DEN, "NAME")
        .replaceAll(NONE, "NAME")
        .replace(/"request_id":"[^"]*"/g, "");
    return {
      ...r,
      text: of(r.text),
      location: r.location === null ? null : of(r.location),
      headers: of(r.headers),
    };
  };

  /** What the owner reads of what the routes could change there. */
  async function held(): Promise<string> {
    const all: string[] = [];
    for (const path of [
      "",
      "/labels",
      "/milestones?state=all",
      "/issues?state=all",
      `/issues/${ids.get("issue") ?? ""}/comments`,
      `/issues/${ids.get("issue") ?? ""}/sub_issues`,
      `/issues/${ids.get("issue") ?? ""}/dependencies/blocked_by`,
      `/pulls/${ids.get("pull") ?? ""}`,
      `/pulls/${ids.get("pull") ?? ""}/comments`,
      `/pulls/${ids.get("pull") ?? ""}/reviews`,
      "/releases",
      "/rulesets",
      "/hooks",
      "/collaborators",
      "/git/refs",
      "/actions/variables",
      "/actions/secrets",
      "/deployments",
      "/environments",
      `/commits/${tip}/check-runs`,
      `/commits/${tip}/statuses`,
    ]) {
      const r = await ask(ada, "GET", `/api/v3/repos/${OWNER}/${DEN}${path}`);
      strictEqual(r.status, 200, `${path}: ${r.text.slice(0, 200)}`);
      all.push(path + " " + r.text);
    }
    return all.join("\n");
  }

  /** A request to `r` that it would act on, from someone who may. */
  function validFor(r: { readonly method: string; readonly path: string }): {
    readonly query: string;
    readonly body: unknown;
  } {
    const key =
      r.method +
      " " +
      r.path.replace(/^\/api\/(v3\/)?repos\/:owner\/:repo/, "");
    return {
      query: QUERIES[key] ?? "",
      body:
        r.method === "GET"
          ? undefined
          : (bodies(tip, ids)[key] ?? anything(tip)),
    };
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, MEMBER, STRANGER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
    });
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + tail);

    const admin = await claimFirstAdminSession(base, CODE, OWNER);
    ada = { name: OWNER, token: admin.token };
    adaSession = { name: OWNER, token: admin.session };
    const person = async (
      login: string,
    ): Promise<{ token: string; session: string }> => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      const link = await did(adaSession, "POST", "/api/admin/signin/links", {
        login,
      });
      return signInByLink(base, String(field(link, "url")), login, login);
    };
    const member = await person(MEMBER);
    bob = { name: MEMBER, token: member.token };
    bobSession = { name: MEMBER, token: member.session };
    bobPage = { name: MEMBER, token: null, cookie: member.session };
    const rex = await person(STRANGER);
    rexToken = rex.token;
    strangerPage = { name: "a stranger", token: null, cookie: rex.session };
    adaPage = { name: OWNER, token: null, cookie: admin.session };
    for (const login of [OWNER, MEMBER, STRANGER])
      await did(ada, "PATCH", `/api/admin/users/${login}/rate_limit`, {
        rate_limit: UNTHROTTLED,
      });
    for (const name of [DEN, LISTED])
      await did(ada, "POST", "/api/v3/user/repos", {
        name,
        private: true,
        description: name === DEN ? MARK + " about" : LISTED,
      });
    const den = `/api/v3/repos/${OWNER}/${DEN}`;

    // Something of each kind in it, each with the mark.
    const work = join(tmp, "work");
    await git(tmp, "init", "-b", "main", work);
    mkdirSync(join(work, "src"));
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    writeFileSync(join(work, "README.md"), `# ${MARK} read\n`);
    writeFileSync(join(work, "src/README.md"), `# ${MARK} src\n`);
    writeFileSync(
      join(work, ".github/workflows/ci.yml"),
      `name: ${MARK} ci\non: [push, workflow_dispatch]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${MARK}\n`,
    );
    await git(work, "add", ".");
    await git(work, "commit", "-m", `${MARK} first`);
    const url = `${base.replace("://", `://x:${ada.token ?? ""}@`)}/${OWNER}/${DEN}.git`;
    await git(work, "push", url, "HEAD:refs/heads/main");
    await git(work, "tag", "v1");
    await git(work, "checkout", "-b", "side");
    writeFileSync(join(work, "side.md"), `${MARK} side\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-m", `${MARK} second`);
    await git(work, "push", url, "HEAD:refs/heads/side", "refs/tags/v1");
    tip = await git(work, "rev-parse", "main");
    const side = await git(work, "rev-parse", "side");

    const made = async (
      key: string,
      path: string,
      body: unknown,
      ...at: string[]
    ): Promise<void> => {
      ids.set(
        key,
        String(field(await did(ada, "POST", den + path, body), ...at)),
      );
    };
    await did(ada, "POST", den + "/labels", {
      name: MARK + "-label",
      color: "ff0000",
    });
    ids.set("name", MARK + "-label");
    await made(
      "milestone",
      "/milestones",
      { title: MARK + " stone" },
      "number",
    );
    await made(
      "issue",
      "/issues",
      {
        title: MARK + " issue",
        body: MARK + " body",
        labels: [MARK + "-label"],
      },
      "number",
    );
    await made(
      "comment_id",
      `/issues/${ids.get("issue") ?? ""}/comments`,
      { body: MARK + " comment" },
      "id",
    );
    await made(
      "pull",
      "/pulls",
      { title: MARK + " pull", body: MARK, head: "side", base: "main" },
      "number",
    );
    await made(
      "review_id",
      `/pulls/${ids.get("pull") ?? ""}/reviews`,
      { body: MARK + " review", event: "COMMENT" },
      "id",
    );
    await made(
      "pull comment",
      `/pulls/${ids.get("pull") ?? ""}/comments`,
      {
        body: MARK + " line",
        commit_id: side,
        path: "side.md",
        line: 1,
        side: "RIGHT",
      },
      "id",
    );
    await made(
      "release_id",
      "/releases",
      { tag_name: "v1", name: MARK + " release", body: MARK },
      "id",
    );
    ids.set("tag", "v1");
    const asset = await fetch(
      `${base}${den}/releases/${ids.get("release_id") ?? ""}/assets?name=${MARK}.txt`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (ada.token ?? ""),
          "Content-Type": "text/plain",
        },
        body: MARK,
      },
    );
    strictEqual(asset.status, 201);
    ids.set("asset_id", String(field(await asset.json(), "id")));
    await made(
      "check_run_id",
      "/check-runs",
      {
        name: MARK + " check",
        head_sha: tip,
        status: "completed",
        conclusion: "success",
        output: { title: MARK, summary: MARK },
      },
      "id",
    );
    await did(ada, "POST", `${den}/statuses/${tip}`, {
      state: "success",
      context: MARK + " status",
    });
    await made(
      "deployment_id",
      "/deployments",
      {
        ref: "main",
        environment: MARK + "-env",
        auto_merge: false,
        required_contexts: [],
        description: MARK,
      },
      "id",
    );
    ids.set("environment_name", MARK + "-env");
    await made(
      "hook",
      "/hooks",
      { config: { url: `https://example.com/${MARK}` }, events: ["push"] },
      "id",
    );
    await made(
      "ruleset_id",
      "/rulesets",
      {
        name: MARK + " rules",
        enforcement: "active",
        conditions: {
          ref_name: { include: ["refs/heads/never"], exclude: [] },
        },
        rules: [{ type: "deletion" }],
      },
      "id",
    );
    await did(ada, "POST", den + "/actions/variables", {
      name: "RAVAR",
      value: MARK,
    });
    for (const [key, path] of [
      ["repository", ""],
      ["issue", `/issues/${ids.get("issue") ?? ""}`],
      ["pull", `/pulls/${ids.get("pull") ?? ""}`],
    ] as const)
      ids.set(
        key + " node",
        String(field(await did(ada, "GET", den + path), "node_id")),
      );
    ids.set(
      "issue_id",
      String(
        field(
          await did(ada, "GET", `${den}/issues/${ids.get("issue") ?? ""}`),
          "id",
        ),
      ),
    );
    ids.set("login", encodeURIComponent(`${OWNER}/${GRANTED}`));
    ids.set("repository", String(field(await did(ada, "GET", den), "id")));
    // One that had another name, which still leads to it.
    await did(ada, "POST", "/api/v3/user/repos", { name: WAS, private: true });
    await did(ada, "PATCH", `/api/v3/repos/${OWNER}/${WAS}`, {
      name: WAS + "-now",
    });
    ids.set("username", OWNER);
    ids.set("assignee", OWNER);
    ids.set("workflow_id", "ci.yml");

    // Outside it: who has no role there, and who has one their credential leaves out.
    const other = [`${OWNER}/${LISTED}`];
    outsiders.push(
      { name: "a visitor", token: null },
      { name: "a stranger", token: rexToken },
      {
        name: "its owner's token for another repository",
        token: await narrow(adaSession, "elsewhere", EVERYTHING, other),
      },
    );
    const agent = `${OWNER}/${GRANTED}`;
    const bot = await did(
      ada,
      "PUT",
      `/api/admin/accounts/${encodeURIComponent(agent)}`,
      {},
    );
    // An administrator of the other alone: nobody gave it the den.
    await did(
      ada,
      "PUT",
      `/api/v3/repos/${OWNER}/${LISTED}/collaborators/${encodeURIComponent(agent)}`,
      { permission: "admin" },
    );
    await did(
      ada,
      "PATCH",
      `/api/admin/users/${encodeURIComponent(agent)}/rate_limit`,
      { rate_limit: UNTHROTTLED },
    );
    outsiders.push({
      name: "an agent with a role on another repository",
      token: String(field(bot, "token")),
    });
    // Each works where it's meant to, so what it's told here isn't the answer to a bad credential.
    for (const who of outsiders.slice(2))
      await did(who, "GET", `/api/v3/repos/${OWNER}/${LISTED}`);
  });

  /** A fine-grained token, made in its maker's own session: a token can't make another. */
  async function narrow(
    maker: Who,
    name: string,
    permissions: Readonly<Record<string, string>>,
    repositories: readonly string[],
  ): Promise<string> {
    return String(
      field(
        await did(maker, "POST", "/api/v3/user/tokens", {
          name,
          permissions,
          repositories,
        }),
        "token",
      ),
    );
  }

  after(async () => {
    if (serve !== undefined && serve.exitCode === null) {
      const child = serve;
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("answers someone outside as it does for a name nothing has, on every route", async (t) => {
    const told: string[] = [];
    let asked = 0;
    const before = await held();
    const compare = async (
      who: Who,
      method: string,
      path: (repo: string) => string,
      body?: unknown,
    ): Promise<void> => {
      const there = await ask(who, method, path(DEN), body);
      const none = await ask(who, method, path(NONE), body);
      asked++;
      if (
        there.text.includes(MARK) ||
        JSON.stringify(bare(asNone(there))) !== JSON.stringify(bare(none))
      )
        told.push(
          `${who.name}: ${method} ${path("REPO")}: ${String(there.status)}, for no repository ${String(none.status)}\n    ${there.text.slice(0, 300)}\n    ${none.text.slice(0, 300)}\n    ${there.headers === none.headers ? "" : there.headers + "\n    " + none.headers}`,
        );
    };
    // A request its route refuses as it stands, and one it would act on.
    await each(REPO_ROUTES, async (r) => {
      const valid = validFor(r);
      for (const who of outsiders) {
        if (r.method !== "GET")
          await compare(who, r.method, (repo) => fill(r.path, repo), {});
        await compare(
          who,
          r.method,
          (repo) => fill(r.path, repo) + valid.query,
          valid.body,
        );
      }
    });
    // A name it had before leads an outsider nowhere either.
    const [, stranger] = outsiders;
    if (stranger !== undefined)
      for (const [method, tail, body] of [
        ["GET", "", undefined],
        ["GET", "/codespaces", undefined],
        ["GET", "/collaborators", undefined],
        ["POST", "/rulesets", {}],
      ] as const)
        await compare(
          stranger,
          method,
          (repo) =>
            `/api/v3/repos/${OWNER}/${repo === DEN ? WAS : repo}${tail}`,
          body,
        );
    strictEqual(
      await held(),
      before,
      "an outsider's request changed something",
    );
    t.diagnostic(`${String(asked)} answers`);
    ok(told.length === 0, told.join("\n"));
    // The paths were real ones: its owner reads most of them.
    const gets = REPO_ROUTES.filter((r) => r.method === "GET");
    const missed: string[] = [];
    for (const r of gets) {
      const a = await ask(ada, "GET", fill(r.path, DEN));
      if (a.status >= 400) missed.push(`${r.path} ${String(a.status)}`);
    }
    t.diagnostic(`its owner doesn't read: ${missed.join(", ")}`);
    ok(missed.length < gets.length / 3, missed.join("\n"));
  });

  void it("has no page for someone outside but the one a name nothing has gets", async (t) => {
    const dir = join(ROOT, "apps/web/src/pages/[owner]/[repo]");
    const files: string[] = [];
    const walk = (at: string): void => {
      for (const f of readdirSync(at)) {
        const p = join(at, f);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(relative(dir, p));
      }
    };
    walk(dir);
    const pages = files.map((f) =>
      f
        .replace(/\.(astro|ts)$/, "")
        .replace(/(^|\/)index$/, "")
        .replace(/\[(oid|sha)\]/g, tip)
        .replace(/^issues\/\[\w+\]/, "issues/" + (ids.get("issue") ?? "1"))
        .replace(/^pull\/\[\w+\]/, "pull/" + (ids.get("pull") ?? "1"))
        .replace(/\[\.\.\.\w+\]/g, "main/README.md")
        .replace(/\[\w+\]/g, "1"),
    );
    ok(pages.length > 40, String(pages.length));
    const told: string[] = [];
    /** Which headers an answer has. */
    const names = (a: Answer): string =>
      a.headers
        .split("\n")
        .map((h) => h.slice(0, h.indexOf(":")))
        .join(" ");
    let read = 0;
    for (const page of pages) {
      const path = (repo: string): string =>
        `/${OWNER}/${repo}${page === "" ? "" : "/" + page}`;
      for (const who of [
        { name: "a visitor", token: null },
        strangerPage,
      ] as const) {
        const there = await ask(who, "GET", path(DEN));
        const none = await ask(who, "GET", path(NONE));
        const [a, b] = [bare(there), bare(none)];
        if (
          there.text.includes(MARK) ||
          a.status !== b.status ||
          a.location !== b.location ||
          names(there) !== names(none) ||
          (who !== strangerPage &&
            /server-timing|x-githost-/.test(names(there)))
        )
          told.push(
            `${who.name}: ${page}: ${names(there)} / ${names(none)}: ${String(a.status)} ${a.location ?? ""}, for no repository ${String(b.status)} ${b.location ?? ""}`,
          );
      }
      const own = await ask(adaPage, "GET", path(DEN));
      if (own.status === 200) read++;
    }
    // Those that answer a visitor something else than a 404 or a redirect, asked in ways that keep them
    // from the cached entrypoint (apps/web/src/lib/stranger-pages.ts).
    const others = pages.filter((p) =>
      /^(codespaces\/menu|preview|similar|branches\.json|issues\/.*\/menu)$/.test(
        p,
      ),
    );
    strictEqual(others.length, 5, others.join(", "));
    const visitor: Who = { name: "a visitor", token: null };
    for (const page of others)
      for (const [method, more] of [
        ["GET", { cookie: "a=b" }],
        ["HEAD", {}],
      ] as const) {
        const [a, b] = [
          await ask(
            visitor,
            method,
            `/${OWNER}/${DEN}/${page}`,
            undefined,
            more,
          ),
          await ask(
            visitor,
            method,
            `/${OWNER}/${NONE}/${page}`,
            undefined,
            more,
          ),
        ];
        if (
          a.status !== b.status ||
          names(a) !== names(b) ||
          /server-timing|x-githost-/.test(names(a))
        )
          told.push(
            `${method} ${page}: ${String(a.status)} ${names(a)}, for no repository ${String(b.status)} ${names(b)}`,
          );
      }
    ok(told.length === 0, told.join("\n"));
    t.diagnostic(`its owner opens ${String(read)} of ${String(pages.length)}`);
    ok(read > pages.length / 2, String(read));
  });

  void it("is in no list, search or feed an outsider reads", async () => {
    const id = String(ids.get("repository"));
    const paths = [
      ...new Set(
        API_ROUTES.filter(
          (r) => r.method === "GET" && !REPO_ROUTES.includes(r),
        ).map((r) =>
          r.path
            .replace("/repositories/:id", "/repositories/" + id)
            .replace(/:(owner|org|user|username|login|name)\b/g, OWNER)
            .replace(/:agent\b/g, encodeURIComponent(`${OWNER}/${GRANTED}`))
            .replace(/:(sha|commit_sha)\b/g, tip)
            .replace(/:repo\b/g, LISTED)
            .replace(/\*\w+$/, "README.md")
            .replace(/:\w+(\([^)]*\))?/g, "1"),
        ),
      ),
      ...SEARCHES,
      `/api/events?repo=${OWNER}/${LISTED}`,
    ];
    ok(paths.length > 100, String(paths.length));
    const told: string[] = [];
    for (const who of outsiders)
      for (const path of paths) {
        const r = await ask(who, "GET", path);
        if (r.text.includes(MARK) || r.text.includes(DEN))
          told.push(`${who.name}: ${path}: ${around(r.text)}`);
      }
    for (const path of [
      "/",
      `/${OWNER}`,
      `/${OWNER}?tab=repositories`,
      "/repos",
      "/activity",
      "/pulls",
      "/notifications",
      "/search?q=issue",
      "/search?q=first&type=code",
      "/search?q=about&type=repositories",
      `/agents/${OWNER}/${GRANTED}`,
      "/-/read/events",
    ])
      for (const who of [
        { name: "a visitor", token: null },
        strangerPage,
      ] as const) {
        const r = await ask(who, "GET", path);
        if (r.text.includes(MARK) || r.text.includes(DEN))
          told.push(`${who.name}: page ${path}: ${around(r.text)}`);
      }
    ok(told.length === 0, told.join("\n"));
    // By its id, it's as an id nothing has.
    for (const who of outsiders)
      for (const r of API_ROUTES.filter((x) =>
        x.path.startsWith("/api/v3/repositories/:id"),
      )) {
        const at = (id: string): Promise<Answer> =>
          ask(
            who,
            r.method,
            r.path.replace(":id", id).replace(/:\w+/g, "1"),
            r.method === "GET" ? undefined : {},
          );
        const there = await at(id);
        const none = await at("987654321");
        if (
          idAs(JSON.stringify(bare(asNone(there))), id, "ID") !==
          idAs(JSON.stringify(bare(none)), "987654321", "ID")
        )
          told.push(
            `${who.name}: ${r.method} ${r.path}: ${String(there.status)} ${there.text.slice(0, 200)} [${there.headers.replaceAll("\n", "; ")}], for no id ${String(none.status)} ${none.text.slice(0, 200)} [${none.headers.replaceAll("\n", "; ")}]`,
          );
      }
    strictEqual(told.join("\n"), "");
    // Its owner finds it by each search, once it's indexed, and an outsider's says what one naming no
    // repository does.
    for (const search of SEARCHES) {
      const path = (repo: string): string =>
        search.replace("REPO", `${OWNER}/${repo}`);
      const found = async (): Promise<boolean> => {
        const r = await ask(ada, "GET", path(DEN));
        return Number(field(JSON.parse(r.text), "total_count") ?? 0) > 0;
      };
      const until = Date.now() + 60_000;
      while (!(await found()) && Date.now() < until)
        await new Promise((r) => setTimeout(r, 500));
      ok(await found(), `its owner finds nothing: ${search}`);
      for (const who of outsiders) {
        const there = bare(await ask(who, "GET", path(DEN)));
        const none = bare(await ask(who, "GET", path(NONE)));
        ok(
          there.status === none.status && there.text === none.text,
          `${who.name}: ${search}: ${there.text.slice(0, 300)}, for no repository ${none.text.slice(0, 300)}`,
        );
      }
    }
  });

  void it("is as no repository where a route names it under something else: a team, a secret, the code index", async () => {
    const org = "org" + tag;
    await did(ada, "POST", "/api/v3/admin/organizations", { login: org });
    await did(ada, "PATCH", `/api/v3/orgs/${org}`, {
      default_repository_permission: "none",
    });
    for (const [name, isPrivate] of [
      [DEN, true],
      ["open" + tag, false],
    ] as const)
      await did(ada, "POST", `/api/v3/orgs/${org}/repos`, {
        name,
        private: isPrivate,
        description: MARK,
      });
    const hidden = String(
      field(await did(ada, "GET", `/api/v3/repos/${org}/${DEN}`), "id"),
    );
    const team = `/api/v3/orgs/${org}/teams/keepers`;
    await did(ada, "POST", `/api/v3/orgs/${org}/teams`, { name: "keepers" });
    const rex: Who = { name: "a member who can't see it", token: rexToken };
    await did(ada, "PUT", `/api/v3/orgs/${org}/memberships/${STRANGER}`, {
      role: "member",
    });
    await did(rex, "PATCH", `/api/v3/user/memberships/orgs/${org}`, {
      state: "active",
    });
    await did(ada, "PUT", `${team}/memberships/${STRANGER}`, {
      role: "maintainer",
    });
    // In the team's reach or out of it, the member is told of neither repository nor grant.
    const secrets = [
      ["/api/v3/user/codespaces/secrets", rex],
      [`/api/v3/orgs/${org}/codespaces/secrets`, ada],
      [`/api/v3/orgs/${org}/actions/secrets`, ada],
    ] as const;
    // An organization's secret says it's for selected repositories; a person's own takes the list alone.
    const visibilityAt = (at: string): { readonly visibility?: "selected" } =>
      at.startsWith("/api/v3/orgs/") ? { visibility: "selected" } : {};
    const value = async (
      who: Who,
      at: string,
    ): Promise<Readonly<Record<string, unknown>>> => {
      const key = await did(who, "GET", at + "/public-key");
      return {
        encrypted_value: sealValue(MARK, String(field(key, "key"))),
        key_id: field(key, "key_id"),
      };
    };
    for (const [at, who] of secrets)
      await did(who, "PUT", at + "/PICKS", {
        ...(await value(who, at)),
        ...visibilityAt(at),
        selected_repository_ids: [],
      });
    const kept = async (): Promise<string> =>
      (
        await Promise.all(
          [
            [ada, team + "/repos"],
            [ada, `/api/v3/repos/${org}/${DEN}`],
            ...secrets.map(
              ([at, who]) => [who, at + "/PICKS/repositories"] as const,
            ),
          ].map(([who, path]) => ask(who as Who, "GET", path as string)),
        )
      )
        .map((r) => `${String(r.status)} ${r.text}`)
        .join("\n");
    const before = await kept();

    const told: string[] = [];
    const same = async (
      who: Who,
      method: string,
      at: (one: string) => string,
      [there, none]: readonly [string, string],
      body?: (one: string) => unknown,
    ): Promise<void> => {
      const a = await ask(who, method, at(there), body?.(there));
      const b = await ask(who, method, at(none), body?.(none));
      // The token's end is left out: an id as short as a clock's minute (10) would be taken for one in it.
      const said = (r: Answer, one: string): string =>
        idAs(
          JSON.stringify(bare(asNone(r))).replace(
            /github-authentication-token-expiration: [^\\]*\\n/,
            "",
          ),
          one,
          "ONE",
        );
      if (said(a, there) !== said(b, none) || a.text.includes(MARK))
        told.push(
          `${who.name}: ${method} ${at("ONE")}: ${String(a.status)} ${a.text.slice(0, 200)}, for none ${String(b.status)} ${b.text.slice(0, 200)}`,
        );
    };
    const unused = ["GET", "PUT", "DELETE"] as const;
    for (const who of [...outsiders, rex])
      for (const method of unused)
        for (const owner of [org, OWNER])
          for (const body of method === "PUT"
            ? [{}, { permission: "pull" }]
            : [undefined])
            await same(
              who,
              method,
              (name) => `${team}/repos/${owner}/${name}`,
              [DEN, NONE],
              body === undefined ? undefined : () => body,
            );
    // The organization's own owner, for a repository it doesn't own: another person's private one.
    const lair = "lair" + tag;
    await did(rex, "POST", "/api/v3/user/repos", { name: lair, private: true });
    for (const method of unused)
      await same(
        ada,
        method,
        (name) => `${team}/repos/${STRANGER}/${name}`,
        [lair, NONE],
        method === "PUT" ? () => ({ permission: "pull" }) : undefined,
      );
    for (const who of [...outsiders, rex])
      for (const method of ["GET", "POST"] as const)
        await same(
          who,
          method,
          (name) => `/api/v3/search/index/${OWNER}/${name}`,
          [DEN, NONE],
          method === "POST" ? () => ({}) : undefined,
        );
    // By id: chosen for a secret, each way a secret's repositories are set.
    const theirs = String(
      field(await did(rex, "GET", `/api/v3/repos/${STRANGER}/${lair}`), "id"),
    );
    for (const [at, owner] of secrets) {
      const sealed = await value(owner, at);
      // An organization's owner reads all of its own, so what's hidden from them is another's.
      const pair = [owner === rex ? hidden : theirs, "987654321"] as const;
      const chosen = (id: string) => ({
        selected_repository_ids: [Number(id)],
      });
      for (const who of [...outsiders, owner]) {
        const one = (id: string): string => `${at}/PICKS/repositories/${id}`;
        await same(who, "PUT", one, pair, () => ({}));
        await same(who, "PUT", () => at + "/PICKS/repositories", pair, chosen);
        await same(
          who,
          "PUT",
          () => at + "/PICKS",
          pair,
          (id) => ({ ...sealed, ...visibilityAt(at), ...chosen(id) }),
        );
        await same(who, "DELETE", one, pair);
      }
    }
    ok(told.length === 0, told.join("\n"));
    strictEqual(await kept(), before, "a request it refused changed something");
  });

  void it("is no repository to an outsider's MCP tools and GraphQL", async () => {
    const list = await mcp(ada, "tools/list", {});
    const tools = field(JSON.parse(sseJson(list.text)), "result", "tools");
    ok(Array.isArray(tools), list.text.slice(0, 300));
    const here = (tools as unknown[]).filter(
      (tool) => field(tool, "inputSchema", "properties", "repo") !== undefined,
    );
    ok(here.length > 20, String(here.length));
    const told: string[] = [];
    const queries = (repo: string): readonly (readonly [string, unknown])[] => [
      [
        "query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id description issues(first: 5) { nodes { title } } } }",
        { o: OWNER, n: repo },
      ],
      [
        "query($o: String!, $n: String!) { repository(owner: $o, name: $n) { pullRequests(first: 5) { nodes { title } } } }",
        { o: OWNER, n: repo },
      ],
    ];
    for (const who of outsiders) {
      if (who.token !== null)
        for (const tool of here) {
          const name = String(field(tool, "name"));
          const call = (repo: string): Promise<Answer> =>
            mcp(who, "tools/call", {
              name,
              arguments: argumentsFor(tool, `${OWNER}/${repo}`),
            });
          const there = await call(DEN);
          const none = await call(NONE);
          if (there.text.includes(MARK) || bare(there).text !== bare(none).text)
            told.push(
              `${who.name}: MCP ${name}\n    ${there.text.slice(0, 300)}\n    ${none.text.slice(0, 300)}`,
            );
        }
      const none = queries(NONE);
      for (const [i, [query, variables]] of queries(DEN).entries()) {
        const a = await ask(who, "POST", "/api/graphql", { query, variables });
        const b = await ask(who, "POST", "/api/graphql", {
          query: none[i]?.[0],
          variables: none[i]?.[1],
        });
        if (bare(a).text !== bare(b).text || a.text.includes(MARK))
          told.push(`${who.name}: GraphQL: ${a.text.slice(0, 300)}`);
      }
      for (const node of ["repository node", "issue node", "pull node"]) {
        const r = await ask(who, "POST", "/api/graphql", {
          query:
            "query($i: ID!) { node(id: $i) { id ... on Repository { name description } ... on Issue { title } ... on PullRequest { title } } }",
          variables: { i: ids.get(node) },
        });
        if (r.text.includes(MARK) || r.text.includes(DEN))
          told.push(`${who.name}: GraphQL ${node}: ${around(r.text)}`);
      }
    }
    ok(told.length === 0, told.join("\n"));
  });

  void it("is no repository over git", async () => {
    const told: string[] = [];
    for (const who of outsiders)
      for (const service of ["git-upload-pack", "git-receive-pack"]) {
        const at = (repo: string): Promise<Answer> =>
          ask(
            { name: who.name, token: null },
            "GET",
            `/${OWNER}/${repo}.git/info/refs?service=${service}`,
            undefined,
            who.token === null
              ? {}
              : {
                  Authorization:
                    "Basic " + Buffer.from("x:" + who.token).toString("base64"),
                },
          );
        const there = await at(DEN);
        const none = await at(NONE);
        if (
          there.status < 400 ||
          JSON.stringify(bare(there)) !== JSON.stringify(bare(none))
        )
          told.push(
            `${who.name} ${service}: ${String(there.status)} ${there.text.slice(0, 200)}, for no repository ${String(none.status)} ${none.text.slice(0, 200)}`,
          );
      }
    ok(told.length === 0, told.join("\n"));
  });

  void it("opens to a token only what its permissions name", async (t) => {
    const here = [`${OWNER}/${DEN}`];
    const bareToken: Who = {
      name: "a token with no permission but to see it",
      token: await narrow(adaSession, "sees", { metadata: "read" }, here),
    };
    const reader: Who = {
      name: "a token that only reads",
      token: await narrow(
        adaSession,
        "reads",
        Object.fromEntries(
          Object.keys(EVERYTHING)
            .filter((p) => p !== "workflows")
            .map((p) => [p, "read"]),
        ),
        here,
      ),
    };
    const before = await held();
    const told: string[] = [];
    let named = 0;
    await each(REPO_ROUTES, async (r) => {
      const { query, body } = validFor(r);
      const path = fill(r.path, DEN) + query;
      const what = `${r.method} ${r.path}`;
      const own = OWN.has(what) || SEEN.has(what);
      for (const who of [bareToken, reader]) {
        // What it sees, and what's its maker's own, are no permission's to keep back.
        const may =
          own || (who === reader && (r.method === "GET" || READS.has(what)));
        const a = await ask(who, r.method, path, body);
        const said = `${who.name}: ${what}: ${String(a.status)} ${a.accepted ?? ""} ${a.text.slice(0, 160)}`;
        if (!may && a.status < 400) told.push(said);
        // The repository's own line is what a token that sees it sees; nothing else it holds.
        if (
          who === bareToken &&
          !what.endsWith("/:repo") &&
          a.text.includes(MARK)
        )
          told.push("says what it holds: " + said);
        const asksFor =
          a.accepted ??
          /\b([a-z_]+):(read|write)\b/.exec(a.text)?.[0].replace(":", "=");
        if (a.status !== 403 || asksFor === undefined) {
          if (!may) t.diagnostic(said);
          continue;
        }
        named++;
        const level = who === bareToken ? /=(read|write)$/ : /=write$/;
        for (const one of asksFor.split(/[,;] ?/))
          if (!areaOf(r).includes(one.replace(/=.*/, "")) || !level.test(one))
            told.push("names the wrong permission: " + said);
      }
    });
    ok(told.length === 0, told.join("\n"));
    t.diagnostic(`${String(named)} refusals name what they take`);
    strictEqual(await held(), before, "a narrow token changed something");
  });

  void it("gives a token its maker's role there as it is now, and nothing once they have none", async () => {
    const den = `/api/v3/repos/${OWNER}/${DEN}`;
    const role = async (permission: string): Promise<void> => {
      await did(ada, "PUT", `${den}/collaborators/${MEMBER}`, { permission });
    };
    await role("push");
    const invited = await did(
      bob,
      "GET",
      "/api/v3/user/repository_invitations",
    );
    const id = String(field(invited, "0", "id"));
    await did(bob, "PATCH", "/api/v3/user/repository_invitations/" + id);
    const theirs: Who = {
      name: "a writer's token",
      token: await narrow(bobSession, "work", EVERYTHING, [`${OWNER}/${DEN}`]),
    };
    const label = (name: string): Promise<Answer> =>
      ask(theirs, "POST", den + "/labels", { name, color: "00ff00" });
    const pushes = async (): Promise<number> =>
      (
        await ask(
          { name: theirs.name, token: null },
          "GET",
          `/${OWNER}/${DEN}.git/info/refs?service=git-receive-pack`,
          undefined,
          {
            Authorization:
              "Basic " +
              Buffer.from("x:" + (theirs.token ?? "")).toString("base64"),
          },
        )
      ).status;
    strictEqual((await label("one")).status, 201);
    strictEqual(await pushes(), 200);

    await role("pull");
    strictEqual((await label("two")).status, 403);
    strictEqual(await pushes(), 403);
    strictEqual((await ask(theirs, "GET", den + "/readme")).status, 200);

    await did(ada, "DELETE", `${den}/collaborators/${MEMBER}`);
    for (const path of ["", "/readme", "/issues"]) {
      const none = `/api/v3/repos/${OWNER}/${NONE}${path}`;
      strictEqual(
        JSON.stringify(bare(await ask(theirs, "GET", den + path))),
        JSON.stringify(bare(await ask(theirs, "GET", none))),
        path,
      );
    }
    strictEqual((await label("three")).status, 404);
  });

  void it("lets a role change only what it gives, on every route", async (t) => {
    // From the least up, each doing all it may: a role below never gets to what one above it has used up.
    const den = `/api/v3/repos/${OWNER}/${DEN}`;
    // What would leave nothing for the rest to be tried on comes last.
    const ends = new Set([`DELETE ${V3}`, `POST ${V3}/transfer`]);
    const writes = REPO_ROUTES.filter((r) => r.method !== "GET").toSorted(
      (a, b) =>
        Number(ends.has(`${a.method} ${a.path}`)) -
        Number(ends.has(`${b.method} ${b.path}`)),
    );
    const given = new Set<string>();
    const did_ = new Set<string>();
    const told: string[] = [];
    const settings = async (): Promise<string> => {
      const all: string[] = [];
      for (const path of [
        "",
        "/topics",
        "/hooks",
        "/rulesets",
        "/collaborators",
      ])
        all.push((await ask(ada, "GET", den + path)).text);
      // What pushes and comments move in the repository's own line isn't a setting.
      return all
        .join("\n")
        .replace(
          /"(\w+_at|\w*count|\w*issues|size|role_name|forks|watchers)":[^,}]*/g,
          "",
        );
    };
    let before = "";
    for (const [permission, also] of ROLES) {
      await did(ada, "PUT", `${den}/collaborators/${MEMBER}`, { permission });
      const invited = await did(
        bob,
        "GET",
        "/api/v3/user/repository_invitations",
      );
      const id = field(invited, "0", "id");
      if (id !== undefined)
        await did(
          bob,
          "PATCH",
          `/api/v3/user/repository_invitations/${Number(id)}`,
        );
      for (const route of also) given.add(route);
      before = permission === "pull" ? await settings() : before;
      for (const r of writes) {
        const { query, body } = validFor(r);
        const what = `${r.method} ${r.path.replace(V3, "")}`;
        const a = await ask(bob, r.method, fill(r.path, DEN) + query, body);
        const said = `${permission}: ${what}: ${String(a.status)} ${a.text.slice(0, 160)}`;
        if (a.status < 400) {
          did_.add(what);
          if (!given.has(what)) told.push(said);
        } else if (a.status !== 403 && !given.has(what)) t.diagnostic(said);
      }
      if (permission === "pull")
        strictEqual(await settings(), before, "a reader changed a setting");
    }
    ok(told.length === 0, "a role did more than it gives:\n" + told.join("\n"));
    // Each is done by somebody here, or the list says more than this has seen.
    strictEqual([...given].filter((r) => !did_.has(r)).join("\n"), "");
  });

  void it("shows Maintain its own part of a repository's settings, and saves no more than that", async () => {
    const den = `/api/v3/repos/${OWNER}/${DEN}`;
    await did(ada, "PUT", `${den}/collaborators/${MEMBER}`, {
      permission: "maintain",
    });
    const invited = field(
      await did(bob, "GET", "/api/v3/user/repository_invitations"),
      "0",
      "id",
    );
    if (invited !== undefined)
      await did(
        bob,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(Number(invited))}`,
      );
    const at = `/${OWNER}/${DEN}/settings`;
    const page = await ask(bobPage, "GET", at);
    strictEqual(page.status, 200);
    const has = (what: string): boolean => page.text.includes(what);
    for (const theirs of ["about-description", "about-topics", "pulls-h"])
      ok(has(`id="${theirs}"`), `${theirs} isn't there`);
    for (const admins of ["repo-name", "about-branch", "wiki-h", "danger"])
      ok(!has(`id="${admins}"`), `${admins} is there`);
    /** A form of the page, sent as a browser sends it. */
    const send = async (
      fields: Readonly<Record<string, string>>,
    ): Promise<string> => {
      const res = await fetch(base + at, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie: "githost_session=" + (bobPage.cookie ?? ""),
          origin: base,
        },
        body: new URLSearchParams(fields),
      });
      await res.arrayBuffer();
      return res.headers.get("location") ?? "";
    };
    ok(
      (await send({ action: "about", description: "Kept by Bob" })).includes(
        "done=Saved",
      ),
    );
    const now = async (): Promise<unknown> => did(ada, "GET", den);
    strictEqual(field(await now(), "description"), "Kept by Bob");
    for (const more of [
      { action: "wiki", has_wiki_was: "on" },
      { action: "rename", name: "bobs" },
      { action: "archive" },
      { action: "visibility", public: "true", verify: `${OWNER}/${DEN}` },
      { action: "delete", verify: `${OWNER}/${DEN}` },
    ])
      strictEqual(await send(more), "", JSON.stringify(more));
    const after = await now();
    strictEqual(
      [
        field(after, "has_wiki"),
        field(after, "archived"),
        field(after, "private"),
        field(after, "name"),
      ].join(),
      ["true", "false", "true", DEN].join(),
    );
  });
});

/** A body with what the other write routes ask for, so each gets as far as asking who may. */
const anything = (tip: string): Readonly<Record<string, unknown>> => ({
  title: "t",
  name: "n",
  body: "b",
  message: "m",
  content: "aGk=",
  ref: "refs/heads/new",
  sha: tip,
  head: "side",
  base: "main",
  branch: "main",
  tag: "t1",
  tag_name: "t1",
  object: tip,
  type: "commit",
  tree: [{ path: "a", mode: "100644", type: "blob", content: "x" }],
  state: "success",
  color: "00ff00",
  labels: ["l"],
  comment: { path: "side.md", line: 1, side: "RIGHT", body: "c" },
  path: "side.md",
  line: 1,
  side: "RIGHT",
  commit_id: tip,
  event: "COMMENT",
  sub_issue_id: 1,
  issue_id: 1,
  after_id: 1,
  days: 30,
  repo_cache_size_limit_in_gb: 1,
  placeholder_id: "x",
  reason: "false_positive",
  commits: [tip],
  commit: tip,
  archive: "refs/archive/x",
  paths: ["a"],
  edits: [{ path: "a", content: "x" }],
  comments: [1],
  head_sha: tip,
  key: "k",
  value: "v",
  encrypted_value: "aGk=",
  key_id: "1",
  conditions: { ref_name: { include: ["refs/heads/never"], exclude: [] } },
  rules: [{ type: "deletion" }],
  enforcement: "active",
  parts: [{ part_number: 1, etag: "e" }],
});

/** Runs `one` on each item, four at a time. */
async function each<T>(
  items: readonly T[],
  one: (item: T) => Promise<void>,
): Promise<void> {
  const left = items.values();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (const item of left) await one(item);
    }),
  );
}

/**
 * An answer without the words that tell a credential's holder what keeps it out. Whoever made it can
 * read the repository, so those say nothing they don't know, and nobody else is given them.
 */
function asNone(r: Answer): Answer {
  return {
    ...r,
    text: r.text.replace(
      / \(this token is not granted this repository\)","code":"token_limit"/,
      '"',
    ),
  };
}

/**
 * `text` with the id `id` as `as` wherever it stands alone: a fresh instance's first repository is 1,
 * which is in every origin's 127.0.0.1 and port too.
 */
const idAs = (text: string, id: string, as: string): string =>
  text.replace(new RegExp(`(?<![\\d.])${id}(?![\\d.])`, "g"), as);

/** Searches that find something in the repository REPO names. */
const SEARCHES: readonly string[] = [
  "/api/v3/search/issues?q=issue+repo:REPO",
  "/api/v3/search/code?q=read+repo:REPO",
  "/api/v3/search/commits?q=first+repo:REPO",
  "/api/v3/search/repositories?q=about",
];

const V3 = "/api/v3/repos/:owner/:repo";

/** What any token that reaches a repository sees of it, as GitHub's `metadata: read`. */
const SEEN: ReadonlySet<string> = new Set(
  [
    "",
    "/collaborators",
    "/collaborators/:username",
    "/collaborators/:username/permission",
    "/teams",
    "/subscribers",
    "/events",
    "/assignees",
    "/assignees/:assignee",
    "/actions/commit-states",
    "/topics",
  ].map((p) => `GET ${V3}${p}`),
);

/** What's the caller's own about a repository: their notifications, their machines. */
const OWN: ReadonlySet<string> = new Set([
  `GET ${V3}/notifications`,
  `PUT ${V3}/notifications`,
  `GET ${V3}/codespaces`,
  `GET ${V3}/codespaces/machines`,
]);

/**
 * Writes that are reading: a watch changes only its maker's own notifications, about what they read,
 * so a token that reads may make and remove one, and one that only sees the repository may not
 * (docs/api/auth.md).
 */
const READS: ReadonlySet<string> = new Set([
  `PUT ${V3}/watches/:id`,
  `DELETE ${V3}/watches/:id`,
]);

/** The permissions a route may ask a token for, by what it's about (docs/api/auth.md). */
function areaOf(r: { readonly path: string }): readonly string[] {
  const p = r.path.replace(/^\/api\/(v3\/)?repos\/:owner\/:repo/, "");
  for (const [about, permissions] of AREAS)
    if (about.test(p)) return permissions;
  return ["contents"];
}

const AREAS: readonly (readonly [RegExp, readonly string[]])[] = [
  [
    /^$|^\/(mirror|export|collaborators|invitations|topics|transfer)\b/,
    ["administration"],
  ],
  // How a copy from GitHub went names issues and pull requests; an administrator begins and stops one.
  [/^\/github-import\b/, ["issues", "pull_requests", "administration"]],
  // Asking for a key the agent lacks reads none, so anyone with a role there may ask; answering takes secrets.
  [/^\/keys\/asks\b/, ["contents", "secrets"]],
  [
    /^\/(actions|codespaces|mods)\/(organization-)?secrets|^\/keys\b/,
    ["secrets"],
  ],
  [/^\/actions\/variables/, ["variables"]],
  [
    /^\/actions\/(permissions|cache\/usage-policy)/,
    ["actions", "administration"],
  ],
  [/^\/actions/, ["actions"]],
  [
    /^\/pulls\/:number\/(merge|queue|update-branch|commits|files|auto-merge|suggestions)|^\/merge-queue\b/,
    ["pull_requests", "contents"],
  ],
  [/^\/pulls|^\/commits\/:commit_sha\/pulls/, ["pull_requests"]],
  // Issues and pull requests share them, so either permission will do, as on GitHub.
  [/^\/(labels|milestones)\b/, ["issues", "pull_requests"]],
  [/^\/(issues|agents|agent-statuses)\b/, ["issues"]],
  [/^\/(check-runs|check-suites|statuses)\b/, ["checks"]],
  [/^\/commits\/:ref\/(check|status|rollup)/, ["contents", "checks"]],
  [/^\/environments\/:environment_name\/secrets/, ["secrets"]],
  [/^\/environments\/:environment_name\/variables/, ["variables"]],
  [/^\/environments/, ["deployments", "administration"]],
  [/^\/deployments/, ["deployments"]],
  [/^\/(rulesets|archived-refs|branches)/, ["contents", "administration"]],
];

/**
 * What each role may change that the one below it may not (docs/using/access.md): each route here is one the test sees
 * that role get through. A new route that changes something belongs in the list of the least role that may.
 */
const ROLES: readonly (readonly [string, readonly string[]])[] = [
  [
    "pull",
    [
      // Their own: notifications, watches, a copy.
      "PUT /notifications",
      "PUT /watches/:id",
      "DELETE /watches/:id",
      "PUT /subscription",
      "DELETE /subscription",
      "POST /forks",
      // What they say.
      "POST /issues",
      "POST /issues/:number/comments",
      "POST /issues/:number/reactions",
      "POST /issues/comments/:comment_id/reactions",
      "POST /pulls/comments/:comment_id/reactions",
      "POST /pulls/:number/reviews",
      "POST /pulls/:number/comments/:comment_id/replies",
      // Only what they armed or queued themselves; with nothing there, there's nothing to refuse.
      "DELETE /pulls/:number/auto-merge",
      "DELETE /pulls/:number/queue",
    ],
  ],
  [
    "triage",
    [
      "PATCH /issues/:number",
      "PATCH /issues/comments/:comment_id",
      "DELETE /issues/comments/:comment_id",
      "POST /issues/:number/labels",
      "PUT /issues/:number/labels",
      "DELETE /issues/:number/labels",
      "POST /issues/:number/assignees",
      "DELETE /issues/:number/assignees",
      "PUT /issues/:number/lock",
      "DELETE /issues/:number/lock",
      "POST /labels",
      "PATCH /labels/:name",
      "DELETE /labels/:name",
      "POST /milestones",
      "PATCH /milestones/:number",
      "DELETE /milestones/:number",
      "PATCH /pulls/:number",
      "PATCH /pulls/comments/:comment_id",
      "DELETE /pulls/comments/:comment_id",
      "POST /pulls/:number/requested_reviewers",
      "DELETE /pulls/:number/requested_reviewers",
    ],
  ],
  [
    "push",
    [
      "POST /files",
      "POST /git/refs",
      "POST /git/blobs",
      "POST /git/trees",
      "POST /git/tags",
      "PUT /pulls/:number/threads/:thread_id/resolution",
      "DELETE /pulls/:number/threads/:thread_id/resolution",
      "POST /releases",
      "POST /releases/generate-notes",
      "DELETE /releases/:release_id",
      "DELETE /deployments/:deployment_id",
      "POST /check-runs",
      "POST /statuses/:sha",
      "DELETE /actions/runs/:run_id",
      "POST /actions/variables",
      "POST /environments/:environment_name/variables",
      "PUT /actions/workflows/:workflow_id/enable",
      "PUT /actions/workflows/:workflow_id/disable",
    ],
  ],
  [
    "maintain",
    [
      "PATCH /actions/cache/usage-policy",
      "PUT /pulls/:number/update-branch",
      // Its description here: which fields take Admin is apps/repo's to test (collab-http.test.ts).
      "PATCH ",
      "PUT /topics",
    ],
  ],
];

const QUERIES: Readonly<Record<string, string>> = {
  "DELETE /actions/caches": "?key=k",
  "DELETE /archived-refs": "?all=1",
  "GET /overlaps": "?path=README.md",
  "GET /merge-queue": "?branch=main",
  "POST /releases/:release_id/assets": "?name=a.txt",
};

/** What the routes that take only their own fields take. */
function bodies(
  tip: string,
  ids: ReadonlyMap<string, string>,
): Readonly<Record<string, unknown>> {
  const issue = Number(ids.get("issue_id"));
  return {
    "PATCH ": { description: "x" },
    "PUT /topics": { names: ["x"] },
    "POST /hooks": { config: { url: "https://example.com/x" } },
    "PATCH /hooks/:hook_id": { active: true },
    "POST /transfer": { new_owner: STRANGER },
    "PUT /actions/permissions/access": { access_level: "user" },
    "POST /environments/:environment_name/deployment-branch-policies": {
      name: "main",
      type: "branch",
    },
    "PATCH /issues/:number": { title: "t" },
    "PATCH /issues/:number/sub_issues/priority": {
      sub_issue_id: issue,
      after_id: issue,
    },
    "POST /issues/:number/sub_issues": { sub_issue_id: issue },
    "DELETE /issues/:number/sub_issue": { sub_issue_id: issue },
    "POST /issues/:number/dependencies/blocked_by": { issue_id: issue },
    "POST /issues/:number/reactions": { content: "+1" },
    "POST /issues/comments/:comment_id/reactions": { content: "+1" },
    "POST /pulls/comments/:comment_id/reactions": { content: "+1" },
    "POST /milestones": { title: "t" },
    "PATCH /milestones/:number": { title: "t" },
    "PATCH /pulls/:number": { title: "t" },
    "PATCH /pulls/comments/:comment_id": { body: "b" },
    "POST /pulls/:number/reviews": { body: "b", event: "COMMENT" },
    "PUT /pulls/:number/reviews/:review_id": { body: "b" },
    "POST /pulls/:number/reviews/:review_id/events": { event: "COMMENT" },
    "POST /pulls/:number/reviews/:review_id/comments": {
      path: "side.md",
      line: 1,
      side: "RIGHT",
      body: "c",
    },
    "PUT /pulls/:number/reviews/:review_id/dismissals": { message: "m" },
    "POST /pulls/:number/suggestions": {
      comments: [Number(ids.get("pull comment"))],
    },
    "PUT /pulls/:number/auto-merge": {},
    "POST /files": {
      branch: "main",
      message: "m",
      expect: tip,
      edits: [{ path: "a", content: "x" }],
    },
    "POST /git/commits": { message: "m", tree: tip, parents: [tip] },
    "POST /provenance/sessions": {
      commits: [tip],
      session: "https://example.com/session",
    },
    "POST /releases/:release_id/assets/uploads": { name: "a.txt", size: 5 },
    "PUT /collaborators/:username": { permission: "pull" },
    "PUT /watches/:id": { paths: ["a"] },
    "PUT /keys/:name/agents/:login": {},
  };
}

/** Where an answer gives the repository away. */
function around(text: string): string {
  const at = Math.max(text.indexOf(MARK), text.indexOf(DEN));
  return text.slice(Math.max(0, at - 160), at + 80).replace(/\s+/g, " ");
}

/** An MCP tool's arguments for `repo`: each it requires, filled by its name and type. */
function argumentsFor(tool: unknown, repo: string): Record<string, unknown> {
  const props = field(tool, "inputSchema", "properties");
  const required = field(tool, "inputSchema", "required");
  const names = new Set([
    "repo",
    ...(Array.isArray(required) ? required.map(String) : []),
  ]);
  const out: Record<string, unknown> = {};
  for (const name of names) {
    const type = field(props, name, "type");
    const among = field(props, name, "enum");
    out[name] =
      name === "repo"
        ? repo
        : Array.isArray(among)
          ? among[0]
          : name === "path"
            ? "README.md"
            : name === "ref" || name === "branch" || name === "base"
              ? "main"
              : type === "integer" || type === "number"
                ? 1
                : type === "boolean"
                  ? false
                  : type === "array"
                    ? []
                    : type === "object"
                      ? {}
                      : "main";
  }
  return out;
}

/** An MCP answer's JSON, whether it came plain or as a server-sent event. */
function sseJson(text: string): string {
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim());
  return data.length > 0 ? (data.at(-1) ?? "{}") : text;
}
