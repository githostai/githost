//! Path grants: for a writer whose grant names the
//! folders and files it may change, the paths each pushed branch or tag *introduces* that lie outside
//! them, computed inside the receive-pack call the gateway makes anyway, so a push gains no request.
//! The gateway sends the scopes (`x-githost-paths`) only for a path-limited writer; everyone else's
//! push costs what it did.
//!
//! What a push introduces on a branch: the paths where the new tip differs from the old tip, from
//! the default branch's tip and from their merge base. So merging the default branch in, or
//! rebasing onto it, never counts its changes as the writer's, even when it has moved on since. On
//! the default branch itself: the paths where the new tip differs from the old.
//!
//! Bounded, and closed when it can't tell: a fixed budget of tree reads and commits walked per push.
//! Past either, the ref's answer is `unknown`, and the gateway refuses it saying so.

use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use gix::objs::{Find, FindExt};
use serde::{Deserialize, Serialize};

/// Tree reads per push, over every ref. They bound how many refs one push may have, too: entries not
/// to change take a few small reads a ref, so a repository's first push, with every tag it has, fits.
pub const BUDGET: usize = 20_000;
/// A folder wider than this counts as more than one read, so the budget bounds the entries compared too.
const WIDE: usize = 1000;
/// Commits walked per push to find merge bases, over every ref.
pub const COMMITS: usize = 20_000;
/// Paths outside the scopes collected per ref before the merge base is consulted; past it `unknown`.
pub const CANDIDATES: usize = 1000;
/// Paths outside the scopes reported per ref (the refusal names the first).
pub const REPORT: usize = 5;
/// Tag objects followed from a ref to its commit, at most; past it `unknown`.
const TAGS: usize = 8;
/// Scopes, and entries per scope, at most (the gateway refuses a grant past these).
pub const SCOPES: usize = 16;
pub const ENTRIES: usize = 64;

/// The scopes, as the gateway sends them (`x-githost-paths`, URI-encoded JSON): each a list of
/// entries, folders ending in `/` and files; a path must lie inside every scope. And `n`, entries the
/// writer may not change whatever its scopes (a CI job's token and the workflows): a path must lie in
/// none. Either may be empty, not both.
#[derive(Deserialize, Debug, Default)]
pub struct Spec {
    pub s: Vec<Vec<String>>,
    #[serde(default)]
    pub n: Vec<String>,
}

/// Whether the file at `path` is the entry `e`, or lies in it when it's a folder.
fn inside(path: &[u8], e: &[u8]) -> bool {
    if e.ends_with(b"/") {
        path.starts_with(e)
    } else {
        path == e
    }
}

impl Spec {
    pub fn parse(header: &str) -> Result<Spec, String> {
        let text = crate::pushhooks::percent_decode(header)
            .map_err(|e| e.replace("x-githost-hooks", "x-githost-paths"))?;
        let spec: Spec =
            serde_json::from_str(&text).map_err(|e| format!("x-githost-paths: {e}"))?;
        if (spec.s.is_empty() && spec.n.is_empty())
            || spec.s.len() > SCOPES
            || spec.s.iter().any(|s| s.len() > ENTRIES)
            || spec.n.len() > ENTRIES
        {
            return Err(format!(
                "x-githost-paths: 1 to {SCOPES} scopes of at most {ENTRIES} entries, or entries not to change"
            ));
        }
        if spec
            .s
            .iter()
            .flatten()
            .chain(&spec.n)
            .any(|e| e.is_empty() || e.starts_with('/') || e.contains("//"))
        {
            return Err("x-githost-paths: an entry is a folder (`a/b/`) or a file (`a/b`)".into());
        }
        Ok(spec)
    }

    /// Whether the file (or link, or submodule) at `path` lies inside every scope.
    fn allows(&self, path: &[u8]) -> bool {
        self.s
            .iter()
            .all(|scope| scope.iter().any(|e| inside(path, e.as_bytes())))
            && !self.n.iter().any(|e| inside(path, e.as_bytes()))
    }

    /// Whether `path` is an entry not to change, lies in one, or is a folder on the way to one.
    fn leads_to_kept(&self, path: &[u8]) -> bool {
        self.n.iter().map(|e| e.as_bytes()).any(|e| {
            inside(path, e) || (e.starts_with(path) && e.get(path.len()) == Some(&b'/'))
        })
    }

    /// Whether everything under the folder `dir` may change (so it needn't be walked): it lies inside
    /// every scope, and no entry of `n` holds it or lies under it.
    fn allows_all_under(&self, dir: &[u8]) -> bool {
        let mut folder = dir.to_vec();
        folder.push(b'/');
        if self
            .n
            .iter()
            .any(|e| inside(&folder, e.as_bytes()) || e.as_bytes().starts_with(&folder))
        {
            return false;
        }
        self.s.iter().all(|scope| {
            scope.iter().any(|e| {
                let e = e.as_bytes();
                e.ends_with(b"/")
                    && dir.len() + 1 >= e.len()
                    && dir.starts_with(&e[..e.len() - 1])
                    && (dir.len() + 1 == e.len() || dir[e.len() - 1] == b'/')
            })
        })
    }
}

/// One pushed ref: its name, its old and new tips (None: created), and the default branch's tip
/// (None: this ref is the default branch, or there is none yet).
pub struct Want {
    pub name: String,
    pub old: Option<ObjectId>,
    pub new: ObjectId,
    pub default: Option<ObjectId>,
}

