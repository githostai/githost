// The code tools (read_file, list_tree, log, compare, pull_files and search): repo's code surface
// (RepoService `POST /code/:action`) on S(mcp, code) for the caller's seal. RepoService resolves
// the repository by name and the Repo object authorizes the caller to read it (contents:read;
// others not found), as the REST routes do, so each tool's check is the
// route's.
//
// Each tool is one code read, a subrequest, but pull_files: the pull's head and base from the
// Repo (S(mcp, collab)), then its diff (S(mcp, code), the pull named so a fork's head reads).
// Main's limits hold: a file's text a part at a time within a result, a tree of 1..2000 entries, a
// log of 1..100, compare and pull pages of 1..100, patches cut at 8,000 characters, and search's
// 5 matches a file, 100 in all, fragments of 300.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeActions, CodeDiffFile } from "@githost/engine/contract";
import { codeClient } from "@githost/repo/code-client";
import * as LfsClient from "@githost/repo/lfs-client";
import * as PullsClient from "@githost/repo/pulls-client";
import { HttpError } from "@githost/lib/http-error";
import { lfsPointer } from "@githost/lib/lfs";
import * as WikiClient from "@githost/repo/wiki-client";
import type * as Wiki from "@githost/repo/wiki";
import { nameOfFile } from "@githost/repo/wiki-links";
import { MAX_WIKI_PAGES, searchWikis } from "@githost/repo/reads";
import { wikiQuery } from "@githost/rest/search-query";
import { repoAndLogins } from "@githost/directory/read";
import { headIn } from "@githost/rest/commits";
import { pushHooksOf } from "@githost/rest/pushhooks";
import type {
  CodeAnswered,
  CodeBytes,
  CodeFailed,
  CodeStreamed,
  Refused,
  SurfaceAccess,
} from "@githost/repo/packs";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  MAX_TEXT,
  READ,
  badArguments,
  failed,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const CODE_PURPOSE = "code";
const READS_PURPOSE = "reads";

/** A patch longer than this is cut, saying so (main's MAX_PATCH). */
const MAX_PATCH = 8_000;
/** A file over this has no content in read_file (main's 1 MB). */
const MAX_FILE = 1 << 20;
/** Matches shown: per file, per result, and each fragment's length (main's). */
const MATCHES_PER_FILE = 5;
const MAX_MATCHES = 100;
const MAX_FRAGMENT = 300;
/** search's wiki pages, beside the repository's files: the best few, with a few lines of each. */
const WIKI_PAGES = 5;
const MAX_WIKI_MATCHES = 15;

const P = {
  path: { type: "string", description: "A path in the repository." },
  ref: {
    type: "string",
    description: "A branch, tag or commit (default: the default branch).",
  },
} as const;

type RepoArg = { readonly owner: string; readonly name: string };

function code(ctx: ToolContext, token: string): SurfaceAccess {
  return { RepoService: ctx.bindings.RepoService, claim: token };
}

/** A path as asked, without leading, trailing or doubled slashes; "" for the root. */
function cleanPath(p: string | undefined): string {
  return (p ?? "")
    .split("/")
    .filter((s) => s !== "")
    .join("/");
}

/** A query string of the defined values. */
function qs(q: Readonly<Record<string, string | number | undefined>>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(q))
    if (v !== undefined && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s === "" ? "" : "?" + s;
}

function repoPage(ctx: ToolContext, r: RepoArg): string {
  return (
    ctx.links +
    "/" +
    encodeURIComponent(r.owner) +
    "/" +
    encodeURIComponent(r.name)
  );
}

/** The page a wiki's own repository (`owner/name.wiki`) shows a file as; undefined for any other file. */
function wikiPageOf(
  ctx: ToolContext,
  r: RepoArg,
  path: string,
): string | undefined {
  const name = /\.wiki$/i.test(r.name) ? nameOfFile(path) : undefined;
  return name === undefined
    ? undefined
    : repoPage(ctx, {
        owner: r.owner,
        name: r.name.slice(0, -".wiki".length),
      }) +
        "/wiki/" +
        encodeURIComponent(name);
}

/** A code read's refusal or failure as the tool's error. */
function codeError(r: CodeFailed | Refused, what: string): ToolResult {
  if ("refused" in r)
    return r.refused === "not-found"
      ? failed(404, "not-found", "Not Found", what)
      : failed(r.refused === "auth" ? 401 : 403, r.refused, r.message, what);
  const v = r.value;
  return failed(r.status, undefined, "error" in v ? v.error : v.message, what);
}

