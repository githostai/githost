//! What the engine answers to each code read the Repo DO keeps for a day (apps/repo/src/code/code-cache.ts), recorded
//! beside the cache's version. A kept answer is found by the read's params, so when the engine starts to answer the
//! same read differently (a field, a renderer, a new release of a highlighter), everybody is shown the old answer for up
//! to a day unless its version there is raised with it: RENDERED_VERSION for rendered Markdown, CODE_CACHE_VERSION for the rest. This asks a small repository every such read and says so when
//! an answer changed and the version didn't.
//!
//! The recording is tests/kept-answers.jsonl: the version, then a read a line, so a diff shows which changed. To make it again, once the version is raised where it has to be:
//!
//!     GITHOST_RECORD=1 cargo test -p githost-engine kept_answers
//!
//! What it can't see: two branches that each raise the version to the same number, with one deployed before the other
//! lands. The second passes, though answers kept under that number have changed. They're gone in a day.
//!
//! A change to the repository made here changes its commits' ids, and with them most answers: raise the version for it as
//! for any other, which costs a day's reads their first answer. A new read, or a new file in a read of its own, is only
//! recorded.
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::api::Out;
use crate::upload_bench::{Net, gateway};
use crate::{Cfg, View, code};

const RECORDED: &str = "tests/kept-answers.jsonl";
const CACHE: &str = include_str!("../../../apps/repo/src/code/code-cache.ts");
const READS: &str = include_str!("../../../apps/repo/src/code/code-ops.ts");

/// One file for each language people read here most, with a comment, a string, a number, a keyword and a name in each.
const FILES: &[(&str, &str)] = &[
    ("src/lib/one.ts", "// A comment\nexport const n: number = 42;\n/** Doc */\nasync function go(a?: string): Promise<void> {\n  if (a === `x${n}`) return;\n  throw new Error('no');\n}\n"),
    ("src/View.tsx", "import { x } from \"./x\";\nexport const View = ({ a }: { a: string }) => <p class=\"b\">{a} &amp; {x}</p>;\n"),
    ("src/old.js", "'use strict';\nconst re = /a+b/g; // re\nmodule.exports = { re, n: 0x1f };\n"),
    ("src/main.rs", "//! Docs\nuse std::fmt;\n#[derive(Debug)]\npub struct A<'a>(&'a str);\nfn main() {\n    println!(\"{:?} {}\", A(\"b\"), 1_000u64);\n}\n"),
    ("tools/run.py", "#!/usr/bin/env python3\n\"\"\"Doc.\"\"\"\nimport os\n\n@dec\ndef f(a: int = 3) -> str:\n    return f\"{a}\" + 'b'  # end\n"),
    ("tools/run.sh", "#!/bin/sh\nset -eu\nfor f in \"$@\"; do echo \"${f%.txt}\" 'x'; done # end\n"),
    ("go/main.go", "package main\n\nimport \"fmt\"\n\n// Doc\nfunc main() { fmt.Println(\"a\", 1.5, nil) }\n"),
    ("java/A.java", "package a;\n/** Doc */\npublic final class A { static int n = 1; String s() { return \"b\"; } }\n"),
    ("c/a.c", "#include <stdio.h>\n#define N 3\nint main(void) { /* c */ return printf(\"%d\\n\", N); }\n"),
    ("web/page.html", "<!doctype html>\n<!-- c -->\n<p class=\"a\">b &lt; c</p>\n<script>let a = 1;</script>\n"),
    ("web/page.astro", "---\nconst a = 1;\n---\n<p class=\"b\">{a}</p>\n<style>p { color: red; }</style>\n"),
    ("web/site.css", "/* c */\n:root { --a: 1px; }\n.b:hover > a[href] { color: #fff; margin: 0 var(--a); }\n"),
    ("conf/a.json", "{\"a\": [1, true, null, \"b\"]}\n"),
    ("conf/a.yml", "# c\non:\n  push: { branches: [main] }\njobs: &x\n  a: \"b\"\n"),
    ("conf/a.toml", "# c\n[a]\nb = \"c\"\nn = 1\n"),
    ("db/a.sql", "-- c\nSELECT count(*) AS n FROM t WHERE a = 'b' AND c > 1;\n"),
    ("Dockerfile", "FROM scratch AS a\n# c\nCOPY --from=a /b /c\nCMD [\"/c\"]\n"),
    ("docs/guide.md", "# Guide\n\n[up](../src) and [one](../src/lib/one.ts#L2)\n"),
    ("docs/readme.txt", "Plain <text> & https://example.invalid\n"),
    ("README.md", README),
];

