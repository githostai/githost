// The world the row measurements run in (tests/system/rows.test.ts, rows-actions.ts): a counting
// serve claimed by a person (the mock IdP, as tests/system/agents.test.ts claims it), and in it:
// - two acceptance agents writing to one repository, with a clone each, an issue to comment on, and
//   the repository's wiki: a page both save, and a clone of it;
// - a runner, and two agents the person made, each in a running session on it, so what only agents a
//   person made do (messages between agents, usage reports, the runner's polls, reports and
//   transcript appends) is in the round too;
// - a database Project of the person's (rows-projects.ts);
// - a repository for what's done to one issue or pull request (rows-items.ts);
// - a repository with mods (rows-mods.ts), and the rest without any;
// - an agent in githost's own container and two held-back secrets it may use (rows-held.ts);
// - an agent with a budget, and those it made that spend from it or have a share (rows-budgets.ts).
// `actions` lists what an agent and its runner do, by name, each one use. SYSTEM_LOG=1 shows the
// serve's log.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { RowCeiling } from "../../packages/lib/src/route-table.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import { joinComputer } from "../runner/join.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { field, upkeep } from "./rows.ts";
import { budgetActions } from "./rows-budgets.ts";
import { heldActions } from "./rows-held.ts";
import { itemActions } from "./rows-items.ts";
import { modsActions } from "./rows-mods.ts";
import { projectActions } from "./rows-projects.ts";
import { stated } from "../runner/stated.ts";
import { turnId } from "../../packages/lib/test/turn-id.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const run = promisify(execFile);

/** Whoever calls: a name (git's user) and a bearer token. */
export interface Agent {
  readonly name: string;
  readonly token: string;
}

/** An agent the person made, in a running session on the runner. */
interface Running extends Agent {
  readonly session: string;
}

/** One thing an agent or its runner does, once. */
export interface Action {
  readonly name: string;
  readonly act: () => Promise<unknown>;
  /**
   * What the action may cost whole, every object it reaches and the work it leaves queued
   * (rows.ts ActionCost; rows.test.ts holds it): the design's figure (its `design`, below) where the action meets it, or else what it costs today and a margin.
   */
  readonly rows?: RowCeiling;
  /** The design's figure, where the action costs more today: listed every run, not held. */
  readonly design?: RowCeiling;
  /** Uses and queued messages priced apart, by key: left out of what the action costs whole. */
  readonly apart?: (key: string) => boolean;
  /**
   * Priced on sleeping objects: each run waits IDLE_MS first. For what an agent does after minutes of
   * its own work, when every object it reaches has slept and reads itself in again. Without it, a run
   * on a slow machine meets some of them asleep, and one on a fast machine none.
   */
  readonly idle?: true;
}

/**
 * How long a session's token is used before renewTokens takes another: well inside the hour one lasts
 * (session.ts SESSION_TOKEN_MS), since a run on a slow machine takes longer than that.
 */
const RENEW_MS = 20 * 60_000;

/** Long enough here that a Durable Object with nothing to do is put out of memory (workerd: 10 s). */
export const IDLE_MS = 30_000;