/** One JSON code read as the caller: its value, or the tool's error. */
async function readCode<A extends keyof CodeActions>(
  ctx: ToolContext,
  repo: RepoArg,
  action: A,
  params: CodeActions[A]["params"],
  what: string,
  pull?: number,
  /** The repository a compare's head is a branch of, when it isn't `repo`. */
  headRepo: RepoArg | null = null,
): Promise<CodeActions[A]["answer"] | ToolResult> {
  const r: CodeAnswered<CodeActions[A]["answer"]> | CodeFailed | Refused =
    await ctx.call(
      "repo",
      (token) =>
        codeClient.read(code(ctx, token), {
          repo,
          action,
          params,
          ...(pull === undefined ? {} : { pull }),
          ...(headRepo === null ? {} : { headRepo }),
        }),
      CODE_PURPOSE,
    );
  return "refused" in r || !r.ok ? codeError(r, what) : r.value;
}

/** Whether a code read answered a tool error rather than its value. */
function isError(v: unknown): v is ToolResult {
  return (
    typeof v === "object" &&
    v !== null &&
    "content" in v &&
    "structuredContent" in v
  );
}

/** A diff's file as a tool answers it: no highlighting, its patch cut at MAX_PATCH. */
function fileOf(f: CodeDiffFile): Readonly<Record<string, unknown>> {
  const { hl: _hl, ...rest } = f;
  const patch = rest.patch;
  return typeof patch === "string" && patch.length > MAX_PATCH
    ? {
        ...rest,
        patch:
          patch.slice(0, MAX_PATCH) +
          "\n… (cut at " +
          String(MAX_PATCH) +
          " characters)",
        patchCut: true,
      }
    : rest;
}

/** The longest part of `text` from `offset` whose JSON string is at most `max` characters (main's fitPart). */
function fitPart(text: string, offset: number, max: number): string {
  const rest = text.slice(offset);
  if (JSON.stringify(rest).length <= max) return rest;
  let lo = 0;
  let hi = Math.min(rest.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(rest.slice(0, mid)).length <= max) lo = mid;
    else hi = mid - 1;
  }
  // Never end on half of a surrogate pair.
  const c = rest.charCodeAt(lo - 1);
  return rest.slice(0, c >= 0xd800 && c <= 0xdbff ? lo - 1 : lo);
}

