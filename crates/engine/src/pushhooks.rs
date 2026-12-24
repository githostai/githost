//! Push hooks (docs/contributing/mods.md): what the hooks of a repository's mods
//! (`.githost/mods/*.ts`) see of a push, computed inside the receive-pack call the gateway makes anyway, so a push
//! gains no request. Named `pushhooks` because `hooks` is githost's webhooks.
//!
//! Two answers, each absent when there is nothing to say, so a push to a repository without hooks
//! (or one that matches nothing) carries no extra bytes:
//! - **The change list**, only when the gateway sends the repository's matchers (`x-githost-hooks`):
//!   per pushed branch, the files it changes that some matcher's globs cover, with their status and
//!   blob ids, and the old and new text of those a `content` matcher covers. Bounded: at most
//!   [`PATHS`] changes, [`SIDE`] bytes per side, [`TOTAL`] bytes of text per push, [`BUDGET`] tree
//!   reads. Nothing is ever cut silently: a side left out says why (`omitted`), and a matcher whose
//!   paths were left out is named in `cut`, so the gateway can refuse rather than pass what it
//!   couldn't see (fail closed, design.md).
//!   A push's list ends with what only its commits in between hold ([`Brought`]): a file one adds and a later one
//!   deletes is still in the history. That has bounds of its own, so it never takes from the difference's.
//! - **`.githost/` on the default branch**, on every push that moves it: whether the push changes
//!   `.githost/`, whether it changes anything else, and if so its mods now (each file's TypeScript;
//!   the gateway strips it) and the parsed `config`. That's how a registration is made, before the push's CAS.
use std::collections::{HashMap, HashSet};

use gix::ObjectId;
use gix::bstr::{BStr, BString, ByteSlice};
use gix::objs::{Find, FindExt, FindHeader};
use serde::{Deserialize, Serialize};

use crate::owners::{Budget, glob};

/// Changes reported per push (over every ref), at most; past it the matchers left out are `cut`.
pub const PATHS: usize = 1000;
/// Bytes of one side's text, at most; a larger text is `omitted: "size"`. Half of TOTAL, so a change's two sides
/// fit. The hook's CPU goes by TOTAL and not by this.
pub const SIDE: u64 = 512 * 1024;
/// Bytes of blobs read for their text per push, at most, and as many again in between. A photo is read too, unless the
/// check of the push's pack told of it ([`Brought`]). Past it a side is `omitted: "total"`.
pub const READ: u64 = 64 * 1024 * 1024;
/// A blob the push's pack doesn't hold, such as an older version, and over SIDE, is looked into only to learn whether
/// it's text: at most this large, since it's held whole, and it may be read from storage.
pub const LOOK: u64 = 4 * 1024 * 1024;
/// Bytes looked into that way per push, at most, and as many again in between. Past it, or LOOK, it's `omitted: "size"`.
pub const LOOKED: u64 = 16 * 1024 * 1024;
/// Over this many bytes, the check of a push's pack notes which blobs aren't text, so they aren't read again here.
pub const NOTED: u64 = 64 * 1024;
/// Bytes of text over the whole push (both sides of every change), at most.
pub const TOTAL: u64 = 1024 * 1024;
/// Versions of files in between reported per push, at most, and the bytes of their text: past the first the matchers
/// left out are `cut`, past the second a side is `omitted: "total"`. A hook has 50 ms of CPU for all of it: one that
/// splits every file into lines took 15 ms over 2 MiB and 41 ms over 4.
pub const BETWEEN: usize = 1000;
pub const BETWEEN_TOTAL: u64 = 2 * 1024 * 1024;
/// Tree reads per push, over every ref, and as many again in between; past it the ref's list is incomplete and every matcher is cut.
pub const BUDGET: usize = 20_000;
/// Refs answered per push, at most (as overlap.rs).
pub const REFS: usize = 21;
/// Matchers, and globs per matcher, at most (the gateway refuses a registration past these).
pub const MATCHERS: usize = 64;
pub const GLOBS: usize = 32;
/// Steps of glob matching per push (owners.rs's budgeted matcher), over every matcher; past it,
/// every matcher is cut.
const GLOB_STEPS: u64 = 2_000_000;
/// A mod's file's size, at most.
pub const MOD_MAX: u64 = 128 * 1024;
/// Mods whose source is answered, at most: past it a file is named without, and the gateway refuses the push
/// (it holds the limit on mods; this bounds the answer).
pub const MODS: usize = 30;

/// The matchers, as the gateway sends them (`x-githost-hooks`, URI-encoded JSON).
#[derive(Deserialize, Debug, Default)]
pub struct Spec {
    pub m: Vec<MatcherSpec>,
}

#[derive(Deserialize, Debug, Default)]
pub struct MatcherSpec {
    /// Globs from the root (`*` within a segment, `**` across); empty: every path.
    #[serde(default)]
    pub p: Vec<String>,
    /// Wants the old and new text of the paths it covers.
    #[serde(default)]
    pub c: bool,
}

impl Spec {
    /// The header's value, checked against the caps (a registration past them is refused when
    /// it's pushed, so this only guards against a bad header).
    pub fn parse(header: &str) -> Result<Spec, String> {
        let text = percent_decode(header)?;
        let spec: Spec = serde_json::from_str(&text).map_err(|e| format!("x-githost-hooks: {e}"))?;
        if spec.m.len() > MATCHERS || spec.m.iter().any(|m| m.p.len() > GLOBS) {
            return Err(format!("x-githost-hooks: at most {MATCHERS} matchers of {GLOBS} globs"));
        }
        Ok(spec)
    }
}

pub(crate) fn percent_decode(s: &str) -> Result<String, String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or("x-githost-hooks: bad escape")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "x-githost-hooks: bad escape")?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "x-githost-hooks: not UTF-8".into())
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Answer {
    /// Per pushed branch with a change any matcher covers (absent: no spec, or nothing matched).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<RefChanges>,
    /// The default branch's `.githost/`, when this push changes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub githost: Option<Githost>,
}

