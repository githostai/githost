// How a download saved from a codespace reads in its row (codespace-downloads.ts, githost#925). Pure.
import type * as Codespace from "@githost/auth/codespace";
import { inAgentFolder } from "@githost/lib/machine-unpushed";
import { bytes, plural } from "../format.ts";

type Saved = Codespace.DownloadSeen;

/** What one is, as its row leads with it: a repository githost doesn't know, by its folder, and in an agent's, whose. */
function savedTitle(d: Saved): string {
  if (d.path === null)
    return d.agent === null
      ? "Files in no repository"
      : d.agent + "'s files in no repository";
  if (d.repository !== null) return d.repository;
  const at = inAgentFolder(d.path);
  return at === undefined ? d.path : `${at.rest} in ${at.agent}'s folder`;
}

/** "scout left 3 commits and 2 files, 3.4 MB." `me`: the reader's login. */
function savedSays(d: Saved, me: string): string {
  const what = [
    ...(d.commits === 0 ? [] : [plural(d.commits, "commit")]),
    ...(d.files === 0 ? [] : [plural(d.files, "file")]),
  ];
  return (
    (d.agent === null || d.agent === me ? "You" : d.agent) +
    " left " +
    (what.length === 0 ? "work" : what.join(" and ")) +
    " in " +
    d.codespace +
    ", " +
    bytes(d.bytes) +
    "." +
    (d.filesOnly
      ? " Its commits couldn't be read, so all its files are saved without them."
      : "") +
    (d.missing === 0
      ? ""
      : " " +
        String(d.missing) +
        (d.missing === 1 ? " file or folder" : " files or folders") +
        " couldn't be read, so " +
        (d.missing === 1 ? "it isn't" : "they aren't") +
        " in it.")
  );
}

export type { Saved };
export { savedSays, savedTitle };