/** A blob's bytes, or null past `max` (the rest is cancelled, not read). */
async function bytesOf(
  body: CodeBytes,
  max: number,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** A file's bytes as text, or null when they're binary (a NUL, or not UTF-8). */
function textOf(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

/**
 * A text file's blob id and text on the default branch (S(mcp, code)), for a tool that rewrites it
 * against what it read; a tool error when it can't be read, is over MAX_FILE, or isn't text.
 */
async function readText(
  ctx: ToolContext,
  repo: { readonly owner: string; readonly name: string },
  path: string,
  what: string,
): Promise<{ readonly oid: string; readonly text: string } | ToolResult> {
  const got: CodeStreamed | CodeFailed | Refused = await ctx.call(
    "repo",
    (token) =>
      codeClient.stream(code(ctx, token), {
        repo,
        action: "blob",
        params: { path },
      }),
    CODE_PURPOSE,
  );
  if ("refused" in got || !got.ok) return codeError(got, what);
  const bytes =
    got.body === null ? new Uint8Array(0) : await bytesOf(got.body, MAX_FILE);
  const text = bytes === null ? null : textOf(bytes);
  if (text === null)
    return toolResult(
      true,
      { error: path + " isn't a text file" },
      what + ": " + path + " isn't a text file",
    );
  return { oid: got.oid, text };
}

/** Where line `n` (1-based) starts in `text`: its length past the last line. */
function lineStart(text: string, n: number): number {
  let at = 0;
  for (let line = 1; line < n; line++) {
    const nl = text.indexOf("\n", at);
    if (nl === -1) return text.length;
    at = nl + 1;
  }
  return at;
}

/** How many newlines `text` holds from `from` to `to`. */
function newlines(text: string, from: number, to: number): number {
  let n = 0;
  for (
    let i = text.indexOf("\n", from);
    i !== -1 && i < to;
    i = text.indexOf("\n", i + 1)
  )
    n++;
  return n;
}

/** `text`'s lines, each after its number and a tab (`cat -n`'s form), from line `first`. */
function numbered(text: string, first: number): string {
  const ends = text.endsWith("\n");
  const lines = (ends ? text.slice(0, -1) : text).split("\n");
  return (
    lines.map((l, i) => String(first + i) + "\t" + l).join("\n") +
    (ends ? "\n" : "")
  );
}

/** What read_file says of a Git LFS pointer: where the file it stands for is, or that it isn't here. */
async function lfsNote(
  ctx: ToolContext,
  repo: { readonly owner: string; readonly name: string },
  text: string,
  raw: string,
) {
  const file = lfsPointer(text);
  if (file === undefined) return {};
  // It's beside the read: one that fails leaves the pointer, and says so.
  const told = await ctx
    .call(
      "repo",
      (token) =>
        LfsClient.batch(code(ctx, token), repo, {
          operation: "download",
          files: [{ oid: file.oid, bytes: file.size }],
        }),
      CODE_PURPOSE,
    )
    .catch((error: unknown) => {
      if (error instanceof HttpError) return undefined;
      throw error;
    });
  if (told === undefined)
    return {
      git_lfs: {
        size: file.size,
        note: "This is a pointer to a file kept in Git LFS. githost couldn't tell just now whether its contents are here: read it again.",
      },
    };
  const stands = "files" in told ? told.files[0] : undefined;
  const here = stands?.is === "here";
  const removed = stands?.is === "missing" && stands.removed !== undefined;
  const coming = stands?.is === "missing" && stands.coming === true;
  return {
    git_lfs: {
      size: file.size,
      ...(here
        ? {
            url: raw,
            note: "This is a pointer to a file kept in Git LFS. Its contents are on githost: `url` serves them, with the credential you use here, and so does `git lfs pull` in a clone.",
          }
        : {
            note: coming
              ? "This is a pointer to a file kept in Git LFS. githost is still bringing its contents from GitHub: read it again in a few minutes."
              : removed
                ? "An administrator of the repository removed this file's contents. What's here is the pointer Git LFS keeps to them."
                : "This file's contents aren't on githost. They're kept in Git LFS, and what's here is a pointer to them. In a clone of where they are now, `git lfs fetch --all`, then `git lfs push --all` with this repository's address, sends them.",
          }),
    },
  };
}

const readFile: Tool = {
  name: "read_file",
  title: "Read a file",
  description:
    "A file's text at a ref (UTF-8; binary files report their size only). Files over 1 MB have no content. `start_line` and `end_line` (1-based, inclusive) read only those lines; `numbered` puts each line's number and a tab before it, for citing lines (copy `old` text for commit_files from an unnumbered read). Every answer says its `start_line`, `end_line` and the file's `lines`. A long file or range comes a part at a time: `next_offset` is where the next part starts. For a directory, use list_tree.",
  inputSchema: object(
    {
      repo: S.repo,
      path: P.path,
      ref: P.ref,
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "The character to start from: the previous part's `next_offset`.",
      },
      start_line: {
        type: "integer",
        minimum: 1,
        description: "The first line to read (1-based). Default: 1.",
      },
      end_line: {
        type: "integer",
        minimum: 1,
        description: "The last line to read, included. Default: the last.",
      },
      numbered: {
        type: "boolean",
        description:
          "Each line after its number and a tab, as `cat -n` shows it. Default: false.",
      },
    },
    ["repo", "path"],
  ),
  annotations: { title: "Read a file", ...READ },
  purpose: CODE_PURPOSE,
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const path = cleanPath(str(a, "path"));
    if (path === "") return badArguments("path is required");
    const offset = int(a, "offset", 0, Number.MAX_SAFE_INTEGER);
    if (typeof offset === "string") return badArguments(offset);
    const startLine = int(a, "start_line", 1, Number.MAX_SAFE_INTEGER);
    if (typeof startLine === "string") return badArguments(startLine);
    const endLine = int(a, "end_line", 1, Number.MAX_SAFE_INTEGER);
    if (typeof endLine === "string") return badArguments(endLine);
    if (startLine !== undefined && endLine !== undefined && endLine < startLine)
      return badArguments("end_line comes before start_line");
    const withNumbers = a["numbered"] === true;
    const ref = str(a, "ref");
    const got: CodeStreamed | CodeFailed | Refused = await ctx.call(
      "repo",
      (token) =>
        codeClient.stream(code(ctx, token), {
          repo: r,
          action: "blob",
          params: { path, ...(ref === undefined ? {} : { ref }) },
        }),
      CODE_PURPOSE,
    );
    if ("refused" in got || !got.ok) return codeError(got, "read_file");
    const file = repoPage(ctx, r) + "/blob" + qs({ ref, path });
    // A wiki's page as it is now reads best as the page; one at a ref, or some lines, as the file read.
    const page =
      (ref === undefined ? wikiPageOf(ctx, r, path) : undefined) ?? file;
    const read =
      got.body === null ? new Uint8Array(0) : await bytesOf(got.body, MAX_FILE);
    const size = got.size ?? read?.byteLength ?? null;
    if (read === null || (size !== null && size > MAX_FILE)) {
      return toolResult(false, {
        path,
        sha: got.oid,
        size,
        binary: false,
        content: null,
        too_large: true,
        page,
      });
    }
    const bytes = read;
    const whole = textOf(bytes);
    if (whole === null)
      return toolResult(false, {
        path,
        sha: got.oid,
        size: size ?? bytes.byteLength,
        binary: true,
        content: null,
        page,
      });
    // The lines asked for, as characters: [winStart, winEnd).
    const lines =
      whole === ""
        ? 0
        : newlines(whole, 0, whole.length) + (whole.endsWith("\n") ? 0 : 1);
    if (startLine !== undefined && startLine > Math.max(lines, 1))
      return badArguments(
        "start_line " +
          String(startLine) +
          " is past the file's " +
          String(lines) +
          " lines",
      );
    const winStart = lineStart(whole, startLine ?? 1);
    const winEnd =
      endLine === undefined ? whole.length : lineStart(whole, endLine + 1);
    const from = Math.max(offset ?? winStart, winStart);
    // A part whose JSON (escaping counted) fits the result, from `offset`. Numbers take room too, up
    // to eight characters a line, so a numbered part shrinks until its numbered form fits: cut by the
    // result, the cursor would skip lines the reader never saw.
    const room = MAX_TEXT - 2000;
    const first = newlines(whole, 0, from) + 1;
    let raw = fitPart(whole.slice(0, winEnd), from, room);
    while (withNumbers && raw !== "") {
      const over = JSON.stringify(numbered(raw, first)).length;
      if (over <= room) break;
      raw = fitPart(
        whole.slice(0, winEnd),
        from,
        Math.min(
          JSON.stringify(raw).length - 1,
          Math.floor((JSON.stringify(raw).length * room * 0.95) / over),
        ),
      );
    }
    const end = from + raw.length;
    const truncated = end < winEnd;
    const last =
      raw === ""
        ? first
        : first + newlines(raw, 0, raw.length - (raw.endsWith("\n") ? 1 : 0));
    const ranged = startLine !== undefined || endLine !== undefined;
    return toolResult(false, {
      path,
      sha: got.oid,
      size: size ?? bytes.byteLength,
      binary: false,
      content: withNumbers ? numbered(raw, first) : raw,
      start_line: first,
      end_line: last,
      lines,
      ...(from > 0 ? { offset: from } : {}),
      truncated,
      ...(truncated ? { next_offset: end } : {}),
      ...(await lfsNote(
        ctx,
        r,
        whole,
        repoPage(ctx, r) + "/raw" + qs({ ref, path }),
      )),
      page: ranged ? file + "#L" + String(first) + "-L" + String(last) : page,
    });
  },
};

