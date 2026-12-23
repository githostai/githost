// Mods in the rows round (rows-world.ts): a repository of their own whose .githost/mods/rules.ts has one
// hook for each kind of thing a mod does, so each route and queued message of theirs is measured, and
// the rest of the round stays a repository without any. Its actions come in pairs where that's the
// question: an event no hook hears, or a push none of their paths cover, beside one a hook runs on.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Action, Agent } from "./rows-world.ts";
import { field } from "./rows.ts";

/** What the actions need of the world. */
export interface ModsWorld {
  readonly writer: Agent;
  readonly reader: Agent;
  /** An empty folder for the writer's clone. */
  readonly dir: string;
  /** Makes a repository both may write to: its URL. */
  readonly makeRepo: (name: string) => Promise<string>;
  readonly git: (cwd: string, ...args: string[]) => Promise<string>;
  readonly rest: (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ) => Promise<unknown>;
}

/** How long a schedule due within two minutes is waited for. */
const WAIT_MS = 240_000;

/** One hook for each kind of use; the schedule is due each hour at `minute`. */
const register = (reader: string, minute: string): string => `
export function register(on) {
  on("pre-receive", { paths: ["docs/**"], content: true }, function titled($, e, next) {
    const bad = e.changes.find((c) => c.new !== undefined && !c.new.startsWith("# "));
    return bad === undefined ? next(e) : { refuse: bad.path + ": start with a title" };
  });
  on("push", { ref: "refs/heads/main", paths: ["docs/**"], work: true }, function docs($, e) {
    $.log(e.changes.length + " changed, " + e.work.length + " others on them");
  });
  on("pull_request.labeled", {}, function tell($, e) {
    $.comment({ pull: e.pull_request.number }, "Labeled " + e.label.name + ".");
    $.notify("${reader}", e.sender.login + " labeled #" + e.pull_request.number);
  });
  on("pull_request.edited", { start: "${reader}" }, function begin($, e) {
    $.start({ message: "Look at #" + e.pull_request.number });
  });
  on("issues.opened", {}, function ask($, e) {
    $.comment({ issue: e.issue.number }, "What are the steps?");
  });
  on("schedule", { every: "hour", at: ":${minute}" }, function hourly($) {
    $.log("on time");
  });
}
`;

export async function modsActions(w: ModsWorld): Promise<readonly Action[]> {
  const { writer, git, rest } = w;
  const url = await w.makeRepo("mods");
  const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
  const api = `/api/v3/repos/${repo}`;
  const work = join(w.dir, "mods");
  await git(
    w.dir,
    "clone",
    "-q",
    url.replace("://", `://${writer.name}:${writer.token}@`),
    work,
  );
  let n = 0;
  const push = async (
    files: Readonly<Record<string, string>>,
    branch = "main",
  ): Promise<void> => {
    n++;
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "-m", `change ${String(n)}`);
    await git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  };
  await push({ "README.md": "# mods\n" });
  await git(work, "checkout", "-q", "-b", "topic");
  await push({ "docs/topic.md": "# Topic\n" }, "topic");
  await git(work, "checkout", "-q", "-B", "main", "origin/main");
  const pull = String(
    field(
      await rest("POST", `${api}/pulls`, writer.token, {
        title: "A topic",
        head: "topic",
        base: "main",
      }),
      "number",
    ),
  );
  // Opened before there are hooks, so none answers it: the comments no hook hears go here, and not on the
  // pull request, whose edit reads its comments.
  const quiet = String(
    field(
      await rest("POST", `${api}/issues`, writer.token, { title: "Quiet" }),
      "number",
    ),
  );
  /** Whether `has` a run's hook has run. */
  const ran = async (hook: string): Promise<boolean> => {
    const runs = field(
      await rest("GET", `${api}/push-hooks?per_page=100`, writer.token),
      "runs",
    );
    return Array.isArray(runs) && runs.some((r) => field(r, "hook") === hook);
  };
  const due = new Date(Date.now() + 2 * 60_000).getUTCMinutes();
  await push({
    ".githost/mods/rules.ts": register(
      `acceptance-agents/${w.reader.name}`,
      String(due).padStart(2, "0"),
    ),
  });
  /** The default branch has moved by a commit of githost's: pulled before the next push. */
  const pushNext = async (path: string, text: string): Promise<void> => {
    for (let tries = 1; ; tries++)
      try {
        await git(work, "fetch", "-q", "origin", "main");
        await git(work, "reset", "-q", "--hard", "FETCH_HEAD");
        return await push({ [path]: text });
      } catch (e) {
        // main moved in between: fetched again, and pushed again.
        if (tries === 4) throw e;
      }
  };
  let scheduled = false;
  const plain = new URL(await w.makeRepo("no-mods")).pathname
    .replace(/^\//, "")
    .replace(/\.git$/, "");
  const bare = `/api/v3/repos/${plain}`;
  const issue = String(
    field(
      await rest("POST", `${bare}/issues`, writer.token, { title: "A topic" }),
      "number",
    ),
  );
  return [
    {
      name: "mods: a comment where there are none",
      act: () =>
        rest("POST", `${bare}/issues/${issue}/comments`, writer.token, {
          body: "Noted.",
        }),
    },
    {
      name: "mods: a comment no hook hears",
      act: () =>
        rest("POST", `${api}/issues/${quiet}/comments`, writer.token, {
          body: "Noted.",
        }),
    },
    {
      name: "mods: git push, no hook's paths",
      act: () => pushNext(`f${String(n)}.txt`, `change ${String(n)}\n`),
    },
    {
      name: "mods: git push, judged by one hook and heard by another",
      act: () => pushNext(`docs/f${String(n)}.md`, `# Change ${String(n)}\n`),
    },
    {
      name: "mods: a label, and a hook comments and tells an agent",
      // Taken off again, so the pull request has as many labels to read each time.
      act: async () => {
        const labels = `${api}/issues/${pull}/labels`;
        await rest("POST", labels, writer.token, { labels: ["ready"] });
        await rest("DELETE", `${labels}/ready`, writer.token);
      },
    },
    {
      name: "mods: a title edited, and a hook asks for a start",
      act: () =>
        rest("PATCH", `${api}/pulls/${pull}`, writer.token, {
          title: `A topic, ${String(n++)}`,
        }),
    },
    {
      name: "mods: an issue opened, and a hook comments on its file",
      act: () =>
        rest("POST", `${api}/issues`, writer.token, {
          title: `It stops, ${String(n++)}`,
        }),
    },
    {
      name: "mods: the hooks and their runs",
      act: () => rest("GET", `${api}/push-hooks`, writer.token),
    },
    {
      name: "mods: the hooks tried on the newest issue, with nothing done",
      act: () =>
        rest("POST", `${api}/mods/try`, writer.token, {
          on: { event: "issues.opened" },
        }),
    },
    {
      name: "mods: the hooks tried on the past month's next few events",
      act: () =>
        rest("POST", `${api}/mods/try`, writer.token, {
          on: { past: { days: 30 } },
        }),
    },
    {
      name: "mods: a schedule's run (once, when it's due)",
      act: async () => {
        const end = Date.now() + WAIT_MS;
        while (!scheduled) {
          scheduled = await ran("rules/hourly");
          if (!scheduled && Date.now() > end)
            throw new Error("the hourly hook never ran");
          if (!scheduled) await sleep(5_000);
        }
      },
    },
  ];
}
