// A GitHub repository's issues copied here (github-import, githost#605), against a stand-in for GitHub's API:
// numbers, authors and times as they were there, nobody told, and a copy that waits, stops, runs a page twice
// or goes on without bringing anything twice.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { describe, expect, it, vi } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as GithubImportActor from "../src/github-import/github-import-actor.ts";
import type * as GithubCode from "../src/github-import/github-code.ts";
import * as GithubImportOps from "../src/github-import/github-import-ops.ts";
import * as MirrorSql from "../src/mirror/mirror-sql.ts";
import type * as GithubImport from "../src/github-import/github-import.ts";
import type * as GithubRead from "../src/github-import/github-read.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as GitSql from "../src/git/git-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReadableOps from "../src/packs/readable-ops.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as PullsCopied from "../src/pulls/pulls-copied.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import * as ReleasesSql from "../src/releases/releases-sql.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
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
  visibility: "public" | "private" = "public",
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
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(stub, async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    // It has code of its own, so a copy brings none (github-code.test.ts has one that does).
    context.sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/its-own', ?, NULL)",
      "f".repeat(40),
    );
    // Closed pull requests' commits find no room, and stay on GitHub (github-commits.test.ts has them come).
    return fn({
      ...context,
      ports: {
        ...context.ports,
        tenant: {
          ...context.ports.tenant,
          reserve: () =>
            Promise.resolve({
              ok: false,
              reason: "over-limit",
              message: "No room",
            }),
        },
      },
    });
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
  readonly pulls: readonly object[];
  readonly lines: readonly object[];
  /** Each pull request's reviews, by its number. */
  readonly reviews: Readonly<Record<number, readonly object[]>>;
  /** Each pull request's conversations, by its number, as GitHub's GraphQL says them. */
  readonly threads?: Readonly<Record<number, readonly object[]>>;
  /** Newest first, as GitHub gives them. */
  readonly releases?: readonly object[];
  /** The tag of the one GitHub calls the latest. */
  readonly latest?: string;
  /** What the repository says it is. */
  readonly about?: object;
  /** Its newest deployments; without them GitHub refuses, as it does a token that may not read them. */
  readonly deployments?: readonly object[];
  /** Its protected branches. */
  readonly guarded?: readonly object[];
  /** Whether git finds a wiki. */
  readonly wiki?: boolean;
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const HERE = { id: 50 };
const FORK = { id: 51 };

/** As the list of pull requests gives one: closed, from a branch of its own, unless `over` says. */
const pull = (number: number, over: object = {}): object => ({
  ...issue(number, { state: "closed", closed_at: at(20) }),
  draft: false,
  merged_at: null,
  merge_commit_sha: null,
  head: { ref: "topic-" + String(number), sha: oid(number), repo: HERE },
  base: { ref: "main", sha: oid(1000), repo: HERE },
  ...over,
});

const review = (id: number, over: object = {}): object => ({
  id,
  user: HUBOT,
  state: "COMMENTED",
  body: "Review " + String(id),
  commit_id: oid(1),
  submitted_at: at(12),
  ...over,
});

const line = (id: number, on: number, over: object = {}): object => ({
  id,
  pull_request_url: `https://api.github.com/repos/mona/hello/pulls/${String(on)}`,
  pull_request_review_id: null,
  user: HUBOT,
  body: "Line " + String(id),
  path: "src/a.ts",
  line: 3,
  side: "RIGHT",
  start_line: null,
  start_side: null,
  commit_id: oid(1),
  original_commit_id: oid(1),
  original_line: 3,
  original_start_line: null,
  diff_hunk: "@@ -1,2 +1,3 @@\n+words",
  created_at: at(12),
  updated_at: at(12),
  ...over,
});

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
  // Still open there, from a fork: its branch isn't here.
  pulls: [
    pull(2, {
      state: "open",
      closed_at: null,
      head: { ref: "topic", sha: oid(2), repo: FORK },
    }),
  ],
  lines: [],
  reviews: {},
};

/** Pull requests as they end: 1 merged, 2 closed, 3 and 4 open. */
const PULLS: World = {
  labels: [],
  milestones: [],
  issues: [
    issue(1, { pull_request: {}, state: "closed", closed_by: MONA }),
    issue(2, {
      pull_request: {},
      state: "closed",
      closed_by: HUBOT,
      reactions: { total_count: 3 },
    }),
    issue(3, { pull_request: {} }),
    issue(4, { pull_request: {} }),
  ],
  comments: [comment(201, 1), comment(202, 4)],
  pulls: [
    pull(1, {
      merged_at: at(20),
      merge_commit_sha: oid(77),
      labels: [{ name: "bug", color: "d73a4a" }],
    }),
    // Its fork is gone from GitHub.
    pull(2, { head: { ref: "patch-1", sha: oid(2), repo: null } }),
    pull(3, { state: "open", closed_at: null }),
    pull(4, {
      state: "open",
      closed_at: null,
      head: { ref: "topic-4", sha: oid(4), repo: FORK },
    }),
  ],
  lines: [
    line(301, 1, { pull_request_review_id: 401 }),
    line(302, 1, { pull_request_review_id: 402, in_reply_to_id: 301 }),
    // Outdated since; on a whole file; and on one that didn't come.
    line(303, 1, { line: null, original_line: 9 }),
    line(304, 2, { line: null, original_line: null }),
    line(305, 4),
  ],
  reviews: {
    1: [
      review(401, { state: "CHANGES_REQUESTED" }),
      review(402, { user: MONA, body: "" }),
      review(403, { state: "APPROVED", user: null }),
    ],
    3: [
      review(404, { state: "APPROVED" }),
      // Not submitted yet: only its author sees it.
      { ...review(405), state: "PENDING", submitted_at: undefined },
    ],
  },
};

/** What `world` has at a list's path. */
function listOf(world: World, path: string): readonly object[] {
  const on = /\/pulls\/(\d+)\/reviews$/.exec(path)?.[1];
  if (on !== undefined) return world.reviews[Number(on)] ?? [];
  if (path.endsWith("/pulls/comments")) return world.lines;
  if (path.endsWith("/issues/comments")) return world.comments;
  if (path.endsWith("/pulls")) return world.pulls;
  if (path.endsWith("/issues")) return world.issues;
  if (path.endsWith("/releases")) return world.releases ?? [];
  if (path.endsWith("/labels")) return world.labels;
  if (path.endsWith("/milestones")) return world.milestones;
  throw new Error("no such list: " + path);
}

