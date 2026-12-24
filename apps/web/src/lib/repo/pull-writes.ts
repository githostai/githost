// The pull request forms' writes (collab-forms.ts PullWrites) on repo's typed clients: reviews and
// line comments on the pulls client, the merge on the merge client, and the queue on the
// merge-queue client. Each write is one call with the viewer's seal
// (onRepo); naming someone (a reviewer asked, a review's @mentions) adds one directory read for
// their ids, and submitting a pending review one more for its drafts, which tell no one until then. A review
// reads the pull request once more, to say so where it isn't on the newest commit.
import type * as Pulls from "@githost/repo/pulls";
import { MAX_REVIEWERS } from "@githost/repo/pulls";
import { pushedSince } from "../earlier-review";
import { short } from "../format";
import { leftOutNotice } from "@githost/rest/bodies";
import { mentionsOf, noOne, repoIssueWrites } from "./collab-writes";
import { typedNames } from "./typed-names";
import { HttpError } from "@githost/lib/http-error";
import * as MergeClient from "@githost/repo/merge-client";
import * as MergeQueueClient from "@githost/repo/merge-queue-client";
import * as PullsClient from "@githost/repo/pulls-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Earlier, LineComment, PullWrites } from "../collab-forms";
import type { Services } from "../services/request";
import { deleteBranch } from "./branch-writes";
import { onRepo } from "./collab";
import type { Posted } from "../sent";
import { sendOnce } from "./send-once";

/** A merge refused for its conflicts, with their paths when the merge box names them. */
export class MergeConflict extends HttpError {
  readonly conflicts: readonly string[];
  constructor(message: string, conflicts: readonly string[]) {
    super({ status: 405, type: "conflict", message });
    this.conflicts = conflicts;
  }
}

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "contract", message });

/** A positive integer from a form's id, or a 422. */
function idOf(raw: string, what: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw refused(`Unknown ${what}.`);
  return n;
}

const sha40 = (x: string | undefined): string | undefined =>
  x !== undefined && /^[0-9a-f]{40}$/.test(x) ? x : undefined;

// A line comment carries the head the form drew its diff at, so it lands on the line that was read:
// repo refuses it (409) once the head has moved, and the form says so in the reader's words.
const lineOf = (c: LineComment): PullsClient.WireLineComment => {
  const commitOid = sha40(c.head);
  return {
    body: c.body,
    path: c.path,
    line: c.line,
    // A whole file has no side.
    ...(c.line === null ? {} : { side: c.side }),
    ...(commitOid !== undefined ? { commitOid } : {}),
  };
};

/**
 * An update of the head branch that repo refused, said for the reader: what stood in the way, that
 * nothing changed, and what to do. Any other refusal (a protected branch, a push hook) as it came.
 */
function updateRefused(e: unknown, method: "merge" | "rebase"): never {
  if (!(e instanceof HttpError)) throw e;
  const say = (message: string): never => {
    throw new HttpError({ status: e.status, type: e.type, message });
  };
  if (/^merge conflict/.test(e.message))
    return say(
      method === "rebase"
        ? "The branch wasn't changed: its commits conflict with the base branch when they're replayed on it. Try a merge commit, or rebase it yourself and push"
        : "The branch wasn't changed: it conflicts with the base branch. Merge or rebase it yourself, resolve the conflicts and push",
    );
  if (e.status === 409 || /^expected head sha/.test(e.message))
    return say(
      "The branch wasn't changed: someone pushed to it while you were looking. Look at the new commits, then update it",
    );
  throw e;
}

/** A line comment refused because the head moved since its diff was read, said for the reader. */
function headMoved(e: unknown): never {
  if (e instanceof HttpError && e.status === 409)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "The branch moved since this diff was drawn, so the comment wasn't posted. Reload Files changed and comment on the new diff",
    });
  throw e;
}

/** What `teams` are called, where the viewer may ask every one to review here: one the Tenant leaves out can't open it. */
async function canAsk(
  s: Services,
  repo: { readonly repoId: number; readonly ownerId: number },
  teams: readonly number[],
): Promise<readonly string[] | undefined> {
  const { TenantDomain } = await s.env();
  const known = await s.withSeal((on) => {
    s.budget.spend("tenant teams to ask");
    return TenantClient.teamsWhich(
      { TenantDomain, token: on ?? undefined },
      { tenantId: repo.ownerId },
      { ids: teams, opens: repo.repoId },
    );
  });
  const called = new Map(known.teams.map((t) => [t.teamId, t.name]));
  const named = teams.flatMap((t) => called.get(t) ?? []);
  return named.length === teams.length ? named : undefined;
}