/// Which refs are checked: every branch or tag created or updated (`refs/heads/*`, `refs/tags/*`,
/// deletions aside), and every proposal (`refs/for/*`). A tag counts because it can hold commits no branch has, and CI runs what a
/// pushed tag holds. A tag compares with the default branch, as a branch does.
/// A proposal is never refused for what it changes (that's checked when it's merged), but CI gives one
/// that reaches outside the scopes no secrets.
pub fn wants(commands: &[(String, String, String)], head: Option<(&str, ObjectId)>) -> Vec<Want> {
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    commands
        .iter()
        .filter(|(name, _, new)| {
            ["refs/heads/", "refs/tags/", "refs/for/"]
                .iter()
                .any(|p| name.starts_with(p))
                && !zero(new)
        })
        .filter_map(|(name, old, new)| {
            let new = ObjectId::from_hex(new.as_bytes()).ok()?;
            let old = (!zero(old))
                .then(|| ObjectId::from_hex(old.as_bytes()).ok())
                .flatten();
            let default = head.filter(|(h, _)| *h != name).map(|(_, t)| t);
            Some(Want {
                name: name.clone(),
                old,
                new,
                default,
            })
        })
        .collect()
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct RefCheck {
    #[serde(rename = "ref")]
    pub name: String,
    /// The first paths (sorted, at most REPORT) this push introduces outside the scopes.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outside: Vec<String>,
    /// How many there are in all (≥ `outside.len()`).
    #[serde(skip_serializing_if = "is_zero")]
    pub count: usize,
    /// Couldn't tell (out of budget, too many paths, an object unreadable): the gateway refuses.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unknown: bool,
    /// Something outside the scopes didn't count because the merge base has it too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excused: Option<Excused>,
    /// The branch and the default branch have more than one best merge base (a criss-cross merge), so
    /// nothing was excused: `outside` may hold paths the writer never changed.
    #[serde(rename = "crissCross", skip_serializing_if = "std::ops::Not::not")]
    pub criss_cross: bool,
}

/// What a check took the merge base's word for: the base, and the first path (sorted).
#[derive(Serialize, Debug, PartialEq)]
pub struct Excused {
    pub base: String,
    pub path: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// Each wanted ref's paths outside the scopes, spending from one budget of tree reads and one of
/// commits. Refs past either are `unknown`.
pub fn check(db: impl Find + Copy, spec: &Spec, wants: Vec<Want>) -> Vec<RefCheck> {
    let mut trees = BUDGET;
    let mut commits = COMMITS;
    wants
        .into_iter()
        .map(|w| {
            let name = w.name.clone();
            match one(db, spec, &w, &mut trees, &mut commits) {
                Some(Found {
                    mut paths,
                    excused,
                    criss_cross,
                }) => {
                    paths.sort();
                    let count = paths.len();
                    paths.truncate(REPORT);
                    RefCheck {
                        name,
                        outside: paths,
                        count,
                        unknown: false,
                        excused,
                        criss_cross,
                    }
                }
                None => RefCheck {
                    name,
                    unknown: true,
                    ..Default::default()
                },
            }
        })
        .collect()
}

/// One ref's answer: its paths outside the scopes, what its merge base excused of them, and whether
/// it had more than one best base, so that nothing was.
#[derive(Debug, PartialEq)]
struct Found {
    paths: Vec<String>,
    excused: Option<Excused>,
    criss_cross: bool,
}

/// The ref's paths outside the scopes, and what its merge base excused of them; None: unknown.
fn one(
    db: impl Find + Copy,
    spec: &Spec,
    w: &Want,
    trees: &mut usize,
    commits: &mut usize,
) -> Option<Found> {
    let mut walk = Walk {
        db,
        budget: trees,
        spec,
        out: Vec::new(),
    };
    // An annotated tag names its commit through the tag object. A tag may name a folder, judged as a
    // commit's is, or a file, which is at no path: nothing in it can be one of `n`, and nothing says
    // it's inside a scope.
    let (tip, kind) = peel(db, w.new)?;
    let Some(new) = folder(db, tip, kind)? else {
        return spec.s.is_empty().then(|| Found { paths: Vec::new(), excused: None, criss_cross: false });
    };
    let mut against = Vec::new();
    for id in w.old.iter().chain(w.default.iter()) {
        let (id, kind) = peel(db, *id)?;
        against.push(folder(db, id, kind)?);
    }
    if against.is_empty() {
        against.push(None); // the first push to an empty repository: every path is new
    }
    walk.diff(&mut BString::default(), Some(new), against)?;
    let candidates = walk.out;
    if candidates.is_empty() {
        return Some(Found { paths: candidates, excused: None, criss_cross: false });
    }
    // A branch: what its merge base with the default branch already had isn't the writer's change.
    let Some(default) = w.default.filter(|_| kind == gix::objs::Kind::Commit) else {
        return Some(Found { paths: candidates, excused: None, criss_cross: false });
    };
    let Some(bases) = merge_bases(db, tip, default, commits)? else {
        return Some(Found { paths: candidates, excused: None, criss_cross: false });
    };
    // After a criss-cross merge there's more than one best base, and the excuse names one, which the
    // gateway checks was a tip here (git-push-checks.ts pathRefusal): excuse nothing, so none goes
    // unchecked. It errs closed.
    if bases.len() > 1 {
        return Some(Found { paths: candidates, excused: None, criss_cross: true });
    }
    let base = *bases.first()?;
    let base_tree = walk_root(db, base)?;
    let new_tree = new;
    let mut out = Vec::new();
    let mut excused: Option<String> = None;
    for p in candidates {
        let at_new = entry_at(db, new_tree, p.as_bytes(), walk.budget)?;
        let at_base = entry_at(db, base_tree, p.as_bytes(), walk.budget)?;
        if at_new != at_base {
            out.push(p);
        } else if excused.as_ref().is_none_or(|e| p < *e) {
            excused = Some(p);
        }
    }
    let base = base.to_string();
    Some(Found {
        paths: out,
        excused: excused.map(|path| Excused { base, path }),
        criss_cross: false,
    })
}

/// The object `id` names once its tags are followed (at most TAGS of them), and its kind; None: unreadable.
fn peel(db: impl Find + Copy, mut id: ObjectId) -> Option<(ObjectId, gix::objs::Kind)> {
    let mut buf = Vec::new();
    for _ in 0..TAGS {
        let found = db.try_find(&id, &mut buf).ok()??;
        if found.kind != gix::objs::Kind::Tag {
            return Some((id, found.kind));
        }
        id = db.find_tag(&id, &mut buf).ok()?.target();
    }
    None
}

/// The root folder of what a ref names, peeled: Some(None) for a file, which has none.
fn folder(db: impl Find + Copy, id: ObjectId, kind: gix::objs::Kind) -> Option<Option<ObjectId>> {
    match kind {
        gix::objs::Kind::Commit => walk_root(db, id).map(Some),
        gix::objs::Kind::Tree => Some(Some(id)),
        _ => Some(None),
    }
}

fn walk_root(db: impl Find + Copy, commit: ObjectId) -> Option<ObjectId> {
    let mut buf = Vec::new();
    db.find_commit(&commit, &mut buf).ok().map(|c| c.tree())
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);
type E = Option<(gix::objs::tree::EntryMode, ObjectId)>;

/// A folder's entries whose names `wanted` takes, sorted by name (git sorts a folder as if its name
/// ended in `/`). None: out of budget, unreadable, or a name listed twice.
fn read_tree(db: impl Find + Copy, id: ObjectId, budget: &mut usize, mut wanted: impl FnMut(&[u8]) -> bool) -> Option<Vec<Entry>> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    let mut buf = Vec::new();
    let t = db.find_tree(&id, &mut buf).ok()?;
    *budget = budget.saturating_sub(t.entries.len() / WIDE);
    let mut entries: Vec<Entry> = t
        .entries
        .iter()
        .filter(|e| wanted(e.filename.as_bytes()))
        .map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned()))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    // One name twice, which git never writes: whoever reads the folder later may take the other entry.
    if entries.windows(2).any(|two| two[0].0 == two[1].0) {
        return None;
    }
    Some(entries)
}

