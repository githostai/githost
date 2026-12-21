// Whether every migration an older version has is still here with the same SQL. A store that ran one
// never runs it again (docs/contributing/storage.md, "Append only"), so an edit reaches only new
// stores, and nothing says that the two have drifted apart. Comments may change.
import { execFileSync } from "node:child_process";

const MIGRATIONS = ":(glob)**/migrations/**/*.sql";

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });

/** The SQL without its comments and with its white space folded, strings and quoted names kept whole. */
export const sqlOf = (text: string): string =>
  text
    .replace(
      /('(?:[^']|'')*'|"(?:[^"]|"")*")|--[^\n]*|\/\*[\s\S]*?\*\//g,
      (_all, quoted: string | undefined) => quoted ?? " ",
    )
    .replace(/\s+/g, " ")
    .trim();

/** Each migration `from` has that `to` lacks, or has with other SQL: none, where nothing drifts. */
export function changedSince(root: string, from: string, to: string): string[] {
  const changed = git(
    root,
    ...["diff", "--no-renames", "--name-status", "--diff-filter=MD"],
    ...[from, to, "--", MIGRATIONS],
  );
  return changed
    .split("\n")
    .filter((l) => l !== "")
    .flatMap((l) => {
      const [status = "", file = ""] = l.split("\t");
      if (status === "D") return [`${file}: gone`];
      return sqlOf(git(root, "show", `${from}:${file}`)) ===
        sqlOf(git(root, "show", `${to}:${file}`))
        ? []
        : [`${file}: its SQL changed`];
    });
}
