// What a queued message reads and writes at its largest step, held to the `rows` its policy declares: the
// sweeps, the closing and cross-reference steps, an import's expiry and the releases' work. Each runs as the queue
// runs it, over real DO SQL, without its own delete from the queue (QUEUED allows for that).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeEngineCommit } from "@githost/engine/contract";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { RowCeiling } from "@githost/lib/route-table";
import { RESTORE_WINDOW_MS, recordVersion } from "@githost/lib/versions";
import { expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as ImportsActor from "../src/imports/imports-actor.ts";
import * as ImportsSql from "../src/imports/imports-sql.ts";
import * as IssuesActor from "../src/issues/issues-actor.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as ProjectItemsOps from "../src/project-items/project-items-ops.ts";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import * as PullsLines from "../src/pulls/pulls-lines.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as ReleasesActor from "../src/releases/releases-actor.ts";
import type * as Repo from "../src/repo/repo.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const owner = acting(OWNER, "admin");
const A = "a".repeat(40);
/** The message's own delete from the queue, and the read that found it. */
const QUEUED: RowCeiling = { read: 3, written: 3 };

/** What `run` reads and writes, given `access` with its statements counted. */
async function costOf(
  access: Repo.ContextAccess,
  run: (context: Repo.Context) => Promise<void>,
): Promise<RowCeiling> {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  const { sql } = access.context;
  const counted = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target) as unknown;
      return (...args: Parameters<SqlStorage["exec"]>) => {
        const cursor = target.exec(...args);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  await run({ ...access.context, sql: counted });
  return {
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  };
}

/** Holds `cost` to what `policy` declares for `items`. */
function holds(
  name: string,
  cost: RowCeiling,
  policy: { readonly rows?: RowCeiling | undefined },
  items = 0,
): void {
  const { rows } = policy;
  if (rows === undefined) throw new Error(name + " declares no rows");
  const most = (kind: "read" | "written"): number =>
    rows[kind] +
    (rows.each?.[kind] ?? 0) * Math.min(items, rows.each?.most ?? 0);
  expect(cost.read + QUEUED.read, name + " read").toBeLessThanOrEqual(
    most("read"),
  );
  expect(cost.written + QUEUED.written, name + " written").toBeLessThanOrEqual(
    most("written"),
  );
}

/** `n` numbers from `from`, as a table of one column, `i`. */
const numbers = (from: number, n: number): string =>
  `WITH RECURSIVE n(i) AS (SELECT ${String(from)} UNION ALL SELECT i + 1 FROM n WHERE i < ${String(from + n - 1)}) `;

const openIssues = (access: Repo.ContextAccess, n: number): number[] =>
  Array.from(
    { length: n },
    (_, i) =>
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "T" + String(i) }, mentions: [] },
        T0,
      ).number,
  );

/** A full page of versions past their window. */
function oldVersions(sql: SqlStorage, table: string): void {
  for (let i = 0; i < 100; i++)
    recordVersion(sql, table, {
      thingId: "thing/" + String(i),
      prior: '"was"',
      actor: OWNER,
      reason: "edit",
      at: T0 - 2 * RESTORE_WINDOW_MS,
    });
}

