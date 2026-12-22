// Review suggestions applied (pulls-suggest.ts) over real DO SQL, with a fake engine: a comment's
// suggested lines become one commit on the pull request's head, or its next revision.
import type {
  CodeAction,
  CodeActions,
  Granted,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as ForksSql from "../src/forks/forks-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PullsApplied from "../src/pulls/pulls-applied.ts";
import * as PullsSuggest from "../src/pulls/pulls-suggest.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const TREE = "d".repeat(40);

type Rows = [name: string, mode: number, oid: string][];

/** git's blob id for `text`. */
async function blobOid(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${String(body.length)}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const sha = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...sha].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The branch's files, as the engine would read them at its tip. */
interface Fake {
  readonly files: Map<string, { readonly text: string; readonly oid: string }>;
  readonly calls: string[];
  /** Run during a blobs read: a push landing while an apply reads its files. */
  onBlobs?: (() => void) | undefined;
  /** Where a line is at the head asked about; unset, every one is outdated. */
  lines?: ((c: LinesAsk) => CodeActions["lines"]["answer"][number]) | undefined;
}

type LinesAsk = CodeActions["lines"]["params"]["comments"][number];

function rowsOf(fake: Fake, dir: string): Rows | null {
  const prefix = dir === "" ? "" : dir + "/";
  const rows = new Map<string, [string, number, string]>();
  for (const [path, f] of fake.files) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) rows.set(rest, [rest, 0o100644, f.oid]);
    else {
      const name = rest.slice(0, slash);
      rows.set(name, [name, 0o40000, TREE]);
    }
  }
  return rows.size === 0 ? null : [...rows.values()];
}

function engineOf(fake: Fake): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      fake.calls.push(action);
      // Each answer is the engine's JSON for its action, which the caller types.
      if (action === "dirs") {
        const asked = params["dirs"];
        const dirs = Array.isArray(asked) ? asked.map(String) : [];
        const value: CodeActions["dirs"]["answer"] = {
          dirs: Object.fromEntries(dirs.map((d) => [d, rowsOf(fake, d)])),
        };
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      }
      if (action === "lines") {
        const asked = (params as unknown as CodeActions["lines"]["params"])
          .comments;
        const value: CodeActions["lines"]["answer"] = asked.map(
          (c) => fake.lines?.(c) ?? null,
        );
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      }
      if (action === "blobs") {
        fake.onBlobs?.();
        const asked = params["paths"];
        const paths = Array.isArray(asked) ? asked.map(String) : [];
        const value: CodeActions["blobs"]["answer"] = {
          files: paths.map((path) => {
            const f = fake.files.get(path);
            return { path, oid: f?.oid ?? null, text: f?.text ?? null };
          }),
        };
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      }
      return Promise.reject(new Error("unexpected engine call: " + action));
    },
    putPack() {
      fake.calls.push("put");
      return Promise.resolve();
    },
  };
}

function withFake(base: Repo.ContextAccess, fake: Fake): Repo.ContextAccess {
  const { context } = base;
  return {
    ...base,
    context: {
      ...context,
      ports: {
        ...context.ports,
        engine: engineOf(fake),
        tenant: {
          ...context.ports.tenant,
          reserve: () =>
            Promise.resolve({
              ok: true,
              reservationId: "res-1",
              warnings: [],
            }),
        },
      },
    },
  };
}

function owner(): CanAnswer {
  return {
    role: "admin",
    inside: true,
    subject: {
      accountId: OWNER,
      ownerId: null,
      login: "octo",
      kind: "user",
      chain: [],
      app: null,
      via: null,
      viaApp: null,
    },
    pushes: true,
    withheld: [],
    through: null,
    byOrg: false,
    bypass: null,
    bypasser: false,
    skipped: [],
    act: actOf(OWNER, null, { login: "octo", role: "admin" }),
    teams: [],
    on: () => null,
    refs: [],
    paths: pathGate([]),
  };
}