interface Github {
  readonly send: GithubRead.Send;
  /** Each address asked for, with the authorization it carried, and what was sent there. */
  readonly asked: {
    readonly url: string;
    readonly auth: string | undefined;
    readonly body?: string | undefined;
  }[];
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
      asked.push({
        url: address,
        auth: init.headers["authorization"],
        ...(init.body === undefined ? {} : { body: init.body }),
      });
      const other = instead.shift();
      if (other !== undefined) return Promise.resolve(other);
      const url = new URL(address);
      if (url.pathname === "/graphql")
        return Promise.resolve(
          Response.json({
            data: {
              repository: Object.fromEntries(
                [...(init.body ?? "").matchAll(/p(\d+): pullRequest/g)].map(
                  ([, n]) => [
                    "p" + String(n),
                    {
                      reviewThreads: {
                        nodes: world.threads?.[Number(n)] ?? [],
                      },
                    },
                  ],
                ),
              ),
            },
          }),
        );
      if (url.pathname.endsWith("/releases/latest"))
        return Promise.resolve(
          world.latest === undefined
            ? new Response(null, { status: 404 })
            : Response.json({ tag_name: world.latest }),
        );
      if (url.pathname === "/repos/mona/hello")
        return Promise.resolve(
          world.about === undefined
            ? new Response(null, { status: 404 })
            : Response.json(world.about),
        );
      if (url.pathname.endsWith("/deployments"))
        return Promise.resolve(
          world.deployments === undefined
            ? new Response(null, { status: 403 })
            : Response.json(world.deployments),
        );
      if (url.pathname.endsWith("/branches"))
        return Promise.resolve(Response.json(world.guarded ?? []));
      if (url.hostname === "github.com")
        return Promise.resolve(
          new Response(null, { status: world.wiki === true ? 200 : 401 }),
        );
      const list = listOf(world, url.pathname);
      if (url.searchParams.get("direction") === "desc")
        return Promise.resolve(Response.json(list.slice(-1)));
      const page = Number(url.searchParams.get("page") ?? "1");
      const items = list.slice((page - 1) * size, page * size);
      url.searchParams.set("page", String(page + 1));
      return Promise.resolve(
        Response.json(items, {
          headers:
            page * size < list.length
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
  | { readonly message: GithubCode.StepMessage; readonly due: number }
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
        message: JSON.parse(row.payload) as GithubCode.StepMessage,
        due: row.scheduled,
      };
}

const step = (
  context: Repo.Context,
  message: GithubCode.StepMessage,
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
  outside: { host: "github.com" as const, id, login },
});

/** Everything the copy wrote, to compare two of them. */
const written = (context: Repo.Context) =>
  [
    "SELECT number, title, body, author_outside, state, comments, created_at FROM issues ORDER BY number",
    "SELECT number, body, author_outside, created_at, github_id FROM issue_comments ORDER BY github_id",
    "SELECT number, kind FROM issue_numbers ORDER BY number",
    "SELECT name, color, description FROM labels ORDER BY name",
    "SELECT number, title FROM milestones ORDER BY number",
    "SELECT number, event, actor_outside, at FROM issue_events ORDER BY number, event",
    "SELECT number, head_ref, head_oid, base_oid, merged_at, merged_by_outside, let_go_why FROM pulls ORDER BY number",
    "SELECT * FROM reviews ORDER BY github_id",
    "SELECT * FROM review_comments ORDER BY github_id",
    "SELECT * FROM review_threads ORDER BY root_id",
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
          "open-pull-requests": 1,
          "pull-request-comments": 1,
          "no-issue": 1,
          assignees: 1,
          reactions: 2,
        },
        elsewhere: [{ number: 2, title: "Issue 2" }],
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
      // Open there with a branch that isn't here, it doesn't come, and its number stays its own.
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

  it("brings what the repository says it is, where this one says nothing yet", async () => {
    const about = {
      description: "Says hello",
      homepage: "https://hello.example",
      topics: ["greeting", "rust"],
    };
    const copied = (over: object, before?: (context: Repo.Context) => void) =>
      inNew(async (context) => {
        before?.(context);
        const github = githubOf({ ...HELLO, about: { ...about, ...over } });
        await start(context, github);
        await finish(context, github);
        expect(viewOf(context).state).toBe("done");
        const { description, homepage, topics } = context.entity;
        expect(RepoSql.select(context.sql)).toMatchObject({
          description,
          homepage,
          topics,
        });
        return { description, homepage, topics };
      });
    expect(await copied({})).toEqual(about);
    // GitHub keeps whatever was typed as its website.
    expect((await copied({ homepage: "javascript:0" })).homepage).toBeNull();
    // What somebody said here stands.
    expect(
      await copied({}, (context) => {
        context.entity = RepoSql.update(
          context.sql,
          context.entity,
          { description: "Ours" },
          1,
        );
      }),
    ).toEqual({ ...about, description: "Ours" });
  });

  it("knows what puts its website online on GitHub's side, and says it to whoever may know", async () => {
    const by = (login: string, environment: string, day: number): object => ({
      creator: { login },
      environment,
      created_at: at(day),
    });
    const site = (
      deployments: readonly object[] | undefined,
      about: object,
      visibility: "public" | "private" = "private",
    ) =>
      inNew(async (context) => {
        context.entity = { ...context.entity, visibility };
        const github = githubOf({
          ...HELLO,
          about,
          ...(deployments === undefined ? {} : { deployments }),
        });
        await start(context, github);
        await finish(context, github);
        const copy = viewOf(context);
        expect(copy.state).toBe("done");
        return copy.site;
      });
    const vercel = [
      by("vercel[bot]", "Preview", 9),
      by("vercel[bot]", "Production", 8),
      by("mona", "github-pages", 2),
    ];
    const open = { private: false };
    const closed = { private: true };
    expect(await site(vercel, open)).toEqual({
      host: "vercel",
      at: ms(9),
      private: false,
    });
    expect(
      await site([by("github-pages[bot]", "github-pages", 3)], closed),
    ).toEqual({ host: "github-pages", at: ms(3), private: true });
    // Somebody's own, or a login that only looks like Vercel's, says nothing, and nor does a refusal.
    expect(
      await site([by("mona", "production", 5), by("vercel", "x", 6)], open),
    ).toBeUndefined();
    expect(await site([], open)).toBeUndefined();
    expect(await site(undefined, open)).toBeUndefined();
    // What's private there isn't told to everybody here.
    expect(await site(vercel, closed, "public")).toBeUndefined();
    expect(await site(vercel, {}, "public")).toBeUndefined();
    expect(await site(vercel, open, "public")).toMatchObject({
      host: "vercel",
    });
    // Whether a mirror passes changes on to it is for its administrators.
    await inNew(async (context) => {
      const github = githubOf({ ...HELLO, about: open, deployments: vercel });
      await start(context, github);
      await finish(context, github);
      const mirrored = (byAdmin: boolean) =>
        GithubImportOps.standing(context, byAdmin)?.site?.mirrored;
      expect([mirrored(false), mirrored(true)]).toEqual([undefined, false]);
      const to = (path: string): void => {
        MirrorSql.put(context.sql, { host: "github.com", path }, "K", 1, 1);
      };
      to("mona/other");
      expect(mirrored(true)).toBe(false);
      to("Mona/Hello");
      expect([mirrored(false), mirrored(true)]).toEqual([undefined, true]);
    });
  });