export interface World {
  readonly base: string;
  /** The acceptance agents' repository (`owner/name`), its URL, and the issue the round comments on. */
  readonly repo: string;
  readonly issue: number;
  readonly writer: Agent;
  readonly reader: Agent;
  /** One push of one new file by the writer. */
  readonly push: () => Promise<void>;
  /** One save of the wiki's Home by the writer, so the wiki's history grows. */
  readonly saveWiki: () => Promise<void>;
  /** `branches` more branches, one with an open pull request into a branch the round never pushes to. */
  readonly growWork: (branches: number) => Promise<void>;
  /** Add `items` drafts with values to the person's Project, so its open items grow. */
  readonly growProject: (items: number) => Promise<void>;
  /** `wikis` more private wikis the reader may read, each of one page that says `text`. */
  readonly growWikis: (wikis: number, text: string) => Promise<void>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
  /** A new acceptance agent, with nothing addressed to it. */
  readonly agent: (name: string) => Promise<Agent>;
  /** Each action, with the receiver's long-poll waiting `longPollS` seconds for nothing. */
  readonly actions: (longPollS: number) => readonly Action[];
  /** Take the running sessions' tokens again once they're old, as a runner does: before an action, never in one's window. */
  readonly renewTokens: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

/** What a page says in its <main>, for an error to quote. */
const wordsOf = (html: string): string =>
  html
    .slice(Math.max(0, html.indexOf("<main")))
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ");

/** Start the serve and make the world in it; throws if the serve doesn't come up. */
export async function startWorld(): Promise<World> {
  const token = randomBytes(12).toString("hex");
  const base = `http://127.0.0.1:${String(await servePort(""))}`;
  const idp = await claimIdp(base, [PERSON]);
  const code = randomBytes(24).toString("base64url");
  const tmp = mkdtempSync(join(tmpdir(), "rows-world-"));
  /** The serve's state: its keys are there, so rows-held.ts can call as the engine does. */
  const state = join(tmp, "state");
  const serve: ChildProcess = spawn(
    process.execPath,
    ["scripts/serve-system.ts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ...idp.env,
        PORT: new URL(base).port,
        ACCEPTANCE_TOKEN: token,
        ADMIN_CLAIM: code,
        GITHOST_COUNT_SUBREQUESTS: "1",
        GITHOST_STATE_DIR: state,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise((r) => serve.on("exit", r));
  let tail = "";
  if (serve.stderr !== null)
    createInterface({ input: serve.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
      if (process.env.SYSTEM_LOG === "1") console.error(l);
    });
  const ready = await new Promise<boolean>((resolve) => {
    if (serve.stdout !== null)
      createInterface({ input: serve.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
    void exited.then(() => {
      resolve(false);
    });
  });
  if (!ready) {
    await idp.close();
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`serve exited before ready:\n${tail}`);
  }
  const stop = async (): Promise<void> => {
    if (serve.exitCode === null) {
      serve.kill("SIGTERM");
      await exited;
    }
    await idp.close();
    rmSync(tmp, { recursive: true, force: true });
  };

  async function admin(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(`${base}/acceptance/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status !== 201) throw new Error(`acceptance/${path}: ${text}`);
    return JSON.parse(text);
  }

  /** One REST call that must succeed: its JSON. `raw` sends bytes instead of JSON. */
  async function rest(
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
    raw?: string,
  ): Promise<unknown> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type":
          raw === undefined ? "application/json" : "application/octet-stream",
        ...(raw === undefined ? {} : stated(raw)),
      },
      ...(raw !== undefined
        ? { body: raw }
        : body === undefined
          ? {}
          : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
      );
    return text === "" ? null : JSON.parse(text);
  }

  let rpc = 0;
  /** One MCP tool call; a refusal throws. */
  async function tool(
    who: Agent,
    name: string,
    args: unknown,
  ): Promise<unknown> {
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + who.token,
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
    const answer: unknown = await res.json();
    if (
      field(answer, "result", "isError") === true ||
      field(answer, "error") !== undefined
    )
      // With what the serve said about refusing it (the engine logs why it refused an id), which a
      // failure that comes and goes may not show again.
      throw new Error(
        `${name}: ${JSON.stringify(answer).slice(0, 400)}` +
          tail
            .split("\n")
            .filter((l) => /refused|failed/.test(l))
            .slice(-5)
            .map((l) => "\n  serve: " + l)
            .join(""),
      );
    return field(answer, "result", "structuredContent");
  }

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "rows",
        GIT_AUTHOR_EMAIL: "rows@example.invalid",
        GIT_COMMITTER_NAME: "rows",
        GIT_COMMITTER_EMAIL: "rows@example.invalid",
      },
    });
    return stdout;
  }

  try {
    // ---- two acceptance agents and their repository ----
    const as = (who: Agent, url: string): string =>
      url.replace("://", `://${who.name}:${who.token}@`);
    const agent = async (name: string): Promise<Agent> => ({
      name,
      token: String(field(await admin("agents", { name }), "token")),
    });
    const writer = await agent("rows-writer");
    const reader = await agent("rows-reader");
    const keeper = await agent("rows-keeper");
    const url = String(
      field(
        await admin("repos", {
          name: "rows",
          admins: [keeper.name],
          writers: [writer.name, reader.name],
        }),
        "url",
      ),
    );
    const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
    const work = join(tmp, "work");
    const copy = join(tmp, "copy");
    await git(tmp, "clone", "-q", as(writer, url), work);
    writeFileSync(join(work, "README.md"), "# rows\n");
    await git(work, "add", ".");
    await git(work, "commit", "-q", "-m", "first");
    await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    await git(tmp, "clone", "-q", as(reader, url), copy);
    const issue = Number(
      field(
        await tool(writer, "open_issue", {
          repo,
          title: "the round's",
          body: "x",
        }),
        "number",
      ),
    );
    let n = 0;
    const push = async (): Promise<void> => {
      n++;
      writeFileSync(join(work, `f${String(n)}.txt`), `change ${String(n)}\n`);
      await git(work, "add", ".");
      await git(work, "commit", "-q", "-m", `change ${String(n)}`);
      await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    };

    // A branch with an open pull request, in a clone of its own, so main's pushes stay fast-forwards.
    const side = join(tmp, "side");
    await git(tmp, "clone", "-q", as(writer, url), side);
    const pushSide = async (): Promise<void> => {
      n++;
      writeFileSync(join(side, "side.txt"), `change ${String(n)}\n`);
      await git(side, "add", ".");
      await git(side, "commit", "-q", "-m", `change ${String(n)}`);
      await git(side, "push", "-q", "origin", "HEAD:refs/heads/side");
    };
    await pushSide();
    await tool(writer, "open_pull_request", {
      repo,
      title: "the round's pull request",
      body: "x",
      head: "side",
      base: "main",
    });

    // One whose review is asked of the other agent, into a branch nothing else goes to.
    await git(side, "push", "-q", "origin", "HEAD:refs/heads/asked-base");
    await git(side, "commit", "-q", "--allow-empty", "-m", "asked");
    await git(side, "push", "-q", "origin", "HEAD:refs/heads/asked");
    const asked = Number(
      field(
        await rest("POST", `/api/v3/repos/${repo}/pulls`, writer.token, {
          title: "a review asked for",
          head: "asked",
          base: "asked-base",
        }),
        "number",
      ),
    );
    await rest(
      "POST",
      `/api/v3/repos/${repo}/pulls/${String(asked)}/requested_reviewers`,
      writer.token,
      {
        reviewers: [
          field(await rest("GET", "/api/v3/user", reader.token), "login"),
        ],
      },
    );

    // More open work, beside the round's: each step's branches hold one new file of their own, so none
    // overlaps the round's. Its pull request is into `release`, not main: a push to main checks every
    // open pull request into it again, a cost of each one's own and not the push's growth.
    const others = join(tmp, "others");
    await git(tmp, "clone", "-q", as(writer, url), others);
    await git(others, "push", "-q", "origin", "HEAD:refs/heads/release");
    const start = (await git(others, "rev-parse", "HEAD")).trim();
    let works = 0;
    const growWork = async (branches: number): Promise<void> => {
      works++;
      const name = `work-${String(works)}`;
      await git(others, "checkout", "-q", "--detach", start);
      writeFileSync(join(others, `${name}.txt`), "x\n");
      await git(others, "add", ".");
      await git(others, "commit", "-q", "-m", name);
      const refs = Array.from(
        { length: branches },
        (_, i) => `HEAD:refs/heads/${name}-${String(i)}`,
      );
      await git(others, "push", "-q", "origin", ...refs);
      await tool(writer, "open_pull_request", {
        repo,
        title: name,
        body: "x",
        head: `${name}-0`,
        base: "release",
      });
    };
    /** A push to `release` that changes the files of the first three pull requests into it. */
    const pushRelease = async (): Promise<void> => {
      n++;
      await git(others, "checkout", "-q", "--detach", "origin/release");
      for (const i of [1, 2, 3])
        writeFileSync(
          join(others, `work-${String(i)}.txt`),
          `change ${String(n)}\n`,
        );
      await git(others, "add", ".");
      await git(others, "commit", "-q", "-m", `change ${String(n)}`);
      await git(others, "push", "-q", "origin", "HEAD:refs/heads/release");
    };

    // ---- the repository's wiki: made by its first page, then cloned as git sees it ----
    const homeLines = Array.from({ length: 8 }, (_, i) => `line ${String(i)}`);
    /** Home saved by `who` as `lines`, against `base` (the blob it read; null makes the page). */
    const saveHome = async (
      who: Agent,
      lines: readonly string[],
      base: string | null,
    ): Promise<{ blob: string; merged: boolean }> => {
      const out = await tool(who, "save_wiki_page", {
        repo,
        page: "Home",
        content: lines.join("\n") + "\n",
        base,
      });
      const blob = field(out, "blob");
      if (typeof blob !== "string")
        throw new Error("save_wiki_page: " + JSON.stringify(out));
      return { blob, merged: field(out, "merged") === true };
    };
    let homeBlob = (await saveHome(writer, homeLines, null)).blob;
    let saves = 0;
    /** `homeLines` with line `at` changed, as one saver would send it. */
    const edited = (at: number): string[] => {
      saves++;
      return homeLines.with(at, `line ${String(at)}, edit ${String(saves)}`);
    };
    const saveWiki = async (): Promise<void> => {
      const lines = edited(1 + (saves % 6));
      homeBlob = (await saveHome(writer, lines, homeBlob)).blob;
      homeLines.splice(0, homeLines.length, ...lines);
    };
    let wikis = 0;
    const growWikis = async (count: number, text: string): Promise<void> => {
      for (let i = 0; i < count; i++) {
        wikis++;
        const made = await admin("repos", {
          name: `wiki-${String(wikis)}`,
          writers: [writer.name],
          readers: [reader.name],
        });
        await tool(writer, "save_wiki_page", {
          repo: new URL(String(field(made, "url"))).pathname
            .replace(/^\//, "")
            .replace(/\.git$/, ""),
          page: "Home",
          content: text + "\n",
          base: null,
        });
      }
    };
    const wikiCopy = join(tmp, "wiki");
    await git(
      tmp,
      "clone",
      "-q",
      as(reader, url.replace(/\.git$/, ".wiki.git")),
      wikiCopy,
    );

    // ---- a runner, and two agents the person made running on it (docs/api/runners.md) ----
    const signedIn = await claimFirstAdminSession(base, code, PERSON);
    const person = signedIn.token;
    // The round writes as fast as the serve answers: the person's Projects actions and the writer's
    // and reader's history, past the secondary limit's 80 writes a minute (GitHub's). Their caps
    // are lifted the sanctioned way (tests/api/unthrottle.ts), so a 429 doesn't end the round.
    for (const login of [
      PERSON,
      `acceptance-agents/${writer.name}`,
      `acceptance-agents/${reader.name}`,
    ])
      await rest(
        "PATCH",
        `/api/admin/users/${encodeURIComponent(login)}/rate_limit`,
        person,
        { rate_limit: UNTHROTTLED },
      );
    // The person reads the round's repository, so its open pull requests, none of them theirs, are there
    // for their Home to leave alone; and one question waits for them (githost#386): a
    // mention that nobody waits for an answer to is news, which Home leaves out (githost#388).
    const invitation = await rest(
      "PUT",
      `/api/v3/repos/${repo}/collaborators/${PERSON}`,
      keeper.token,
      { permission: "pull" },
    );
    await rest(
      "PATCH",
      `/api/v3/user/repository_invitations/${String(field(invitation, "id"))}`,
      person,
    );
    await tool(writer, "comment", {
      repo,
      number: issue,
      markdown: `@${PERSON} which color for the door?`,
      asks: true,
    });
    for (let tries = 0; ; tries++) {
      const ready = await rest("GET", "/api/v3/user/ready", person);
      if (JSON.stringify(ready).includes("the round's")) break;
      if (tries === 60)
        throw new Error("not ready: " + JSON.stringify(ready).slice(0, 400));
      await new Promise((done) => setTimeout(done, 250));
    }
    const box = await joinComputer(base, {
      session: signedIn.session,
      name: "box",
      capacity: 6,
    });
    const runner = box.token;
    const shop = PERSON + "/shop";
    await rest("POST", "/api/v3/user/repos", person, {
      name: "shop",
      private: true,
    });
    /** Take the next start as the runner and say it's running: its session. */
    const takenUp = async (name: string): Promise<string> => {
      const taken = await rest("POST", "/api/runner/jobs/take", runner, {
        wait: 20,
      });
      const session = String(field(taken, "job", "session"));
      await rest(
        "POST",
        `/api/runner/jobs/${String(field(taken, "job", "id"))}/ack`,
        runner,
        {
          ok: true,
          native_id: "native-" + session,
          workdir: "/w/" + name,
        },
      );
      return session;
    };
    const tokenOf = async (session: string): Promise<string> =>
      String(
        field(
          await rest("POST", `/api/runner/sessions/${session}/token`, runner),
          "token",
        ),
      );
    /** The agents in running sessions, each one's token written over as it's renewed. */
    const sessions: { name: string; session: string; token: string }[] = [];
    let renewed = Date.now();
    const renewTokens = async (): Promise<void> => {
      if (Date.now() - renewed < RENEW_MS) return;
      renewed = Date.now();
      for (const s of sessions) s.token = await tokenOf(s.session);
    };
    const running = async (name: string, session: string): Promise<Running> => {
      const agent = { name, session, token: await tokenOf(session) };
      sessions.push(agent);
      return agent;
    };
    const started = async (
      name: string,
      repositories: readonly string[] = [shop],
    ): Promise<Running> => {
      const login = String(
        field(
          await rest("POST", "/api/v3/user/agents", person, {
            name,
            repositories,
            budget_usd: 10,
          }),
          "login",
        ),
      );
      await tool({ name: PERSON, token: person }, "start_agent", {
        agent: login,
        message: "work",
      });
      const session = await takenUp(name);
      return running(login, session);
    };
    const lead = await started("lead");
    const worker = await started("worker");
    // The lead has a goal, for what a turn's end costs: it never takes deliveries, so the goal's own waits.
    await tool({ name: PERSON, token: person }, "set_goal", {
      agent: lead.name,
      goal: { text: "Open the shop" },
    });
    // An agent with a goal and as many asks waiting on it as a turn's end names (goal-check-tools.ts's
    // MAX_OWED), each in a repository of its own: every kind is looked for whatever waits, so it's the
    // repositories they're in that add rows.
    const asking = [1, 2, 3, 4, 5].map((i) => `${PERSON}/asks-${String(i)}`);
    for (const of of asking)
      await rest("POST", "/api/v3/user/repos", person, {
        name: of.slice(PERSON.length + 1),
        private: true,
        auto_init: true,
      });
    // Its Inbox shows it a private repository's pull request only with the permission to read one.
    const reviewer = await started("asked", asking);
    const me: Agent = { name: PERSON, token: person };
    await tool(me, "set_goal", {
      agent: reviewer.name,
      goal: { text: "Keep the shop open" },
    });
    for (const of of asking) {
      await tool(me, "commit_files", {
        repo: of,
        message: "change",
        edits: [{ path: "change.txt", content: "x", base: null }],
        branch: "change",
        from: "main",
      });
      const opened = await tool(me, "open_pull_request", {
        repo: of,
        title: "a change to look at",
        body: "x",
        head: "change",
        base: "main",
      });
      await rest(
        "POST",
        `/api/v3/repos/${of}/pulls/${String(field(opened, "number"))}/requested_reviewers`,
        person,
        { reviewers: [reviewer.name] },
      );
    }
    /** What waits on `reviewer`, as its turn's end says it: an ask is there once its Inbox has settled it. */
    const askedEnd = async (): Promise<unknown> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const end = await tool(reviewer, "turn_end", {});
        const ready = field(end, "ready");
        if (Array.isArray(ready) && ready.length === asking.length) return end;
        if (Date.now() > deadline)
          throw new Error("turn_end: " + JSON.stringify(end).slice(0, 2_000));
        // Within the 80 calls a minute its account has.
        await sleep(1_000);
      }
    };
    await askedEnd();
    // What the person asked for over a while, as somebody who leads agents has: thirty things done, and eight they put
    // aside by giving the agent another. Home counts the newest of them, and has to cost the same whatever is behind
    // those; and the page with all of them reads one page of each kind (githost#1169).
    const past = String(
      field(
        await rest("POST", "/api/v3/user/agents", person, {
          name: "past",
          repositories: [shop],
          budget_usd: 1,
        }),
        "login",
      ),
    );
    for (let n = 1; n <= 38; n++) {
      await rest("PUT", `/api/v3/users/${past}/goal`, person, {
        sentence: `${String(n)} ${"boats painted by the harbor wall ".repeat((n % 4) + 1)}${String(n * 7)}`,
      });
      if (n <= 30)
        await rest("POST", `/api/v3/users/${past}/goal/calls`, person, {
          verdict: "done",
          reason: "",
        });
    }
    let rested = 0;
    let askedRested = 0;
    let turn = 0;
    let filesBranch = false;
    let transcriptAt = 0;
    const line =
      JSON.stringify({ type: "assistant", message: "x".repeat(900) }) + "\n";

    const projects = await projectActions({
      base,
      session: signedIn.session,
      me,
      repo: "shop",
      rest,
      tool,
    });
    const held = await heldActions({
      base,
      keys: join(state, "keys.json"),
      me,
      repo: shop,
      runner: box.id,
      rest,
      tool,
      takenUp,
      log: () => tail,
    });

    const budgets = await budgetActions({
      base,
      keys: join(state, "keys.json"),
      me,
      repo: shop,
      runner: String(field(box, "id")),
      rest,
      tool,
      takenUp,
      running,
    });

    const makeRepo = async (name: string): Promise<string> =>
      String(
        field(
          await admin("repos", { name, writers: [writer.name, reader.name] }),
          "url",
        ),
      );
    const items = await itemActions({
      writer,
      reader,
      dir: tmp,
      makeRepo,
      git,
      rest,
      tool,
    });
    // Two templates of the person's, one with 40 more branches: what a branch costs a copy.
    const madeFrom = async (kit: string): Promise<void> => {
      starts++;
      const name = `from-${kit}-${String(starts)}`;
      await rest("POST", `/api/v3/repos/${PERSON}/${kit}/generate`, person, {
        name,
        private: true,
        include_all_branches: true,
      });
      // The copy is the action's too: its commit is there, or it isn't done.
      for (let i = 0; i < 60; i++) {
        const made = await fetch(
          `${base}/api/v3/repos/${PERSON}/${name}/commits/main`,
          { headers: { Authorization: "Bearer " + person } },
        );
        await made.arrayBuffer();
        if (made.status === 200) return;
        await sleep(500);
      }
      throw new Error(`${name}: its template's files didn't come`);
    };
    let starts = 0;
    for (const [kit, more] of [
      ["kit", 0],
      ["kit-of-many", 40],
    ] as const) {
      await rest("POST", "/api/v3/user/repos", person, {
        name: kit,
        private: true,
        auto_init: true,
        gitignore_template: "Node",
        is_template: true,
      });
      const tip = String(
        field(
          await rest(
            "GET",
            `/api/v3/repos/${PERSON}/${kit}/commits/main`,
            person,
          ),
          "sha",
        ),
      );
      for (let i = 0; i < more; i++)
        await rest("POST", `/api/v3/repos/${PERSON}/${kit}/git/refs`, person, {
          ref: `refs/heads/b${String(i)}`,
          sha: tip,
        });
    }
    const mods = await modsActions({
      writer,
      reader,
      dir: tmp,
      makeRepo,
      git,
      rest,
    });

    // A push is held whole to what it cost on 2026-12-19, once a push measured only the branches whose
    // files it changed and read its refs and the overlap page from memory, and a fifth, beside the
    // grown repository's 144 branches and 48 open pull requests: 404 R and 70 W, 550 R and 108 W with
    // an open pull request, and 3,250 R and 310 W to the base of the 48, nearly all of it each pull
    // request's merge computed again, about 53 R apiece, which the base walk is to bring down (what
    // brought each down, and what's left: githost/githost#220).
    // The design, "What a push writes, row by row", has 110 R and 30 W, or 190 R and 47 W
    // with an open pull request, 3 W more to the default branch, and 25 R and 9 W more here, where the
    // writer's home isn't the repository's.
    // Each cut to what a push writes lowers `rows` with it.
    // REST issue search as gh pages it: one a page, each next page the one its Link names. Each
    // run of the second action goes a page deeper than the last, so a page whose cost grew with
    // its depth would show it.
    const searchPath =
      "/api/v3/search/issues?per_page=1&q=" +
      encodeURIComponent("is:pr repo:" + repo);
    let searchNext: string | null = null;
    const searchPage = async (path: string): Promise<void> => {
      const res = await fetch(base + path, {
        headers: { Authorization: "Bearer " + reader.token },
      });
      const text = await res.text();
      if (res.status !== 200)
        throw new Error(
          `GET ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
        );
      const next = /<([^>]+)>;\s*rel="next"/.exec(
        res.headers.get("link") ?? "",
      );
      searchNext =
        next?.[1] === undefined
          ? null
          : new URL(next[1]).pathname + new URL(next[1]).search;
    };
    const actions = (longPollS: number): readonly Action[] => [
      {
        name: "git push, one commit",
        act: push,
        apart: upkeep,
        rows: { read: 485, written: 84 },
        design: { read: 135, written: 42 },
      },
      {
        name: "git push, one commit to a branch with an open pull request",
        act: pushSide,
        apart: upkeep,
        rows: { read: 660, written: 130 },
        design: { read: 215, written: 56 },
      },
      {
        // On the grown repository 48 pull requests are open into it, 3 of them on files it changes.
        // The walk (merge-walk.ts) asks the engine once a page and checks those it can have changed: a
        // push's own cost, a few rows for each of the rest, and a compute for each of the 3. Measured
        // 722 R and 79 W, of it 260 R the walk's look at the 48 and 148 R the 3 computes. Without the
        // walk it was held to 3,900 R and 372 W, a compute for each of the 48.
        name: "git push, one commit to a base with many open pull requests",
        act: pushRelease,
        apart: upkeep,
        rows: { read: 870, written: 95 },
        design: { read: 510, written: 60 },
      },
      {
        name: "git fetch, one new commit",
        act: () => git(copy, "fetch", "-q", "origin"),
      },
      { name: "git ls-remote", act: () => git(copy, "ls-remote", "origin") },
      { name: "whoami", act: () => tool(writer, "whoami", {}) },
      {
        name: "read_file",
        act: () => tool(writer, "read_file", { repo, path: "README.md" }),
      },
      { name: "issues", act: () => tool(writer, "issues", { repo }) },
      {
        name: "issue",
        act: () => tool(writer, "issue", { repo, number: issue }),
      },
      {
        name: "open_issue",
        act: () =>
          tool(writer, "open_issue", {
            repo,
            title: "a round's issue",
            body: "x",
          }),
      },
      {
        name: "comment, by the other agent",
        act: () =>
          tool(reader, "comment", {
            repo,
            number: issue,
            markdown: "a round's comment",
          }),
      },
      {
        // The turn changes twice, and the reviewer's Inbox hears each (githost#386).
        name: "a review's question, then its author's answer",
        act: async () => {
          for (const who of [reader, writer])
            await tool(who, "comment", {
              repo,
              number: asked,
              markdown: "a round's word",
            });
        },
        rows: { read: 800, written: 190 },
      },
      {
        name: "commit_files",
        act: async () => {
          // On a branch of its own (made by its first commit), so the writer's pushes to main stay
          // fast-forwards.
          n++;
          await tool(writer, "commit_files", {
            repo,
            message: String(n),
            edits: [
              { path: `g${String(n)}.txt`, content: String(n), base: null },
            ],
            ...(filesBranch
              ? { branch: "files" }
              : { branch: "files", from: "main" }),
          });
          filesBranch = true;
        },
      },
      {
        name: "save_wiki_page twice from one base, the second merged",
        act: async () => {
          const last = homeLines.length - 1;
          const theirs = edited(0);
          const ours = edited(last);
          await saveHome(writer, theirs, homeBlob);
          const second = await saveHome(reader, ours, homeBlob);
          if (!second.merged)
            throw new Error(
              "the second save, from the same base, wasn't merged",
            );
          homeBlob = second.blob;
          homeLines[0] = theirs[0] ?? "";
          homeLines[last] = ours[last] ?? "";
        },
      },
      { name: "wiki_pages", act: () => tool(reader, "wiki_pages", { repo }) },
      {
        // The wiki's own index, read, and brought up to the saves above by the search itself.
        name: "search, with the wiki's pages",
        act: async () => {
          const found = await tool(reader, "search", { repo, query: "edit" });
          if (field(found, "wiki") === undefined)
            throw new Error(
              "search: no wiki: " + JSON.stringify(found).slice(0, 400),
            );
        },
      },
      {
        // Every wiki the reader reads: the fact store's pages (D1, whose rows aren't counted here)
        // checked with their owners' Tenants, and the reader's own.
        name: "search, across wikis",
        act: async () => {
          const found = await tool(reader, "search", { query: "edit" });
          if (!Array.isArray(field(found, "pages")))
            throw new Error(
              "search across wikis: " + JSON.stringify(found).slice(0, 400),
            );
        },
      },
      {
        name: "git fetch of the wiki, two new saves",
        act: () => git(wikiCopy, "fetch", "-q", "origin"),
      },
      {
        name: "REST issue search, a first page of 1",
        act: () => searchPage(searchPath),
      },
      {
        name: "REST issue search, the next page of 1 by its Link, a page deeper each run",
        act: () => searchPage(searchNext ?? searchPath),
      },
      {
        name: "a repository from a template of one branch",
        act: () => madeFrom("kit"),
      },
      {
        name: "a repository from a template of 41 branches",
        act: () => madeFrom("kit-of-many"),
      },
      {
        name: "status, what it's on",
        act: () =>
          tool(writer, "status", {
            text: "Measuring rows for " + repo + "#" + String(issue),
          }),
      },
      {
        // A whole load of Home, the person signed in: every object it reaches. Its budget is 1,100 rows
        // read at three owners (the wiki's "What the main pages read"): 1,000, and what a merge got done
        // (githost#218), a result worth ~80 reads and fixed whatever the history, and a visit's markers written
        // at most once a minute; here one owner, one question waiting, and beside it the grown repository's
        // open pull requests, which the person can read and has no part in (githost#386).
        name: "Home, the person signed in",
        act: async () => {
          const res = await fetch(base + "/", {
            headers: { cookie: "githost_session=" + signedIn.session },
          });
          const html = await res.text();
          if (res.status !== 200 || !html.includes("color for the door?"))
            throw new Error(
              `Home: ${String(res.status)} ${wordsOf(html).slice(0, 1_500)}`,
            );
        },
        rows: { read: 1100, written: 8 },
      },
      {
        // Both lists at the one owner, and whose agents they are. A page of either is at most fifty that count
        // (asked-for-ops.ts), so it's no more for whoever has asked for hundreds.
        name: "What you asked for, the person signed in",
        act: async () => {
          const res = await fetch(base + "/agents/asked", {
            headers: { cookie: "githost_session=" + signedIn.session },
          });
          const html = await res.text();
          const words = wordsOf(html);
          if (
            res.status !== 200 ||
            !words.includes("Not done") ||
            !words.includes("You put aside 7 things") ||
            !words.includes("30 boats painted")
          )
            throw new Error(
              `What you asked for: ${String(res.status)} ${words.slice(0, 1_500)}`,
            );
        },
        rows: { read: 700, written: 8 },
      },
      {
        name: "the repository's Agents page, as the other agent reads it",
        act: async () => {
          const now = await rest(
            "GET",
            "/api/v3/repos/" + repo + "/agents/now",
            reader.token,
          );
          if (!JSON.stringify(now).includes(writer.name))
            throw new Error("agents/now: " + JSON.stringify(now).slice(0, 400));
        },
      },
      { name: "notifications", act: () => tool(writer, "notifications", {}) },
      {
        name: "take_delivery, nothing waiting",
        act: () => tool(writer, "take_delivery", { wait: 0 }),
      },
      {
        name: `take_delivery, a ${String(longPollS)} s long-poll, nothing arrives`,
        act: () => tool(writer, "take_delivery", { wait: longPollS }),
      },
      {
        name: "send, one agent to another",
        act: () => tool(lead, "send", { to: worker.name, text: "a message" }),
      },
      {
        name: "send, then the receiver takes and acks it",
        act: async () => {
          await tool(lead, "send", { to: worker.name, text: "a message" });
          const took = await tool(worker, "take_delivery", { wait: 5 });
          const id = field(took, "delivery", "id");
          if (id !== undefined && id !== null)
            await tool(worker, "ack_delivery", { id });
        },
      },
      {
        // docs/contributing/agents.md#the-goal: the plugin's check, resting on something new each time. The design's sum
        // of its parts: the goal 4, what waits 33, the watches 12, the rest 10.
        // A turn ends minutes after the agent last asked githost anything, so its objects have slept: 72
        // read then, 79 with a few more messages to look at (at most 8), and 42 awake. The 30 between are single rows each object reads once as it wakes, the
        // credential checked again, and the lease on its owner's rate, which sleep loses: none grows.
        // 86 to 91 since, as the suite leaves the agent more to look at. In the run at 91, 24 were the Tenant's GET
        // /waiting, which reads 32 at most (the next action's note), so the most it can be is 99.
        name: "a turn's end, the agent resting with its goal unmet",
        idle: true,
        rows: { read: 100, written: 1 },
        act: async () => {
          const end = await tool(lead, "turn_end", {});
          await tool(lead, "turn_rest", {
            version: field(end, "goal", "version"),
            as: "waiting",
            on: [rested++ % 2 === 0 ? "review" : "check"],
          });
        },
      },
      {
        // It looks at what waits as a turn's end with a goal does (githost/githost#653), and keeps nothing new.
        // 43 read asleep when it's measured alone, 11 of them the Tenant's GET /waiting. In the whole suite
        // the agent has earlier actions' messages and mentions there, which /waiting reads by index and
        // stops at (8 messages, 8 mentions, 5 pull requests: 32 rows at most, tenant-domain.test.ts), so
        // 50 there. The most it can be is 43 - 11 + 32.
        name: "a turn's end, the agent with no goal and nothing waiting",
        idle: true,
        rows: { read: 65, written: 0 },
        act: () => tool(worker, "turn_end", {}),
      },
      {
        // Past a turn's end with nothing waiting, what each repository costs: its asks, and the check
        // that the agent may still read it. 166 read asleep, one of them the Tenant's, as it wakes, for a block it
        // hasn't told of (githost#1176); 126 with some awake.
        name: "a turn's end, five asks waiting on the agent in five repositories",
        idle: true,
        rows: { read: 175, written: 1 },
        act: async () => {
          const end = await askedEnd();
          await tool(reviewer, "turn_rest", {
            version: field(end, "goal", "version"),
            as: "waiting",
            on: [askedRested++ % 2 === 0 ? "review" : "check"],
          });
        },
      },
      {
        name: "report_usage, one turn",
        act: async () => {
          turn++;
          await tool(worker, "report_usage", {
            session: worker.session,
            turns: [
              {
                turn: turnId("rows", turn),
                state: "idle",
                at: new Date().toISOString(),
                usage: [
                  {
                    model: "claude-opus-5-5",
                    requests: 3,
                    input_tokens: 1000,
                    output_tokens: 200,
                    cache_creation_input_tokens: 300,
                    cache_read_input_tokens: 5000,
                  },
                ],
              },
            ],
          });
        },
      },
      {
        name: "runner report, two sessions unchanged",
        act: () =>
          rest("POST", "/api/runner/report", runner, {
            sessions: [lead, worker].map((r) => ({
              session: r.session,
              agent: r.name,
              state: "running",
              native_id: "native-" + r.session,
            })),
            folders: [],
            disk_free: 50_000_000_000,
            budgets: [],
          }),
      },
      {
        name: "transcript append, about 1 KB",
        act: async () => {
          await rest(
            "PUT",
            `/api/runner/sessions/${worker.session}/transcript?offset=${String(transcriptAt)}`,
            runner,
            undefined,
            line,
          );
          transcriptAt += Buffer.byteLength(line);
        },
      },
      {
        name: "runner jobs/take, nothing waiting",
        act: () => rest("POST", "/api/runner/jobs/take", runner, { wait: 0 }),
      },
      {
        name: "session asleep, then running",
        act: async () => {
          const path = `/api/runner/sessions/${worker.session}/state`;
          await rest("POST", path, runner, { state: "asleep" });
          await rest("POST", path, runner, { state: "running" });
        },
      },
      {
        name: "session token refresh",
        act: () =>
          rest("POST", `/api/runner/sessions/${worker.session}/token`, runner),
      },
      ...projects.actions,
      ...held,
      ...budgets,
      ...items,
      ...mods,
    ];
    return {
      base,
      repo,
      issue,
      writer,
      reader,
      push,
      saveWiki,
      growWork,
      growProject: projects.grow,
      growWikis,
      tool,
      agent,
      actions,
      renewTokens,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
