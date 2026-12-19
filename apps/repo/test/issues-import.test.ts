// POST /issues/import (issues-import.ts) over real DO SQL, with an engine that answers a file's
// history and its text when added: the importer names a path, and the Repo makes the issue from its
// own record, crediting each part by its commit's verified pusher or to ghost.
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as IssuesImport from "../src/issues/issues-import.ts";
import * as IssuesImportSql from "../src/issues/issues-import-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const ADD = "a".repeat(40);
const CLOSE = "b".repeat(40);
const NOTE = "c".repeat(40);
const LEGACY = "d".repeat(40);
const PATH = "projects/api/issues/fix-it.md";
const COMMENT = "projects/api/issues/fix-it/2026-12-14-sweep.md";
const HOUR = 3_600_000;
const MAPPING = ".githost/imported-identities.yml";

const commit = (
  oid: string,
  email: string,
  at: number,
  name = "someone",
): CodeEngineCommit => ({
  oid,
  tree: "f".repeat(40),
  parents: [],
  author: { name, email, at },
  committer: { name, email, at },
  message: "m",
});

// The agent's own commits, under its noreply address and pushed by it; a legacy agent's comment,
// pushed by someone else in a history move.
const added = commit(
  ADD,
  String(AGENT) + "+acme.builder@noreply.githost.test",
  T0 - 3 * HOUR,
  "builder",
);
const closed = commit(
  CLOSE,
  String(AGENT) + "+acme.builder@noreply.githost.test",
  T0 - HOUR,
  "builder",
);
const note = commit(NOTE, "sweep@agents.invalid", T0 - 2 * HOUR, "sweep");
const legacy = commit(
  LEGACY,
  String(OWNER) + "+owner@noreply.githost.test",
  T0 - 2 * HOUR,
  "owner",
);

const TEXT =
  "---\nstate: done\nlabels: [api]\n---\n\n# Fix it\n\nWhat's wrong, and why.\n";

/** The file's own history, newest first, and its text at each commit. */
interface Story {
  readonly history: readonly CodeEngineCommit[];
  /** Null: the commit took the file away. */
  readonly texts: ReadonlyMap<string, string | null>;
  /** The owner's identity mapping: the commit that last changed it, with its text in `texts`. */
  readonly mapping?: CodeEngineCommit | undefined;
  /** Its comment folder's history, newest first; the legacy agent's comment when unsaid. */
  readonly folder?: readonly CodeEngineCommit[] | undefined;
  /** A comment file's own history, by path, where it isn't the folder's. */
  readonly own?: ReadonlyMap<string, readonly CodeEngineCommit[]> | undefined;
}

// Added, then closed: the close changes only front matter.
const PLAIN: Story = {
  history: [closed, added],
  texts: new Map([
    [ADD, TEXT],
    [CLOSE, TEXT.replace("state: done", "state: closed")],
  ]),
};

/** An engine that answers `history` by path (newest first) and `blobs` with the story's texts. */
function withEngine(
  access: Repo.ContextAccess,
  calls: string[],
  story: Story = PLAIN,
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      const p = params as { path?: string; commit?: string; start?: string[] };
      calls.push(
        action +
          " " +
          (p.path ?? p.commit ?? "") +
          (p.start === undefined ? "" : " @" + (p.start[0] ?? "")),
      );
      if (action === "history")
        return Promise.resolve({
          ok: true,
          value: {
            commits:
              p.path === PATH
                ? story.history
                : p.path === MAPPING
                  ? story.mapping === undefined
                    ? []
                    : [story.mapping]
                  : (story.own?.get(p.path ?? "") ??
                    story.folder ?? [note, legacy]),
            next: null,
            scanned: 2,
          },
        } as Engine.Answer<T>);
      const text = story.texts.get(p.commit ?? "");
      if (action === "blobs" && text !== undefined)
        return Promise.resolve({
          ok: true,
          value: { files: [{ path: PATH, oid: "e".repeat(40), text }] },
        } as Engine.Answer<T>);
      return Promise.reject(new Error("unexpected " + action));
    },
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...access.context.ports, engine } },
  };
}

const SWEEP = 55;

/** A person's own push, as provenance records it. */
const person = (accountId: number) => ({
  act: actOf(accountId),
  reason: "push" as const,
  session: null,
});

/** A directory that knows the owner as `acme` and the agents `ids` names. */
function withDirectory(
  access: Repo.ContextAccess,
  ids: Record<string, number>,
): Repo.ContextAccess {
  const { ports } = access.context;
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...ports,
        directory: {
          ...ports.directory,
          placeholders: () => Promise.resolve(new Map()),
          logins: () => Promise.resolve(new Map([[OWNER, "acme"]])),
          codeOwners: () =>
            Promise.resolve({
              owner: { login: "acme", organization: true },
              ids: new Map(Object.entries(ids)),
            }),
        },
      },
    },
  };
}

const who = (accountId: number | null, name: string): string =>
  JSON.stringify({ accountId, name });

function file(
  path: string,
  kind: "issue" | "comment",
  front: Record<string, string | string[]>,
  body: string,
  added: CodeEngineCommit,
): RecordSql.FileInput {
  return {
    path,
    project: "projects/api",
    kind,
    issue: kind === "comment" ? PATH : null,
    title: kind === "issue" ? "Fix it" : "",
    front: JSON.stringify(front),
    state: typeof front["state"] === "string" ? front["state"] : null,
    body,
    body_truncated: 0,
    branch: null,
    diverged: 0,
    oid: null,
    added_sha: added.oid,
    added_at: added.author.at,
    added_by: who(null, added.author.name),
    changed_sha: null,
    changed_at: T0 - HOUR,
    changed_by: null,
    built_from: ADD,
    parent: null,
    parent_written: null,
    parent_rel: null,
    parent_top: null,
    changed_keys: null,
  };
}

/** The repository as a record that has indexed the file, its comment and its close. */
function seed(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old: ZERO, new: CLOSE }],
      {
        act: actOf(AGENT, OWNER),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
  const write = (accountId: number, ownerId: number | null) => ({
    act: actOf(accountId, ownerId),
    reason: "push" as const,
    session: null,
  });
  // The agent pushed its own; the owner pushed the legacy agent's comment (a history move).
  ProvenanceSql.recordCommits(sql, [ADD, CLOSE], write(AGENT, OWNER), 1, T0);
  ProvenanceSql.recordCommits(sql, [NOTE], write(OWNER, null), 2, T0);
  RecordSql.putFile(
    sql,
    "record_files",
    file(
      PATH,
      "issue",
      { state: "done", labels: ["api"] },
      "What's wrong, and why.\n\nA later note.",
      added,
    ),
  );
  RecordSql.putFile(
    sql,
    "record_files",
    file(COMMENT, "comment", {}, "Swept: it's still there.", note),
  );
  RecordSql.commentId(sql, COMMENT);
  RecordSql.insertHistory(sql, PATH, {
    sha: CLOSE,
    at: closed.author.at,
    author: { accountId: AGENT, name: "builder" },
    changed: { state: { old: "todo", new: "done" } },
    body: false,
    comments: [],
    created: false,
  });
  return IssuesSql.allocateNumber(sql, "file", PATH, T0 - 3 * HOUR);
}

/** The comment count the issue row keeps. */
const issueRowComments = (sql: SqlStorage, number: number): number =>
  sql
    .exec<{ n: number }>(
      "SELECT comments AS n FROM issues WHERE number = ?",
      number,
    )
    .one().n;

