// POST /issues/import/links: once the issue files are issues (issues-import.ts), the paths to them in
// what people and agents wrote become references (issue-links.ts): issues' and pull requests'
// descriptions, every comment and review, and what agents said here. Messages stay as they were sent.
//
// One page a call, from the place the last answer gave: can() 1, the owner's login 1, and for
// statuses their home 1. Run again, it finds nothing left to change. Nobody's words are marked as
// edited and nobody is told. The audit log has which descriptions, comments and reviews changed.
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Repo from "../repo/repo.ts";
import * as SaidLinks from "../said/said-links.ts";
import * as IssueLinks from "./issue-links.ts";
import * as IssuesImportLinksSql from "./issues-import-links-sql.ts";
import * as IssuesImportSql from "./issues-import-sql.ts";

/** How many texts one call reads. */
const LOOKED = 100;

/** The issue the file at `path` became. A comment's file is its issue's: `x/<comment>.md` is `x.md`. */
function numberOf(sql: Repo.Context["sql"], path: string): number | undefined {
  return (
    IssuesImportSql.selectPathNumber(sql, path) ??
    IssuesImportSql.selectPathNumber(sql, path.replace(/\/[^/]*$/, ".md"))
  )?.number;
}

/** One page of descriptions, comments or reviews; the last one read, null at the end. */
function linkTexts(
  access: Repo.ContextAccess,
  part: IssuesImportLinksSql.Texts,
  repo: string,
  after: number,
  now: number,
): { readonly changed: number; readonly next: number | null } {
  const { sql } = access.context;
  return AuditActs.byCaller(access, { now }, () => {
    const rows = IssuesImportLinksSql.selectTexts(sql, part, after, LOOKED);
    const changed = rows.flatMap(({ id, number, text }) => {
      const linked = IssueLinks.linkIssues(
        text,
        { repo, path: "" },
        (name, path) =>
          name.toLowerCase() === repo.toLowerCase()
            ? numberOf(sql, path)
            : undefined,
      );
      if (linked === text) return [];
      IssuesImportLinksSql.updateText(sql, part, { id, number, text: linked });
      return [id];
    });
    if (changed.length > 0)
      AuditSql.entry(sql, {
        what: "import",
        who: null,
        on: { kind: "repository", id: access.context.entity.repoId },
        before: null,
        after: { step: "linked", part, ids: changed },
      });
    return {
      changed: changed.length,
      next: rows.length === LOOKED ? (rows.at(-1)?.id ?? null) : null,
    };
  });
}

/** The page at `from`, once can() has allowed an administrator. */
async function link(
  access: Repo.ContextAccess,
  from: IssuesImportLinksSql.From,
  now: number,
): Promise<IssuesImportLinksSql.Links> {
  const { context } = access;
  const { owner } = await context.ports.directory.codeOwners(
    context.entity.ownerId,
    [],
  );
  if (owner === null) throw new Error("the repository's owner has no login");
  const repo = owner.login + "/" + context.entity.name;
  const { part, after } = from;
  const { changed, next } =
    part === "statuses"
      ? await SaidLinks.link(
          context,
          repo,
          (path) => numberOf(context.sql, path),
          after,
        )
      : linkTexts(access, part, repo, after, now);
  if (next !== null) return { changed, next: { part, after: next } };
  const { PARTS } = IssuesImportLinksSql;
  const then = PARTS[PARTS.indexOf(part) + 1];
  return {
    changed,
    next: then === undefined ? null : { part: then, after: 0 },
  };
}

export { link };
