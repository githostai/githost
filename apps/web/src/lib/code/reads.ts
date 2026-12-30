// web's code reads: what the code pages (tree, blob, raw, blame, commits, compare, branches, tags,
// README, archive) read, over repo's RepoService POST /code/:action. The Repo DO resolves refs by
// name, fills a branch or tag page's tips, and joins who pushed each commit, so each read is one
// /code call; web adds only what isn't Repo state, each a fixed join beside it:
//   - commit emails → accounts (blame, branches, tags): the directory read (directory/people.ts), at
//     most 2 D1 reads in parallel;
//   - a page of branches → their open pull requests: collab's pulls, one call;
//   - a page of tags → their releases: the releases aspect, one call;
//   - a Git LFS pointer → the file it stands for, or whether that's here: the lfs aspect, one call.
// The answers are the shapes the pages read (lib/api.ts Tree, Blob, Blame, ...).
//
// Bounds, in subrequests: every read 1, but raw 2 for a Git LFS pointer, blame 3 (code, directory 2), branches 5 (code, the
// directory's repository and the pulls, directory 2), tags 4 (code, releases, directory 2), and a search one a
// repository it reads, at most 5, and one more for the repositories org: or user: names.

import type {
  CodeActions,
  CodeBranches,
  CodeStreams,
} from "@githost/engine/contract";
import type {
  CodeBytes,
  CodeClient,
  CodeFailed,
  CodeStreamed,
  Refused,
  RepoName,
  SurfaceAccess,
} from "@githost/repo/packs";
import { HttpError } from "@githost/lib/http-error";
import { MAX_POINTER, lfsPointer, type LfsPointer } from "@githost/lib/lfs";
import type * as Lfs from "@githost/repo/lfs";
import type { Viewer } from "@githost/rest/deps";
import * as Search from "@githost/rest/search";
import { ApiError } from "../api-error.ts";
import type { CodeSearch, SearchCommit, SearchPage } from "../api.ts";
import { fileQuery, repoPath } from "../format.ts";
import { shownHtml } from "../shown-html.ts";
import type { Person } from "../directory/people.ts";
import type { TreeCommits } from "../api.ts";
import type { Landed } from "./whose-page.ts";
import { unpublishedOf, type SavedWork } from "../repo/saved.ts";
import {
  INLINE,
  bodyOf,
  TREE_MAX,
  blobOut,
  readCapped,
  bytesAgain,
  rawHeaders,
  rawResponse,
  shortRef,
  type BlobOut,
} from "./shape.ts";

/** How many of a pull request's commits its Commits tab lists, as GitHub does. */
export const PULL_COMMITS_LISTED = 250;
/** A pull request's commits a page of its Commits tab lists (compare's perPage). */
export const PULL_COMMITS_PAGE = 100;
/** A pull request's changed files a page of its Files changed tab holds (diff's perPage). */
export const PULL_FILES_PAGE = 50;

/**
 * repo answered `grant-stale`: the claim's principal changed since auth sealed it. The caller gets
 * a fresh seal from auth and calls once more; a second one is a refusal (architect's check 3).
 */
export class GrantStale extends Error {}

/** Why a pull's head can't be read (its fork deleted, no copy kept here), when `e` is that failure; else null. */
export const headGoneWhy = (e: unknown): string | null =>
  e instanceof ApiError && e.status === 409 && e.body["type"] === "head-gone"
    ? e.message
    : null;

/** What the code reads call besides /code: each one call, injected so tests fake them without casts. */
export interface CodeJoins {
  /** For each commit email, the account it names on this host (directory/people.ts commitPeople). */
  people(emails: string[]): Promise<(email: string) => Person | null>;
  /** The open pull requests from these branches of `repo` (by short name), newest update first. */
  pullsForHeads(
    repo: string,
    heads: string[],
  ): Promise<
    {
      head: string;
      number: number;
      title: string;
      state: string;
      draft: boolean;
    }[]
  >;
  /** The published releases of these tags of `repo` (by short name). */
  releasesForTags(
    repo: string,
    tags: string[],
  ): Promise<
    { tag: string; id: number; name: string | null; prerelease: boolean }[]
  >;
  /** An owner's repositories a search takes in, for org: or user:; undefined for nobody. */
  readonly ownerRepos: Search.OwnerRepos;
}

