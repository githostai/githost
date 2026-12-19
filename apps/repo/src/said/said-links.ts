// The copies of statuses here that name this repository's issue files, as they read once those are
// issues (issues/issues-import-links.ts). The original at the agent's home changes first and the copy
// takes its words, so the two stay the same.
import type * as Repo from "../repo/repo.ts";
import type * as Status from "../tenant/status/status.ts";
import * as StatusLinks from "../tenant/status/status-links.ts";
import * as Said from "./said.ts";
import * as SaidSql from "./said-sql.ts";

/** How many copies one call reads. */
const LOOKED = 100;

/** A page of copies linked: how many changed, and the last one read (null at the end). */
interface SaidLinked {
  readonly changed: number;
  readonly next: number | null;
}

/** The copies after `after` of one home's statuses: 1 call to that home, when any of them changes. */
async function linkSaid(
  context: Repo.Context,
  repo: string,
  numberOf: (path: string) => number | undefined,
  after: number,
): Promise<SaidLinked> {
  const { sql, entity } = context;
  const { repoId } = entity;
  const numbers: Record<string, number> = {};
  const at = {
    repoId,
    repo,
    numberOf: (path: string): number | undefined => {
      const n = numberOf(path);
      if (n !== undefined) numbers[path] = n;
      return n;
    },
  };
  const rows = SaidSql.listAfter(sql, after, LOOKED);
  const changing: { kept: SaidSql.Kept; def: Status.Def }[] = [];
  let next = rows.length === LOOKED ? (rows.at(-1)?.seq ?? null) : null;
  let read = after;
  for (const kept of rows) {
    const { said } = kept;
    const first =
      said.first ??
      (said.issue === null ? null : { ...said.issue, repoId, repo });
    const def = StatusLinks.link({ text: said.text, issue: first }, at);
    if (
      def.text !== said.text ||
      (said.issue !== null && "path" in said.issue) ||
      // Another repository's, which its own call changes at the home.
      (said.first !== null && "path" in said.first)
    ) {
      if (
        changing[0] !== undefined &&
        changing[0].kept.said.homeId !== said.homeId
      ) {
        next = read;
        break;
      }
      changing.push({ kept, def });
    }
    read = kept.seq;
  }
  const homeId = changing[0]?.kept.said.homeId;
  if (homeId === undefined) return { changed: 0, next };
  const ids = changing
    .map(({ kept }) => kept.said.statusId)
    // One restored here has no original at its home.
    .filter((id) => id < Said.RESTORED);
  const home = new Map(
    (ids.length === 0
      ? []
      : await context.ports.tenant.linkStatuses(homeId, {
          repoId,
          repo,
          ids,
          numbers,
        })
    ).map((s) => [s.id, s]),
  );
  let changed = 0;
  context.storage.transactionSync(() => {
    for (const { kept, def } of changing) {
      const { said } = kept;
      const { text, issue } = home.get(said.statusId) ?? def;
      const number =
        said.issue !== null && "path" in said.issue
          ? numberOf(said.issue.path)
          : undefined;
      const now = {
        text,
        issue: number === undefined ? said.issue : { number },
        first: said.first === null ? null : (issue ?? said.first),
      };
      const was = { text: said.text, issue: said.issue, first: said.first };
      if (JSON.stringify(now) === JSON.stringify(was)) continue;
      SaidSql.link(sql, kept.seq, now);
      changed += 1;
    }
  });
  return { changed, next };
}

export type { SaidLinked as Linked };
export { linkSaid as link };
