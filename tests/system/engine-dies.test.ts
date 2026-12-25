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
  /** How many such calls it dies at, one after another: once unless it says. */
  readonly times?: number | undefined;
}

void describe("the git engine killed partway", { timeout: 900_000 }, () => {
  let system: System;
  let ada: Person;
  let through: Server;
  let gateway: URL | undefined;
  let death: Death | undefined;
  /** The storage key of the repository made last: its engine's calls are the ones that count. */
  let mine = "";
  /** The engine's calls for that repository since `dying` began. */
  const calls: string[] = [];
  /** The calls the engine died at, each with its next start. */
  const deaths: { readonly call: string; readonly back: Promise<void> }[] = [];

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
    deaths.length = 0;
    calls.length = 0;
    death = at;
    const from = Date.now();
    const answer = await work();
    const took = Date.now() - from;
    strictEqual(
      deaths.length,
      at.times ?? 1,
      `${what}: the engine's deaths, of the calls\n${calls.join("\n")}`,
    );
    console.log(
      `${what}: died at ${deaths.map((d) => d.call).join(", ")}; ${String(took)} ms`,
    );
    await Promise.all(deaths.map((d) => d.back));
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
    const here =
      path.includes(`/${mine}/`) && death?.at(method, path) === true
        ? death
        : undefined;
    if (path.includes(`/${mine}/`)) calls.push(`${method} ${path}`);
    const die = (): void => {
      deaths.push({ call: `${method} ${path}`, back: system.coldEngine() });
    };
    if (here !== undefined) {
      const left = (here.times ?? 1) - 1;
      death = left > 0 ? { ...here, times: left } : undefined;
    }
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
      },
    });

  /** A repository with one commit pushed, and its folder here. */
  async function repository(
    name: string,
  ): Promise<{ repo: string; work: string; url: string }> {
    const repo = await system.repo(ada, name);
    mine = `r${String(field((await api("GET", `/repos/${repo}`)).json, "id"))}`;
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
    method === "POST" && path.endsWith(".pack");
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
    strictEqual(shown.status, 200, words(shown.html));
    match(shown.html, /seen on the page/);
  });

  /** A pull request ready to merge, and its merge pressed on its page: what the page then says. */
  async function mergeable(name: string): Promise<{
    url: string;
    pull: () => Promise<unknown>;
    press: () => Promise<string>;
  }> {
    const { repo, work, url } = await repository(name);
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
    const press = async (): Promise<string> => {
      const r = await page(`/${repo}/pull/1`, {
        method: "POST",
        body: new URLSearchParams({
          action: "merge",
          head,
          base: "main",
          method: "merge",
        }),
      });
      const html = await r.text();
      strictEqual(r.status, 303, words(html));
      // What the page after says (lib/flash.ts), as the redirect carries it.
      const said = new URL(r.headers.get("location") ?? "", system.base);
      return ["done", "failed"]
        .flatMap((k) => said.searchParams.getAll(k))
        .join();
    };
    return { url, pull, press };
  }

  void it("merges a pull request whose merge was stored as the engine died", async () => {
    const { url, pull, press } = await mergeable("merge");
    const said = await dying("merge", { at: stores, when: "after" }, press);
    match(said, /Merged/);
    strictEqual(field(await pull(), "merged"), true);
    await whole(url, String(field(await pull(), "merge_commit_sha")));
  });

  void it("says a merge didn't happen when the engine died with it twice, and merges at the next press", async () => {
    const { url, pull, press } = await mergeable("merge-twice");
    const said = await dying(
      "merge, twice",
      { at: stores, when: "after", times: 2 },
      press,
    );
    match(said, /wasn't merged.*Nothing changed/);
    strictEqual(field(await pull(), "merged"), false);
    match(await press(), /Merged/);
    await whole(url, String(field(await pull(), "merge_commit_sha")));
  });

  void it("gives a shallow clone whose packs the engine was reading as it died", async () => {
    const { work, url } = await repository("shallow");
    const oid = await commit(work, "a.txt", "newer\n");
    await git(work, "push", "-q", "origin", "main");
    await system.coldEngine();
    const dir = join(tmp, "shallow-dir");
    const cloned = await dying(
      "shallow clone",
      { at: reads, when: "before" },
      () => tried(tmp, "clone", "--depth=1", url, dir),
    );
    strictEqual(cloned.code, 0, cloned.err);
    strictEqual(await git(dir, "rev-parse", "HEAD"), oid);
    await git(dir, "fsck", "--full", "--strict");
  });

  // A shallow clone's pack is the engine's work, stored in parts that the clone reads as they come.
  for (const [part, when] of [
    [0, "before"],
    [1, "before"],
    [1, "after"],
  ] as const)
    void it(`says a clone was cut short, and gives the next one whole, when the engine dies ${when} part ${String(part)} of it is stored`, async () => {
      const name = `part-${String(part)}-${when}`;
      const { work, url } = await repository(name);
      let oid = "";
      for (let n = 0; n < 6; n++)
        oid = await commit(work, `f${String(n)}.bin`, randomBytes(LARGE));
      await git(work, "push", "-q", "origin", "main");
      const dir = join(tmp, `${name}-dir`);
      const cloned = await dying(
        name,
        {
          at: (method, path) =>
            method === "POST" &&
            path.includes("/flights/") &&
            path.endsWith(`/${String(part)}`),
          when,
        },
        () => tried(tmp, "clone", "--depth=2", "--progress", url, dir),
      );
      // Its negotiation has gone by now, so it can't be begun again here: git is told, and never a short pack.
      strictEqual(cloned.code, 128, cloned.err.slice(-1000));
      match(cloned.err, /the pack was cut short .*; fetch again/);
      await whole(url, oid);
    });

  void it("merges packs in the background after one merge died with the engine", async () => {
    const { work, url } = await repository("repack");
    deaths.length = 0;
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
    while (deaths.length === 0) {
      ok(n < 30, "a merge of packs began within 30 pushes");
      await push(n++);
      await new Promise((r) => setTimeout(r, 1500));
    }
    const at = Date.now();
    await deaths[0]?.back;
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
    .replaceAll("&#39;", "'");