  it("finds out what's only on GitHub, and never takes a token to its wiki", async () => {
    const onlyThere = (over: Partial<World>, token?: string) =>
      inNew(async (context) => {
        const github = githubOf({ ...HELLO, ...over });
        await start(context, github, { token });
        await finish(context, github);
        const wiki = github.asked.filter((a) =>
          a.url.startsWith("https://github.com/"),
        );
        return { found: viewOf(context).onlyThere, wiki };
      });
    const about = { private: false, has_wiki: true, has_discussions: true };
    const guarded = [{ name: "main" }];
    expect(await onlyThere({ about, guarded, wiki: true }, TOKEN)).toEqual({
      found: { wiki: true, discussions: true, protectedBranches: 1 },
      wiki: [
        {
          url: "https://github.com/mona/hello.wiki.git/info/refs?service=git-upload-pack",
          auth: undefined,
        },
      ],
    });
    // Turned on with nothing in it, as GitHub leaves it.
    expect(await onlyThere({ about, wiki: false })).toMatchObject({
      found: { wiki: false, protectedBranches: 0 },
    });
    expect(
      await onlyThere(
        { about: { ...about, private: true }, wiki: true },
        TOKEN,
      ),
    ).toMatchObject({ found: { wiki: "unsure" }, wiki: [] });
    expect(
      await onlyThere({ about: { ...about, has_wiki: false } }),
    ).toMatchObject({ found: { wiki: false }, wiki: [] });
  });

