// What a commit's page reads: the commit with its changes, the pull request it landed as, its checks.
import { commitChecks, type CommitChecks } from "../ci/read.ts";
import type { CodeReads } from "../code/reads.ts";
import type { Services } from "../services/request.ts";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error.ts";
import * as IssuesClient from "@githost/repo/issues-client";
import {
  type AskedFor,
  askedBodies,
  askedIds,
  askedOnPage,
} from "./asked-for.ts";
import { bodies, onRepo, people } from "./collab.ts";
import { commitPulls } from "./read.ts";
import { type WordsChanged, wordsChanged } from "./words-changed.ts";

/**
 * What somebody would have judged a commit by, had its agent asked first (githost#1114): it put this on the default branch
 * by itself, and no pull request brought it.
 */
export interface StraightIn {
  /** The agent, as `owner/name`. */
  readonly by: string;
  /** The push it came in, where others did too: how many, "more than" at most where there are more, and its two ends. */
  readonly push?:
    | {
        readonly others: number;
        readonly atLeast: boolean;
        readonly old: string;
        readonly new: string;
      }
    | undefined;
  /** Undefined where its reader may not read issues, or they can't be read now. */
  readonly asked: AskedFor | undefined;
  readonly words: WordsChanged | "unread" | undefined;
}

export interface CommitRead {
  readonly commit: Awaited<ReturnType<CodeReads["commit"]>>;
  readonly pulls: Awaited<ReturnType<typeof commitPulls>>;
  /** Null when they couldn't be read: the page shows none. */
  readonly checks: CommitChecks | null;
  readonly straightIn?: StraightIn | undefined;
}

/** The end of a commit's message, where "Fixes #3" stands. */
const MESSAGE = 2_000;
/** The commits of a push that are read. */
const PUSHED = 50;
const NOTHING = /^0+$/;

/** At most 9 calls, and none for a commit that a person pushed, or a pull request brought. */
async function straightIn(
  s: Services,
  at: { readonly name: string; readonly repoId: number },
  commit: CommitRead["commit"],
): Promise<StraightIn | undefined> {
  const { push } = commit;
  const [parent, ...others] = commit.parents;
  if (
    push === undefined ||
    push.by.kind !== "agent" ||
    parent === undefined ||
    others.length > 0
  )
    return undefined;
  const code = await s.code();
  const alone =
    NOTHING.test(push.old) || (push.new === commit.oid && push.old === parent);
  // The push's own commits: whether this is one of them, which others came with it, and what they say they're for.
  const together = alone
    ? []
    : await code
        .commits(at.name, { ref: push.new, not: push.old, limit: PUSHED })
        .catch((e: unknown) => {
          // Taken back since, and let go of: what's known is this commit.
          if (e instanceof HttpError || e instanceof ApiError) return [];
          throw e;
        });
  const held = together.some((c) => c.oid === commit.oid);
  // Brought by some other push than the clock says, whose maker isn't known.
  if (!held && push.new !== commit.oid) return undefined;
  const whole = held && together.length > 1;
  const [asked, words] = await Promise.all([
    readAsked(
      s,
      at,
      whole
        ? together.map((c) => c.message.slice(-MESSAGE)).join("\n\n")
        : commit.message,
    ).catch((e: unknown) => {
      if (e instanceof HttpError) return undefined;
      throw e;
    }),
    wordsChanged(code, at.name, {
      number: undefined,
      base: whole ? push.old : parent,
      head: whole ? push.new : commit.oid,
      paths: whole ? undefined : commit.files.map((f) => f.path),
    }),
  ]);
  return {
    by: push.by.login,
    asked,
    words,
    push: whole
      ? {
          others: together.length - 1,
          atLeast: together.length === PUSHED,
          old: push.old,
          new: push.new,
        }
      : undefined,
  };
}

/** What the issues its message closes asked for: that (1), then the people it names (1) and its words as HTML (3). */
async function readAsked(
  s: Services,
  at: { readonly name: string; readonly repoId: number },
  message: string,
): Promise<AskedFor> {
  const asked = await onRepo(s, "repo asked for", (a) =>
    IssuesClient.askedFor(a, at.repoId, {
      text: message.slice(-MESSAGE),
      as: at.name,
    }),
  );
  const [who, html] = await Promise.all([
    people(s, askedIds(asked)),
    asked.requests.length === 0
      ? []
      : bodies(s, { repoId: at.repoId, full: at.name }, askedBodies(asked)),
  ]);
  return askedOnPage(asked, who, html);
}

/** The commit's page reads, side by side: at most eight calls; and for one an agent put on the default branch, straightIn's. */
export async function readCommit(
  s: Services,
  at: {
    readonly name: string;
    readonly repoId: number;
    readonly oid: string;
    readonly from: number | undefined;
    /** Whitespace changes hidden. */
    readonly hidden: boolean;
    /** Load more's place among its checks. */
    readonly checksAfter: string | undefined;
  },
): Promise<CommitRead> {
  const code = await s.code();
  const [commit, pulls, checks] = await Promise.all([
    // Colors that aren't ready come after the page (lib/late-colors.ts).
    code.commit(at.name, at.oid, {
      hl: 1,
      hlWait: 0,
      pull: at.from,
      w: at.hidden,
    }),
    commitPulls(s, at.name, at.oid),
    commitChecks(s, at.repoId, at.oid, at.checksAfter).catch(() => null),
  ]);
  return {
    commit,
    pulls,
    checks,
    straightIn:
      at.from === undefined && pulls.length === 0
        ? await straightIn(s, at, commit)
        : undefined,
  };
}