/** Main at A. */
function started(access: Repo.ContextAccess): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old: ZERO, new: A }],
      {
        act: actOf(OWNER),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
}

/** Suggestions applied to a head in this repository. */
async function applyHere(
  ...asked: Parameters<typeof PullsSuggest.applySuggestions>
): Promise<Pulls.Applied> {
  const out = await PullsSuggest.applySuggestions(...asked);
  if ("elsewhere" in out) throw new Error("the head is here");
  return out;
}

async function refused(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("pulls: applying suggestions", () => {
  it("answers the commit to ask a fork for when the head is there, made only on the head it read", async () => {
    const text = "one\ntwo\n";
    const fake: Fake = {
      files: new Map([["a.ts", { text, oid: await blobOid(text) }]]),
      calls: [],
    };
    const B = "b".repeat(40);
    const lent: number[] = [];
    const out = await withCollab(async (plain) => {
      const faked = withFake(plain, fake);
      const access: Repo.ContextAccess = {
        ...faked,
        context: {
          ...faked.context,
          ports: {
            ...faked.context.ports,
            forks: {
              ...unusedForks,
              lend: async (headRepoId) => {
                lent.push(headRepoId);
                return { keys: ["r2002/head.pack"] };
              },
            },
          },
        },
      };
      ForksSql.setNetwork(access.context.sql, 77);
      started(access);
      const admin = acting(OWNER, "admin");
      const n = PullsOps.openPull(
        access,
        admin,
        {
          create: {
            title: "From a fork",
            head: { ref: "wrap", oid: B, repoId: 2002 },
            base: { ref: "main", oid: A, repoId: access.context.entity.repoId },
          },
          mentions: [],
        },
        T0 + 20,
      ).issue.number;
      const { commentId } = PullsOps.commentOnLine(
        access,
        admin,
        n,
        { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
        T0 + 30,
      );
      const answer = await PullsSuggest.applySuggestions(access, owner(), n, {
        ids: [commentId],
      });
      return {
        answer,
        commentId,
        repoId: access.context.entity.repoId,
        number: n,
        head: PullsSql.selectRow(access.context.sql, n)?.headOid,
      };
    });
    expect(out.answer).toEqual({
      elsewhere: {
        repoId: 2002,
        commit: {
          branch: "wrap",
          expect: B,
          message: "Apply suggestion from code review",
          edits: [{ path: "a.ts", content: "one\nTWO\n" }],
          // The fork says so when it tells the base of its push, which then marks the comment.
          applies: {
            repoId: out.repoId,
            number: out.number,
            comments: [out.commentId],
          },
        },
      },
      applied: [out.commentId],
      revision: 2,
    });
    expect(out.head).toBe(B);
    expect(lent).toEqual([2002]);
    expect(fake.calls).toEqual(["blobs"]);
  });

  it("says a suggestion went in already, and as which commit, before or after its comment is outdated", async () => {
    const B = "b".repeat(40);
    const C = "c".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, { files: new Map(), calls: [] });
      const { sql, entity } = access.context;
      started(access);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/wrap', ?)", B);
      const admin = acting(OWNER, "admin");
      const n = PullsOps.openPull(
        access,
        admin,
        {
          create: {
            title: "Wrap",
            head: { ref: "wrap", oid: B, repoId: entity.repoId },
            base: { ref: "main", oid: A, repoId: entity.repoId },
          },
          mentions: [],
        },
        T0 + 20,
      ).issue.number;
      const { commentId } = PullsOps.commentOnLine(
        access,
        admin,
        n,
        { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
        T0 + 30,
      );
      const refused = async (
        applied: string | null,
        line: number | null,
      ): Promise<string> => {
        sql.exec(
          "UPDATE review_comments SET applied_oid = ?, line = ? WHERE comment_id = ?",
          applied,
          line,
          commentId,
        );
        try {
          await PullsSuggest.applySuggestions(access, owner(), n, {
            ids: [commentId],
          });
          return "applied";
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      };
      return [
        await refused(C, null),
        await refused(B, 2),
        await refused(null, null),
      ].map((said) => said.replace(/^comment \d+/, "comment N"));
    });
    expect(out).toEqual([
      "comment N's suggestion was applied already, as " + C,
      "comment N's suggestion was applied already, as " + B,
      "comment N is outdated: its lines have changed since",
    ]);
  });

  it("splices a suggestion's lines, last first, keeping the final newline, and refuses overlaps", () => {
    const text = "one\ntwo\nthree\nfour\n";
    expect(
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 2, lines: ["TWO"] },
        { id: 2, start: 3, end: 4, lines: ["3", "4", "five"] },
      ]),
    ).toBe("one\nTWO\n3\n4\nfive\n");
    // A blank line suggested is a blank line; an empty block deletes the lines.
    expect(
      PullsSuggest.spliced("a.ts", "a\nb", [
        { id: 1, start: 1, end: 1, lines: [""] },
      ]),
    ).toBe("\nb");
    expect(
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 3, lines: [] },
      ]),
    ).toBe("one\nfour\n");
    // A CRLF file stays CRLF, its new lines too.
    expect(
      PullsSuggest.spliced("a.ts", "one\r\ntwo\r\nthree\r\n", [
        { id: 1, start: 2, end: 2, lines: ["2", "two"] },
      ]),
    ).toBe("one\r\n2\r\ntwo\r\nthree\r\n");
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 2, end: 3, lines: ["x"] },
        { id: 2, start: 3, end: 3, lines: ["y"] },
      ]),
    ).toThrow(/overlap/);
    expect(() =>
      PullsSuggest.spliced("a.ts", text, [
        { id: 1, start: 9, end: 9, lines: ["x"] },
      ]),
    ).toThrow(/no longer has/);
    expect(
      PullsApplied.suggestionOf("Try:\n```suggestion\nconst a = 1;\n```\n"),
    ).toEqual(["const a = 1;"]);
    expect(PullsApplied.suggestionOf("Drop:\n```suggestion\n```")).toEqual([]);
    expect(PullsApplied.suggestionOf("Blank:\n```suggestion\n\n```")).toEqual([
      "",
    ]);
    expect(PullsApplied.suggestionOf("No block here.")).toBeNull();
  });

  it("marks what a commit applied once, on a comment that's still there, of a pull headed at that branch", async () => {
    const B = "b".repeat(40);
    const out = await withCollab((access) => {
      const { sql, entity } = access.context;
      const admin = acting(OWNER, "admin");
      const head = { ref: "wrap", oid: B, repoId: entity.repoId };
      const [n = 0, other = 0] = ["main", "next"].map(
        (ref) =>
          PullsOps.openPull(
            access,
            admin,
            {
              create: {
                title: "Wrap",
                head,
                base: { ref, oid: A, repoId: entity.repoId },
              },
              mentions: [],
            },
            T0 + 20,
          ).issue.number,
      );
      const [kept = 0, deleted = 0] = [30, 31].map(
        (at) =>
          PullsOps.commentOnLine(
            access,
            admin,
            n,
            { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
            T0 + at,
          ).commentId,
      );
      sql.exec(
        "UPDATE review_comments SET deleted_at = 1 WHERE comment_id = ?",
        deleted,
      );
      const applied = (): unknown[] =>
        sql
          .exec(
            "SELECT applied_oid AS oid FROM review_comments ORDER BY comment_id",
          )
          .toArray()
          .map((r) => r["oid"]);
      const mark = (ref: string, number: number, commit: string): number => {
        const before = sql
          .exec<{ n: number }>("SELECT total_changes() AS n")
          .one().n;
        PullsApplied.mark(
          sql,
          { repoId: entity.repoId, ref },
          { number, comments: [kept, deleted] },
          commit,
        );
        return (
          sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n -
          before
        );
      };
      const edited = (body: string): null => {
        PullsOps.editLineComment(access, admin, kept, body, T0 + 60);
        return null;
      };
      const C = "c".repeat(40);
      return [
        // Another branch's push, and another pull of the same branch, which these comments aren't on.
        [mark("other", n, C), applied()],
        [mark("wrap", other, C), applied()],
        [mark("wrap", n, C), applied()],
        // Said again, and then applied again as another commit.
        [mark("wrap", n, C), applied()],
        [mark("wrap", n, A), applied()],
        // Its words rewritten, it's the same suggestion; its suggestion rewritten, it isn't.
        [edited("Louder:\n```suggestion\nTWO\n```"), applied()],
        [edited("Louder:\n```suggestion\nTWO!\n```"), applied()],
      ];
    });
    const C = "c".repeat(40);
    expect(out).toEqual([
      [0, [null, null]],
      [0, [null, null]],
      [1, [C, null]],
      [0, [C, null]],
      [1, [A, null]],
      [null, [A, null]],
      [null, [null, null]],
    ]);
  });

  it("refuses a fork's word on more comments than one commit applies", () => {
    const ids = Array.from(
      { length: PullsApplied.MAX_APPLIED + 1 },
      (_, i) => i + 1,
    );
    expect(() =>
      PullsApplied.parseApplies({ number: 1, comments: ids }),
    ).toThrow(/1 to 50 comment ids/);
    expect(
      PullsApplied.parseApplies({ number: 1, comments: ids.slice(1) }).comments,
    ).toHaveLength(PullsApplied.MAX_APPLIED);
  });

  it("commits the suggestions on the head branch, which the pull follows, and refuses what it can't apply", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      calls: [],
    };
    const B = "b".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      started(access);
      const admin = acting(OWNER, "admin");
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/wrap", old: "0".repeat(40), new: B }],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0 + 10,
          true,
        ),
      );
      const n = PullsOps.openPull(
        access,
        admin,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "wrap", oid: B, repoId: access.context.entity.repoId },
            base: { ref: "main", oid: A, repoId: access.context.entity.repoId },
          },
          mentions: [],
        },
        T0 + 20,
      ).issue.number;
      const say = (line: number, body: string) =>
        PullsOps.commentOnLine(
          access,
          admin,
          n,
          { path: "a.ts", line, body },
          T0 + 30,
        ).commentId;
      const good = say(2, "Better:\n```suggestion\nTWO\n```");
      const plainNote = say(3, "No block.");
      const fromLeft = PullsOps.commentOnLine(
        access,
        admin,
        n,
        {
          path: "a.ts",
          line: 3,
          startLine: 1,
          startSide: "LEFT",
          body: "```suggestion\nx\n```",
        },
        T0 + 30,
      ).commentId;
      const leftStart = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [fromLeft] }),
      );
      const longMessage = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, {
          ids: [good],
          message: "x".repeat(PullsSuggest.SUGGEST_MESSAGE_MAX + 1),
        }),
      );
      // A push lands on the head while the apply reads its files: the apply is refused, not
      // committed onto a head its applier never saw.
      const pushed = "c".repeat(40);
      fake.onBlobs = () => {
        fake.onBlobs = undefined;
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/wrap", old: B, new: pushed }],
            {
              act: actOf(OWNER),
              reason: "push",
              session: null,
            },
            T0 + 40,
            true,
          ),
        );
      };
      const raced = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [good] }),
      );
      const racedHead = access.context.storage.transactionSync(
        () => RefsSql.select(access.context.sql, "refs/heads/wrap")?.oid,
      );
      // Back to the head the comments are on, for the apply that lands.
      access.context.storage.transactionSync(() =>
        RefsOps.apply(
          access,
          [{ name: "refs/heads/wrap", old: pushed, new: B }],
          {
            act: actOf(OWNER),
            reason: "push",
            session: null,
          },
          T0 + 50,
          true,
        ),
      );
      const before = PullsSql.selectRow(access.context.sql, n)?.revision ?? 0;
      const none = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [plainNote] }),
      );
      const missing = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [999_999] }),
      );
      fake.calls.length = 0;
      const applied = await applyHere(access, owner(), n, {
        ids: [good],
      });
      const sql = access.context.sql;
      return {
        none,
        missing,
        leftStart,
        longMessage,
        raced,
        racedHead,
        pushed,
        before,
        revision: PullsSql.selectRow(sql, n)?.revision,
        applied,
        good,
        calls: [...fake.calls],
        head: RefsSql.select(sql, "refs/heads/wrap")?.oid,
        pullHead: PullsSql.selectRow(sql, n)?.headOid,
        marked: [good, plainNote].map(
          (id) => PullsSql.selectReviewComment(sql, 1, id)?.applied,
        ),
      };
    });
    // The comment says which commit it went in as, and no other does.
    expect(out.marked).toEqual([out.applied.sha, undefined]);
    expect(out.none).toBe(422);
    expect(out.missing).toBe(404);
    expect(out.leftStart).toBe(422);
    expect(out.longMessage).toBe(422);
    expect(out.raced).toBe(409);
    expect(out.racedHead).toBe(out.pushed);
    // One apply, one new revision: the pull follows the commit once, as a push.
    expect(out.revision).toBe(out.before + 1);
    expect(out.applied.revision).toBe(out.before + 1);
    expect(out.applied.applied).toEqual([out.good]);
    expect(out.head).toBe(out.applied.sha);
    expect(out.pullHead).toBe(out.applied.sha);
    expect(out.calls).toEqual(["blobs", "dirs", "put"]);
  });
  it("takes suggestions on one file one after another, each on its own lines, before the queue has looked at the last (githost#849)", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([["a.ts", { text: a, oid: await blobOid(a) }]]),
      calls: [],
    };
    const B = "b".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      const { sql, entity } = access.context;
      started(access);
      const admin = acting(OWNER, "admin");
      const push = (old: string, next: string, at: number) => {
        access.context.storage.transactionSync(() =>
          RefsOps.apply(
            access,
            [{ name: "refs/heads/wrap", old, new: next }],
            { act: actOf(OWNER), reason: "push", session: null },
            at,
            true,
          ),
        );
      };
      push(ZERO, B, T0 + 10);
      const n = PullsOps.openPull(
        access,
        admin,
        {
          create: {
            title: "Wrap",
            head: { ref: "wrap", oid: B, repoId: entity.repoId },
            base: { ref: "main", oid: A, repoId: entity.repoId },
          },
          mentions: [],
        },
        T0 + 20,
      ).issue.number;
      const say = (line: number, lines: string) =>
        PullsOps.commentOnLine(
          access,
          admin,
          n,
          {
            path: "a.ts",
            line,
            body: "```suggestion\n" + lines + "\n```",
          },
          T0 + 30,
        ).commentId;
      const adds = say(1, "one\none and a half");
      const third = say(3, "THREE");
      const first = await applyHere(access, owner(), n, { ids: [adds] });
      const now = "one\none and a half\ntwo\nthree\n";
      fake.files.set("a.ts", { text: now, oid: await blobOid(now) });
      // As the engine answers: what was applied is null while its commit is in, and the rest moved down.
      fake.lines = (c) =>
        c.applied === null || c.applied === undefined
          ? { start: null, line: c.line + 1 }
          : null;
      // Something else is pushed, so the head is no longer the commit that applied it.
      const other = "d".repeat(40);
      push(first.sha, other, T0 + 50);
      const again = await refused(
        PullsSuggest.applySuggestions(access, owner(), n, { ids: [adds] }),
      );
      fake.calls.length = 0;
      const second = await applyHere(access, owner(), n, { ids: [third] });
      return {
        again,
        calls: [...fake.calls],
        second,
        third,
        head: PullsSql.selectRow(sql, n)?.headOid,
      };
    });
    expect(out.again).toBe(409);
    expect(out.calls).toEqual(["lines", "blobs", "dirs", "put"]);
    expect(out.second.applied).toEqual([out.third]);
    expect(out.head).toBe(out.second.sha);
  });

  it("commits a proposal's suggestion as its next revision, writing no branch (main's refs/for apply)", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      calls: [],
    };
    const B = "b".repeat(40);
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      started(access);
      const admin = acting(OWNER, "admin");
      const n = PullsOps.openProposal(
        access,
        admin,
        { base: "main", topic: "wrap", head: B, title: "Wrap", body: "" },
        T0 + 20,
      );
      const good = PullsOps.commentOnLine(
        access,
        admin,
        n,
        { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
        T0 + 30,
      ).commentId;
      const sql = access.context.sql;
      const before = PullsSql.selectRow(sql, n)?.revision ?? 0;
      const branches = () =>
        RefsSql.selectMany(sql, { prefix: "refs/heads/", after: "", limit: 10 })
          .map((r) => r.name)
          .join(",");
      const refsBefore = branches();
      const applied = await applyHere(access, owner(), n, {
        ids: [good],
      });
      return {
        before,
        applied,
        revision: PullsSql.selectRow(sql, n)?.revision,
        pullHead: PullsSql.selectRow(sql, n)?.headOid,
        refsBefore,
        refsAfter: branches(),
      };
    });
    expect(out.applied.revision).toBe(out.before + 1);
    expect(out.revision).toBe(out.before + 1);
    expect(out.pullHead).toBe(out.applied.sha);
    expect(out.applied.sha).not.toBe("b".repeat(40));
    expect(out.refsAfter).toBe(out.refsBefore);
  });

  it("makes a head that's whoever applied them's, within the credential they applied them with", async () => {
    const a = "one\ntwo\nthree\n";
    const fake: Fake = {
      files: new Map([
        ["STATUS.md", { text: "# Web\n", oid: await blobOid("# Web\n") }],
        ["a.ts", { text: a, oid: await blobOid(a) }],
      ]),
      calls: [],
    };
    const limitedTo = (paths: string[]): CanAnswer => {
      const { act, ...rest } = owner();
      const scopes = [{ source: "this token", paths }];
      return {
        ...rest,
        role: "write",
        paths: pathGate(scopes),
        act: {
          ...act,
          role: "write",
          credential: { ...act.credential, paths: scopes },
        },
      };
    };
    const out = await withCollab(async (plain) => {
      const access = withFake(plain, fake);
      started(access);
      const admin = acting(OWNER, "admin");
      const { sql } = access.context;
      const head = "b".repeat(40);
      let heads = 0;
      const apply = async (topic: string, who: CanAnswer): Promise<unknown> => {
        const base = head.replace(/^./, String(++heads));
        const n = PullsOps.openProposal(
          access,
          admin,
          {
            base: "main",
            topic,
            head: base,
            title: "Wrap",
            body: "",
          },
          T0 + 20,
        );
        const id = PullsOps.commentOnLine(
          access,
          admin,
          n,
          { path: "a.ts", line: 2, body: "```suggestion\nTWO\n```" },
          T0 + 30,
        ).commentId;
        await PullsSuggest.applySuggestions(access, who, n, { ids: [id] });
        const now = PullsSql.selectRow(sql, n)?.headOid ?? "";
        expect(now).not.toBe(base);
        expect(PullsSql.selectReviewComment(sql, 1, id)?.applied).toBe(now);
        const by = PullsSql.selectHeadAct(sql, n, now);
        return [by?.accountId, by?.credential.paths.map((p) => p.paths)];
      };
      return [
        await apply("limited", limitedTo(["a.ts"])),
        await apply("free", owner()),
      ];
    });
    expect(out).toEqual([
      [OWNER, [["a.ts"]]],
      [OWNER, []],
    ]);
  });
});
