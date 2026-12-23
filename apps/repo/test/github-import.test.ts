// A GitHub repository's issues copied here (github-import, githost#605), against a stand-in for GitHub's API:
// numbers, authors and times as they were there, nobody told, and a copy that waits, stops, runs a page twice
// or goes on without bringing anything twice.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import * as GithubImportActor from "../src/github-import/github-import-actor.ts";
import * as GithubImportOps from "../src/github-import/github-import-ops.ts";
import type * as GithubImport from "../src/github-import/github-import.ts";
import type * as GithubRead from "../src/github-import/github-read.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { acting } from "./fixtures/collab-world.ts";
import { TEST_KEYS } from "./keys.ts";
import { itemsOf, rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const TOKEN = "github_pat_example";
const act = actOf(OWNER);

let nextRepo = 9700;

/** A new repository, empty, and `fn` run in it. */
async function inNew<T>(
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  nextRepo += 1;
  const repoId = nextRepo;
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "copy" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(stub, async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

// ---- the stand-in for GitHub ----

const user = (id: number, login: string) => ({ id, login });
const HUBOT = user(2, "hubot");
const MONA = user(3, "mona");
const at = (day: number): string =>
  new Date(Date.UTC(2019, 0, day)).toISOString();
const ms = (day: number): number => Date.UTC(2019, 0, day);

const issue = (number: number, over: object = {}): object => ({
  number,
  title: "Issue " + String(number),
  body: "Words",
  user: MONA,
  state: "open",
  labels: [],
  assignees: [],
  created_at: at(number),
  updated_at: at(number),
  closed_at: null,
  ...over,
});

const comment = (id: number, on: number, over: object = {}): object => ({
  id,
  issue_url: `https://api.github.com/repos/mona/hello/issues/${String(on)}`,
  user: HUBOT,
  body: "Comment " + String(id),
  created_at: at(10),
  updated_at: at(10),
  ...over,
});

interface World {
  readonly labels: readonly object[];
  readonly milestones: readonly object[];
  readonly issues: readonly object[];
  readonly comments: readonly object[];
}

const HELLO: World = {
  labels: [
    { name: "bug", color: "D73A4A", description: "Something's wrong" },
    { name: "later", color: "ffffff", description: null },
  ],
  milestones: [
    {
      number: 4,
      title: "v1",
      state: "open",
      creator: MONA,
      created_at: at(1),
      updated_at: at(1),
    },
  ],
  issues: [
    issue(1, {
      state: "closed",
      state_reason: "not_planned",
      closed_at: at(5),
      closed_by: HUBOT,
      labels: [{ name: "bug", color: "d73a4a" }],
      milestone: { number: 4 },
      assignees: [HUBOT],
      reactions: { total_count: 2 },
    }),
    issue(2, { pull_request: {} }),
    // Its author's account is gone from GitHub. Its words name an account here.
    issue(3, { user: null, body: "cc @member and #1" }),
    issue(7),
  ],
  comments: [
    comment(101, 1, { updated_at: at(11) }),
    comment(102, 2),
    comment(103, 1, { user: null }),
    // On one GitHub deleted.
    comment(104, 6),
  ],
};

const LIST_OF: readonly (readonly [RegExp, keyof World])[] = [
  [/\/issues\/comments$/, "comments"],
  [/\/issues$/, "issues"],
  [/\/labels$/, "labels"],
  [/\/milestones$/, "milestones"],
];

interface Github {
  readonly send: GithubRead.Send;
  /** Each address asked for, with the authorization it carried. */
  readonly asked: { readonly url: string; readonly auth: string | undefined }[];
  /** Answers given in place of a page, first to last. */
  readonly instead: Response[];
}

/** GitHub with `world`, `size` items a page. */
function githubOf(world: World, size = 2): Github {
  const asked: Github["asked"] = [];
  const instead: Response[] = [];
  return {
    asked,
    instead,
    send: (address, init) => {
      asked.push({ url: address, auth: init.headers["authorization"] });
      const other = instead.shift();
      if (other !== undefined) return Promise.resolve(other);
      const url = new URL(address);
      const list = LIST_OF.find(([path]) => path.test(url.pathname))?.[1];
      if (list === undefined) throw new Error("no such list: " + address);
      if (url.searchParams.get("direction") === "desc")
        return Promise.resolve(Response.json(world[list].slice(-1)));
      const page = Number(url.searchParams.get("page") ?? "1");
      const items = world[list].slice((page - 1) * size, page * size);
      url.searchParams.set("page", String(page + 1));
      return Promise.resolve(
        Response.json(items, {
          headers:
            page * size < world[list].length
              ? { link: `<${url.href}>; rel="next"` }
              : {},
        }),
      );
    },
  };
}

// ---- driving it ----

const start = (
  context: Repo.Context,
  github: Github,
  over: { repository?: unknown; token?: unknown } = {},
) =>
  GithubImportOps.start(
    context,
    act,
    { repository: "mona/hello", token: undefined, ...over },
    github.send,
  );

/** The one step queued, taken off the queue, and when it's due; undefined when none is. */
function takeStep(
  context: Repo.Context,
):
  | { readonly message: GithubImportOps.StepMessage; readonly due: number }
  | undefined {
  const rows = context.sql
    .exec<{ payload: string; scheduled: number }>(
      "DELETE FROM actor_queue WHERE type = 'github-import/step' RETURNING payload, scheduled",
    )
    .toArray();
  expect(rows.length).toBeLessThan(2);
  const [row] = rows;
  return row === undefined
    ? undefined
    : {
        message: JSON.parse(row.payload) as GithubImportOps.StepMessage,
        due: row.scheduled,
      };
}

const step = (
  context: Repo.Context,
  message: GithubImportOps.StepMessage,
  github: Github,
): Promise<void> =>
  GithubImportOps.step(
    { context, claims: undefined, iss: undefined },
    message,
    github.send,
  );

/** One queued step run. Whether there was one. */
async function next(context: Repo.Context, github: Github): Promise<boolean> {
  const queued = takeStep(context);
  if (queued === undefined) return false;
  await step(context, queued.message, github);
  return true;
}

async function finish(context: Repo.Context, github: Github): Promise<void> {
  while (await next(context, github));
}

function viewOf(context: Repo.Context): GithubImport.View {
  const view = GithubImportOps.view(context);
  if (view === null) throw new Error("no import");
  return view;
}

const count = (context: Repo.Context, from: string): number =>
  context.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + from).one().n;

const events = (context: Repo.Context): string[] =>
  EventsSql.selectAfter(context.sql, 0, 1000).map((e) => e.type);

const get = (context: Repo.Context, number: number) =>
  IssuesSql.select(context.sql, context.entity.repoId, number);

const outsider = ({ id, login }: { id: number; login: string }) => ({
  outside: { host: "github.com", id, login },
});

/** Everything the copy wrote, to compare two of them. */
const written = (context: Repo.Context) =>
  [
    "SELECT number, title, body, author_outside, state, comments, created_at FROM issues ORDER BY number",
    "SELECT number, body, author_outside, created_at, github_id FROM issue_comments ORDER BY github_id",
    "SELECT number, kind FROM issue_numbers ORDER BY number",
    "SELECT name, color, description FROM labels ORDER BY name",
    "SELECT number, title FROM milestones ORDER BY number",
    "SELECT number, event, actor_outside, at FROM issue_events ORDER BY number",
  ].map((q) => context.sql.exec(q).toArray());

describe("copying a GitHub repository's issues", () => {
  it("keeps each number, author and time, and says what didn't come", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      expect(await start(context, github)).toMatchObject({
        repository: "mona/hello",
        state: "running",
        by: OWNER,
      });
      await finish(context, github);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        stopped: null,
        came: { labels: 2, milestones: 1, issues: 3, comments: 2 },
        missed: {
          "pull-requests": 1,
          "pull-request-comments": 1,
          "no-issue": 1,
          assignees: 1,
          reactions: 2,
        },
      });
      expect(get(context, 1)).toMatchObject({
        number: 1,
        title: "Issue 1",
        author: outsider(MONA),
        state: "closed",
        stateReason: "not_planned",
        createdAt: ms(1),
        closedAt: ms(5),
        closedBy: outsider(HUBOT),
        comments: 2,
        labels: [{ name: "bug", color: "d73a4a" }],
        milestone: { number: 4, title: "v1" },
      });
      // Whoever's account is gone from GitHub is its ghost.
      expect(get(context, 3)?.author).toEqual(
        outsider({ id: 10137, login: "ghost" }),
      );
      // A pull request doesn't come yet, and its number stays its own.
      expect(get(context, 2)).toBeUndefined();
      expect(
        context.sql
          .exec("SELECT number, kind FROM issue_numbers ORDER BY number")
          .toArray(),
      ).toEqual([
        { number: 1, kind: "issue" },
        { number: 2, kind: "pull" },
        { number: 3, kind: "issue" },
        { number: 7, kind: "issue" },
      ]);
      expect(
        context.sql
          .exec(
            "SELECT number, author_outside, created_at, updated_at FROM issue_comments ORDER BY comment_id",
          )
          .toArray(),
      ).toEqual([
        {
          number: 1,
          author_outside: "github:2:hubot",
          created_at: ms(10),
          updated_at: ms(11),
        },
        {
          number: 1,
          author_outside: "github:10137:ghost",
          created_at: ms(10),
          updated_at: null,
        },
      ]);
    });
  });

  it("tells nobody: no event, mention, subscription, webhook or run", async () => {
    await inNew(async (context) => {
      const before = events(context);
      const github = githubOf(HELLO);
      await start(context, github);
      await finish(context, github);
      expect(count(context, "issues")).toBe(3);
      expect(events(context)).toEqual(before);
      expect(count(context, "issue_mentions")).toBe(0);
      expect(count(context, "ci_runs")).toBe(0);
      expect(count(context, "webhook_deliveries")).toBe(0);
      expect(count(context, "issue_subscriptions")).toBe(0);
      // Its owner's lists and search are told all at once, silently.
      expect(
        count(context, "actor_queue WHERE type = 'replication/retell'"),
      ).toBe(1);
    });
  });

  it("names whoever ran it in the audit log, and where from", async () => {
    await inNew(async (context) => {
      await start(context, githubOf(HELLO), { token: TOKEN });
      const said = context.sql
        .exec("SELECT * FROM audit_log WHERE entry LIKE '%\"github-import\"%'")
        .toArray();
      expect(said).toHaveLength(1);
      const text = JSON.stringify(said);
      expect(text).toContain("mona/hello");
      expect(text).not.toContain(TOKEN);
    });
  });

  it("begins only where nothing has a number, and looks before it asks GitHub", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      context.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 0)",
      );
      await expect(start(context, github)).rejects.toMatchObject({
        status: 409,
        type: "has-issues",
      });
      expect(github.asked).toEqual([]);
    });
  });

  it("says at once what GitHub refuses, and leaves nothing behind", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      for (const [answer, words] of [
        [new Response("{}", { status: 404 }), /no such repository/],
        [new Response("{}", { status: 401 }), /doesn't accept that token/],
        [new Response("{}", { status: 410 }), /issues turned off/],
      ] as const) {
        github.instead.push(answer);
        await expect(
          start(context, github, { token: TOKEN }),
        ).rejects.toMatchObject({
          status: 422,
          message: expect.stringMatching(words) as string,
        });
      }
      for (const repository of ["hello", "https://example.com/a/b", 3])
        await expect(
          start(context, github, { repository }),
        ).rejects.toMatchObject({ status: 422 });
      expect(GithubImportOps.view(context)).toBeNull();
      expect(takeStep(context)).toBeUndefined();
      // So the next try begins.
      expect((await start(context, github)).state).toBe("running");
      await expect(start(context, github)).rejects.toMatchObject({
        status: 409,
        type: "running",
      });
    });
  });

  it("keeps what's opened here meanwhile clear of GitHub's numbers", async () => {
    await inNew(async (context) => {
      await start(context, githubOf(HELLO));
      expect(
        context.sql
          .exec<{ n: number }>("SELECT MAX(number) AS n FROM issue_numbers")
          .one().n,
      ).toBe(7);
    });
  });

  it("brings nothing twice when a page is read twice", async () => {
    const once = await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      await finish(context, github);
      return { rows: written(context), view: viewOf(context) };
    });
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      for (;;) {
        const queued = takeStep(context);
        if (queued === undefined) break;
        // The queue may run one twice, and one more while GitHub answers the first.
        await Promise.all([
          step(context, queued.message, github),
          step(context, queued.message, github),
        ]);
      }
      expect(written(context)).toEqual(once.rows);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        came: once.view.came,
        missed: once.view.missed,
      });
    });
  });

  it("stops when asked and goes on from there, from the same repository only", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      // Labels, milestones and the first page of issues.
      for (let i = 0; i < 3; i += 1) await next(context, github);
      const late = takeStep(context);
      expect(GithubImportOps.stop(context)).toMatchObject({
        state: "stopped",
        stopped: "asked",
        came: { issues: 1 },
      });
      if (late === undefined) throw new Error("no step was queued");
      const asked = github.asked.length;
      await step(context, late.message, github);
      expect(github.asked).toHaveLength(asked);
      await expect(
        start(context, github, { repository: "mona/other" }),
      ).rejects.toMatchObject({ status: 409, type: "other-repository" });
      await start(context, github, { repository: "Mona/Hello" });
      // The stopped run's step, late, does nothing to the new one.
      await step(context, late.message, github);
      await finish(context, github);
      expect(viewOf(context)).toMatchObject({
        repository: "mona/hello",
        state: "done",
        came: { labels: 2, milestones: 1, issues: 3, comments: 2 },
      });
      await expect(start(context, github)).rejects.toMatchObject({
        status: 409,
        type: "done",
      });
    });
  });

  it("stopped while GitHub answers, it writes nothing of that page", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      const queued = takeStep(context);
      if (queued === undefined) throw new Error("no step was queued");
      await step(context, queued.message, {
        ...github,
        send: (url, init) => {
          GithubImportOps.stop(context);
          return github.send(url, init);
        },
      });
      expect(count(context, "labels")).toBe(0);
      expect(viewOf(context)).toMatchObject({ state: "stopped", came: {} });
      expect(takeStep(context)).toBeUndefined();
    });
  });

  it("waits until GitHub's limit starts over, then goes on", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      const reset = Math.floor(Date.now() / 1000) + 1800;
      github.instead.push(
        new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
          },
        }),
      );
      await next(context, github);
      expect(viewOf(context)).toMatchObject({
        state: "running",
        waitUntil: reset * 1000 + 1000,
      });
      const queued = takeStep(context);
      expect(queued?.due).toBe(reset * 1000 + 1000);
      if (queued === undefined) return;
      await step(context, queued.message, github);
      expect(viewOf(context)).toMatchObject({
        waitUntil: null,
        came: { labels: 2 },
      });
    });
  });

  it("tries again through GitHub's trouble, and says so when it doesn't end", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      let tries = 0;
      do {
        github.instead.push(new Response("", { status: 502 }));
        tries += 1;
      } while ((await next(context, github)) && tries < 20);
      expect(viewOf(context)).toMatchObject({
        state: "stopped",
        stopped: "trouble",
      });
      expect(tries).toBe(11);
    });
  });

  it("stops once whoever began it may no longer, or it's another owner's", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github, { token: TOKEN });
      const asked = github.asked.length;
      const moved: Repo.Context = {
        ...context,
        entity: { ...context.entity, ownerId: 22 },
      };
      await next(moved, github);
      expect(viewOf(context)).toMatchObject({
        state: "stopped",
        stopped: "access",
      });
      expect(github.asked).toHaveLength(asked);
      expect(count(context, "github_import WHERE token IS NOT NULL")).toBe(0);
    });
  });

  it("sends the token to GitHub alone, keeps it sealed, and only while it runs", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      const view = await start(context, github, { token: TOKEN });
      expect(JSON.stringify(view)).not.toContain(TOKEN);
      const kept = JSON.stringify(
        context.sql.exec("SELECT * FROM github_import").toArray(),
      );
      expect(kept).not.toContain(TOKEN);
      expect(count(context, "github_import WHERE token IS NOT NULL")).toBe(1);
      await finish(context, github);
      expect(new Set(github.asked.map((a) => a.auth))).toEqual(
        new Set(["Bearer " + TOKEN]),
      );
      expect(new Set(github.asked.map((a) => new URL(a.url).origin))).toEqual(
        new Set(["https://api.github.com"]),
      );
      expect(count(context, "github_import WHERE token IS NOT NULL")).toBe(0);
    });
  });

  it("stops when GitHub ends the token, and drops it", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github, { token: TOKEN });
      github.instead.push(new Response("{}", { status: 401 }));
      await finish(context, github);
      expect(viewOf(context)).toMatchObject({
        state: "stopped",
        stopped: "token",
      });
      expect(count(context, "github_import WHERE token IS NOT NULL")).toBe(0);
    });
  });

  it("tells nobody when somebody here edits copied words", async () => {
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      await finish(context, github);
      const access = { context, claims: undefined, iss: undefined };
      // The front found an account here by a name in the words. It's somebody else on GitHub.
      const mentions = [33];
      IssuesOps.editIssue(
        access,
        acting(OWNER, "admin"),
        {
          number: 3,
          patch: { body: "cc @member, #1 and other/repo#3, tidied" },
          mentions,
        },
        Date.now(),
      );
      const [{ id } = { id: 0 }] = context.sql
        .exec<{ id: number }>(
          "SELECT comment_id AS id FROM issue_comments WHERE author_outside IS NOT NULL",
        )
        .toArray();
      IssuesOps.editComment(
        access,
        acting(OWNER, "admin"),
        { commentId: id, body: "@member on other/repo#3, tidied", mentions },
        Date.now(),
      );
      expect(get(context, 3)?.body).toContain("tidied");
      expect(count(context, "issue_mentions")).toBe(0);
      expect(
        EventsSql.selectAfter(context.sql, 0, 1000).flatMap(
          (e) => e.mentions ?? [],
        ),
      ).toEqual([]);
      // `other/repo` is GitHub's too: whoever has that name here hears nothing, of an edit or a delete.
      IssuesOps.deleteComment(access, acting(OWNER, "admin"), id, Date.now());
      expect(count(context, "actor_queue WHERE type = 'issues/xref-out'")).toBe(
        0,
      );
    });
  });

  it("costs a full page no more rows than its message declares", async () => {
    const labels = Array.from({ length: 5 }, (_, i) => ({
      name: "label " + String(i),
      color: "ffffff",
    }));
    const world: World = {
      labels,
      milestones: [],
      issues: Array.from({ length: 100 }, (_, i) =>
        issue(i + 1, {
          labels,
          state: "closed",
          closed_at: at(400),
          closed_by: HUBOT,
        }),
      ),
      comments: Array.from({ length: 100 }, (_, i) => comment(i + 1, i + 1)),
    };
    const { rows } = GithubImportActor.policies["github-import/step"];
    if (rows?.each === undefined) throw new Error("no rows for each item");
    const { each } = rows;
    await inNew(async (context) => {
      const github = githubOf(world, 100);
      await start(context, github);
      const used: Record<string, { read: number; written: number }> = {};
      for (;;) {
        const { list, state } = viewOf(context);
        if (state !== "running") break;
        let items = 0;
        const cost = await rowsIn(
          context.sql,
          async () => {
            items = await itemsOf(() => next(context, github));
          },
          true,
        );
        used[list] = cost;
        const over = {
          list,
          read: cost.read > rows.read + items * each.read,
          written: cost.written > rows.written + items * each.written,
        };
        expect(over, JSON.stringify(cost)).toEqual({
          list,
          read: false,
          written: false,
        });
      }
      console.log("rows a full page", JSON.stringify(used));
    });
  });
});

