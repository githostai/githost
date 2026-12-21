// A release's notes written from what's merged since the one before it, as GitHub's "Generate release
// notes" writes them: each pull request with its author and link, newest first, then the full
// comparison. What's in a release is what its commits say: the pull requests that merged as one of the
// commits the release has and the previous one lacks, on whatever branch.
//
// However long the history, it reads the newest MAX_COMMITS commits and lists MAX_NOTED pull requests,
// and says when there are more.
import type { CodeActions } from "@githost/engine/contract";
import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { codeClient } from "@githost/repo/code-client";
import {
  releaseNotesPulls,
  releaseNotesSpan,
} from "@githost/repo/releases-client";
import type * as Releases from "@githost/repo/releases";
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
  /** The previous release's tag; null for the first. */
  readonly since: string | null;
}

/** The commits the release has and the previous one lacks, newest first; `more` when there are others. */
async function commitsOf(
  deps: Deps,
  d: Named,
  span: Releases.NotesSpan,
): Promise<{ readonly oids: readonly string[]; readonly more: boolean }> {
  const oids: string[] = [];
  const code = await deps.code();
  for (let page = 0; page < PAGES; page++) {
    const after = oids.at(-1);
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
    oids.push(...found.map((c) => c.oid));
    if (found.length < MAX_WALK) return { oids, more: false };
  }
  return { oids, more: true };
}

/** The notes for a release of `ask.tag`. Calls: NOTES_CALLS. */
export async function notesFor(
  deps: Deps,
  d: Named,
  ask: Releases.NotesAsk,
): Promise<Written> {
  const span = await releaseNotesSpan(deps.collab, d.id, ask);
  const commits = await commitsOf(deps, d, span);
  const { items, more } = await releaseNotesPulls(
    deps.collab,
    d.id,
    commits.oids,
  );
  const names = await namesOf(
    deps,
    [],
    items.map((p) => p.authorId),
  );
  const at = `${deps.origin}/${d.owner}/${d.name}`;
  const tag = encodeURIComponent(ask.tag).replaceAll("%2F", "/");
  const list = items.map(
    (p) =>
      `* ${p.title} by @${names.accounts.get(p.authorId)?.login ?? "ghost"} in ${at}/pull/${String(p.number)}`,
  );
  const changes =
    span.previous === null
      ? `${at}/commits/${tag}`
      : `${at}/compare/${encodeURIComponent(span.previous.tag).replaceAll("%2F", "/")}...${tag}`;
  return {
    pulls: items.length,
    since: span.previous?.tag ?? null,
    name: ask.tag,
    body: [
      ...(list.length === 0 ? [] : [["## What's Changed", ...list].join("\n")]),
      ...(more || commits.more
        ? [
            "These are the newest pull requests in this release. The full changelog has the rest.",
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
