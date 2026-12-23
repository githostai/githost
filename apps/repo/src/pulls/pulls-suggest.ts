// Applying review comments' suggestions (POST /pulls/:n/suggestions): the suggested lines written
// over the lines each comment is on, as one commit on the pull's head branch by the applier, with
// the suggesters as co-authors, on the Repo Domain's own commit path (commits-ops.ts commitFiles).
//
// Subrequests, fixed: the engine's lines once for the comments not known to be right at the head (one
// suggestion after another, before pulls/lines has looked at what the first moved), its blobs once, each
// with a fork head's loan, the directory once for
// the suggesters' logins, then commitFiles' own (the Tenant's reserve, the applier's login, and one
// try's ≤ 5: it names the head it expects, so a head that moved meanwhile refuses a second). The commit moves the head through RefsOps.apply, so the pull follows
// it as it follows any push (MergeQueueOps.pushedHead): a new revision, approvals as the branch's
// rule says, and the comments the changed lines outdate.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as CommitsOps from "../commits/commits-ops.ts";
import type * as Commits from "../commits/commits.ts";
import * as GitPropose from "../git/git-propose.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { identityOutside } from "../issues/outside.ts";
import { actingOf } from "../repo/acting.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Pulls from "./pulls.ts";
import { MAX_APPLIED, mark, suggestionOf } from "./pulls-applied.ts";
import * as PullsLines from "./pulls-lines.ts";
import * as PullsSql from "./pulls-sql.ts";

/** A commit message's length, at most, in characters. */
const SUGGEST_MESSAGE_MAX = 10_000;

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** One suggestion on a file: lines `start` to `end` (1-based, inclusive) become `lines`. */
interface Splice {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

/**
 * A file's text with its splices made, last first so earlier line numbers hold. Ranges that overlap
 * or run past the file are refused. The file keeps its line ending (CRLF when it has one) and its
 * final newline, or its lack of one.
 */
function spliced(
  path: string,
  text: string,
  splices: readonly Splice[],
): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const final = text.endsWith(eol);
  const lines = (final ? text.slice(0, -eol.length) : text).split(eol);
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let floor = Number.POSITIVE_INFINITY;
  for (const s of sorted) {
    if (s.end > lines.length)
      fail(
        422,
        "validation",
        `comment ${String(s.id)} is on lines ${path} no longer has`,
      );
    if (s.end >= floor)
      fail(
        422,
        "validation",
        `comment ${String(s.id)}'s lines overlap another suggestion's: apply them one at a time`,
      );
    lines.splice(s.start - 1, s.end - s.start + 1, ...s.lines);
    floor = s.start;
  }
  return lines.join(eol) + (final ? eol : "");
}

/**
 * POST /pulls/:n/suggestions: apply the suggestions in review comments `ids` as one commit on the
 * pull's head branch. `answer` is the caller's contents:write on that branch, or for one in a fork
 * their read here: that's answered with the commit to ask the fork for. Each comment must be on the new
 * side, its lines unchanged at the head.
 */