describe("a repository from before copies could be made", () => {
  it("reads its issues and comments as it did", async () => {
    const stub = env.RepoDomain.getByName(
      "before-copies",
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(stub, (_instance: RepoDomain, state) => {
      const { storage } = state;
      const { sql } = storage;
      const isNew = (m: (typeof MIGRATIONS)[number]) =>
        m.aspect === "github-import" ||
        (m.aspect === "issues" && m.version >= 36);
      applyAspectMigrations(
        storage,
        MIGRATIONS.filter((m) => !isNew(m)),
      );
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 5)",
      );
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, body, author_id, author_relation, state, created_at, updated_at, closed_at, closed_by_id, comments) " +
          "VALUES (1, 0, 'Old', 'Words', 11, 'owner', 'closed', 5, 6, 6, 22, 1)",
      );
      sql.exec(
        "INSERT INTO issue_comments (number, author_id, author_relation, body, created_at) VALUES (1, 22, 'none', 'Old words', 6)",
      );
      const rows = () =>
        ["issues", "issue_comments", "issue_numbers"].map((t) =>
          sql.exec(`SELECT * FROM ${t}`).toArray(),
        );
      const before = rows();
      applyAspectMigrations(storage, MIGRATIONS);
      expect(rows()).toMatchObject(before);
      expect(IssuesSql.select(sql, 1, 1)).toMatchObject({
        title: "Old",
        author: { accountId: 11, ownerId: null },
        closedBy: { accountId: 22, ownerId: null },
        comments: 1,
      });
      const [{ id } = { id: 0 }] = sql
        .exec<{ id: number }>("SELECT comment_id AS id FROM issue_comments")
        .toArray();
      expect(IssuesSql.selectComment(sql, 1, id)).toMatchObject({
        body: "Old words",
        author: { accountId: 22, ownerId: null },
      });
    });
  });
});