it("issues/sweep: a full page of everything, each with as much attached as one step clears", async () => {
  const cost = await withCollab(async (access) => {
    const { sql } = access.context;
    const old = T0 - 2 * RESTORE_WINDOW_MS;
    openIssues(access, 499);
    sql.exec(
      numbers(1, 100) +
        "INSERT INTO milestones (number, title, creator_id, created_at, updated_at, deleted_at) SELECT i, 'M' || i, 1, 1, 1, ? FROM n",
      old,
    );
    sql.exec("UPDATE issues SET milestone = 1 + number % 100");
    sql.exec(
      numbers(1, 100) +
        "INSERT INTO labels (label_id, name, created_at, deleted_at) SELECT i, 'L' || i, 1, ? FROM n",
      old,
    );
    sql.exec(
      numbers(1, 499) +
        "INSERT INTO issue_labels (number, label_id) SELECT i, 1 + i % 100 FROM n",
    );
    sql.exec(
      numbers(1, 100) +
        "INSERT INTO issue_comments (comment_id, number, author_id, author_relation, body, created_at, deleted_at) SELECT i, 1, 1, 'owner', 'x', 1, ? FROM n",
      old,
    );
    sql.exec(
      numbers(1, 499) +
        "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) SELECT 'issue-comment', 1 + i % 100, i, '+1', 1 FROM n",
    );
    oldVersions(sql, IssuesSql.VERSIONS_TABLE);
    const spent = await costOf(access, (context) =>
      IssuesActor.receive({ context }, { type: "issues/sweep" }),
    );
    for (const table of ["milestones", "labels", "issue_labels", "reactions"])
      expect(
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + table).one().n,
        table,
      ).toBe(0);
    return spent;
  });
  holds("issues/sweep", cost, IssuesActor.policies["issues/sweep"]);
});

it("project-items/carried: a full page, however many issues carry the label and however many Projects each is in", async () => {
  /** What each page costs beside `n` issues with the label, each in `projects` Projects, and how many items they reach. */
  const walked = (n: number, projects: number) =>
    withCollab(async (access) => {
      const { sql } = access.context;
      openIssues(access, n);
      sql.exec("UPDATE issues SET milestone = 1");
      sql.exec(
        numbers(1, n) +
          "INSERT INTO issue_labels (number, label_id) SELECT i, 1 FROM n",
      );
      for (let project = 1; project <= projects; project++)
        sql.exec(
          numbers(1, n) +
            "INSERT INTO project_items (number, project_id, item_id, joined_at) SELECT i, ?, i, 1 FROM n",
          project,
        );
      const walk = async (kind: "label" | "milestone" | "repository") => {
        sql.exec("UPDATE project_items SET pending = 0");
        const costs: RowCeiling[] = [];
        let message: ProjectItemsOps.CarriedMessage | undefined = {
          type: "project-items/carried",
          kind,
          id: 1,
          from: 0,
          projectId: 0,
        };
        while (message !== undefined) {
          const now: ProjectItemsOps.CarriedMessage = message;
          sql.exec("DELETE FROM actor_queue");
          costs.push(
            await costOf(access, (context) =>
              ProjectItemsOps.receive({ context }, now),
            ),
          );
          [message] = sql
            .exec<{ payload: string }>(
              "SELECT payload FROM actor_queue WHERE type = 'project-items/carried'",
            )
            .toArray()
            .map(
              (r) => JSON.parse(r.payload) as ProjectItemsOps.CarriedMessage,
            );
        }
        const reached = sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM project_items WHERE pending = 1",
          )
          .one().n;
        return { costs, reached };
      };
      return [
        await walk("label"),
        await walk("milestone"),
        await walk("repository"),
      ];
    });
  const few = await walked(60, 2);
  const many = await walked(230, 2);
  const crowded = await walked(3, 150);
  expect(few.map((w) => w.reached)).toEqual([120, 120, 120]);
  expect(many.map((w) => w.reached)).toEqual([460, 460, 460]);
  expect(crowded.map((w) => w.reached)).toEqual([450, 450, 450]);
  expect(many.map((w) => w.costs[0])).toEqual(few.map((w) => w.costs[0]));
  for (const { costs } of [...few, ...many, ...crowded])
    for (const cost of costs)
      holds(
        "project-items/carried",
        cost,
        ProjectItemsOps.policies["project-items/carried"],
      );
});

