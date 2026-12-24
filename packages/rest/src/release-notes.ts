// A release's notes written from what's merged since the one before it, as GitHub's "Generate release
// notes" writes them: each pull request with its author and link, newest first, then the full
// comparison. Between them, what GitHub's don't have: the issues its commits name, so whoever keeps an
// issue finds the work that may finish it. What's in a release is what its commits say: the pull requests that merged as one of the
// commits the release has and the previous one lacks, on whatever branch.
//
// However long the history, it reads the newest PAGES of commits and lists MAX_NOTED pull requests and
// MAX_NOTED_ISSUES issues, and says when there are more.
import type { CodeActions } from "@githost/engine/contract";
import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { codeClient } from "@githost/repo/code-client";
import {
  releaseNotesPulls,
  releaseNotesSpan,
} from "@githost/repo/releases-client";
import { MAX_NOTED_ISSUES, MAX_NOTED_NUMBERS } from "@githost/repo/releases";
import type * as Releases from "@githost/repo/releases";
import { namedIn, subjectOf } from "@githost/repo/releases-named";
import { invalid, text, type Body } from "./body.ts";
import { listed, MAX_WALK } from "./commits.ts";
import type { Deps } from "./deps.ts";
import { credentialed, namesOf, notFound } from "./names.ts";

/** The commits' pages read at most, each MAX_WALK commits. */
const PAGES = 2;

/** notesFor: the span, the commits' pages, their pull requests, the people. */
export const NOTES_CALLS = 1 + PAGES + 1 + 1;

/** Each function's subrequests at most: the repository, then the notes. */
export const BOUNDS = { generateNotes: 1 + NOTES_CALLS } as const;

/** The repository, as its URLs name it. */
type Named = Pick<DirectoryRepo, "id" | "owner" | "name">;

/** GitHub's answer: a name for the release, and its notes in Markdown. */
export interface Notes {
  readonly name: string;
  readonly body: string;
}

/** Notes, with what they were written from. */
export interface Written extends Notes {
  /** How many pull requests they list. */
  readonly pulls: number;
  /** How many issues the release's commits name. */
  readonly issues: number;
  /** The previous release's tag; null for the first. */
  readonly since: string | null;
}

type Commit = CodeActions["log"]["answer"][number];

/** Commits listed under one issue, and in a folded list; the rest are counted. */
const COMMITS_EACH = 3;
const COMMITS_FOLDED = 1;
/** More issues than this are folded, so whoever reads what changed can pass them by. */
const UNFOLDED = 10;
/** The most characters the issues take of the notes, whose own bound is 125,000. */
const ISSUES_CHARS = 40_000;

