// Whether an ended agent's save sends the files its commits keep in Git LFS to a deployed githost's own storage, before
// the commits (githost#975). Tests have no keys for R2, so there the files pass through githost: only a deployed one signs
// an address. Two versions of a file are committed with the real git-lfs and never pushed, and a third file isn't
// committed. A new clone has to get all three.
//
//   cargo build -p githostd --example save
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-save-large.ts
//
// It opens no page beside where live.ts starts. The agent it makes, whose save it is, is never started. The private
// repository is deleted and the agent retired at the end. It needs git and git-lfs.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveWalk } from "./live.ts";

export const minutes = 10;

const SAVE = join(import.meta.dirname, "../target/debug/examples/save");

function field(body: unknown, key: string): string {
  const v: unknown = Reflect.get(Object(body), key);
  if (typeof v === "string" || typeof v === "number") return String(v);
  throw new Error("no " + key);
}

const sha = (file: Buffer): string =>
  createHash("sha256").update(file).digest("hex");

export default async function walk({
  api,
  base,
  check,
  step,
}: LiveWalk): Promise<void> {
  const name = "walk-975-" + randomBytes(3).toString("hex");
  const login = field((await api("GET", "/user")).body, "login");
  const repo = `${login}/${name}`;
  const folder = await mkdtemp(join(tmpdir(), "save-walk-"));
  // Only an agent may add a branch under ended/, so the save is one's own. It's never started.
  const agent = `${login}/${name}`;
  let token: string | undefined;

  /** A program's output, or a failure in words of ours: its own could quote an address with a credential. */
  const run = (
    program: string,
    args: readonly string[],
    at: string,
  ): Promise<string> =>
    new Promise((done, failed) => {
      execFile(
        program,
        [...args],
        {
          cwd: at,
          maxBuffer: 1 << 26,
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: join(folder, "gitconfig"),
            GIT_TERMINAL_PROMPT: "0",
            SAVE_LOGIN: agent,
            SAVE_TOKEN: token ?? "",
          },
        },
        (error, out) => {
          if (error === null) done(out.trim());
          else failed(new Error(`${program} ${args[0] ?? ""} failed`));
        },
      );
    });

  try {
    step("makes a private repository, and an agent that may write there");
    const made = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("the repository is made", made.status === 201, made.status);
    const t = await api("POST", "/user/agents", {
      name,
      repositories: [repo],
      role: "write",
      budget_usd: 1,
    });
    check("the agent is made", t.status === 201, t.status);
    token = field(t.body, "token");
    const from = Date.now();
    let reads = false;
    while (!reads && Date.now() - from < 60_000) {
      const r = await fetch(`${base}/api/v3/repos/${repo}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      reads = r.ok;
      if (!reads) await new Promise((done) => setTimeout(done, 1_000));
    }
    check("the agent reaches the repository", reads);
    await writeFile(
      join(folder, "gitconfig"),
      `[user]
	name = Walk
	email = walk@example.invalid
[credential]
	helper = "!f() { echo username=$SAVE_LOGIN; echo password=$SAVE_TOKEN; }; f"
[filter "lfs"]
	clean = git-lfs clean -- %f
	smudge = git-lfs smudge -- %f
	process = git-lfs filter-process
	required = true
`,
    );

    step("asks where a large file would go");
    const probe = randomBytes(1000);
    const asked = await fetch(`${base}/${repo}.git/info/lfs/objects/batch`, {
      method: "POST",
      headers: {
        authorization:
          "Basic " + Buffer.from(`${agent}:${token}`).toString("base64"),
        "content-type": "application/vnd.git-lfs+json",
      },
      body: JSON.stringify({
        operation: "upload",
        objects: [{ oid: sha(probe), size: probe.length }],
      }),
    });
    const said = JSON.stringify(await asked.json());
    const href = /"upload":\{"href":"([^"]+)"/.exec(said)?.[1];
    const host = href === undefined ? "nowhere" : new URL(href).hostname;
    check(
      "it's an address in storage, not githost's own",
      host.endsWith(".r2.cloudflarestorage.com"),
      host.replace(/^[^.]+/, "…"),
    );

    step("commits two versions with git-lfs, and pushes neither");
    const work = join(folder, "work");
    await run("git", ["clone", "-q", `${base}/${repo}.git`, "work"], folder);
    // The first is past 8 MiB, which is sent alone, and the others side by side (lfs_send.rs, ALONE).
    const versions = [randomBytes(9_000_000), randomBytes(200_000)] as const;
    const uncommitted = randomBytes(50_000);
    await writeFile(
      join(work, ".gitattributes"),
      "*.png filter=lfs diff=lfs merge=lfs -text\n",
    );
    for (const [n, holds] of versions.entries()) {
      await writeFile(join(work, "a.png"), holds);
      await run("git", ["add", "-A"], work);
      await run("git", ["commit", "-qm", `version ${String(n + 1)}`], work);
    }
    await writeFile(join(work, "new.png"), uncommitted);
    check(
      "git has a pointer to it",
      (await run("git", ["show", "HEAD:a.png"], work)).startsWith("version "),
    );

    step("saves the clone as an agent's end does");
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
    const branch = `${agent}/${stamp}`;
    const out: unknown = JSON.parse(
      await run(SAVE, [base, agent, folder, work, branch], folder),
    );
    check("it's kept", field(out, "result") === "kept", out);
    // Its own name: a clone that isn't the folder's root adds the clone's name to the branch.
    const saved = field(out, "ref").replace(/^refs\/heads\//, "");

    step("fetches it all with a new clone");
    const clone = join(folder, "clone");
    await run(
      "git",
      ["clone", "-q", "-b", saved, `${base}/${repo}.git`, "clone"],
      folder,
    );
    const at = (path: string): Promise<Buffer> => readFile(join(clone, path));
    check(
      "the newest version is there",
      (await at("a.png")).equals(versions[1]),
    );
    check(
      "so is the file that wasn't committed",
      (await at("new.png")).equals(uncommitted),
    );
    const first = await run(
      "git",
      ["log", "--all", "--format=%H", "--grep=^version 1$"],
      clone,
    );
    await run("git", ["checkout", "-q", first], clone);
    check("and the first version", (await at("a.png")).equals(versions[0]));
  } finally {
    step("deletes what it made");
    const gone = await api("DELETE", `/repos/${repo}`);
    check("the repository is deleted", gone.status === 204, gone.status);
    if (token !== undefined) {
      const ended = await api(
        "POST",
        `/users/${encodeURIComponent(agent)}/retire`,
        {},
      );
      check("the agent is retired", ended.status < 300, ended.status);
    }
    await rm(folder, { recursive: true, force: true });
  }
}