it("pulls/sweep: a full page of review comments, with as many reactions as one step clears", async () => {
  const cost = await withCollab(async (access) => {
    const { sql } = access.context;
    sql.exec(
      numbers(1, 100) +
        "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, " +
        "original_commit_oid, original_line, created_at, deleted_at) " +
        "SELECT i, 1, 1, 'owner', 'x', 'a', 'RIGHT', ?1, ?1, 1, 1, ?2 FROM n",
      A,
      T0 - 2 * RESTORE_WINDOW_MS,
    );
    sql.exec(
      numbers(1, 499) +
        "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) SELECT 'review-comment', 1 + i % 100, i, '+1', 1 FROM n",
    );
    oldVersions(sql, PullsSql.VERSIONS_TABLE);
    const spent = await costOf(access, (context) =>
      PullsActor.receive({ context }, { type: "pulls/sweep" }),
    );
    expect(
      sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM review_comments").one()
        .n,
    ).toBe(0);
    return spent;
  });
  holds("pulls/sweep", cost, PullsActor.policies["pulls/sweep"]);
});

it("pulls/commits: a full page of a pull's commits, its merge not in the log, or the tip of many branches since", async () => {
  for (const [n, logged] of [
    [0, false],
    [100, false],
    [100, true],
  ] as const) {
    const cost = await withCollab(async (access) => {
      const { sql } = access.context;
      const [number] = openIssues(access, 1);
      if (number === undefined) throw new Error("no issue");
      for (const i of [number, number + 1])
        sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act, merged_at, merged_oid) VALUES (?, 'w', ?, 1001, 'main', ?, 1, 1, ?)",
          i,
          A,
          "b".repeat(40),
          "c".repeat(40),
        );
      sql.exec(
        numbers(1, 200) +
          (logged
            ? "INSERT INTO ref_log (ref, old, new, act, at) SELECT iif(i = 1, 'refs/heads/main', 'refs/heads/b' || i), 'x', ?, 1, 2 FROM n"
            : "INSERT INTO ref_log (ref, old, new, act, at) SELECT 'refs/heads/main', 'x' || i, 'y' || i || substr(?, 1, 0), 1, 2 FROM n"),
        "c".repeat(40),
      );
      const commits = Array.from({ length: n }, (_, i): CodeEngineCommit => ({
        oid: i.toString(16).padStart(40, "0"),
        tree: A,
        parents: [],
        author: { name: "O", email: "o@example.com", at: T0 },
        committer: { name: "O", email: "o@example.com", at: T0 },
        message: "Work",
      }));
      return await costOf(access, (context) =>
        PullsActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                engine: {
                  ...noEngine,
                  code: () =>
                    Promise.resolve({ ok: true, value: commits } as never),
                },
              },
            },
          },
          { type: "pulls/commits", walk: null },
        ),
      );
    });
    holds("pulls/commits", cost, PullsActor.policies["pulls/commits"], n);
  }
});

it("pulls/told: what somebody did on an agent's pull request, told to its Account", async () => {
  let sent = 0;
  const cost = await withCollab((access) =>
    costOf(access, (context) =>
      PullsActor.receive(
        {
          context: {
            ...context,
            ports: {
              ...context.ports,
              directory: {
                ...context.ports.directory,
                logins: async (ids) => new Map(ids.map((id) => [id, "mona"])),
              },
              told: {
                send: async () => {
                  sent += 1;
                },
              },
            },
          },
        },
        {
          type: "pulls/told",
          what: "merged",
          agentId: 1,
          by: OWNER,
          number: 1,
          at: T0,
        },
      ),
    ),
  );
  expect(sent).toBe(1);
  holds("pulls/told", cost, PullsActor.policies["pulls/told"]);
});