const listTree: Tool = {
  name: "list_tree",
  title: "List a directory",
  description:
    "The entries of a directory at a ref (name, path, type, mode, blob id, size); with recursive, everything below it.",
  inputSchema: object(
    {
      repo: S.repo,
      path: { ...P.path, description: "A directory (default: the root)." },
      ref: P.ref,
      recursive: { type: "boolean" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 2000,
        description: "At most this many entries (default 500).",
      },
    },
    ["repo"],
  ),
  annotations: { title: "List a directory", ...READ },
  purpose: CODE_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const limit = int(a, "limit", 1, 2000);
    if (typeof limit === "string") return badArguments(limit);
    const ref = str(a, "ref");
    const path = cleanPath(str(a, "path"));
    const tree = await readCode(
      ctx,
      r,
      "tree",
      {
        ...(ref === undefined ? {} : { ref }),
        ...(path === "" ? {} : { path }),
        recursive: a.recursive === true,
        limit: limit ?? 500,
      },
      "list_tree",
    );
    if (isError(tree)) return tree;
    return toolResult(false, {
      ...tree,
      page: repoPage(ctx, r) + "/tree" + qs({ ref, path }),
    });
  },
};

/**
 * How a repository's mods ran, as GET …/push-hooks says it (githost#720): on the caller's seal, so the
 * Repo object decides what they may read of each run, as it does there and on the Mods page.
 */
async function modRuns(
  ctx: ToolContext,
  r: RepoArg,
  limit: number,
  after: string | undefined,
): Promise<ToolResult> {
  const names = await resolve(ctx, r.owner, r.name, []);
  if (isResult(names)) return names;
  const { body, next } = await ctx.call(
    "repo",
    (token) =>
      pushHooksOf(collab(ctx, token), names.repo.id, {
        perPage: String(limit),
        before: after ?? null,
      }),
    COLLAB_PURPOSE,
  );
  return toolResult(false, {
    ...body,
    ...(next === null ? {} : { after: String(next.before) }),
    page: repoPage(ctx, r) + "/mods",
  });
}

