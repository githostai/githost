// Full clones the stored packs can't stream, on the whole system with the real engine. A history of
// many pushes, rewritten by a force push, with a pack holding duplicates: no clone of it streams from
// the packs as they are, so the engine builds covers (cover-ops.ts), and clones stream those. Clones
// made while the covers are built, and after, are whole; a fast-forward is served as the covers and
// the pack since; and a clone made after a branch was forced away has nothing only it held.
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { countSubrequests } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const REPO = OWNER + "/big";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-cover-"));
const run = promisify(execFile);
/** Pushes, each with a pack of its own. */
const PUSHES = 12;
/** Commits in each push, each changing a file of random bytes, so a build takes a while. */
const COMMITS = 20;
const FILE_BYTES = 48 * 1024;
/** How long the covers may take to settle: they wait for nothing but the engine. */
const SETTLE_MS = 180_000;
/** How long a line the serve printed may take to come through its output. */
const LINE_MS = 30_000;

void describe("a full clone the stored packs don't cover", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let work = "";
  let ready = 0;
  /** Every line the serve printed, engine and Workers alike. */
  const log: string[] = [];

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: tmp,
    GIT_AUTHOR_NAME: "system",
    GIT_AUTHOR_EMAIL: "system@example.invalid",
    GIT_COMMITTER_NAME: "system",
    GIT_COMMITTER_EMAIL: "system@example.invalid",
  };

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env,
      timeout: 600_000,
      maxBuffer: 64 << 20,
    });
    return stdout.trim();
  }

  const gitUrl = (): string =>
    base.replace("://", `://x:${ada}@`) + `/${REPO}.git`;

  /** What one `git clone` did: its exit, every answer's x-githost-path, and git's stderr. */
  interface Cloned {
    readonly dir: string;
    readonly code: number;
    readonly paths: readonly string[];
    readonly stderr: string;
  }

  /** A full clone with --progress (what a person sees) and GIT_TRACE_CURL (which way it was served). */
  function clone(
    from = gitUrl(),
    config: readonly string[] = [],
  ): Promise<Cloned> {
    const dir = mkdtempSync(join(tmp, "clone-"));
    return new Promise((resolve) => {
      const child = spawn(
        "git",
        [...config, "clone", "--progress", "--no-checkout", from, dir],
        {
          env: { ...env, GIT_TRACE_CURL: "1" },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        stderr += d;
      });
      child.on("exit", (code) => {
        resolve({
          dir,
          code: code ?? -1,
          paths: [...stderr.matchAll(/x-githost-path: (\w[\w-]*)/gi)].map(
            (m) => m[1] ?? "",
          ),
          stderr,
        });
      });
    });
  }

  /** git's own checks of a clone: every object connected and every pack sound. */
  async function sound(c: Cloned): Promise<void> {
    strictEqual(c.code, 0, "clone:\n" + c.stderr.slice(-3000));
    await git(c.dir, "fsck", "--full", "--strict");
    const packs = join(c.dir, ".git", "objects", "pack");
    const idx = readdirSync(packs).filter((f) => f.endsWith(".idx"));
    ok(idx.length > 0, "a pack");
    for (const f of idx) await git(c.dir, "verify-pack", join(packs, f));
  }

  /** The covers ready so far, a line each. */
  const covers = (): number =>
    log.filter((l) => /packs: r\d+ cover \w+ ready/.test(l)).length;

  /**
   * Whether a cover's ready line has come, waiting for it: it's printed as the cover is marked ready,
   * so a clone can stream the cover before the line comes through the serve's output. Else what the
   * packs and covers said, for whoever reads the failure.
   */
  async function coverBuilt(): Promise<string | undefined> {
    const until = Date.now() + LINE_MS;
    while (covers() === 0 && Date.now() < until)
      await new Promise((r) => setTimeout(r, 250));
    return covers() > 0
      ? undefined
      : log
          .filter((l) => /packs: r\d+ |\] repack r\d+|cover/.test(l))
          .slice(-40)
          .join("\n");
  }
  const whole = (c: Cloned): boolean =>
    c.paths.length > 0 && c.paths.every((p) => p === "stream");

  /** Clones until one streams stored packs alone, each checked whole (and by `each`). → that one. */
  async function streamed(
    from = gitUrl(),
    each?: (c: Cloned) => Promise<void>,
  ): Promise<Cloned> {
    const until = Date.now() + SETTLE_MS;
    for (;;) {
      const c = await clone(from);
      await sound(c);
      await each?.(c);
      if (whole(c)) return c;
      ok(Date.now() < until, "no clone streamed: " + c.paths.join(","));
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const has = async (dir: string, sha: string): Promise<boolean> =>
    git(dir, "cat-file", "-e", sha).then(
      () => true,
      () => false,
    );

  let gone = "";
  let tip = "";

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    createInterface({ input: child.stderr }).on("line", (l) => log.push(l));
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        log.push(l);
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + log.slice(-40).join("\n"));
    ada = (await claimFirstAdminSession(base, CODE, OWNER)).token;
    const made = await fetch(base + "/api/v3/user/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + ada,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "big", private: false }),
    });
    ok(made.ok, `create: ${String(made.status)} ${await made.text()}`);

    work = mkdtempSync(join(tmp, "work-"));
    await git(work, "init", "-q", "-b", "main");
    await git(work, "remote", "add", "origin", gitUrl());
    const commit = async (file: string, bytes: number): Promise<string> => {
      writeFileSync(join(work, file), randomBytes(bytes));
      await git(work, "add", file);
      await git(work, "commit", "-q", "-m", "Change " + file);
      return git(work, "rev-parse", "HEAD");
    };
    // Many pushes, a pack each.
    for (let p = 0; p < PUSHES; p++) {
      for (let c = 0; c < COMMITS; c++)
        await commit(`f${String(c % 7)}.bin`, FILE_BYTES);
      await git(work, "push", "-q", "origin", "main");
    }
    // A branch, deleted and pushed again: its objects are sent twice, so a pack holds duplicates.
    await git(work, "checkout", "-q", "-b", "topic");
    await commit("topic.bin", FILE_BYTES);
    await git(work, "push", "-q", "origin", "topic");
    await git(work, "push", "-q", "origin", ":refs/heads/topic");
    await git(work, "push", "-q", "origin", "topic");
    // History rewritten: the last half of main made again with other messages, forced over it.
    await git(work, "checkout", "-q", "main");
    const half = await git(
      work,
      "rev-parse",
      `HEAD~${String((PUSHES * COMMITS) / 2)}`,
    );
    const replay = (
      await git(work, "rev-list", "--reverse", `${half}..HEAD`)
    ).split("\n");
    let parent = half;
    for (const c of replay) {
      const tree = await git(work, "rev-parse", c + "^{tree}");
      parent = await git(
        work,
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        "Rewritten " + c,
      );
    }
    await git(work, "reset", "-q", "--hard", parent);
    await git(work, "push", "-q", "-f", "origin", "main");
    // A branch to force away later, with a commit of its own.
    await git(work, "checkout", "-q", "-b", "beside");
    gone = await commit("beside.bin", FILE_BYTES);
    await git(work, "push", "-q", "origin", "beside");
    await git(work, "checkout", "-q", "main");
    tip = parent;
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

  void it("serves three clones at once whole, then streams the covers it built", async () => {
    for (const c of await Promise.all([clone(), clone(), clone()])) {
      await sound(c);
      ok(await has(c.dir, tip), "main's tip");
      ok(await has(c.dir, gone), "the other branch");
    }
    const c = await streamed();
    ok((await has(c.dir, tip)) && (await has(c.dir, gone)));
    const missing = await coverBuilt();
    ok(missing === undefined, "a cover was built:\n" + (missing ?? ""));
    for (const again of await Promise.all([clone(), clone(), clone()])) {
      await sound(again);
      ok(whole(again), "streamed: " + again.paths.join(","));
    }
  });

  void it("streams a fast-forward beside the covers", async () => {
    writeFileSync(join(work, "next.bin"), randomBytes(FILE_BYTES));
    await git(work, "add", "next.bin");
    await git(work, "commit", "-q", "-m", "Next");
    const next = await git(work, "rev-parse", "HEAD");
    await git(work, "push", "-q", "origin", "main");
    const c = await clone();
    await sound(c);
    ok(await has(c.dir, next));
    ok(whole(c), "streamed: " + c.paths.join(","));
  });

  // It may still carry what the branch held: its kept tip's commits may be read by id by any reader
  // until they go (docs/using/access.md, "What a reader can be sent"), so a stored pack or a
  // cover is streamed as it is. What no reader may have, a refused push's, is kept-removed.test.ts's.
  void it("serves clones whole after a branch is forced back", async () => {
    await git(work, "push", "-q", "-f", "origin", "main:refs/heads/beside");
    await sound(await clone());
    await sound(await streamed());
  });

  // githost#776: saved work is only for people who can write here.
  void it("leaves saved work out of a stranger's clone and a fork's, and gives it to its writers", async () => {
    const api = async (
      method: string,
      path: string,
      body: unknown,
    ): Promise<string> => {
      const res = await fetch(`${base}/api/v3${path}`, {
        method,
        headers: {
          Authorization: "Bearer " + ada,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
      return text;
    };
    // Only an agent saves work: hers, which may write here.
    const agent = `${OWNER}/scout`;
    const made: unknown = JSON.parse(
      await api("POST", "/user/agents", { name: "scout" }),
    );
    const token = String(Reflect.get(Object(made), "token"));
    await api(
      "PUT",
      `/repos/${REPO}/collaborators/${encodeURIComponent(agent)}`,
      { permission: "push" },
    );
    await git(work, "checkout", "-q", "-b", "unpushed", "main");
    const bytes = randomBytes(FILE_BYTES);
    writeFileSync(join(work, "saved.bin"), bytes);
    await git(work, "add", "saved.bin");
    await git(work, "commit", "-q", "-m", "Unpushed");
    const saved = await git(work, "rev-parse", "HEAD");
    const blob = await git(work, "rev-parse", "HEAD:saved.bin");
    await git(
      work,
      "push",
      "-q",
      gitUrl().replace(ada, token),
      `HEAD:refs/heads/ended/${agent}/20261221T000000Z`,
    );
    await git(work, "checkout", "-q", "main");
    const main = await git(work, "rev-parse", "HEAD");
    const without = async (c: Cloned): Promise<void> => {
      ok(await has(c.dir, main), "main's tip");
      ok(!(await has(c.dir, saved)), "the saved commit, by " + c.paths.join());
      ok(!(await has(c.dir, blob)), "a file only it has");
    };
    const stranger = `${base}/${REPO}.git`;
    await streamed(stranger, without);
    // git signs in only when it's challenged: a read that names saved work is, and a clone signed in
    // from the start has it.
    const signedIn = Buffer.from("x:" + ada).toString("base64");
    const own = await clone(stranger, [
      "-c",
      "http.extraHeader=Authorization: Basic " + signedIn,
    ]);
    await sound(own);
    ok(await has(own.dir, saved), "a writer's clone has it");
    const named = `refs/heads/ended/${agent}/20261221T000000Z`;
    const plain = await clone();
    await without(plain);
    await rejects(git(plain.dir, "fetch", "-q", stranger, named));
    await git(plain.dir, "fetch", "-q", gitUrl(), named);
    ok(await has(plain.dir, saved), "a writer has it by name");
    // And once more, now a writer's clone has asked for whatever cover it would.
    await streamed(stranger, without);

    await api("POST", `/repos/${REPO}/forks`, { name: "big-fork" });
    const fork = gitUrl().replace("/big.git", "/big-fork.git");
    const until = Date.now() + SETTLE_MS;
    while (
      !(await git(work, "ls-remote", fork)).includes("refs/heads/beside")
    ) {
      ok(Date.now() < until, "the fork's refs were copied");
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    await streamed(fork, without);

    // Files, a tree and a commit made through the API that the save has too, on a branch by the API: a
    // clone is whole, though nothing pushed them where a clone is given them.
    const oidOf = async (path: string, body: unknown): Promise<string> =>
      String(
        Reflect.get(
          Object(JSON.parse(await api("POST", path, body)) as unknown),
          "sha",
        ),
      );
    const again = await oidOf(`/repos/${REPO}/git/blobs`, {
      content: bytes.toString("base64"),
      encoding: "base64",
    });
    strictEqual(again, blob);
    const tree = await oidOf(`/repos/${REPO}/git/trees`, {
      base_tree: await git(work, "rev-parse", main + "^{tree}"),
      tree: [{ path: "saved.bin", mode: "100644", type: "blob", sha: blob }],
    });
    strictEqual(tree, await git(work, "rev-parse", saved + "^{tree}"));
    const commit = await oidOf(`/repos/${REPO}/git/commits`, {
      message: "Made by the API",
      tree,
      parents: [main],
    });
    await api("POST", `/repos/${REPO}/git/refs`, {
      ref: "refs/heads/by-api",
      sha: commit,
    });
    const holdsBranch = async (c: Cloned): Promise<void> => {
      ok(await has(c.dir, commit), "the branch made by the API");
      ok(!(await has(c.dir, saved)), "the saved commit, by " + c.paths.join());
    };
    const first = await clone(stranger);
    await sound(first);
    await holdsBranch(first);
    await streamed(stranger, holdsBranch);

    // A branch at the save's own commit shows it to everybody.
    await api("POST", `/repos/${REPO}/git/refs`, {
      ref: "refs/heads/shown",
      sha: saved,
    });
    const shows = async (c: Cloned): Promise<void> => {
      ok(await has(c.dir, saved), "the save, now a branch's");
    };
    const shown = await clone(stranger);
    await sound(shown);
    await shows(shown);

    // Work goes on from there at once: git sends only the new commit, since it's told the save's is here.
    const pushedOn = async (
      c: Cloned,
      branch: string,
      file: string,
    ): Promise<string> => {
      await git(c.dir, "checkout", "-q", branch);
      writeFileSync(join(c.dir, file), "went on\n");
      await git(c.dir, "add", file);
      await git(c.dir, "commit", "-q", "-m", "Went on");
      await git(c.dir, "push", "-q", gitUrl(), `HEAD:refs/heads/${branch}`);
      return git(c.dir, "rev-parse", "HEAD");
    };
    const on = await pushedOn(shown, "shown", "more.txt");
    const after = await clone(stranger);
    await sound(after);
    ok(await has(after.dir, on), "what was pushed on it");
    await streamed(stranger, shows);

    // And from a merge of saved work: main then has files only the save's pack holds.
    await git(work, "checkout", "-q", "-b", "unpushed-too", "main");
    mkdirSync(join(work, "both"));
    writeFileSync(join(work, "both", "kept.bin"), randomBytes(FILE_BYTES));
    writeFileSync(join(work, "both", "changed.txt"), "saved\n");
    await git(work, "add", "both");
    await git(work, "commit", "-q", "-m", "Unpushed too");
    const second = `ended/${agent}/20261221T010000Z`;
    await git(
      work,
      "push",
      "-q",
      gitUrl().replace(ada, token),
      `HEAD:refs/heads/${second}`,
    );
    await git(work, "checkout", "-q", "main");
    const opened: unknown = JSON.parse(
      await api("POST", `/repos/${REPO}/pulls`, {
        title: "Land what was saved",
        head: second,
        base: "main",
      }),
    );
    const number = String(Reflect.get(Object(opened), "number"));
    await api("PUT", `/repos/${REPO}/pulls/${number}/merge`, {});
    const merged = await clone(stranger);
    await sound(merged);
    const landed = await pushedOn(merged, "main", join("both", "changed.txt"));
    const holdsLanded = async (c: Cloned): Promise<void> => {
      ok(await has(c.dir, landed), "main as it is now");
      ok(await has(c.dir, `${landed}:both/kept.bin`), "a file from the save");
    };
    const last = await clone(stranger);
    await sound(last);
    await holdsLanded(last);
    await streamed(stranger, holdsLanded);
  });

  void it("keeps every request within its route's subrequests", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