  it("tells whoever began it once it's done or stopped, and not when somebody stops it", async () => {
    const told = (context: Repo.Context): readonly string[] =>
      context.sql
        .exec<{ payload: string }>(
          "SELECT sends AS payload FROM repo_events WHERE sends LIKE '%github-import-ended%'",
        )
        .toArray()
        .map((r) => r.payload);
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      expect(told(context)).toEqual([]);
      await finish(context, github);
      expect(told(context)).toHaveLength(1);
      expect(told(context)[0]).toContain(
        "The copy of mona/hello from GitHub is done",
      );
      expect(told(context)[0]).toContain(
        `/repos/${String(context.entity.repoId)}/import`,
      );
    });
    await inNew(async (context) => {
      const github = githubOf(HELLO);
      await start(context, github);
      github.instead.push(new Response(null, { status: 404 }));
      await finish(context, github);
      expect(told(context)[0]).toContain(
        "stopped partway: GitHub no longer shows it",
      );
    });
    await inNew(async (context) => {
      await start(context, githubOf(HELLO));
      await GithubImportOps.stop(context);
      expect(told(context)).toEqual([]);
    });
  });

  it("tells nobody else: no event, mention, subscription, webhook or run", async () => {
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

  it.each([
    ["issues", HELLO],
    ["pull requests", PULLS],
  ])("brings no %s twice when a page is read twice", async (_, world) => {
    const once = await inNew(async (context) => {
      const github = githubOf(world);
      await start(context, github);
      await finish(context, github);
      return { rows: written(context), view: viewOf(context) };
    });
    await inNew(async (context) => {
      const github = githubOf(world);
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
      // Labels, milestones, pull requests and the first page of issues.
      for (let i = 0; i < 4; i += 1) await next(context, github);
      const late = takeStep(context);
      expect(await GithubImportOps.stop(context)).toMatchObject({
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
        send: async (url, init) => {
          await GithubImportOps.stop(context);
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
      pulls: Array.from({ length: 100 }, (_, i) =>
        pull(i + 101, {
          labels,
          ...(i % 2 === 0
            ? { merged_at: at(20), merge_commit_sha: oid(9) }
            : { state: "open", closed_at: null }),
        }),
      ),
      lines: Array.from({ length: 100 }, (_, i) =>
        line(i + 1, 101, {
          pull_request_review_id: i + 1,
          in_reply_to_id: i === 0 ? undefined : 1,
        }),
      ),
      reviews: { 101: Array.from({ length: 100 }, (_, i) => review(i + 1)) },
    };
    const { rows } = GithubImportActor.policies["github-import/step"];
    if (rows?.each === undefined) throw new Error("no rows for each item");
    const { each } = rows;
    await inNew(async (context) => {
      const github = githubOf(world, 100);
      for (const name of [
        "main",
        ...world.pulls.map((_, i) => "topic-" + String(i + 101)),
      ])
        context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?)",
          "refs/heads/" + name,
          oid(name.length * 1000 + Number(name.slice(6))),
        );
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
        used[list] ??= cost;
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

describe("copying a GitHub repository's pull requests", () => {
  it("counts each line comment a review brings together among its page's rows", async () => {
    const many = 400;
    const world: World = {
      ...PULLS,
      lines: Array.from({ length: many }, (_, i) =>
        line(i + 1, 1, { pull_request_review_id: 1 }),
      ),
      reviews: { 1: [review(1)] },
    };
    const { rows } = GithubImportActor.policies["github-import/step"];
    if (rows?.each === undefined) throw new Error("no rows for each item");
    const { each } = rows;
    await inNew(async (context) => {
      const github = githubOf(world, 100);
      await start(context, github);
      while (viewOf(context).commits?.state !== "missing")
        await next(context, github);
      let items = 0;
      const cost = await rowsIn(
        context.sql,
        async () => {
          items = await itemsOf(() => next(context, github));
        },
        true,
      );
      expect(items).toBe(many + 1);
      expect(cost.read).toBeLessThanOrEqual(rows.read + items * each.read);
      expect(cost.written, JSON.stringify(cost)).toBeLessThanOrEqual(
        rows.written + items * each.written,
      );
      expect(cost.written).toBeGreaterThan(many);
      expect(
        context.sql
          .exec(
            "SELECT count(*) AS n FROM review_comments WHERE review_id IS NOT NULL",
          )
          .one(),
      ).toEqual({ n: many });
    });
  });

  it("closes no issue here for a merge made on GitHub", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(pullAt(context, 1)?.merged?.oid).toBe(oid(77));
      expect(PullsSql.selectMergedBy(context.sql, [oid(77)])).toEqual([]);
    });
  });

  /** Branches here, as a push from GitHub leaves them. */
  const branch = (context: Repo.Context, name: string, at: string): void => {
    context.sql.exec(
      "INSERT INTO refs (name, oid) VALUES (?, ?)",
      "refs/heads/" + name,
      at,
    );
  };
  /** A push by the owner that left `name` at `to`. */
  const moved = (
    context: Repo.Context,
    name: string,
    to: string,
    when: number,
  ): void => {
    context.sql.exec(
      "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      "refs/heads/" + name,
      oid(899),
      to,
      OWNER,
      OWNER,
      ActsSql.put(context.sql, act),
      when,
    );
  };
  const copied = async (context: Repo.Context): Promise<void> => {
    branch(context, "main", oid(900));
    branch(context, "topic-3", oid(903));
    // Named as the fork's branch is, and not that branch.
    branch(context, "topic-4", oid(904));
    const github = githubOf(PULLS);
    await start(context, github);
    await finish(context, github);
  };
  const pullAt = (context: Repo.Context, number: number) =>
    PullsSql.select(context.sql, context.entity.repoId, number);

  it("keeps who merged or closed each, and when, and says none has its commits", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        pulls: true,
        reviewed: 3,
        came: { pulls: 3, comments: 1, "line-comments": 4, reviews: 4 },
        missed: {
          "open-pull-requests": 1,
          "other-commits": 1,
          "pull-request-comments": 2,
          reactions: 3,
          unread: 1,
        },
        elsewhere: [{ number: 4, title: "Issue 4" }],
      });
      expect(pullAt(context, 1)).toMatchObject({
        issue: {
          author: outsider(MONA),
          state: "closed",
          createdAt: ms(1),
          closedAt: ms(20),
          closedBy: outsider(MONA),
          labels: [{ name: "bug" }],
        },
        head: { ref: "topic-1", oid: oid(1) },
        merged: { at: ms(20), by: outsider(MONA), oid: oid(77) },
      });
      expect(pullAt(context, 2)).toMatchObject({
        issue: { state: "closed", closedBy: outsider(HUBOT) },
        // A branch here by its fork's name isn't its own.
        head: {
          ref: "patch-1",
          repoId: 0,
          goneAt: expect.any(Number) as number,
        },
        merged: null,
      });
      for (const number of [1, 2])
        expect(PullsSql.letGoWhy(context.sql, number)).toBe("copied");
      expect(pullAt(context, 4)).toBeUndefined();
      // Said only where they're gone: an object on older code says nothing, and its pull requests are whole.
      expect(pullAt(context, 1)?.commitsGone).toBe("copied");
      expect(pullAt(context, 3)).not.toHaveProperty("commitsGone");
    });
  });

  it("won't reopen one whose commits never came, and says why", async () => {
    await inNew(async (context) => {
      await copied(context);
      const access = { context, claims: undefined, iss: undefined };
      const before = pullAt(context, 2);
      expect(() =>
        IssuesOps.editIssue(
          access,
          acting(OWNER, "admin"),
          { number: 2, patch: { state: "open" }, mentions: [] },
          Date.now(),
        ),
      ).toThrow(/copied from GitHub without its commits/);
      expect(pullAt(context, 2)).toEqual(before);
    });
  });

  it("keeps the commits of closed ones that come later, and shows them to no clone", async () => {
    await inNew(async (context) => {
      await copied(context);
      const { sql, entity } = context;
      const rootsOf = (queries: readonly string[], of: readonly string[]) =>
        [...PacksSql.selectRootsAmong(sql, queries, of)].sort();
      const one = pullAt(context, 1);
      const two = pullAt(context, 2);
      if (one?.merged == null || two === undefined) throw new Error("not here");
      // What each stands on. The second's head is a fork's, that was never here.
      const stands = [
        one.head.oid,
        one.base.oid,
        one.merged.oid,
        two.head.oid,
        two.base.oid,
      ];
      const heads = [one.head.oid, two.head.oid].sort();
      const kept = () => rootsOf(ReclaimOps.ROOT_QUERIES, stands);
      const shown = () => rootsOf(ReadableOps.visibleQueries(entity), stands);
      const before = { kept: kept(), shown: shown() };
      expect(heads.filter((h) => before.kept.includes(h))).toEqual([]);

      const came = (...numbers: number[]): number =>
        PullsCopied.commitsCame(sql, numbers, { after: 0, through: 3 });
      // Not asked for in that fetch.
      expect(
        PullsCopied.commitsCame(sql, [1, 2], { after: 2, through: 9 }),
      ).toBe(0);
      expect(PullsCopied.selectWithout(sql, 0, 9)).toEqual([
        {
          number: 1,
          head: one.head.oid,
          base: one.base.oid,
          merged: one.merged.oid,
        },
        {
          number: 2,
          head: two.head.oid,
          base: two.base.oid,
          merged: undefined,
        },
      ]);
      // The third is open, and holds its commits already.
      expect(came(1, 2, 3)).toBe(2);
      expect(came(1, 2, 3)).toBe(0);
      expect(kept()).toEqual([...new Set(stands)].sort());
      expect(shown()).toEqual(before.shown);
      for (const n of [1, 2]) {
        expect(PullsSql.letGoWhy(sql, n)).toBeUndefined();
        expect(pullAt(context, n)).not.toHaveProperty("commitsGone");
        // Nobody is told that a fork has to come back for them.
        expect(PullsSql.headGoneWhy(sql, entity.repoId, n)).toBeNull();
      }

      // Asked for by name, each is there, as on GitHub.
      expect(
        GitSql.selectAdvertised(
          sql,
          entity.repoId,
          ["refs/pull/1/", "refs/pull/2/"],
          false,
        ).map((r) => [r.name, r.oid]),
      ).toEqual([
        ["refs/pull/1/head", one.head.oid],
        ["refs/pull/2/head", two.head.oid],
      ]);

      // Reclaim's own list has the same two sides.
      while (!(await ReclaimOps.copyRoots(context)).done);
      expect(
        sql
          .exec<{ oid: string }>(
            "SELECT oid FROM pack_roots WHERE live = 1 AND visible = 0 AND oid IN (SELECT value FROM json_each(?)) ORDER BY oid",
            JSON.stringify(heads),
          )
          .toArray()
          .map((r) => r.oid),
      ).toEqual(heads);

      // Removed for good here, it says so, and not that they never came.
      PullsSql.letGo(sql, 1, Date.now());
      expect(PullsSql.letGoWhy(sql, 1)).toBe("removed");
      expect(came(1)).toBe(0);
    });
  });

  it("opens one still open there at its branches' tips here", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(pullAt(context, 3)).toMatchObject({
        issue: { state: "open", author: outsider(MONA) },
        head: { ref: "topic-3", oid: oid(903) },
        base: { ref: "main", oid: oid(900) },
        merged: null,
      });
      expect(PullsSql.letGoWhy(context.sql, 3)).toBeUndefined();
      // Looked at for conflicts, as one opened here is, and its code owners aren't asked for having come.
      expect(
        context.sql
          .exec(
            "SELECT json_extract(payload, '$.number') AS n FROM actor_queue WHERE type = 'merge/compute'",
          )
          .toArray(),
      ).toEqual([{ n: 3 }]);
      expect(MergeSql.ownersAskedAt(context.sql, 3, oid(903))).toBe(true);
      expect(MergeSql.ownersAskedAt(context.sql, 3, oid(904))).toBe(false);
    });
  });

  it("leaves one with nothing to merge here open on GitHub", async () => {
    await inNew(async (context) => {
      // main went through what topic-3 is at, and on.
      moved(context, "main", oid(903), ms(2));
      moved(context, "main", oid(900), ms(3));
      await copied(context);
      expect(pullAt(context, 3)).toBeUndefined();
      expect(viewOf(context).elsewhere?.map((x) => x.number)).toEqual([3, 4]);
    });
  });

  it("isn't merged by a push from before it was copied, and is by one from after", async () => {
    await inNew(async (context) => {
      const access = { context, claims: undefined, iss: undefined };
      const refused = {
        state: "unavailable",
        reason: "not computed",
        conflicts: [],
        conflictCount: 0,
      } as const;
      // The engine found every commit of its head on the base already.
      const nothingLeft = () =>
        MergeOps.recordCheck(
          access,
          3,
          {
            head: oid(903),
            tip: oid(900),
            methods: { merge: refused, squash: refused, rebase: refused },
            owners: null,
            at: Date.now(),
          },
          { commits: 0, files: 0, additions: 0, deletions: 0 },
        );
      // Pushed here after it was opened on GitHub, and before it came.
      moved(context, "main", oid(900), Date.now() - 1000);
      await copied(context);
      nothingLeft();
      expect(pullAt(context, 3)?.issue.state).toBe("open");
      moved(context, "main", oid(900), Date.now() + 1000);
      nothingLeft();
      expect(pullAt(context, 3)?.issue.state).toBe("closed");
    });
  });

  describe("a conversation on its lines", () => {
    const thread = (
      comment: number,
      by: typeof MONA | null | undefined,
    ): object => ({
      isResolved: by !== undefined,
      resolvedBy:
        by === undefined || by === null
          ? null
          : { login: by.login, databaseId: by.id },
      comments: { nodes: [{ fullDatabaseId: String(comment) }] },
    });
    const THERE: World = {
      ...PULLS,
      // Its first comment was deleted there, and what's left of it is a reply here.
      threads: {
        1: [thread(302, MONA), thread(303, undefined)],
        2: [thread(304, null)],
      },
    };
    const run = async (
      context: Repo.Context,
      github: Github,
      token: string | undefined = TOKEN,
    ): Promise<void> => {
      branch(context, "main", oid(900));
      await start(context, github, { token });
      await finish(context, github);
      expect(viewOf(context)).toMatchObject({ state: "done", releases: true });
    };
    const onto = async (
      context: Repo.Context,
      github: Github,
    ): Promise<void> => {
      branch(context, "main", oid(900));
      await start(context, github, { token: TOKEN });
      for (let n = 0; viewOf(context).list !== "threads"; n++) {
        if (n > 50) throw new Error("never got to them");
        await next(context, github);
      }
    };
    const resolvedOn = (
      context: Repo.Context,
      number: number,
    ): readonly unknown[] =>
      PullsSql.selectThreads(
        context.sql,
        context.entity.repoId,
        number,
        0,
        10,
        10,
        1 << 20,
      ).items.map((t) => t.resolved);

    it("is marked resolved as it was there, by whom, and can be reopened here", async () => {
      await inNew(async (context) => {
        const github = githubOf(THERE);
        await run(context, github);
        expect(viewOf(context).came.threads).toBe(2);
        expect(viewOf(context).missed.threads).toBeUndefined();
        const byMona = { at: null, by: outsider(MONA) };
        expect(resolvedOn(context, 1)).toEqual([byMona, null]);
        expect(resolvedOn(context, 2)).toMatchObject([
          { at: null, by: { outside: { login: "ghost" } } },
        ]);
        // One question for all of them, to GitHub's API with the token.
        expect(github.asked.filter((a) => a.body !== undefined)).toMatchObject([
          {
            url: "https://api.github.com/graphql",
            auth: "Bearer " + TOKEN,
          },
        ]);
        const [first] = PullsSql.selectThreads(
          context.sql,
          context.entity.repoId,
          1,
          0,
          10,
          10,
          1 << 20,
        ).items;
        if (first === undefined) throw new Error("no thread");
        expect(first.comments.map((c) => c.threadResolved)).toEqual([
          true,
          true,
        ]);
        PullsSql.updateThread(context.sql, first.threadId, null);
        expect(resolvedOn(context, 1)).toEqual([null, null]);
        PullsSql.updateThread(context.sql, first.threadId, {
          at: null,
          by: outsider(MONA),
        });
        expect(resolvedOn(context, 1)).toEqual([byMona, null]);
      });
    });

    it("counts those marked so far, in a copy stopped partway", async () => {
      await inNew(async (context) => {
        const github = githubOf(THERE);
        await onto(context, github);
        await next(context, github);
        expect(viewOf(context)).toMatchObject({
          list: "threads",
          came: { threads: 2 },
        });
      });
    });

    it("is asked about again with another token, once one has ended", async () => {
      await inNew(async (context) => {
        const github = githubOf(THERE);
        await onto(context, github);
        github.instead.push(new Response(null, { status: 401 }));
        await finish(context, github);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped: "token",
          list: "threads",
        });
        await start(context, github, { token: TOKEN });
        await finish(context, github);
        expect(viewOf(context)).toMatchObject({
          state: "done",
          came: { threads: 2 },
        });
      });
    });

    it("isn't asked about without a token, which GitHub wants for it", async () => {
      await inNew(async (context) => {
        const github = githubOf(THERE);
        branch(context, "main", oid(900));
        await start(context, github);
        await finish(context, github);
        expect(viewOf(context).state).toBe("done");
        expect(viewOf(context).came.threads).toBeUndefined();
        expect(github.asked.some((a) => a.body !== undefined)).toBe(false);
        expect(resolvedOn(context, 1)).toEqual([null, null]);
      });
    });

    it("waits for GitHub's limit, and never stops the copy where GitHub won't say", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await inNew(async (context) => {
        const github = githubOf(THERE);
        await onto(context, github);
        const until = Math.ceil(Date.now() / 1000) + 600;
        github.instead.push(
          Response.json(
            { errors: [{ type: "RATE_LIMITED" }] },
            {
              headers: {
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(until),
              },
            },
          ),
        );
        await next(context, github);
        expect(viewOf(context)).toMatchObject({
          list: "threads",
          waitUntil: until * 1000 + 1000,
        });
        await finish(context, github);
        expect(viewOf(context)).toMatchObject({
          state: "done",
          came: { threads: 2 },
        });
      });
      const refused = (): Response => new Response(null, { status: 403 });
      const said = (): Response =>
        Response.json({ errors: [{ type: "FORBIDDEN" }] });
      const down = (): Response => new Response(null, { status: 502 });
      for (const [answers, why] of [
        [[refused], "it may not say"],
        [[said], "it says so"],
        [[down, down, down, down, down], "it goes on having trouble"],
      ] as const)
        await inNew(async (context) => {
          const github = githubOf(THERE);
          await onto(context, github);
          github.instead.push(...answers.map((answer) => answer()));
          await finish(context, github);
          expect(viewOf(context), why).toMatchObject({
            state: "done",
            stopped: null,
            releases: true,
            came: { threads: 0 },
            missed: { threads: 3 },
          });
        });
    });
  });

  it("counts no approval given on GitHub", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(
        PullsSql.selectReviews(context.sql, context.entity.repoId, 3, 0, 10)
          .items,
      ).toMatchObject([{ author: outsider(HUBOT), state: "APPROVED" }]);
      expect(PullsSql.selectLatestVerdicts(context.sql, 3, 10)).toEqual([]);
      expect(pullAt(context, 3)?.reviewState).not.toBe("approved");
    });
  });

  it("shows each review where it was given, but not the empty one a reply makes", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(
        context.sql
          .exec(
            "SELECT r.github_id AS id, e.actor_outside AS by, e.at FROM issue_events e " +
              "JOIN reviews r ON r.review_id = json_extract(e.data, '$.reviewId') WHERE e.event = 'reviewed' ORDER BY r.github_id",
          )
          .toArray(),
      ).toEqual([
        { id: 401, by: "github:2:hubot", at: ms(12) },
        { id: 403, by: "github:10137:ghost", at: ms(12) },
        { id: 404, by: "github:2:hubot", at: ms(12) },
      ]);
    });
  });

  it("keeps each line comment in its thread and under its review", async () => {
    await inNew(async (context) => {
      await copied(context);
      expect(
        context.sql
          .exec(
            "SELECT c.github_id AS id, r.github_id AS review, p.github_id AS parent, c.line, c.original_line AS was, " +
              "c.github_review AS waiting FROM review_comments c LEFT JOIN reviews r ON r.review_id = c.review_id " +
              "LEFT JOIN review_comments p ON p.comment_id = c.in_reply_to ORDER BY c.github_id",
          )
          .toArray(),
      ).toEqual([
        { id: 301, review: 401, parent: null, line: 3, was: 3, waiting: null },
        { id: 302, review: 402, parent: 301, line: 3, was: 3, waiting: null },
        {
          id: 303,
          review: null,
          parent: null,
          line: null,
          was: 9,
          waiting: null,
        },
        { id: 304, review: null, parent: null, line: 0, was: 0, waiting: null },
      ]);
      expect(
        context.sql
          .exec("SELECT live_count AS n FROM review_threads ORDER BY root_id")
          .toArray(),
      ).toEqual([{ n: 2 }, { n: 1 }, { n: 1 }]);
      // Removing a commit for good counts them apart: theirs was never here to read.
      expect(PullsSql.countHunksAt(context.sql, JSON.stringify([oid(1)]))).toBe(
        0,
      );
      expect(PullsSql.countCopiedHunks(context.sql)).toBe(4);
      // GitHub doesn't say which were resolved, so none holds up a merge.
      expect(PullsSql.countUnresolvedThreads(context.sql, 1)).toBe(0);
    });
  });

  it("tells nobody of any of it", async () => {
    await inNew(async (context) => {
      const before = events(context);
      await copied(context);
      expect(events(context)).toEqual(before);
      for (const table of [
        "issue_mentions",
        "issue_subscriptions",
        "webhook_deliveries",
        "ci_runs",
      ])
        expect(count(context, table), table).toBe(0);
    });
  });

  it("goes on for them in a copy made before they came", async () => {
    await inNew(async (context) => {
      await copied(context);
      const whole = viewOf(context);
      // As such a copy left it: the issues' numbers kept, and no pull request.
      for (const table of [
        "review_threads",
        "review_comments",
        "reviews",
        "pull_revisions",
        "pulls",
      ])
        context.sql.exec("DELETE FROM " + table);
      context.sql.exec("DELETE FROM issue_comments");
      context.sql.exec("DELETE FROM issue_events");
      context.sql.exec("DELETE FROM issues");
      context.sql.exec(
        "UPDATE github_import SET pulls = 0, reviewed = 0, came = '{}', elsewhere = '[]', missed = '{\"pull-requests\":4}'",
      );
      const github = githubOf(PULLS);
      await start(context, github);
      await finish(context, github);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        pulls: true,
        came: whole.came,
        missed: whole.missed,
        elsewhere: whole.elsewhere,
      });
      await expect(start(context, github)).rejects.toMatchObject({
        type: "done",
      });
    });
  });
});