const README: &str = "# Title <b>x</b>\n\nA [link](docs/guide.md), a [folder](src), ![img](a.png), <https://example.invalid> and `code`.\n\n- [x] done\n- [ ] not\n  1. nested\n\n| a | b |\n|:--|--:|\n| 1 | ~~2~~ |\n\n> [!NOTE]\n> Said.\n\n```ts\nconst a = 1; // c\n```\n\n```mermaid\ngraph TD; a-->b\n```\n\n![from elsewhere](https://example.invalid/a.png)\n\n| a | words | more |\n|---|:--|---|\n| 1 | A cell with more words in it than fit across a phone, in the middle | 2 |\n| 3 | few | And one with as many words as that in it, in the last column |\n\nWrite to ada@example.invalid or see www.example.invalid.\n\nA note[^1], :tada:, $x^2$ and $\\nosuchcommand x$.\n\n$$\\frac{a}{b}$$\n\n[^1]: Here.\n\n<details><summary>More</summary>\n\n*In* **it**\n\n</details>\n\n<script>no()</script>\n";

/// A comment's Markdown, with what only a comment has: people named, issues, a pull request, and a commit where SHA is.
const COMMENT: &str = "@ada, @a-bot and @nobody see #3, #4, #99, ada/notes#4 and SHA.\nA second line, https://example.invalid/a?b=c.\n\n```suggestion\nlet a = 2;\n```\n\n```diff\n-a\n+b\n```\n";

fn git(dir: &Path, at: u32, args: &[&str]) -> String {
    // Its own settings alone and a clock of its own, so every machine makes the same ids.
    let when = format!("{} +0000", 1_700_000_000 + at * 3600);
    let mut command = std::process::Command::new("git");
    // What this runs in may name an author for git, or give it settings, and both win over its own.
    for (name, _) in std::env::vars_os().filter(|(name, _)| name.to_string_lossy().starts_with("GIT_")) {
        command.env_remove(name);
    }
    let out = command
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=Ada", "-c", "user.email=ada@example.invalid"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_DATE", &when)
        .env("GIT_COMMITTER_DATE", &when)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// The versions answers are kept under, by their names in code-cache.ts.
const VERSIONS: [&str; 2] = ["CODE_CACHE_VERSION", "RENDERED_VERSION"];

fn version(name: &str) -> u64 {
    let (_, rest) = CACHE.split_once(&format!("const {name} = ")).unwrap_or_else(|| panic!("{name} in code-cache.ts"));
    rest.split(';').next().unwrap().trim().parse().unwrap_or_else(|_| panic!("{name} is a number"))
}

/// The version `action`'s answers are kept under: code-cache.ts's `RENDERED` says which are rendered.
fn version_of(action: &str) -> &'static str {
    let (_, rest) = CACHE.split_once("const RENDERED: ").expect("RENDERED in code-cache.ts");
    VERSIONS[usize::from(rest.split(';').next().unwrap().contains(&format!("\"{action}\"")))]
}

/// The actions code-ops.ts asks through its cache: each `engine(call, "<action>", …)`.
fn kept_actions() -> BTreeSet<&'static str> {
    let named = READS.split("call,").skip(1).filter_map(|after| after.trim_start().strip_prefix('"')?.split_once('"'));
    named.map(|(action, _)| action).filter(|a| a.chars().all(|c| c.is_ascii_lowercase() || c == '-')).collect()
}

