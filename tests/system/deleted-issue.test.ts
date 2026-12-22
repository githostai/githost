// An issue an administrator deletes is gone everywhere, comes back as it was, and leaves nothing once
// it's deleted for good (githost/githost#551). People delete an issue for what it says, and its title and
// words are copied to many places. So one with a rare word in each of its title, body and a comment is
// put wherever a copy goes: people's and an agent's notifications, a Project, the feed, another issue here
// and one in another repository that it names, an issue it blocks, and the workflow runs it starts. Then
// every page and API read that could show it is read as an administrator, a collaborator and a stranger:
// deleted, none may have its words; restored, each has what it had; and deleted for good, neither do the
// Durable Objects' own tables, read from disk, so a store nobody thought of fails here too.
import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { alarmsQuiet, countSubrequests } from "./subrequests.ts";
import { holdSuiteRows } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const FRIEND = "bob";
const STRANGER = "sam";
const API = `/api/v3/repos/${OWNER}`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-gone-"));
const state = join(tmp, "state");
/** A rare word in each place, each beginning unlike the others, so a search index keeps it whole. */
const WORDS = {
  title: "zyxquartz",
  body: "qwvmarble",
  comment: "xkjpebble",
} as const;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/** Which of the words a text has, whatever its case. */
const wordsIn = (text: string): string[] => {
  const low = text.toLowerCase();
  return Object.entries(WORDS).flatMap(([place, w]) =>
    low.includes(w) ? [place] : [],
  );
};

/** What workerd keeps here of its own requests, this test's searches for the words among them. */
const TRACES = "miniflare-wobs-trace-store";

interface Reader {
  readonly login: string;
  readonly token: string;
  readonly session: string;
}

