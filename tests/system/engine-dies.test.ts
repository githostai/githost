// The git engine killed in the middle of its work, on the whole system: a push, a clone, a fetch, a merge
// pressed on the page, a commit page and a repack in the background. The engine's calls to storage go
// through this test (GITHOST_ENGINE_THROUGH), which kills its process (SIGKILL, its disk emptied, as a
// Container that dies) at the call each test names: before the call reaches storage, or once storage has it
// and the engine hasn't heard. Each says what the person at the other end is told, and that what's
// there afterward is whole. docs/contributing/git.md ("When the engine dies partway") says it in words.
import { match, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Person, type System, startSystem } from "../api/system.ts";
import { listenFree, servePort } from "../port.ts";

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-dies-"));
/** Over what repo sends the engine directly (git-service.ts MAX_DIRECT), so the push is staged in R2. */
const LARGE = 6 * 1024 * 1024;

/** Where the engine dies: at the first of its calls this is true of. */
interface Death {
  readonly at: (method: string, path: string) => boolean;
  /** Before storage gets the call, or once it has answered it. */
  readonly when: "before" | "after";
}

void describe("the git engine killed partway", { timeout: 900_000 }, () => {
  let system: System;
  let ada: Person;
  let through: Server;
  let gateway: URL | undefined;
  let death: Death | undefined;
  /** The call the engine died at, once it has, and its next start. */
  let died: { call: string; back: Promise<void> } | undefined;

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: tmp,
    GIT_AUTHOR_NAME: "system",
    GIT_AUTHOR_EMAIL: "system@example.invalid",
    GIT_COMMITTER_NAME: "system",
    GIT_COMMITTER_EMAIL: "system@example.invalid",
  };

  /** One git command: its exit code and what it said. */
  function tried(
    cwd: string,
    ...args: string[]
  ): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn("git", args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 300_000,
      });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.on("close", (code) => {
        resolve({ code: code ?? -1, out: out.trim(), err });
      });
    });
  }
  async function git(cwd: string, ...args: string[]): Promise<string> {
    const r = await tried(cwd, ...args);
    strictEqual(r.code, 0, `git ${args.join(" ")}: ${r.err.slice(-2000)}`);
    return r.out;
  }

  /** `work` with the engine dying at `at`: what it answered, how long it took, and that the engine did die. */
  async function dying<T>(
    what: string,
    at: Death,
    work: () => Promise<T>,
  ): Promise<T> {
    died = undefined;
    death = at;
    const from = Date.now();
    const answer = await work();
    const took = Date.now() - from;
    await until(`${what}: the engine's death`, () => died !== undefined);
    console.log(`${what}: died at ${died?.call ?? ""}; ${String(took)} ms`);
    await died?.back;
    return answer;
  }

  async function until(
    what: string,
    is: () => boolean | Promise<boolean>,
  ): Promise<void> {
    const end = Date.now() + 120_000;
    while (!(await is())) {
      ok(Date.now() < end, `${what}: not in 2 minutes`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  function pass(req: IncomingMessage, res: ServerResponse): void {
    if (gateway === undefined) {
      res.destroy();
      return;
    }
    const [method, path] = [req.method ?? "GET", req.url ?? "/"];
    const here = death?.at(method, path) === true ? death : undefined;
    const die = (): void => {
      died = { call: `${method} ${path}`, back: system.coldEngine() };
    };
    if (here !== undefined) death = undefined;
    if (here?.when === "before") {
      die();
      return;
    }
    const on = request(
      new URL(path, gateway),
      { method, headers: req.headers },
      (answer) => {
        if (here !== undefined) {
          answer.resume().on("end", die);
          return;
        }
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
        answer.on("error", () => res.destroy());
      },
    );
    on.on("error", () => res.destroy());
    req.on("error", () => on.destroy());
    req.pipe(on);
  }

  const said = (): string => readFileSync(join(tmp, "serve.log"), "utf8");

  const api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> => {
    const r = await fetch(`${system.base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ada.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, json: text === "" ? null : JSON.parse(text) };
  };
  const page = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(system.base + path, {
      redirect: "manual",
      ...init,
      headers: {
        cookie: `githost_session=${ada.session}`,
        origin: system.base,
        ...init.headers,
      },
    });

  /** A repository with one commit pushed, and its folder here. */
  async function repository(
    name: string,
  ): Promise<{ repo: string; work: string; url: string }> {
    const repo = await system.repo(ada, name);
    const work = join(tmp, name);
    mkdirSync(work);
    const url = system.remote(repo, ada);
    await git(work, "init", "-q", "-b", "main");
    await git(work, "remote", "add", "origin", url);
    await commit(work, "README.md", "one\n");
    await git(work, "push", "-q", "origin", "main");
    return { repo, work, url };
  }
  async function commit(
    work: string,
    file: string,
    bytes: string | Buffer,
  ): Promise<string> {
    writeFileSync(join(work, file), bytes);
    await git(work, "add", file);
    await git(work, "commit", "-q", "-m", `Change ${file}`);
    return git(work, "rev-parse", "HEAD");
  }
  /** A new clone, every object checked, at `oid`. */
  async function whole(url: string, oid: string): Promise<void> {
    const dir = mkdtempSync(join(tmp, "whole-"));
    await git(tmp, "clone", "-q", url, dir);
    await git(dir, "fsck", "--full", "--strict");
    strictEqual(await git(dir, "rev-parse", "HEAD"), oid);
  }

  before(async () => {
    through = createServer(pass);
    const at = await listenFree(through);
    system = await startSystem({
      tmp,
      port: await servePort(""),
      token: "dies",
      env: { GITHOST_ENGINE_THROUGH: `http://127.0.0.1:${String(at)}` },
    });
    const origin = /engine gateway (http:\S+)/.exec(said())?.[1];
    ok(origin !== undefined, "serve says where the engine's calls go");
    gateway = new URL(origin);
    ada = await system.person("ada");
  });
  after(async () => {
    through.closeAllConnections();
    through.close();
    await system.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  const stores = (method: string, path: string): boolean =>
    method === "POST" && path.startsWith("/internal/packs/");
  const reads = (method: string, path: string): boolean =>
    method === "GET" && path.startsWith("/internal/packs/");

  void it("takes a small push whose pack was stored as the engine died", async () => {
    const { work, url } = await repository("small-push");
    const oid = await commit(work, "a.txt", "two\n");
    const pushed = await dying(
      "small push",
      { at: stores, when: "after" },
      () => tried(work, "push", "origin", "main"),
    );
    strictEqual(pushed.code, 0, pushed.err);
    await whole(url, oid);
  });

  void it("takes a large push the engine was reading as it died", async () => {
    const { work, url } = await repository("large-push");
    const oid = await commit(work, "a.bin", randomBytes(LARGE));
    const pushed = await dying(
      "large push",
      { at: reads, when: "before" },
      () => tried(work, "push", "origin", "main"),
    );
    strictEqual(pushed.code, 0, pushed.err);
    await whole(url, oid);
  });

  void it("shows a commit whose page the engine was working out as it died", async () => {
    const { repo, work } = await repository("commit-page");
    const oid = await commit(work, "a.txt", "seen on the page\n");
    await git(work, "push", "-q", "origin", "main");
    await system.coldEngine();
    const shown = await dying(
      "commit page",
      { at: reads, when: "before" },
      async () => {
        const r = await page(`/${repo}/commit/${oid}`);
        return { status: r.status, html: await r.text() };
      },
    );
    console.log(`commit page: ${String(shown.status)} ${words(shown.html)}`);
    strictEqual(shown.status, 200);
    match(shown.html, /seen on the page/);
  });

  void it("merges a pull request whose merge was stored as the engine died", async () => {
    const { repo, work, url } = await repository("merge");
    await git(work, "checkout", "-q", "-b", "topic");
    const head = await commit(work, "topic.txt", "topic\n");
    await git(work, "push", "-q", "origin", "topic");
    await git(work, "checkout", "-q", "main");
    await commit(work, "main.txt", "main\n");
    await git(work, "push", "-q", "origin", "main");
    const made = await api("POST", `/repos/${repo}/pulls`, {
      title: "Topic",
      head: "topic",
      base: "main",
    });
    strictEqual(made.status, 201);
    const pull = async (): Promise<unknown> =>
      (await api("GET", `/repos/${repo}/pulls/1`)).json;
    await until(
      "mergeable",
      async () => field(await pull(), "mergeable") === true,
    );
    const pressed = await dying(
      "merge",
      { at: stores, when: "after" },
      async () => {
        const r = await page(`/${repo}/pull/1`, {
          method: "POST",
          body: new URLSearchParams({
            action: "merge",
            head,
            base: "main",
            method: "merge",
          }),
        });
        return {
          status: r.status,
          to: r.headers.get("location"),
          html: await r.text(),
        };
      },
    );
    console.log(
      `merge: ${String(pressed.status)} ${pressed.to ?? ""} ${words(pressed.html)}; merged ${String(field(await pull(), "merged"))}`,
    );
    strictEqual(pressed.status, 303);
    strictEqual(field(await pull(), "merged"), true);
    await whole(url, String(field(await pull(), "merge_commit_sha")));
  });

  void it("answers a fetch the engine was building as it died", async () => {
    const { work, url } = await repository("fetch");
    const behind = join(tmp, "behind");
    await git(tmp, "clone", "-q", url, behind);
    const oid = await commit(work, "a.txt", "newer\n");
    await git(work, "push", "-q", "origin", "main");
    await system.coldEngine();
    const pulled = await dying("fetch", { at: reads, when: "before" }, () =>
      tried(behind, "pull", "--ff-only"),
    );
    strictEqual(pulled.code, 0, pulled.err);
    strictEqual(await git(behind, "rev-parse", "HEAD"), oid);
  });

  for (const when of ["before", "after"] as const)
    void it(`gives a whole clone, or says it isn't, when the engine dies ${when} a part of its pack is stored`, async () => {
      const { work, url } = await repository(`clone-${when}`);
      for (let n = 0; n < 5; n++) {
        await commit(work, `f${String(n)}.bin`, randomBytes(LARGE));
        await git(work, "push", "-q", "origin", "main");
      }
      // Rewritten, so no clone streams the packs as they are.
      await git(work, "reset", "-q", "--hard", "HEAD~2");
      const oid = await commit(work, "other.bin", randomBytes(LARGE));
      await git(work, "push", "-q", "-f", "origin", "main");
      await system.coldEngine();
      const dir = join(tmp, `clone-${when}-dir`);
      const cloned = await dying(
        `clone, ${when}`,
        {
          at: (method, path) =>
            method === "POST" && path.includes("/internal/"),
          when,
        },
        () => tried(tmp, "clone", "--progress", url, dir),
      );
      console.log(
        `clone, ${when}: ${String(cloned.code)} ${cloned.err.replaceAll("\r", "\n").split("\n").slice(-12).join(" | ")}`,
      );
      await whole(url, oid);
      strictEqual(cloned.code, 0, cloned.err.slice(-1000));
      await git(dir, "fsck", "--full", "--strict");
    });

  void it("merges packs in the background after one merge died with the engine", async () => {
    const { work, url } = await repository("repack");
    died = undefined;
    let pushing = true;
    death = {
      at: (method, path) => !pushing && stores(method, path),
      when: "after",
    };
    let oid = "";
    const push = async (n: number): Promise<void> => {
      oid = await commit(work, `r${String(n)}.txt`, `${String(n)}\n`);
      pushing = true;
      await git(work, "push", "-q", "origin", "main");
      pushing = false;
    };
    let n = 0;
    while (died === undefined) {
      ok(n < 30, "a merge of packs began within 30 pushes");
      await push(n++);
      await new Promise((r) => setTimeout(r, 1500));
    }
    const at = Date.now();
    await (died as { back: Promise<void> }).back;
    await whole(url, oid);
    const swaps = (): string[] =>
      said()
        .split("\n")
        .filter((l) => /packs: .*(swap|refused|repack)/.test(l));
    await until("the lost merge's end", () =>
      swaps().some((l) => /refused/.test(l)),
    );
    console.log(
      `repack: told after ${String(Date.now() - at)} ms\n${swaps().join("\n")}`,
    );
    await push(n++);
    await until("the next merge", () =>
      swaps().some((l) => /swap repack \S+ swapped/.test(l)),
    );
    console.log(`repack: then\n${swaps().join("\n")}`);
    await whole(url, oid);
  });
});

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

/** What a page says, without its markup. */
const words = (html: string): string =>
  html
    .replaceAll(/<(style|script)[\s\S]*?<\/\1>/g, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .slice(0, 600);