/// Every kept read of the repository made here, by a name that says which it is, with the version it's kept under.
fn answers() -> BTreeMap<String, (&'static str, Value)> {
    let root = std::env::temp_dir().join(format!("kept-answers-{}", std::process::id()));
    std::fs::remove_dir_all(&root).ok();
    let src = root.join("src");
    std::fs::create_dir_all(&src).unwrap();
    let write = |path: &str, text: &str| {
        let to = src.join(path);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::write(to, text).unwrap();
    };
    git(&src, 0, &["init", "-q", "-b", "main"]);
    for (path, text) in FILES {
        write(path, text);
    }
    std::fs::write(src.join("a.png"), [0x89, b'P', b'N', b'G', 0, 1, 2, 0xff]).unwrap();
    std::os::unix::fs::symlink("docs/guide.md", src.join("link")).unwrap();
    git(&src, 0, &["add", "."]);
    git(&src, 0, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", "1".repeat(40))]);
    git(&src, 0, &["commit", "-qm", "First\n\nWith a body, and #1.\n\nCo-authored-by: Bo <bo@example.invalid>"]);
    let first = git(&src, 0, &["rev-parse", "HEAD"]);
    // Every file changed in the middle of a line and at its end, one renamed, one deleted, one only in its spaces.
    for (path, text) in FILES {
        write(path, &format!("{}{}\n", text.replacen('a', "ab", 1), "last"));
    }
    write("src/old.js", &FILES[2].1.replace("; ", ";   "));
    std::fs::rename(src.join("db/a.sql"), src.join("db/moved.sql")).unwrap();
    std::fs::remove_file(src.join("conf/a.toml")).unwrap();
    std::fs::write(src.join("a.png"), [0x89, b'P', b'N', b'G', 9, 9]).unwrap();
    git(&src, 1, &["add", "-A", "."]);
    git(&src, 1, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", "2".repeat(40))]);
    git(&src, 1, &["commit", "-qm", "Second"]);
    let second = git(&src, 1, &["rev-parse", "HEAD"]);
    git(&src, 2, &["checkout", "-qf", "-b", "side", &first]);
    write("src/lib/one.ts", "export const n = 1;\n");
    git(&src, 2, &["commit", "-qam", "On a side"]);
    let side = git(&src, 2, &["rev-parse", "HEAD"]);
    git(&src, 3, &["checkout", "-qf", "main"]);
    git(&src, 3, &["merge", "-q", "-X", "ours", "--no-ff", "-m", "Merge side", "side"]);
    let tip = git(&src, 3, &["rev-parse", "HEAD"]);
    git(&src, 4, &["tag", "-a", "v1", "-m", "Release one", &second]);
    let tag = git(&src, 4, &["rev-parse", "v1"]);
    git(&src, 4, &["repack", "-adfq"]);

    let pack = std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
    let remote = root.join("remote");
    std::fs::create_dir_all(&remote).unwrap();
    std::fs::copy(&pack, remote.join("r_p0.pack")).unwrap();
    std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
    let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
    let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
    let keys = vec!["r/p0.pack".to_owned()];
    drop(View::of(&cfg, "r", &keys).unwrap());

    let links = json!({"blob": "/b/{path}", "tree": "/t/{path}", "raw": "/r/{path}"});
    let comment = COMMENT.replace("SHA", &second[..7]);
    let refs = json!({"issues": {"3": false, "4": true}, "accounts": {"ada": "User", "a-bot": "Bot"}, "full": "ada/r"});
    let mut reads: Vec<(String, &str, Value)> = vec![
        ("the root's files".into(), "tree", json!({"commit": tip, "path": "", "recursive": false, "limit": 10_000})),
        ("every file".into(), "tree", json!({"commit": tip, "path": "", "recursive": true, "limit": 10_000})),
        ("each file's last commit".into(), "tree-commits", json!({"commit": tip, "path": ""})),
        ("the log".into(), "log", json!({"start": [tip], "limit": 10})),
        ("a file's history".into(), "history", json!({"start": [tip], "path": "src/lib/one.ts", "limit": 50})),
        ("a commit".into(), "commit", json!({"oid": second, "hl": true, "hlWait": 5000})),
        ("a commit, whitespace hidden".into(), "commit", json!({"oid": second, "hl": true, "hlWait": 5000, "ignoreWhitespace": true})),
        ("a commit, plain".into(), "commit", json!({"oid": second, "hl": false})),
        ("the first commit".into(), "commit", json!({"oid": first, "hl": false})),
        ("a merge".into(), "commit", json!({"oid": tip, "hl": true, "hlWait": 5000})),
        ("a comparison".into(), "compare", json!({"base": side, "head": second, "page": 1, "perPage": 100, "files": true, "hl": true, "hlWait": 5000})),
        ("a comparison's commits".into(), "compare", json!({"base": side, "head": second, "page": 1, "perPage": 100, "files": false, "hl": false})),
        ("a pull request's files".into(), "diff", json!({"base": side, "head": second, "page": 1, "perPage": 100, "stats": true, "hl": true, "hlWait": 5000})),
        ("a pull request's sums".into(), "diff", json!({"base": side, "head": second, "page": 1, "perPage": 0, "stats": true, "hl": false})),
        ("a file's lines and who wrote them".into(), "blame", json!({"commit": tip, "path": "src/lib/one.ts"})),
        ("several files".into(), "blobs", json!({"commit": tip, "paths": ["README.md", "a.png", "link", "sub", "gone"]})),
        ("a folder's contents".into(), "contents", json!({"commit": tip, "path": "docs", "limit": 1000})),
        ("a file's contents".into(), "contents", json!({"commit": tip, "path": "conf/a.json", "limit": 1000})),
        ("a tree by its id".into(), "object", json!({"oid": git(&src, 4, &["rev-parse", "main^{tree}"]), "kind": "tree", "recursive": true, "api": "https://api.example.invalid/repos/a/r"})),
        ("a tag".into(), "tags", json!({"oids": [tag, second]})),
        ("the README".into(), "readme", json!({"commit": tip, "path": "", "file": true, "links": links})),
        ("a folder's plain README".into(), "readme", json!({"commit": tip, "path": "docs", "links": links})),
        // As code-ops.ts asks for every comment: whom and what it names, and its commits by their prefixes.
        ("a comment".into(), "markdown", json!({"docs": [comment, README], "shas": [&second[..7]], "refs": refs})),
        ("a comment copied from GitHub".into(), "markdown", json!({"docs": [comment, comment], "github": [0], "shas": [&second[..7]], "refs": refs})),
        ("the branches".into(), "branches", json!({"base": tip, "default": tip, "tips": [["main", tip], ["side", side]], "page": 1, "perPage": 30})),
        ("the tags".into(), "branches", json!({"base": null, "default": null, "tips": [["v1", second]], "page": 1, "perPage": 30})),
    ];
    for (path, _) in FILES {
        reads.push((format!("colors: {path}"), "highlight", json!({"commit": first, "path": path})));
    }
    let asked: BTreeSet<&str> = reads.iter().map(|(_, action, _)| *action).collect();
    let unasked: Vec<_> = kept_actions().into_iter().filter(|a| !asked.contains(a)).collect();
    assert!(unasked.is_empty(), "code-ops.ts keeps the engine's answers to {unasked:?}, which this doesn't ask: add a read of each to `reads`");

    let mut out = BTreeMap::new();
    for (name, action, mut o) in reads {
        o.as_object_mut().unwrap().extend([("repo".to_owned(), json!("r")), ("packs".to_owned(), json!(keys))]);
        let body = serde_json::to_vec(&o).unwrap();
        // Late colors are the machine's, not the engine's answer: what was colored is kept, so asking again ends.
        let mut answer = loop {
            let v = match code::handle(&cfg, action, &body, None) {
                Out::Json(200, v) => v,
                Out::JsonBytes(b) => serde_json::from_slice(&b).unwrap(),
                other => panic!("{name}: {other:?}"),
            };
            if v.get("hlLate").is_none() {
                break v;
            }
        };
        // How long a blame took is the machine's too.
        if let Some(stats) = answer.get_mut("stats").and_then(Value::as_object_mut) {
            stats.remove("ms");
        }
        assert!(out.insert(name.clone(), (version_of(action), answer)).is_none(), "two reads named {name}");
    }
    std::fs::remove_dir_all(&root).ok();
    out
}

/// The recording: the versions it was made at, and each read's answer.
fn recorded(at: &Path) -> (Value, BTreeMap<String, Value>) {
    let text = std::fs::read_to_string(at).unwrap_or_default();
    let mut lines = text.lines().map(|l| serde_json::from_str::<Value>(l).unwrap());
    let versions = lines.next().unwrap_or_default();
    (versions, lines.map(|mut v| (v["read"].as_str().unwrap().to_owned(), v["answer"].take())).collect())
}

#[test]
fn an_answer_that_changes_raises_the_code_caches_version() {
    let at = Path::new(env!("CARGO_MANIFEST_DIR")).join(RECORDED);
    let ((was, before), now) = (recorded(&at), VERSIONS.map(|name| (name, version(name))));
    let answers = answers();
    for (name, now) in now {
        let changed: Vec<&str> =
            answers.iter().filter(|(read, (kept, a))| *kept == name && before.get(*read).is_some_and(|b| b != a)).map(|(read, _)| read.as_str()).collect();
        let was = was[name].as_u64().unwrap_or(0);
        assert!(
            changed.is_empty() || now > was,
            "the engine answers these differently than when they were recorded: {changed:?}. Answers are kept for a day under \
             {name}, so people would be shown the old ones until then. If you meant to change them, raise it to {} in \
             apps/repo/src/code/code-cache.ts, then record the new ones: GITHOST_RECORD=1 cargo test -p githost-engine kept_answers",
            was + 1
        );
    }
    let versions = Value::Object(now.into_iter().map(|(name, v)| (name.to_owned(), json!(v))).collect());
    let answers: BTreeMap<String, Value> = answers.into_iter().map(|(read, (_, a))| (read, a)).collect();
    if std::env::var("GITHOST_RECORD").is_ok_and(|v| v == "1") {
        let lines = answers.iter().map(|(read, answer)| json!({"read": read, "answer": answer}));
        let text: String = std::iter::once(versions).chain(lines).map(|l| format!("{l}\n")).collect();
        std::fs::write(&at, text).unwrap();
        return;
    }
    assert!(
        versions == was && before == answers,
        "crates/engine/{RECORDED} is behind (made at {was}, and the cache's are {versions}): run \
         GITHOST_RECORD=1 cargo test -p githost-engine kept_answers, and commit it"
    );
}
