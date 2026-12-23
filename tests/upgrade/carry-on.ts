// An instance used on after its upgrade (run.ts): a push, a pull request opened and merged, a workflow
// run, an issue and its answers, an agent made and revoked, all on what the older version's seed left
// (tests/upgrade/seed.ts). A store whose tables changed wrongly may read well and fail on its next write.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "./seed.ts";
import { MODDED } from "./seed-more.ts";

/** How long the workflow's run may take. */
const RUN_MS = 300_000;

/** What didn't work, in a line each. A write that's refused is named, and the rest still tried. */
export async function carryOn({
  base,
  manifest,
  work,
  partway,
}: {
  readonly base: string;
  readonly manifest: Manifest;
  readonly work: string;
  /** Some objects are the older version's: a push there may be held until the deploy is over. */
  readonly partway: boolean;
}): Promise<string[]> {
  const problems: string[] = [];
  const token = (name: string): string => {
    const p = manifest.principals[name];
    if (p === undefined) throw new Error(`manifest: no principal ${name}`);
    return p.token;
  };
  const [ada, hal] = [token("ada"), token("hal")];
  const v3 = (name: string): string => {
    const r = manifest.repos[name];
    if (r === undefined) throw new Error(`manifest: no repository ${name}`);
    return r.v3;
  };
  const [upa, svc] = [v3("upa"), v3("svc")];
  const call = async (
    who: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${who}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(
        `${method} ${path} -> ${String(r.status)} ${text.slice(0, 300)}`,
      );
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const field = (o: unknown, ...keys: string[]): unknown =>
    keys.reduce<unknown>((v, k) => Reflect.get(Object(v), k), o);
  const step = async (what: string, does: () => Promise<void>) => {
    try {
      await does();
    } catch (e) {
      problems.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const same = (what: string, got: unknown, want: unknown): void => {
    if (got !== want)
      throw new Error(`${what} is ${String(got)}, not ${String(want)}`);
  };

  await step("a push, and a pull request of it merged", async () => {
    const dir = join(work, "svc");
    mkdirSync(work, { recursive: true });
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    const url = new URL(`${base}/${manifest.repos["svc"]?.git ?? ""}.git`);
    url.username = "x-access-token";
    url.password = hal;
    execFileSync("git", ["clone", "-q", url.href, dir], { stdio: "pipe" });
    git("checkout", "-q", "-b", "after-upgrade");
    writeFileSync(join(dir, "after.txt"), "written after the upgrade\n");
    git("add", "after.txt");
    git(
      ...["-c", "user.name=hal", "-c", "user.email=hal@example.com"],
      ...["commit", "-qm", "After the upgrade"],
    );
    git("push", "-q", "origin", "after-upgrade");
    const pull = await call(hal, "POST", `${svc}/pulls`, {
      title: "After the upgrade",
      head: "after-upgrade",
      base: "main",
      body: "",
    });
    const number = String(field(pull, "number"));
    await call(hal, "PUT", `${svc}/pulls/${number}/merge`, {
      merge_method: "squash",
    });
    same(
      "merged",
      field(await call(hal, "GET", `${svc}/pulls/${number}`), "merged"),
      true,
    );
    git("fetch", "-q", "origin", "main");
    same(
      "the file on main",
      git("show", "origin/main:after.txt"),
      "written after the upgrade",
    );
  });

  // The agent the older version made: what it may do is agreed between its own Account, its home Tenant, its
  // Inbox and the repository.
  const its = token("hal/bot-b");
  const { docs } = manifest.issues?.["upa"] ?? {};
  const { full = "", git: path = "" } = manifest.repos["upa"] ?? {};
  for (const [name, args] of [
    ["whoami", {}],
    ["issue", { repo: full, number: docs }],
    ["comment", { repo: full, number: docs, markdown: "On it." }],
  ] as const)
    await step(`an older agent calls ${name}`, async () => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${its}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await r.text();
      if (
        !r.ok ||
        !text.includes('"result"') ||
        text.includes('"isError":true')
      )
        throw new Error(`${String(r.status)} ${text.slice(0, 300)}`);
    });
  await step("an older agent pushes a branch", async () => {
    const dir = join(work, "upa");
    mkdirSync(work, { recursive: true });
    const url = new URL(`${base}/${path}.git`);
    url.username = "x-access-token";
    url.password = its;
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: work, stdio: "pipe" });
    };
    git("clone", "-q", url.href, dir);
    git("-C", dir, "push", "-q", "origin", "HEAD:refs/heads/by-an-older-agent");
    same(
      "its branch",
      field(
        await call(its, "GET", `${upa}/branches/by-an-older-agent`),
        "name",
      ),
      "by-an-older-agent",
    );
  });

  // Nothing goes in unasked, whichever version the repository's object is.
  await step("a repository's mod is asked about each push", async () => {
    const dir = join(work, "modded");
    mkdirSync(work, { recursive: true });
    const url = new URL(`${base}/${MODDED}.git`);
    url.username = "x-access-token";
    url.password = hal;
    execFileSync("git", ["clone", "-q", url.href, dir], { stdio: "pipe" });
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    const pushed = (folder: string): string => {
      git("checkout", "-q", "-B", folder, "origin/main");
      mkdirSync(join(dir, folder), { recursive: true });
      writeFileSync(join(dir, folder, "after.txt"), "after the upgrade\n");
      git("add", folder);
      git(
        ...["-c", "user.name=hal", "-c", "user.email=hal@example.com"],
        ...["commit", "-qm", `Change ${folder}`],
      );
      const { status, stderr } = git("push", "origin", folder);
      if (status === 0) return "in";
      if (stderr.includes("kept/ stays as it is")) return "refused";
      if (partway && stderr.includes("push again in a few minutes"))
        return "held";
      return stderr.slice(0, 600);
    };
    const [kept, free] = [pushed("kept"), pushed("free")];
    // Held or asked: both the same, since one object answers for both.
    same(
      "the two pushes",
      `${kept}, ${free}`,
      kept === "held" ? "held, held" : "refused, in",
    );
    // A write that isn't a push is judged by the object itself.
    const at = `/api/v3/repos/${MODDED}/contents`;
    const file = {
      message: "Written after the upgrade",
      content: Buffer.from("after the upgrade\n").toString("base64"),
      branch: "main",
    };
    await call(hal, "PUT", `${at}/written.txt`, file);
    const refused = await call(hal, "PUT", `${at}/kept/written.txt`, file).then(
      () => "written",
      (e: unknown) => String(e),
    );
    if (!refused.includes("kept/ stays as it is"))
      throw new Error(`a file in kept/: ${refused}`);
  });

  await step("an issue opened, labeled, answered and closed", async () => {
    const [milestone] = manifest.milestones?.["upa"] ?? [];
    const made = await call(ada, "POST", `${upa}/issues`, {
      title: "Written after the upgrade",
      labels: ["bug"],
      milestone,
    });
    const at = `${upa}/issues/${String(field(made, "number"))}`;
    await call(hal, "POST", `${at}/comments`, { body: "Seen." });
    await call(ada, "PATCH", at, { state: "closed" });
    const now = await call(ada, "GET", at);
    same("state", field(now, "state"), "closed");
    same("comments", field(now, "comments"), 1);
  });

  await step("an older issue answered and reopened", async () => {
    const { closed } = manifest.issues?.["upa"] ?? {};
    const at = `${upa}/issues/${String(closed)}`;
    const before = Number(field(await call(ada, "GET", at), "comments"));
    await call(hal, "POST", `${at}/comments`, { body: "Now, then." });
    await call(ada, "PATCH", at, { state: "open" });
    const now = await call(ada, "GET", at);
    same("state", field(now, "state"), "open");
    same("comments", field(now, "comments"), before + 1);
  });

  await step("a workflow run", async () => {
    const runs = `${upa}/actions/runs?event=workflow_dispatch`;
    const count = async (): Promise<number> =>
      Number(field(await call(ada, "GET", runs), "total_count"));
    const before = await count();
    await call(ada, "POST", `${upa}/actions/workflows/ci.yml/dispatches`, {
      ref: "main",
    });
    const until = Date.now() + RUN_MS;
    for (;;) {
      const all = await call(ada, "GET", runs);
      const newest = field(all, "workflow_runs", "0");
      if (
        Number(field(all, "total_count")) > before &&
        field(newest, "status") === "completed"
      ) {
        same("its conclusion", field(newest, "conclusion"), "success");
        return;
      }
      if (Date.now() > until)
        throw new Error(
          `not finished: ${JSON.stringify(newest).slice(0, 300)}`,
        );
      await new Promise((r) => setTimeout(r, 1000));
    }
  });

  await step("an agent made, used and revoked", async () => {
    const agent = await call(hal, "POST", "/api/v3/user/agents", {
      name: "after-upgrade",
    });
    const its = String(field(agent, "token"));
    same(
      "its login",
      field(await call(its, "GET", "/api/v3/user"), "login"),
      "hal/after-upgrade",
    );
    await call(hal, "POST", "/api/v3/agents/hal/after-upgrade/revoke");
    const refused = await fetch(`${base}/api/v3/user`, {
      headers: { authorization: `Bearer ${its}` },
    });
    same("its token, once revoked, is answered", refused.status, 401);
  });
  return problems;
}
