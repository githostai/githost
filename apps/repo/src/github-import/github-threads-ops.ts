// Which conversations on lines of a pull request were resolved on GitHub (githost#1025), for a copy that has the person's
// token: GitHub says it in GraphQL alone, which answers nobody without one, and not when it was.
//
// - **Only the conversations here are asked about,** those of a few pull requests a step, by how many each has. GitHub
//   counts a GraphQL question by what it could answer, and asked for all of every pull request's it would soon be spent.
// - **They never stop the rest.** Where GitHub won't say, the copy goes on, and its page says of how many it isn't known.
import * as PullsCopied from "../pulls/pulls-copied.ts";
import type * as Repo from "../repo/repo.ts";
import { countItems } from "@githost/lib/row-meter-part";
import * as GithubCode from "./github-code.ts";
import * as GithubImportSql from "./github-import-sql.ts";
import {
  countsOf,
  listAfter,
  type Counts,
  type Missed,
} from "./github-import.ts";
import * as GithubRead from "./github-read.ts";

/** Pull requests asked about at once, and conversations in all, unless one has more. */
const MOST_PULLS = 25;
const MOST_THREADS = 500;
/** Trouble of GitHub's, this many times in a row, leaves the rest unknown. */
const MAX_FAILED = 4;

/** The next few pull requests to ask about, after `after`. */
function nextFew(
  sql: Repo.Context["sql"],
  after: number,
): readonly PullsCopied.Threads[] {
  const few: PullsCopied.Threads[] = [];
  let threads = 0;
  for (const pull of PullsCopied.threadsAfter(sql, after, MOST_PULLS)) {
    if (few.length > 0 && threads + pull.threads > MOST_THREADS) break;
    few.push(pull);
    threads += pull.threads;
  }
  return few;
}

/**
 * The step of a copy that's at this list: one question of GitHub's, or none left. → "token" where that has ended: the copy
 * stops, since what comes next needs it too, and going on with another asks this again.
 */
async function step(
  context: Repo.Context,
  row: GithubImportSql.Row,
  token: string | null,
  send: GithubRead.Send,
): Promise<"token" | undefined> {
  const { sql, storage } = context;
  const repository = GithubRead.repositoryOf(row.repository);
  if (repository === undefined) throw new Error("not a repository's name");
  const after = Number(row.next ?? 0);
  const few = token === null ? [] : nextFew(sql, after);
  const got =
    token === null || few.length === 0
      ? undefined
      : await GithubRead.readThreads(send, repository, token, few, Date.now());
  if (got?.kind === "refused" && got.why === "token") return "token";
  storage.transactionSync(() => {
    const now = Date.now();
    const at = GithubImportSql.select(sql);
    // It may have been stopped, or gone on, while GitHub answered.
    if (
      at?.run !== row.run ||
      at.state !== "running" ||
      at.list !== row.list ||
      at.next !== row.next
    )
      return;
    const go = (
      to: Pick<GithubImportSql.Row, "list" | "next">,
      counts: Partial<Pick<GithubImportSql.Row, "came" | "missed">> = {},
    ): void => {
      GithubImportSql.advance(sql, row.run, row, { ...at, ...counts, ...to });
      GithubCode.queueStep(sql, row.run, now);
    };
    const on = { list: listAfter("threads", token !== null), next: null };
    // How many are marked, kept even where it's none: then it's known.
    const came = (): string =>
      JSON.stringify({
        ...countsOf(at.came),
        threads: PullsCopied.countResolvedThere(sql),
      });
    const unsure = (n: number): string => {
      const missed = countsOf<Missed>(at.missed);
      const sum: Counts<Missed> = {
        ...missed,
        threads: (missed.threads ?? 0) + n,
      };
      return n > 0 ? JSON.stringify(sum) : at.missed;
    };
    if (token === null) return go(on);
    if (got === undefined) return go(on, { came: came() });
    if (got.kind === "wait" && (got.limited || row.failed < MAX_FAILED)) {
      const until = got.limited ? got.at : now + 30_000 * 2 ** (row.failed + 1);
      const failed = got.limited ? 0 : row.failed + 1;
      if (GithubImportSql.wait(sql, row.run, until, failed))
        GithubCode.queueStep(sql, row.run, until);
      return;
    }
    if (got.kind !== "threads") {
      console.warn(
        `github-import: r${String(context.entity.repoId)}: GitHub didn't say which conversations were resolved (${got.kind === "refused" ? got.why : "trouble"})`,
      );
      return go(on, {
        came: came(),
        missed: unsure(PullsCopied.countThreadsAfter(sql, after)),
      });
    }
    countItems(got.resolved.length);
    for (const one of got.resolved)
      PullsCopied.markResolved(sql, one.comment, one.by);
    const last = few.at(-1)?.number ?? after;
    // GitHub gives a hundred of one pull request's at a time, and nobody has met one with more.
    const past = few.reduce(
      (n, p) => n + Math.max(0, p.threads - GithubRead.MOST_THREADS),
      0,
    );
    go(
      { list: "threads", next: String(last) },
      { came: came(), missed: unsure(past) },
    );
  });
  return undefined;
}

export { step };