async function applySuggestions(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  number: number,
  asked: {
    readonly ids: readonly number[];
    readonly message?: string | undefined;
  },
): Promise<Pulls.Applied | Pulls.AppliedElsewhere> {
  const { context } = access;
  const { sql, entity } = context;
  const ids = [...new Set(asked.ids)];
  const written = asked.message?.trim() ?? "";
  if (written.length > SUGGEST_MESSAGE_MAX)
    fail(
      422,
      "validation",
      `commit_message: at most ${String(SUGGEST_MESSAGE_MAX)} characters`,
    );
  if (ids.length === 0 || ids.length > MAX_APPLIED)
    fail(
      422,
      "validation",
      `comments: 1 to ${String(MAX_APPLIED)} review comment ids`,
    );
  const pull =
    PullsSql.selectRow(sql, number) ??
    fail(404, "not-found", `pull request ${String(number)} not found`);
  const issue = IssuesSql.selectRow(sql, number);
  if (pull.mergedAt !== null || issue?.state === "closed")
    fail(422, "validation", "the pull request is closed");
  const here = pull.headRepoId === entity.repoId;
  if (!here && pull.headGoneAt !== null)
    fail(422, "validation", "the head branch doesn't exist");
  // A proposal (refs/for) has no head branch: the commit becomes its next revision, as the author's
  // next push to refs/for would (git-propose.ts).
  const proposal = pull.topic !== null;
  const head = pull.headOid;
  if (
    here &&
    !proposal &&
    RefsSql.select(sql, "refs/heads/" + pull.headRef)?.oid !== head
  )
    fail(409, "conflict", "the head branch has moved: review it and try again");
  const asks = ids.map((id) => {
    const c = PullsSql.selectReviewComment(sql, entity.repoId, id);
    if (c === undefined || c.pull !== number)
      fail(
        404,
        "not-found",
        `review comment ${String(id)} isn't on this pull request`,
      );
    if (c.subject === "file")
      fail(
        422,
        "validation",
        `comment ${String(id)} is on a whole file: there are no lines to apply its suggestion to`,
      );
    if (c.side !== "RIGHT" || (c.startSide !== null && c.startSide !== "RIGHT"))
      fail(
        422,
        "validation",
        `comment ${String(id)} is on the old side of the diff; suggestions apply to the new side`,
      );
    const lines =
      suggestionOf(c.body) ??
      fail(422, "validation", `comment ${String(id)} has no suggestion block`);
    return {
      id,
      path: c.path,
      lines,
      applied: c.applied,
      author: c.author,
      // Where it is at the head, or null: to ask.
      place:
        c.line === null || c.commitOid !== head || c.applied === head
          ? null
          : { line: c.line, startLine: c.startLine },
    };
  });
  const unplaced = asks.filter((c) => c.place === null).map((c) => c.id);
  let places: Awaited<ReturnType<typeof PullsLines.places>>;
  try {
    places = await PullsLines.places(
      context,
      number,
      pull.baseOid,
      head,
      PullsSql.selectLineOrigins(sql, number, unplaced, MAX_APPLIED),
    );
  } catch (error) {
    fail(
      503,
      "unavailable",
      error instanceof Error ? error.message : String(error),
    );
  }
  const comments = asks.map(({ id, path, lines, applied, author, place }) => {
    const at = place ?? places.get(id) ?? null;
    // In already, or its lines changed since: a conflict with what's there now, 409 as for a moved head
    // (docs/api/pulls.md), not a request that could never have worked.
    if (at === null)
      fail(
        409,
        "conflict",
        applied === undefined
          ? `comment ${String(id)} is outdated: its lines have changed since`
          : `comment ${String(id)}'s suggestion was applied already, as ${applied}`,
      );
    const { line: end, startLine } = at;
    return { id, path, start: startLine ?? end, end, lines, author };
  });
  const grant = await codeGrant(
    context,
    answer.subject.accountId,
    "code",
    here ? null : number,
  );
  const read = async (commit: Repo.Oid, paths: readonly string[]) => {
    const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
      grant,
      "blobs",
      { commit, paths: [...paths] },
    );
    if (!r.ok) fail(503, "unavailable", "engine: " + r.message);
    return new Map(r.value.files.map((f) => [f.path, f]));
  };
  const paths = [...new Set(comments.map((c) => c.path))];
  const atHead = await read(head, paths);
  const edits = paths.map((path) => {
    const f = atHead.get(path);
    if (f === undefined || f.oid === null)
      fail(422, "validation", `${path} isn't on the head branch`);
    const text =
      f.text ?? fail(422, "validation", `${path} is too large to change here`);
    return {
      path,
      content: spliced(
        path,
        text,
        comments.filter((c) => c.path === path),
      ),
      // No base: the commit is checked against `expect` on every try, so it lands only on the head
      // these files were read at (an unmoved head means unmoved files).
    };
  });
  // The suggesters, other than the applier, as co-authors: one directory read.
  const me = answer.subject.accountId;
  const others = [
    ...new Set(
      comments.flatMap((c) =>
        c.author.outside === undefined && c.author.accountId !== me
          ? [c.author.accountId]
          : [],
      ),
    ),
  ];
  const outside = new Set(
    comments.flatMap((c) => {
      if (c.author.outside === undefined) return [];
      const who = identityOutside(c.author);
      return [`Co-authored-by: ${who.name} <${who.email}>`];
    }),
  );
  const logins =
    others.length === 0
      ? new Map<Repo.AccountId, string>()
      : await context.ports.directory.logins(others);
  // The same noreply address a commit's own author gets (commits-ops.ts identityOf).
  let host = "localhost";
  try {
    host = new URL(context.env.PUBLIC_ORIGIN).hostname.toLowerCase();
  } catch {
    // An origin that isn't a URL: the noreply host stays localhost.
  }
  const named = others.flatMap((a) => {
    const login = logins.get(a);
    return login === undefined
      ? []
      : [
          "Co-authored-by: " +
            login +
            " <" +
            String(a) +
            "+" +
            login.replace(/\//g, ".") +
            "@noreply." +
            host +
            ">",
        ];
  });
  const trailers = [...named, ...outside];
  const subject =
    written !== ""
      ? written
      : ids.length === 1
        ? "Apply suggestion from code review"
        : "Apply suggestions from code review";
  const message =
    trailers.length === 0 ? subject : subject + "\n\n" + trailers.join("\n");
  // A fork's branch is the fork's to move: the commit to ask it for, made only while the branch is
  // where these files were read. The pull follows it as its next revision.
  if (!here)
    return {
      elsewhere: {
        repoId: pull.headRepoId,
        commit: {
          branch: pull.headRef,
          expect: head,
          message,
          edits,
          applies: { repoId: entity.repoId, number, comments: ids },
        },
      },
      applied: ids,
      revision: pull.revision + 1,
    };
  const onto: CommitsOps.Onto | null = proposal
    ? {
        ref: "refs/pull/" + String(number) + "/head",
        head: (s) => PullsSql.selectRow(s, number)?.headOid ?? null,
        land: (commit, at) => {
          GitPropose.moveProposal(
            access,
            actingOf(access, answer),
            // Its edits are checked against the applier's paths as it's made (commitFiles).
            { number, head: commit, pastPaths: false, addsToHead: true },
            at,
          );
          mark(
            sql,
            { repoId: entity.repoId, ref: pull.headRef },
            { number, comments: ids },
            commit,
          );
        },
      }
    : null;
  const committed = await CommitsOps.commitFiles(
    access,
    answer,
    {
      // A proposal's commit names its base only to check the request; it lands on the pull.
      branch: proposal ? pull.baseRef : pull.headRef,
      expect: head,
      message,
      ...(proposal
        ? {}
        : { applies: { repoId: entity.repoId, number, comments: ids } }),
      edits: edits.map(({ path, content }): Commits.Edit => ({
        path,
        content: new TextEncoder().encode(content),
      })),
    },
    onto,
  );
  // RefsOps.apply moved the pull with its head (pushedHead), or the proposal moved itself, in the
  // commit's own transaction.
  return {
    sha: committed.commit,
    applied: ids,
    revision: PullsSql.selectRow(sql, number)?.revision ?? pull.revision,
  };
}

export { SUGGEST_MESSAGE_MAX, applySuggestions, spliced };