/** The lfs aspect's reads (repo's lfs-client), on the claim code is read with. */
export interface LfsFiles {
  batch(
    access: SurfaceAccess,
    repo: RepoName,
    asked: Lfs.Batch,
  ): Promise<Lfs.BatchTold>;
  read(
    access: SurfaceAccess,
    repo: RepoName,
    file: Lfs.Through,
  ): Promise<
    { readonly body: CodeBytes | null; readonly length: string } | Refused
  >;
}

export interface CodeReadDeps {
  client: CodeClient;
  /** The contents of files kept in Git LFS: whether they're here, and their bytes. */
  files: LfsFiles;
  access: SurfaceAccess;
  joins: CodeJoins;
  /** The request carried a session: what it reads may be private, so no shared cache keeps it. */
  session: boolean;
  /** Who is asking; undefined for a stranger. */
  viewer: Viewer | undefined;
}

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
export function repoName(handle: string): RepoName {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/** A refusal or a non-2xx answer, as the pages' callers read errors (lib/api.ts ApiError). */
function refusal(r: Refused): never {
  if (r.refused === "grant-stale") throw new GrantStale(r.message);
  // The Tenant hasn't received the agent's newer grant yet: lib's 503, which withGrant (grant.ts)
  // waits out, as it does when a Domain throws it.
  if (r.refused === "grant-pending")
    throw new HttpError({
      status: 503,
      type: "grant-pending",
      message: r.message,
      retryAfter: r.retryAfter,
    });
  // `auth` is git's cue to send credentials. A page says only "not found" to a signed-out reader,
  // so a private repository's pages and raw bytes don't tell whether they exist.
  if (r.refused === "forbidden") throw new ApiError(403, r.message);
  throw new ApiError(
    404,
    r.refused === "not-found" ? r.message : "repository not found",
  );
}

const isRefused = <T extends object>(r: T | Refused): r is Refused =>
  "refused" in r;

/** An action that couldn't answer: the engine's `{error}` or the Repo DO's `{message}`. A timeout's
 * 422 keeps its cap and counts in the error's body, which a page can say. */
function failed(f: CodeFailed): never {
  const message = "error" in f.value ? f.value.error : f.value.message;
  throw new ApiError(f.status, message, { ...f.value });
}

async function json<A extends keyof CodeActions>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeActions[A]["params"],
  /** The pull request the read is for: its head may be a fork's, whose packs the grant borrows. */
  pull?: number,
  /** The repository a compare's head is a branch of (`owner/name`), when it isn't `repo`. */
  headRepo?: string | null,
): Promise<CodeActions[A]["answer"]> {
  const r = await d.client.read<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
    ...(headRepo === undefined || headRepo === null
      ? {}
      : { headRepo: repoName(headRepo) }),
    ...(pull === undefined ? {} : { pull }),
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r.value;
}

async function stream<A extends keyof CodeStreams>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeStreams[A],
  /** The pull request the read is for: its commits may be in a fork, whose packs the grant borrows. */
  pull?: number,
): Promise<CodeStreamed> {
  const r = await d.client.stream<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
    ...(pull === undefined ? {} : { pull }),
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r;
}

/** Where the contents of a file kept in Git LFS stand: here, or not, and removed when somebody did that. */
export type LfsStands =
  | { readonly here: true }
  | {
      readonly here: false;
      readonly removed: number | undefined;
      /** A copy from GitHub is still to bring them. */
      readonly coming: boolean;
    };

/** Whether the contents a pointer stands for are on githost, for whoever may read the repository. */
async function lfsStands(
  d: CodeReadDeps,
  repo: string,
  { oid, size }: LfsPointer,
): Promise<LfsStands> {
  const told = await d.files.batch(d.access, repoName(repo), {
    operation: "download",
    files: [{ oid, bytes: size }],
  });
  if ("refused" in told) refusal(told);
  const file = "files" in told ? told.files[0] : undefined;
  return file?.is === "here"
    ? { here: true }
    : {
        here: false,
        removed: file?.is === "missing" ? file.removed : undefined,
        coming: file?.is === "missing" && file.coming === true,
      };
}