/// The entry at `path` in the tree `root` (None: absent); outer None: out of budget or unreadable.
fn entry_at(db: impl Find + Copy, root: ObjectId, path: &[u8], budget: &mut usize) -> Option<E> {
    let mut tree = root;
    let mut parts = path.split(|b| *b == b'/').peekable();
    while let Some(part) = parts.next() {
        let entries = read_tree(db, tree, budget, |name| name == part)?;
        let Some(e) = entries.first() else {
            return Some(None);
        };
        if parts.peek().is_none() {
            return Some(Some((e.1, e.2)));
        }
        if !e.1.is_tree() {
            return Some(None);
        }
        tree = e.2;
    }
    Some(None)
}

/// The best merge bases of `a` and `b`, as git finds them (gix's `merge_base`: both histories walked
/// newest first, stopping once only commits older than a common one are left), so its cost is the
/// commits newer than the base on either side, never the whole history (commits sharing a date are
/// told apart by the order they were reached, so many in one second cost more, up to the budget).
/// Every one is best: none is an ancestor of another, and an older common ancestor is never among
/// them, since excusing a path against one could pass a branch that puts back what the default
/// branch changed since.
/// Some(None): no common ancestor; None: out of budget, or a commit that couldn't be read (unknown).
fn merge_bases(
    db: impl Find + Copy,
    a: ObjectId,
    b: ObjectId,
    budget: &mut usize,
) -> Option<Option<Vec<ObjectId>>> {
    let counted = Counted {
        db,
        left: std::cell::Cell::new(*budget),
        stopped: std::cell::Cell::new(false),
    };
    let found = {
        let mut graph = gix::revwalk::Graph::new(&counted, None);
        gix::revision::plumbing::merge_base(a, &[b], &mut graph)
    };
    *budget = counted.left.get();
    if counted.stopped.get() {
        return None;
    }
    Some(found.ok()?.map(|bases| bases.into_iter().collect()))
}

/// The push's object store, counting the commits read against its budget. Past the budget, or at a
/// commit it can't find (which gix's walk would take as no parent, and so as a root), it stops.
struct Counted<D> {
    db: D,
    left: std::cell::Cell<usize>,
    stopped: std::cell::Cell<bool>,
}

impl<D: Find> Find for Counted<D> {
    fn try_find<'a>(
        &self,
        id: &gix::oid,
        buffer: &'a mut Vec<u8>,
    ) -> gix::Result<Option<gix::objs::Data<'a>>> {
        let stop = || {
            self.stopped.set(true);
            gix::Error::from_error(std::io::Error::other(
                "the path check's merge base is out of budget",
            ))
        };
        if self.stopped.get() {
            return Err(stop());
        }
        let found = self.db.try_find(id, buffer)?;
        match found {
            None => Err(stop()),
            Some(d) if d.kind == gix::objs::Kind::Commit => {
                if self.left.get() == 0 {
                    return Err(stop());
                }
                self.left.set(self.left.get() - 1);
                Ok(Some(d))
            }
            Some(d) => Ok(Some(d)),
        }
    }
}

