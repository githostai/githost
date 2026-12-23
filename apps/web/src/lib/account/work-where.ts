// Where an agent's work is (githost#666): on the default branch, in a pull request, or on a branch of
// its own. From the pull requests and pushes its page already read; how far a branch is from the
// default one is a read of its own (pages/-/read/where.ts), since a comparison can take a while.
import type { GitEvent } from "../api";
import { queueRef } from "../feed.ts";
import { ZERO } from "../format.ts";
import type { AgentPull } from "./agent-pulls.ts";

/** The newest place its work went, and how many other repositories it lately pushed to. */
export type WorkWhere = { readonly elsewhere: number } & (
  | { readonly kind: "pull"; readonly pull: AgentPull }
  | {
      readonly kind: "branch";
      readonly repo: string;
      readonly branch: string;
      readonly at: number;
    }
);

const HEADS = "refs/heads/";

/** A merge moves its base right after the pull request says it merged: that push is the merge. */
const MERGE_MS = 60_000;

/**
 * The newest of its merged pull requests, its open ones by when they were opened (one is moved by
 * anybody's comment, which says nothing of its work), and its own pushes to a branch that's still
 * there. Null where it has none the viewer can see.
 */
export function whereOf(
  pulls: readonly AgentPull[],
  events: readonly GitEvent[],
): WorkWhere | null {
  const gone = new Set<string>();
  const pushes: { repo: string; branch: string; at: number }[] = [];
  for (const e of [...events].sort((a, b) => b.at - a.at)) {
    if (e.type !== "ref.updated" || !e.ref.startsWith(HEADS) || queueRef(e.ref))
      continue;
    const key = `${e.repo} ${e.ref}`;
    if (e.new === ZERO) gone.add(key);
    else if (e.reason === "push" && !gone.has(key))
      pushes.push({
        repo: e.repo,
        branch: e.ref.slice(HEADS.length),
        at: e.at,
      });
  }
  const timed = pulls.flatMap((pull) => {
    const at = pull.state === "open" ? pull.createdAt : pull.mergedAt;
    return pull.state === "closed" || at === undefined ? [] : [{ pull, at }];
  });
  const pull = timed.sort((a, b) => b.at - a.at)[0];
  const push = pushes[0];
  const others = (repo: string): number =>
    new Set(pushes.map((p) => p.repo).filter((r) => r !== repo)).size;
  if (
    pull !== undefined &&
    (push === undefined ||
      push.at <= pull.at + (pull.pull.state === "merged" ? MERGE_MS : 0))
  )
    return {
      kind: "pull",
      pull: pull.pull,
      elsewhere: others(pull.pull.repo),
    };
  return push === undefined
    ? null
    : { kind: "branch", ...push, elsewhere: others(push.repo) };
}

/** What a branch has that the default one lacks, as pages/-/read/where.ts answers it. */
export interface BranchAhead {
  /** The default branch's name. */
  readonly base: string;
  /** Commits on the branch that aren't on the default one. */
  readonly ahead: number;
  /** There are more than were counted. */
  readonly capped: boolean;
  /** The open pull request from the branch. */
  readonly pull: { readonly number: number; readonly title: string } | null;
}

/**
 * What follows "Pushed to `branch`": true however the work got to the default branch, so one squashed
 * in by hand never reads as missing. The commits are what's compared.
 */
export function aheadWords(branch: string, a: BranchAhead): string {
  // The line's lead says it went straight to the default branch: nothing to add.
  if (branch === a.base) return "";
  if (a.ahead === 0) return `All of it is on ${a.base}.`;
  const n = `${a.ahead.toLocaleString("en-US")}${a.capped ? "+" : ""}`;
  return a.ahead === 1 && !a.capped
    ? `1 commit there isn't on ${a.base}.`
    : `${n} commits there aren't on ${a.base}.`;
}