const release = (tag: string, day: number, over: object = {}): object => ({
  tag_name: tag,
  target_commitish: "main",
  name: "Hello " + tag,
  body: "Thanks to @member",
  draft: false,
  prerelease: false,
  author: MONA,
  assets: [],
  created_at: at(day),
  published_at: at(day + 1),
  ...over,
});

const RELEASES: World = {
  ...HELLO,
  releases: [
    release("v3-draft", 40, { draft: true, published_at: null }),
    // A fix to the version before, published after v2.
    release("v1.1", 32, { author: null }),
    release("v2", 30, {
      assets: [{ id: 1 }, { id: 2 }],
      reactions: { total_count: 4 },
    }),
    release("v2-beta", 25, { prerelease: true }),
    release("v1", 20, { name: null, body: null }),
  ],
  latest: "v2",
};

const releasesIn = (context: Repo.Context, limit = 10, before?: number) =>
  ReleasesSql.list(context.sql, { before, limit, skip: 0, drafts: true });

describe("copying its releases", () => {
  it("keeps each one's tag, notes, author and dates, and says what stayed there", async () => {
    await inNew(async (context) => {
      context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/tags/v2', ?)",
        oid(1),
      );
      const github = githubOf(RELEASES);
      await start(context, github);
      await finish(context, github);
      const view = viewOf(context);
      expect(view).toMatchObject({ state: "done", releases: true });
      expect(view.came.releases).toBe(4);
      expect(view.missed).toMatchObject({
        "draft-releases": 1,
        "release-files": 2,
        tags: 3,
        reactions: 6,
      });
      const all = releasesIn(context);
      expect(all.map((r) => r.tag)).toEqual(["v1.1", "v2", "v2-beta", "v1"]);
      expect(all[0]?.author).toEqual(outsider({ id: 10137, login: "ghost" }));
      expect(all[1]).toMatchObject({
        name: "Hello v2",
        body: "Thanks to @member",
        target: "main",
        author: outsider(MONA),
        createdAt: ms(30),
        publishedAt: ms(31),
        draft: false,
        assets: [],
        outsideFiles: 2,
      });
      expect(all[2]?.prerelease).toBe(true);
      expect(all[3]).toMatchObject({ name: null, body: null });
      // As GitHub says, though v1.1 was published later.
      expect(ReleasesSql.selectLatestRow(context.sql)?.tag).toBe("v2");
      // No tag was made for the others.
      expect(count(context, "refs WHERE name LIKE 'refs/tags/%'")).toBe(1);
    });
  });

  it("tells nobody", async () => {
    await inNew(async (context) => {
      const before = events(context);
      const github = githubOf(RELEASES);
      await start(context, github);
      await finish(context, github);
      expect(events(context)).toEqual(before);
    });
  });

  it("lists them among those made here by when each was made, a page at a time", async () => {
    await inNew(async (context) => {
      const made = (tag: string, day: number) =>
        ReleasesSql.insert(context.sql, {
          repoId: context.entity.repoId,
          tag,
          target: "main",
          name: null,
          body: null,
          draft: false,
          prerelease: false,
          author: { accountId: OWNER, ownerId: null },
          createdAt: ms(day),
          publishedAt: ms(day),
          latestAt: null,
        });
      made("v2-beta", 26);
      made("v9", 90);
      const github = githubOf(RELEASES);
      await start(context, github);
      await finish(context, github);
      expect(viewOf(context).missed.taken).toBe(1);
      const seen: string[] = [];
      let before: number | undefined;
      for (;;) {
        const page = releasesIn(context, 2, before);
        if (page.length === 0) break;
        seen.push(...page.map((r) => r.tag));
        before = page.at(-1)?.releaseId;
      }
      expect(seen).toEqual(["v9", "v1.1", "v2", "v2-beta", "v1"]);
      expect(releasesIn(context)[3]?.author).toEqual({
        accountId: OWNER,
        ownerId: null,
      });
      // One published here since comes before GitHub's latest.
      expect(ReleasesSql.selectLatestRow(context.sql)?.tag).toBe("v9");
    });
  });

  it("waits when GitHub's limit comes before it says which is the latest", async () => {
    await inNew(async (context) => {
      const github = githubOf({ ...RELEASES, labels: [], milestones: [] }, 100);
      await start(context, github);
      while (viewOf(context).list !== "releases") await next(context, github);
      const send: GithubRead.Send = (url, init) =>
        url.endsWith("/latest")
          ? Promise.resolve(
              new Response(null, {
                status: 403,
                headers: { "x-ratelimit-remaining": "0" },
              }),
            )
          : github.send(url, init);
      await next(context, { ...github, send });
      expect(count(context, "releases")).toBe(0);
      expect(viewOf(context).waitUntil).not.toBeNull();
      await finish(context, github);
      expect(ReleasesSql.selectLatestRow(context.sql)?.tag).toBe("v2");
      expect(viewOf(context).came.releases).toBe(4);
    });
  });

  it("goes on for them alone in a copy made before they came", async () => {
    await inNew(async (context) => {
      const world = { ...PULLS, releases: RELEASES.releases ?? [] };
      const whole = githubOf(world);
      await start(context, whole);
      await finish(context, whole);
      const { came, missed, reviewed } = viewOf(context);
      context.sql.exec("DELETE FROM releases");
      context.sql.exec("UPDATE github_import SET releases = 0");
      context.sql.exec(
        "UPDATE github_import SET came = ?, missed = ?",
        JSON.stringify({ ...came, releases: 0 }),
        JSON.stringify({
          "open-pull-requests": missed["open-pull-requests"],
          "pull-request-comments": missed["pull-request-comments"],
          unread: missed.unread,
        }),
      );
      const github = githubOf(world);
      await start(context, github);
      await finish(context, github);
      const paths = github.asked.map((a) => new URL(a.url).pathname);
      expect(paths.filter((p) => !p.includes("/releases"))).toEqual([
        // The one start looks at.
        "/repos/mona/hello/issues",
      ]);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        releases: true,
        came,
        reviewed,
      });
      await expect(start(context, github)).rejects.toMatchObject({
        type: "done",
      });
    });
  });
});