const log: Tool = {
  name: "log",
  title: "History",
  description:
    "Commits from a ref, newest first (author, committer, message, and who pushed each); with path, the history of that file or directory. With mods, how the repository's mods (`.githost/mods/`) ran instead, newest first: each run's outcome and what it said, and why one failed or was stopped. Page with `after` (no path) or `cursor` (with path), from the previous result.",
  inputSchema: object(
    {
      repo: S.repo,
      ref: P.ref,
      path: P.path,
      mods: { type: "boolean" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "At most this many (default 30; 10 with mods).",
      },
      after: { type: "string" },
      cursor: { type: "string" },
    },
    ["repo"],
  ),
  annotations: { title: "History", ...READ },
  purpose: CODE_PURPOSE,
  otherPurposes: [COLLAB_PURPOSE],
  // With mods, the directory, then the Repo's GET /push-hooks.
  bound: 2,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const limit = int(a, "limit", 1, 100);
    if (typeof limit === "string") return badArguments(limit);
    const ref = str(a, "ref");
    const path = cleanPath(str(a, "path"));
    if (a.mods === true) {
      if (ref !== undefined || path !== "")
        return badArguments(
          "mods takes no ref or path: runs are the repository's",
        );
      return await modRuns(ctx, r, limit ?? 10, str(a, "after"));
    }
    const page = repoPage(ctx, r) + "/commits" + qs({ ref, path });
    const at = ref === undefined ? {} : { ref };
    if (path === "") {
      const after = str(a, "after");
      const commits = await readCode(
        ctx,
        r,
        "log",
        {
          ...at,
          limit: limit ?? 30,
          ...(after === undefined ? {} : { after }),
        },
        "log",
      );
      if (isError(commits)) return commits;
      return toolResult(false, { commits, page });
    }
    const cursor = str(a, "cursor");
    const history = await readCode(
      ctx,
      r,
      "history",
      {
        ...at,
        path,
        limit: limit ?? 30,
        ...(cursor === undefined ? {} : { cursor }),
      },
      "log",
    );
    if (isError(history)) return history;
    return toolResult(false, {
      commits: history.commits,
      ...(history.next === null ? {} : { cursor: history.next }),
      page,
    });
  },
};

const compare: Tool = {
  name: "compare",
  title: "Compare",
  description:
    "What `head` has that `base` doesn't: its commits (oldest first) and the changed files, `files_per_page` files at a time from `files_page` (long patches are cut). Every file has its counts; a file without a patch says why. With `path`, that one changed file. Use it to read a branch's changes: base = the default branch, head = the branch. A fork's branch is a head too: `owner:branch`, or `owner:repo:branch` where the fork has another name. To see what changed in a pull request since you read it, base = the head you read, head = its head now, and `onto` = the branch it goes into: rebased or not, you get its own changes, without what that branch gained. `since` says what became of it, and is null for a plain push. When the pull request went into another branch as you read it (pull_request's `base_since`), add `was_onto`: `files` are then what merging it does now that it didn't. `since.fromStart` means it conflicts with its branch now, so some of them may be there already; `since.carried` false means it can't be told (`since.why`), and `files` is null: read the whole change.",
  inputSchema: object(
    {
      repo: S.repo,
      base: P.ref,
      head: P.ref,
      onto: {
        ...P.ref,
        description:
          "The branch a pull request goes into, where base and head are two heads it has had.",
      },
      was_onto: {
        ...P.ref,
        description:
          "With onto: the commit it went into as you read base (pull_request's base_since.base.sha).",
      },
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Commits per page (default 30).",
      },
      files_page: { type: "integer", minimum: 1, maximum: 100 },
      files_per_page: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Files per page (default 20).",
      },
      path: {
        type: "string",
        description: "One changed file: its patch alone.",
      },
    },
    ["repo", "base", "head"],
  ),
  annotations: { title: "Compare", ...READ },
  purpose: CODE_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const base = str(a, "base");
    const head = str(a, "head");
    if (base === undefined || head === undefined)
      return badArguments("base and head are required");
    const page = int(a, "page", 1, 1000);
    if (typeof page === "string") return badArguments(page);
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return badArguments(per);
    const fp = int(a, "files_page", 1, 100);
    if (typeof fp === "string") return badArguments(fp);
    const fper = int(a, "files_per_page", 1, 100);
    if (typeof fper === "string") return badArguments(fper);
    const onto = str(a, "onto");
    const wasOnto = str(a, "was_onto");
    if (wasOnto !== undefined && onto === undefined)
      return badArguments(
        "was_onto needs onto, the branch the pull request goes into now",
      );
    const from = headIn(head, r);
    const c = await readCode(
      ctx,
      r,
      "compare",
      {
        base,
        head: from.ref,
        ...(onto === undefined ? {} : { onto }),
        ...(wasOnto === undefined ? {} : { wasOnto }),
        page: page ?? 1,
        perPage: per ?? 30,
        files: true,
      },
      "compare",
      undefined,
      from.repo,
    );
    if (isError(c)) return c;
    const path = cleanPath(str(a, "path"));
    const all = (c.files ?? []).filter((f) => path === "" || f.path === path);
    const filesPage = fp ?? 1;
    const filesPer = fper ?? 20;
    const files = all
      .slice((filesPage - 1) * filesPer, filesPage * filesPer)
      .map(fileOf);
    return toolResult(false, {
      ...c,
      // Not told: null, which no reader takes for "nothing differs".
      files: c.files === null ? null : files,
      files_page: filesPage,
      ...(filesPage * filesPer < all.length
        ? { files_next_page: filesPage + 1 }
        : {}),
      page: repoPage(ctx, r) + "/compare" + qs({ base, head }),
    });
  },
};