struct Walk<'a, D> {
    db: D,
    budget: &'a mut usize,
    spec: &'a Spec,
    out: Vec<String>,
}

impl<D: Find + Copy> Walk<'_, D> {
    /// The entries of the folder `id`, at `prefix`, that could matter: with no scopes, only those that
    /// lead to an entry not to change, however wide the folder is.
    fn tree(&mut self, prefix: &BString, id: Option<ObjectId>) -> Option<Vec<Entry>> {
        let Some(id) = id else {
            return Some(Vec::new());
        };
        let spec = self.spec;
        let mut path = prefix.clone();
        if !path.is_empty() {
            path.push(b'/');
        }
        let at = path.len();
        read_tree(self.db, id, self.budget, |name| {
            path.truncate(at);
            path.extend_from_slice(name);
            !spec.s.is_empty() || spec.leads_to_kept(&path)
        })
    }

    /// Collect the paths under `prefix` where `new` differs from every tree in `others` and that
    /// lie outside the scopes. A folder wholly inside them isn't walked. None: unknown.
    fn diff(
        &mut self,
        prefix: &mut BString,
        new: Option<ObjectId>,
        others: Vec<Option<ObjectId>>,
    ) -> Option<()> {
        if others.contains(&new) {
            return Some(());
        }
        if !prefix.is_empty() && self.spec.allows_all_under(prefix) {
            return Some(());
        }
        let n = self.tree(prefix, new)?;
        let os = others
            .iter()
            .map(|o| self.tree(prefix, *o))
            .collect::<Option<Vec<_>>>()?;
        let mut names: Vec<&BString> = n
            .iter()
            .map(|e| &e.0)
            .chain(os.iter().flatten().map(|e| &e.0))
            .collect();
        names.sort();
        names.dedup();
        let find = |t: &[Entry], name: &BString| -> E {
            t.binary_search_by(|e| e.0.cmp(name)).ok().map(|i| (t[i].1, t[i].2))
        };
        let sub = |e: E| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
        let leaf = |e: &E| e.is_some_and(|(m, _)| !m.is_tree());
        for name in names {
            let ne = find(&n, name);
            let oe: Vec<E> = os.iter().map(|t| find(t, name)).collect();
            if oe.contains(&ne) {
                continue; // the same as one side: not introduced here
            }
            let at = prefix.len();
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            if (leaf(&ne) || oe.iter().any(leaf)) && !self.spec.allows(prefix) {
                if self.out.len() >= CANDIDATES {
                    return None;
                }
                self.out.push(prefix.to_str_lossy().into_owned());
            }
            let (nt, ots): (Option<ObjectId>, Vec<Option<ObjectId>>) =
                (sub(ne), oe.iter().map(|o| sub(*o)).collect());
            if nt.is_some() || ots.iter().any(Option::is_some) {
                self.diff(prefix, nt, ots)?;
            }
            prefix.truncate(at);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;
    use crate::protect::Both;

    fn c(r: &Repo, msg: &str) -> ObjectId {
        r.git(&["add", "-A"]);
        r.git(&["commit", "-q", "-m", msg]);
        r.head()
    }
    fn spec(scopes: &[&[&str]]) -> Spec {
        Spec {
            s: scopes
                .iter()
                .map(|s| s.iter().map(|e| (*e).to_owned()).collect())
                .collect(),
            ..Default::default()
        }
    }
    fn run(r: &Repo, s: &Spec, wants: Vec<Want>) -> Vec<RefCheck> {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        check(
            Both {
                live: &live,
                new: None,
            },
            s,
            wants,
        )
    }
    fn want(name: &str, old: Option<ObjectId>, new: ObjectId, default: Option<ObjectId>) -> Want {
        Want {
            name: name.into(),
            old,
            new,
            default,
        }
    }

    #[test]
    fn scope_matching() {
        let s = spec(&[&["projects/geo/", "AGENTS.md"]]);
        assert!(s.allows(b"projects/geo/plan.md"));
        assert!(s.allows(b"AGENTS.md"));
        assert!(!s.allows(b"AGENTS.md.bak"));
        assert!(!s.allows(b"projects/geography/plan.md"));
        assert!(
            !s.allows(b"projects/geo"),
            "the folder's own name as a file isn't under it"
        );
        assert!(s.allows_all_under(b"projects/geo"));
        assert!(s.allows_all_under(b"projects/geo/sub"));
        assert!(!s.allows_all_under(b"projects"));
        assert!(!s.allows_all_under(b"projects/geography"));
        // Two scopes: inside both.
        let two = spec(&[&["projects/"], &["projects/geo/", "README.md"]]);
        assert!(two.allows(b"projects/geo/a"));
        assert!(
            !two.allows(b"README.md"),
            "README.md is outside the first scope"
        );
        assert!(!two.allows(b"projects/billing/a"));
    }

    /// A commit dated `t` seconds into 2026, so the walk's newest-first order doesn't depend on
    /// how fast the test runs.
    fn c_at(r: &Repo, msg: &str, t: u32) -> ObjectId {
        let date = format!("{} +0000", 1_767_225_600 + u64::from(t));
        r.git(&["add", "-A"]);
        let out = std::process::Command::new("git")
            .args(["commit", "-q", "-m", msg])
            .current_dir(&r.dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "alice")
            .env("GIT_AUTHOR_EMAIL", "alice@example")
            .env("GIT_COMMITTER_NAME", "alice")
            .env("GIT_COMMITTER_EMAIL", "alice@example")
            .env("GIT_AUTHOR_DATE", &date)
            .env("GIT_COMMITTER_DATE", &date)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        r.head()
    }

    #[test]
    fn a_merge_base_costs_how_far_back_it_is_not_how_long_history_is() {
        let r = Repo::new("pathgrant-long-history");
        r.write("a.txt", "0");
        c_at(&r, "root", 0);
        let mut fork = None;
        for i in 1..=60 {
            r.write("a.txt", &i.to_string());
            let id = c_at(&r, &format!("main {i}"), i * 60);
            if i == 55 {
                fork = Some(id);
            }
        }
        let fork = fork.unwrap();
        let main = r.head();
        r.git(&["checkout", "-q", "-b", "hotfix", &fork.to_string()]);
        r.write("b.txt", "fix");
        let fix = c_at(&r, "fix", 61 * 60);
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both {
            live: &live,
            new: None,
        };
        let mut budget = 20_000;
        let got = merge_bases(db, fix, main, &mut budget);
        let used = 20_000 - budget;
        assert_eq!(got, Some(Some(vec![fork])));
        // The base is 5 commits behind main and 1 behind the fix: what's read is about that, not
        // main's 61 commits.
        assert!(used <= 12, "read {used} commits");
        // Unrelated histories, walked whole within budget: no base.
        r.git(&["checkout", "-q", "--orphan", "alone"]);
        r.write("c.txt", "alone");
        let alone = c_at(&r, "alone", 30);
        let mut budget = 1000;
        assert_eq!(merge_bases(db, alone, main, &mut budget), Some(None));
        // Out of budget: unknown.
        let mut budget = 3;
        assert_eq!(merge_bases(db, alone, main, &mut budget), None);
    }

    #[test]
    fn putting_back_what_main_changed_is_the_writers_even_with_an_older_ancestor_for_a_parent() {
        let r = Repo::new("pathgrant-older-parent");
        r.write("projects/billing/plan.md", "v0");
        let older = c(&r, "older");
        r.write("projects/billing/plan.md", "v1");
        let best = c(&r, "billing v1");
        r.write("projects/geo/plan.md", "geo");
        let main = c(&r, "geo");
        // The tip sets billing back to v0, with the older commit as its first parent and the best
        // base as its second: walked breadth-first from the tip, the older one is met first.
        r.git(&["checkout", "-q", "-b", "back", &best.to_string()]);
        r.write("projects/billing/plan.md", "v0");
        r.git(&["add", "-A"]);
        let tree = r.git(&["write-tree"]);
        let tip = r.git(&[
            "commit-tree",
            tree.trim(),
            "-p",
            &older.to_string(),
            "-p",
            &best.to_string(),
            "-m",
            "billing back to v0",
        ]);
        let tip = ObjectId::from_hex(tip.trim().as_bytes()).unwrap();
        let s = spec(&[&["projects/geo/"]]);
        let got = run(&r, &s, vec![want("refs/heads/back", None, tip, Some(main))]);
        assert_eq!(got[0].outside, ["projects/billing/plan.md"], "{got:?}");
        assert!(!got[0].unknown);
    }

    #[test]
    fn after_a_criss_cross_merge_nothing_is_excused() {
        let r = Repo::new("pathgrant-criss-cross");
        r.write("projects/billing/plan.md", "v0");
        r.write("projects/geo/plan.md", "g0");
        c(&r, "root");
        r.git(&["checkout", "-q", "-b", "other"]);
        r.write("projects/geo/other.md", "o");
        let x = c(&r, "other");
        r.git(&["checkout", "-q", "main"]);
        r.write("projects/billing/plan.md", "v1");
        let y = c(&r, "billing v1");
        // Each side merges the other: two best bases, x and y.
        r.git(&["merge", "-q", "--no-edit", &x.to_string()]);
        r.write("projects/billing/plan.md", "v2");
        let main = c(&r, "billing v2");
        r.git(&["checkout", "-q", "other"]);
        r.git(&["merge", "-q", "--no-edit", &y.to_string()]);
        let tip = r.head();
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both {
            live: &live,
            new: None,
        };
        let mut budget = 1000;
        let mut bases = merge_bases(db, tip, main, &mut budget).unwrap().unwrap();
        bases.sort();
        let mut both = vec![x, y];
        both.sort();
        assert_eq!(bases, both, "two best bases");
        let s = spec(&[&["projects/geo/"]]);
        let got = run(&r, &s, vec![want("refs/heads/other", None, tip, Some(main))]);
        // billing is v1 at the tip, as at y: one best base would excuse it, two don't.
        assert_eq!(got[0].outside, ["projects/billing/plan.md"], "{got:?}");
        assert_eq!(got[0].excused, None);
        assert!(got[0].criss_cross);
        assert_eq!(
            serde_json::to_value(&got[0]).unwrap()["crissCross"],
            serde_json::json!(true)
        );
    }

    #[test]
    fn a_branch_is_checked_on_what_it_introduces_not_on_main_merged_in() {
        let r = Repo::new("pathgrant-merge");
        r.write("projects/geo/plan.md", "geo");
        r.write("projects/billing/plan.md", "billing");
        let base = c(&r, "base");
        // The worker's branch changes its own project.
        r.git(&["checkout", "-q", "-b", "work"]);
        r.write("projects/geo/plan.md", "geo 2");
        let mine = c(&r, "geo");
        // Meanwhile main changes billing, twice; the worker merges main in after the first.
        r.git(&["checkout", "-q", "main"]);
        r.write("projects/billing/plan.md", "billing 2");
        let main1 = c(&r, "billing 2");
        r.git(&["checkout", "-q", "work"]);
        r.git(&["merge", "-q", "--no-edit", "main"]);
        let merged = r.head();
        r.git(&["checkout", "-q", "main"]);
        r.write("projects/billing/plan.md", "billing 3");
        let main2 = c(&r, "billing 3");
        let s = spec(&[&["projects/geo/"]]);
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/work", Some(mine), merged, Some(main2))],
        );
        assert_eq!(
            got[0],
            RefCheck {
                name: "refs/heads/work".into(),
                excused: Some(Excused {
                    base: main1.to_string(),
                    path: "projects/billing/plan.md".into()
                }),
                ..Default::default()
            },
            "main merged in (and main moved on since) is never the worker's"
        );
        // A change of its own outside the scope is.
        r.git(&["checkout", "-q", "work"]);
        r.write("projects/billing/plan.md", "mine now");
        let bad = c(&r, "billing by the worker");
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/work", Some(merged), bad, Some(main2))],
        );
        assert_eq!(got[0].outside, ["projects/billing/plan.md"]);
        assert_eq!(got[0].count, 1);
        // A new branch from base, inside its scope: nothing outside.
        let _ = base;
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/fresh", None, mine, Some(main2))],
        );
        assert!(got[0].outside.is_empty() && !got[0].unknown, "{got:?}");
    }

    #[test]
    fn the_default_branch_is_checked_on_old_to_new_and_deletions_count() {
        let r = Repo::new("pathgrant-default");
        r.write("projects/geo/a", "1");
        r.write("docs/b", "1");
        let old = c(&r, "one");
        r.write("projects/geo/a", "2");
        std::fs::remove_file(r.dir.join("docs/b")).unwrap();
        let new = c(&r, "two");
        let s = spec(&[&["projects/geo/"]]);
        let got = run(&r, &s, vec![want("refs/heads/main", Some(old), new, None)]);
        assert_eq!(
            got[0].outside,
            ["docs/b"],
            "a deletion outside the scope is a change outside it"
        );
        let all = spec(&[&["projects/", "docs/"]]);
        assert!(
            run(
                &r,
                &all,
                vec![want("refs/heads/main", Some(old), new, None)]
            )[0]
            .outside
            .is_empty()
        );
    }

    #[test]
    fn out_of_budget_is_unknown() {
        let r = Repo::new("pathgrant-caps");
        r.write("x/a", "1");
        let old = c(&r, "one");
        r.write("x/a", "2");
        let new = c(&r, "two");
        let s = spec(&[&["y/"]]);
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both {
            live: &live,
            new: None,
        };
        let mut none = 0;
        let mut commits = COMMITS;
        assert_eq!(
            one(
                db,
                &s,
                &want("refs/heads/main", Some(old), new, None),
                &mut none,
                &mut commits
            ),
            None
        );
    }

    /// A first push brings every branch and tag at once (githost/githost#1011), each judged at its own tip.
    #[test]
    fn a_first_push_is_judged_whole_however_many_tags_it_has() {
        let r = Repo::new("pathgrant-first-push");
        let mut wants = Vec::new();
        for i in 0..150 {
            r.write("src/a", &i.to_string());
            r.write(".github/workflows/ci.yml", &i.to_string());
            if i == 140 {
                r.write(".githost/config", "[agents]");
            }
            if i == 141 {
                std::fs::remove_file(r.dir.join(".githost/config")).unwrap();
            }
            r.git(&["add", "-A"]);
            // A minute apart: walks take commits newest first, and go past the base among commits of one second.
            r.git_as(&["commit", "-q", "-m", "release"], "alice@example", Some(1_700_000_000 + i * 60));
            let tip = r.head();
            wants.push(want(&format!("refs/tags/v{i}"), None, tip, None));
        }
        let s = Spec::parse(r#"{"s":[],"n":[".githost/config"]}"#).unwrap();
        let got = run(&r, &s, wants);
        assert_eq!(got.len(), 150);
        assert!(got.iter().all(|c| !c.unknown), "{got:?}");
        let refused: Vec<_> = got.iter().filter(|c| !c.outside.is_empty()).collect();
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert_eq!(refused[0].name, "refs/tags/v140");
        assert_eq!(refused[0].outside, [".githost/config"]);

        // A writer who may not change workflows brings none of them to an empty repository.
        let first = (0..3).map(|n| {
            let tip = ObjectId::from_hex(r.git(&["rev-parse", &format!("HEAD~{n}")]).trim().as_bytes()).unwrap();
            want(&format!("refs/tags/first{n}"), None, tip, None)
        });
        let s = Spec::parse(r#"{"s":[],"n":[".github/workflows/"]}"#).unwrap();
        let got = run(&r, &s, first.collect());
        assert!(got.iter().all(|c| c.outside == [".github/workflows/ci.yml"]), "{got:?}");

        // The tags again, by the same writer, beside a main that's moved on: each holds an
        // older workflow, and walks to where it left main. It's main's own there, so none is the writer's.
        let main = r.head();
        let wants = (0..150).rev().map(|n| {
            let tip = ObjectId::from_hex(r.git(&["rev-parse", &format!("HEAD~{n}")]).trim().as_bytes()).unwrap();
            want(&format!("refs/tags/again{n}"), None, tip, Some(main))
        });
        let got = run(&r, &s, wants.collect());
        assert!(got.iter().all(|c| !c.unknown && c.outside.is_empty()), "{got:?}");
    }

    #[test]
    fn a_folder_that_lists_one_name_twice_is_unknown() {
        use std::io::Write;
        let r = Repo::new("pathgrant-twice");
        r.write("a", "1");
        r.write("b", "2");
        let main = c(&r, "one");
        let blob = |name: &str| ObjectId::from_hex(r.git(&["rev-parse", &format!("main:{name}")]).trim().as_bytes()).unwrap();
        let (one, two) = (blob("a"), blob("b"));
        // `git mktree` won't make one, so it's written as bytes.
        let folder = |entries: &[(&str, ObjectId)]| {
            let mut child = std::process::Command::new("git")
                .args(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"])
                .current_dir(&r.dir)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            for (name, id) in entries {
                stdin.write_all(format!("100644 {name}\0").as_bytes()).unwrap();
                stdin.write_all(id.as_bytes()).unwrap();
            }
            drop(stdin);
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success());
            ObjectId::from_hex(out.stdout.trim_ascii()).unwrap()
        };
        let (sound, twice) = (folder(&[("a", one), ("kept", two)]), folder(&[("a", one), ("kept", one), ("kept", two)]));
        for spec in [spec(&[&["docs/"]]), Spec::parse(r#"{"s":[],"n":["kept"]}"#).unwrap()] {
            let got = run(
                &r,
                &spec,
                vec![
                    want("refs/tags/sound", None, sound, Some(main)),
                    want("refs/tags/twice", None, twice, Some(main)),
                ],
            );
            assert!(!got[0].unknown && got[0].outside.contains(&"kept".to_owned()), "{got:?}");
            assert!(got[1].unknown, "{got:?}");
        }
    }

    /// Many refs of a repository with a wide root take time by its width, not by its square: compared name by
    /// name against the whole folder, these took minutes.
    #[test]
    fn a_wide_folder_is_compared_once_through_for_each_ref() {
        let r = Repo::new("pathgrant-wide");
        for i in 0..3000 {
            r.write(&format!("f{i}"), "1");
        }
        let main = c(&r, "wide");
        r.write("f7", "2");
        let tip = c(&r, "one file");
        for spec in [spec(&[&["docs/"]]), Spec::parse(r#"{"s":[],"n":["f7"]}"#).unwrap()] {
            let began = std::time::Instant::now();
            let wants = (0..300).map(|i| want(&format!("refs/tags/v{i}"), None, tip, Some(main)));
            let got = run(&r, &spec, wants.collect());
            assert!(got.iter().all(|c| c.outside == ["f7"]), "{:?}", got[0]);
            assert!(began.elapsed() < std::time::Duration::from_secs(20), "{:?}", began.elapsed());
        }
        // The budget counts a wide folder for more than one.
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        let mut budget = 100;
        assert!(read_tree(db, walk_root(db, tip).unwrap(), &mut budget, |_| true).is_some());
        assert_eq!(budget, 96);
    }

    #[test]
    fn which_refs() {
        let z = "0".repeat(40);
        let a = "1".repeat(40);
        let head = ObjectId::from_hex(a.as_bytes()).unwrap();
        let cmds = vec![
            ("refs/heads/main".to_owned(), a.clone(), a.clone()),
            ("refs/heads/work".to_owned(), z.clone(), a.clone()),
            ("refs/heads/gone".to_owned(), a.clone(), z.clone()),
            ("refs/for/main".to_owned(), z.clone(), a.clone()),
            ("refs/tags/v1".to_owned(), z.clone(), a.clone()),
        ];
        let w = wants(&cmds, Some(("refs/heads/main", head)));
        let names: Vec<_> = w
            .iter()
            .map(|w| (w.name.as_str(), w.default.is_some()))
            .collect();
        assert_eq!(
            names,
            [
                ("refs/heads/main", false),
                ("refs/heads/work", true),
                ("refs/for/main", true),
                ("refs/tags/v1", true)
            ]
        );
    }

    #[test]
    fn entries_not_to_change_are_refused_and_all_else_passes() {
        let parse = |j: &str| Spec::parse(j);
        let s = parse(r#"{"s":[],"n":[".github/workflows/"]}"#).unwrap();
        assert!(parse(r#"{"s":[],"n":[]}"#).is_err() && parse(r#"{"s":[]}"#).is_err());
        assert!(parse(r#"{"s":[],"n":["/x"]}"#).is_err());
        assert!(s.allows(b"src/a") && s.allows(b".github/dependabot.yml"));
        assert!(!s.allows(b".github/workflows/ci.yml"));
        assert!(s.allows_all_under(b"src") && s.allows_all_under(b".github/workflows-old"));
        assert!(!s.allows_all_under(b".github"));
        assert!(!s.allows_all_under(b".github/workflows"));
        assert!(!s.allows_all_under(b".github/workflows/sub"));
        // Beside scopes, both hold.
        let both = parse(r#"{"s":[[".github/"]],"n":[".github/workflows/"]}"#).unwrap();
        assert!(both.allows(b".github/a") && !both.allows(b"src/a"));
        assert!(!both.allows(b".github/workflows/ci.yml"));

        let r = Repo::new("pathgrant-not");
        r.write("src/a", "1");
        r.write(".github/workflows/ci.yml", "1");
        c(&r, "base");
        r.git(&["checkout", "-q", "-b", "work"]);
        r.write("src/a", "2");
        c(&r, "work");
        // main's own change to a workflow, merged in, isn't this writer's.
        r.git(&["checkout", "-q", "main"]);
        r.write(".github/workflows/ci.yml", "2");
        let main = c(&r, "main's");
        r.git(&["checkout", "-q", "work"]);
        r.git(&["merge", "-q", "--no-edit", "main"]);
        let merged = r.head();
        r.write(".github/workflows/new.yml", "mine");
        let bad = c(&r, "mine");
        let got = run(
            &r,
            &s,
            vec![
                want("refs/heads/work", None, merged, Some(main)),
                want("refs/heads/work", Some(merged), bad, Some(main)),
            ],
        );
        assert!(got[0].outside.is_empty() && !got[0].unknown, "{got:?}");
        assert_eq!(got[1].outside, [".github/workflows/new.yml"]);
    }

    #[test]
    fn what_only_the_merge_base_excuses_is_said_with_the_base() {
        let r = Repo::new("pathgrant-excused");
        r.write("docs/a", "1");
        let root = c(&r, "root");
        // One push of two commits: a workflow, then the workflow gone and the docs changed.
        r.write(".github/workflows/ci.yml", "steal");
        let middle = c(&r, "adds a workflow");
        std::fs::remove_file(r.dir.join(".github/workflows/ci.yml")).unwrap();
        r.write("docs/a", "2");
        let tip = c(&r, "takes it out again");
        let s = spec(&[&["docs/"]]);
        let got = run(
            &r,
            &s,
            vec![
                want("refs/heads/main", Some(root), tip, None),
                want("refs/heads/x", None, middle, Some(tip)),
                want("refs/for/main", None, middle, Some(tip)),
                want("refs/heads/y", None, root, Some(tip)),
            ],
        );
        assert!(
            got[0].outside.is_empty() && got[0].excused.is_none(),
            "{got:?}"
        );
        for g in &got[1..3] {
            assert!(g.outside.is_empty() && !g.unknown, "{got:?}");
            assert_eq!(
                g.excused,
                Some(Excused {
                    base: middle.to_string(),
                    path: ".github/workflows/ci.yml".into()
                })
            );
        }
        assert!(
            got[3].excused.is_none(),
            "the same as the tip outside: {got:?}"
        );
    }

    #[test]
    fn a_tag_is_checked_like_a_branch_through_its_tag_object() {
        let r = Repo::new("pathgrant-tags");
        r.write("docs/a", "1");
        r.write(".github/workflows/ci.yml", "1");
        let old = c(&r, "one");
        r.write(".github/workflows/ci.yml", "2");
        let main = c(&r, "two");
        // A commit no branch has, with a workflow of its own.
        r.git(&["checkout", "-q", "--detach", "main"]);
        r.write(".github/workflows/ci.yml", "mine");
        let bad = c(&r, "mine");
        r.git(&["tag", "-a", "-m", "x", "bad"]);
        r.git(&["tag", "-a", "-m", "x", "good", &old.to_string()]);
        let id =
            |name: &str| ObjectId::from_hex(r.git(&["rev-parse", name]).trim().as_bytes()).unwrap();
        let (bad_tag, good_tag) = (id("bad"), id("good"));
        let (blob, clean, folder) = (id("main:docs/a"), id("main:docs"), id("bad^{tree}"));
        assert_ne!(bad_tag, bad, "an annotated tag is an object of its own");
        let s = spec(&[&["docs/"]]);
        let got = run(
            &r,
            &s,
            vec![
                want("refs/tags/light", None, bad, Some(main)),
                want("refs/tags/bad", None, bad_tag, Some(main)),
                want("refs/tags/good", None, good_tag, Some(main)),
                want("refs/tags/moved", Some(good_tag), bad_tag, Some(main)),
                want("refs/tags/blob", None, blob, Some(main)),
                want("refs/tags/folder", None, folder, Some(main)),
            ],
        );
        for i in [0, 1, 3, 5] {
            assert_eq!(got[i].outside, [".github/workflows/ci.yml"], "{got:?}");
        }
        assert!(
            got[2].outside.is_empty() && !got[2].unknown,
            "a tag on the default branch's history introduces nothing: {got:?}"
        );
        assert!(
            got[4].unknown,
            "a tag of a file, by somebody held to some folders: {got:?}"
        );
        // Somebody who may change everything but workflows: a file or a folder with none in it is fine
        // (git's own junio-gpg-pub, Linux's v2.6.11-tree), and a folder with one isn't.
        let s = Spec::parse(r#"{"s":[],"n":[".github/workflows/"]}"#).unwrap();
        let got = run(
            &r,
            &s,
            vec![
                want("refs/tags/blob", None, blob, None),
                want("refs/tags/clean", None, clean, None),
                want("refs/tags/folder", None, folder, None),
                want("refs/tags/off-a-file", Some(blob), bad, Some(main)),
            ],
        );
        for i in [0, 1] {
            assert!(got[i].outside.is_empty() && !got[i].unknown, "{got:?}");
        }
        for i in [2, 3] {
            assert_eq!(got[i].outside, [".github/workflows/ci.yml"], "{got:?}");
        }
    }
}
