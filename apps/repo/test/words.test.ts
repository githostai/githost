// What someone edited away or deleted leaves every copy the repository made of it (events/words.ts):
// its own log, which anyone who reads here reads, the timeline, and what it sends
// the Tenant's feed and people's Inboxes. Each case writes a secret, takes it back, and looks for it
// in every row but the one place meant to keep it: the versions an undo reads, which only those who
// could have made the change see. tenant-domain.test.ts has the Tenant's side, and
// tests/system/erased-words.test.ts the whole system's.
import { describe, expect, it } from "vitest";
import type { SqlStorage } from "@cloudflare/workers-types";
import { MODS_ID } from "@githost/directory/read";
import eventTitles from "../migrations/event-titles/0001-out-of-the-log.sql";
import * as EventsSql from "../src/events/events-sql.ts";
import { mentionedBy, replacedTitle, written } from "../src/events/words.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesXref from "../src/issues/issues-xref.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import {
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const SECRET = "hunter2-is-the-password";
const A = "a".repeat(40);
const B = "b".repeat(40);
const owner = acting(OWNER, "admin");

function openIssue(access: Repo.ContextAccess, body = "Badly"): number {
  return IssuesOps.openIssue(
    access,
    owner,
    { create: { title: "It breaks", body }, mentions: [] },
    T0,
  ).number;
}

function openPull(access: Repo.ContextAccess): number {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
  return PullsOps.openPull(
    access,
    owner,
    {
      create: {
        title: "Fix it",
        head: { ref: "fix", oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

/** The tables with the secret in any row, but the versions' and the text itself. */
function tablesWith(sql: SqlStorage, kept: readonly string[]): string[] {
  const tables = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' " +
        "AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray()
    .map((t) => t.name);
  return tables.filter(
    (t) =>
      !t.endsWith("_versions") &&
      !kept.includes(t) &&
      JSON.stringify(
        sql
          .exec(`SELECT * FROM "${t}"`)
          .toArray()
          // A log row's sends are the outbox until the fan-out sends them (EventsSql.sent).
          .map((r) => (t === "repo_events" ? { ...r, sends: null } : r)),
      ).includes(SECRET),
  );
}

/** What the feed shows of each comment or review once the Tenant has applied all it was sent. */
function shown(context: Repo.Context): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of ReplicationOps.pending(context).filter((r) =>
    r.dest.startsWith("tenant:"),
  )) {
    const e = parseEvent(JSON.parse(row.event));
    if (e === null) throw new Error("the Tenant refuses " + row.event);
    if (e.type === "feed/reworded")
      out[e.subject.kind + "/" + e.subject.id] = e.excerpt.text;
    if (e.type === "feed/event") {
      const excerpt: unknown = e.payload.excerpt;
      if (typeof excerpt === "object" && excerpt !== null)
        out[e.subject.kind + "/" + e.subject.id] = String(
          Reflect.get(excerpt, "text"),
        );
      // Nothing else a feed row keeps is anyone's text.
      const { excerpt: _, ...rest } = e.payload;
      expect(JSON.stringify(rest)).not.toContain(SECRET);
    }
  }
  return out;
}

/**
 * The outbox holds what was said until it's sent: in order, so the last word wins (`shown`). It's
 * each log row's sends until the fan-out goes through it, then stream_held for a destination behind.
 */
const SENT = "stream_held";

describe("words taken back leave every copy", () => {
  it("a comment: edited, deleted, and restored", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openIssue(access);
      const post = () =>
        IssuesOps.commentOn(
          access,
          owner,
          { number, body: SECRET, mentions: [] },
          T0 + 1,
        ).commentId;
      const edited = post();
      IssuesOps.editComment(
        access,
        owner,
        { commentId: edited, body: "never mind", mentions: [] },
        T0 + 2,
      );
      const afterEdit = tablesWith(sql, [SENT]);
      const deleted = post();
      IssuesOps.deleteComment(access, owner, deleted, T0 + 3);
      const said = shown(access.context);
      // The tombstone's own row keeps the text for its window, and no read gives it.
      const afterDelete = tablesWith(sql, [SENT, "issue_comments"]);
      IssuesOps.restoreVersion(
        access,
        owner,
        { thingId: "comment/" + String(deleted), version: 1 },
        T0 + 4,
      );
      return {
        edited,
        deleted,
        afterEdit,
        afterDelete,
        said,
        restored: shown(access.context)["issue-comment/" + String(deleted)],
      };
    });
    expect(out.afterEdit).toEqual([]);
    expect(out.afterDelete).toEqual([]);
    expect(out.said).toEqual({
      ["issue-comment/" + String(out.edited)]: "never mind",
      ["issue-comment/" + String(out.deleted)]: "",
    });
    expect(out.restored).toBe(SECRET);
  });

  it("an issue's and a pull request's body", async () => {
    const left = await withCollab((access) => {
      const { sql } = access.context;
      for (const number of [openIssue(access, SECRET), openPull(access)]) {
        for (const body of [SECRET + "!", "never mind"])
          IssuesOps.editIssue(
            access,
            owner,
            { number, patch: { body }, mentions: [] },
            T0 + 1,
          );
      }
      shown(access.context);
      return {
        tables: tablesWith(sql, [SENT]),
        // Told nobody's Inbox the text, edited or not.
        inboxes: ReplicationOps.pending(access.context).filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes(SECRET),
        ).length,
      };
    });
    expect(left).toEqual({ tables: [], inboxes: 0 });
  });

  it("a line comment and a review", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openPull(access);
      const line = {
        path: "a.ts",
        body: SECRET,
        line: 1,
        side: "RIGHT" as const,
      };
      const [edited, deleted] = [1, 2].map(
        (n) =>
          PullsOps.commentOnLine(access, owner, number, line, T0 + n).commentId,
      );
      if (edited === undefined || deleted === undefined)
        throw new Error("two comments");
      const review = PullsOps.submitReview(
        access,
        acting(PERSON, "write"),
        number,
        { event: "COMMENT", body: SECRET },
        T0 + 3,
      ).reviewId;
      PullsOps.editLineComment(access, owner, edited, "never mind", T0 + 4);
      PullsOps.deleteLineComment(access, owner, deleted, T0 + 5);
      PullsOps.editReview(
        access,
        acting(PERSON, "write"),
        number,
        review,
        "",
        T0 + 6,
      );
      return {
        ids: [edited, deleted, review],
        said: shown(access.context),
        left: tablesWith(sql, [SENT, "review_comments"]),
      };
    });
    const [edited, deleted, review] = out.ids;
    expect(out.said).toEqual({
      ["review-comment/" + String(edited)]: "never mind",
      ["review-comment/" + String(deleted)]: "",
      ["review/" + String(review)]: "",
    });
    expect(out.left).toEqual([]);
  });

  it("the log keeps no issue's title: not a rename's, a blocker's, nor a mention's (githost#551)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const open = (title: string, body = ""): number =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title, body }, mentions: [] },
          T0,
        ).number;
      const retitle = (number: number, title: string): void => {
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { title }, mentions: [] },
          T0 + 1,
        );
      };
      const issue = open(SECRET);
      const pull = openPull(access);
      retitle(issue, SECRET + " again");
      retitle(pull, SECRET);
      retitle(pull, "Fix it");
      // It closes, and what it blocked is told.
      const blocked = open("Blocked");
      IssuesOps.unblocked(
        access,
        blocked,
        { number: issue, how: "closed" },
        { accountId: OWNER, ownerId: null },
        T0 + 2,
      );
      // It names another here, and so does one in another repository.
      IssuesOps.commentOn(
        access,
        owner,
        { number: issue, body: "See #" + String(blocked), mentions: [] },
        T0 + 3,
      );
      IssuesXref.received(
        access.context,
        blocked,
        {
          repoId: 77,
          number: 5,
          isPull: false,
          said: { title: SECRET, sentence: "" },
        },
        T0 + 4,
      );
      const events = EventsSql.selectAfter(sql, 0, 200);
      return {
        types: events.map((e) => e.type),
        kept: events.filter((e) => JSON.stringify(e.payload).includes(SECRET)),
        // Whoever shows one still finds it.
        was: events
          .filter(
            (e) => e.type === "issues.edited" || e.type === "pulls.edited",
          )
          .map((e) => replacedTitle(sql, e)),
        by: events
          .filter((e) => e.type === "issues.cross_referenced")
          .map((e) => mentionedBy(sql, e)),
      };
    });
    expect(out.types).toEqual(
      expect.arrayContaining([
        "issues.renamed",
        "pulls.renamed",
        "issues.unblocked",
      ]),
    );
    expect(out.kept).toEqual([]);
    expect(out.was).toEqual([SECRET, "Fix it", SECRET]);
    // One in another repository is told with its title, which nothing here keeps.
    expect(out.by).toEqual([SECRET + " again", ""]);
  });

  it("an event recorded with a title loses it, and says where it's kept (migrations/event-titles)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const number = openIssue(access);
      IssuesOps.editIssue(
        access,
        owner,
        { number, patch: { title: SECRET, body: "Worse" }, mentions: [] },
        T0 + 1,
      );
      IssuesXref.received(
        access.context,
        number,
        {
          repoId: 77,
          number: 5,
          isPull: false,
          said: { title: SECRET, sentence: "" },
        },
        T0 + 2,
      );
      const blocked = openIssue(access);
      IssuesOps.unblocked(
        access,
        blocked,
        { number, how: "closed" },
        null,
        T0 + 3,
      );
      const rows = () =>
        EventsSql.selectAfter(sql, 0, 200).map((e) => ({
          seq: e.seq,
          type: e.type,
          payload: e.payload,
        }));
      const now = rows();
      // As the log held them, and two whose titles aren't an issue's.
      const put = (type: string, set: string): void => {
        sql.exec(
          "UPDATE repo_events SET payload = " + set + " WHERE type = ?",
          type,
        );
      };
      put("issues.opened", "json_object('title', 'It breaks')");
      put(
        "issues.renamed",
        "json_object('event', 'renamed', 'from', 'It breaks', 'to', '" +
          SECRET +
          "')",
      );
      put(
        "issues.edited",
        "json_set(payload, '$.changes.title', json_object('from', 'It breaks'))",
      );
      put(
        "issues.cross_referenced",
        "json_set(json_remove(payload, '$.timeline'), '$.sourceTitle', '" +
          SECRET +
          "')",
      );
      put("issues.unblocked", "json_set(payload, '$.title', '" + SECRET + "')");
      const other = [
        ["issues.milestone_edited", { changes: { title: { from: "Beta" } } }],
        ["runs.completed", { title: "ci workflow run failed" }],
      ] as const;
      for (const [type, payload] of other)
        sql.exec(
          "INSERT INTO repo_events (type, subject_kind, subject_id, payload, at) VALUES (?, 'x', '1', ?, ?)",
          type,
          JSON.stringify(payload),
          T0,
        );
      const before = rows();
      sql.exec(eventTitles);
      const after = rows();
      // Run on a log with none, it changes nothing.
      const { rowsWritten } = sql.exec(eventTitles);
      return { now, before, after, rowsWritten, other };
    });
    expect(out.before.slice(0, out.now.length)).not.toEqual(out.now);
    expect(out.after.slice(0, out.now.length)).toEqual(out.now);
    expect(
      out.after.slice(out.now.length).map((e) => [e.type, e.payload]),
    ).toEqual(out.other);
    expect(out.rowsWritten).toBe(0);
  });

  it("quotes a mod's comment from what it says, not the label githost puts over it (#881)", async () => {
    const label =
      "<sub>**Automatic message, set up by ana** · mod [triage/greet](/a/b)</sub>";
    const said = "The build broke on main.\n\n@mara, can you look?";
    const quoted = await withCollab((access) => {
      const number = openIssue(access);
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number, body: label + "\n\n" + said, mentions: [], now: [] },
        T0,
      );
      const { sql } = access.context;
      const event = {
        subject: { kind: "issue-comment", id: String(commentId) },
        payload: {},
      } as const;
      const person = written(sql, event);
      sql.exec(
        "UPDATE issue_comments SET author_id = ? WHERE comment_id = ?",
        MODS_ID,
        commentId,
      );
      return { person, mod: written(sql, event) };
    });
    expect(quoted.mod?.excerpt).toEqual({ text: said, truncated: false });
    expect(quoted.mod?.passages).toEqual(["@mara, can you look?"]);
    // Somebody who writes the same line themselves is quoted as they wrote it.
    expect(quoted.person?.excerpt.text).toBe(label + "\n\n" + said);
  });
});
