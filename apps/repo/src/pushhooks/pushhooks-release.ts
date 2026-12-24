// What a hook on `release.published` sees beside the webhook's body (docs/using/mods.md, "When a release
// is out"): the issues the release's commits name, each with its assignees and the commits, as the notes
// githost writes list them (@githost/rest release-notes.ts). So a mod can tell whoever keeps an issue
// that work on it is out, without a fetch.
//
// Calls: the engine's log ≤ PAGES, the directory 1 (none for a release that names no issue).
import type { CodeEngineCommit } from "@githost/engine/contract";
import { emailLogin } from "@githost/directory/people";
import {
  RELEASED_COMMITS,
  type ReleasedCommit,
  type ReleasedIssue,
} from "@githost/hooks/types";
import { codeGrant } from "../code/code-ops.ts";
import * as ReleasesOps from "../releases/releases-ops.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import { namedIn, subjectOf } from "../releases/releases-named.ts";
import { MAX_NOTED_NUMBERS } from "../releases/releases.ts";
import type * as Repo from "../repo/repo.ts";

/** A page of commits: the most one engine log answers. */
const PAGE = 500;
/** Pages read, the newest commits first. */
const PAGES = 2;

/** What `e` has beside the body. */
type Released = {
  readonly issues: readonly ReleasedIssue[];
  readonly issues_truncated: boolean;
};

const field = (of: unknown, key: string): unknown =>
  typeof of === "object" && of !== null ? Reflect.get(of, key) : undefined;

/** The commits of `head` that `previous` lacks, newest first. Throws when the engine can't read them. */
async function commitsSince(
  context: Repo.Context,
  head: Repo.Oid,
  previous: Repo.Oid | undefined,
): Promise<{ readonly items: CodeEngineCommit[]; readonly more: boolean }> {
  const items: CodeEngineCommit[] = [];
  const grant = await codeGrant(context, null);
  for (let page = 0; page < PAGES; page++) {
    const got = await context.ports.engine.code<CodeEngineCommit[]>(
      grant,
      "log",
      {
        start: [head],
        ...(previous === undefined ? {} : { hide: [previous] }),
        limit: PAGE,
        after: items.at(-1)?.oid ?? null,
      },
    );
    if (!got.ok)
      throw new Error(`githost couldn't read the release (${got.message})`);
    items.push(...got.value);
    if (got.value.length < PAGE) return { items, more: false };
  }
  return { items, more: true };
}

/** The issues the commits of the release in `payload` name: open ones first, then the newest. */
async function releasedIssues(
  context: Repo.Context,
  payload: Record<string, unknown>,
): Promise<Released> {
  const { sql } = context;
  const tag = field(payload["release"], "tag_name");
  const full = field(payload["repository"], "full_name");
  const head =
    typeof tag === "string" ? ReleasesOps.commitOf(sql, tag) : undefined;
  if (typeof tag !== "string" || typeof full !== "string" || head === undefined)
    return { issues: [], issues_truncated: false };
  const { items, more } = await commitsSince(
    context,
    head,
    ReleasesSql.selectBefore(sql, tag)?.oid,
  );
  const slash = full.lastIndexOf("/");
  const named = namedIn(items, full.slice(0, slash), full.slice(slash + 1));
  const found = ReleasesOps.notedIssues(
    sql,
    [...named.keys()].slice(0, MAX_NOTED_NUMBERS),
  );
  if (found.items.length === 0) return { issues: [], issues_truncated: more };
  const accountOf = (email: string): number | undefined =>
    emailLogin(email, context.env.PUBLIC_ORIGIN)?.id;
  const listed = found.items.map((i) => ({
    ...i,
    by: (named.get(i.number) ?? []).slice(0, RELEASED_COMMITS),
  }));
  const logins = await context.ports.directory.logins([
    ...new Set(
      listed.flatMap((i) => [
        ...i.assignees,
        ...i.by.flatMap((c) => accountOf(c.author.email) ?? []),
      ]),
    ),
  ]);
  const commitOf = (c: CodeEngineCommit): ReleasedCommit => {
    const id = accountOf(c.author.email);
    return {
      sha: c.oid,
      title: subjectOf(c),
      author: {
        name: c.author.name,
        login: id === undefined ? null : (logins.get(id) ?? null),
      },
    };
  };
  return {
    issues: listed.map((i) => ({
      number: i.number,
      title: i.title,
      state: i.state,
      assignees: i.assignees.flatMap((a) => logins.get(a) ?? []),
      commits: i.by.map(commitOf),
    })),
    issues_truncated: more || found.total > found.items.length,
  };
}

export { releasedIssues };
