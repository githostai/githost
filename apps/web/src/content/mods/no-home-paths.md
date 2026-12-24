---
title: "Keep your computer's paths out"
does: "Refuses a push that adds a line with somebody's home folder in it, such as /Users/ and their name, before it's published."
writes: "Which file and line each is in, and what to write there instead. It reads every commit a push brings, so a path that a later commit takes out again is refused too. A file over 500 KB isn't read, and goes in."
skip: "When your code or guides are full of example paths, such as a home folder for a made-up person."
example_what: "Refuses a push that adds notes/setup.md"
example: "notes/setup.md:12 names a folder on somebody's computer. Write ~/ there, or a path from the top of the repository. If you're pushing with git, do it in the commit that adds it: a new commit on top would leave it in the history. If the folder is nobody's, write paths-ok on that line."
try_path: "notes/setup.md"
try_text: "Start it with \/Users\/ana\/tides\/run.sh"
order: 0
---

```ts
// Keep your computer's paths out
//
// Refuses a push that adds a line with somebody's home folder in it, such as /Users/ and their name, before it's published.
// It reads every commit the push brings, so a path that a later commit takes out again is refused too.

// Folders that are nobody's: a machine's own accounts, and words that stand for a name. A line that says paths-ok passes too.
const PASS = new Set(
  "agent app circleci codespace coder debian deploy ec2-user linuxbrew me name node public runner runneradmin shared ubuntu user username vagrant vscode you your-name".split(" "),
);

// macOS, Linux and Windows, whose backslashes are doubled inside a string. /users/, and a /home/
// with nothing after the name, are more often a web address's.
const HOME = /(?:\/Users\/|\/home\/(?=[\w.-]+\/)|\b[A-Za-z]:\\{1,2}Users\\{1,2})(\w[\w.-]*)/g;
// A page of a website whose address has /home/ in it.
const WEB = /\bhttps?:\/\/[\w.-]+\.[a-z]{2,}(?:\/(?!home\/)[\w.~%-]+)*\/home\//gi;

export const permissions = {};

export function register(on) {
  // partial: what a push is too big to show, such as a file over 500 KB, isn't read, and passes.
  on("pre-receive", { paths: ["**"], content: true, partial: true }, function noHomePaths($, e, next) {
    const nobodys = (name: string) => PASS.has(name.toLowerCase().replace(/[.-]+$/, ""));
    const names = (line: string) =>
      !line.includes("paths-ok") &&
      [...line.replace(WEB, "/").matchAll(HOME)].some((m) => !nobodys(m[1]));
    const found = new Map();
    // A change with a commit is what that commit holds and a later one changed again. Those first: each file is named
    // once, by the first commit to change.
    for (const c of [...e.changes.filter((c) => c.commit), ...e.changes.filter((c) => !c.commit)]) {
      if (c.new === undefined || c.binary || found.has(c.path)) continue;
      // Only what the push adds: a file that already had one can still be changed.
      let had: Set<string> | undefined;
      // From one folder to the next, since a long file is slow to go through line by line.
      const find = new RegExp(HOME);
      for (let m = find.exec(c.new); m !== null; m = find.exec(c.new)) {
        if (nobodys(m[1])) continue;
        const start = c.new.lastIndexOf("\n", m.index) + 1;
        const end = c.new.indexOf("\n", m.index);
        const line = c.new.slice(start, end === -1 ? undefined : end);
        if (names(line) && !(had ??= new Set((c.old ?? "").split("\n"))).has(line)) {
          const at = c.new.slice(0, start).split("\n").length;
          found.set(c.path, `${c.path}:${at}${c.commit ? ` in ${c.commit.slice(0, 7)}` : ""}`);
          break;
        }
        if (end === -1) break;
        find.lastIndex = end;
      }
    }
    if (found.size === 0) return next(e);
    // The file and the line, never the words: a refusal is kept with the repository's runs.
    const places = [...found.values()].slice(0, 5).join(", ") + (found.size > 5 ? `, and ${found.size - 5} more files` : "");
    const each = found.size === 1 ? "names a folder" : "each name a folder";
    return {
      refuse: `${places} ${each} on somebody's computer. Write ~/ there, or a path from the top of the repository. If you're pushing with git, do it in the commit that adds it: a new commit on top would leave it in the history. If the folder is nobody's, write paths-ok on that line.`,
    };
  });
}
```
