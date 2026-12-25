---
title: "Keep your computer's paths out"
does: "Refuses a push that adds a line with somebody's home folder in it, such as /Users/ and their name, before it's published."
writes: "Which file and lines each is in, and what to write there instead. It reads every commit a push brings, so a path that a later commit takes out again is refused too. A file over 500 KB isn't read, and goes in."
skip: "When your code or guides are full of example paths, such as a home folder for a made-up person."
example_what: "Refuses a push that adds notes/setup.md"
example: "notes/setup.md:12 names a folder on somebody's computer. Either:\n- write `~/` there, or a path from the top of the repository;\n- or, if the name is made up, write `you` in its place, or add `<!-- paths-ok -->` to its line, which doesn't show on the page.\nIf you're pushing with git, amend the commit: a new one on top would leave the path in the history."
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

// How many files a refusal names, and how many lines in each.
const MOST = 5;

export const permissions = {};

export function register(on) {
  // partial: what a push is too big to show, such as a file over 500 KB, isn't read, and passes.
  on("pre-receive", { paths: ["**"], content: true, partial: true }, function noHomePaths($, e, next) {
    const nobodys = (name: string) => PASS.has(name.toLowerCase().replace(/[.-]+$/, ""));
    const names = (line: string) =>
      !line.includes("paths-ok") &&
      [...line.replace(WEB, "/").matchAll(HOME)].some((m) => !nobodys(m[1]));
    const found = new Map();
    let count = 0;
    let windows = false;
    let earlier = false;
    // A change with a commit is what that commit holds and a later one changed again. Those first: each file is named
    // once, by the first commit to change.
    for (const c of [...e.changes.filter((c) => c.commit), ...e.changes.filter((c) => !c.commit)]) {
      if (c.new === undefined || found.has(c.path)) continue;
      // Only what the push adds: a file that already had one can still be changed.
      let had: Set<string> | undefined;
      const lines: number[] = [];
      let [line, counted] = [1, 0];
      // From one folder to the next, since a long file is slow to go through line by line.
      const find = new RegExp(HOME);
      for (let m = find.exec(c.new); m !== null; m = find.exec(c.new)) {
        if (nobodys(m[1])) continue;
        const start = c.new.lastIndexOf("\n", m.index) + 1;
        const end = c.new.indexOf("\n", m.index);
        const text = c.new.slice(start, end === -1 ? undefined : end);
        if (names(text) && !(had ??= new Set((c.old ?? "").split("\n"))).has(text)) {
          line += c.new.slice(counted, start).split("\n").length - 1;
          counted = start;
          lines.push(line);
          windows ||= m[0].includes("\\");
          if (lines.length > MOST) break;
        }
        if (end === -1) break;
        find.lastIndex = end;
      }
      if (lines.length === 0) continue;
      count += lines.length;
      earlier ||= c.commit !== undefined;
      const more = lines.length > MOST ? " and more" : "";
      found.set(c.path, `${c.path}:${lines.slice(0, MOST).join(", ")}${more}${c.commit ? ` in ${c.commit.slice(0, 7)}` : ""}`);
    }
    if (found.size === 0) return next(e);
    // The file and the lines, never the words: a refusal is kept with the repository's runs.
    const places = [...found.values()].slice(0, MOST).join("; ") + (found.size > MOST ? `; and ${found.size - MOST} more files` : "");
    const each = count === 1 ? "names a folder" : "each name a folder";
    const home = windows ? "`~/` there (`%USERPROFILE%\\` on Windows)" : "`~/` there";
    // On a page, a bare paths-ok would be there for everybody to read.
    const page = [...found.keys()].every((path) => /\.(md|markdown|html?)$/i.test(path));
    const mark = page ? "`<!-- paths-ok -->` to its line, which doesn't show on the page" : "`paths-ok` to its line, in a comment";
    // A path in an earlier commit came with git for certain. In the last one, it may have been written on the website.
    const git = earlier
      ? "Do it in the commit that adds the path, since a new one on top leaves it in the history."
      : "If you're pushing with git, amend the commit: a new one on top would leave the path in the history.";
    // What's wrong first, since git's last line shows only that. Then each way on, on a line of its own.
    return {
      refuse: [
        `${places} ${each} on somebody's computer. Either:`,
        `- write ${home}, or a path from the top of the repository;`,
        `- or, if the name is made up, write \`you\` in its place, or add ${mark}.`,
        git,
      ].join("\n"),
    };
  });
}
```
