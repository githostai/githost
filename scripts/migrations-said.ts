// What check.ts says of a change to a migration, to whoever is about to land it.
//
// A store runs each migration once and records it, so one that has run anywhere can't be mended by editing it: old
// objects keep what it did, and new ones get the edit (docs/contributing/storage.md). Somebody reads each before it
// lands. On 2026-12-26 four had reached main unread, all from careful people, who didn't know at the moment it mattered.
// It's said and never refused, so nobody is stopped with no reader about. It can't see a migration written in code
// (`run:` in a -sql.ts), which has no file: the reader looks for those as each release is picked.
import { spawnSync } from "node:child_process";
import { lastRelease } from "./last-release.ts";

/** Who reads them. */
const READER = "@githost/floor-schema";

const MIGRATION = /^(?:apps|packages)\/[^/]+\/migrations\//;

/** The lines for these changed files, of which `released` are in the last release. */
export function migrationWords(
  files: readonly string[],
  released: readonly string[],
): string[] {
  if (files.length === 0) return [];
  return [
    `this changes ${files.length === 1 ? "a migration" : "migrations"}: ${files.join(", ")}. Once one has run on any githost, it can't be edited, only followed by the next number. Before it lands, ask ${READER} on its issue (in a message, if the change is private for now) to read it, with the commit.`,
    ...released.map(
      (f) =>
        `${f} is in a release already, so githost.ai has run it or is about to. Add the next number instead.`,
    ),
  ];
}

/** What to say of a change: its migrations added, edited, renamed or deleted. Nothing for any other. */
export function migrationsSaid(
  root: string,
  changed: readonly string[],
): string[] {
  const files = changed.filter((f) => MIGRATION.test(f));
  if (files.length === 0) return [];
  // A machine told which files changed (GATE_FILES) may have no release to look in.
  const release = lastRelease(root);
  const released =
    release === undefined
      ? []
      : files.filter(
          (f) =>
            spawnSync("git", ["cat-file", "-e", `${release}:${f}`], {
              cwd: root,
            }).status === 0,
        );
  return migrationWords(files, released);
}