const pullFiles: Tool = {
  name: "pull_files",
  title: "A pull request's files",
  description:
    "The files a pull request changes, with patches (long ones cut), a page at a time.",
  inputSchema: object(
    {
      repo: S.repo,
      number: { type: "integer", minimum: 1 },
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["repo", "number"],
  ),
  annotations: { title: "A pull request's files", ...READ },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [CODE_PURPOSE],
  // The directory batch, the pull, its diff.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = int(a, "number", 1, 2 ** 31);
    if (typeof number !== "number")
      return badArguments(
        typeof number === "string" ? number : "number is required",
      );
    const page = int(a, "page", 1, 1000);
    if (typeof page === "string") return badArguments(page);
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return badArguments(per);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const pull = await ctx.call("repo", (token) =>
      PullsClient.get(collab(ctx, token), repoId, number),
    );
    const perPage = per ?? 30;
    const p = page ?? 1;
    const diff = await readCode(
      ctx,
      r,
      "diff",
      { base: pull.base.oid, head: pull.head.oid, page: p, perPage },
      "pull_files",
      number,
    );
    if (isError(diff)) return diff;
    return toolResult(false, {
      files: diff.files.map(fileOf),
      total_files: diff.totalFiles,
      more: p * perPage < diff.totalFiles,
      page: repoPage(ctx, r) + "/pull/" + String(number) + "/files",
    });
  },
};

/** A search item's matches as main showed them, within the per-file and per-result budget. */
function matchesOf(
  item: CodeActions["search"]["answer"]["items"][number],
  budget: { left: number; cut: boolean },
): { line: number; fragment: string; ranges: [number, number][] }[] {
  const out: { line: number; fragment: string; ranges: [number, number][] }[] =
    [];
  for (const m of item.matches) {
    if (out.length >= MATCHES_PER_FILE || budget.left <= 0) {
      budget.cut = true;
      break;
    }
    budget.left--;
    const fragment = m.text.slice(0, MAX_FRAGMENT);
    out.push({
      line: m.line,
      fragment,
      ranges: m.ranges.filter(([, end]) => end <= fragment.length),
    });
  }
  if ((item.match_lines ?? 0) > out.length) budget.cut = true;
  return out;
}

/** What a code search asks that a wiki's doesn't: qualifiers (`path:`, `language:`) and /regexes/. */
const NOT_WORDS = /(?:^|\s)(?:-?[a-z_]+:\S+|\/(?:[^/\\]|\\.)+\/)(?=\s|$)/gi;

/** A wiki's search answers at most this many pages at once (`GET /wiki/search`). */
const WIKI_PER_PAGE = 50;

/** The wiki's index, asked as the caller; undefined when `owner/wikiName` is no wiki. Throws 404 and 422. */
async function askWiki(
  ctx: ToolContext,
  owner: string,
  wikiName: string,
  ask: Wiki.Search,
): Promise<Wiki.Found | undefined> {
  // Found by its name, as wiki_pages finds it: not resolve(), since search's first page is about another.
  const { repo: wiki } = await repoAndLogins(
    ctx.directory,
    owner,
    wikiName,
    [],
  );
  if (wiki === undefined) return undefined;
  return ctx.call(
    "repo",
    (token) => WikiClient.search(collab(ctx, token), wiki.id, ask),
    COLLAB_PURPOSE,
  );
}