it("pulls/lines: a full page of comments, all moved, all outdated or none found, one of a long thread, on the old side and applied", async () => {
  const page = PullsLines.PAGE;
  for (const [n, how] of [
    [1, "moved"],
    [page, "moved"],
    [page, "outdated"],
    [page, "down"],
  ] as const) {
    const cost = await withCollab(async (access) => {
      const { sql } = access.context;
      const [number] = openIssues(access, 1);
      if (number === undefined) throw new Error("no issue");
      sql.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (?, 'w', ?, 1001, 'main', ?, 1)",
        number,
        "c".repeat(40),
        "b".repeat(40),
      );
      sql.exec(
        numbers(1, 20) +
          "INSERT INTO pull_revisions (number, revision, head_oid, base_oid, act, at) SELECT ?1, i, ?2, ?3, 1, 1 FROM n",
        number,
        A,
        "b".repeat(40),
      );
      // Comment 1 is the thread's first; the rest answer it.
      sql.exec(
        numbers(1, n) +
          "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, " +
          "original_commit_oid, line, original_line, created_at, root_id, in_reply_to, applied_oid) " +
          "SELECT i, ?1, 1, 'owner', 'x', 'a', 'LEFT', ?2, ?2, 3, 3, 1, 1, iif(i = 1, NULL, 1), ?2 FROM n",
        number,
        A,
      );
      return await costOf(access, (context) =>
        PullsActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                engine: {
                  ...noEngine,
                  code: () =>
                    Promise.resolve(
                      how === "down"
                        ? { ok: false, status: 503, message: "down" }
                        : {
                            ok: true,
                            value: Array.from({ length: n }, () =>
                              how === "moved" ? { start: null, line: 4 } : null,
                            ),
                          },
                    ) as never,
                },
              },
            },
          },
          {
            type: "pulls/lines",
            number,
            head: "c".repeat(40),
            base: "b".repeat(40),
            before: null,
            tries: PullsLines.TRIES - 1,
          },
        ),
      );
    });
    holds("pulls/lines", cost, PullsActor.policies["pulls/lines"], n);
  }
});

/** A person's push or merge, and an agent's, whose closings cost a little more: its owner's Tenant is told what it did. */
const CLOSERS = [0, 5, 50].flatMap((n) =>
  [owner, acting(2 ** 40 + 1, "admin", OWNER)].map((by) => [n, by] as const),
);

it("issues/pull-closes: by the issues its commits name", async () => {
  for (const [n, by] of CLOSERS) {
    const cost = await withCollab(async (access) => {
      const issues = openIssues(access, n);
      const commit: CodeEngineCommit = {
        oid: A,
        tree: A,
        parents: [],
        author: { name: "O", email: "o@example.com", at: T0 },
        committer: { name: "O", email: "o@example.com", at: T0 },
        message:
          "Work\n\n" + issues.map((i) => `Fixes #${String(i)}`).join("\n"),
      };
      const spent = await costOf(access, (context) =>
        IssuesActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                engine: {
                  ...noEngine,
                  code: () =>
                    Promise.resolve({ ok: true, value: [commit] } as never),
                },
              },
            },
          },
          {
            type: "issues/pull-closes",
            number: 9_999,
            oid: "b".repeat(40),
            onto: "c".repeat(40),
            head: A,
            act: ActsSql.put(access.context.sql, by.act),
            start: null,
            read: 0,
            done: 0,
          },
        ),
      );
      for (const i of issues)
        expect(IssuesSql.selectRow(access.context.sql, i)?.state).toBe(
          "closed",
        );
      return spent;
    });
    holds(
      "issues/pull-closes",
      cost,
      IssuesActor.policies["issues/pull-closes"],
      n,
    );
  }
});

it("issues/closes: by the issues a push's commits name", async () => {
  for (const [n, by] of CLOSERS) {
    const cost = await withCollab(async (access) => {
      const issues = openIssues(access, n);
      const commit: CodeEngineCommit = {
        oid: A,
        tree: A,
        parents: [],
        author: { name: "O", email: "o@example.com", at: T0 },
        committer: { name: "O", email: "o@example.com", at: T0 },
        message:
          "Work\n\n" + issues.map((i) => `Fixes #${String(i)}`).join("\n"),
      };
      const spent = await costOf(access, (context) =>
        IssuesActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                engine: {
                  ...noEngine,
                  code: () =>
                    Promise.resolve({ ok: true, value: [commit] } as never),
                },
              },
            },
          },
          {
            type: "issues/closes",
            act: ActsSql.put(access.context.sql, by.act),
            old: "b".repeat(40),
            new: A,
          },
        ),
      );
      for (const i of issues)
        expect(IssuesSql.selectRow(access.context.sql, i)?.state).toBe(
          "closed",
        );
      return spent;
    });
    holds("issues/closes", cost, IssuesActor.policies["issues/closes"], n);
  }
});