/**
 * The file a pointer at `path` stands for, streamed from where it's kept: an image as one, anything
 * else as a download, whose size the browser is told. A 404 that says so when it isn't on githost.
 */
async function lfsRaw(
  d: CodeReadDeps,
  repo: string,
  path: string,
  { oid }: LfsPointer,
): Promise<Response> {
  try {
    const file = await d.files.read(d.access, repoName(repo), { oid });
    if ("refused" in file) refusal(file);
    if (file.body === null) throw new ApiError(502, "lfs file has no body");
    return new Response(bodyOf(file.body), {
      headers: {
        ...rawHeaders(path, oid, true, d.session),
        "content-length": file.length,
      },
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.type !== "lfs-no-file") throw e;
    return new Response(
      "404: This file is kept in Git LFS, and its contents aren't on githost.\n",
      {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      },
    );
  }
}

/** `T` without its absent members: what JSON sends of it. */
type Given<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<
    T[K],
    undefined
  >;
};

/** Drop absent parameters, so the body names only what the caller gave. */
function given<T extends object>(o: T): Given<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Given<T>;
}

/**
 * Where a README's relative links go: the blob and tree pages at the ref, and raw bytes for
 * images, next to the page (`{path}` is the engine's to fill). HEAD is the default branch, which
 * they leave out (format.ts linkRef).
 */
export function readmeLinks(
  repo: string,
  ref: string,
): { blob: string; tree: string; raw: string } {
  const named = fileQuery(ref);
  const at = named.size > 0 ? `${named}&` : "";
  const page = repoPath(repo);
  return {
    blob: `${page}/blob?${at}path={path}`,
    tree: `${page}/tree?${at}path={path}`,
    raw: `${page}/raw?${at}path={path}`,
  };
}