/** Found pages with their lines, at most MATCHES_PER_FILE a page and `cap` in all; `at` is the wiki's address. */
function foundPages(found: Wiki.Found, at: string, cap: number) {
  let left = cap;
  return found.pages.map((p) => {
    const lines = p.lines.slice(
      0,
      Math.max(0, Math.min(MATCHES_PER_FILE, left)),
    );
    left -= lines.length;
    return {
      name: p.name,
      path: p.path,
      matches: lines.map((l) => ({
        line: l.line,
        fragment: l.text.slice(0, MAX_FRAGMENT),
        ranges: l.ranges.filter(([, end]) => end <= MAX_FRAGMENT),
      })),
      page: at + encodeURIComponent(p.name),
    };
  });
}

/**
 * The pages of `r`'s wiki that say `q`, for search's first page, from the wiki's own index: words in
 * any of their forms, read as the caller, so whoever can't read it gets none of it. Undefined with no
 * wiki, no words for it to look for, or none that matches. It never fails the search it's beside.
 */
async function wikiMatches(
  ctx: ToolContext,
  r: RepoArg,
  q: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const repo = r.owner + "/" + r.name + ".wiki";
  const words = q.replace(NOT_WORDS, " ").trim();
  if (words === "") return undefined;
  try {
    const found = await askWiki(ctx, r.owner, r.name + ".wiki", {
      q: words,
      perPage: WIKI_PAGES,
    });
    if (found === undefined) return undefined;
    if (found.total === 0 && found.state === "current") return undefined;
    return {
      repo,
      total_count: found.total,
      ...(found.state === "current" ? {} : { index_behind: true }),
      pages: foundPages(found, repoPage(ctx, r) + "/wiki/", MAX_WIKI_MATCHES),
    };
  } catch (e) {
    // Not readable by this caller, or no words the wiki looks for: nothing of it. Else: unread.
    if (e instanceof HttpError && (e.status === 404 || e.status === 422))
      return undefined;
    console.warn(failureLine("search: the wiki wasn't read", e));
    return { repo, unread: true };
  }
}

