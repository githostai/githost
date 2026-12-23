// Releases written as they were on GitHub (github-import): their tags, notes, times and authors there. Nothing
// here records an event or makes a tag, so nobody is told and no workflow or webhook runs. Their files stay on
// GitHub, counted, and the release's page links to them. In the caller's transaction, a page at a time.
//
// A tag has one release, so a page read twice brings each once.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as GithubRead from "../github-import/github-read.ts";
import { GHOST, outside } from "../issues/issues-copied.ts";
import { NOBODY } from "../issues/issues.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "./releases-sql.ts";

/** How one went: written now, there already from this copy, or its tag has a release made here. */
type Put = "came" | "had" | "taken";

/** `tagged`: whether its tag is here. */
function putRelease(
  sql: SqlStorage,
  repoId: number,
  r: GithubRead.Release,
): { readonly put: Put; readonly tagged: boolean } {
  const tagged = RefsSql.select(sql, "refs/tags/" + r.tag) !== undefined;
  const there = ReleasesSql.selectRowByTag(sql, r.tag);
  if (there !== undefined)
    return { put: there.authorOutside === null ? "taken" : "had", tagged };
  sql.exec(
    "INSERT INTO releases (repo_id, tag, target, name, body, draft, prerelease, author_id, author_outside, " +
      "outside_files, created_at, published_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)",
    repoId,
    r.tag,
    r.target,
    r.name,
    r.body,
    r.prerelease ? 1 : 0,
    NOBODY,
    outside(r.author ?? GHOST),
    r.files,
    r.createdAt,
    r.publishedAt,
  );
  return { put: "came", tagged };
}

/**
 * Makes `tag`'s the latest, as GitHub says it is: somebody may have chosen it there over one published later.
 * One published here since, or from now on, still comes before it.
 */
function markLatest(sql: SqlStorage, tag: string): void {
  const top = ReleasesSql.selectLatestRow(sql);
  const said = ReleasesSql.selectRowByTag(sql, tag);
  if (
    top === undefined ||
    said === undefined ||
    top.releaseId === said.releaseId ||
    top.authorOutside === null ||
    said.authorOutside === null
  )
    return;
  sql.exec(
    "UPDATE releases SET latest_at = ? WHERE release_id = ?",
    Math.max(top.publishedAt ?? 0, top.latestAt ?? 0) + 1,
    said.releaseId,
  );
}

export { markLatest, putRelease };
