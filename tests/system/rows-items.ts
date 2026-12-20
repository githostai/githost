// What people and agents do most on an issue or a pull request, in the rows round (rows-world.ts): each
// act alone, on a repository of its own, so what one writes shows by itself and the rest of the round's
// history isn't in it. An act that would leave more behind each time (a label, a blocker) is undone in
// the same use.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Action, Agent } from "./rows-world.ts";
import { field } from "./rows.ts";

/** What the actions need of the world. */
export interface ItemsWorld {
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
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
}

/** Branches to open pull requests from, one a use: a round each, and a run of rows-actions.ts. */
const BRANCHES = 16;

export async function itemActions(w: ItemsWorld): Promise<readonly Action[]> {
  const { writer, reader, git, rest, tool } = w;
  const url = await w.makeRepo("items");
  const repo = new URL(url).pathname.replace(/^\//, "").replace(/\.git$/, "");
  const api = `/api/v3/repos/${repo}`;
  const work = join(w.dir, "items");
  await git(
    w.dir,
    "clone",
    "-q",
    url.replace("://", `://${writer.name}:${writer.token}@`),
    work,
  );
  writeFileSync(join(work, "README.md"), "# items\n");
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", "start");
  await git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  const start = (await git(work, "rev-parse", "HEAD")).trim();
  // Each branch changes a file of its own, so no pull request overlaps another.
  const refs: string[] = [];
  for (let i = 0; i <= BRANCHES; i++) {
    await git(work, "checkout", "-q", "--detach", start);
    writeFileSync(join(work, `f${String(i)}.txt`), "one\ntwo\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "-m", `branch ${String(i)}`);
    const oid = (await git(work, "rev-parse", "HEAD")).trim();
    refs.push(`${oid}:refs/heads/b${String(i)}`);
  }
  await git(work, "push", "-q", "origin", ...refs);

  let n = 0;
  const numberOf = (made: unknown): string => String(field(made, "number"));
  const openIssue = async (title: string): Promise<string> =>
    numberOf(
      await rest("POST", `${api}/issues`, writer.token, { title, body: "x" }),
    );
  const openPull = (branch: number): Promise<unknown> =>
    rest("POST", `${api}/pulls`, writer.token, {
      title: `Change ${String(branch)}`,
      body: "x",
      head: `b${String(branch)}`,
      base: "main",
    });
  const issue = await openIssue("An issue");
  const blocker = await openIssue("What blocks it");
  const list = await openIssue("A list");
  const comment = String(
    field(
      await rest("POST", `${api}/issues/${issue}/comments`, writer.token, {
        body: "Noted.",
      }),
      "id",
    ),
  );
  const pull = numberOf(await openPull(0));
  const lineComment = (): Promise<unknown> =>
    rest("POST", `${api}/pulls/${pull}/comments`, reader.token, {
      body: "Why two?",
      path: "f0.txt",
      line: 2,
      side: "RIGHT",
      commit_id: refs[0]?.split(":")[0],
    });
  const thread = String(field(await lineComment(), "thread_id"));
  let branch = 0;

  return [
    {
      name: "items: an issue opened",
      act: () => openIssue(`Another, ${String(n++)}`),
    },
    {
      name: "items: an issue's title edited",
      act: () =>
        rest("PATCH", `${api}/issues/${issue}`, writer.token, {
          title: `An issue, ${String(n++)}`,
        }),
    },
    {
      name: "items: an issue closed, then reopened",
      act: async () => {
        for (const state of ["closed", "open"])
          await rest("PATCH", `${api}/issues/${issue}`, writer.token, {
            state,
          });
      },
    },
    {
      name: "items: a comment on an issue",
      act: () =>
        rest("POST", `${api}/issues/${issue}/comments`, reader.token, {
          body: "Noted.",
        }),
    },
    {
      name: "items: a comment edited",
      act: () =>
        rest("PATCH", `${api}/issues/comments/${comment}`, writer.token, {
          body: `Noted, ${String(n++)}.`,
        }),
    },
    {
      name: "items: a comment made, then deleted",
      act: async () => {
        const made = await rest(
          "POST",
          `${api}/issues/${issue}/comments`,
          writer.token,
          { body: "Never mind." },
        );
        await rest(
          "DELETE",
          `${api}/issues/comments/${String(field(made, "id"))}`,
          writer.token,
        );
      },
    },
    {
      name: "items: a label put on, then taken off",
      act: async () => {
        const labels = `${api}/issues/${issue}/labels`;
        await rest("POST", labels, writer.token, { labels: ["ready"] });
        await rest("DELETE", `${labels}/ready`, writer.token);
      },
    },
    {
      name: "items: an issue blocked by another, then not",
      act: async () => {
        const by = [Number(blocker)];
        const it = { repo, number: Number(issue) };
        await tool(writer, "update_issue", { ...it, add_blocked_by: by });
        await tool(writer, "update_issue", { ...it, remove_blocked_by: by });
      },
    },
    {
      name: "items: a checklist's item made an issue",
      act: async () => {
        const item = `step ${String(n++)}`;
        await rest("PATCH", `${api}/issues/${list}`, writer.token, {
          body: `- [ ] ${item}`,
        });
        await tool(writer, "promote", { repo, number: Number(list), item });
      },
    },
    {
      name: "items: a pull request opened",
      act: () => {
        branch++;
        if (branch > BRANCHES)
          throw new Error("no branch left to open a pull request from");
        return openPull(branch);
      },
    },
    {
      name: "items: a pull request's title edited",
      act: () =>
        rest("PATCH", `${api}/pulls/${pull}`, writer.token, {
          title: `Change, ${String(n++)}`,
        }),
    },
    { name: "items: a comment on a pull request's line", act: lineComment },
    {
      name: "items: a pull request reviewed",
      act: () =>
        rest("POST", `${api}/pulls/${pull}/reviews`, reader.token, {
          event: "APPROVE",
          body: "Good.",
        }),
    },
    {
      name: "items: a thread resolved, then not",
      act: async () => {
        const at = `${api}/pulls/${pull}/threads/${thread}/resolution`;
        await rest("PUT", at, writer.token);
        await rest("DELETE", at, writer.token);
      },
    },
  ];
}