describe("issues import", () => {
  it("makes the file an issue with its number, credited by verified pushers, and is idempotent", async () => {
    await withCollab(async (plain) => {
      const calls: string[] = [];
      const access = withEngine(plain, calls);
      const number = seed(access);
      const admin = acting(OWNER, "admin");
      const made = await IssuesImport.importIssue(access, admin, PATH, T0);
      expect(made.outcome).toBe("made");
      const { issue } = made;
      expect(issue.number).toBe(number);
      expect(issue.title).toBe("Fix it");
      // The text as the commit that added it wrote it: no front matter, no title heading, no later note.
      expect(issue.body).toBe("What's wrong, and why.");
      expect(issue.state).toBe("closed");
      expect(issue.author.accountId).toBe(AGENT);
      expect(issue.createdAt).toBe(T0 - 3 * HOUR);
      expect(issue.closedAt).toBe(T0 - HOUR);
      expect(issue.labels.map((l) => l.name)).toEqual(["api"]);
      const { sql } = access.context;
      // The comment's commit names a legacy identity its pusher isn't: ghost, the identity kept.
      const comments = () =>
        sql
          .exec<{ author: number; body: string }>(
            "SELECT author_id AS author, body FROM issue_comments WHERE number = ?",
            number,
          )
          .toArray()
          .map((c) => [c.author, c.body]);
      expect(comments()).toEqual([[0, "Swept: it's still there."]]);
      const credits = IssuesImportSql.selectCredits(sql, number);
      expect(
        credits.map((c) => [c.part.split("/")[0], c.credit, c.source]),
      ).toEqual([
        ["comment", "ghost", "sweep <sweep@agents.invalid>"],
        [
          "event",
          "push",
          "builder <" + String(AGENT) + "+acme.builder@noreply.githost.test>",
        ],
        [
          "issue",
          "push",
          "builder <" + String(AGENT) + "+acme.builder@noreply.githost.test>",
        ],
      ]);
      // The number is the issue's now, and the record never numbers the path again.
      expect(IssuesImportSql.selectPathNumber(sql, PATH)).toEqual({
        number,
        kind: "issue",
      });
      expect(IssuesSql.selectFileNumber(sql, PATH)).toBeUndefined();
      // Again: the walk takes the close, a front matter change whose event is made, and ends.
      const walk = () =>
        IssuesImport.importIssue(access, admin, PATH, T0 + HOUR);
      const step = await walk();
      expect(step.outcome).toBe("walked");
      expect(step.issue.body).toBe("What's wrong, and why.");
      expect((await walk()).outcome).toBe("done");
      // Done: the same issue, its credits read again from the pinned commit (the file's history, its
      // comments' and the mapping's) and, all as they were, nothing written.
      const reads = calls.length;
      const again = await walk();
      expect(again.outcome).toBe("done");
      expect(again.issue.number).toBe(number);
      expect(calls.length).toBe(reads + 3);
      expect(comments()).toHaveLength(1);
      // The issue row counts its imported comment (migrations/issues/0021-counts.sql).
      expect(issueRowComments(sql, number)).toBe(1);
    });
  });

  it("walks the file's later commits: the opener's edits as versions, another's addition as their comment, another's rewrite as their version", async () => {
    const EDIT = "1".repeat(40);
    const APPEND = "2".repeat(40);
    const REWRITE = "3".repeat(40);
    const front = "---\nstate: todo\nlabels: [api]\n---\n\n# Fix it\n\n";
    // The opener again, under another git name: still the opener, by account.
    const edit = commit(
      EDIT,
      String(AGENT) + "+acme.builder@noreply.githost.test",
      T0 - 170 * 60_000,
      "Builder B.",
    );
    const append = commit(
      APPEND,
      "sweep@agents.invalid",
      T0 - 160 * 60_000,
      "sweep",
    );
    const rewrite = commit(
      REWRITE,
      String(OWNER) + "+owner@noreply.githost.test",
      T0 - 150 * 60_000,
      "owner",
    );
    const story: Story = {
      history: [closed, rewrite, append, edit, added],
      texts: new Map([
        [ADD, TEXT],
        [EDIT, front + "What's wrong, and why it matters.\n"],
        [
          APPEND,
          front + "What's wrong, and why it matters.\n\nSweep: seen again.\n",
        ],
        [
          REWRITE,
          front + "What's wrong: the owner's words.\n\nSweep: seen again.\n",
        ],
        [
          CLOSE,
          front.replace("todo", "done") +
            "What's wrong: the owner's words.\n\nSweep: seen again.\n",
        ],
      ]),
    };
    await withCollab(async (plain) => {
      const access = withEngine(plain, [], story);
      const number = seed(access);
      const { sql } = access.context;
      ProvenanceSql.recordCommits(
        sql,
        [EDIT],
        {
          act: actOf(AGENT, OWNER),
          reason: "push",
          session: null,
        },
        3,
        T0,
      );
      ProvenanceSql.recordCommits(
        sql,
        [APPEND, REWRITE],
        {
          act: actOf(OWNER),
          reason: "push",
          session: null,
        },
        4,
        T0,
      );
      const admin = acting(OWNER, "admin");
      const call = () => IssuesImport.importIssue(access, admin, PATH, T0);
      expect((await call()).outcome).toBe("made");
      const outcomes: string[] = [];
      for (let i = 0; i < 6; i++) outcomes.push((await call()).outcome);
      expect(outcomes).toEqual([
        "walked",
        "walked",
        "walked",
        "walked",
        "done",
        "done",
      ]);
      const issue = IssuesSql.selectRow(sql, number);
      // The body as it stands: the owner's rewrite, the sweep's addition left out.
      expect(issue?.body).toBe("What's wrong: the owner's words.");
      // The sweep's addition is its comment (ghost: its pusher isn't the identity it names), at its time.
      const added_ = sql
        .exec<{ author: number; body: string; at: number }>(
          "SELECT author_id AS author, body, created_at AS at FROM issue_comments WHERE number = ? ORDER BY created_at",
          number,
        )
        .toArray()
        .map((c) => [c.author, c.body, c.at]);
      expect(added_).toEqual([
        [0, "Sweep: seen again.", append.author.at],
        [0, "Swept: it's still there.", note.author.at],
      ]);
      // Both counted on the row: the file's comment and the walk's addition.
      expect(issueRowComments(sql, number)).toBe(2);
      // Each body change kept the text before it, credited to whoever made it.
      const versions = sql
        .exec<{ prior: string; actor: number | null; reason: string }>(
          "SELECT prior, actor, reason FROM issues_versions WHERE thing_id = ? ORDER BY version",
          "issue/" + String(number) + "/body",
        )
        .toArray()
        .map((v): unknown[] => [
          JSON.parse(v.prior) as unknown,
          v.actor,
          v.reason,
        ]);
      expect(versions).toEqual([
        ["What's wrong, and why.", AGENT, "import " + EDIT],
        ["What's wrong, and why it matters.", OWNER, "import " + REWRITE],
      ]);
      // Kept for good: the restore window's sweep never takes who wrote what.
      expect(
        sql
          .exec<{ until: number }>(
            "SELECT kept_until AS until FROM issues_versions WHERE thing_id = ?",
            "issue/" + String(number) + "/body",
          )
          .toArray()
          .map((v) => v.until),
      ).toEqual([IssuesSql.KEPT_FOR_GOOD, IssuesSql.KEPT_FOR_GOOD]);
      expect(IssuesSql.selectNextSweepDue(sql)).toBeNull();
      // Listed in the order they were written, the addition peeled from the body before the file's.
      expect(
        IssuesSql.selectComments(sql, 1, number, 0, 10).items.map(
          (c) => c.body,
        ),
      ).toEqual(["Sweep: seen again.", "Swept: it's still there."]);
      // And the import's own record names each commit for good.
      const credits = IssuesImportSql.selectCredits(sql, number).map((c) => [
        c.part.split("/")[0],
        c.sha,
        c.credit,
      ]);
      expect(credits).toEqual(
        expect.arrayContaining([
          ["body", EDIT, "push"],
          ["body", REWRITE, "push"],
          ["comment", APPEND, "ghost"],
        ]),
      );
    });
  });

  it("credits an identity the owner's mapping names, cites the mapping, and logs the import", async () => {
    const MAP = "9".repeat(40);
    const mapped = commit(
      MAP,
      String(OWNER) + "+owner@noreply.githost.test",
      T0 - 4 * HOUR,
      "owner",
    );
    const story: Story = {
      ...PLAIN,
      mapping: mapped,
      texts: new Map([
        ...PLAIN.texts,
        [MAP, "identities:\n  Sweep@agents.invalid: acme/sweep\n"],
      ]),
    };
    await withCollab(async (plain) => {
      const access = withDirectory(withEngine(plain, [], story), {
        "acme/sweep": SWEEP,
      });
      const number = seed(access);
      const { sql } = access.context;
      // The owner (a person, the repository's owner) committed the mapping and pushed it.
      ProvenanceSql.recordCommits(sql, [MAP], person(OWNER), 3, T0);
      const { issue } = await IssuesImport.importIssue(
        access,
        acting(OWNER, "admin"),
        PATH,
        T0,
      );
      // The opening's own commit, by its verified pusher; the file it came from.
      expect(issue.importedFrom).toEqual({
        path: PATH,
        sha: ADD,
        identity:
          "builder <" + String(AGENT) + "+acme.builder@noreply.githost.test>",
        credit: "push",
        mappedIn: null,
      });
      // The legacy comment: its pusher isn't the identity, but the owner's mapping names its agent.
      const id = sql
        .exec<{ id: number }>(
          "SELECT comment_id AS id FROM issue_comments WHERE number = ?",
          number,
        )
        .one().id;
      const comment = IssuesSql.selectComment(sql, 1, id);
      expect(comment?.author.accountId).toBe(SWEEP);
      expect(comment?.importedFrom).toEqual({
        sha: NOTE,
        identity: "sweep <sweep@agents.invalid>",
        credit: "mapped",
        mappedIn: MAP,
      });
      // One entry: the issue, its opening commit, the mapping and who committed it, the credits.
      const entries = sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log")
        .toArray()
        .map((r): unknown => JSON.parse(r.entry));
      expect(entries).toEqual([
        expect.objectContaining({
          what: "import",
          after: {
            number,
            step: "made",
            sha: ADD,
            mapping: MAP,
            mappedBy: OWNER,
            mappedBefore: T0,
            credits: { push: 2, mapped: 1, placeholder: 0, ghost: 0 },
          },
        }),
      ]);
    });
  });

  it("credits a noreply address the mapping names to that account only, and finds a comment's commit the record has stale", async () => {
    const MAP = "9".repeat(40);
    // This deployment's own noreply address for the builder, on its commits here.
    const host = new URL(env.PUBLIC_ORIGIN).hostname;
    const builder = String(AGENT) + "+acme.builder@noreply." + host;
    const own = (c: CodeEngineCommit): CodeEngineCommit => ({
      ...c,
      author: { ...c.author, email: builder },
    });
    const mapping = (text: string): Story => ({
      ...PLAIN,
      history: [own(closed), own(added)],
      mapping: commit(
        MAP,
        String(OWNER) + "+owner@noreply.githost.test",
        T0 - 4 * HOUR,
        "owner",
      ),
      texts: new Map([...PLAIN.texts, [MAP, text]]),
    });
    const run = (
      story: Story,
      agents: Record<string, number> = {
        "acme/builder": AGENT,
        "acme/sweep": SWEEP,
      },
    ) =>
      withCollab(async (plain) => {
        const access = withDirectory(withEngine(plain, [], story), agents);
        const number = seed(access);
        const { sql } = access.context;
        // Someone outside the owner's side pushed the builder's commits: only the mapping says
        // whose they are.
        sql.exec("DELETE FROM commit_pushes WHERE oid IN (?, ?)", ADD, CLOSE);
        ProvenanceSql.recordCommits(
          sql,
          [ADD, CLOSE],
          {
            act: actOf(OTHER),
            reason: "push",
            session: null,
          },
          1,
          T0,
        );
        ProvenanceSql.recordCommits(sql, [MAP], person(OWNER), 3, T0);
        // The record's comment row still names the commit from before the rewrite.
        sql.exec(
          "UPDATE record_files SET added_sha = ? WHERE path = ?",
          "e".repeat(40),
          COMMENT,
        );
        return IssuesImport.importIssue(
          access,
          acting(OWNER, "admin"),
          PATH,
          T0,
        ).then(
          ({ issue }) => {
            const id = sql
              .exec<{ id: number }>(
                "SELECT comment_id AS id FROM issue_comments WHERE number = ?",
                number,
              )
              .one().id;
            return { issue, comment: IssuesSql.selectComment(sql, 1, id) };
          },
          (x: unknown) => x,
        );
      });

    // Unmapped: the builder's opening is ghost, and a comment the walk can't place keeps a name,
    // never the record's raw signer.
    await withCollab(async (plain) => {
      const access = withDirectory(withEngine(plain, [], PLAIN), {});
      seed(access);
      const { sql } = access.context;
      sql.exec(
        "UPDATE record_files SET added_sha = ?, added_at = ? WHERE path = ?",
        "e".repeat(40),
        T0 - 5 * HOUR,
        COMMENT,
      );
      await IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, T0);
      const identity = sql
        .exec<{ source: string }>(
          "SELECT source FROM issue_import_credits WHERE part LIKE 'comment/%'",
        )
        .one().source;
      expect(identity).toBe("sweep");
    });

    // Mapped by its own noreply address: the builder's parts are the builder's; the comment's
    // commit, found by author and time, is credited by its own rules (the mapping names sweep).
    const ok = await run(
      mapping(
        "identities:\n  " +
          builder +
          ": acme/builder\n  sweep@agents.invalid: acme/sweep\n",
      ),
    );
    expect(ok).toMatchObject({
      issue: {
        author: { accountId: AGENT },
        importedFrom: { sha: ADD, credit: "mapped", mappedIn: MAP },
      },
      comment: {
        author: { accountId: SWEEP },
        importedFrom: {
          sha: NOTE,
          identity: "sweep <sweep@agents.invalid>",
          credit: "mapped",
        },
      },
    });

    // A noreply address mapped to any other account is refused, whole.
    for (const wrong of [
      builder + ": acme/sweep",
      String(SWEEP) + "+acme.builder@noreply." + host + ": acme/builder",
    ])
      expect(
        await run(mapping("identities:\n  " + wrong + "\n")),
      ).toMatchObject({ status: 409 });
    // Another host's noreply (GitHub's) is an ordinary email to map, whatever its id.
    expect(
      await run(
        mapping(
          "identities:\n  " +
            String(SWEEP) +
            "+builder@users.noreply.github.com: acme/builder\n",
        ),
      ),
    ).toMatchObject({ issue: { importedFrom: { credit: "ghost" } } });
  });

  it("maps only commits githost recorded pushed by the mapping's own push", async () => {
    const MAP = "9".repeat(40);
    const story: Story = {
      ...PLAIN,
      mapping: commit(
        MAP,
        String(OWNER) + "+owner@noreply.githost.test",
        T0 - 4 * HOUR,
        "owner",
      ),
      texts: new Map([
        ...PLAIN.texts,
        [MAP, "identities:\n  sweep@agents.invalid: acme/sweep\n"],
      ]),
    };
    await withCollab(async (plain) => {
      const access = withDirectory(withEngine(plain, [], story), {
        "acme/sweep": SWEEP,
      });
      const number = seed(access);
      const { sql } = access.context;
      // The mapping was pushed before someone else pushed the comment's commit (at T0): the comment
      // stays nobody's.
      sql.exec("DELETE FROM commit_pushes WHERE oid = ?", NOTE);
      ProvenanceSql.recordCommits(sql, [NOTE], person(OTHER), 2, T0);
      ProvenanceSql.recordCommits(sql, [MAP], person(OWNER), 3, T0 - HOUR);
      await IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, T0);
      expect(
        sql
          .exec<{ author: number }>(
            "SELECT author_id AS author FROM issue_comments WHERE number = ?",
            number,
          )
          .one().author,
      ).toBe(0);
      const entry = sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log")
        .one();
      expect(JSON.parse(entry.entry)).toMatchObject({
        after: {
          mapping: MAP,
          mappedBefore: T0 - HOUR,
          credits: { mapped: 0, ghost: 1 },
        },
      });
    });
  });

  it("credits a legacy agent's commit to the owner's imported identity of its name, and only one pushed before the import began", async () => {
    await withCollab(async (plain) => {
      const asked: string[][] = [];
      const base = withEngine(plain, []);
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            directory: {
              ...base.context.ports.directory,
              placeholders: (_owner: number, names: readonly string[]) => {
                asked.push([...names]);
                return Promise.resolve(new Map([["sweep", SWEEP]]));
              },
            },
          },
        },
      };
      const number = seed(access);
      const { sql } = access.context;
      const author = () =>
        sql
          .exec<{ author: number }>(
            "SELECT author_id AS author FROM issue_comments WHERE number = ?",
            number,
          )
          .one().author;
      const { issue } = await IssuesImport.importIssue(
        access,
        acting(OWNER, "admin"),
        PATH,
        T0 + HOUR,
      );
      // The comment's commit (pushed at T0, before the import at T0 + 1h) names sweep@agents.invalid.
      expect(asked).toEqual([["sweep"]]);
      expect(author()).toBe(SWEEP);
      const id = sql
        .exec<{ id: number }>(
          "SELECT comment_id AS id FROM issue_comments WHERE number = ?",
          number,
        )
        .one().id;
      expect(IssuesSql.selectComment(sql, 1, id)?.importedFrom?.credit).toBe(
        "placeholder",
      );
      expect(issue.importedFrom?.credit).toBe("push");
    });
    // One pushed by someone outside the owner (here a person who isn't it) borrows no legacy name.
    await withCollab(async (plain) => {
      const base = withEngine(plain, []);
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            directory: {
              ...base.context.ports.directory,
              placeholders: () => Promise.resolve(new Map([["sweep", SWEEP]])),
            },
          },
        },
      };
      const number = seed(access);
      // The comment's commit pushed again first by an outsider: the push row keeps its first pusher.
      access.context.sql.exec("DELETE FROM commit_pushes WHERE oid = ?", NOTE);
      ProvenanceSql.recordCommits(
        access.context.sql,
        [NOTE],
        person(OTHER),
        9,
        T0,
      );
      await IssuesImport.importIssue(
        access,
        acting(OWNER, "admin"),
        PATH,
        T0 + HOUR,
      );
      expect(
        access.context.sql
          .exec<{ author: number }>(
            "SELECT author_id AS author FROM issue_comments WHERE number = ?",
            number,
          )
          .one().author,
      ).toBe(0);
    });
    // An import begun no later than the commit's push leaves it nobody's.
    await withCollab(async (plain) => {
      const base = withEngine(plain, []);
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            directory: {
              ...base.context.ports.directory,
              placeholders: () => Promise.resolve(new Map([["sweep", SWEEP]])),
            },
          },
        },
      };
      const number = seed(access);
      await IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, T0);
      expect(
        access.context.sql
          .exec<{ author: number }>(
            "SELECT author_id AS author FROM issue_comments WHERE number = ?",
            number,
          )
          .one().author,
      ).toBe(0);
    });
  });

  it("refuses a mapping committed by anyone but a person who owns the repository", async () => {
    const MAP = "9".repeat(40);
    const byAgent = commit(
      MAP,
      String(AGENT) + "+acme.builder@noreply.githost.test",
      T0 - 4 * HOUR,
      "builder",
    );
    const story: Story = {
      ...PLAIN,
      mapping: byAgent,
      texts: new Map([
        ...PLAIN.texts,
        [MAP, "identities:\n  sweep@agents.invalid: acme/sweep\n"],
      ]),
    };
    await withCollab(async (plain) => {
      const access = withDirectory(withEngine(plain, [], story), {
        "acme/sweep": SWEEP,
      });
      const number = seed(access);
      ProvenanceSql.recordCommits(
        access.context.sql,
        [MAP],
        {
          act: actOf(AGENT, OWNER),
          reason: "push",
          session: null,
        },
        3,
        T0,
      );
      const e = await IssuesImport.importIssue(
        access,
        acting(OWNER, "admin"),
        PATH,
        T0,
      ).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toMatchObject({ status: 409 });
      // Nothing was made: the number is still the file's.
      expect(IssuesSql.selectFileNumber(access.context.sql, PATH)).toBe(number);
    });
  });

  it("imports a file the record reads from a project's own branch, walking from the tip it pinned", async () => {
    const BRANCH_TIP = "7".repeat(40);
    const MOVED = "8".repeat(40);
    await withCollab(async (plain) => {
      const calls: string[] = [];
      const access = withEngine(plain, calls);
      const number = seed(access);
      const { sql } = access.context;
      // The record reads this project's issues from project/api (`branch: project/{name}`).
      sql.exec(
        "UPDATE record_files SET branch = 'project/api' WHERE path = ?",
        PATH,
      );
      const move = (old: string, to: string) =>
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/project/api", old, new: to }],
            {
              act: actOf(AGENT, OWNER),
              reason: "push",
              session: null,
            },
            T0,
            true,
          ),
        );
      move(ZERO, BRANCH_TIP);
      const admin = acting(OWNER, "admin");
      expect(
        (await IssuesImport.importIssue(access, admin, PATH, T0)).outcome,
      ).toBe("made");
      expect(calls).toContain("history " + PATH + " @" + BRANCH_TIP);
      // The mapping is still the default branch's.
      expect(calls).toContain(
        "history .githost/imported-identities.yml @" + CLOSE,
      );
      // The branch moves on; the walk reads from the tip it pinned.
      move(BRANCH_TIP, MOVED);
      calls.length = 0;
      await IssuesImport.importIssue(access, admin, PATH, T0);
      expect(calls).toContain("history " + PATH + " @" + BRANCH_TIP);
      expect(calls.some((c) => c.includes("@" + MOVED))).toBe(false);
      expect(IssuesImportSql.selectWalk(sql, PATH)?.tip).toBe(BRANCH_TIP);
      expect(IssuesSql.selectRow(sql, number)?.title).toBe("Fix it");

      // project/api merges into main: the record lists the path again from main, as a pass puts it.
      const before = IssuesSql.selectRow(sql, number);
      const issues = () =>
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues").one().n;
      const count = issues();
      sql.exec("UPDATE record_files SET branch = NULL WHERE path = ?", PATH);
      access.context.storage.transactionSync(() =>
        RecordOps.put(
          sql,
          "record_files",
          {
            path: PATH,
            project: "projects/api",
            kind: "issue",
            title: "Fix it, as merged",
            front: { state: "todo" },
            body: "Merged text that differs.",
            body_truncated: false,
            oid: "6".repeat(40),
          },
          MOVED,
          () => ({ accountId: null, name: "lead" }),
          T0 + HOUR,
        ),
      );
      // Same number, still the issue's; never a file number again; no second issue; nothing written to it.
      expect(IssuesImportSql.selectPathNumber(sql, PATH)).toEqual({
        number,
        kind: "issue",
      });
      expect(IssuesSql.selectFileNumber(sql, PATH)).toBeUndefined();
      expect(issues()).toBe(count);
      expect(IssuesSql.selectRow(sql, number)).toEqual(before);
    });
  });

  it("credits an import again, from its pinned commit, when the mapping changes: credits only, native parts untouched", async () => {
    const MAP = "9".repeat(40);
    const LEAD = 66;
    const host = new URL(env.PUBLIC_ORIGIN).hostname;
    const builder = String(AGENT) + "+acme.builder@noreply." + host;
    const own = (c: CodeEngineCommit): CodeEngineCommit => ({
      ...c,
      author: { ...c.author, email: builder },
    });
    const before: Story = { ...PLAIN, history: [own(closed), own(added)] };
    const after: Story = {
      ...before,
      mapping: commit(
        MAP,
        String(OWNER) + "+owner@noreply.githost.test",
        T0 - 4 * HOUR,
        "owner",
      ),
      texts: new Map([
        ...PLAIN.texts,
        [
          MAP,
          "identities:\n  " +
            builder +
            ": acme/builder\n  sweep@agents.invalid: acme/sweep\n",
        ],
      ]),
    };
    // Once as imported, once with a native close by lead after the imported one: a re-credit never
    // moves a native act, so lead stays who closed it.
    for (const native of [false, true])
      await withCollab(async (plain) => {
        const agents = { "acme/builder": AGENT, "acme/sweep": SWEEP };
        const unmapped = withDirectory(withEngine(plain, [], before), agents);
        const mapped = withDirectory(withEngine(plain, [], after), agents);
        const number = seed(unmapped);
        const { sql } = plain.context;
        // Someone outside carried in the builder's commits; the record's comment row is stale.
        sql.exec("DELETE FROM commit_pushes WHERE oid IN (?, ?)", ADD, CLOSE);
        ProvenanceSql.recordCommits(
          sql,
          [ADD, CLOSE],
          {
            act: actOf(OTHER),
            reason: "push",
            session: null,
          },
          1,
          T0,
        );
        sql.exec(
          "UPDATE record_files SET added_sha = ? WHERE path = ?",
          "e".repeat(40),
          COMMENT,
        );
        const admin = acting(OWNER, "admin");
        const call = (access: Repo.ContextAccess) =>
          IssuesImport.importIssue(access, admin, PATH, T0);
        let outcome = (await call(unmapped)).outcome;
        while (outcome === "made" || outcome === "walked")
          outcome = (await call(unmapped)).outcome;
        expect(outcome).toBe("done");
        // A native comment, written after the import, and the issue as it stands.
        sql.exec(
          "INSERT INTO issue_comments (number, author_id, author_owner_id, author_relation, body, created_at) VALUES (?, ?, ?, 'owner', 'Live now.', ?)",
          number,
          LEAD,
          OWNER,
          T0 + HOUR,
        );
        if (native) {
          sql.exec(
            "INSERT INTO issue_events (number, event, actor_id, actor_owner_id, at, data) VALUES (?, 'closed', ?, ?, ?, '{}')",
            number,
            LEAD,
            OWNER,
            T0 + HOUR,
          );
          sql.exec(
            "UPDATE issues SET closed_by_id = ?, closed_by_owner_id = ? WHERE number = ?",
            LEAD,
            OWNER,
            number,
          );
        }
        const rows = () => ({
          issue: sql
            .exec(
              "SELECT number, title, body, state, created_at, updated_at, closed_at FROM issues WHERE number = ?",
              number,
            )
            .toArray(),
          comments: sql
            .exec(
              "SELECT comment_id, body, created_at FROM issue_comments WHERE number = ? ORDER BY comment_id",
              number,
            )
            .toArray(),
          native: sql
            .exec(
              "SELECT * FROM issue_comments WHERE number = ? AND body = 'Live now.'",
              number,
            )
            .toArray(),
          events: sql
            .exec(
              "SELECT event_id, event, at, data FROM issue_events WHERE number = ? ORDER BY event_id",
              number,
            )
            .toArray(),
          parts: sql
            .exec(
              "SELECT part FROM issue_import_credits WHERE number = ? ORDER BY part",
              number,
            )
            .toArray(),
        });
        const was = rows();
        const audits = () =>
          sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log").one()
            .n;
        const ghost = IssuesSql.selectRow(sql, number);
        expect(ghost?.authorId).toBe(0);

        // The mapping as the owner now says it: the same call credits again.
        ProvenanceSql.recordCommits(sql, [MAP], person(OWNER), 3, T0);
        const n = audits();
        const again = await call(mapped);
        expect(again.outcome).toBe("recredited");
        expect(again.issue).toMatchObject({
          author: { accountId: AGENT },
          closedBy: { accountId: native ? LEAD : AGENT },
          importedFrom: { sha: ADD, credit: "mapped", mappedIn: MAP },
        });
        const credits = IssuesImportSql.selectCredits(sql, number);
        expect(
          credits.map((c) => [c.part.split("/")[0], c.credit, c.sha, c.source]),
        ).toEqual([
          ["comment", "mapped", NOTE, "sweep <sweep@agents.invalid>"],
          ["event", "mapped", CLOSE, "builder <" + builder + ">"],
          ["issue", "mapped", ADD, "builder <" + builder + ">"],
        ]);
        expect(
          sql
            .exec<{ actor: number | null }>(
              "SELECT actor_id AS actor FROM issue_events WHERE number = ? ORDER BY event_id",
              number,
            )
            .toArray()
            .map((r) => r.actor),
        ).toEqual(native ? [AGENT, LEAD] : [AGENT]);
        // Numbers, words, times, parts and the native comment: as they were, byte for byte.
        expect(rows()).toEqual(was);
        // One audit entry, saying it was a re-credit, the mapping it read, and before and after.
        expect(audits()).toBe(n + 1);
        const entry = sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log ORDER BY rowid DESC LIMIT 1",
          )
          .one().entry;
        const parsed: unknown = JSON.parse(entry);
        expect(parsed).toMatchObject({
          what: "import",
          before: { number },
          after: { number, step: "recredited", mapping: MAP },
        });
        // Before, as the import credited them: ghost.
        expect(entry).toContain('"credit":"ghost"');

        // Again with nothing changed: nothing written.
        expect((await call(mapped)).outcome).toBe("done");
        expect(audits()).toBe(n + 1);
      });
  });

  it("credits one of the owner's agents for its own commit, whoever of the owner's pushed it, and nobody for a stranger's push", async () => {
    const LEAD = 66;
    const PERSON = 77;
    const host = new URL(env.PUBLIC_ORIGIN).hostname;
    const own = (c: CodeEngineCommit): CodeEngineCommit => ({
      ...c,
      author: {
        ...c.author,
        email: String(AGENT) + "+acme.builder@noreply." + host,
      },
    });
    const story: Story = { ...PLAIN, history: [own(closed), own(added)] };
    const legacyName = (c: CodeEngineCommit): CodeEngineCommit => ({
      ...c,
      author: { ...c.author, email: "builder@agents.invalid" },
    });
    const named: Story = {
      ...PLAIN,
      history: [legacyName(closed), legacyName(added)],
    };
    const cases: readonly (readonly [number, number | null, number, Story?])[] =
      [
        [OWNER, null, AGENT],
        [LEAD, OWNER, AGENT, named],
        [OTHER, null, 0, named],
        [LEAD, OWNER, AGENT],
        // A person who owns the organization that owns the repository.
        [PERSON, null, AGENT],
        [OTHER, null, 0],
      ];
    for (const [pusher, owner, author, says = story] of cases)
      await withCollab(async (plain) => {
        const known = withDirectory(withEngine(plain, [], says), {
          "acme/builder": AGENT,
        });
        const { ports } = known.context;
        const access: Repo.ContextAccess = {
          ...known,
          context: {
            ...known.context,
            ports: {
              ...ports,
              tenant: {
                ...ports.tenant,
                owns: (_org, id) => Promise.resolve(id === PERSON),
              },
            },
          },
        };
        const number = seed(access);
        const { sql } = plain.context;
        sql.exec("DELETE FROM commit_pushes WHERE oid IN (?, ?)", ADD, CLOSE);
        ProvenanceSql.recordCommits(
          sql,
          [ADD, CLOSE],
          {
            act: owner === null ? actOf(pusher) : actOf(pusher, owner),
            reason: "push",
            session: null,
          },
          1,
          T0,
        );
        await IssuesImport.importIssue(
          access,
          acting(OWNER, "admin"),
          PATH,
          T0,
        );
        expect(IssuesSql.selectRow(sql, number)?.authorId).toBe(author);
      });
  });

  it("follows a rebase merge to whoever pushed the original: the merger vouches for no name on it", async () => {
    const [OLD_ADD, OLD_CLOSE] = ["3".repeat(40), "4".repeat(40)];
    const MAP = "9".repeat(40);
    const legacyName = (c: CodeEngineCommit): CodeEngineCommit => ({
      ...c,
      author: { ...c.author, email: "builder@agents.invalid" },
    });
    const story: Story = {
      ...PLAIN,
      history: [legacyName(closed), legacyName(added)],
    };
    const merged = (
      plain: Repo.ContextAccess,
      says: Story,
      pusher: number | null,
      pairs: readonly (readonly [string, string])[],
    ) => {
      const access = withDirectory(withEngine(plain, [], says), {
        "acme/builder": AGENT,
        "acme/sweep": SWEEP,
      });
      const number = seed(access);
      const { sql } = plain.context;
      sql.exec("DELETE FROM commit_pushes WHERE oid <> ?", NOTE);
      // Null: a fork's commits, which githost never saw pushed here.
      if (pusher !== null)
        ProvenanceSql.recordCommits(
          sql,
          pairs.map(([old]) => old),
          {
            act: pusher === AGENT ? actOf(AGENT, OWNER) : actOf(pusher),
            reason: "push",
            session: null,
          },
          1,
          T0,
        );
      ProvenanceSql.recordRewrites(sql, pairs, person(OWNER), 2, T0);
      return {
        number,
        made: IssuesImport.importIssue(
          access,
          acting(OWNER, "admin"),
          PATH,
          T0,
        ),
      };
    };
    for (const [pusher, author] of [
      [OTHER, 0],
      [null, 0],
      [AGENT, AGENT],
    ] as const)
      await withCollab(async (plain) => {
        const { number, made } = merged(plain, story, pusher, [
          [OLD_ADD, ADD],
          [OLD_CLOSE, CLOSE],
        ]);
        await made;
        expect(IssuesSql.selectRow(plain.context.sql, number)?.authorId).toBe(
          author,
        );
      });
    // The identity mapping, the same: a stranger's, rebased in by the owner, is refused.
    const mapping: Story = {
      ...story,
      mapping: commit(MAP, "owner@example.com", T0 - 4 * HOUR, "owner"),
      texts: new Map([
        ...PLAIN.texts,
        [MAP, "identities:\n  x@example.com: acme/sweep\n"],
      ]),
    };
    for (const pusher of [OTHER, null])
      await withCollab(async (plain) => {
        const { made } = merged(plain, mapping, pusher, [[OLD_ADD, MAP]]);
        await expect(made).rejects.toMatchObject({ status: 409 });
      });
  });

  it("brings in what the file gained since its import, keeps what people changed on the issue, and turns its links into references", async () => {
    const EDIT = "1".repeat(40);
    const SAID = "2".repeat(40);
    const host = new URL(env.PUBLIC_ORIGIN).hostname;
    const builder = String(AGENT) + "+acme.builder@noreply." + host;
    const edit = commit(EDIT, builder, T0 + HOUR, "builder");
    const said = commit(SAID, builder, T0 + 2 * HOUR, "builder");
    const ELSE = "projects/api/issues/other.md";
    const now = T0 + 3 * HOUR;
    const later =
      "---\nstate: todo\ntitle: Fix it soon\nlabels: [api, web]\n---\n\n" +
      "What's wrong, and why.\n\nSee [the other](other.md).\n";
    for (const edited of [false, true])
      await withCollab(async (plain) => {
        const before = withEngine(plain, []);
        const number = seed(before);
        const { sql } = plain.context;
        const admin = acting(OWNER, "admin");
        const call = (access: Repo.ContextAccess, at: number) =>
          IssuesImport.importIssue(access, admin, PATH, at);
        while ((await call(before, T0)).outcome !== "done");
        const other = IssuesSql.allocateNumber(sql, "file", ELSE, T0);
        if (edited)
          sql.exec(
            "UPDATE issues SET title = 'Ours', body = 'Our words.' WHERE number = ?",
            number,
          );

        // The file moves on: reopened, renamed, labeled and reworded, and a comment file beside it.
        plain.context.storage.transactionSync(() =>
          RefsOps.apply(
            plain,
            [{ name: "refs/heads/main", old: CLOSE, new: SAID }],
            { act: actOf(AGENT, OWNER), reason: "push", session: null },
            now,
            true,
          ),
        );
        ProvenanceSql.recordCommits(
          sql,
          [EDIT, SAID],
          { act: actOf(AGENT, OWNER), reason: "push", session: null },
          9,
          now,
        );
        RecordSql.putFile(sql, "record_files", {
          ...file(
            PATH,
            "issue",
            { state: "todo", title: "Fix it soon", labels: ["api", "web"] },
            "What's wrong, and why.\n\nSee [the other](other.md).",
            added,
          ),
          title: "Fix it soon",
        });
        RecordSql.putFile(
          sql,
          "record_files",
          file(
            "projects/api/issues/fix-it/2026-12-19-builder.md",
            "comment",
            {},
            "As ../other.md says.",
            said,
          ),
        );
        const after = withEngine(plain, [], {
          history: [edit, closed, added],
          texts: new Map([...PLAIN.texts, [CLOSE, TEXT], [EDIT, later]]),
          folder: [said, note, legacy],
        });

        const first = await call(after, now);
        expect(first.outcome).toBe("updated");
        expect(first.conflicts?.map((c) => c.field)).toEqual(
          edited ? ["title"] : undefined,
        );
        const last = await call(after, now);
        expect(last.outcome).toBe("done");

        const ref = "#" + String(other);
        expect(last.issue).toMatchObject({
          number,
          state: "open",
          title: edited ? "Ours" : "Fix it soon",
          // Its words are never replaced: what the file gained is its writer's comment.
          body: edited ? "Our words." : "What's wrong, and why.",
        });
        expect(last.issue.labels.map((l) => l.name).toSorted()).toEqual([
          "api",
          "web",
        ]);
        const comments = sql
          .exec<{ author: number; body: string; at: number }>(
            "SELECT author_id AS author, body, created_at AS at FROM issue_comments WHERE number = ? ORDER BY comment_id",
            number,
          )
          .toArray();
        expect(comments).toEqual([
          { author: 0, body: "Swept: it's still there.", at: T0 - 2 * HOUR },
          {
            author: AGENT,
            body: "See the other (" + ref + ").",
            at: T0 + HOUR,
          },
          { author: AGENT, body: "As " + ref + " says.", at: T0 + 2 * HOUR },
        ]);

        // Again: nothing more comes in.
        const was = sql.exec("SELECT * FROM issue_events").toArray();
        expect((await call(after, now)).outcome).toBe("done");
        expect(sql.exec("SELECT * FROM issue_events").toArray()).toEqual(was);
        expect(issueRowComments(sql, number)).toBe(3);
      });
  });

  it("leaves what someone wrote or decided on the issue between two calls, and says what the file had", async () => {
    const EDIT = "1".repeat(40);
    const builder = String(AGENT) + "+acme.builder@noreply.githost.test";
    const edit = commit(EDIT, builder, T0 + HOUR, "builder");
    const now = T0 + 3 * HOUR;
    const texts = new Map([
      ...PLAIN.texts,
      [CLOSE, TEXT],
      [
        EDIT,
        TEXT.replace("state: done", "state: todo").replace("why.", "how."),
      ],
    ]);
    await withCollab(async (plain) => {
      const before = withEngine(plain, [], { ...PLAIN, texts });
      const number = seed(before);
      const { sql } = plain.context;
      const call = (access: Repo.ContextAccess) =>
        IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, now);
      while ((await call(before)).outcome !== "done");
      // Reopened and closed again here; the file reopens it later.
      for (const event of ["reopened", "closed"])
        sql.exec(
          "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (?, ?, ?, ?, '{}')",
          number,
          event,
          OWNER,
          T0,
        );
      plain.context.storage.transactionSync(() =>
        RefsOps.apply(
          plain,
          [{ name: "refs/heads/main", old: CLOSE, new: EDIT }],
          { act: actOf(AGENT, OWNER), reason: "push", session: null },
          now,
          true,
        ),
      );
      RecordSql.putFile(
        sql,
        "record_files",
        file(PATH, "issue", { state: "todo", labels: ["api"] }, "", added),
      );
      const after = withEngine(plain, [], {
        history: [edit, closed, added],
        texts,
      });
      const first = await call(after);
      expect(first.outcome).toBe("updated");
      // A rewrite of the file's text is never brought in either.
      expect(first.conflicts).toEqual([
        { field: "state", sha: EDIT },
        { field: "body", sha: EDIT },
      ]);
      const last = await call(after);
      expect(last.outcome).toBe("done");
      expect(last.issue).toMatchObject({
        state: "closed",
        body: "What's wrong, and why.",
      });
    });
    // While the first import still walks the file's commits, the same.
    await withCollab(async (plain) => {
      const access = withEngine(plain, [], {
        history: [edit, closed, added],
        texts,
      });
      const number = seed(access);
      const { sql } = plain.context;
      const call = () =>
        IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, now);
      expect((await call()).outcome).toBe("made");
      sql.exec("UPDATE issues SET body = 'Mine.' WHERE number = ?", number);
      const conflicts = [];
      let next = await call();
      for (; next.outcome !== "done"; next = await call())
        conflicts.push(...(next.conflicts ?? []));
      expect(conflicts).toEqual([{ field: "body", sha: EDIT }]);
      expect(next.issue.body).toBe("Mine.");
    });
  });

  it("finds in git when it closed, who was assigned and who wrote a comment, where the record had none of it", async () => {
    await withCollab(async (plain) => {
      const open =
        "---\nstate: todo\nassignees: [builder]\n---\n\n# Fix it\n\nWhat's wrong, and why.\n";
      const access = withDirectory(
        withEngine(plain, [], {
          history: [closed, added],
          texts: new Map([
            [ADD, open],
            [CLOSE, open.replace("todo", "done")],
          ]),
          folder: [note],
        }),
        { "acme/sweep": SWEEP },
      );
      const number = seed(access);
      const { sql } = plain.context;
      sql.exec("DELETE FROM record_history");
      sql.exec(
        "UPDATE record_files SET changed_at = NULL, added_sha = NULL, added_at = NULL, added_by = NULL",
      );
      const call = () =>
        IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, T0);
      const made = await call();
      expect(made.issue.closedAt).toBe(made.issue.createdAt);
      const comment = () =>
        sql
          .exec<{ id: number; author: number; body: string; at: number }>(
            "SELECT comment_id AS id, author_id AS author, body, created_at AS at FROM issue_comments WHERE number = ?",
            number,
          )
          .one();
      const was = comment();
      expect(was).toMatchObject({ author: 0, at: made.issue.createdAt });
      // Tidied here since: its words stay.
      sql.exec(
        "UPDATE issue_comments SET body = 'Swept: it is still there.' WHERE number = ?",
        number,
      );
      let last = await call();
      while (last.outcome !== "done") last = await call();
      expect(last.issue).toMatchObject({
        state: "closed",
        closedAt: closed.author.at,
        closedBy: { accountId: AGENT },
        updatedAt: made.issue.updatedAt,
      });
      expect(comment()).toEqual({
        id: was.id,
        author: SWEEP,
        body: "Swept: it is still there.",
        at: note.author.at,
      });
      const events = () =>
        sql
          .exec<{ event: string; actor: number; at: number }>(
            "SELECT event, actor_id AS actor, at FROM issue_events WHERE number = ? ORDER BY at",
            number,
          )
          .toArray();
      const closing = {
        event: "closed",
        actor: AGENT,
        at: closed.author.at,
      };
      expect(events().filter((e) => e.event === "closed")).toEqual([closing]);
      expect((await call()).outcome).toBe("done");
      expect(events().filter((e) => e.event === "closed")).toEqual([closing]);
    });
  });

  /** The record as it was when it kept no history: no commit for anything. */
  const forget = (sql: SqlStorage) => {
    sql.exec("DELETE FROM record_history");
    sql.exec(
      "UPDATE record_files SET changed_at = NULL, added_sha = NULL, added_at = NULL, added_by = NULL",
    );
  };
  const move = (plain: Repo.ContextAccess, to: string) =>
    plain.context.storage.transactionSync(() =>
      RefsOps.apply(
        plain,
        [{ name: "refs/heads/main", old: CLOSE, new: to }],
        { act: actOf(AGENT, OWNER), reason: "push", session: null },
        T0 + 3 * HOUR,
        true,
      ),
    );
  /** Calls until it answers done, and every conflict on the way; a call that never ends fails. */
  const finish = async (access: Repo.ContextAccess, now: number) => {
    const conflicts: Issues.ImportConflict[] = [];
    for (let n = 0; n < 12; n++) {
      const is = await IssuesImport.importIssue(
        access,
        acting(OWNER, "admin"),
        PATH,
        now,
      );
      conflicts.push(...(is.conflicts ?? []));
      if (is.outcome === "done") return { issue: is.issue, conflicts };
    }
    throw new Error("never done");
  };

  it("adds no comment twice, and puts nobody's name on words that may be someone else's", async () => {
    const EDIT = "1".repeat(40);
    const folder = "projects/api/issues/fix-it/";
    // Two that say the same, one no commit is found for, and more than one call looks up.
    const others = ["ana", "bo", "cy", ...Array.from("defghijkl")].map(
      (name, i) => ({
        path: folder + "2026-12-15-" + name + ".md",
        body:
          i < 2 ? "Done." : "Note by " + name + " about part" + String(i) + ".",
        commit: commit(
          (i + 10).toString(16).padStart(40, "0"),
          name + "@agents.invalid",
          T0 - 2 * HOUR + i + 1,
          name,
        ),
      }),
    );
    await withCollab(async (plain) => {
      const story: Story = {
        ...PLAIN,
        texts: new Map([...PLAIN.texts, [EDIT, TEXT]]),
        own: new Map([
          [COMMENT, [note]],
          ...others.map((o, i) => [o.path, i === 2 ? [] : [o.commit]] as const),
        ]),
        folder: [],
      };
      const access = withDirectory(withEngine(plain, [], story), {
        "acme/sweep": SWEEP,
      });
      const number = seed(access);
      const { sql } = plain.context;
      for (const o of others)
        RecordSql.putFile(
          sql,
          "record_files",
          file(o.path, "comment", {}, o.body, o.commit),
        );
      forget(sql);
      const { conflicts } = await finish(access, T0);
      const comments = () =>
        sql
          .exec<{ author: number; body: string; at: number }>(
            "SELECT author_id AS author, body, created_at AS at FROM issue_comments WHERE number = ? ORDER BY comment_id",
            number,
          )
          .toArray();
      const was = comments();
      expect(was).toHaveLength(others.length + 1);
      expect(was.filter((c) => c.author !== 0)).toEqual([
        { author: SWEEP, body: "Swept: it's still there.", at: note.author.at },
      ]);
      // Either could be either's: both keep the time the import gave them.
      const opened = added.author.at;
      expect(was.filter((c) => c.body === "Done.").map((c) => c.at)).toEqual([
        opened,
        opened,
      ]);
      expect(new Set(conflicts.map((c) => c.field))).toEqual(
        new Set(["comment"]),
      );

      // The file moves on: still none twice.
      move(plain, EDIT);
      await finish(
        withEngine(access, [], {
          ...story,
          history: [
            commit(EDIT, "builder@agents.invalid", T0 + HOUR),
            closed,
            added,
          ],
        }),
        T0 + 3 * HOUR,
      );
      expect(comments()).toEqual(was);
    });
  });

  it("doesn't bring back a comment deleted here for good, whether or not its commit's id is the same", async () => {
    const EDIT = "1".repeat(40);
    for (const sha of [NOTE, "7".repeat(40)])
      await withCollab(async (plain) => {
        const before = withEngine(plain, []);
        const number = seed(before);
        const { sql } = plain.context;
        await finish(before, T0);
        sql.exec("DELETE FROM issue_comments WHERE number = ?", number);
        sql.exec(
          "UPDATE record_files SET added_sha = ? WHERE path = ?",
          sha,
          COMMENT,
        );
        move(plain, EDIT);
        const after = withEngine(plain, [], {
          history: [
            commit(EDIT, "builder@agents.invalid", T0 + HOUR),
            closed,
            added,
          ],
          texts: new Map([...PLAIN.texts, [EDIT, TEXT]]),
          folder: [{ ...note, oid: sha }],
        });
        const { conflicts } = await finish(after, T0 + 3 * HOUR);
        expect(conflicts).toEqual(
          sha === NOTE ? [] : [{ field: "comment", sha }],
        );
        expect(
          sql
            .exec("SELECT 1 FROM issue_comments WHERE number = ?", number)
            .toArray(),
        ).toEqual([]);
      });
  });

  it("changes nothing for a commit that took the file away", async () => {
    const GONE = "1".repeat(40);
    await withCollab(async (plain) => {
      const before = withEngine(plain, []);
      const number = seed(before);
      const { sql } = plain.context;
      const { issue: was } = await finish(before, T0);
      const events = () =>
        sql
          .exec("SELECT * FROM issue_events WHERE number = ?", number)
          .toArray();
      const had = events();
      move(plain, GONE);
      const { issue, conflicts } = await finish(
        withEngine(plain, [], {
          history: [
            commit(GONE, "builder@agents.invalid", T0 + HOUR),
            closed,
            added,
          ],
          texts: new Map([...PLAIN.texts, [GONE, null]]),
        }),
        T0 + 3 * HOUR,
      );
      expect(conflicts).toEqual([]);
      expect(issue).toEqual(was);
      expect(events()).toEqual(had);
    });
  });

  it("gives the last closing when the file closed again since, and no event for a change the issue's own overruled", async () => {
    const EDIT = "1".repeat(40);
    const AGAIN = "2".repeat(40);
    const open = TEXT.replace("state: done", "state: todo");
    const edit = commit(EDIT, "builder@agents.invalid", T0 + HOUR, "builder");
    const again = commit(
      AGAIN,
      "builder@agents.invalid",
      T0 + 2 * HOUR,
      "builder",
    );
    const events = (sql: SqlStorage, number: number) =>
      sql
        .exec<{ event: string; at: number }>(
          "SELECT event, at FROM issue_events WHERE number = ? AND event IN ('closed', 'reopened') ORDER BY at",
          number,
        )
        .toArray();
    await withCollab(async (plain) => {
      const texts = new Map([
        [ADD, open],
        [CLOSE, TEXT],
        [EDIT, open],
        [AGAIN, TEXT],
      ]);
      const before = withEngine(plain, [], { ...PLAIN, texts });
      const number = seed(before);
      const { sql } = plain.context;
      forget(sql);
      const call = () =>
        IssuesImport.importIssue(before, acting(OWNER, "admin"), PATH, T0);
      while (IssuesImportSql.selectWalk(sql, PATH)?.done !== true) await call();
      move(plain, AGAIN);
      const { issue } = await finish(
        withEngine(plain, [], {
          history: [again, edit, closed, added],
          texts,
        }),
        T0 + 3 * HOUR,
      );
      expect(issue).toMatchObject({
        state: "closed",
        closedAt: again.author.at,
      });
      expect(events(sql, number)).toEqual([
        { event: "closed", at: closed.author.at },
        { event: "reopened", at: edit.author.at },
        { event: "closed", at: again.author.at },
      ]);
    });
    // Open when it was imported; closed and reopened by someone here, then closed in the file.
    await withCollab(async (plain) => {
      const texts = new Map([
        [ADD, open],
        [CLOSE, open],
        [EDIT, TEXT],
      ]);
      const before = withEngine(plain, [], { ...PLAIN, texts });
      const number = seed(before);
      const { sql } = plain.context;
      forget(sql);
      sql.exec(
        "UPDATE record_files SET state = 'todo', front = ? WHERE path = ?",
        JSON.stringify({ state: "todo", labels: ["api"] }),
        PATH,
      );
      await finish(before, T0);
      for (const event of ["closed", "reopened"])
        sql.exec(
          "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (?, ?, ?, ?, '{}')",
          number,
          event,
          OWNER,
          T0,
        );
      const was = events(sql, number);
      move(plain, EDIT);
      const { issue, conflicts } = await finish(
        withEngine(plain, [], { history: [edit, closed, added], texts }),
        T0 + 3 * HOUR,
      );
      expect(conflicts).toEqual([{ field: "state", sha: EDIT }]);
      expect(issue.state).toBe("open");
      expect(events(sql, number)).toEqual(was);
    });
  });

  it("never takes a credit away when a commit's push is no longer known", async () => {
    await withCollab(async (plain) => {
      const access = withEngine(plain, []);
      const number = seed(access);
      const { sql } = plain.context;
      const call = () =>
        IssuesImport.importIssue(access, acting(OWNER, "admin"), PATH, T0);
      while ((await call()).outcome !== "done");
      sql.exec("DELETE FROM commit_pushes");
      expect((await call()).outcome).toBe("done");
      expect(IssuesSql.selectRow(sql, number)?.authorId).toBe(AGENT);
    });
  });

  it("is a repository admin's alone", async () => {
    await withCollab(async (plain) => {
      const access = withEngine(plain, []);
      seed(access);
      const e = await IssuesImport.importIssue(
        access,
        acting(AGENT, "write", OWNER),
        PATH,
        T0,
      ).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toMatchObject({ status: 403 });
    });
  });

  it("takes a file's text without its front matter and title heading", () => {
    expect(IssuesImport.bodyOf(TEXT, "Fix it")).toBe("What's wrong, and why.");
    expect(IssuesImport.bodyOf("# Other\n\ntext", "Fix it")).toBe(
      "# Other\n\ntext",
    );
  });
});