/** search on a wiki's own repository (`owner/name.wiki`): its index alone, page by page. */
async function searchWiki(
  ctx: ToolContext,
  r: RepoArg,
  q: string,
  page: number,
  per: number,
): Promise<ToolResult> {
  const words = q.replace(NOT_WORDS, " ").trim();
  if (words === "")
    return badArguments(
      "a wiki's search looks for words: path:, language: and /regexes/ aren't read there",
    );
  const of = { owner: r.owner, name: r.name.replace(/\.wiki$/i, "") };
  try {
    const found = await askWiki(ctx, r.owner, r.name, {
      q: words,
      page,
      perPage: Math.min(per, WIKI_PER_PAGE),
    });
    if (found === undefined)
      return failed(404, "not-found", "Not Found", "search");
    return toolResult(false, {
      total_count: found.total,
      incomplete_results: found.state !== "current" || found.truncated,
      ...(found.state === "current" ? {} : { index_behind: true }),
      pages: foundPages(found, repoPage(ctx, of) + "/wiki/", MAX_MATCHES),
      page:
        repoPage(ctx, of) +
        "/search" +
        qs({ q: words, type: "wiki", page: page > 1 ? page : undefined }),
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404)
      return failed(404, "not-found", "Not Found", "search");
    if (e instanceof HttpError && e.status === 422)
      return badArguments(
        "there's no word in the query for a wiki's search to look for",
      );
    throw e;
  }
}

/** Pages search answers at once across wikis, unless told. */
const WIKIS_PER_PAGE = 10;

/** search with no repository: the pages of every wiki the caller reads, as GET /search/wikis. */
async function searchEveryWiki(
  ctx: ToolContext,
  q: string,
  page: number,
  per: number,
): Promise<ToolResult> {
  const asked = wikiQuery(q);
  if (asked.ignored.length > 0)
    return badArguments(
      "a search across wikis can't apply " +
        asked.ignored.join(", ") +
        ": name a repository in `repo` to search its files, or put it in quotes to search for the words",
    );
  if (page * per > MAX_WIKI_PAGES)
    return badArguments(
      "only the first " +
        String(MAX_WIKI_PAGES) +
        " pages of a search across wikis are answered: say more of what the page says",
    );
  try {
    const found = await ctx.call(
      "repo",
      (token) =>
        searchWikis(
          { RepoService: ctx.bindings.RepoService, token },
          {
            q: asked.words,
            in: asked.in,
            owner: asked.owner ?? undefined,
            page,
            perPage: per,
          },
        ),
      READS_PURPOSE,
    );
    return toolResult(false, {
      incomplete_results:
        found.incomplete === true || found.omitted !== undefined,
      ...(found.withheld === undefined ? {} : { withheld: found.withheld }),
      pages: found.pages.map((p) => {
        const r = { owner: p.ownerLogin, name: p.repoName };
        return {
          repo: r.owner + "/" + r.name + ".wiki",
          name: p.name,
          path: p.path,
          title: p.title,
          matches: p.lines.map((l) => ({
            fragment: l.text.slice(0, MAX_FRAGMENT),
            ranges: l.ranges.filter(([, end]) => end <= MAX_FRAGMENT),
          })),
          page: repoPage(ctx, r) + "/wiki/" + encodeURIComponent(p.name),
        };
      }),
      next_page: found.more ? page + 1 : null,
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 422)
      return badArguments("there's no word in the query to look for");
    throw e;
  }
}

const search: Tool = {
  name: "search",
  title: "Search code and wiki",
  description:
    'Search a repository\'s files, and its wiki\'s pages with them, with each match\'s line and text (at most 5 a file, 100 in all; matches_truncated says when more matched): words match anywhere (case-insensitive), "an exact phrase", /a regex/, NOT term, a OR b, path:dir/, language:ts, extension:md. The first page\'s `wiki` has the best 5 wiki pages that match, beside the files in `items`: there a word matches in any of its forms ("deploying" finds "deploy"), "phrases", NOT and OR work, word* is a word\'s start, and path: and /regex/ are left out. Read one with read_file on `wiki.repo` at its `path`. For more of them, search the wiki\'s own repository, owner/name.wiki: there `pages` answers from its index alone, with `page` and `per_page` (at most 50).\n\nLeave `repo` out to find a page in every wiki you can read: `pages` has the best matches, 10 unless `per_page` says, to the first 100, each with its wiki as `repo`. There words match exactly as typed, and in:title, in:body and user:owner narrow them.',
  inputSchema: object(
    {
      repo: {
        ...S.repo,
        description:
          'The repository, "owner/name"; left out, every wiki you can read.',
      },
      query: { type: "string" },
      page: { type: "integer", minimum: 1, maximum: 100 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["query"],
  ),
  annotations: { title: "Search code and wiki", ...READ },
  purpose: CODE_PURPOSE,
  otherPurposes: [COLLAB_PURPOSE, READS_PURPOSE],
  // The repository's search; the wiki's name in the directory, then its index.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const q = str(a, "query");
    if (q === undefined) return badArguments("query is required");
    // The repository is the tool's argument: a query naming its own can't widen past it.
    if (/(^|\s)repo:/.test(q))
      return badArguments("name the repository in repo, not in the query");
    const page = int(a, "page", 1, 100);
    if (typeof page === "string") return badArguments(page);
    const per = int(a, "per_page", 1, 100);
    if (typeof per === "string") return badArguments(per);
    if (str(a, "repo") === undefined)
      return searchEveryWiki(ctx, q, page ?? 1, per ?? WIKIS_PER_PAGE);
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    // A wiki's own repository: its index answers, as the wiki's search does.
    if (/\.wiki$/i.test(r.name))
      return searchWiki(ctx, r, q, page ?? 1, per ?? 30);
    const [found, wiki] = await Promise.all([
      readCode(
        ctx,
        r,
        "search",
        { q, page: page ?? 1, per_page: per ?? 30 },
        "search",
      ),
      (page ?? 1) > 1 ? undefined : wikiMatches(ctx, r, q),
    ]);
    if (isError(found)) return found;
    const budget = { left: MAX_MATCHES, cut: false };
    const items = found.items.map((i) => ({
      path: i.path,
      sha: i.sha,
      language: i.language,
      matches: matchesOf(i, budget),
      ...(i.content_indexed === false ? { path_only: true } : {}),
    }));
    return toolResult(false, {
      total_count: found.total_count,
      incomplete_results: found.incomplete_results,
      ...(found.path_only === undefined
        ? {}
        : { path_only_files: found.path_only }),
      ...(found.behind ? { index_behind: true, indexed: found.indexed } : {}),
      ...(wiki === undefined ? {} : { wiki }),
      items,
      ...(budget.cut ? { matches_truncated: true } : {}),
      page: repoPage(ctx, r) + "/search" + qs({ q }),
    });
  },
};

export {
  CODE_PURPOSE,
  compare,
  listTree,
  log,
  pullFiles,
  readCode,
  readFile,
  readText,
  search,
};
