// Whether the default branch still uses a file kept in Git LFS, asked before an administrator removes it
// for good: it's a warning, never a refusal of theirs. One call, the engine's walk of that branch's tree
// for the one blob that is the file's pointer, whatever the repository's size; it reads no blob.
//
// It looks for the pointer git-lfs writes. One written another way (with git-lfs's extension lines, or
// by hand) is the same file under another blob, and isn't found.
import type { CodeTreeEntry } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Lfs from "./lfs.ts";

/** The most paths named; `files` counts them all. */
const NAMED = 3;

/** The id of the blob that git-lfs's pointer to `file` is. */
async function pointerBlob({ oid, bytes }: Lfs.Asked): Promise<string> {
  const text =
    "version https://git-lfs.github.com/spec/v1\noid sha256:" +
    oid +
    "\nsize " +
    String(bytes) +
    "\n";
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(
      "blob " + String(text.length) + String.fromCharCode(0) + text,
    ),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Where the default branch uses `file`; `files` is undefined when githost couldn't tell. */
async function useOf(context: Repo.Context, file: Lfs.Asked): Promise<Lfs.Use> {
  const head = RefsSql.selectHead(context.sql, context.entity.defaultBranch);
  const commit =
    head === undefined ? undefined : RefsSql.select(context.sql, head)?.oid;
  if (head === undefined || commit === undefined)
    return { branch: undefined, files: 0, paths: [] };
  const branch = head.slice("refs/heads/".length);
  const blob = await pointerBlob(file);
  const said = await context.ports.engine.code<{
    readonly entries: readonly CodeTreeEntry[];
    readonly truncated: boolean;
  }>(await codeGrant(context, null), "tree", {
    commit,
    path: "",
    recursive: true,
    blob,
  });
  // Found is found, however far the walk got; not found is an answer only from a whole one.
  // An engine deployed before `blob` lists every file, so each one's id is looked at here too.
  const paths = said.ok
    ? said.value.entries.filter((e) => e.oid === blob).map((e) => e.path)
    : [];
  return {
    branch,
    files:
      paths.length === 0 && (!said.ok || said.value.truncated)
        ? undefined
        : paths.length,
    paths: paths.slice(0, NAMED),
  };
}

export { pointerBlob, useOf };
