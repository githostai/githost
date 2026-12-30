// A change that an agent handed over comes into conflict while the agent sleeps (githost#1197): it's woken, told once,
// brings its branch up to date with git, and the change can be merged again. Nobody writes to it. An agent whose change
// nobody was asked about sleeps on. On a deployed githost as a test account, or on one served here. No model runs: this
// shows that githost wakes the right agent with the right words, and not what a real one makes of them.
//
//   LIVE_NAME=phone GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-conflict-heard-live.ts
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-conflict-heard-live.ts
//
// It makes a private repository, a made-up computer and two agents, all named clash-…, and takes them away.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { liveCalls } from "./live-calls.ts";
import type { LiveWalk } from "./live.ts";
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 12;

const WITHIN_MS = 120_000;
const FILE = "HOURS.md";
const TOLD = "it can't be merged: it conflicts with main";
const run = promisify(execFile);

/** The account's own calls on a githost served here. */
const served =
  ({ base, seed }: Walk): LiveWalk["api"] =>
  async (method, path, body) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.session}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };

export default async function walk(w: LiveWalk | Walk): Promise<void> {
  const { page, base, check } = w;
  const api = "seed" in w ? served(w) : w.api;
  const step = "seed" in w ? (what: string) => console.log(what) : w.step;
  const call = liveCalls({ base, api });
  const tag = `clash-${Date.now().toString(36).slice(-5)}`;
  const { login } = (await call("GET", "/api/v3/user")) as { login: string };
  const repo = `${login}/${tag}`;
  const at = `/api/v3/repos/${repo}`;
  const nap = (ms: number): Promise<void> => page.waitForTimeout(ms);
  const until = async (is: () => Promise<boolean>): Promise<boolean> => {
    for (const since = Date.now(); Date.now() - since < WITHIN_MS;) {
      if (await is()) return true;
      await nap(1_500);
    }
    return false;
  };
  /** The person puts `text` on main. */
  const lands = async (path: string, text: string): Promise<void> => {
    const has = await api("GET", `/repos/${repo}/contents/${path}`);
    const sha: unknown =
      has.status === 200 ? Reflect.get(Object(has.body), "sha") : undefined;
    await call("PUT", `${at}/contents/${path}`, {
      message: `Change ${path}`,
      content: Buffer.from(text).toString("base64"),
      ...(sha === undefined ? {} : { sha }),
    });
  };
  const computer = await playComputer({ base, api, check }, login, tag, 4);
  const made: string[] = [];
  const folder = mkdtempSync(join(tmpdir(), "clash-"));
  try {
    step("makes a repository and two agents, each with a change to one line");
    await call("POST", "/api/v3/user/repos", {
      name: tag,
      auto_init: true,
      private: true,
    });
    await lands(FILE, "Open from 9 to 5.\n");
    const make = async (
      name: string,
    ): Promise<{ name: string; token: string }> => {
      await call("POST", "/api/v3/user/agents", { name });
      made.push(name);
      await call("PUT", `${at}/collaborators/${login}%2F${name}`, {
        permission: "push",
      });
      return { name, token: await computer.start(name) };
    };
    const wakes = (name: string): number =>
      computer.told(name).filter((k) => k === "wake").length;
    /** Takes what waits for an agent until `words` are among it. Everything it was handed. */
    const hears = async (
      token: string,
      words: string,
    ): Promise<readonly string[]> => {
      const heard: string[] = [];
      await until(async () => {
        const { delivery } = await tool(computer.team, token, "take_delivery", {
          wait: 5,
        });
        if (typeof delivery !== "object" || delivery === null) return false;
        heard.push(JSON.stringify(delivery));
        await tool(computer.team, token, "ack_delivery", {
          id: Reflect.get(delivery, "id") as unknown,
        });
        return heard.some((h) => h.includes(words));
      });
      return heard;
    };
    /** An agent's own git, in a clone of its own. */
    const gitOf =
      (name: string, token: string) =>
      async (...args: string[]): Promise<string> =>
        (
          await run("git", args, {
            cwd: args[0] === "clone" ? folder : join(folder, name),
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: "0",
              GIT_AUTHOR_NAME: name,
              GIT_AUTHOR_EMAIL: "agent@example.com",
              GIT_COMMITTER_NAME: name,
              GIT_COMMITTER_EMAIL: "agent@example.com",
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraHeader",
              GIT_CONFIG_VALUE_0:
                "Authorization: Basic " +
                Buffer.from(`x-access-token:${token}`).toString("base64"),
            },
          })
        ).stdout.trim();
    const opens = async (
      { name, token }: { name: string; token: string },
      text: string,
      reviewers: readonly string[],
    ): Promise<number> => {
      await turn(computer.team, token, name, "working");
      const now = await call("GET", `${at}/contents/${FILE}`, undefined, token);
      const blob: unknown = Reflect.get(Object(now), "sha");
      await tool(computer.team, token, "commit_files", {
        repo,
        branch: name,
        from: "main",
        message: text,
        edits: [
          {
            path: FILE,
            base: blob,
            content: text + "\n",
          },
        ],
      });
      const { number } = await tool(computer.team, token, "open_pull_request", {
        repo,
        head: name,
        base: "main",
        title: text,
        ...(reviewers.length === 0 ? {} : { reviewers }),
      });
      await hear(computer.team, token);
      await turn(computer.team, token, name, "over");
      await computer.sleep(name);
      return Number(number);
    };
    const state = async (n: number): Promise<unknown> =>
      Reflect.get(
        Object(await call("GET", `${at}/pulls/${String(n)}`)),
        "mergeable",
      );
    const done = await make(`${tag}-done`);
    const still = await make(`${tag}-still`);
    // Being given a role wakes an agent half a minute later: it's heard before either sleeps.
    const roles = await Promise.all(
      [done, still].map(({ token }) => hears(token, "gave you Write")),
    );
    check(
      "both have heard that they may push here",
      roles.every((r) => r.some((h) => h.includes("gave you Write"))),
      roles,
    );
    const handed = await opens(done, "Open from 8 to 4.", [login]);
    const unasked = await opens(still, "Open from 10 to 6.", []);
    check(
      "both can be merged",
      (await until(async () => (await state(handed)) === true)) &&
        (await until(async () => (await state(unasked)) === true)),
    );
    await nap(20_000);
    const before = { done: wakes(done.name), still: wakes(still.name) };

    step("the person puts another change to that line on main");
    const since = Date.now();
    await lands(FILE, "Open from 9 to 5, and closed on Mondays.\n");
    check(
      "the agent that handed its change over is woken",
      await until(async () => wakes(done.name) > before.done),
      `${String(Date.now() - since)} ms`,
    );
    await computer.wake(done.name);
    await turn(computer.team, done.token, done.name, "working");
    const heard = await hears(done.token, TOLD);
    check(
      "it's told that the change conflicts, and that mending it is its own",
      heard.some((h) => h.includes(TOLD) && h.includes("Nobody else mends")),
      heard,
    );

    step("it brings its branch up to date, as git does it");
    const git = gitOf(done.name, done.token);
    await git("clone", "-q", `${base}/${repo}.git`, done.name);
    await git("switch", "-q", done.name);
    const stopped = await git("rebase", "origin/main").then(
      () => false,
      () => true,
    );
    check("the rebase stops on the conflict", stopped);
    await git("checkout", "--theirs", FILE);
    await git("add", FILE);
    await git("-c", "core.editor=true", "rebase", "--continue");
    await git("push", "-q", "--force-with-lease", "origin", done.name);
    check(
      "pushed, the change can be merged again",
      await until(async () => (await state(handed)) === true),
    );
    await hear(computer.team, done.token);
    await turn(computer.team, done.token, done.name, "over");
    await computer.sleep(done.name);
    const mended = wakes(done.name);

    step("something else goes in, and then the change itself");
    await lands("MAP.md", "By the river.\n");
    await nap(45_000);
    check("nothing more wakes it", wakes(done.name) === mended, {
      told: computer.told(done.name),
    });
    check(
      "and the one whose change nobody was asked about slept on",
      wakes(still.name) === before.still,
      computer.told(still.name),
    );
    check("though that one does conflict", (await state(unasked)) === false);
    const merged = await api(
      "PUT",
      `/repos/${repo}/pulls/${String(handed)}/merge`,
      {},
    );
    check("the person merges it", merged.status === 200, merged.status);
  } finally {
    step("takes away what was made");
    rmSync(folder, { recursive: true, force: true });
    // Each by itself: one that fails leaves the rest to go.
    for (const name of made) {
      const { status } = await api(
        "POST",
        `/users/${login}%2F${name}/retire`,
        {},
      );
      check(`${name} is retired`, status < 300, status);
    }
    await computer.remove();
    const { status } = await api("DELETE", `/repos/${repo}`);
    check(`${repo} is gone`, status < 300, status);
  }
}