/** Refused the answer, somebody outside the organization can ask none. Anything else is a failure. */
function notTheirs(e: unknown): undefined {
  if (e instanceof HttpError && (e.status === 403 || e.status === 404))
    return undefined;
  throw e;
}

/** Pull request `number`'s writes in `repo`, as the viewer. */
export function repoPullWrites(
  s: Services,
  repo: {
    readonly repoId: number;
    /** Whose repository it is: its teams are the ones that can be asked. */
    readonly ownerId: number;
    readonly full: string;
  },
  number: number,
): PullWrites {
  const { repoId, full } = repo;
  const lineMade = (made: { readonly commentId: number }): Posted => ({
    kind: "line-comment",
    number,
    made: made.commentId,
  });
  const reviewMade = (made: { readonly reviewId: number }): Posted => ({
    kind: "review",
    number,
    made: made.reviewId,
  });
  /**
   * Which commit a review just given is on, where somebody has pushed since its page was read. The review is made
   * by now, so a read that fails says nothing here rather than that it wasn't; the review form says it still.
   */
  const earlierThan = async (
    r: Pick<Pulls.ReviewVal, "commitOid" | "revision">,
  ): Promise<Earlier | undefined> => {
    const now = await onRepo(s, "repo pull head", (a) =>
      PullsClient.get(a, repoId, number),
    ).catch(() => undefined);
    if (now === undefined) return undefined;
    const since = pushedSince(
      { commit: r.commitOid, revision: r.revision },
      { head: now.head.oid, revision: now.revision },
    );
    return since === undefined ? undefined : { at: short(r.commitOid), since };
  };
  return {
    requestReviewers: async (add, remove) => {
      // One directory read for every name, then a request and a withdrawal (repo's 422 for one
      // who can't review: the author, or someone without read).
      const { typed } = await typedNames(s, repo.full, [
        ...add.people,
        ...remove.people,
      ]);
      const whom = (names: readonly string[]) =>
        names.map((l) => {
          const found = typed.get(l.toLowerCase());
          if (found === undefined) throw refused(noOne([l], repo.full));
          return found;
        });
      const people = whom(add.people);
      const adding = people.map((p) => p.id);
      const removing = whom(remove.people).map((p) => p.id);
      // A form can say any id, and each team asked tells its members. The Tenant answers on the viewer's own seal,
      // so only somebody inside the organization asks one, and only one that can open this (1, as REST does).
      if (adding.length + add.teams.length > MAX_REVIEWERS)
        throw refused(`At most ${String(MAX_REVIEWERS)} reviewers at once.`);
      const asked =
        add.teams.length === 0
          ? []
          : await canAsk(s, repo, add.teams).catch(notTheirs);
      if (asked === undefined)
        throw refused(
          add.teams.length === 1
            ? "That team can't be asked to review here."
            : "One of those teams can't be asked to review here.",
        );
      // Asked first: repo refuses a request whole (the author, or past the most a pull request
      // takes), and by then nobody's request has been withdrawn, so someone is always still asked.
      if (adding.length > 0 || add.teams.length > 0)
        await onRepo(s, "repo request reviewers", (a) =>
          PullsClient.requestReviewers(
            a,
            repoId,
            number,
            { reviewers: adding, teams: add.teams },
            "add",
          ),
        );
      if (removing.length > 0 || remove.teams.length > 0)
        await onRepo(s, "repo withdraw reviewers", (a) =>
          PullsClient.requestReviewers(
            a,
            repoId,
            number,
            { reviewers: removing, teams: remove.teams },
            "remove",
          ),
        );
      return { asked, people: people.map((p) => p.login) };
    },
    comment: (body, sendId) =>
      repoIssueWrites(s, repo, number).comment(body, sendId),
    submitReview: async (r) => {
      const commitOid = sha40(r.head);
      const told = await mentionsOf(s, full, [r.body]);
      const out = await sendOnce(s, reviewMade, () =>
        onRepo(s, "repo review", (a) =>
          PullsClient.submitReview(a, repoId, number, {
            event: r.event,
            ...(r.body !== undefined ? { body: r.body } : {}),
            ...(commitOid !== undefined ? { commitOid } : {}),
            ...(r.base !== undefined && r.base !== "" ? { base: r.base } : {}),
            ...told,
            sentId: r.sendId,
          }),
        ),
      ).catch(headMoved);
      return { id: out.reviewId, earlier: await earlierThan(out) };
    },
    // Repo keeps one pending review per reviewer: the form's id names it, and needn't be sent.
    submitPending: async (_draft, r) => {
      // None when an earlier send of this one went through and its answer was lost: its id says so.
      const drafts = await onRepo(s, "repo pending review", (a) =>
        PullsClient.pendingReview(a, repoId, number),
      ).then(
        (p) => p.comments,
        (e: unknown) => {
          if (e instanceof HttpError && e.status === 404) return [];
          throw e;
        },
      );
      const said = [r.body, ...drafts.map((c) => c.body)];
      const told = await mentionsOf(s, full, said);
      const out = await sendOnce(s, reviewMade, () =>
        onRepo(s, "repo review submit", (a) =>
          PullsClient.submitPending(a, repoId, number, {
            event: r.event,
            ...(r.body !== undefined ? { body: r.body } : {}),
            ...(r.base !== undefined && r.base !== "" ? { base: r.base } : {}),
            ...told,
            sentId: r.sendId,
          }),
        ),
      );
      return {
        id: out.reviewId,
        leftOut: leftOutNotice(said, full),
        earlier: await earlierThan(out),
      };
    },
    // Starts the review where there's none.
    addPending: async (c, sendId) => {
      await sendOnce(
        s,
        (made) => ({ kind: "draft", number, made: made.commentId }),
        () =>
          onRepo(s, "repo review comment", (a) =>
            PullsClient.addPendingComment(a, repoId, number, {
              ...lineOf(c),
              sentId: sendId,
            }),
          ),
        "draft",
      ).catch(headMoved);
    },
    discardPending: async () => {
      await onRepo(s, "repo review discard", (a) =>
        PullsClient.discardPending(a, repoId, number),
      );
    },
    // One draft comment of the viewer's pending review, by its id (pendingOf).
    editPending: async (comment, body, was) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo pending comment edit", (a) =>
        PullsClient.editLineComment(a, repoId, id, body, was),
      );
    },
    deletePending: async (comment) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo pending comment delete", (a) =>
        PullsClient.deletePendingComment(a, repoId, number, id),
      );
    },
    lineComment: async (c, sendId) => {
      const told = await mentionsOf(s, full, [c.body]);
      const out = await sendOnce(
        s,
        lineMade,
        () =>
          onRepo(s, "repo line comment", (a) =>
            PullsClient.commentOnLine(a, repoId, number, {
              ...lineOf(c),
              ...told,
              sentId: sendId,
            }),
          ),
        "posted",
      ).catch(headMoved);
      return { id: out.commentId };
    },
    // A reply takes its parent's path and line.
    reply: async (comment, body, sendId) => {
      const inReplyTo = idOf(comment, "comment");
      const told = await mentionsOf(s, full, [body]);
      const out = await sendOnce(s, lineMade, () =>
        onRepo(s, "repo line reply", (a) =>
          PullsClient.commentOnLine(a, repoId, number, {
            path: "",
            line: 1,
            body,
            inReplyTo,
            ...told,
            sentId: sendId,
          }),
        ),
      );
      return { id: out.commentId };
    },
    editLine: async (comment, body, was) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo line comment edit", (a) =>
        PullsClient.editLineComment(a, repoId, id, body, was),
      );
    },
    deleteLine: async (comment) => {
      const id = idOf(comment, "comment");
      await onRepo(s, "repo line comment delete", (a) =>
        PullsClient.deleteLineComment(a, repoId, id),
      );
    },
    editReview: async (review, body, was) => {
      const id = idOf(review, "review");
      await onRepo(s, "repo review edit", (a) =>
        PullsClient.editReview(a, repoId, number, id, body, was),
      );
    },
    // One review comment's suggestion, committed onto the head branch as the viewer.
    applySuggestion: async (comment) => {
      const id = idOf(comment, "comment");
      const out = await onRepo(s, "repo apply suggestion", (a) =>
        PullsClient.applySuggestions(a, repoId, number, [id]),
      );
      return { sha: out.sha, inFork: out.inFork };
    },
    // The thread a comment is in, marked resolved or open again (the Repo says who may).
    resolve: async (comment, resolved) => {
      const id = idOf(comment, "comment");
      await onRepo(
        s,
        resolved ? "repo thread resolve" : "repo thread unresolve",
        (a) => PullsClient.resolveThread(a, repoId, id, resolved),
      );
    },
    merge: async (m) => {
      const sha = sha40(m.sha);
      try {
        const out = await onRepo(s, "repo merge", (a) =>
          MergeClient.mergePull(a, repoId, number, {
            method: m.method,
            ...(m.title !== undefined ? { commitTitle: m.title } : {}),
            ...(m.message !== undefined ? { commitMessage: m.message } : {}),
            ...(sha !== undefined ? { sha } : {}),
            bypass: m.bypass,
          }),
        );
        return { sha: out.oid };
      } catch (e) {
        // Merged already, by somebody else or by this same press sent twice while nothing answered: repo refuses it as
        // GitHub does, "not mergeable", which reads as if it hadn't been. One more call, only then.
        if (e instanceof HttpError && (e.status === 405 || e.status === 409)) {
          const p = await onRepo(s, "repo pull", (a) =>
            PullsClient.get(a, repoId, number),
          ).catch(() => null);
          if (p !== null && p.merged !== null)
            return {
              sha: p.merged.oid,
              already: p.base.ref.replace(/^refs\/heads\//, ""),
            };
        }
        // A conflict's paths ride on the refusal's body, which the client doesn't keep: the merge
        // box names them (one more call, only then). A box repo refuses to read (gone since, say)
        // leaves the conflict unnamed; anything else is thrown as it came.
        if (!(e instanceof HttpError) || e.type !== "conflict") throw e;
        const box = await onRepo(s, "repo merge box", (a) =>
          MergeClient.readMergeBox(a, repoId, number),
        ).catch((x: unknown) => {
          if (x instanceof HttpError && x.status >= 400 && x.status < 500)
            return null;
          throw x;
        });
        const methods = box?.gate.methods ?? null;
        const paths = methods === null ? [] : methods[m.method].conflicts;
        throw new MergeConflict(e.message, paths);
      }
    },
    baseRef: async () => {
      const p = await onRepo(s, "repo pull", (a) =>
        PullsClient.get(a, repoId, number),
      );
      return p.base.ref.replace(/^refs\/heads\//, "");
    },
    enqueue: async (head) => {
      const expectedHead = sha40(head);
      try {
        const entry = await onRepo(s, "repo enqueue", (a) =>
          MergeQueueClient.enqueue(a, repoId, number, {
            ...(expectedHead !== undefined ? { expectedHead } : {}),
          }),
        );
        return { base: entry.base, position: entry.position };
      } catch (e) {
        // Not ready (or no queue): auto-merge puts it in line once it is.
        if (e instanceof HttpError && e.status === 422) return null;
        throw e;
      }
    },
    // The repository's first allowed method (its merge box): a squash-only repository squashes.
    mergeWhenReady: async () => {
      const box = await onRepo(s, "repo merge box", (a) =>
        MergeClient.readMergeBox(a, repoId, number),
      );
      const method = box.allowed[0] ?? "merge";
      await onRepo(s, "repo auto-merge", (a) =>
        MergeClient.enableAutoMerge(a, repoId, number, { method }),
      );
      const p = await onRepo(s, "repo pull", (a) =>
        PullsClient.get(a, repoId, number),
      );
      return { base: p.base.ref.replace(/^refs\/heads\//, "") };
    },
    setDraft: async (draft) => {
      await onRepo(s, "repo pull draft", (a) =>
        PullsClient.edit(a, repoId, number, { draft }),
      );
    },
    allowMaintainers: async (allow) => {
      const { maintainerCanModify } = await onRepo(
        s,
        "repo pull maintainers",
        (a) =>
          PullsClient.edit(a, repoId, number, { maintainerCanModify: allow }),
      );
      if (maintainerCanModify !== allow)
        throw new HttpError({
          status: 422,
          type: "validation",
          message:
            "Maintainers can't be let into this branch: it's the fork's default branch, or an organization owns the fork, or the fork wasn't made from this repository",
        });
    },
    updateBranch: async ({ method, head }) => {
      const expected = sha40(head);
      const { inFork } = await onRepo(s, "repo update branch", (a) =>
        MergeClient.updateBranch(a, repoId, number, {
          method,
          ...(expected !== undefined ? { expected } : {}),
        }),
      ).catch((e: unknown) => updateRefused(e, method));
      return { inFork };
    },
    deleteHead: async () => {
      // Asked again here: a push since the page was drawn has work the merge didn't.
      const { doneWith } = await onRepo(s, "repo merge box", (a) =>
        MergeClient.readMergeBox(a, repoId, number),
      );
      if (doneWith === null)
        throw new HttpError({
          status: 409,
          type: "conflict",
          message:
            "The branch wasn't deleted: it's gone already, it has changed since it was merged, or something still needs it",
        });
      await deleteBranch(s, repoId, doneWith);
      return doneWith;
    },
    dequeue: async (queued) => {
      if (queued)
        await onRepo(s, "repo dequeue", (a) =>
          MergeQueueClient.dequeue(a, repoId, number),
        );
      else
        await onRepo(s, "repo auto-merge off", (a) =>
          MergeClient.disableAutoMerge(a, repoId, number),
        );
    },
  };
}