/** A branch's short name: collab names pulls' heads without `refs/heads/`. */
const shortHead = (name: string): string => name.replace(/^refs\/heads\//, "");

/** The code reads, each named and shaped as lib/api.ts's (which they replace at the switch). */
export function codeReads(d: CodeReadDeps) {
  return {
    /** Markdown bodies to sanitized HTML, a page's in one call (@githost/rest/bodies' render). */
    markdown: (r: string, params: CodeActions["markdown"]["params"]) =>
      json(d, r, "markdown", params),
    /** Commits from `ref` (HEAD when absent), newest first; an empty repository has none. */
    commits: async (
      r: string,
      q: {
        ref?: string | undefined;
        limit?: number | undefined;
        after?: string | undefined;
        /** Leave merge commits out of the list (they're still walked through). */
        noMerges?: boolean | undefined;
        /** Leave out what this one has: the commits of one push. */
        not?: string | undefined;
      } = {},
    ) => {
      try {
        return await json(
          d,
          r,
          "log",
          given({
            ref: q.ref,
            limit: q.limit ?? 50,
            after: q.after,
            noMerges: q.noMerges === true ? true : undefined,
            not: q.not,
          }),
        );
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          q.ref === undefined &&
          e.message === "repository is empty"
        )
          return [];
        throw e;
      }
    },
    /**
     * A commit. `pull`: the pull request it's read from, whose fork may be where it is. `w`:
     * whitespace changes hidden (lib/diff-view.ts), sent only then. `hlWait`: how long to wait for
     * syntax colors that aren't ready, in ms; `hlLate` on the answer says some weren't.
     */
    commit: (
      r: string,
      oid: string,
      q?: {
        hl?: 1;
        hlWait?: number;
        pull?: number | undefined;
        w?: boolean;
      },
    ) =>
      json(
        d,
        r,
        "commit",
        {
          oid,
          ...(q?.hl === 1 ? { hl: true } : {}),
          ...(q?.hlWait === undefined ? {} : { hlWait: q.hlWait }),
          ...(q?.w === true ? { ignoreWhitespace: true } : {}),
        },
        q?.pull,
      ),
    history: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        limit?: number | undefined;
        cursor?: string | undefined;
        /** Say of each change how it came to be here (`came`), and whether the version has `landed`. */
        whose?: boolean | undefined;
      },
    ) => {
      const h = await json(
        d,
        r,
        "history",
        given({
          ref: q.ref,
          path: q.path,
          limit: q.limit ?? 50,
          cursor: q.cursor,
          whose: q.whose,
        }),
      );
      const landed: Landed =
        h.mergedPull === undefined ? h.landed === true : { pull: h.mergedPull };
      return { commits: h.commits, next: h.next, landed };
    },
    tree: (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        limit?: number | undefined;
        /** Every file under `path`, not just its own entries (a wiki's page list). */
        recursive?: boolean | undefined;
      },
    ) =>
      json(
        d,
        r,
        "tree",
        given({
          ref: q.ref,
          path: q.path ?? "",
          recursive: q.recursive,
          limit: Math.min(q.limit ?? TREE_MAX, TREE_MAX),
        }),
      ),
    /**
     * Each entry's last commit in the folder at `ref`: one bounded engine walk. Past its bound
     * `complete` is false and the rows it didn't reach are absent, each older than `before`.
     */
    treeCommits: (
      r: string,
      q: { ref?: string | undefined; path?: string | undefined },
    ): Promise<TreeCommits> =>
      json(d, r, "treeCommits", given({ ref: q.ref, path: q.path ?? "" })),
    /** The directory's README, or null when it has none. */
    readme: async (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        /** Where its relative links go, when not the repository's blob and tree pages (a wiki's pages). */
        links?: { blob: string; tree: string; raw: string } | undefined;
      },
    ) => {
      try {
        const read = await json(
          d,
          r,
          "readme",
          given({
            ref: q.ref,
            path: q.path ?? "",
            file: true,
            // The links name the ref as asked: the Repo DO resolves it the same way for both.
            links: q.links ?? readmeLinks(r, q.ref ?? "HEAD"),
          }),
        );
        return { ...read, ...shownHtml(read.html) };
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          /README/.test(e.message)
        )
          return null;
        throw e;
      }
    },
    /** A file, inline up to INLINE bytes (web never holds more than INLINE + 1 of it). */
    blob: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ): Promise<BlobOut> => {
      const s = await stream(
        d,
        r,
        "blob",
        given({ ref: q.ref, path: q.path, head: INLINE + 1 }),
      );
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      const { head, size } = await readCapped(s.body, s.size, INLINE);
      return blobOut(q.path, s.oid, head, size);
    },
    /**
     * A file's raw bytes, streamed, as nothing that can run (shape.ts rawHeaders). Its route answers
     * these bytes and nothing else: it never sets, refreshes or drops a cookie, and never redirects
     * into the app, whatever the middleware does for pages. For a file kept in Git LFS they're the
     * file's own, not its pointer's, unless `pointer` asks for that.
     */
    raw: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        /** The pull request `ref` is a commit of, when it may be in a fork. */
        pull?: number | undefined;
        pointer?: boolean | undefined;
      },
    ): Promise<Response> => {
      const s = await stream(
        d,
        r,
        "blob",
        given({ ref: q.ref, path: q.path }),
        q.pull,
      );
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      if (q.pointer === true || s.size === null || s.size >= MAX_POINTER)
        return rawResponse(s.body, q.path, s.oid, d.session);
      const { head } = await readCapped(s.body, s.size, MAX_POINTER);
      const file = lfsPointer(new TextDecoder().decode(head));
      return file === undefined
        ? rawResponse(bytesAgain(head), q.path, s.oid, d.session)
        : lfsRaw(d, r, q.path, file);
    },
    /** Whether the contents of a file kept in Git LFS are on githost. */
    lfsStands: (r: string, pointer: LfsPointer): Promise<LfsStands> =>
      lfsStands(d, r, pointer),
    highlight: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ) => {
      const h = await json(
        d,
        r,
        "highlight",
        given({ ref: q.ref, path: q.path }),
      );
      return {
        ref: h.ref,
        path: q.path,
        oid: h.oid,
        language: h.language,
        lines: h.lines,
      };
    },
    /**
     * `path`: that one file's diff alone, under the engine's one-file budget (a "Load diff"). `w`:
     * whitespace changes hidden (lib/diff-view.ts). `hlWait`: how long to wait for syntax colors that
     * aren't ready, in ms; `hlLate` on the answer says some weren't.
     */
    compare: (
      r: string,
      q: {
        base: string;
        head: string;
        page?: number;
        hl?: 1;
        hlWait?: number;
        path?: string;
        w?: boolean;
        /** Commits only: no file is diffed. */
        files?: false;
        /** The branch a pull request goes into, `base` and `head` being two heads it has had. */
        onto?: string | undefined;
        /** With `onto`: the commit of the branch it went into as it was read at `base`, when that was another. */
        wasOnto?: string | undefined;
        /** `head` is a branch of this repository (`owner/name`), in the same fork network. */
        headRepo?: string | null;
      },
    ) =>
      json(
        d,
        r,
        "compare",
        given({
          base: q.base,
          head: q.head,
          onto: q.onto,
          wasOnto: q.wasOnto,
          page: q.page,
          perPage: 250,
          hl: q.hl === 1 ? true : undefined,
          hlWait: q.hlWait,
          path: q.path,
          files: q.files,
          ignoreWhitespace: q.w === true ? true : undefined,
        }),
        undefined,
        q.headRepo,
      ),
    /**
     * A pull request's commits, oldest first: compare's from `base` (the base branch's name for an
     * open pull, so the merge base moves with it; the stored base commit for a closed one) to its
     * head, PULL_COMMITS_PAGE a page, each with the account its author's email names (the
     * directory, one batch). Past the first PULL_COMMITS_LISTED none are listed (GitHub's limit),
     * so the last page is cut there. `pull` names the pull request, so a fork's head is found
     * (the grant borrows the fork's packs). 2 subrequests.
     */
    pullCommits: async (
      r: string,
      q: { base: string; head: string; page: number; pull: number },
    ) => {
      const out = await json(
        d,
        r,
        "compare",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: PULL_COMMITS_PAGE,
          // Commits only: no file is diffed for a list that shows none.
          files: false,
        }),
        q.pull,
      );
      const listed = Math.min(out.totalCommits, PULL_COMMITS_LISTED);
      const shown = out.commits.slice(
        0,
        Math.max(0, listed - (out.page - 1) * PULL_COMMITS_PAGE),
      );
      const person = await d.joins.people(shown.map((c) => c.author.email));
      return {
        // Every commit it brings, and how many of them are listed.
        total: out.totalCommits,
        listed,
        page: out.page,
        commits: shown.map((c) => ({
          ...c,
          account: person(c.author.email),
        })),
      };
    },
    /**
     * A page of a pull request's changed files, PULL_FILES_PAGE at a time, from the merge base of
     * `base` (the base branch's name for an open pull; the stored base commit for a closed one) and
     * its head, with highlighting tokens: diff's. `last` is the last page; `pull` as pullCommits';
     * `w` whitespace changes hidden (lib/diff-view.ts).
     * One subrequest.
     */
    pullFiles: async (
      r: string,
      q: {
        base: string;
        head: string;
        page: number;
        pull: number;
        w?: boolean;
      },
    ) => {
      const out = await json(
        d,
        r,
        "diff",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: PULL_FILES_PAGE,
          hl: true,
          ignoreWhitespace: q.w === true ? true : undefined,
        }),
        q.pull,
      );
      return {
        files: out.files,
        /** What the files are compared with; null when the two have no history in common. */
        mergeBase: out.mergeBase,
        total: out.totalFiles,
        page: q.page,
        last: Math.max(1, Math.ceil(out.totalFiles / PULL_FILES_PAGE)),
      };
    },
    /** Which files a pull request changes, from the merge base of `base` and its head: at most 100, unhighlighted. One subrequest. */
    changedFiles: async (
      r: string,
      q: { base: string; head: string; pull: number | undefined },
    ) => {
      const out = await json(
        d,
        r,
        "diff",
        { base: q.base, head: q.head, page: 1, perPage: 100 },
        q.pull,
      );
      return { files: out.files, mergeBase: out.mergeBase };
    },
    /**
     * Files' text at a commit, by path, at most 100 of them: none for one that isn't there, isn't text, or is past the
     * engine's 256 KB a file or 4 MB in all. `pull` as raw's. One subrequest, however many.
     */
    texts: async (
      r: string,
      q: { ref: string; paths: readonly string[]; pull: number | undefined },
    ): Promise<ReadonlyMap<string, string>> => {
      const out = await json(
        d,
        r,
        "blobs",
        { commit: q.ref, paths: [...q.paths] },
        q.pull,
      );
      return new Map(
        out.files.flatMap(({ path, text }) =>
          // The engine puts U+FFFD where the bytes aren't UTF-8.
          typeof text !== "string" || /[\0\uFFFD]/.test(text)
            ? []
            : [[path, text] as const],
        ),
      );
    },
    /** Blame, each commit with the account its author's email names (the directory, one batch). */
    blame: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        ranges?: [number, number][] | null;
      },
    ) => {
      const out = await json(
        d,
        r,
        "blame",
        given({ ref: q.ref, path: q.path, ranges: q.ranges }),
      );
      const person = await d.joins.people(
        Object.values(out.commits).map((x) => x.author.email),
      );
      const commits = Object.fromEntries(
        Object.entries(out.commits).map(([oid, x]) => [
          oid,
          { ...x, account: person(x.author.email) },
        ]),
      );
      return { ...out, commits };
    },
    /** Up to `limit` branch names containing `q`, latest pushed first: the branch picker's search
     *  of every branch, one read and none of the page's joins. */
    branchNames: async (r: string, q: string, limit: number) => {
      const out = await json(
        d,
        r,
        "branches",
        given({ page: 1, perPage: limit, q }),
      );
      return out.branches.map((b) => shortHead(b.name));
    },
    /**
     * What branch `head` has that the default branch lacks, and the open pull request from it: the
     * compare names the default branch itself (its base is HEAD) and reads no files. 3 calls at most.
     */
    ahead: async (r: string, head: string) => {
      const c = await json(d, r, "compare", {
        base: "HEAD",
        head: `refs/heads/${head}`,
        page: 1,
        perPage: 1,
        files: false,
      });
      const base = shortHead(c.baseRef);
      const [pull] =
        base === head || c.aheadBy === 0
          ? []
          : await d.joins.pullsForHeads(r, [head]);
      return {
        base,
        ahead: c.aheadBy,
        capped: c.countsCapped,
        pull:
          pull === undefined
            ? null
            : { number: pull.number, title: pull.title },
      };
    },
    /** A page of branches: each with protection, its tip author's account and its open pull request. */
    branches: async (
      r: string,
      q: { page?: number; per_page?: number; q?: string | undefined } = {},
    ) => {
      const out = await json(
        d,
        r,
        "branches",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30, q: q.q }),
      );
      const [pulls, person] = await Promise.all([
        // Only a repository with nothing but its default branch has no use for the read: a search may leave one row of many.
        out.branches.length > 0 &&
        (out.total > 1 || out.branches.some((b) => b.name !== out.default))
          ? d.joins.pullsForHeads(
              r,
              out.branches.map((b) => shortHead(b.name)),
            )
          : Promise.resolve([]),
        d.joins.people(out.branches.map((b) => b.author.email)),
      ]);
      const byHead = new Map<
        string,
        { number: number; title: string; state: string; draft: boolean }
      >();
      for (const p of pulls)
        if (!byHead.has(p.head))
          byHead.set(p.head, {
            number: p.number,
            title: p.title,
            state: p.state,
            draft: p.draft,
          });
      return {
        default: out.default,
        total: out.total,
        listed: out.listed,
        page: out.page,
        perPage: out.perPage,
        branches: out.branches.map((x) => ({
          ...x,
          default: x.name === out.default,
          account: person(x.author.email),
          pull: byHead.get(shortHead(x.name)) ?? null,
        })),
      };
    },
    /** The work saved here that the default branch doesn't have, latest first, of the 100 latest (lib/repo/saved.ts). */
    unpublished: async (r: string): Promise<readonly SavedWork[]> =>
      unpublishedOf(
        (await json(d, r, "branches", { page: 1, perPage: 100, q: "ended/" }))
          .branches,
      ),
    /** A page of tags, newest commit first, each with its tip author's account and its published release. */
    tags: async (r: string, q: { page?: number; per_page?: number } = {}) => {
      const out: CodeBranches = await json(
        d,
        r,
        "tags",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30 }),
      );
      const tagOf = (x: { name: string }) =>
        x.name.replace(/^refs\/tags\//, "");
      // The releases, and the account each tip's author email names (one call each, in parallel).
      const [releases, person] = await Promise.all([
        out.branches.length > 0
          ? d.joins.releasesForTags(r, out.branches.map(tagOf))
          : Promise.resolve([]),
        d.joins.people(out.branches.map((b) => b.author.email)),
      ]);
      const rel = new Map(releases.map((x) => [x.tag, x]));
      return {
        total: out.total,
        listed: out.listed,
        page: out.page,
        perPage: out.perPage,
        tags: out.branches.map((x) => {
          const name = tagOf(x);
          const release = rel.get(name);
          return {
            name,
            oid: x.oid,
            author: x.author,
            account: person(x.author.email),
            committedAt: x.committedAt,
            release:
              release !== undefined
                ? {
                    id: release.id,
                    name: release.name,
                    prerelease: release.prerelease,
                  }
                : null,
          };
        }),
      };
    },
    /** A download of the tree at `ref`: GET streams it, HEAD answers its headers. */
    archive: async (
      r: string,
      ref: string,
      format: "zip" | "tar.gz",
      method: "GET" | "HEAD" = "GET",
    ): Promise<Response> => {
      const s = await stream(d, r, "archive", {
        ref,
        format,
        ...(method === "HEAD" ? { head: true } : {}),
      });
      // `<owner>-<name>-<ref>`, or `<name>-<ref>` for an acceptance repository.
      const file = `${r.replace("/", "-")}-${shortRef(s.ref ?? ref, s.oid)}`;
      const headers: Record<string, string> = {
        "content-type":
          format === "zip" ? "application/zip" : "application/x-gzip",
        "content-disposition": `attachment; filename=${file}.${format}`,
        etag: `"${s.oid}.${format}"`,
      };
      if (s.size !== null) headers["content-length"] = String(s.size);
      return new Response(
        method === "HEAD" || s.body === null ? null : bodyOf(s.body),
        { headers },
      );
    },
    /**
     * A page of code search in `r` and the repositories the query names with repo: (at most 5 in
     * all), each read as the viewer: @githost/rest's GET /search/code, one call a repository. What
     * it refuses is its HttpError: a query that can't be read, or a repository the viewer can't.
     */
    searchCode: (
      r: string,
      q: SearchPaging,
      origin: string,
    ): Promise<CodeSearch> =>
      Search.searchCode(
        searchDeps(d, origin),
        { ...asked(r, q), textMatch: true },
        d.client,
      ),
    /** A page of commit search, as searchCode's: GET /search/commits over the same repositories. */
    searchCommits: (
      r: string,
      q: SearchPaging,
      origin: string,
    ): Promise<SearchPage<SearchCommit>> =>
      Search.searchCommits(
        searchDeps(d, origin),
        { ...asked(r, q), sort: null, order: null },
        d.client,
      ),
  };
}

export interface SearchPaging {
  q: string;
  page: number;
  per_page: number;
}

/** A repository page's search as the API's query: its own repository first, then those `q` names. */
export const inRepo = (r: string, q: string): string => {
  const { owner, name } = repoName(r);
  return `repo:${owner}/${name} ${q}`;
};

const asked = (r: string, q: SearchPaging) => ({
  q: inRepo(r, q.q),
  page: String(q.page),
  perPage: String(q.per_page),
});

const searchDeps = (
  d: CodeReadDeps,
  origin: string,
): Search.CodeSearchDeps => ({
  origin,
  code: () => Promise.resolve(d.access),
  viewer: d.viewer,
  ownerRepos: d.joins.ownerRepos,
});

export type CodeReads = ReturnType<typeof codeReads>;