void describe("an issue deleted, brought back, and deleted for good", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ready = 0;
  let ada: Reader = { login: OWNER, token: "", session: "" };
  let bob: Reader = { login: FRIEND, token: "", session: "" };
  let sam: Reader = { login: STRANGER, token: "", session: "" };

  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (method !== "GET") await alarmsQuiet(base);
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + credential,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  async function graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const answer = await did(ada.token, "POST", "/api/graphql", {
      query,
      variables,
    });
    ok(field(answer, "errors") === undefined, JSON.stringify(answer));
    return field(answer, "data");
  }

  const openIssue = async (
    repo: string,
    title: string,
    body = "",
  ): Promise<number> =>
    Number(
      field(
        await did(ada.token, "POST", `${API}/${repo}/issues`, { title, body }),
        "number",
      ),
    );

  /** Every page and API read a copy could show in: which of the words each has, for each reader. */
  async function found(
    issue: number,
    project: number,
  ): Promise<Record<string, string[]>> {
    const pages = [
      "/",
      "/activity",
      "/notifications",
      "/issues",
      `/${OWNER}`,
      `/${FRIEND}`,
      `/${OWNER}/open`,
      `/${OWNER}/open/issues`,
      `/${OWNER}/open/issues/1`,
      `/${OWNER}/open/issues/2`,
      `/${OWNER}/open/issues/${String(issue)}`,
      `/${OWNER}/open/actions`,
      `/${OWNER}/other/issues/1`,
      `/users/${OWNER}/projects/${String(project)}`,
      ...Object.values(WORDS).map((w) => `/search?q=${w}&type=issues`),
    ];
    const reads = [
      "/api/v3/notifications?all=true",
      "/api/v3/events",
      `/api/v3/users/${OWNER}/events`,
      `/api/v3/users/${FRIEND}/events`,
      `${API}/open/events`,
      `${API}/open/activity`,
      `${API}/open/issues?state=all`,
      `${API}/open/issues/comments`,
      `${API}/open/issues/events`,
      `${API}/open/issues/1/timeline`,
      `${API}/open/issues/2/timeline`,
      `${API}/open/issues/2/dependencies/blocked_by`,
      `${API}/open/actions/runs`,
      `${API}/other/issues/1/timeline`,
      ...Object.values(WORDS).map((w) => `/api/v3/search/issues?q=${w}`),
    ];
    const seen: Record<string, string[]> = {};
    const read = async (
      who: Reader,
      path: string,
      headers: Record<string, string>,
    ): Promise<void> => {
      const get = () => fetch(base + path, { headers, redirect: "manual" });
      let res = await get();
      // A refusal for asking too often shows none of the words: it isn't an answer.
      for (let i = 0; res.status === 429 && i < 5; i++) {
        await res.body?.cancel();
        const wait = Number(res.headers.get("retry-after") ?? "10");
        console.log(`limited: ${who.login} ${path}, ${String(wait)} s`);
        await sleep(1000 * wait);
        res = await get();
      }
      const text = await res.text();
      ok(
        res.status < 500 && res.status !== 429,
        `${path}: ${String(res.status)} ${text}`,
      );
      // A search says back what was looked for.
      const asked = /[?&]q=(\w+)/.exec(path)?.[1];
      const hit =
        asked === undefined
          ? wordsIn(text)
          : wordsIn(text.toLowerCase().replaceAll(asked, "")).concat(
              text.includes(`/open/issues/${String(issue)}`) ? ["found"] : [],
            );
      if (hit.length > 0) seen[`${who.login} ${path}`] = hit;
    };
    // The Project's page fetches its items once it's open: here they're read as its API answers them.
    const held = wordsIn(
      JSON.stringify(
        await graphql(
          "query($o: String!, $n: Int!) { user(login: $o) { projectV2(number: $n) { items(first: 10) { nodes { content { ... on Issue { title body } } } } } } }",
          { o: OWNER, n: project },
        ),
      ),
    );
    if (held.length > 0) seen["the Project's items"] = held;
    for (const who of [ada, bob, sam]) {
      for (const path of pages)
        await read(who, path, { cookie: "githost_session=" + who.session });
      for (const path of reads)
        await read(who, path, { Authorization: "Bearer " + who.token });
    }
    return seen;
  }

  /** The words left in any Durable Object's tables, by object class, table and column. */
  function stored(): Record<string, string[]> {
    const from = join(state, "workers");
    const at = mkdtempSync(join(tmp, "read-"));
    const seen = new Map<string, Set<string>>();
    for (const name of readdirSync(from, {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!name.endsWith(".sqlite") || name.includes(TRACES)) continue;
      // Read from a copy, with what its log holds: the live file is workerd's.
      const copy = join(at, "one.sqlite");
      for (const part of ["", "-wal"]) {
        rmSync(copy + part, { force: true });
        if (existsSync(join(from, name + part)))
          copyFileSync(join(from, name + part), copy + part);
      }
      const db = new DatabaseSync(copy);
      const kind = relative(from, join(from, name)).split("/").at(-2) ?? name;
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r["name"]));
      for (const table of tables) {
        let rows: Record<string, unknown>[];
        try {
          rows = db.prepare(`SELECT * FROM "${table}"`).all();
        } catch {
          // A virtual table's own shadow tables are read by name instead.
          continue;
        }
        for (const row of rows)
          for (const [column, v] of Object.entries(row)) {
            const text =
              typeof v === "string"
                ? v
                : v instanceof Uint8Array
                  ? Buffer.from(v).toString("latin1")
                  : "";
            for (const place of wordsIn(text)) {
              const key = `${kind} ${table}.${column}`;
              seen.set(key, (seen.get(key) ?? new Set()).add(place));
            }
          }
      }
      db.close();
    }
    rmSync(at, { recursive: true, force: true });
    return Object.fromEntries(
      [...seen]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, [...v].toSorted()]),
    );
  }

  /** `read`, again until it says `want` or a minute passes: what's queued reaches the copies by turns. */
  async function until<T>(read: () => T | Promise<T>, want: T): Promise<T> {
    const end = Date.now() + 60_000;
    for (;;) {
      await alarmsQuiet(base);
      const now = await read();
      if (JSON.stringify(now) === JSON.stringify(want) || Date.now() > end)
        return now;
      await sleep(1_000);
    }
  }

  /** The issue page's own form, as an administrator's browser sends it. */
  async function press(issue: number, action: string): Promise<void> {
    await alarmsQuiet(base);
    const res = await fetch(`${base}/${OWNER}/open/issues/${String(issue)}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: "githost_session=" + ada.session,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ action }).toString(),
    });
    ok(res.status < 400, `${action}: ${String(res.status)}`);
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, FRIEND, STRANGER]);
    idp = provider;
    mkdirSync(state);
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
        GITHOST_STATE_DIR: state,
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
    ada = {
      login: OWNER,
      ...(await claimFirstAdminSession(base, CODE, OWNER)),
    };
    const person = async (login: string): Promise<Reader> => {
      await did(ada.token, "POST", "/api/v3/admin/users", { login });
      // A sign-in link is made in a session the administrator signed in to, never with a token.
      const link = await did(ada.session, "POST", "/api/admin/signin/links", {
        login,
      });
      return {
        login,
        ...(await signInByLink(base, String(field(link, "url")), login, login)),
      };
    };
    bob = await person(FRIEND);
    sam = await person(STRANGER);
    for (const name of ["open", "other"])
      await did(ada.token, "POST", "/api/v3/user/repos", {
        name,
        private: false,
        auto_init: name === "other",
      });
    const work = join(tmp, "work");
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(work, ".github/workflows/triage.yml"),
      "name: Triage\non: [issues, issue_comment]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: 'true'\n",
    );
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: work,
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
        timeout: 60_000,
      });
    git("init", "-b", "main");
    git("add", ".");
    git("commit", "-m", "Triage");
    git(
      "push",
      `${base.replace("://", `://x:${ada.token}@`)}/${OWNER}/open.git`,
      "main",
    );
    await did(ada.token, "PUT", `${API}/open/collaborators/${FRIEND}`, {
      permission: "push",
    });
    const invites = await did(
      bob.token,
      "GET",
      "/api/v3/user/repository_invitations",
    );
    const invite = Array.isArray(invites) ? field(invites[0], "id") : undefined;
    if (typeof invite === "number")
      await did(
        bob.token,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invite)}`,
      );
    await did(ada.token, "POST", "/api/v3/user/agents", { name: "scout" });
    ready = Date.now();
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("shows its words to nobody while it's deleted, and as before once it's back; for good, none are left", async () => {
    await openIssue("open", "Named here");
    await openIssue("open", "Held up");
    await openIssue("other", "Named from elsewhere");
    const issue = await openIssue(
      "open",
      `The ${WORDS.title} leak`,
      `A ${WORDS.body} for @${FRIEND} and @${OWNER}/scout, as in #1 and ${OWNER}/other#1.`,
    );
    const one = await did(
      ada.token,
      "GET",
      `${API}/open/issues/${String(issue)}`,
    );
    await did(
      ada.token,
      "POST",
      `${API}/open/issues/2/dependencies/blocked_by`,
      {
        issue_id: field(one, "id"),
      },
    );
    const me = await did(ada.token, "GET", "/api/v3/user");
    const made = field(
      await graphql(
        'mutation($o: ID!) { createProjectV2(input: { ownerId: $o, title: "Launch" }) { projectV2 { id number } } }',
        { o: field(me, "node_id") },
      ),
      "createProjectV2",
      "projectV2",
    );
    const project = Number(field(made, "number"));
    await graphql(
      "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }",
      { p: field(made, "id"), c: field(one, "node_id") },
    );
    await did(
      bob.token,
      "POST",
      `${API}/open/issues/${String(issue)}/comments`,
      {
        body: `The ${WORDS.comment} again, @${OWNER}: see #1 and ${OWNER}/other#1.`,
      },
    );
    const look = (): Promise<Record<string, string[]>> => found(issue, project);
    // Until three readings five seconds apart agree: every copy has arrived, the runs' too.
    let same = 0;
    for (let last = "", n = 0; same < 2 && n < 24; n++) {
      await sleep(5_000);
      await alarmsQuiet(base);
      const now = JSON.stringify(await look());
      same = now === last ? same + 1 : 0;
      last = now;
    }
    const shown = await look();
    console.log("shown", JSON.stringify(shown, null, 1));
    console.log("stored", JSON.stringify(stored(), null, 1));

    await graphql(
      "mutation($i: ID!) { deleteIssue(input: { issueId: $i }) { clientMutationId } }",
      { i: field(one, "node_id") },
    );
    deepStrictEqual(await until(look, {}), {});
    console.log("stored while deleted", JSON.stringify(stored(), null, 1));

    await press(issue, "restore-issue");
    deepStrictEqual(await until(look, shown), shown);

    await press(issue, "delete-issue");
    await press(issue, "purge-issue");
    deepStrictEqual(await until(look, {}), {});
    deepStrictEqual(await until(stored, {}), {});
  });

  void it("kept every Durable Object use within its rows ceiling", async () => {
    const over = await holdSuiteRows(base);
    ok(
      over.length === 0,
      `rows over their ceilings (routes.ts OBJECT_ROWS, a route's or a message policy's rows):\n${over.join("\n")}`,
    );
  });

  void it("kept every invocation within its bound", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