describe("who may see how a copy went", () => {
  it("takes reading the issues and the pull requests, whose titles it says", async () => {
    let repoId = 0;
    await inNew(async (context) => {
      repoId = context.entity.repoId;
      const github = githubOf(HELLO);
      await start(context, github);
      await finish(context, github);
    }, "private");
    const ask = async (
      scopes: Readonly<Record<string, "read">>,
      path = "/github-import",
    ): Promise<Response> =>
      env.RepoDomain.getByName("r" + String(repoId)).fetch(
        "https://repo" + path,
        {
          headers: {
            authorization:
              "Bearer " +
              (await testSeal({
                iss: "auth",
                key: TEST_KEYS.authPrivate,
                sub: {
                  kind: "user",
                  id: OWNER,
                  login: "owner",
                  owner: null,
                  chain: [],
                  token: {
                    id: "t1",
                    scopes,
                    repos: "all",
                    refs: null,
                    paths: null,
                    expiresAt: null,
                    agentsOrg: null,
                  },
                  grantVersion: null,
                  credential: { kind: "signed-in" },
                  session: null,
                },
              })),
          },
        },
      );
    const both = await ask({ issues: "read", pull_requests: "read" });
    expect(both.status).toBe(200);
    expect(await both.text()).toContain('"elsewhere":[{"number":2');
    const one = await ask({ issues: "read" });
    expect(one.status).toBe(403);
    expect(await one.text()).toContain("pull_requests");
    // The repository's own answer counts them, for whoever may only see it.
    const own = await ask({ metadata: "read" }, "/");
    expect(own.status).toBe(200);
    const text = await own.text();
    expect(text).toContain('"open-pull-requests":1');
    expect(text).not.toContain("Issue 2");
  });
});