it("issues/xref-out: three references, to other repositories and to this one in full; issues/xref-send: no row", async () => {
  for (const name of ["other", "self"]) {
    const cost = await withCollab(async (access) => {
      const targets = openIssues(access, 4);
      const { repoId } = access.context.entity;
      return await costOf(access, (context) =>
        IssuesActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                crossRefs: {
                  ...context.ports.crossRefs,
                  repoIds: () =>
                    Promise.resolve(
                      new Map([
                        ["acme/other", 77],
                        ["acme/self", repoId],
                      ]),
                    ),
                },
              },
            },
          },
          {
            type: "issues/xref-out",
            by: owner.actor,
            act: ActsSql.put(access.context.sql, owner.act),
            refs: targets.slice(1).map((number) => ({
              owner: "acme",
              name,
              number,
              sentence: "See it.",
            })),
            source: { number: targets[0] ?? 0, isPull: false, title: "T" },
          } as never,
        ),
      );
    });
    holds("issues/xref-out", cost, IssuesActor.policies["issues/xref-out"], 3);
  }
  const send = await withCollab((access) =>
    costOf(access, (context) =>
      IssuesActor.receive(
        {
          context: {
            ...context,
            ports: {
              ...context.ports,
              crossRefs: {
                ...context.ports.crossRefs,
                tell: () => Promise.resolve("told" as const),
              },
            },
          },
        },
        {
          type: "issues/xref-send",
          target: 77,
          number: 1,
          source: {},
        } as never,
      ),
    ),
  );
  holds("issues/xref-send", send, IssuesActor.policies["issues/xref-send"]);
});

it("imports/expire and the releases' work: a failed call's retry included", async () => {
  const fails = (): Promise<never> => Promise.reject(new Error("down"));
  /** The context with R2 and the Tenant down. */
  const down = (context: Repo.Context): never =>
    ({
      context: {
        ...context,
        env: {
          ...context.env,
          packs: {
            delete: fails,
            resumeMultipartUpload: () => ({ abort: fails }),
          },
        },
        ports: {
          ...context.ports,
          tenant: { ...context.ports.tenant, settle: fails },
        },
      },
    }) as never;
  const expired = await withCollab((access) => {
    const { sql } = access.context;
    applyAspectMigrations(access.context.storage, ImportsSql.migrations);
    ImportsSql.insert(sql, {
      importId: "i1",
      uploadId: "u1",
      objectKey: "tmp/imports/1/i1",
      until: T0,
      declared: 5,
      hold: "res-1",
    });
    return costOf(access, (context) =>
      ImportsActor.receive(down(context), { type: "imports/expire", id: "i1" }),
    );
  });
  holds("imports/expire", expired, ImportsActor.policies["imports/expire"]);
  const upload = await withCollab((access) => {
    const { sql } = access.context;
    sql.exec(
      "INSERT INTO releases (release_id, repo_id, tag, target, draft, prerelease, author_id, created_at) VALUES (1, 1001, 'v1', 'main', 0, 0, 1, 1)",
    );
    sql.exec(
      "INSERT INTO release_assets (asset_id, repo_id, release_id, name, content_type, bytes, state, uploader_id, created_at, updated_at) " +
        "VALUES (1, 1001, 1, 'a', 'x/y', 5, 'uploading', 1, 1, 1)",
    );
    return costOf(access, (context) =>
      ReleasesActor.receive(down(context), {
        type: "releases/expire-upload",
        assetId: 1,
      }),
    );
  });
  holds(
    "releases/expire-upload",
    upload,
    ReleasesActor.policies["releases/expire-upload"],
  );
  for (const message of [
    { type: "releases/delete-objects", keys: ["k"], failures: 0 },
  ] as const) {
    const cost = await withCollab((access) =>
      costOf(access, (context) =>
        ReleasesActor.receive(down(context), message),
      ),
    );
    holds(message.type, cost, ReleasesActor.policies[message.type]);
  }
});