impl Answer {
    pub fn is_empty(&self) -> bool {
        self.refs.is_empty() && self.githost.is_none()
    }
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct RefChanges {
    #[serde(rename = "ref")]
    pub name: String,
    pub changes: Vec<Change>,
    /// Matchers (by index) some of whose paths on this ref were left out (over PATHS, or out of
    /// the tree-read or glob budget). Sorted.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cut: Vec<u16>,
    /// One of the two commits isn't stored here, so there's nothing to compare: every matcher is cut. An old push's can be
    /// gone; a push being judged has both.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
}

#[derive(Serialize, Debug, Default, PartialEq, Clone)]
pub struct Change {
    pub path: String,
    /// `A`, `M`, `D`, or `R` (an exact rename: the same blob deleted at `from` and added here).
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_oid: Option<String>,
    /// Bytes of the file the push leaves, from its blob's header: whatever its size, and for every matcher. Absent
    /// for a deletion and for a submodule.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// The matchers (by index) that cover this path, either side of a rename.
    pub m: Vec<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new: Option<String>,
    /// A side a content matcher wanted and didn't get: `size` (text over SIDE), `total` (the push's
    /// TOTAL or READ spent), `unreadable`. A cut: the gateway fails closed on it (design.md). `unreadable` is also a
    /// file whose size couldn't be read, which every matcher wants.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub omitted: Option<&'static str>,
    /// Only for what the difference doesn't show: the push's commit that brings this version of the file, which a later
    /// commit of the same push changed again or deleted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// A side isn't text (a NUL, or not UTF-8): no text for it, and not a cut.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub binary: bool,
    /// The old and the new side are a submodule's: a commit of another repository, with no text or size here.
    #[serde(skip)]
    pub links: (bool, bool),
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct Githost {
    /// The default branch.
    #[serde(rename = "ref")]
    pub name: String,
    /// The new `.githost` tree's id; absent: the push removes `.githost/`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// Whether the push changes anything outside `.githost/` too (a `.githost/`-only push by an
    /// admin skips today's hooks: the way out of a broken one).
    pub outside: bool,
    /// The mods in `.githost/mods/`, by name: always there, so an answer without it is another engine's.
    pub mods: Vec<ModFile>,
    /// `.githost/register.ts`, where a repository's mods were before `.githost/mods/` (githost#573). Absent: there's
    /// none. Goes once every repository has moved its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub register: Option<OldFile>,
    /// `.githost/config`, parsed (config.rs); absent: no config file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
    /// Why nothing here can be taken as it is: a folder lists one name twice, and git itself shows one of the two
    /// and checks out the other. In words for whoever pushed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `folder` lists `name` twice, and what to do about it. Git commits a folder it hasn't been told of again as it was,
/// both entries and all, and says there's nothing to commit: hence taking it out of the index first, and `--allow-empty`.
/// With a message, since an agent has no editor to write one in.
fn twice_in(folder: &str, name: &BStr) -> String {
    format!(
        "{folder} lists {name} twice, so githost can't tell which one to use. Check that .githost/ in your checkout holds what you want, then run: git rm -r --cached .githost && git add .githost && git commit --allow-empty -m \"List each file in .githost once\", and push again"
    )
}

/// The one file a repository's mods were in.
#[derive(Serialize, Debug, PartialEq)]
pub struct OldFile {
    pub oid: String,
    /// Whether the push puts it there or changes it: for a branch asked about as if just made, always.
    pub changed: bool,
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct ModFile {
    /// Its name in `.githost/mods/`: `triage.ts`.
    pub name: String,
    pub oid: String,
    /// Its source (TypeScript); absent with `error`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Whether a file of this name in `.githost/mods/` is a mod: TypeScript, but no test and no declarations,
/// which people keep beside one.
fn is_mod(name: &[u8]) -> bool {
    name.ends_with(b".ts") && name.len() > 3 && !name.ends_with(b".test.ts") && !name.ends_with(b".d.ts")
}

/// A database that answers objects and their headers (sizes without inflating).
pub trait Db: Find + FindHeader + Copy {}
impl<T: Find + FindHeader + Copy> Db for T {}

/// One pushed ref: its name, old and new tips (None: zero), and the default branch's tip when the
/// ref is a new branch (what its changes are compared against).
pub struct Want {
    pub name: String,
    pub old: Option<ObjectId>,
    pub new: ObjectId,
}

/// Which refs get a change list: branches being created or updated (not deleted), not the merge
/// queue's, at most REFS. A new branch is compared against the default branch's tip (`head`).
pub fn wants(commands: &[(String, String, String)], head: Option<(&str, ObjectId)>) -> Vec<Want> {
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    let mut out = Vec::new();
    for (name, old, new) in commands {
        if out.len() >= REFS {
            break;
        }
        let Some(b) = name.strip_prefix("refs/heads/") else { continue };
        if b.starts_with("gh-readonly-queue/") || zero(new) {
            continue;
        }
        let Ok(new) = ObjectId::from_hex(new.as_bytes()) else { continue };
        let old = if zero(old) { head.filter(|(h, _)| *h != name).map(|(_, t)| t) } else { ObjectId::from_hex(old.as_bytes()).ok() };
        out.push(Want { name: name.clone(), old, new });
    }
    out
}

/// What a push brings: its pack's commits, and whether an object is in the pack and nowhere else here. Knowing the
/// second from the indexes is what keeps the walk to the pack: a tree stored already holds nothing new.
#[derive(Clone, Copy)]
pub struct Brought<'a> {
    pub commits: &'a [ObjectId],
    pub is_new: &'a dyn Fn(&ObjectId) -> bool,
    /// Whether a blob over NOTED isn't text ([`not_text`]), where the check of the push's pack has seen it already;
    /// None: it hasn't, so the blob is looked into here.
    pub not_text: &'a dyn Fn(&ObjectId) -> Option<bool>,
}

/// Whether a blob is no text, as a hook is told: it holds a zero byte, or isn't UTF-8.
pub fn not_text(data: &[u8]) -> bool {
    data.contains(&0) || std::str::from_utf8(data).is_err()
}

/// The change lists for `wants`, under `spec`'s matchers, and with `brought` what only the commits in between hold.
pub fn changes(db: impl Db, spec: &Spec, wants: Vec<Want>, brought: Option<Brought>) -> Vec<RefChanges> {
    walk(db, spec, wants, brought).0
}

/// [`changes`], and the trees it read.
fn walk(db: impl Db, spec: &Spec, wants: Vec<Want>, brought: Option<Brought>) -> (Vec<RefChanges>, usize) {
    let state = |max, total| State { budget: BUDGET, glob: Budget::new(GLOB_STEPS), paths: 0, text: 0, read: 0, looked: 0, max, total };
    let (mut st, mut mid) = (state(PATHS, TOTAL), state(BETWEEN, BETWEEN_TOTAL));
    let all: Vec<u16> = (0..spec.m.len() as u16).collect();
    let mut out = Vec::new();
    for w in wants {
        let gone = [Some(w.new), w.old].into_iter().flatten().any(|c| !matches!(db.try_header(&c), Ok(Some(_))));
        let mut walk = Walk { db, spec, st: &mut st, out: Vec::new(), added: HashMap::new(), gone: 0, cut: Vec::new() };
        let ok = (|| -> Option<()> {
            let new = walk.root(w.new)?;
            let old = match w.old {
                Some(o) => Some(walk.root(o)?),
                None => None,
            };
            walk.diff(&mut BString::default(), old, Some(new))
        })();
        let mut cut = walk.cut;
        if ok.is_none() || walk.st.glob.spent() {
            cut = all.clone();
        }
        let mut list = renames(walk.out, &walk.added);
        content(db, spec, &mut list, walk.st, brought);
        if let Some(b) = brought {
            let mut walk = Walk { db, spec, st: &mut mid, out: Vec::new(), added: HashMap::new(), gone: 0, cut: Vec::new() };
            if walk.between(b, w.new).is_none() || walk.st.glob.spent() {
                cut = all.clone();
            }
            cut.append(&mut walk.cut);
            let mut more = walk.out;
            content(db, spec, &mut more, &mut mid, brought);
            list.append(&mut more);
        }
        cut.sort_unstable();
        cut.dedup();
        if !list.is_empty() || !cut.is_empty() {
            out.push(RefChanges { name: w.name, changes: list, cut, gone });
        }
    }
    (out, 2 * BUDGET - st.budget - mid.budget)
}

struct State {
    budget: usize,
    /// Glob steps left, over every ref and matcher.
    glob: Budget,
    /// Changes reported so far, over every ref.
    paths: usize,
    /// Text bytes included so far, over every ref.
    text: u64,
    /// Blob bytes read so far, over every ref (READ).
    read: u64,
    /// Of blobs over SIDE, only to learn whether they're text (LOOKED).
    looked: u64,
    /// The most changes, and the most text.
    max: usize,
    total: u64,
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);
/// A file as one side of a push has it.
type Side = (gix::objs::tree::EntryMode, ObjectId);

struct Walk<'a, D> {
    db: D,
    spec: &'a Spec,
    st: &'a mut State,
    out: Vec<Change>,
    /// Every file this ref adds, matched or not (blob → path): a deletion of the same blob is a
    /// rename. At most PATHS * 4 remembered.
    added: HashMap<Held<ObjectId>, String>,
    /// Deletions no matcher covers, kept aside for renames: at most PATHS * 4, as `added`.
    gone: usize,
    cut: Vec<u16>,
}

impl<D: Db> Walk<'_, D> {
    fn root(&mut self, commit: ObjectId) -> Option<ObjectId> {
        let mut buf = Vec::new();
        self.db.find_commit(&commit, &mut buf).ok().map(|c| c.tree())
    }

    fn tree(&mut self, id: Option<ObjectId>) -> Option<Vec<Entry>> {
        let Some(id) = id else { return Some(Vec::new()) };
        if self.st.budget == 0 {
            return None;
        }
        self.st.budget -= 1;
        let mut buf = Vec::new();
        let t = self.db.find_tree(&id, &mut buf).ok()?;
        Some(t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect())
    }

    /// Whether matcher `i` can still learn anything from the walk: every one before the cap, and
    /// past it only one not yet cut (the walk past the cap only finds which matchers lost paths).
    fn live(&self, i: usize) -> bool {
        self.st.paths < self.st.max || !self.cut.contains(&(i as u16))
    }

    /// Past the cap with every matcher cut: nothing left to find, so the walk stops. Past its own
    /// cap a walk is otherwise work that grows with the push (2,985 deletions took 32 s).
    fn done(&self) -> bool {
        self.st.paths >= self.st.max && (0..self.spec.m.len()).all(|i| !self.live(i))
    }

    /// Whether a live matcher could cover a path under directory `dir` (its literal prefix agrees).
    fn could_match(&self, dir: &str) -> bool {
        self.spec.m.iter().enumerate().any(|(i, m)| self.live(i) && (m.p.is_empty() || m.p.iter().any(|g| prefix_agrees(g, dir))))
    }

    fn matchers(&mut self, path: &str) -> Vec<u16> {
        let mut out = Vec::new();
        for (i, m) in self.spec.m.iter().enumerate() {
            if !self.live(i) {
                continue;
            }
            let b = &mut self.st.glob;
            if m.p.is_empty() || m.p.iter().any(|g| glob(g.trim_start_matches('/'), path, b)) {
                out.push(i as u16);
            }
        }
        out
    }

    fn file(&mut self, path: &BString, status: &'static str, old: Option<Side>, new: Option<Side>) {
        let links = (old.is_some_and(|(m, _)| m.is_commit()), new.is_some_and(|(m, _)| m.is_commit()));
        let (old, new) = (old.map(|(_, id)| id), new.map(|(_, id)| id));
        let p = path.to_str_lossy().into_owned();
        if let (Some(n), None) = (new, old)
            && self.added.len() < PATHS * 4 {
                self.added.insert((n, links.1), p.clone());
            }
        let m = self.matchers(&p);
        if m.is_empty() && status != "D" {
            return;
        }
        if m.is_empty() {
            if self.gone >= PATHS * 4 {
                return;
            }
            self.gone += 1;
        }
        if !m.is_empty() && self.st.paths >= self.st.max {
            self.cut.extend(m);
            return;
        }
        // An unmatched deletion is kept aside for a rename whose new side a matcher covers; it
        // doesn't count toward PATHS unless it becomes one (renames()).
        if !m.is_empty() {
            self.st.paths += 1;
        }
        self.out.push(Change { path: p, status, old_oid: old.map(|o| o.to_string()), new_oid: new.map(|o| o.to_string()), m, links, ..Default::default() });
    }

    /// Each version of a file that the push's commits up to `tip` bring and `tip` doesn't have, once a path, with the
    /// first commit that has it. Reads only the pack's own trees, each once a path, and for a version found, its
    /// path in the commit's first parent. None: past the budget, or something couldn't be read.
    fn between(&mut self, brought: Brought, tip: ObjectId) -> Option<()> {
        let here: HashSet<ObjectId> = brought.commits.iter().copied().collect();
        if !here.contains(&tip) {
            return Some(());
        }
        let commits = crate::leaked::parents_first(&self.db, &reached(self.db, tip, &here)?).ok()?;
        let mut seen = HashSet::new();
        // The tip's own first: what it has is in the difference.
        let root = self.root(tip)?;
        self.versions(brought, root, &mut seen, &mut |_, _, _| Some(()))?;
        for (commit, root) in commits {
            if self.done() {
                break;
            }
            let mut found = Vec::new();
            self.versions(brought, root, &mut seen, &mut |walk, path, side| {
                let m = walk.matchers(&path.to_str_lossy());
                if !m.is_empty() {
                    found.push((path.clone(), side, m));
                }
                Some(())
            })?;
            if found.is_empty() {
                continue;
            }
            let mut buf = Vec::new();
            let parent = self.db.find_commit(&commit, &mut buf).ok()?.parents().next();
            let before = match parent {
                Some(p) => Some(self.root(p)?),
                None => None,
            };
            for (path, (mode, id), m) in found {
                if self.st.paths >= self.st.max {
                    self.cut.extend(m);
                    continue;
                }
                self.st.paths += 1;
                let old = self.at(before, &path)?;
                self.out.push(Change {
                    path: path.to_str_lossy().into_owned(),
                    status: if old.is_some() { "M" } else { "A" },
                    old_oid: old.map(|(_, o)| o.to_string()),
                    new_oid: Some(id.to_string()),
                    m,
                    links: (old.is_some_and(|(m, _)| m.is_commit()), mode.is_commit()),
                    commit: Some(commit.to_string()),
                    ..Default::default()
                });
            }
        }
        Some(())
    }

    /// Calls `each` with every new file under the tree `root` not in `seen`, which it adds to.
    fn versions(
        &mut self,
        brought: Brought,
        root: ObjectId,
        seen: &mut HashSet<(ObjectId, BString)>,
        each: &mut dyn FnMut(&mut Self, &BString, Side) -> Option<()>,
    ) -> Option<()> {
        let mut stack = vec![(root, BString::default())];
        while let Some((tree, prefix)) = stack.pop() {
            if !(brought.is_new)(&tree) || !seen.insert((tree, prefix.clone())) {
                continue;
            }
            if !prefix.is_empty() && !self.could_match(&prefix.to_str_lossy()) {
                continue;
            }
            for (name, mode, id) in self.tree(Some(tree))? {
                // A submodule's commit is another repository's: nothing of it is stored here.
                if mode.is_commit() || !(brought.is_new)(&id) {
                    continue;
                }
                let mut path = prefix.clone();
                if !path.is_empty() {
                    path.push(b'/');
                }
                path.extend_from_slice(&name);
                if mode.is_tree() {
                    stack.push((id, path));
                } else if seen.insert((id, path.clone())) {
                    each(self, &path, (mode, id))?;
                }
            }
        }
        Some(())
    }

    /// The file at `path` under the tree `root`; the outer None is a read that failed, or the budget spent.
    fn at(&mut self, root: Option<ObjectId>, path: &BString) -> Option<Option<Side>> {
        let mut tree = root;
        let mut parts = path.split(|b| *b == b'/').peekable();
        while let Some(part) = parts.next() {
            let Some(id) = tree else { return Some(None) };
            let entry = self.tree(Some(id))?.into_iter().find(|e| e.0 == part);
            let Some((_, mode, id)) = entry else { return Some(None) };
            if parts.peek().is_none() {
                return Some((!mode.is_tree()).then_some((mode, id)));
            }
            tree = mode.is_tree().then_some(id);
        }
        Some(None)
    }

    /// The files under `prefix` that differ between `old` and `new` (trees; None: absent).
    fn diff(&mut self, prefix: &mut BString, old: Option<ObjectId>, new: Option<ObjectId>) -> Option<()> {
        if old == new {
            return Some(());
        }
        if !prefix.is_empty() && !self.could_match(&prefix.to_str_lossy()) {
            return Some(());
        }
        let o = self.tree(old)?;
        let n = self.tree(new)?;
        // One name twice: there's no telling which entry is meant.
        if crate::listed_twice(n.iter().map(|e| e.0.as_bstr())).is_some() {
            return None;
        }
        let twice = crate::listed_twice(o.iter().map(|e| e.0.as_bstr())).is_some();
        let mut names: Vec<&BString> = o.iter().chain(n.iter()).map(|e| &e.0).collect();
        names.sort();
        names.dedup();
        let find = |t: &[Entry], name: &BString| t.iter().find(|e| &e.0 == name).map(|e| (e.1, e.2));
        for name in names {
            if self.done() {
                return Some(());
            }
            let (oe, ne) = (find(&o, name), find(&n, name));
            if oe == ne && !twice {
                continue;
            }
            let at = prefix.len();
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            let sub = |e: Option<Side>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            let leaf = |e: Option<Side>| e.filter(|(m, _)| !m.is_tree());
            // The others the old folder listed under the name: what differs from any of them is a change too.
            let others = o.iter().filter(|e| twice && &e.0 == name).skip(1).map(|e| Some((e.1, e.2)));
            for oe in std::iter::once(oe).chain(others) {
                if oe == ne {
                    continue;
                }
                match (leaf(oe), leaf(ne)) {
                    (Some(a), Some(b)) => self.file(prefix, "M", Some(a), Some(b)),
                    (Some(a), None) => self.file(prefix, "D", Some(a), None),
                    (None, Some(b)) => self.file(prefix, "A", None, Some(b)),
                    (None, None) => {}
                }
                let (os, ns) = (sub(oe), sub(ne));
                if os.is_some() || ns.is_some() {
                    self.diff(prefix, os, ns)?;
                }
            }
            prefix.truncate(at);
        }
        Some(())
    }
}

/// The commits of `here` that `tip` reaches through them, itself included.
fn reached(db: impl Db, tip: ObjectId, here: &HashSet<ObjectId>) -> Option<Vec<ObjectId>> {
    let (mut out, mut seen, mut stack, mut buf) = (Vec::new(), HashSet::from([tip]), vec![tip], Vec::new());
    while let Some(id) = stack.pop() {
        out.push(id);
        for p in db.find_commit(&id, &mut buf).ok()?.parents() {
            if here.contains(&p) && seen.insert(p) {
                stack.push(p);
            }
        }
    }
    Some(out)
}

/// A glob's literal start (up to its first wildcard segment) and a directory agree: one is a
/// prefix of the other, segment by segment, so the glob may cover something under the directory.
fn prefix_agrees(g: &str, dir: &str) -> bool {
    let lit = g.trim_start_matches('/').split('/').take_while(|s| !s.contains(['*', '?']));
    lit.zip(dir.split('/')).all(|(a, b)| a == b)
}

/// What an entry holds: its id, and whether that's a submodule's commit. Anybody can write a tree whose submodule names a
/// file's id, so the id alone doesn't say that a file moved.
type Held<T> = (T, bool);

/// Pair deletions with additions of the same blob (exact renames), then drop the deletions no
/// matcher covers that didn't become a matched rename.
fn renames(list: Vec<Change>, added: &HashMap<Held<ObjectId>, String>) -> Vec<Change> {
    let mut gone: HashMap<Held<String>, Change> = HashMap::new();
    for c in &list {
        if c.status == "D"
            && let Some(id) = &c.old_oid {
                gone.entry((id.clone(), c.links.0)).or_insert_with(|| c.clone());
            }
    }
    let mut taken = HashSet::new();
    let mut out = Vec::new();
    for mut c in list {
        match c.status {
            "A" => {
                let id = (c.new_oid.clone().unwrap_or_default(), c.links.1);
                if let Some(d) = gone.get(&id).filter(|_| !taken.contains(&id)) {
                    taken.insert(id);
                    c.status = "R";
                    c.from = Some(d.path.clone());
                    c.old_oid = d.old_oid.clone();
                    c.links.0 = c.links.1;
                    c.m.extend(d.m.iter().copied());
                    c.m.sort_unstable();
                    c.m.dedup();
                }
                if !c.m.is_empty() {
                    out.push(c);
                }
            }
            "D" => {
                let id = c.old_oid.clone().unwrap_or_default();
                // Renamed to an unmatched path: still a rename, reported from the old side.
                let held = (id.clone(), c.links.0);
                let moved = ObjectId::from_hex(id.as_bytes()).ok().and_then(|o| added.get(&(o, held.1))).filter(|to| *to != &c.path && !gone_to_matched(&out, &held));
                if let Some(to) = moved {
                    if c.m.is_empty() {
                        continue;
                    }
                    c.status = "R";
                    c.from = Some(std::mem::replace(&mut c.path, to.clone()));
                    c.new_oid = Some(id);
                    c.links.1 = c.links.0;
                    out.push(c);
                } else if !c.m.is_empty() {
                    out.push(c);
                }
            }
            _ => out.push(c),
        }
    }
    // A deletion whose blob a matched addition took is that addition's `R` now.
    let renamed: HashSet<String> = out.iter().filter(|c| c.status == "R").filter_map(|c| c.from.clone()).collect();
    out.retain(|c| !(c.status == "D" && renamed.contains(&c.path)));
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out.dedup_by(|a, b| a.path == b.path && a.status == b.status && a.from == b.from);
    out
}

fn gone_to_matched(out: &[Change], (id, link): &Held<String>) -> bool {
    out.iter().any(|c| c.status == "R" && c.old_oid.as_ref() == Some(id) && c.links.0 == *link)
}

/// Fill in each change's size, and the old and new text of those a content matcher covers, the smallest first,
/// so that as many as can be are seen, within SIDE and the push's TOTAL and READ. A deletion's text is never read: what a hook
/// judges is what the push leaves, and a push deleting thousands of files would otherwise read
/// every one of them up to TOTAL.
fn content(db: impl Db, spec: &Spec, list: &mut [Change], st: &mut State, brought: Option<Brought>) {
    for c in list.iter_mut().filter(|c| c.status != "D" && !c.links.1) {
        c.size = c.new_oid.as_ref().and_then(|s| ObjectId::from_hex(s.as_bytes()).ok()).and_then(|id| db.try_header(&id).ok().flatten()).map(|h| h.size);
        if c.size.is_none() {
            c.omitted = Some("unreadable");
        }
    }
    let wants = |c: &Change| c.status != "D" && c.m.iter().any(|&i| spec.m.get(i as usize).is_some_and(|m| m.c));
    let mut order: Vec<usize> = (0..list.len()).filter(|&i| wants(&list[i])).collect();
    order.sort_by_key(|&i| (list[i].size, list[i].path.clone()));
    for i in order {
        let c = &mut list[i];
        let blob = |side: &Option<String>| side.as_ref().and_then(|s| ObjectId::from_hex(s.as_bytes()).ok());
        if !c.links.1 && let Some(id) = blob(&c.new_oid) {
            match text(db, &id, st, brought, true, true) {
                Ok(t) => c.new = Some(t),
                Err("binary") => c.binary = true,
                Err(why) => c.omitted = Some(why),
            }
        }
        // A rename's sides are the same blob: one read, both sides.
        if c.status == "R" {
            c.old = c.new.clone();
        } else if !c.links.0 && c.omitted.is_none() && let Some(id) = blob(&c.old_oid) {
            // An old side that isn't text is only absent: `binary` speaks for what the push leaves. And where that's a
            // photo, a hook has nothing of it to read, so an old side too large to give is nothing missed. Nor is one
            // read where the change is a cut already: it may have to come from storage.
            match text(db, &id, st, brought, false, !c.binary) {
                Ok(t) => c.old = Some(t),
                Err("size" | "total") if c.binary => {}
                Err("binary") => {}
                Err(why) => c.omitted = Some(why),
            }
        }
    }
}

/// A blob's text, or why there's none. Past the push's TOTAL a `new` side is still read, since a photo is no cut. One over SIDE that the push's pack doesn't hold is looked into only with `look`.
fn text(db: impl Db, id: &ObjectId, st: &mut State, brought: Option<Brought>, new: bool, look: bool) -> Result<String, &'static str> {
    let h = db.try_header(id).ok().flatten().ok_or("unreadable")?;
    let noted = if h.size > NOTED { brought.and_then(|b| (b.not_text)(id)) } else { None };
    if noted == Some(true) {
        return Err("binary");
    }
    if h.size > SIDE {
        if noted.is_some() || !look || h.size > LOOK || st.looked + h.size > LOOKED {
            return Err("size");
        }
        st.looked += h.size;
        let mut buf = Vec::new();
        let blob = db.find_blob(id, &mut buf).map_err(|_| "unreadable")?;
        return Err(if not_text(blob.data) { "binary" } else { "size" });
    }
    let spent = st.text + h.size > st.total;
    if st.read + h.size > READ || spent && (!new || noted.is_some()) {
        return Err("total");
    }
    st.read += h.size;
    let mut buf = Vec::new();
    let blob = db.find_blob(id, &mut buf).map_err(|_| "unreadable")?;
    if blob.data.contains(&0) {
        return Err("binary");
    }
    let s = std::str::from_utf8(blob.data).map_err(|_| "binary")?;
    if spent {
        return Err("total");
    }
    let s = s.to_owned();
    st.text += h.size;
    Ok(s)
}

/// `.githost/` on the default branch: what this push (`old` → `new`, either None for a creation or
/// deletion of the branch) does to it, if it changes it.
pub fn githost(db: impl Db, name: &str, old: Option<ObjectId>, new: Option<ObjectId>) -> Option<Githost> {
    let mut buf = Vec::new();
    let mut root = |c: Option<ObjectId>| -> Option<Vec<Entry>> {
        let Some(c) = c else { return Some(Vec::new()) };
        let tree = db.find_commit(&c, &mut buf).ok()?.tree();
        let t = db.find_tree(&tree, &mut buf).ok()?;
        Some(t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect())
    };
    let (o, n) = (root(old)?, root(new)?);
    let dot = |t: &[Entry]| t.iter().find(|e| e.0 == ".githost" && e.1.is_tree()).map(|e| e.2);
    let dots = |t: &[Entry]| t.iter().filter(|e| e.0 == ".githost").cloned().collect::<Vec<_>>();
    if dots(&o) == dots(&n) {
        return None;
    }
    let (od, nd) = (dot(&o), dot(&n));
    let rest = |t: &[Entry]| t.iter().filter(|e| e.0 != ".githost").cloned().collect::<Vec<_>>();
    let outside = rest(&o) != rest(&n);
    let mut out = Githost { name: name.to_owned(), tree: nd.map(|t| t.to_string()), outside, ..Default::default() };
    if dots(&n).len() > 1 {
        out.error = Some(twice_in("the root folder", ".githost".into()));
        return Some(out);
    }
    let Some(nd) = nd else { return Some(out) };
    let mut entries = |t: ObjectId| -> Vec<Entry> {
        let Ok(t) = db.find_tree(&t, &mut buf) else { return Vec::new() };
        t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect()
    };
    let (was, now) = (od.map(&mut entries).unwrap_or_default(), entries(nd));
    let twice = |t: &[Entry], folder: &str| crate::listed_twice(t.iter().map(|e| e.0.as_bstr())).map(|name| twice_in(folder, name));
    out.error = twice(&now, ".githost");
    let blob_in = |t: &[Entry], name: &str| t.iter().find(|e| e.0 == name && e.1.is_blob()).map(|e| e.2);
    if let Some(id) = blob_in(&now, "register.ts") {
        out.register = Some(OldFile { oid: id.to_string(), changed: blob_in(&was, "register.ts") != Some(id) });
    }
    if let Some(dir) = now.iter().find(|e| e.0 == "mods" && e.1.is_tree()) {
        let listed = entries(dir.2);
        out.error = out.error.or_else(|| twice(&listed, ".githost/mods"));
        let files = listed.into_iter().filter(|e| e.1.is_blob() && is_mod(&e.0));
        out.mods = files.enumerate().map(|(i, e)| mod_file(db, &e.0, e.2, i < MODS)).collect();
    }
    let blob = |name: &str| blob_in(&now, name);
    if let Some(id) = blob("config") {
        let mut b = Vec::new();
        out.config = Some(match db.find_blob(&id, &mut b) {
            Ok(c) if c.data.len() <= 64 * 1024 => match std::str::from_utf8(c.data) {
                Ok(s) => crate::config::parse(s),
                Err(_) => serde_json::json!({"error": "not UTF-8 text"}),
            },
            Ok(_) => serde_json::json!({"error": "over 64 KiB"}),
            Err(e) => serde_json::json!({"error": e.to_string()}),
        });
    }
    Some(out)
}

fn mod_file(db: impl Db, name: &BString, id: ObjectId, whole: bool) -> ModFile {
    let mut r = ModFile { name: name.to_str_lossy().into_owned(), oid: id.to_string(), ..Default::default() };
    if !whole {
        return r;
    }
    let size = db.try_header(&id).ok().flatten().map(|h| h.size);
    if size.is_none_or(|s| s > MOD_MAX) {
        r.error = Some(format!("it's over {} KiB; keep each mod within that", MOD_MAX / 1024));
        return r;
    }
    let mut buf = Vec::new();
    match db.find_blob(&id, &mut buf).map_err(|e| e.to_string()).and_then(|b| String::from_utf8(b.data.to_vec()).map_err(|_| "it isn't UTF-8 text".to_owned())) {
        Ok(src) => r.source = Some(src),
        Err(e) => r.error = Some(e),
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;
    use crate::protect::Both;

    fn spec(m: &[(&[&str], bool)]) -> Spec {
        Spec { m: m.iter().map(|(p, c)| MatcherSpec { p: p.iter().map(|s| s.to_string()).collect(), c: *c }).collect() }
    }
    fn run(r: &Repo, s: &Spec, name: &str, old: Option<ObjectId>, new: ObjectId) -> Vec<RefChanges> {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        changes(Both { live: &live, new: None }, s, vec![Want { name: name.into(), old, new }], None)
    }
    fn brief(c: &[Change]) -> Vec<String> {
        c.iter().map(|c| format!("{} {}{}", c.status, c.from.as_ref().map(|f| format!("{f} -> ")).unwrap_or_default(), c.path)).collect()
    }

    #[test]
    fn matched_paths_with_status_and_content() {
        let r = Repo::new("pushhooks-basic");
        r.write("issues/1.md", "one\n");
        r.write("issues/2.md", "two\n");
        r.write("src/a.ts", "a");
        let base = r.commit("README.md", "hi", "base");
        r.git(&["rm", "-q", "issues/1.md"]);
        r.write("issues/2.md", "two, edited\n");
        r.write("issues/3.md", "three\n");
        r.write("src/a.ts", "a2");
        let next = r.commit("src/b.ts", "b", "next");
        let s = spec(&[(&["issues/**"], false), (&["issues/2.md"], true)]);
        let got = run(&r, &s, "refs/heads/main", Some(base), next);
        assert_eq!(got.len(), 1);
        assert_eq!(brief(&got[0].changes), ["D issues/1.md", "M issues/2.md", "A issues/3.md"]);
        assert!(got[0].cut.is_empty());
        let two = &got[0].changes[1];
        assert_eq!(two.m, [0, 1]);
        assert_eq!((two.old.as_deref(), two.new.as_deref()), (Some("two\n"), Some("two, edited\n")));
        assert!(got[0].changes[0].old.is_none(), "no content matcher covers issues/1.md");
        // Nothing matched: nothing at all.
        let none = run(&r, &spec(&[(&["docs/**"], true)]), "refs/heads/main", Some(base), next);
        assert!(none.is_empty());
        // A new branch with no default tip: every file is an addition.
        let first = run(&r, &spec(&[(&[], false)]), "refs/heads/main", None, base);
        assert_eq!(brief(&first[0].changes), ["A README.md", "A issues/1.md", "A issues/2.md", "A src/a.ts"]);
    }

    /// What a push of `old..new` is told of, its new objects being the ones git would send.
    fn push(r: &Repo, s: &Spec, old: ObjectId, new: ObjectId) -> (Vec<RefChanges>, usize) {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let ids = |args: &[&str]| -> Vec<ObjectId> { r.git(args).lines().filter_map(|l| ObjectId::from_hex(l.get(..40)?.as_bytes()).ok()).collect() };
        let (tip, not) = (new.to_string(), format!("^{old}"));
        let commits = ids(&["rev-list", &tip, &not]);
        let objects: HashSet<ObjectId> = ids(&["rev-list", "--objects", &tip, &not]).into_iter().collect();
        let brought = Brought { commits: &commits, is_new: &|id| objects.contains(id), not_text: &|_| None };
        walk(Both { live: &live, new: None }, s, vec![Want { name: "refs/heads/main".into(), old: Some(old), new }], Some(brought))
    }

    #[test]
    fn a_folder_that_lists_one_name_twice_cuts_every_matcher_and_putting_it_right_is_a_change() {
        let r = Repo::new("pushhooks-twice");
        let base = r.commit("ci/a.yml", "one\n", "base");
        let (one, two) = (r.blob("one\n"), r.blob("two\n"));
        let twice = r.commit_of(&[("ci", r.folder(&[("a.yml", one), ("a.yml", two)]))], base);
        let s = spec(&[(&["ci/**"], true), (&["docs/**"], true)]);
        for got in [run(&r, &s, "refs/heads/main", Some(base), twice), push(&r, &s, base, twice).0] {
            assert_eq!(got[0].cut, [0, 1]);
        }
        // Whichever entry stays.
        for left in [one, two] {
            let sound = r.commit_of(&[("ci", r.folder(&[("a.yml", left)]))], twice);
            let got = run(&r, &s, "refs/heads/main", Some(twice), sound);
            assert_eq!((brief(&got[0].changes), got[0].cut.len()), (vec!["M ci/a.yml".to_owned()], 0));
        }
        // A folder listed twice: what differs from either is told.
        let held = |a, b| r.folder(&[("a.yml", a), ("b.yml", b)]);
        let folders = r.commit_of(&[("ci", held(two, one)), ("ci", held(one, one))], base);
        let sound = r.commit_of(&[("ci", held(two, two))], folders);
        let got = run(&r, &s, "refs/heads/main", Some(folders), sound);
        assert_eq!((brief(&got[0].changes), got[0].cut.len()), (vec!["M ci/a.yml".to_owned(), "M ci/b.yml".to_owned()], 0));
        // A folder no matcher covers is never read.
        assert!(run(&r, &spec(&[(&["docs/**"], true)]), "refs/heads/main", Some(base), twice).is_empty());
    }

    #[test]
    fn a_file_added_and_deleted_in_one_push_is_told_with_its_commit() {
        let r = Repo::new("pushhooks-between");
        r.write("docs/a.md", "a\n");
        let base = r.commit("README.md", "hi\n", "base");
        let adds = r.commit("secrets/key.txt", "a key\n", "adds it");
        r.git(&["rm", "-q", "secrets/key.txt"]);
        let next = r.commit("README.md", "hello\n", "deletes it");
        let (got, _) = push(&r, &spec(&[(&[], true), (&["docs/**"], true)]), base, next);
        assert_eq!(brief(&got[0].changes), ["M README.md", "A secrets/key.txt"]);
        assert_eq!(got[0].changes[0].commit, None, "what the push leaves is the difference's");
        let key = &got[0].changes[1];
        assert_eq!((key.commit.as_deref(), key.new.as_deref(), key.size), (Some(adds.to_string().as_str()), Some("a key\n"), Some(6)));
        assert_eq!(key.m, [0]);
        // Asked for by its path alone, though the difference has nothing there.
        let (got, _) = push(&r, &spec(&[(&["secrets/**"], false)]), base, next);
        assert_eq!(brief(&got[0].changes), ["A secrets/key.txt"]);
        // Without what the push brings, as for a write githost makes: the difference alone.
        assert!(run(&r, &spec(&[(&["secrets/**"], false)]), "refs/heads/main", Some(base), next).is_empty());
    }

    #[test]
    fn a_line_put_in_and_taken_out_again_is_told_with_what_was_there_before() {
        let r = Repo::new("pushhooks-between-line");
        let base = r.commit("src/deep/a.ts", "one\n", "base");
        let first = r.commit("src/deep/a.ts", "one\nsecret\n", "puts it in");
        let next = r.commit("src/deep/a.ts", "one\n", "takes it out");
        let (got, _) = push(&r, &spec(&[(&["src/**"], true)]), base, next);
        let c = &got[0].changes;
        assert_eq!(brief(c), ["M src/deep/a.ts"]);
        assert_eq!((c[0].old.as_deref(), c[0].new.as_deref(), c[0].commit.clone()), (Some("one\n"), Some("one\nsecret\n"), Some(first.to_string())));
    }

    #[test]
    fn a_merge_brings_only_what_isnt_here_and_a_moved_file_is_told_where_it_was() {
        let r = Repo::new("pushhooks-between-merge");
        let base = r.commit("a.txt", "a\n", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("side.txt", "side\n", "side adds");
        r.git(&["rm", "-q", "side.txt"]);
        let side = r.commit("other.txt", "other\n", "side deletes");
        r.git(&["checkout", "-q", "main"]);
        r.commit("env/.env", "x\n", "adds .env");
        r.git(&["mv", "env/.env", "env/example"]);
        r.git(&["commit", "-qm", "moves it"]);
        r.git(&["merge", "-q", "--no-edit", "side"]);
        let (got, _) = push(&r, &spec(&[(&[], false)]), base, r.head());
        assert_eq!(brief(&got[0].changes), ["A env/example", "A other.txt", "A side.txt", "A env/.env"]);
        // The same push once `side` is here: nothing of side's in between.
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let ids = |s: String| -> Vec<ObjectId> { s.lines().filter_map(|l| ObjectId::from_hex(l.get(..40)?.as_bytes()).ok()).collect() };
        let (tip, b, s) = (r.head().to_string(), format!("^{base}"), format!("^{side}"));
        let commits = ids(r.git(&["rev-list", &tip, &b, &s]));
        let objects = ids(r.git(&["rev-list", "--objects", &tip, &b, &s]));
        let brought = Brought { commits: &commits, is_new: &|id| objects.contains(id), not_text: &|_| None };
        let got = changes(Both { live: &live, new: None }, &spec(&[(&[], false)]), vec![Want { name: "refs/heads/main".into(), old: Some(base), new: r.head() }], Some(brought));
        assert_eq!(brief(&got[0].changes), ["A env/example", "A other.txt", "A env/.env"]);
    }

    #[test]
    fn past_the_versions_told_in_between_every_matcher_they_match_is_cut() {
        let r = Repo::new("pushhooks-between-many");
        let base = r.commit("a.txt", "a\n", "base");
        for i in 0..=BETWEEN {
            r.write(&format!("many/{i}"), &format!("{i}\n"));
        }
        r.commit("b.txt", "b\n", "adds many");
        r.git(&["rm", "-rq", "many"]);
        let next = r.commit("c.txt", "c\n", "deletes them");
        let (got, _) = push(&r, &spec(&[(&["many/**"], false), (&["*.txt"], false)]), base, next);
        assert_eq!(got[0].cut, [0], "and the other matcher sees all of its own");
        assert_eq!(got[0].changes.iter().filter(|c| c.commit.is_some()).count(), BETWEEN);
        assert_eq!(got[0].changes.iter().filter(|c| c.m.contains(&1)).count(), 2);
    }

    #[test]
    fn renames_and_omissions() {
        let r = Repo::new("pushhooks-rename");
        r.write("issues/a/1.md", "keep me\n");
        r.write("big.txt", &"x".repeat(SIDE as usize + 1));
        r.write("bin.dat", "a\0b");
        r.write("photo.dat", &"\0".repeat(SIDE as usize + 1));
        let base = r.commit("x", "0", "base");
        r.git(&["rm", "-q", "issues/a/1.md"]);
        r.write("issues/b/1.md", "keep me\n");
        r.write("big.txt", &"y".repeat(SIDE as usize + 1));
        r.write("bin.dat", "c\0d");
        r.write("photo.dat", &"\0".repeat(SIDE as usize + 2));
        let next = r.commit("x", "1", "move");
        let got = run(&r, &spec(&[(&["issues/**"], false), (&["*.txt", "*.dat"], true)]), "refs/heads/b", Some(base), next);
        assert_eq!(brief(&got[0].changes), ["M big.txt", "M bin.dat", "R issues/a/1.md -> issues/b/1.md", "M photo.dat"]);
        assert_eq!(got[0].changes[0].omitted, Some("size"));
        assert_eq!((got[0].changes[1].omitted, got[0].changes[1].binary), (None, true), "binary is no cut");
        assert_eq!((got[0].changes[3].omitted, got[0].changes[3].binary), (None, true), "nor when it's large");
        // The size of each, asked for by none of them: past what's read as text, not text, and only moved.
        assert_eq!(got[0].changes.iter().map(|c| c.size).collect::<Vec<_>>(), [Some(SIDE + 1), Some(3), Some(8), Some(SIDE + 2)]);
        // Moved out of the matched place: reported as a rename from it.
        r.git(&["rm", "-q", "issues/b/1.md"]);
        r.write("archive.md", "keep me\n");
        let out = r.commit("x", "2", "out");
        let got = run(&r, &spec(&[(&["issues/**"], false)]), "refs/heads/b", Some(next), out);
        assert_eq!(brief(&got[0].changes), ["R issues/b/1.md -> archive.md"]);
    }

    #[test]
    fn the_smallest_files_are_read_first_and_only_text_is_missed() {
        let r = Repo::new("pushhooks-smallest");
        let base = r.commit("x", "0", "base");
        // Three of 400 KiB don't fit in TOTAL, and each comes before the short one by its path.
        for (i, name) in ["a.md", "b.md", "c.md"].iter().enumerate() {
            r.write(name, &"x".repeat(400 * 1024 + i));
        }
        r.write("photo.md", &"\0".repeat(450 * 1024));
        r.write("z.md", "short\n");
        let next = r.commit("x", "1", "adds");
        let got = run(&r, &spec(&[(&["*.md"], true)]), "refs/heads/b", Some(base), next);
        let of = |p: &str| got[0].changes.iter().find(|c| c.path == p).map(|c| (c.new.is_some(), c.omitted, c.binary));
        assert_eq!(of("z.md"), Some((true, None, false)));
        assert_eq!((of("a.md"), of("b.md")), (Some((true, None, false)), Some((true, None, false))));
        assert_eq!(of("c.md"), Some((false, Some("total"), false)));
        assert_eq!(of("photo.md"), Some((false, None, true)), "looked into, though the text is spent");
    }

    #[test]
    fn what_the_check_of_the_pack_saw_isnt_looked_into_again_whatever_its_size() {
        let r = Repo::new("pushhooks-seen");
        let photo = "\0".repeat(LOOK as usize + 1);
        r.write("photo.jpg", &photo);
        let base = r.commit("x", "0", "base");
        r.write("photo.jpg", &format!("{photo}2"));
        r.write("page.html", &"x".repeat(SIDE as usize + 1));
        let next = r.commit("x", "1", "adds");
        let (db, spec) = (gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap(), spec(&[(&["photo.jpg", "page.html"], true)]));
        let wants = || vec![Want { name: "refs/heads/b".into(), old: Some(base), new: next }];
        let told = |b: Option<Brought>| changes(&db, &spec, wants(), b)[0].changes.iter().map(|c| (c.path.clone(), c.omitted, c.binary)).collect::<Vec<_>>();
        // Over LOOK, nobody can say unless the pack's check has.
        assert_eq!(told(None), [("page.html".into(), Some("size"), false), ("photo.jpg".into(), Some("size"), false)]);
        let page = ObjectId::from_hex(r.git(&["rev-parse", "HEAD:page.html"]).trim().as_bytes()).unwrap();
        let seen = Brought { commits: &[], is_new: &|_| true, not_text: &|id| Some(*id != page) };
        assert_eq!(told(Some(seen)), [("page.html".into(), Some("size"), false), ("photo.jpg".into(), None, true)]);
    }

    #[test]
    fn binary_speaks_for_what_the_push_leaves() {
        let r = Repo::new("pushhooks-photo-text");
        r.write("a", "a\0b");
        r.write("b", "words\n");
        r.write("c", &"\0".repeat(LOOK as usize + 1));
        let base = r.commit("x", "0", "base");
        r.write("a", "words\n");
        r.write("b", "a\0b");
        r.write("c", &"\0".repeat(3));
        let next = r.commit("x", "1", "swaps");
        let got = run(&r, &spec(&[(&["a", "b", "c"], true)]), "refs/heads/b", Some(base), next);
        let of = |p: &str| got[0].changes.iter().find(|c| c.path == p).map(|c| (c.old.as_deref(), c.new.as_deref(), c.binary, c.omitted)).unwrap();
        // A photo replaced by text is text to read, and says nothing that would have a hook pass it over.
        assert_eq!(of("a"), (None, Some("words\n"), false, None));
        assert_eq!(of("b"), (Some("words\n"), None, true, None));
        assert_eq!(of("c"), (None, None, true, None), "what a photo replaces is nothing missed, however large");
    }

    #[test]
    fn a_deletion_and_a_submodule_have_no_size_and_neither_is_a_cut() {
        let r = Repo::new("pushhooks-sizes");
        r.write("gone.txt", "gone\n");
        let base = r.commit("a", "0", "base");
        r.git(&["rm", "-q", "gone.txt"]);
        // A commit of another repository, which this one doesn't hold.
        r.git(&["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,vendor/lib"]);
        r.write("a", "12345");
        r.git(&["add", "a"]);
        r.git(&["commit", "-q", "-m", "link"]);
        let next = r.head();
        let got = run(&r, &spec(&[(&[], true)]), "refs/heads/b", Some(base), next);
        assert_eq!(brief(&got[0].changes), ["M a", "D gone.txt", "A vendor/lib"]);
        assert_eq!(got[0].changes.iter().map(|c| c.size).collect::<Vec<_>>(), [Some(5), None, None]);
        assert!(got[0].changes.iter().all(|c| c.omitted.is_none()), "a hook that reads content isn't blind to a submodule");
        assert!(got[0].cut.is_empty());
    }

    #[test]
    fn a_submodule_naming_a_files_id_is_no_rename_of_it() {
        let r = Repo::new("pushhooks-kinds");
        r.write("LICENSE", "keep me\n");
        let base = r.commit("a", "0", "base");
        let id = r.git(&["rev-parse", "HEAD:LICENSE"]);
        let link = |path: &str| r.git(&["update-index", "--add", "--cacheinfo", &format!("160000,{id},{path}")]);
        // The file goes, and a submodule by its id comes: a deletion and an addition.
        r.git(&["rm", "-q", "LICENSE"]);
        link("vendor/lib");
        r.git(&["commit", "-q", "-m", "swap"]);
        let swapped = r.head();
        let got = run(&r, &spec(&[(&[], true)]), "refs/heads/b", Some(base), swapped);
        assert_eq!(brief(&got[0].changes), ["D LICENSE", "A vendor/lib"]);
        // The submodule goes from a covered path, and the file comes where nothing covers it: gone, and not moved there.
        r.git(&["rm", "-q", "--cached", "vendor/lib"]);
        r.write("other/LICENSE", "keep me\n");
        r.git(&["add", "other/LICENSE"]);
        r.git(&["commit", "-q", "-m", "back"]);
        let back = r.head();
        let got = run(&r, &spec(&[(&["vendor/**"], true)]), "refs/heads/b", Some(swapped), back);
        assert_eq!(brief(&got[0].changes), ["D vendor/lib"]);
        // Two of a kind still pair: a submodule that moved has no text or size, and hides none.
        link("vendor/lib");
        r.git(&["commit", "-q", "-m", "link"]);
        let linked = r.head();
        r.git(&["rm", "-q", "--cached", "vendor/lib"]);
        link("deps/lib");
        r.git(&["commit", "-q", "-m", "move"]);
        let got = run(&r, &spec(&[(&["vendor/**", "deps/**"], true)]), "refs/heads/b", Some(linked), r.head());
        assert_eq!(brief(&got[0].changes), ["R vendor/lib -> deps/lib"]);
        assert_eq!((got[0].changes[0].size, got[0].changes[0].omitted, got[0].changes[0].new.as_deref()), (None, None, None));
    }

    #[test]
    fn a_push_whose_commit_is_gone_says_so() {
        let r = Repo::new("pushhooks-gone");
        let new = r.commit("a", "0", "base");
        let old = ObjectId::from_hex(&[b'1'; 40]).unwrap();
        let got = run(&r, &spec(&[(&["docs/**"], false)]), "refs/heads/b", Some(old), new);
        assert_eq!((got[0].gone, got[0].cut.as_slice()), (true, [0u16].as_slice()));
    }

    #[test]
    fn over_the_caps_names_the_matchers_cut() {
        let r = Repo::new("pushhooks-cap");
        let base = r.commit("a", "0", "base");
        for i in 0..PATHS + 3 {
            r.write(&format!("d/f{i:04}"), "1");
        }
        r.write("x", "1");
        let big = r.commit("a", "1", "many");
        let got = run(&r, &spec(&[(&["d/**"], false), (&["a"], false), (&["e/**"], false), (&["x"], false)]), "refs/heads/b", Some(base), big);
        assert_eq!(got[0].changes.len(), PATHS);
        assert_eq!(got[0].changes[0].path, "a");
        assert_eq!(got[0].cut, [0, 3], "d/** and x lost paths (walked after the cap); a was reported; e/** had none");
    }

    #[test]
    fn a_push_past_the_cap_stops_walking_and_reads_no_deleted_text() {
        // githost/program's noHomePaths (`**`, content, partial) against a push deleting 2,985
        // files walked every directory past the 1,000-path cap and read each deletion's text.
        const DIRS: usize = 100;
        let r = Repo::new("pushhooks-deletions");
        for d in 0..DIRS {
            for f in 0..20 {
                r.write(&format!("d{d:03}/f{f:02}"), &format!("{d} {f}\n"));
            }
        }
        let base = r.commit("keep", "0", "base");
        r.git(&["rm", "-rq", "."]);
        let gone = r.commit("keep", "1", "delete");
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let reads = |s: &Spec| {
            let want = vec![Want { name: "refs/heads/main".into(), old: Some(base), new: gone }];
            walk(Both { live: &live, new: None }, s, want, None)
        };
        // Past the cap every matcher is cut: the walk stops at the next directory, not the last.
        let (got, n) = reads(&spec(&[(&["**"], true)]));
        assert_eq!(got[0].changes.len(), PATHS);
        assert_eq!(got[0].cut, [0]);
        assert!(got[0].changes.iter().all(|c| c.status == "D" && c.old.is_none() && c.omitted.is_none()), "no deletion's text is read");
        // The two commits' root trees, then one tree per directory until the cap: 1,000 paths
        // are 50 directories of 20, and the 51st holds the first path past it.
        assert_eq!(n, 2 + PATHS / 20 + 1, "trees read");
        // A matcher still uncut past the cap walks only where it could match: none of the d*.
        let (got, n) = reads(&spec(&[(&["**"], false), (&["zz/**"], false)]));
        assert_eq!(got[0].cut, [0], "zz/** saw nothing to lose");
        assert_eq!(n, 2 + PATHS / 20 + 1, "trees read with a narrow matcher live");
        // Deletions no matcher covers, kept for renames, are bounded as additions are.
        let (got, n) = reads(&spec(&[(&["**/*.md"], false)]));
        assert!(got.is_empty());
        assert_eq!(n, 2 + DIRS, "a matcher with no literal prefix looks everywhere, within BUDGET");
    }

    #[test]
    fn globs_past_the_step_budget_cut_every_matcher() {
        // The matchers share one budget: past it none saw the whole push, so each says so.
        let r = Repo::new("pushhooks-glob-budget");
        let base = r.commit("README.md", "hi", "base");
        let fix = r.commit(".githost/mods/a.ts", "export function register(on) {}", "fix");
        let hostile: Vec<String> = (0..GLOBS).map(|i| format!("{}Z{i}", "**?".repeat(10))).collect();
        let hostile: Vec<&str> = hostile.iter().map(|s| s.as_str()).collect();
        let s = spec(&[(&hostile, false), (&["**/issues/**"], false)]);
        let t = std::time::Instant::now();
        let got = run(&r, &s, "refs/heads/main", Some(base), fix);
        eprintln!("hostile globs: {:?}", t.elapsed());
        let cut = got.first().map(|g| g.cut.clone()).unwrap_or_default();
        assert_eq!(cut, [0, 1]);
    }

    #[test]
    fn githost_changes_on_the_default_branch() {
        let r = Repo::new("pushhooks-githost");
        let base = r.commit("a.md", "a", "base");
        r.write(".githost/config", "transcripts_days: 7\n");
        r.write(".githost/mods/one.test.ts", "a test");
        r.write(".githost/mods/githost.d.ts", "types");
        r.write(".githost/mods/lib/helper.ts", "deeper");
        let only = r.commit(".githost/mods/one.ts", "export function register(on: any): void { on(\"push\", (_$: unknown, e: { ref: string }) => undefined); }\n", "hooks");
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        let g = githost(db, "refs/heads/main", Some(base), Some(only)).unwrap();
        assert!(!g.outside);
        assert_eq!(g.mods.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["one.ts"]);
        assert!(g.mods[0].error.is_none(), "{:?}", g.mods[0].error);
        assert!(g.mods[0].source.as_ref().unwrap().starts_with("export function register(on: any)"));
        assert_eq!(g.register, None);
        assert_eq!(g.config.unwrap()["keys"]["transcripts_days"], "7");
        let both = r.commit("b.md", "b", "other");
        assert!(githost(db, "refs/heads/main", Some(only), Some(both)).is_none(), "unchanged .githost/: nothing");
        r.write(".githost/mods/big.ts", &"x".repeat(MOD_MAX as usize + 1));
        let big = r.commit("c.md", "c", "too big");
        let g = githost(db, "refs/heads/main", Some(both), Some(big)).unwrap();
        assert!(g.outside);
        assert_eq!(g.mods.iter().map(|m| (m.name.as_str(), m.source.is_some())).collect::<Vec<_>>(), [("big.ts", false), ("one.ts", true)]);
        assert!(g.mods[0].error.as_ref().unwrap().contains("over 128 KiB"));
        // Where mods were before: told apart from one this push puts there or changes.
        let old = r.commit(".githost/register.ts", "a", "the old place");
        assert_eq!(githost(db, "refs/heads/main", Some(big), Some(old)).unwrap().register.map(|r| r.changed), Some(true));
        let beside = r.commit(".githost/mods/two.ts", "b", "beside it");
        assert_eq!(githost(db, "refs/heads/main", Some(old), Some(beside)).unwrap().register.map(|r| r.changed), Some(false));
        for i in 0..MODS {
            r.write(&format!(".githost/mods/m{i:02}.ts"), "m");
        }
        let many = r.commit("d.md", "d", "many");
        let g = githost(db, "refs/heads/main", Some(beside), Some(many)).unwrap();
        assert_eq!((g.mods.len(), g.mods.iter().filter(|m| m.source.is_some()).count()), (MODS + 3, MODS - 1), "big.ts has an error in place of its source");
    }

    #[test]
    fn a_githost_folder_that_lists_one_name_twice_is_told_and_putting_it_right_is_not() {
        let r = Repo::new("pushhooks-githost-twice");
        let base = r.commit("a.md", "a", "base");
        let (one, two) = (r.blob("one\n"), r.blob("two\n"));
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        let told = |old, new| githost(db, "refs/heads/main", Some(old), Some(new)).map(|g| g.error);
        let mods = |files: &[(&str, _)]| r.folder(files);
        let root = |dot: &[(&str, _)]| r.commit_of(&[(".githost", r.folder(dot))], base);
        let sound = root(&[("mods", mods(&[("small.ts", one)]))]);
        assert_eq!(told(base, sound), Some(None));
        for (twice, says) in [
            (root(&[("mods", mods(&[("small.ts", one), ("small.ts", two)]))]), ".githost/mods lists small.ts twice"),
            (root(&[("mods", mods(&[("small.ts", one), ("small.ts", one)]))]), ".githost/mods lists small.ts twice"),
            (root(&[("mods", mods(&[("a.ts", one)])), ("mods", mods(&[("b.ts", two)]))]), ".githost lists mods twice"),
            (root(&[("config", one), ("config", two)]), ".githost lists config twice"),
            // The first of the two is what was there: a change all the same.
            (r.commit_of(&[(".githost", r.folder(&[("mods", mods(&[("small.ts", one)]))])), (".githost", r.folder(&[("mods", mods(&[("b.ts", two)]))]))], base), "the root folder lists .githost twice"),
        ] {
            let got = told(sound, twice).flatten().unwrap_or_default();
            assert!(got.starts_with(says), "{got:?} for {says}");
            assert_eq!(told(twice, sound), Some(None), "{says}: put right");
            assert_eq!(told(twice, twice), None, "{says}: unchanged .githost/ is nothing new");
        }
    }

    #[test]
    fn which_refs_and_prefixes() {
        let id = |c: char| c.to_string().repeat(40);
        let z = "0".repeat(40);
        let head = ObjectId::from_hex(id('a').as_bytes()).unwrap();
        let cmds: Vec<(String, String, String)> = [
            ("refs/heads/main", id('b'), id('c')),
            ("refs/heads/topic", z.clone(), id('c')),
            ("refs/heads/gh-readonly-queue/main/pr-1", z.clone(), id('c')),
            ("refs/heads/gone", id('b'), z.clone()),
            ("refs/tags/v1", z.clone(), id('c')),
        ]
        .into_iter()
        .map(|(n, o, w)| (n.to_owned(), o, w))
        .collect();
        let w = wants(&cmds, Some(("refs/heads/main", head)));
        assert_eq!(w.iter().map(|w| w.name.as_str()).collect::<Vec<_>>(), ["refs/heads/main", "refs/heads/topic"]);
        assert_eq!(w[1].old, Some(head), "a new branch against the default tip");
        assert!(prefix_agrees("issues/**", "issues") && prefix_agrees("issues/**", "issues/a"));
        assert!(prefix_agrees("**/issues/**", "src") && !prefix_agrees("issues/**", "src"));
        assert!(prefix_agrees("a/b/c.md", "a") && !prefix_agrees("a/b/c.md", "a/c"));
    }

    #[test]
    fn spec_from_the_header() {
        let s = Spec::parse("%7B%22m%22%3A%5B%7B%22p%22%3A%5B%22issues%2F**%22%5D%2C%22c%22%3Atrue%7D%5D%7D").unwrap();
        assert_eq!(s.m[0].p, ["issues/**"]);
        assert!(s.m[0].c);
        assert!(Spec::parse("%ZZ").is_err());
    }
}