describe("who may begin a copy, and have it go on", () => {
  const AGENT = 77;
  /** `context` as a repository AGENT made, whose role there is write, held to branches of `patterns` where there are any. */
  const madeByAgent = (
    context: Repo.Context,
    patterns: readonly string[],
  ): Repo.Context => ({
    ...context,
    entity: { ...context.entity, madeBy: AGENT },
    ports: {
      ...context.ports,
      tenant: {
        ...context.ports.tenant,
        role: () =>
          Promise.resolve({
            role: "write",
            inside: true,
            epoch: 1,
            refs:
              patterns.length === 0
                ? []
                : [{ accountId: AGENT, login: "scout", patterns }],
            paths: [],
            countsAs: null,
            named: false,
            blocked: false,
            cappedBy: null,
            version: 1,
            ended: false,
            stopped: null,
            teams: [],
            shutOut: false,
            org: false,
          }),
      },
    },
  });
  const agentAct = { ...actOf(AGENT), ownerId: OWNER, chain: [OWNER] };

  it("goes on for the agent that made the repository, until its role is held to some branches", async () => {
    const stateAfter = (patterns: readonly string[], madeIt = true) =>
      inNew(async (context) => {
        const github = githubOf(HELLO);
        await GithubImportOps.start(
          context,
          agentAct,
          { repository: "mona/hello", token: undefined },
          github.send,
        );
        const made = madeByAgent(context, patterns);
        await next(
          madeIt
            ? made
            : { ...made, entity: { ...made.entity, madeBy: AGENT + 1 } },
          github,
        );
        return viewOf(context);
      });
    expect(await stateAfter([])).toMatchObject({ state: "running" });
    expect(await stateAfter(["feature/*"])).toMatchObject({
      state: "stopped",
      stopped: "access",
    });
    // Another agent that writes here administers nothing.
    expect(await stateAfter([], false)).toMatchObject({ stopped: "access" });
  });

  it("takes a credential with no limits, an administrator's too", async () => {
    let repoId = 0;
    await inNew((context) => {
      repoId = context.entity.repoId;
    });
    const res = await env.RepoDomain.getByName("r" + String(repoId)).fetch(
      "https://repo/github-import",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: {
                kind: "user",
                id: OWNER,
                login: "owner",
                owner: null,
                chain: [],
                token: {
                  id: "t1",
                  scopes: { administration: "write", contents: "write" },
                  repos: "all",
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  agentsOrg: null,
                },
                grantVersion: null,
                credential: { kind: "signed-in" },
                session: null,
              },
            })),
        },
        body: JSON.stringify({ repository: "mona/hello" }),
      },
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("a token with limits");
  });

  it("tells everybody how it went, and only its beginner and administrators why code was refused", async () => {
    await inNew(async (context) => {
      await start(context, githubOf(HELLO));
      context.sql.exec(
        "UPDATE github_import SET there_private = 1, only_there = ?, code = ? WHERE id = 1",
        JSON.stringify({ protectedBranches: 2 }),
        JSON.stringify({
          state: "missing",
          step: "checking",
          bytes: 1,
          heardAt: 1,
          refused: "secrets/key.pem",
        }),
      );
      const everybody = GithubImportOps.view(context, 5);
      expect(everybody?.code?.state).toBe("missing");
      expect(JSON.stringify(everybody)).not.toContain("key.pem");
      expect(everybody?.onlyThere).toBeUndefined();
      for (const told of [
        GithubImportOps.view(context, OWNER),
        GithubImportOps.standing(context, true),
      ])
        expect(told).toMatchObject({
          code: { refused: "secrets/key.pem" },
          onlyThere: { protectedBranches: 2 },
        });
      context.sql.exec("UPDATE github_import SET there_private = 0");
      expect(GithubImportOps.view(context, null)?.onlyThere).toEqual({
        protectedBranches: 2,
      });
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

describe("a copy that was given no token", () => {
  type Sent = {
    readonly url: string;
    readonly auth: string | null;
    readonly body: string;
  };

  /** Here with an auth that answers so, and a GitHub whose every request is kept. */
  async function withAuth<T>(
    answer: () => Response,
    fn: (
      context: Repo.Context,
      sent: { readonly auth: Sent[]; readonly github: Sent[] },
    ) => Promise<T>,
    /** What GitHub answers whoever asks it without the app. */
    github: () => Response = () => Response.json([]),
  ): Promise<T> {
    const sent = { auth: [] as Sent[], github: [] as Sent[] };
    const keep = (to: Sent[], url: string, init?: RequestInit): void => {
      to.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
        body: typeof init?.body === "string" ? init.body : "",
      });
    };
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      keep(sent.github, url, init);
      return Promise.resolve(github());
    });
    try {
      return await inNew((context) =>
        fn(
          {
            ...context,
            env: {
              ...context.env,
              AuthService: {
                fetch: (url: string, init?: RequestInit) => {
                  keep(sent.auth, url, init);
                  return Promise.resolve(answer());
                },
              } as Repo.Context["env"]["AuthService"],
            },
          },
          sent,
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  }

  const begin = (
    context: Repo.Context,
    token?: string,
  ): Promise<GithubImport.View> =>
    GithubImportOps.start(context, act, { repository: "mona/hello", token });

  const githubs = (
    status: number,
    body: BodyInit | null = null,
    headers: Record<string, string> = {},
  ): Response =>
    new Response(body, {
      headers: { "x-github-status": String(status), ...headers },
    });

  it("asks GitHub through auth, on the share of whoever owns the repository", async () => {
    await withAuth(
      () => githubs(200, "[]"),
      async (context, sent) => {
        await begin(context);
        expect(sent.github).toEqual([]);
        expect(sent.auth).toHaveLength(1);
        expect(sent.auth[0]?.url).toBe(
          "https://auth.local/service/github/page",
        );
        expect(JSON.parse(sent.auth[0]?.body ?? "")).toEqual({
          url: "https://api.github.com/repos/mona/hello/issues?state=all&sort=created&direction=desc&per_page=1",
        });
        const queued = takeStep(context);
        if (queued === undefined) throw new Error("no step");
        await GithubImportOps.step(
          { context, claims: undefined, iss: undefined },
          queued.message,
        );
        // The first page, and the repository itself.
        expect(sent.auth).toHaveLength(3);
        expect(sent.github).toEqual([]);
      },
    );
  });

  it("goes straight to GitHub with a token, which auth never sees", async () => {
    await withAuth(
      () => githubs(200, "[]"),
      async (context, sent) => {
        await begin(context, "ghp_theirs");
        expect(sent.auth).toEqual([]);
        expect(sent.github.map((g) => g.auth)).toEqual(["Bearer ghp_theirs"]);
      },
    );
  });

  it("asks by address alone where githost has no app at github.com", async () => {
    await withAuth(
      () => Response.json({ type: "no-app", message: "None" }, { status: 404 }),
      async (context, sent) => {
        await begin(context);
        expect(sent.auth).toHaveLength(1);
        expect(sent.github.map((g) => g.auth)).toEqual([null]);
      },
    );
  });

  it("asks for a token where githost has no app and GitHub has answered that address enough (githost#1180)", async () => {
    await withAuth(
      () => Response.json({ type: "no-app", message: "None" }, { status: 404 }),
      async (context) => {
        await expect(begin(context)).rejects.toMatchObject({
          status: 503,
          type: "github-alone",
          message: expect.stringContaining("Give a GitHub token") as string,
        });
        // With a token of theirs that's used up, waiting is what helps.
        await expect(begin(context, "ghp_theirs")).rejects.toMatchObject({
          type: "github-limit",
        });
      },
      () =>
        new Response(null, {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    );
  });

  it("says how long to wait when githost has asked as much as it may", async () => {
    await withAuth(
      () => githubs(429, null, { "retry-after": "1500" }),
      async (context) => {
        await expect(begin(context)).rejects.toMatchObject({
          status: 503,
          type: "github-limit",
          message: expect.stringContaining("in about 25 minutes") as string,
        });
        expect(GithubImportOps.view(context)).toBeNull();
      },
    );
  });

  it("never says the repository doesn't exist because auth has no such route yet, or fails", async () => {
    for (const answer of [
      () =>
        Response.json(
          { type: "not-found", message: "Not Found" },
          { status: 404 },
        ),
      () => new Response("no", { status: 500 }),
    ])
      await withAuth(answer, async (context, sent) => {
        await expect(begin(context)).rejects.toMatchObject({
          status: 503,
          type: "github-down",
          message: "githost can't ask GitHub just now. Try again in a minute.",
        });
        expect(sent.github).toEqual([]);
      });
  });
});