const counted = (n: number, one: string): string =>
  `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** An issue's lines: its title, link and assignees, then the commits that name it. */
function issueLines(
  i: Releases.NotedIssue,
  commits: readonly Commit[],
  most: number,
  at: string,
  login: (id: number) => string,
): string {
  // The same work landed twice, as a branch made again brings it, is said once.
  const bySubject = new Map(
    [...commits].reverse().map((c) => [subjectOf(c), c]),
  );
  const said = commits.filter((c) => bySubject.get(subjectOf(c)) === c);
  const rest = said.length - most;
  return [
    `* ${i.title} in ${at}/issues/${String(i.number)}` +
      (i.assignees.length === 0
        ? ""
        : `, assigned to ${i.assignees.map((a) => "@" + login(a)).join(", ")}`),
    ...said
      .slice(0, most)
      .map(
        (c) =>
          `  * [${c.oid.slice(0, 7)}](${at}/commit/${c.oid}) ${subjectOf(c)}, by ${c.author.name}`,
      ),
    ...(rest > 0 ? [`  * and ${counted(rest, "more commit")}`] : []),
  ].join("\n");
}

/** The issues, those still open first; undefined when the commits name none. */
export function issuesSection(
  issues: Releases.NotedIssues,
  named: ReadonlyMap<number, readonly Commit[]>,
  at: string,
  login: (id: number) => string,
): string | undefined {
  if (issues.items.length === 0) return undefined;
  const groups: Record<Releases.NotedIssue["state"], string[]> = {
    open: [],
    closed: [],
  };
  const folded = issues.total > UNFOLDED;
  let chars = 0;
  let listed = 0;
  for (const i of issues.items) {
    const lines = issueLines(
      i,
      named.get(i.number) ?? [],
      folded ? COMMITS_FOLDED : COMMITS_EACH,
      at,
      login,
    );
    chars += lines.length + 1;
    if (chars > ISSUES_CHARS) break;
    groups[i.state].push(lines);
    listed += 1;
  }
  const rest = issues.total - listed;
  // Open ones come first, so past a closed one there are only closed ones.
  const left =
    issues.items[listed - 1]?.state === "closed"
      ? "more closed issue"
      : "more issue";
  const open = issues.items.filter((i) => i.state === "open").length;
  return [
    "## Issues its commits name",
    ...(folded
      ? [
          `<details><summary>${counted(issues.total, "issue")}, ${open === MAX_NOTED_ISSUES ? "at least " : ""}${String(open)} open when these notes were written</summary>`,
        ]
      : []),
    ...(groups.open.length === 0
      ? []
      : ["Open when these notes were written:", groups.open.join("\n")]),
    ...(groups.closed.length === 0
      ? []
      : ["Closed:", groups.closed.join("\n")]),
    ...(rest > 0 ? [`And ${counted(rest, left)}.`] : []),
    ...(folded ? ["</details>"] : []),
  ].join("\n\n");
}

/** The commits the release has and the previous one lacks, newest first; `more` when there are others. */
async function commitsOf(
  deps: Deps,
  d: Named,
  span: Releases.NotesSpan,
): Promise<{ readonly items: readonly Commit[]; readonly more: boolean }> {
  const items: Commit[] = [];
  const code = await deps.code();
  for (let page = 0; page < PAGES; page++) {
    const after = items.at(-1)?.oid;
    const found = listed<CodeActions["log"]["answer"]>(
      await codeClient.read(code, {
        repo: { owner: d.owner, name: d.name },
        action: "log",
        params: {
          ref: span.head,
          limit: MAX_WALK,
          ...(span.previous === null ? {} : { not: span.previous.oid }),
          ...(after === undefined ? {} : { after }),
        },
      }),
    );
    items.push(...found);
    if (found.length < MAX_WALK) return { items, more: false };
  }
  return { items, more: true };
}

/** The notes for a release of `ask.tag`. Calls: NOTES_CALLS. */
export async function notesFor(
  deps: Deps,
  d: Named,
  ask: Releases.NotesAsk,
): Promise<Written> {
  const span = await releaseNotesSpan(deps.collab, d.id, ask);
  const commits = await commitsOf(deps, d, span);
  const named = namedIn(commits.items, d.owner, d.name);
  const { items, more, issues } = await releaseNotesPulls(
    deps.collab,
    d.id,
    commits.items.map((c) => c.oid),
    [...named.keys()].slice(0, MAX_NOTED_NUMBERS),
  );
  const names = await namesOf(
    deps,
    [],
    [
      ...items.map((p) => p.authorId),
      ...(issues?.items ?? []).flatMap((i) => i.assignees),
    ],
  );
  const login = (id: number): string =>
    names.accounts.get(id)?.login ?? "ghost";
  const at = `${deps.origin}/${d.owner}/${d.name}`;
  const tag = encodeURIComponent(ask.tag).replaceAll("%2F", "/");
  const list = items.map(
    (p) =>
      `* ${p.title} by @${login(p.authorId)} in ${at}/pull/${String(p.number)}`,
  );
  const about =
    issues === undefined ? undefined : issuesSection(issues, named, at, login);
  const changes =
    span.previous === null
      ? `${at}/commits/${tag}`
      : `${at}/compare/${encodeURIComponent(span.previous.tag).replaceAll("%2F", "/")}...${tag}`;
  return {
    pulls: items.length,
    issues: issues?.total ?? 0,
    since: span.previous?.tag ?? null,
    name: ask.tag,
    body: [
      ...(list.length === 0 ? [] : [["## What's Changed", ...list].join("\n")]),
      ...(about === undefined ? [] : [about]),
      ...(more || commits.more
        ? [
            "These are from the newest commits in this release. The full changelog has the rest.",
          ]
        : []),
      `**Full Changelog**: ${changes}`,
    ].join("\n\n"),
  };
}

/**
 * `POST /repos/:owner/:repo/releases/generate-notes {tag_name, target_commitish?, previous_tag_name?}`:
 * the notes, and nothing is saved. For who may write, as making the release is. Calls: the repository
 * (1), then the notes'.
 */
export async function generateNotes(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<Notes> {
  credentialed(deps);
  const tag = text(b, "tag_name");
  if (tag === undefined || tag === "") throw invalid("tag_name is required");
  if (b["configuration_file_path"] !== undefined)
    throw invalid("configuration_file_path isn't supported");
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const written = await notesFor(deps, d, {
    tag,
    target: text(b, "target_commitish"),
    previousTag: text(b, "previous_tag_name"),
  });
  return { name: written.name, body: written.body };
}
