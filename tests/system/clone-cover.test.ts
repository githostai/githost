// Full clones the stored packs can't stream, on the whole system with the real engine. A history of
// many pushes, rewritten by a force push, with a pack holding duplicates: no clone of it streams from
// the packs as they are, so the engine builds covers (cover-ops.ts), and clones stream those. Clones
// made while the covers are built, and after, are whole; a fast-forward is served as the covers and
// the pack since; and a clone made after a branch was forced away has nothing only it held.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  function clone(): Promise<Cloned> {
    const dir = mkdtempSync(join(tmp, "clone-"));
    return new Promise((resolve) => {
      const child = spawn(
        "git",
        ["clone", "--progress", "--no-checkout", gitUrl(), dir],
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

  /** Clones until one streams stored packs alone, each checked whole. → that one. */
  async function streamed(): Promise<Cloned> {
    const until = Date.now() + SETTLE_MS;
    for (;;) {
      const c = await clone();
      await sound(c);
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

  void it("keeps every request within its route's subrequests", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
