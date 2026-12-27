//! The code stream's reads: `POST /engine/code/<action>`, JSON body `{repo, packs, ...}`.
//!
//! The gateway resolves refs to commit ids and sends the repository's pack list; this module
//! only reads objects (archives also write to R2, through the gateway's /internal/packs routes,
//! never into a response). Actions and their bodies are documented in ARCHITECTURE.md
//! ("Engine: code reads"). Everything whose cost grows with history is capped per request and
//! returns a continuation, so the gateway's one engine call per request stays bounded in time.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Value, json};

use super::api::{self, MAX_TREE, Out};
use super::linediff::Whitespace;
use super::readable::{self, Judge, Readable};
use super::{Cfg, Res, View, by_range, highlight, markdown};

/// Most commits one history request walks before returning a continuation.
const MAX_SCAN: usize = 20_000;
/// Most files a compare or commit returns (GitHub: 300).
pub(crate) const MAX_FILES: usize = 300;
/// Most commits a compare page lists (GitHub: 250).
const MAX_COMPARE_COMMITS: usize = 250;
/// Most commits a compare counts in each direction; past it, counts are lower bounds.
const MAX_COUNT: usize = 100_000;
/// Compare's caps on the walks behind it (merge base, ahead and behind counts).
const COMPARE_TIME: std::time::Duration = std::time::Duration::from_secs(10);
const COMPARE_COMMITS: usize = 300_000;
/// Files larger than this come back without inline content (GitHub's contents API: 1 MB).
pub(crate) const INLINE: u64 = 1 << 20;
/// Largest blob `object` returns (GitHub's git blobs API: 100 MB; past it, 403 `too_large`).
/// The gateway streams the answer through, so this bounds the engine, not the Worker.
pub(crate) const MAX_BLOB: u64 = 100 << 20;
/// Largest file blame reads (GitHub's: 1 MB), sized from the object's header before any walk.
const MAX_BLAME_BYTES: u64 = 1 << 20;
/// An archive's caps, checked from the tree's object headers before it is built: past either,
/// 413 and nothing written. The check stops at the first cap, so its own work is bounded too.
const MAX_ARCHIVE_ENTRIES: usize = 100_000;
const MAX_ARCHIVE_BYTES: u64 = 1 << 30;
/// How long a cached archive's marker is trusted. Must stay under the R2 lifecycle rule that
/// expires `tmp/` (docs/selfhost/deploy.md: 1 day); the gateway rebuilds (`force`) if the object is gone.
const ARCHIVE_TTL: std::time::Duration = std::time::Duration::from_secs(12 * 3600);

/// Repository names: `name`, or `owner/name` once namespaces land.
pub fn valid_repo(name: &str) -> bool {
    let mut parts = name.split('/');
    let (a, b, rest) = (parts.next(), parts.next(), parts.next());
    rest.is_none() && a.is_some_and(super::valid_repo) && b.is_none_or(super::valid_repo)
}

/// A code read this slow is a line in the log: a read whose packs were all here said nothing, however long it
/// took (githost#796, a commit's page of 20 s).
const SLOW: std::time::Duration = std::time::Duration::from_secs(1);

pub fn handle(cfg: &Cfg, action: &str, body: &[u8], max_objects: Option<u64>) -> Out {
    // Whether the view was the visible packs alone, with hidden ones left out (`lazy`).
    let narrowed = std::cell::Cell::new(false);
    // For a slow read's line: whose it is, how long having its packs took, and how often it ran.
    let on_processor = super::pace::thread_time();
    let (asked, slow_repo) = (std::time::Instant::now(), std::cell::RefCell::new(String::new()));
    let (having, runs) = (std::cell::Cell::new(std::time::Duration::ZERO), std::cell::Cell::new(0));
    let run = |whole: bool| -> Res<Out> {
        runs.set(runs.get() + 1);
        NO_BASE.set(false);
        let o: Value = serde_json::from_slice(body)?;
        let repo = o.get("repo").and_then(Value::as_str).unwrap_or("");
        if !valid_repo(repo) {
            return Ok(Out::Json(400, json!({"error": "invalid repo"})));
        }
        let packs: Vec<String> = match o.get("packs") {
            None | Some(Value::Null) => vec![],
            Some(v) => serde_json::from_value(v.clone())?,
        };
        let lazy: Vec<String> = match o.get("lazy") {
            None | Some(Value::Null) => vec![],
            Some(v) => serde_json::from_value(v.clone())?,
        };
        repo.clone_into(&mut slow_repo.borrow_mut());
        let view_of = || {
            let t = std::time::Instant::now();
            let view = view_for(cfg, repo, action, &o, &packs, &lazy, whole, &narrowed);
            having.set(having.get() + t.elapsed());
            view
        };
        // Whether a pack the read would fill isn't here: any, for a read by prefix (`view_for`), else a visible one.
        let cold = |every: bool| !packs.iter().filter(|k| every || !lazy.contains(k)).all(|k| super::cached(cfg, repo, k));
        // Markdown text → sanitized HTML (release notes). The repository is read only to resolve
        // `shas` (commit id prefixes the caller found in the text, for autolinks).
        if action == "markdown" {
            let commits = if !o.get("shas").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
                serde_json::Map::new()
            } else if cold(true)
                && let Some(Out::Json(200, Value::Object(found))) = by_range::read(cfg, repo, action, &o, &packs)?
            {
                found
            } else {
                let view = view_of()?;
                let g = api::open(view.dir())?;
                // A commit no read by id may be given links nowhere, as one that isn't stored.
                let judge = match Readable::of(&o)? {
                    Some(r) => Some(Judge::of(cfg, repo, &view, &r)?),
                    None => None,
                };
                sha_commits(
                    &o,
                    |prefixes| prefixes.iter().map(|p| stored_ids(&g, *p)).collect(),
                    |id| Ok(g.try_find_header(*id)?.map(|h| h.kind())),
                    |id| Ok(judge.as_ref().map_or(Ok(true), |j| j.holds(id))?),
                )?
            };
            // A conversation's references (`refs`: the repository, its issues and the accounts the
            // caller looked up) are linked in the renderer, with the commit ids resolved here.
            let refs = match o.get("refs") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let mut r: markdown::Refs = serde_json::from_value(v.clone()).map_err(|e| format!("refs: {e}"))?;
                    r.commits = commits.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
                    Some(r)
                }
            };
            let mut out = markdown_docs(&o, refs.as_ref());
            if !commits.is_empty() {
                out["commits"] = Value::Object(commits);
            }
            return Ok(Out::Json(200, out));
        }
        // A file at a commit on a cold cache: its few objects read by range, nothing filled
        // (by_range.rs). Every other read, and what that one leaves, fills. Cold is the visible
        // packs not all here (the lazy ones are never filled for a read that doesn't need them);
        // by range it reads every pack, lazy ones too, since a hidden one costs a few gets there.
        if by_range::ACTIONS.contains(&action)
            && cold(action == PREFIX)
            && let Some(out) = by_range::read(cfg, repo, action, &o, &packs)?
        {
            return Ok(out);
        }
        if action == PREFIX {
            let view = view_of()?;
            return commits_by_prefix(cfg, repo, &view, &o);
        }
        let view = view_of()?;
        // An id the caller named that nothing here reaches is answered as one never pushed
        // (readable.rs), before any action reads it.
        if let Some(r) = Readable::of(&o)?
            && let Some(id) = Judge::of(cfg, repo, &view, &r)?.refused(&r.ids)?
        {
            let says = r.says(ObjectId::from_hex(id.as_bytes()).ok().and_then(|id| view.holder(&id)));
            // A save's base that's the page's own text, in its branch's history, is the saver's to read
            // whichever pack holds it (merge3.rs `in_history`).
            if action != "merge3" || r.ids.len() != 1 || !super::merge3::in_history(&api::open(view.dir())?, &o)? {
                eprintln!("code {repo} {action}: {id} refused, {says}");
                return Ok(Out::Json(404, json!({"error": readable::absent(id)})));
            }
            eprintln!("code {repo} {action}: {id} read from its page's history, {says}");
        }
        let g = api::open(view.dir())?;
        let o = &o;
        if let Some(out) = at_another_kind(&g, action, o) {
            return Ok(out);
        }
        Ok(match action {
            "tree" => api::tree(&g, o)?,
            "blob" => api::blob(&g, o)?,
            "diff" => api::diff(cfg, &g, o)?,
            "commits" => Out::Json(200, api::commits(&g, o)?),
            "log" => match o.get("path").and_then(Value::as_str) {
                Some(_) => Out::Json(200, history(&g, o)?),
                None if o.get("cursor").is_some() => Out::Json(200, history(&g, o)?),
                None => api::log(&g, o)?,
            },
            "history" => Out::Json(200, history(&g, o)?),
            // The Code page's file list: each row's last commit, in one bounded walk.
            "tree-commits" => tree_commits(&g, o)?,
            "commit" => commit(cfg, &g, o)?,
            "contents" => contents(&g, o)?,
            // Several files at one commit in one call (a board column's rename reads its issues).
            "blobs" => blobs(&g, o)?,
            "object" => object(&g, o)?,
            "blame" => blame(cfg, repo, &g, o)?,
            "compare" => compare(cfg, &g, o)?,
            "archive" => archive(cfg, repo, &g, o)?,
            // A pull request as text (GET /pulls/:n as diff or patch), under the caps Repo's params fix.
            "rawdiff" => super::rawdiff::rawdiff(&g, o)?,
            // code-lead's syntax highlighting (highlight.rs; cached by blob).
            "highlight" => api::highlight(cfg, &g, o)?,
            "readme" => readme(&g, o)?,
            "branches" => Out::Json(200, branches(&g, o)?),
            // `.githost/config` at a commit, parsed (config.rs): a session's start reads its settings.
            "config" => Out::Json(200, config(&g, o)?),
            // CI's dispatch: a commit's workflow files, read here so the runner fetches nothing
            // for a push without any (LANDING #107).
            "workflows" => Out::Json(200, workflows(&g, o)?),
            // Repo's reads and its merge, which the gateway sent to /repos/:r/ (api.rs) and the port
            // sends here, as every other code action (EngineDomain's /code).
            "tags" => Out::Json(200, super::tags::tags(&g, o)?),
            "dirs" => super::mirror::dirs(&g, o)?,
            // A new line comment's diff hunk, stored with it (Repo's pulls aspect).
            "hunks" => api::hunks(&g, o)?,
            // Where a pull request's line comments are in its head now (lines.rs; githost#849).
            "lines" => super::lines::action(&g, o)?,
            // Repo's own writes (commits, a fork's sync) judged by the repository's push hooks.
            "push-hooks" => api::push_hooks(&g, o)?,
            "mergeability" => api::mergeability(g, o, max_objects)?,
            // The overlap index's measure, a page of branches at a time (overlap.rs held_pairs; githost#95).
            "overlap-paths" => Out::Json(200, super::overlap::held_pairs(&g, o)?),
            // A base branch's move, for its open pull requests (overlap.rs base_moved).
            "base-moved" => Out::Json(200, super::overlap::base_moved(&g, o)?),
            // Whether a stack's pull requests bring to their new base what they did to the old (merge.rs; githost#344).
            "same-change" => Out::Json(200, super::merge::same_changes(&g, o)?),
            // The actions that write (a merge, and git's objects made one at a time): only with the `write` EngineDomain passes on a push grant
            // (and on no read), and a key under it.
            "merge" | "make" => {
                let write = o.get("write").and_then(Value::as_str);
                let key = o.get("key").and_then(Value::as_str);
                if write != Some(repo) || !key.is_some_and(|k| super::valid_key(k, repo)) {
                    Out::Json(403, json!({"error": format!("a {action} writes only under a grant's own repository")}))
                } else if action == "make" {
                    // The packs a reader mayn't be given (make.rs): a view of the others fences them out.
                    let unreadable: Vec<String> = match o.get("unreadable") {
                        None | Some(Value::Null) => vec![],
                        Some(v) => serde_json::from_value(v.clone())?,
                    };
                    // In a fork, packs borrowed from a repository its writer can't read: fenced out too,
                    // but for what the fork's last scan reached (`reach`), its own history.
                    let lent: Vec<String> = match o.get("lent") {
                        None | Some(Value::Null) => vec![],
                        Some(v) => serde_json::from_value(v.clone())?,
                    };
                    let view_without = |out: &dyn Fn(&String) -> bool| -> Res<View> {
                        let others: Vec<String> = packs.iter().filter(|k| !out(k)).cloned().collect();
                        View::of(cfg, repo, &others)
                    };
                    let fenced = if unreadable.is_empty() && lent.is_empty() {
                        None
                    } else {
                        Some(view_without(&|k| unreadable.contains(k) || lent.contains(k))?)
                    };
                    let fence = fenced.as_ref().map(|v| api::open(v.dir())).transpose()?;
                    let reach = match o.get("reach").and_then(Value::as_str) {
                        Some(k) if !lent.is_empty() => Some(k.to_owned()),
                        _ => None,
                    };
                    let wider = match (&reach, &fenced) {
                        (Some(_), Some(_)) => Some(view_without(&|k| unreadable.contains(k))?),
                        _ => None,
                    };
                    let judge = match (&reach, &fenced) {
                        (Some(k), Some(v)) => Some(Judge::of(cfg, repo, v, &Readable {
                                reach: Some(k.clone()),
                                reach_sha256: o.get("reachSha256").and_then(Value::as_str).map(str::to_owned),
                                fresh: Vec::new(),
                                ids: Vec::new(),
                            })?),
                        _ => None,
                    };
                    let wide = wider.as_ref().map(|v| api::open(v.dir())).transpose()?;
                    let lent_reach = match (&wide, &judge) {
                        (Some(w), Some(j)) => Some((w, j)),
                        _ => None,
                    };
                    api::refused_for_tokens(super::make::make(cfg, repo, &g, fence.as_ref(), lent_reach, o))?
                } else {
                    api::refused_for_tokens(api::merge(cfg, repo, g, o, max_objects))?
                }
            }
            // What a ref may be pointed at over the API (make.rs).
            "reach" => super::make::reach(&g, o)?,
            // The wiki's merge on save: one page's three-way text merge, by its blobs' ids (merge3.rs).
            "merge3" => super::merge3::action(&g, o)?,
            _ => Out::Json(404, json!({"error": "unknown action"})),
        })
    };
    MISSED.set(false);
    let first = run(false);
    let missed = MISSED.replace(false);
    let out = match first {
        // The backstop: by the hidden packs' rule (nothing visible depends on one) this never runs.
        // If it does, it's a bug to hear about, and the reader still gets an answer.
        Err(e) if narrowed.get() && !e.is::<readable::SetChanged>() && !e.is::<super::evict::TooLarge>() => {
            eprintln!("code {action}: failed on the visible packs alone ({e}); BUG: run again with the hidden ones");
            run(true)
        }
        // A walk that read a miss as an answer (`missed`) answered over too few packs just the same.
        Ok(_) if narrowed.get() && missed => {
            eprintln!("code {action}: a walk missed an object in the visible packs alone: run again with the hidden ones");
            run(true)
        }
        r => r,
    };
    // Over every pack it reads, a merge base still not known is a failure, tried again by the next
    // read: "no common ancestor" would be a wrong answer, and kept (code-cache.ts).
    let out = out.and_then(|o| if NO_BASE.replace(false) { Err("a commit the merge base's walk needs couldn't be read".into()) } else { Ok(o) });
    if asked.elapsed() >= SLOW {
        eprintln!("code {action} {}: slow, {:?} in all, {:?} of it having its packs, {:?} on the processor, run {} times", slow_repo.borrow(), asked.elapsed(), having.get(), super::pace::thread_time().saturating_sub(on_processor), runs.get());
        super::pace::beside_slow();
    }
    match out {
        Ok(o) => o,
        Err(e) => {
            if let Some(changed) = e.downcast_ref::<readable::SetChanged>() {
                return Out::ReachChanged(changed.clone());
            }
            eprintln!("code {action}: failed: {e}");
            api::failed(&*e)
        }
    }
}

thread_local! {
    /// Set when a read on this thread took a failed object read for an answer (a commit walk's
    /// error as "no merge base"), so `handle` runs a narrowed read again over every pack.
    static MISSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Set when that read was a merge base's walk: `handle` fails the read if the last run set it.
    /// Other misses may be meant (make.rs looks from a view that leaves packs out).
    static NO_BASE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `r`'s value, or None for an error, noted as a miss (MISSED) where an error can't be passed on.
pub(crate) fn or_missed<T, E: std::fmt::Display>(what: &str, r: Result<T, E>) -> Option<T> {
    r.inspect_err(|e| {
        eprintln!("{what}: {e}");
        MISSED.set(true);
    })
    .ok()
}

/// `read`'s answer, or None when it went on without something it couldn't read (`or_missed`): then what it noted of a
/// merge base goes with it.
pub(crate) fn unmissed<T>(read: impl FnOnce() -> Res<T>) -> Res<Option<T>> {
    let (before, no_base) = (MISSED.replace(false), NO_BASE.get());
    let out = read();
    let missed = MISSED.replace(before);
    if missed || out.is_err() {
        NO_BASE.set(no_base);
    }
    out.map(|out| (!missed).then_some(out))
}

/// The view a code read runs on. `lazy` are the listed packs set apart as hidden (repo's
/// `packsFor`): they hold only what no visible root reaches, and nothing visible ever comes to
/// depend on one unmarked. So a read whose named objects are all in the other packs reads only
/// those, and a cold engine never fills a hidden pack for it. A read that names an object they
/// lack, or names objects by prefix (markdown's commit links: a prefix unique among the visible
/// packs may not be among all), gets every pack, as do `whole` (the backstop) and every read when
/// nothing is lazy. `narrowed` says the view left the lazy packs out.
#[allow(clippy::too_many_arguments)]
fn view_for(cfg: &Cfg, repo: &str, action: &str, o: &Value, packs: &[String], lazy: &[String], whole: bool, narrowed: &std::cell::Cell<bool>) -> Res<View> {
    narrowed.set(false);
    if lazy.is_empty() {
        return View::of(cfg, repo, packs);
    }
    // `lazy` is a subset of `packs` (EngineDomain refuses one that isn't): `packs` is every pack.
    let all = || View::of(cfg, repo, packs);
    let prefixes = action == PREFIX || (action == "markdown" && o.get("shas").and_then(Value::as_array).is_some_and(|a| !a.is_empty()));
    if whole || prefixes {
        return all();
    }
    let visible: Vec<String> = packs.iter().filter(|k| !lazy.contains(k)).cloned().collect();
    let view = View::of(cfg, repo, &visible)?;
    let g = api::open(view.dir())?;
    let mut ids = Vec::new();
    named_ids(o, &mut ids);
    if let Some(id) = ids.iter().find(|id| !g.has_object(**id)) {
        eprintln!("code {repo} {action}: named {id}, not in the visible packs: {} hidden filled", lazy.len());
        drop(g);
        drop(view);
        return all();
    }
    narrowed.set(true);
    Ok(view)
}

/// The action that finds commits by an abbreviated id: Repo's, for a commit named by one that no
/// ref's tip has (code-ops.ts resolveRef), a page's `/commit/<short id>`.
pub(crate) const PREFIX: &str = "prefix";
/// Most commits a prefix answers: past one it's ambiguous, and these are the candidates git names.
const PREFIX_MAX: usize = 10;
/// Most prefixes one `prefix` call looks up (a compare names two).
const PREFIXES_MAX: usize = 10;
/// Most objects sharing a prefix whose kind is read, to tell its commits: past it, the prefix is
/// ambiguous and nothing is read.
const PREFIX_HEADERS: usize = 64;

/// For each of `prefixes` (7 to 39 hex digits, at most PREFIXES_MAX), the commits stored here that
/// start with it and that a read by id may be given (readable.rs: one nothing here reaches is as if
/// never pushed): `{commits: {prefix: [id, …]}}`. The filled packs' answer; a cold engine's is
/// by_range.rs `prefix`, from the indexes and a few ranged header reads.
fn commits_by_prefix(cfg: &Cfg, repo: &str, view: &View, o: &Value) -> Res<Out> {
    let g = api::open(view.dir())?;
    let judge = match Readable::of(o)? {
        Some(r) => Some(Judge::of(cfg, repo, view, &r)?),
        None => None,
    };
    prefix_answer(
        o,
        |prefix| stored_ids(&g, prefix),
        |id| Ok(g.try_find_header(*id)?.map(|h| h.kind())),
        |id| Ok(judge.as_ref().map_or(Ok(true), |j| j.holds(id))?),
    )
}

/// Every stored id that starts with `prefix`, in a view of filled packs.
fn stored_ids(g: &gix::Repository, prefix: gix::hash::Prefix) -> Res<Vec<ObjectId>> {
    let mut found = HashSet::new();
    g.objects.lookup_prefix(prefix, Some(&mut found)).map_err(|e| format!("prefix: {e}"))?;
    Ok(found.into_iter().collect())
}

/// The commit each of a text's `shas` names (commit ids or their prefixes, 7 to 40 hex digits, at most MAX_SHAS), or
/// null: none, more than one, or one that may not be read by its id. Wherever the objects are read, as `prefix_answer`;
/// `candidates` is asked for all the prefixes at once.
pub(crate) fn sha_commits(
    o: &Value,
    candidates: impl FnOnce(&[gix::hash::Prefix]) -> Res<Vec<Vec<ObjectId>>>,
    kind: impl Fn(&ObjectId) -> Res<Option<gix::object::Kind>>,
    readable: impl Fn(&ObjectId) -> Res<bool>,
) -> Res<serde_json::Map<String, Value>> {
    let asked: Vec<&str> = o.get("shas").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).take(MAX_SHAS).collect();
    let mut commits: serde_json::Map<String, Value> = asked.iter().map(|s| ((*s).to_owned(), Value::Null)).collect();
    let named: Vec<(&str, gix::hash::Prefix)> = asked
        .into_iter()
        .filter(|s| (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(|s| Ok((s, gix::hash::Prefix::from_hex(&s.to_ascii_lowercase()).map_err(|e| format!("prefix: {e}"))?)))
        .collect::<Res<_>>()?;
    let found = candidates(&named.iter().map(|(_, p)| *p).collect::<Vec<_>>())?;
    for ((s, _), ids) in named.iter().zip(found) {
        if let Some([one]) = commits_among(ids, &kind, &readable)?.as_deref() {
            commits.insert((*s).to_owned(), Value::String(one.clone()));
        }
    }
    Ok(commits)
}

/// The `prefix` action's answer, wherever the objects are read: `candidates` lists the ids that
/// start with a prefix (every one, in any order), `kind` reads
/// one's kind (an error fails the answer: a candidate left out could make an ambiguous prefix look
/// unique), and `readable` says whether it may be read by its id. 400 for prefixes that aren't.
pub(crate) fn prefix_answer(
    o: &Value,
    candidates: impl Fn(gix::hash::Prefix) -> Res<Vec<ObjectId>>,
    kind: impl Fn(&ObjectId) -> Res<Option<gix::object::Kind>>,
    readable: impl Fn(&ObjectId) -> Res<bool>,
) -> Res<Out> {
    let asked: Vec<&str> = o.get("prefixes").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
    if asked.is_empty() || asked.len() > PREFIXES_MAX {
        return Ok(Out::Json(400, json!({"error": format!("prefixes must name 1 to {PREFIXES_MAX} ids")})));
    }
    if let Some(bad) = asked.iter().find(|p| !(7..=39).contains(&p.len()) || !p.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Ok(Out::Json(400, json!({"error": format!("{bad}: a prefix is 7 to 39 hex digits")})));
    }
    let mut commits = serde_json::Map::new();
    for p in asked {
        let prefix = gix::hash::Prefix::from_hex(&p.to_ascii_lowercase()).map_err(|e| format!("prefix: {e}"))?;
        let ids = candidates(prefix)?;
        let stored = ids.len();
        let found = commits_among(ids, &kind, &readable)?;
        if found.as_ref().is_some_and(Vec::is_empty) {
            eprintln!("code prefix: no commit for {p}: {stored} stored objects start with it, {} may be read by id", candidates(prefix)?.iter().filter(|id| matches!(readable(id), Ok(true))).count());
        }
        commits.insert(p.to_string(), json!(found));
    }
    Ok(Out::Json(200, json!({ "commits": commits })))
}

/// Of the ids that share a prefix, the commits `readable` keeps, sorted, at most PREFIX_MAX: one is
/// the commit, two or more are ambiguous, as git has it. Other objects that share the prefix don't
/// count, as git's commit-ish lookup doesn't count them. Objects ground onto one prefix are cheap
/// to push, so no more than PREFIX_HEADERS have their kind read: None when more share it, since one
/// commit among those read could look unique. Only the ids `readable` keeps count, so neither answer
/// says anything of the others.
fn commits_among(mut ids: Vec<ObjectId>, kind: impl Fn(&ObjectId) -> Res<Option<gix::object::Kind>>, readable: impl Fn(&ObjectId) -> Res<bool>) -> Res<Option<Vec<String>>> {
    ids.sort();
    ids.dedup();
    // Readable first: it's a lookup, a kind may be gets.
    let mut kept = Vec::new();
    for id in ids {
        if readable(&id)? {
            kept.push(id);
        }
        if kept.len() > PREFIX_HEADERS {
            return Ok(None);
        }
    }
    let mut commits = Vec::new();
    for id in kept {
        if kind(&id)? == Some(gix::object::Kind::Commit) {
            commits.push(id.to_string());
        }
    }
    commits.truncate(PREFIX_MAX);
    Ok(Some(commits))
}

/// Every full object id a code body names, outside the fields that aren't the read's (its packs,
/// grants and write key). Actions take ids whole (`ObjectId::from_hex`), never by prefix.
fn named_ids(o: &Value, out: &mut Vec<ObjectId>) {
    const NOT_READ: [&str; 10] = ["packs", "lazy", "unreadable", "lent", "reach", "reachSha256", "egress_grants", "write", "key", "repo"];
    match o {
        Value::String(s) if s.len() == 40 => {
            if let Ok(id) = ObjectId::from_hex(s.as_bytes()) {
                out.push(id);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| named_ids(v, out)),
        Value::Object(m) => m.iter().filter(|(k, _)| !NOT_READ.contains(&k.as_str())).for_each(|(_, v)| named_ids(v, out)),
        _ => {}
    }
}

/// The reads whose `commit` names the commit they read at.
const READS_AT_COMMIT: [&str; 11] = ["tree", "blob", "contents", "highlight", "readme", "blame", "archive", "tree-commits", "history", "log", "commit"];

/// A read at a commit the caller named by an id that's some other object here (a ref given as a
/// blob's, a tree's or a tag's id) is answered 404, as an id not here, never as the repository's
/// fault (500). None of these reads peels a tag (find_commit doesn't), so a tag's id failed them
/// already; `workflows`, which peels, isn't one of them. One header lookup; None when the read
/// goes on.
fn at_another_kind(g: &gix::Repository, action: &str, o: &Value) -> Option<Out> {
    if !READS_AT_COMMIT.contains(&action) {
        return None;
    }
    let id = ObjectId::from_hex(o.get("commit")?.as_str()?.as_bytes()).ok()?;
    let kind = g.find_header(id).ok()?.kind();
    // In the words of an id not here (Repo's code-missing.ts absent): naming the kind would say an
    // object with that id is stored, which a read by id must never tell (readable.rs).
    (kind != gix::object::Kind::Commit).then(|| {
        Out::Json(404, json!({"error": format!("no object {id} in this repository: it was never pushed here, or it's gone")}))
    })
}

/// Most branches one `branches` call reads (each one commit header); more are left out.
const MAX_BRANCHES: usize = 100_000;
/// Ahead/behind stop counting here (per side, per branch): a page of 100 branches walks at most
/// 2 × 100 × this many commits.
const MAX_BRANCH_COUNT: usize = 1_000;

/// `{base: oid|null, default: name|null, tips: [[name, oid]], page?, perPage?}` → `{total,
/// branches: [{name, oid, author, committedAt, ahead, behind, countsCapped, aheadCapped, behindCapped}]}`: the default
/// branch first, then the most recently committed, one page (≤ 100), with ahead/behind against
/// `base` (null without one) counted to MAX_BRANCH_COUNT.
fn branches(g: &gix::Repository, o: &Value) -> Res<Value> {
    let base = match o.get("base").and_then(Value::as_str) {
        Some(b) => Some(ObjectId::from_hex(b.as_bytes()).map_err(|e| format!("base: {e}"))?),
        None => None,
    };
    let default = o.get("default").and_then(Value::as_str);
    let per_page = u64_of(o, "perPage").unwrap_or(30).clamp(1, 100) as usize;
    let page = u64_of(o, "page").unwrap_or(1).max(1) as usize;
    let mut tips = Vec::new();
    for t in o.get("tips").and_then(Value::as_array).into_iter().flatten().take(MAX_BRANCHES) {
        let (Some(name), Some(oid)) = (t.get(0).and_then(Value::as_str), t.get(1).and_then(Value::as_str)) else { continue };
        let Ok(id) = ObjectId::from_hex(oid.as_bytes()) else { continue };
        let Ok(c) = g.find_commit(id) else { continue };
        tips.push((name.to_string(), id, commit_time(&c)));
    }
    // A tie in time (tags made together, say) goes to the higher version: v1.10.0, v1.9.0, v0.9.0.
    tips.sort_by(|a, b| (Some(b.0.as_str()) == default).cmp(&(Some(a.0.as_str()) == default)).then(b.2.cmp(&a.2)).then(natural(&b.0, &a.0)));
    let count = |from: ObjectId, hide: ObjectId| -> Res<(usize, bool)> {
        let mut n = 0;
        for info in g.rev_walk([from]).with_hidden([hide]).all()? {
            info?;
            if n >= MAX_BRANCH_COUNT {
                return Ok((n, true));
            }
            n += 1;
        }
        Ok((n, false))
    };
    let mut out = Vec::new();
    for (name, id, at) in tips.iter().skip((page - 1) * per_page).take(per_page) {
        let c = g.find_commit(*id)?;
        let d = c.decode()?;
        let (ahead, behind, ac, bc) = match base {
            Some(b) if b != *id => {
                let (a, ac) = count(*id, b)?;
                let (be, bc) = count(b, *id)?;
                (json!(a), json!(be), ac, bc)
            }
            Some(_) => (json!(0), json!(0), false, false),
            None => (Value::Null, Value::Null, false, false),
        };
        out.push(json!({"name": name, "oid": id.to_string(), "author": api::sig(d.author()?), "committedAt": at * 1000,
            "ahead": ahead, "behind": behind, "countsCapped": ac || bc, "aheadCapped": ac, "behindCapped": bc}));
    }
    Ok(json!({"total": tips.len(), "page": page, "perPage": per_page, "branches": out}))
}

/// Names compared as a person reads versions: runs of digits by their value ("v1.10" after "v1.9"),
/// the rest byte by byte.
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (mut x, mut y) = (a.as_bytes(), b.as_bytes());
    loop {
        match (x.first(), y.first()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(p), Some(q)) if p.is_ascii_digit() && q.is_ascii_digit() => {
                let i = x.iter().take_while(|c| c.is_ascii_digit()).count();
                let j = y.iter().take_while(|c| c.is_ascii_digit()).count();
                let (m, n) = (&x[..i], &y[..j]);
                // Leading zeros don't count toward the value; a longer run of digits is the larger.
                let (m2, n2) = (trim_zeros(m), trim_zeros(n));
                let by = m2.len().cmp(&n2.len()).then_with(|| m2.cmp(n2)).then_with(|| i.cmp(&j));
                if by != Ordering::Equal {
                    return by;
                }
                x = &x[i..];
                y = &y[j..];
            }
            (Some(p), Some(q)) => {
                if p != q {
                    return p.cmp(q);
                }
                x = &x[1..];
                y = &y[1..];
            }
        }
    }
}

fn trim_zeros(d: &[u8]) -> &[u8] {
    let k = d.iter().take_while(|c| **c == b'0').count();
    &d[k.min(d.len().saturating_sub(1))..]
}

fn u64_of(o: &Value, key: &str) -> Option<u64> {
    o.get(key).and_then(Value::as_u64)
}

fn commit_time(c: &gix::Commit<'_>) -> i64 {
    c.time().map(|t| t.seconds).unwrap_or(0)
}

/// Whether `email` is the address `asked`, whose first `*`, if it has one, stands for anything.
fn address_is(asked: &str, email: &str) -> bool {
    match asked.split_once('*') {
        None => asked == email,
        Some((from, to)) => email.len() >= from.len() + to.len() && email.starts_with(from) && email.ends_with(to),
    }
}

type EntryId = Option<(ObjectId, u16)>;

/// The entry at `path` in a commit's tree: (object, mode), or None if absent.
fn entry_at(commit: &gix::Commit<'_>, path: &str) -> Res<EntryId> {
    let tree = commit.tree()?;
    Ok(tree.lookup_entry_by_path(path)?.map(|e| (e.object_id(), e.mode().value())))
}

/// History, optionally limited to a path, newest first by commit time.
///
/// `{start: [oid], hide?: [oid], path?, limit?, skip?, cursor?, maxScan?}` → `{commits, next, scanned}`.
/// With `hide`, only commits those don't reach: what moving a branch from one to the other brought.
/// More of them than `maxScan` answers none, with `next` "" (no cursor goes on from it).
/// With a path, a commit is listed if the path's entry differs from every parent's; when it
/// matches some parent's (TREESAME), only that parent is followed (git's default history
/// simplification). At most `maxScan` commits are walked per request; `next` is an opaque
/// cursor (the walk's frontier) to pass back as `cursor`, or null at the end of history.
/// `since` and `until` (ms) keep the commits made between them, both ends in, and `authors` and `committers`
/// those by one of these addresses, in lowercase, where a `*` stands for anything. The walk goes on past the
/// ones left out, so a page holds fewer than `limit` only at the end of history, at `since` or at `maxScan`.
fn history(g: &gix::Repository, o: &Value) -> Res<Value> {
    let path = api::clean_path(o);
    let limit = u64_of(o, "limit").unwrap_or(30).clamp(1, 1000) as usize;
    let mut skip = u64_of(o, "skip").unwrap_or(0) as usize;
    let max_scan = u64_of(o, "maxScan").unwrap_or(MAX_SCAN as u64).clamp(1, MAX_SCAN as u64) as usize;
    let since = o.get("since").and_then(Value::as_i64).unwrap_or(i64::MIN);
    let until = o.get("until").and_then(Value::as_i64).unwrap_or(i64::MAX);
    let addresses = |k: &str| -> Option<Vec<&str>> { Some(o.get(k)?.as_array()?.iter().filter_map(Value::as_str).collect()) };
    let (authors, committers) = (addresses("authors"), addresses("committers"));
    // Nobody it could be by, so nothing to walk for.
    if [&authors, &committers].iter().any(|a| a.as_ref().is_some_and(Vec::is_empty)) {
        return Ok(json!({"commits": [], "next": null, "scanned": 0, "skipped": 0}));
    }
    let by = |asked: &Option<Vec<&str>>, who: Option<String>| {
        asked.as_ref().is_none_or(|all| who.is_some_and(|w| all.iter().any(|a| address_is(a, &w))))
    };
    let start = match o.get("cursor").and_then(Value::as_str) {
        Some(c) if !c.is_empty() => c
            .split(',')
            .map(|x| ObjectId::from_hex(x.as_bytes()).map_err(Into::into))
            .collect::<Res<Vec<_>>>()?,
        Some(_) => return Ok(json!({"commits": [], "next": null, "scanned": 0})),
        None => api::oids(o, "start")?,
    };
    // `hide`: only commits these don't reach, so a landing's own (old..new).
    let inside: Option<HashSet<ObjectId>> = match o.get("hide") {
        None | Some(Value::Null) => None,
        Some(_) => {
            let mut s = HashSet::new();
            for info in g.rev_walk(start.iter().copied()).with_hidden(api::oids(o, "hide")?).all()? {
                if s.len() >= max_scan {
                    return Ok(json!({"commits": [], "next": "", "scanned": s.len(), "skipped": skip}));
                }
                s.insert(info?.id);
            }
            Some(s)
        }
    };
    let walks = |id: &ObjectId| inside.as_ref().is_none_or(|s| s.contains(id));
    // Newest first; equal times leave in the order they were queued (git's commit_list_insert_by_date).
    let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
    let mut seq = 0u64;
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut entries: HashMap<ObjectId, EntryId> = HashMap::new();
    for id in start {
        if walks(&id) && seen.insert(id) {
            let c = g.find_commit(id)?;
            queue.push((commit_time(&c), Reverse(seq), id));
            seq += 1;
        }
    }
    let mut out = Vec::new();
    let mut scanned = 0;
    while out.len() < limit && scanned < max_scan {
        let Some((at, _, id)) = queue.pop() else { break };
        let at = at.saturating_mul(1000);
        // The rest are older still.
        if at < since {
            queue.clear();
            break;
        }
        scanned += 1;
        let c = g.find_commit(id)?;
        let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
        let mut follow = parents.clone();
        let include = if path.is_empty() {
            true
        } else {
            let mine = match entries.remove(&id) {
                Some(e) => e,
                None => entry_at(&c, &path)?,
            };
            if parents.is_empty() {
                mine.is_some()
            } else {
                let mut same = None;
                for p in &parents {
                    let e = match entries.get(p) {
                        Some(e) => *e,
                        None => {
                            let e = entry_at(&g.find_commit(*p)?, &path)?;
                            entries.insert(*p, e);
                            e
                        }
                    };
                    if e == mine {
                        same = Some(*p);
                        break;
                    }
                }
                match same {
                    Some(p) => {
                        follow = vec![p];
                        false
                    }
                    None => true,
                }
            }
        };
        for p in follow {
            if walks(&p) && seen.insert(p) {
                let pc = g.find_commit(p)?;
                queue.push((commit_time(&pc), Reverse(seq), p));
                seq += 1;
            }
        }
        let email = |s: Result<gix::actor::SignatureRef<'_>, _>| s.ok().map(|s| s.email.to_str_lossy().trim().to_lowercase());
        if include && at <= until && by(&authors, email(c.author())) && by(&committers, email(c.committer())) {
            if skip > 0 {
                skip -= 1;
            } else {
                out.push(api::commit_json(&c)?);
            }
        }
    }
    let next = if queue.peek().is_none_or(|(at, _, _)| at.saturating_mul(1000) < since) {
        Value::Null
    } else {
        let mut f: Vec<_> = queue.into_iter().collect();
        f.sort_by(|a, b| b.cmp(a));
        Value::String(f.iter().map(|(_, _, id)| id.to_string()).collect::<Vec<_>>().join(","))
    };
    Ok(json!({"commits": out, "next": next, "scanned": scanned, "skipped": skip}))
}

/// Most commits one tree-commits walk reads.
const TREE_COMMITS_SCAN: usize = 5_000;
/// Most rows one tree-commits answers for (a directory listing's page).
const TREE_COMMITS_NAMES: usize = 1_000;
/// Directory listings kept while walking, by tree id; past it the cache starts over.
const TREE_COMMITS_CACHE: usize = 512;

/// The Code page's file list: for each entry of the directory at `path` in `commit`, the last
/// commit that changed it, in one walk.
///
/// `{commit, path?, names?, maxScan?}` → `{entries: {name: oid}, commits: {oid: commit}, complete,
/// scanned, before}`. `names` limits the rows (a page of a long listing); without it, the first
/// TREE_COMMITS_NAMES entries. Each name follows git's default history simplification for its own
/// path (`git log -1 -- <dir>/<name>`): at a commit where its entry matches a parent's, only that
/// parent is followed, and a commit is its answer when the entry differs from every parent's. A
/// commit whose directory matches a parent's whole is passed over without reading its entries.
/// The walk reads commits newest first and stops at `maxScan` (at most TREE_COMMITS_SCAN): then
/// `complete` is false, the names it didn't reach are absent from `entries`, and `before` is the
/// newest commit time (ms) left unread, so each missing row's last change is older than it.
fn tree_commits(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let max_scan = u64_of(o, "maxScan").map_or(TREE_COMMITS_SCAN, |n| (n as usize).clamp(1, TREE_COMMITS_SCAN));
    let Some(tip) = api::tree_at(g, commit, &path)? else { return Ok(api::not_found("directory")) };
    let listed: Vec<Vec<u8>> = tip.decode()?.entries.iter().map(|e| e.filename.to_vec()).collect();
    let mut names: Vec<Vec<u8>> = match o.get("names").and_then(Value::as_array) {
        Some(a) => {
            let want: HashSet<&[u8]> = a.iter().filter_map(Value::as_str).map(str::as_bytes).collect();
            listed.into_iter().filter(|n| want.contains(n.as_slice())).collect()
        }
        None => listed,
    };
    let capped = names.len() > TREE_COMMITS_NAMES;
    names.truncate(TREE_COMMITS_NAMES);
    let wanted: HashSet<Vec<u8>> = names.iter().cloned().collect();

    // The directory's tree id at a commit (None: absent), and a listing's entries by name.
    let dir_at = |c: &gix::Commit<'_>| -> Res<Option<ObjectId>> {
        let root = c.tree()?;
        if path.is_empty() {
            return Ok(Some(root.id));
        }
        Ok(root.lookup_entry_by_path(&path)?.filter(|e| e.mode().is_tree()).map(|e| e.object_id()))
    };
    let mut listings: HashMap<ObjectId, std::rc::Rc<HashMap<Vec<u8>, EntryId>>> = HashMap::new();
    let mut listing = |id: Option<ObjectId>| -> Res<std::rc::Rc<HashMap<Vec<u8>, EntryId>>> {
        let Some(id) = id else { return Ok(Default::default()) };
        if let Some(l) = listings.get(&id) {
            return Ok(l.clone());
        }
        if listings.len() >= TREE_COMMITS_CACHE {
            listings.clear();
        }
        let t = g.find_tree(id)?;
        let l: HashMap<Vec<u8>, EntryId> = t
            .decode()?
            .entries
            .iter()
            .filter(|e| wanted.contains(e.filename.as_bytes()))
            .map(|e| (e.filename.to_vec(), Some((e.oid.to_owned(), e.mode.value()))))
            .collect();
        let l = std::rc::Rc::new(l);
        listings.insert(id, l.clone());
        Ok(l)
    };

    // Each queued commit carries the names whose history passes through it.
    let mut carried: HashMap<ObjectId, Vec<Vec<u8>>> = HashMap::new();
    let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
    let mut seq = 0u64;
    let mut dirs: HashMap<ObjectId, Option<ObjectId>> = HashMap::new();
    let tip_commit = g.find_commit(commit)?;
    queue.push((commit_time(&tip_commit), Reverse(seq), commit));
    carried.insert(commit, names.clone());
    let mut found: HashMap<Vec<u8>, ObjectId> = HashMap::new();
    let mut commits = serde_json::Map::new();
    let mut scanned = 0usize;
    while scanned < max_scan {
        let Some((_, _, id)) = queue.pop() else { break };
        let Some(here) = carried.remove(&id) else { continue };
        scanned += 1;
        let c = g.find_commit(id)?;
        let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
        let mine = match dirs.remove(&id) {
            Some(d) => d,
            None => dir_at(&c)?,
        };
        let mut parent_dirs = Vec::with_capacity(parents.len());
        for p in &parents {
            let d = match dirs.get(p) {
                Some(d) => *d,
                None => {
                    let d = dir_at(&g.find_commit(*p)?)?;
                    dirs.insert(*p, d);
                    d
                }
            };
            parent_dirs.push(d);
        }
        // Where each name goes: a parent it matches, or this commit, which changed it.
        let mut onward: Vec<(ObjectId, Vec<Vec<u8>>)> = Vec::new();
        let mut give = |p: ObjectId, n: Vec<u8>| match onward.iter_mut().find(|(q, _)| *q == p) {
            Some((_, v)) => v.push(n),
            None => onward.push((p, vec![n])),
        };
        let mut changed = Vec::new();
        if let Some(i) = parent_dirs.iter().position(|d| mine.is_some() && *d == mine) {
            for n in here {
                give(parents[i], n);
            }
        } else {
            let at = listing(mine)?;
            let theirs = parent_dirs.iter().map(|d| listing(*d)).collect::<Res<Vec<_>>>()?;
            for n in here {
                let e = at.get(&n).copied().flatten();
                match theirs.iter().position(|t| t.get(&n).copied().flatten() == e) {
                    Some(i) if e.is_some() => give(parents[i], n),
                    _ => changed.push(n),
                }
            }
        }
        if !changed.is_empty() {
            commits.insert(id.to_string(), api::commit_json(&c)?);
            for n in changed {
                found.insert(n, id);
            }
        }
        for (p, ns) in onward {
            match carried.get_mut(&p) {
                Some(v) => {
                    for n in ns {
                        if !v.contains(&n) {
                            v.push(n);
                        }
                    }
                }
                None => {
                    carried.insert(p, ns);
                    let pc = g.find_commit(p)?;
                    seq += 1;
                    queue.push((commit_time(&pc), Reverse(seq), p));
                }
            }
        }
    }
    let complete = !capped && found.len() == names.len();
    let before = if complete { Value::Null } else { queue.iter().map(|(t, _, _)| *t).max().map_or(Value::Null, |t| json!(t * 1000)) };
    let entries: serde_json::Map<String, Value> =
        names.iter().filter_map(|n| found.get(n).map(|id| (n.to_str_lossy().into_owned(), json!(id.to_string())))).collect();
    Ok(Out::Json(200, json!({"entries": entries, "commits": commits, "complete": complete, "scanned": scanned, "before": before})))
}

/// Highlighting for diff lines (`hl` in compare's files[]): blobs over the highlight cap aren't
/// highlighted, and at most HL_BUDGET bytes are highlighted afresh per response (a cold highlight
/// runs about 100 KB/s); tokens are cached on disk by blob and extension, and cached blobs are free.
pub(crate) struct DiffHl {
    cache: PathBuf,
    budget: usize,
    /// How long the response waits for what it highlights afresh (HL_WAIT).
    wait: std::time::Duration,
    /// The response went before its highlighting was done: the next one has more (`say_late`).
    late: bool,
    /// Where its blobs wait to be highlighted, with every other response's.
    line: std::sync::Arc<HlLine>,
}

const HL_BUDGET: usize = 512 * 1024;

impl DiffHl {
    /// `o`'s `hlWait` (ms, at most HL_WAIT_MAX) is how long its response waits, HL_WAIT where it doesn't say.
    pub(crate) fn new(cfg: &Cfg, o: &Value) -> Self {
        static LINE: std::sync::OnceLock<std::sync::Arc<HlLine>> = std::sync::OnceLock::new();
        let line = LINE.get_or_init(|| HlLine::new(std::thread::available_parallelism().map_or(1, |p| p.get()))).clone();
        DiffHl::at(cfg.data.join("cache").join("hl-tokens"), HL_BUDGET, hl_wait(o), line)
    }

    fn at(cache: PathBuf, budget: usize, wait: std::time::Duration, line: std::sync::Arc<HlLine>) -> Self {
        DiffHl { cache, budget, wait, late: false, line }
    }

    /// Say in an answer that its highlighting wasn't done in time: `hlLate`. The Repo DO keeps a
    /// code answer for a day and must not keep this one (apps/repo code-cache.ts, which takes it
    /// out), or the page would stay as plain as its first view for as long.
    pub(crate) fn say_late(hl: Option<&DiffHl>, v: &mut Value) {
        if hl.is_some_and(|h| h.late) {
            v["hlLate"] = json!(true);
        }
    }

    /// Set `v["hl"]` (see [`patch_hl`]) for each of `files` that shows a patch: `changes`' diffs, in order. Their blobs
    /// that aren't cached yet are highlighted behind the response, within the budget, which waits for them at most `wait`.
    /// Highlighting is slow (syntect, about 100 KB/s of one core) and the page is what a reader is
    /// waiting for, so it never runs in the response: done there, it made commits on a one-core
    /// engine miss the 40 s deadline (githost/program#485). What isn't done by then goes on into the
    /// cache, in its turn (HlLine); the answer says it's late (`say_late`), isn't kept, and a later
    /// view has the colors.
    ///
    /// A read that waits 0 takes the colors the cache has and starts none: its page asks again, with a wait, once it's
    /// on somebody's screen. A crawler never asks, and when its pages started them too, a reader's few kilobytes
    /// waited behind them for more than 5 s (githost#796).
    ///
    /// A side is highlighted up to the last of its lines the patch shows (`shown_lines`), since a grammar reads
    /// forward only: whole files were nearly twice the work, for a commit's few lines (githost#796).
    pub(crate) fn color(&mut self, g: &gix::Repository, changes: &[&api::Changed], files: &mut [Value]) {
        // The files with a side to wait for: each side's tokens, and how many lines of them the patch shows.
        let mut later: Vec<(usize, HlSides)> = Vec::new();
        let mut wanted: Vec<(PathBuf, usize)> = Vec::new();
        let mut jobs: Vec<HlJob> = Vec::new();
        for (i, (c, v)) in changes.iter().zip(files.iter_mut()).enumerate() {
            let Some((old, new)) = v["patch"].as_str().map(shown_lines) else { continue };
            let blobs = [(c.from.as_deref().unwrap_or(&c.path), &c.old, old), (c.path.as_str(), &c.new, new)];
            let mut sides = blobs.map(|(path, (id, mode), lines)| (lines > 0 && !id.is_null() && mode.is_blob()).then(|| (hl_file(&self.cache, path, id), lines)));
            // A file's tokens are many times its size, so they're held for one file at a time.
            let tokens = hl_sides(&sides);
            let mut waits = false;
            for ((side, had), (path, (id, mode), _)) in sides.iter_mut().zip(&tokens).zip(blobs) {
                let Some((file, lines)) = side.clone() else { continue };
                if had.as_ref().is_some_and(|t| hl_covers(t, lines)) {
                    continue;
                }
                if wanted.iter().any(|(f, n)| *f == file && *n >= lines) {
                    waits = true;
                    continue;
                }
                let size = g.find_header(*id).map_or(usize::MAX, |h| usize::try_from(h.size()).unwrap_or(usize::MAX));
                let colorable = size > 0 && size <= highlight::MAX_BYTES;
                if colorable && self.wait.is_zero() {
                    waits = true;
                    continue;
                }
                let data = if colorable { api::blob_data(g, id, *mode).ok() } else { None };
                let Some(mut data) = data else {
                    *side = None;
                    continue;
                };
                data.truncate(first_lines(&data, lines));
                // Past the budget: the next view's.
                if data.len() > self.budget {
                    self.late = true;
                    continue;
                }
                self.budget -= data.len();
                // The same blob again, shown further down this time (a copy): the longer one does for both.
                wanted.retain(|(f, _)| *f != file);
                jobs.retain(|j| j.file != file);
                wanted.push((file.clone(), lines));
                jobs.push(HlJob { file, path: path.to_owned(), data });
                waits = true;
            }
            if waits {
                later.push((i, sides));
            } else {
                hl_set(v, &tokens);
            }
        }
        if later.is_empty() {
            return;
        }
        let waited: Vec<PathBuf> = wanted.into_iter().map(|(f, _)| f).collect();
        if !self.wait.is_zero() {
            self.line.join(jobs);
            self.line.wait(&waited, self.wait);
        }
        let mut missing = false;
        for (i, sides) in &later {
            let tokens = hl_sides(sides);
            missing |= sides.iter().zip(&tokens).any(|(side, t)| side.as_ref().is_some_and(|(_, n)| !t.as_ref().is_some_and(|t| hl_covers(t, *n))));
            hl_set(&mut files[*i], &tokens);
        }
        if missing {
            if !self.wait.is_zero() {
                eprintln!("code hl: {} blobs to highlight, not all within {:?}: the rest go on into the cache", waited.len(), self.wait);
            }
            self.late = true;
        }
    }
}

/// A diff's old and new side: where each one's tokens are cached, and how many lines of them its patch shows. None:
/// a side with nothing to color.
type HlSides = [Option<(PathBuf, usize)>; 2];

/// The cached tokens of a file's sides, as far as they go.
fn hl_sides(sides: &HlSides) -> [Option<Value>; 2] {
    sides.each_ref().map(|side| side.as_ref().and_then(|(file, _)| hl_cached(file)))
}

/// Set a file's `hl` from its sides' tokens, when its patch has any highlighted line.
fn hl_set(v: &mut Value, tokens: &[Option<Value>; 2]) {
    let [old, new] = tokens.each_ref().map(|t| t.as_ref().and_then(Value::as_array).map(Vec::as_slice));
    let x = v["patch"].as_str().map_or(Value::Null, |patch| patch_hl(patch, old, new));
    if !x.is_null() {
        v["hl"] = x;
    }
}

/// A blob to highlight, up to the last line its page shows.
struct HlJob {
    /// Where its tokens go (`hl_file`), which names it.
    file: PathBuf,
    path: String,
    data: Vec<u8>,
}

/// The most bytes of blobs that wait to be highlighted (HlLine): past it the oldest go, and a later
/// view of their page asks again. A minute or two of one core's work.
const HL_WAITING: usize = 8 * 1024 * 1024;

/// The blobs waiting to be highlighted, across the engine: the newest page's first, as it's the one
/// somebody is looking at, and its smallest first, so as many files as can be have colors soonest.
/// They're highlighted on at most one thread a core, since more finish nothing sooner, each a
/// little below everything else (HL_NICE).
struct HlLine {
    most: usize,
    state: std::sync::Mutex<HlWaiting>,
    /// A blob was highlighted.
    done: std::sync::Condvar,
}

#[derive(Default)]
struct HlWaiting {
    jobs: std::collections::VecDeque<HlJob>,
    /// The files of `jobs`: every page that waits looks for its own here, each time one is done.
    waiting: std::collections::HashSet<PathBuf>,
    /// The files being highlighted.
    doing: std::collections::HashSet<PathBuf>,
    threads: usize,
}

impl HlLine {
    fn new(most: usize) -> std::sync::Arc<Self> {
        std::sync::Arc::new(HlLine { most, state: std::sync::Mutex::default(), done: std::sync::Condvar::new() })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, HlWaiting> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Put a page's blobs at the front, those that wait already moved up, and start the threads.
    fn join(self: &std::sync::Arc<Self>, mut jobs: Vec<HlJob>) {
        jobs.sort_by_key(|j| j.data.len());
        let mut s = self.state();
        jobs.retain(|j| !s.doing.contains(&j.file));
        let files: std::collections::HashSet<PathBuf> = jobs.iter().map(|j| j.file.clone()).collect();
        s.jobs.retain(|j| !files.contains(&j.file));
        s.waiting.extend(files);
        for j in jobs.into_iter().rev() {
            s.jobs.push_front(j);
        }
        let mut bytes: usize = s.jobs.iter().map(|j| j.data.len()).sum();
        while bytes > HL_WAITING {
            let Some(j) = s.jobs.pop_back() else { break };
            bytes -= j.data.len();
            s.waiting.remove(&j.file);
        }
        while s.threads < self.most.min(s.jobs.len()) {
            s.threads += 1;
            let line = self.clone();
            std::thread::spawn(move || line.work());
        }
    }

    /// Highlight what waits, in order, until nothing does.
    fn work(&self) {
        #[cfg(target_os = "linux")]
        super::search::nice_thread(HL_NICE);
        // A file's two sides, and what a page's files share, are worked out once.
        let mut seen = highlight::Seen::default();
        loop {
            let mut s = self.state();
            let Some(j) = s.jobs.pop_front() else {
                s.threads -= 1;
                return;
            };
            s.waiting.remove(&j.file);
            s.doing.insert(j.file.clone());
            drop(s);
            // One that panics on odd input stays plain. Not caught, it would take its thread's place for
            // the process's life; not kept, each view of its page would try it again.
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| hl_store(&mut seen, &j.file, &j.path, &j.data))).is_err() {
                seen = highlight::Seen::default();
                hl_keep(&j.file, &Value::Null);
            }
            self.state().doing.remove(&j.file);
            self.done.notify_all();
        }
    }

    /// Wait until none of `files` waits or is being highlighted, at most `most`.
    fn wait(&self, files: &[PathBuf], most: std::time::Duration) {
        let waits = |s: &mut HlWaiting| files.iter().any(|f| s.waiting.contains(f) || s.doing.contains(f));
        drop(self.done.wait_timeout_while(self.state(), most, waits));
    }
}

/// The nice value blobs are highlighted at: about a quarter of a core that one other thread keeps
/// busy, so a clone or a repack loses little to it. At 19 such a thread left it next to nothing, and
/// a busy engine's pages stayed plain.
#[cfg(target_os = "linux")]
const HL_NICE: i32 = 5;
/// How long a response waits for its highlighting (`DiffHl::color`) when its read doesn't say.
const HL_WAIT: std::time::Duration = std::time::Duration::from_millis(1_000);
/// The longest a read may ask it to wait.
const HL_WAIT_MAX: std::time::Duration = std::time::Duration::from_millis(5_000);

/// How long a read's response waits for its highlighting: its `hlWait`, in ms.
fn hl_wait(o: &Value) -> std::time::Duration {
    o.get("hlWait").and_then(Value::as_u64).map_or(HL_WAIT, |ms| std::time::Duration::from_millis(ms).min(HL_WAIT_MAX))
}

fn hl_ext(path: &str) -> String {
    path.rsplit('/').next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.').collect()
}

/// Where a blob's tokens are cached, by blob and extension.
fn hl_file(cache: &std::path::Path, path: &str, id: &gix::oid) -> PathBuf {
    cache.join(format!("{id}-{}.json", hl_ext(path)))
}

/// The cached tokens in `file`, one entry a line from the blob's first (null: a blob that isn't highlighted).
fn hl_cached(file: &std::path::Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// Whether cached tokens reach line `lines`: they stop at the last line some page showed.
fn hl_covers(tokens: &Value, lines: usize) -> bool {
    tokens.as_array().is_none_or(|t| t.len() >= lines)
}

/// The length of `data`'s first `lines` lines.
fn first_lines(data: &[u8], lines: usize) -> usize {
    let last = lines.checked_sub(1).and_then(|i| data.iter().enumerate().filter(|(_, b)| **b == b'\n').nth(i));
    last.map_or(if lines == 0 { 0 } else { data.len() }, |(at, _)| at + 1)
}

/// The last line of each side whose colors a patch shows, (old, new), as `patch_hl` takes them: a removed line's from
/// the old side, any other's from the new. 0: none, as the old side of a change that only adds.
pub(crate) fn shown_lines(patch: &str) -> (usize, usize) {
    let (mut o, mut n, mut shown) = (0, 0, (0, 0));
    for l in patch.lines() {
        if l.starts_with("@@ -") {
            (o, n) = hunk_starts(l);
        } else if l.starts_with('-') {
            shown.0 = o;
            o += 1;
        } else if l.starts_with('+') {
            shown.1 = n;
            n += 1;
        } else if !l.starts_with('\\') {
            shown.1 = n;
            o += 1;
            n += 1;
        }
    }
    shown
}

/// A hunk header's first lines, old and new: `@@ -a[,b] +c[,d] @@`.
fn hunk_starts(header: &str) -> (usize, usize) {
    let after = |sign: char| {
        let at = header.find(sign).map_or("", |i| &header[i + 1..]);
        at.split(|c: char| !c.is_ascii_digit()).next().and_then(|x| x.parse().ok()).unwrap_or(0)
    };
    (after('-'), after('+'))
}

/// Highlight `data` (a blob at `path`) and cache its tokens in `file` (null: not highlighted).
fn hl_store(seen: &mut highlight::Seen, file: &std::path::Path, path: &str, data: &[u8]) {
    let v = match highlight::tokens(seen, path, data) {
        Some((_, lines)) => Value::Array(
            lines
                .into_iter()
                .map(|l| Value::Array(l.into_iter().map(|(k, t)| json!([k.map(|k| format!("t-{k}")).unwrap_or_default(), t])).collect()))
                .collect(),
        ),
        None => Value::Null,
    };
    // Another page's, further down the blob, stays.
    if !hl_cached(file).is_some_and(|had| hl_covers(&had, v.as_array().map_or(0, Vec::len))) {
        hl_keep(file, &v);
    }
}

/// Cache a blob's tokens in `file`.
fn hl_keep(file: &std::path::Path, v: &Value) {
    let Some(cache) = file.parent() else { return };
    if std::fs::create_dir_all(cache).is_ok() {
        let tmp = cache.join(format!(".{}", super::unique_id()));
        if serde_json::to_vec(v).ok().is_some_and(|b| std::fs::write(&tmp, b).is_ok()) {
            std::fs::rename(&tmp, file).ok();
        }
    }
}

/// `hl` for a file's patch: one entry per line of the patch (split on `\n`, without a final empty
/// line), `[[class, text], …]` for a context, added or removed line whose side was highlighted and
/// whose tokens spell the line exactly, else null (hunk headers, "\ No newline", plain).
fn patch_hl(patch: &str, old: Option<&[Value]>, new: Option<&[Value]>) -> Value {
    let (mut o, mut n) = (0usize, 0usize);
    let mut lines: Vec<&str> = patch.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let pick = |side: Option<&[Value]>, at: usize, text: &str| -> Value {
        let Some(t) = side.and_then(|s| at.checked_sub(1).and_then(|i| s.get(i))) else { return Value::Null };
        let spelled: String = t.as_array().map(|a| a.iter().filter_map(|x| x[1].as_str()).collect()).unwrap_or_default();
        if spelled == text { t.clone() } else { Value::Null }
    };
    let mut out = Vec::with_capacity(lines.len());
    for l in lines {
        if l.starts_with("@@ -") {
            (o, n) = hunk_starts(l);
            out.push(Value::Null);
        } else if let Some(t) = l.strip_prefix('+') {
            out.push(pick(new, n, t));
            n += 1;
        } else if let Some(t) = l.strip_prefix('-') {
            out.push(pick(old, o, t));
            o += 1;
        } else if l.starts_with('\\') {
            out.push(Value::Null);
        } else {
            let t = l.get(1..).unwrap_or("");
            out.push(pick(new, n, t));
            o += 1;
            n += 1;
        }
    }
    if out.iter().all(Value::is_null) { Value::Null } else { Value::Array(out) }
}

/// The changed files between two trees, sorted by path: listed up to api::MAX_CHANGES, built for
/// the first MAX_FILES through one api::Budget (patches and `hl` only for the files it shows
/// inline; see api::budgeted). With `path`, only that file, through `Budget::one()` ("Load diff").
/// `{files, truncated, totalFiles, totalCapped, additions, deletions, statsPartial}`: `totalFiles`
/// counts the list (at least it, when `totalCapped`); the sums cover the files built, and
/// `statsPartial` says they don't cover the whole change.
pub(crate) fn changed_files(g: &gix::Repository, old: Option<ObjectId>, new: ObjectId, path: Option<&str>, ws: Whitespace, hl: Option<&mut DiffHl>) -> Res<Value> {
    let (changes, more) = api::tree_changes(g, old, new, api::MAX_CHANGES, "copied")?;
    let total = changes.len();
    let (picked, mut budget): (Vec<&api::Changed>, _) = match path {
        Some(p) => (changes.iter().filter(|c| c.path == p).collect(), api::Budget::one()),
        None => (changes.iter().take(MAX_FILES).collect(), api::Budget::page()),
    };
    let mut files: Vec<Value> = picked.iter().map(|c| api::budgeted(g, c, &mut budget, ws)).collect::<Res<_>>()?;
    if let Some(h) = hl {
        h.color(g, &picked, &mut files);
    }
    let (add, del) = sums(&Value::Array(files.clone()));
    let unread = files.iter().any(|f| f["additions"].is_null());
    let partial = more || unread || (path.is_none() && total > MAX_FILES);
    Ok(json!({"files": files, "truncated": path.is_none() && total > MAX_FILES || more, "totalFiles": total, "totalCapped": more,
        "additions": add, "deletions": del, "statsPartial": partial}))
}

/// `{oid, hl?}` → the commit (as `commits`) with `files` against its first parent (or the empty
/// tree), capped like compare, and `stats`. `hl` (default false): each file's per-line
/// highlighting tokens, as compare's files[] carry them. `ignoreWhitespace` (default false): lines
/// that differ only in whitespace aren't changes (linediff.rs).
pub(crate) fn commit(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let Ok(c) = g.find_commit(id) else { return Ok(api::not_found("commit")) };
    let parent = match c.parent_ids().next() {
        Some(p) => Some(g.find_commit(p.detach())?.tree_id()?.detach()),
        None => None,
    };
    let mut v = api::commit_json(&c)?;
    let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| DiffHl::new(cfg, o));
    let f = changed_files(g, parent, c.tree_id()?.detach(), None, Whitespace::of(o), hl.as_mut())?;
    // Over the files built (the budget's), `partial` when that isn't all of them.
    let (add, del) = (f["additions"].as_u64().unwrap_or(0), f["deletions"].as_u64().unwrap_or(0));
    v["stats"] = json!({"additions": add, "deletions": del, "total": add + del, "partial": f["statsPartial"]});
    v["files"] = f["files"].clone();
    v["filesTruncated"] = f["truncated"].clone();
    v["totalFiles"] = f["totalFiles"].clone();
    v["totalFilesCapped"] = f["totalCapped"].clone();
    DiffHl::say_late(hl.as_ref(), &mut v);
    Ok(Out::Json(200, v))
}

fn sums(files: &Value) -> (u64, u64) {
    files.as_array().map_or((0, 0), |a| {
        a.iter().fold((0, 0), |(x, y), f| {
            (x + f["additions"].as_u64().unwrap_or(0), y + f["deletions"].as_u64().unwrap_or(0))
        })
    })
}

/// `{base, head, page?, perPage?, files?, path?}` → `{base, head, mergeBase, status, aheadBy,
/// behindBy, totalCommits, commits (oldest first, one page), files, filesTruncated, totalFiles,
/// totalFilesCapped, stats}`. `files` (default true) is computed on page 1 only, as GitHub does,
/// through one diff budget (see changed_files); `path` asks for that one file's diff.
///
/// With `onto`, the tip of the branch a pull request goes into, `base` and `head` are its older and
/// newer heads. Pushed to, that's as above. But rebased, amended, or with `onto` merged into it, the merge base
/// would show the change over again or all that `onto` gained, so the answer has `since`: whether it was
/// `rewritten` (`head` doesn't have `base` in its history), and whether where it leaves `onto` `moved`. `files` then
/// start from the older change put where `head` leaves `onto` (`carried`), or from `base` as it was where the two
/// don't merge, that's too much to merge for a read, or nothing says where `head` left `onto`: `onto` has it by now, or finding out was past the caps (neither `rewritten`
/// nor `moved`, where that's all that's known). `commits` are then the ones
/// neither `base` nor `onto` has.
///
/// With `wasOnto` too, the tip of the branch it went into as somebody read it at `base`: what merging it into `onto` does now
/// that it didn't as they read it, whichever of the two moved (`rebased`).
pub(crate) fn compare(cfg: &Cfg, g: &gix::Repository, o: &Value) -> Res<Out> {
    compare_capped(cfg, g, o, COMPARE_TIME, COMPARE_COMMITS)
}

/// merge-base(base, head), walking at most compare's caps (COMPARE_TIME, COMPARE_COMMITS): a pull
/// request's diff, hunks, raw diff and changed paths find their start with it. Past a cap, `Err`
/// holds compare's 422 body (timeout_json). None: no common ancestor.
pub(crate) fn merge_base(g: &gix::Repository, base: ObjectId, head: ObjectId) -> Result<Option<ObjectId>, Value> {
    merge_base_capped(g, base, head, COMPARE_TIME, COMPARE_COMMITS)
}

pub(crate) fn merge_base_capped(g: &gix::Repository, base: ObjectId, head: ObjectId, time: std::time::Duration, max_commits: usize) -> Result<Option<ObjectId>, Value> {
    let caps = Caps::new(g, time, max_commits);
    let mut graph = gix::revwalk::Graph::new(&caps, None);
    let before = MISSED.replace(false);
    let found = gix::revision::plumbing::merge_base(base, &[head], &mut graph);
    let advice = "Its base and head are too far apart to diff: merge or rebase the head onto a newer base.";
    match caps.timeout(&format!("finding the merge base of {base} and {head}"), advice) {
        Some(v) => Err(v),
        // An error under the caps is an object the walk couldn't read, never "no common ancestor".
        None => {
            let found = or_missed(&format!("the merge base of {base} and {head}"), found).flatten().map(|b| *b.first());
            let missed = MISSED.get();
            MISSED.set(before || missed);
            if missed {
                NO_BASE.set(true);
            }
            Ok(found)
        }
    }
}

/// Whether one of `tips` reaches `id` (or is it), walking at most compare's caps; past one, `Err`
/// holds the 422's body. They reach it exactly when it is its own merge base with them, as git's
/// in_merge_bases_many: the walk stops at commits older than `id`.
pub(crate) fn reached(g: &gix::Repository, id: ObjectId, tips: &[ObjectId]) -> Result<bool, Value> {
    if tips.contains(&id) {
        return Ok(true);
    }
    if tips.is_empty() {
        return Ok(false);
    }
    let caps = Caps::new(g, COMPARE_TIME, COMPARE_COMMITS);
    let mut graph = gix::revwalk::Graph::new(&caps, None);
    let found = gix::revision::plumbing::merge_base(id, tips, &mut graph);
    match caps.timeout(&format!("looking for {id} in the repository's history"), "Push it with git instead.") {
        Some(v) => Err(v),
        None => Ok(or_missed(&format!("looking for {id}"), found).flatten().map(|b| *b.first()) == Some(id)),
    }
}

/// A tree's own entries as GitHub's git/trees body, URLs under `api`.
pub(crate) fn shallow_tree(g: &gix::Repository, id: ObjectId, api: &str) -> Res<Vec<u8>> {
    git_tree(g, id, false, api, MAX_TREE, MAX_TREE_BYTES)
}

/// The commits `head` has and `base` lacks, walking at most compare's caps and counting to
/// MAX_COUNT. None past either: not known, rather than a number that's too small.
pub(crate) fn commits_ahead(g: &gix::Repository, base: ObjectId, head: ObjectId) -> Res<Option<usize>> {
    commits_ahead_capped(g, base, head, COMPARE_TIME, COMPARE_COMMITS)
}

fn commits_ahead_capped(g: &gix::Repository, base: ObjectId, head: ObjectId, time: std::time::Duration, max_commits: usize) -> Res<Option<usize>> {
    if base == head {
        return Ok(Some(0));
    }
    let caps = Caps::new(g, time, max_commits);
    let walk = (|| -> Res<Option<usize>> {
        let mut n = 0;
        for info in gix::traverse::commit::Simple::new([head], &caps).hide([base])? {
            info?;
            if n >= MAX_COUNT {
                return Ok(None);
            }
            n += 1;
        }
        Ok(Some(n))
    })();
    if caps.timeout("counting commits", "").is_some() { Ok(None) } else { walk }
}

/// The commits `from` reaches and `hide` doesn't, newest first, to MAX_COUNT, and whether there are more.
pub(crate) fn walk_commits(caps: &Caps, from: ObjectId, hide: &[ObjectId]) -> Res<(Vec<(i64, ObjectId)>, bool)> {
    let mut v = Vec::new();
    for info in gix::traverse::commit::Simple::new([from], caps).hide(hide.iter().copied())? {
        let info = info?;
        if v.len() >= MAX_COUNT {
            return Ok((v, true));
        }
        v.push((info.commit_time.unwrap_or(0), info.id));
    }
    Ok((v, false))
}

/// The files `changed_files` found, as `compare` answers them.
fn files_into(v: &mut Value, f: &Value) {
    v["files"] = f["files"].clone();
    v["filesTruncated"] = f["truncated"].clone();
    v["totalFiles"] = f["totalFiles"].clone();
    v["totalFilesCapped"] = f["totalCapped"].clone();
    v["stats"] = json!({"additions": f["additions"], "deletions": f["deletions"], "partial": f["statsPartial"]});
}

/// `compare` of a pull request read at `read`, when it went into `was`, with it at `head`, going into `onto`. `files` start
/// from what merging it as it was read would leave on `onto`, and end at what merging it now does. So what `was` had that `onto`
/// has by now, squashed or not, is no difference, and what comes along from `was` is one. Where it conflicts with `onto`, both are put where `head`
/// starts instead (`since.fromStart`), and what `onto` has by now may be among the files. `since.carried` is false, with
/// `why` (`conflict`, `large` or `unrelated`) and no files at all, where that can't be told: never a part of it. `commits`
/// are those it brings now and didn't.
fn rebased(cfg: &Cfg, g: &gix::Repository, o: &Value, [read, was, head, onto]: [ObjectId; 4], (page, per_page, want_files): (usize, usize, bool), (time, max_commits): (std::time::Duration, usize)) -> Res<Out> {
    let caps = Caps::new(g, time, max_commits);
    let walks = (|| -> Res<_> {
        let left = |tip: ObjectId, c: ObjectId| -> Res<Option<ObjectId>> { Ok(gix::revision::plumbing::merge_base(tip, &[c], &mut gix::revwalk::Graph::new(&caps, None))?.map(|b| *b.first())) };
        Ok((left(was, read)?, left(onto, head)?, walk_commits(&caps, read, &[was])?, walk_commits(&caps, head, &[onto])?))
    })();
    let advice = "Read the pull request's whole diff instead.";
    if let Some(v) = caps.timeout(&format!("finding where {read} and {head} left their branches"), advice) {
        return Ok(Out::Json(422, v));
    }
    let (old, new, (had, had_capped), (has, has_capped)) = walks?;
    let had: std::collections::HashSet<ObjectId> = had.into_iter().map(|(_, id)| id).collect();
    let mut brought: Vec<(i64, ObjectId)> = has.into_iter().filter(|(_, id)| !had.contains(id)).collect();
    brought.reverse();
    brought.sort_by_key(|(t, _)| *t);
    let mut commits = Vec::new();
    for (_, id) in brought.iter().skip((page - 1) * per_page).take(per_page) {
        commits.push(api::commit_json(&g.find_commit(*id)?)?);
    }
    // Trees made here are only for this answer, and never stored.
    let g = &g.clone().with_object_memory();
    let both = match (old, new) {
        (Some(old), Some(new)) => super::merge::merged_both(g, (read, old), (head, new), onto)?.map_err(|why| match why {
            super::merge::Uncarried::Conflict => "conflict",
            super::merge::Uncarried::TooLarge => "large",
        }),
        _ => Err("unrelated"),
    };
    let mut v = json!({
        "base": read.to_string(), "head": head.to_string(), "mergeBase": new.map(|m| m.to_string()),
        "status": if read == head { "identical" } else { "diverged" }, "aheadBy": brought.len(), "behindBy": 0,
        "countsCapped": had_capped || has_capped,
        "totalCommits": brought.len(), "page": page, "perPage": per_page, "commits": commits,
        "files": null, "filesTruncated": false, "totalFiles": null,
        "since": {"rewritten": read != head, "moved": old != new, "carried": both.is_ok(), "fromStart": both.as_ref().is_ok_and(|b| b.2), "why": both.as_ref().err()},
    });
    if let (true, Ok((before, after, _))) = (want_files, both) {
        let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| DiffHl::new(cfg, o));
        let path = o.get("path").and_then(Value::as_str);
        files_into(&mut v, &changed_files(g, Some(before), after, path, Whitespace::of(o), hl.as_mut())?);
        DiffHl::say_late(hl.as_ref(), &mut v);
    }
    Ok(Out::Json(200, v))
}

fn compare_capped(cfg: &Cfg, g: &gix::Repository, o: &Value, time: std::time::Duration, max_commits: usize) -> Res<Out> {
    let base = api::oid(o, "base")?;
    let head = api::oid(o, "head")?;
    let per_page = u64_of(o, "perPage").unwrap_or(MAX_COMPARE_COMMITS as u64).clamp(1, MAX_COMPARE_COMMITS as u64) as usize;
    let onto = if o.get("onto").is_some_and(|v| !v.is_null()) { Some(api::oid(o, "onto")?) } else { None };
    let was_onto = if o.get("wasOnto").is_some_and(|v| !v.is_null()) { Some(api::oid(o, "wasOnto")?) } else { None };
    let page = u64_of(o, "page").unwrap_or(1).max(1) as usize;
    let want_files = o.get("files").and_then(Value::as_bool).unwrap_or(true) && page == 1;
    if let Some(was) = was_onto {
        return rebased(cfg, g, o, [base, was, head, onto.ok_or("wasOnto needs onto")?], (page, per_page, want_files), (time, max_commits));
    }
    g.find_commit(base)?;
    let hc = g.find_commit(head)?;
    // The merge base and both counts read their commits through the caps: past either, a 422
    // "Timeout" (a 900k-commit compare took 8–26 s and +0.5 GB of engine uncapped).
    let caps = Caps::new(g, time, max_commits);
    let walks = (|| -> Res<_> {
        let mut graph = gix::revwalk::Graph::new(&caps, None);
        let mb = gix::revision::plumbing::merge_base(base, &[head], &mut graph)?.map(|b| *b.first());
        let ahead = if base == head { (vec![], false) } else { walk_commits(&caps, head, &[base])? };
        let behind = if base == head { (vec![], false) } else { walk_commits(&caps, base, &[head])? };
        Ok((mb, ahead, behind))
    })();
    let advice = "Compare commits closer together, or fewer of them: compare an older head with a newer base.";
    if let Some(v) = caps.timeout(&format!("comparing {base}...{head}"), advice) {
        return Ok(Out::Json(422, v));
    }
    let (mb, ahead, (behind, behind_capped)) = walks?;
    // Where the older and the newer head each left the branch they go into: the older one itself where that
    // branch has it by now; the newer one, nowhere. Past the caps it isn't known, and the two are compared as they are.
    let caps = Caps::new(g, time, max_commits);
    let places = match onto {
        Some(tip) if base != head => (|| -> Res<_> {
            let at = |c: ObjectId| -> Res<Option<ObjectId>> { Ok(gix::revision::plumbing::merge_base(tip, &[c], &mut gix::revwalk::Graph::new(&caps, None))?.map(|b| *b.first())) };
            let (old, new) = (at(base)?, at(head)?.filter(|left| *left != head));
            let own = if new.is_some() { Some(walk_commits(&caps, head, &[base, tip])?) } else { None };
            Ok(Some((old, new, own)))
        })(),
        _ => Ok(None),
    };
    let places = if caps.timeout(&format!("finding where {base} and {head} left their branch"), "").is_some() { None } else { places? };
    let rewritten = mb != Some(base);
    let (left, own) = match places {
        Some((old, new, own)) if rewritten || (old != new && new.is_some()) => (Some((old, new)), own),
        None if onto.is_some() && base != head => (Some((None, None)), None),
        _ => (None, None),
    };

    let status = match (ahead.0.len(), behind.len()) {
        (0, 0) => "identical",
        (_, 0) => "ahead",
        (0, _) => "behind",
        _ => "diverged",
    };
    // Oldest first, as GitHub lists them; topological order is kept for equal times by the
    // walk's order (children come first, so reverse it).
    let (mut ahead, ahead_capped) = own.unwrap_or(ahead);
    ahead.reverse();
    ahead.sort_by_key(|(t, _)| *t);
    let mut commits = Vec::new();
    for (_, id) in ahead.iter().skip((page - 1) * per_page).take(per_page) {
        commits.push(api::commit_json(&g.find_commit(*id)?)?);
    }
    let mut v = json!({
        "base": base.to_string(), "head": head.to_string(), "mergeBase": mb.map(|m| m.to_string()),
        "status": status, "aheadBy": ahead.len(), "behindBy": behind.len(),
        "countsCapped": ahead_capped || behind_capped,
        "totalCommits": ahead.len(), "page": page, "perPage": per_page, "commits": commits,
        "files": null, "filesTruncated": false, "totalFiles": null,
    });
    // A tree made here is only for this answer, and never stored.
    let held = left.is_some().then(|| g.clone().with_object_memory());
    let g = held.as_ref().unwrap_or(g);
    let carried = match left {
        Some((Some(old), Some(new))) => super::merge::carried(g, base, old, new)?,
        _ => None,
    };
    if onto.is_some() {
        v["since"] = left.map_or(Value::Null, |(old, new)| json!({"rewritten": rewritten, "moved": old != new, "carried": carried.is_some()}));
    }
    if want_files {
        let from = match (left, carried, mb) {
            (Some(_), Some(tree), _) => Some(tree),
            (Some(_), None, _) => Some(g.find_commit(base)?.tree_id()?.detach()),
            (None, _, Some(m)) => Some(g.find_commit(m)?.tree_id()?.detach()),
            (None, _, None) => None,
        };
        // `hl` (default false): per-line highlighting tokens for the UI's diffs; `ignoreWhitespace`
        // (default false): lines that differ only in whitespace aren't changes (linediff.rs).
        let mut hl = o.get("hl").and_then(Value::as_bool).unwrap_or(false).then(|| DiffHl::new(cfg, o));
        let path = o.get("path").and_then(Value::as_str);
        let f = changed_files(g, from, hc.tree_id()?.detach(), path, Whitespace::of(o), hl.as_mut())?;
        files_into(&mut v, &f);
        DiffHl::say_late(hl.as_ref(), &mut v);
    }
    Ok(Out::Json(200, v))
}

fn entry_json(g: &gix::Repository, name: &str, path: &str, mode: gix::objs::tree::EntryMode, id: &gix::oid) -> Res<Value> {
    let size = if mode.is_blob() || mode.is_link() { Some(g.find_header(id)?.size()) } else { None };
    Ok(json!({"name": name, "path": path, "type": api::kind_str(mode), "mode": api::mode_str(mode),
        "oid": id.to_string(), "size": size}))
}

/// `{commit, path, limit?}` → one of
/// `{type: "dir", path, oid, entries, truncated, total}` (at most `limit` entries, default and
/// most `MAX_TREE`; `total` counts them all without reading the objects past the limit),
/// `{type: "file"|"symlink", path, oid, mode, size, content (base64, absent past 1 MiB),
/// target (symlinks)}`, `{type: "submodule", path, oid}`. All but a dir say `twice`, `{folder, name}`, where
/// the path is in doubt (`twice_on`): the answer is then the first of the two.
fn contents(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let root = g.find_commit(commit)?.tree()?;
    let (id, mode) = if path.is_empty() {
        (root.id, gix::objs::tree::EntryKind::Tree.into())
    } else {
        match root.lookup_entry_by_path(&path)? {
            Some(e) => (e.object_id(), e.mode()),
            None => return Ok(api::not_found("path")),
        }
    };
    let name = path.rsplit('/').next().unwrap_or("").to_owned();
    if mode.is_tree() {
        let limit = o.get("limit").and_then(Value::as_u64).map_or(MAX_TREE, |n| (n as usize).min(MAX_TREE));
        let t = g.find_tree(id)?;
        let decoded = t.decode()?;
        let mut entries = Vec::new();
        for e in decoded.entries.iter().take(limit) {
            let n = e.filename.to_str_lossy().into_owned();
            let p = if path.is_empty() { n.clone() } else { format!("{path}/{n}") };
            entries.push(entry_json(g, &n, &p, e.mode, e.oid)?);
        }
        let total = decoded.entries.len();
        return Ok(Out::Json(200, json!({"type": "dir", "name": name, "path": path, "oid": id.to_string(), "entries": entries,
            "truncated": total > entries.len(), "total": total})));
    }
    if mode.is_commit() {
        return Ok(Out::Json(200, said_twice(&g.objects, root.id, &path, json!({"type": "submodule", "name": name, "path": path, "oid": id.to_string()}))?));
    }
    let size = g.find_header(id)?.size();
    let mut v = json!({"type": if mode.is_link() { "symlink" } else { "file" }, "name": name, "path": path,
        "oid": id.to_string(), "mode": api::mode_str(mode), "size": size});
    if size <= INLINE || mode.is_link() {
        let b = g.find_blob(id)?;
        if mode.is_link() {
            v["target"] = json!(b.data.to_str_lossy());
        }
        v["content"] = json!(base64(&b.data));
    }
    Ok(Out::Json(200, said_twice(&g.objects, root.id, &path, v)?))
}

/// The first folder on the way to `path` that lists the next name twice, as "" for the root, and that name. Git
/// itself makes no such folder, and its commands disagree on which of the two is meant.
fn twice_on(db: &impl gix::objs::Find, root: ObjectId, path: &str) -> Res<Option<(String, String)>> {
    let (mut at, mut folder, mut buf) = (root, String::new(), Vec::new());
    for name in path.split('/') {
        let Some(data) = db.try_find(&at, &mut buf)? else { return Ok(None) };
        let mut named = Vec::new();
        for e in gix::objs::TreeRefIter::from_bytes(data.data, gix::hash::Kind::Sha1) {
            let e = e?;
            if e.filename == name.as_bytes().as_bstr() {
                named.push((e.oid.to_owned(), e.mode));
            }
        }
        match named[..] {
            [(id, mode)] if mode.is_tree() => at = id,
            [] | [_] => return Ok(None),
            _ => return Ok(Some((folder, name.to_owned()))),
        }
        folder = if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") };
    }
    Ok(None)
}

/// `contents`' answer, saying `twice` where its path is in doubt.
pub(crate) fn said_twice(db: &impl gix::objs::Find, root: ObjectId, path: &str, mut v: Value) -> Res<Value> {
    if let Some((folder, name)) = twice_on(db, root, path)? {
        v["twice"] = json!({"folder": folder, "name": name});
    }
    Ok(v)
}

/// Paths one `blobs` call reads, at most; asking more is a 422.
pub(crate) const MAX_BLOBS: usize = 100;
/// Bytes of one file `blobs` returns, and of all of them: a file past either comes back without text.
pub(crate) const MAX_BLOB_TEXT: usize = 256 * 1024;
pub(crate) const MAX_BLOBS_TEXT: usize = 4 << 20;

/// `{commit, paths}` → `{files: [{path, oid, text} | {path, oid: null}]}`: each path's file at the
/// commit, as text (lossy UTF-8), in the order asked; `oid: null` where there's no file. A file past
/// MAX_BLOB_TEXT, or past the total, has its oid and `text: null`. At most MAX_BLOBS paths.
fn blobs(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let paths: Vec<String> = o
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|p| p.trim_matches('/').to_owned()).collect())
        .unwrap_or_default();
    if paths.len() > MAX_BLOBS {
        return Ok(Out::Json(422, json!({"error": format!("at most {MAX_BLOBS} paths")})));
    }
    let root = g.find_commit(commit)?.tree()?;
    let mut total = 0usize;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let e = if path.is_empty() { None } else { root.lookup_entry_by_path(&path)? };
        let Some(e) = e.filter(|e| e.mode().is_blob()) else {
            files.push(json!({"path": path, "oid": null}));
            continue;
        };
        let id = e.object_id();
        let size = g.find_header(id)?.size() as usize;
        if size > MAX_BLOB_TEXT || total + size > MAX_BLOBS_TEXT {
            files.push(json!({"path": path, "oid": id.to_string(), "text": null}));
            continue;
        }
        total += size;
        let b = g.find_blob(id)?;
        files.push(json!({"path": path, "oid": id.to_string(), "text": b.data.to_str_lossy()}));
    }
    Ok(Out::Json(200, json!({ "files": files })))
}

/// `.githost/config`'s bytes past which it isn't read: as the push hooks' (pushhooks.rs).
pub(crate) const MAX_CONFIG: usize = 64 * 1024;

/// `{commit}` → `{config}`: `.githost/config` at the commit as config.rs parses it, or null where
/// there's none. One tree lookup and one blob.
pub(crate) fn config(g: &gix::Repository, o: &Value) -> Res<Value> {
    let commit = api::oid(o, "commit")?;
    let root = g.find_commit(commit)?.tree()?;
    let Some(e) = root.lookup_entry_by_path(".githost/config")?.filter(|e| e.mode().is_blob()) else {
        return Ok(json!({"config": null}));
    };
    if g.find_header(e.object_id())?.size() as usize > MAX_CONFIG {
        return Ok(json!({"config": {"error": "over 64 KiB"}}));
    }
    let b = g.find_blob(e.object_id())?;
    Ok(json!({"config": match std::str::from_utf8(&b.data) {
        Ok(s) => super::config::parse(s),
        Err(_) => json!({"error": "not UTF-8 text"}),
    }}))
}

/// Workflow files a commit carries, at most.
pub(crate) const MAX_WORKFLOWS: usize = 100;
/// Bytes of one workflow file, and of all of them, at most.
pub(crate) const MAX_WORKFLOW_BYTES: usize = 512 * 1024;
const MAX_WORKFLOWS_BYTES: usize = 4 << 20;

/// Changed paths an answer to `workflows` lists, at most: past it they're not known.
const MAX_CHANGED_PATHS: usize = 20_000;

/// `{commit, since?, fork_point?, changes?}` → `{files: [{path, content}], truncated, head, changed}`:
/// `.github/workflows/*.yml|*.yaml` at the commit (not subdirectories), sorted, as text. A file past
/// MAX_WORKFLOW_BYTES, or past the total, is left out and `truncated` set. A commit without the
/// directory has none.
///
/// `head` is the commit as GitHub's `github.event.head_commit` has it. `changed` is what the event
/// changed, for `paths:` filters, and is read only when some file says `paths` or `changes` asks: from `since`, or
/// with `fork_point` from where the commit left `since` (a pull request's), or from the first
/// parent without `since`. It's null when no file asks, and when it can't be known (`since` isn't
/// stored, or the change is past a cap), which passes every filter, as on GitHub.
pub(crate) fn workflows(g: &gix::Repository, o: &Value) -> Res<Value> {
    let id = api::oid(o, "commit")?;
    let commit = g.find_object(id)?.peel_to_commit()?;
    let tree = commit.tree()?;
    let mut files = Vec::new();
    let mut truncated = false;
    let mut asks = o["changes"].as_bool() == Some(true);
    let entry = tree.lookup_entry_by_path(".github/workflows")?;
    if let Some(e) = entry.filter(|e| e.mode().is_tree()) {
        let dir = g.find_tree(e.object_id())?;
        let mut total = 0;
        let mut names: Vec<(String, ObjectId)> = Vec::new();
        for e in dir.decode()?.entries.iter() {
            let n = e.filename.to_str_lossy().into_owned();
            if e.mode.is_blob() && (n.ends_with(".yml") || n.ends_with(".yaml")) {
                names.push((n, e.oid.to_owned()));
            }
        }
        names.sort();
        for (n, oid) in names {
            if files.len() >= MAX_WORKFLOWS {
                truncated = true;
                break;
            }
            // The size from the header first: a huge file is skipped without being loaded.
            let size = g.find_header(oid)?.size() as usize;
            if size > MAX_WORKFLOW_BYTES || total + size > MAX_WORKFLOWS_BYTES {
                truncated = true;
                continue;
            }
            let b = g.find_object(oid)?;
            total += b.data.len();
            asks = asks || memchr::memmem::find(&b.data, b"paths").is_some();
            files.push(json!({"path": format!(".github/workflows/{n}"), "content": String::from_utf8_lossy(&b.data)}));
        }
    }
    // `changed_of`: the commit whose change is counted, when it isn't the one the files are read at
    // (pull_request_target reads the default branch's tip, and counts its pull's head).
    let changed = match (asks, o["changed_of"].as_str()) {
        (false, _) => None,
        (true, None) => event_paths(g, &commit, o)?,
        (true, Some(of)) => match commit_named(g, of)? {
            Some(c) => event_paths(g, &c, o)?,
            None => None,
        },
    };
    Ok(json!({"files": files, "truncated": truncated, "head": head_commit(&commit)?, "changed": changed}))
}

/// A commit as GitHub's push event has it.
fn head_commit(c: &gix::Commit<'_>) -> Res<Value> {
    let d = c.decode()?;
    let who = |s: gix::actor::SignatureRef<'_>| json!({"name": s.name.to_str_lossy(), "email": s.email.to_str_lossy()});
    Ok(json!({
        "id": c.id.to_string(),
        "tree_id": d.tree().to_string(),
        "message": d.message.to_str_lossy(),
        "author": who(d.author()?),
        "committer": who(d.committer()?),
    }))
}

/// What `workflows` answers as `changed`.
fn event_paths(g: &gix::Repository, c: &gix::Commit<'_>, o: &Value) -> Res<Option<Vec<String>>> {
    let from = match o["since"].as_str() {
        Some(s) => {
            let Some(since) = commit_named(g, s)? else { return Ok(None) };
            if o["fork_point"].as_bool() == Some(true) {
                // Past compare's caps the change isn't known: None, as for a `since` not here.
                match merge_base(g, since.id, c.id) {
                    Ok(mb) => mb,
                    Err(_) => return Ok(None),
                }
            } else {
                Some(since.id)
            }
        }
        None => c.parent_ids().next().map(gix::Id::detach),
    };
    let paths = super::owners::paths_between(g, from, c.id, MAX_CHANGED_PATHS)?;
    Ok((paths.len() <= MAX_CHANGED_PATHS).then_some(paths))
}

/// The commit a request names by `hex`: None when it isn't a commit id here (the request named
/// it, so a code read has checked it against its packs already); a failed read is an error.
fn commit_named<'r>(g: &'r gix::Repository, hex: &str) -> Res<Option<gix::Commit<'r>>> {
    let Ok(id) = ObjectId::from_hex(hex.as_bytes()) else { return Ok(None) };
    match g.try_find_object(id)? {
        Some(obj) if obj.kind == gix::objs::Kind::Commit => Ok(Some(obj.into_commit())),
        _ => Ok(None),
    }
}

/// Most bytes of entries a git/trees answer holds before it says `truncated` (GitHub's: 7 MB).
pub(crate) const MAX_TREE_BYTES: usize = 7_000_000;

/// One git/trees entry as GitHub writes it, `{path, mode, type, sha, size?, url?}`. Byte for byte
/// what the gateway's `JSON.stringify` wrote before: the same key order, numbers and string escapes
/// (serde_json's escapes match JSON.stringify's for valid UTF-8, which `to_str_lossy` guarantees).
fn tree_entry_json(api: &str, path: &str, mode: gix::objs::tree::EntryMode, oid: &gix::oid, size: Option<u64>) -> Vec<u8> {
    let mut b = Vec::with_capacity(160 + api.len() + path.len());
    let s = |b: &mut Vec<u8>, v: &str| serde_json::to_writer(&mut *b, v).expect("string to a Vec");
    b.extend_from_slice(br#"{"path":"#);
    s(&mut b, path);
    let kind = api::kind_str(mode);
    write!(b, r#","mode":"{}","type":"{kind}","sha":"{oid}""#, api::mode_str(mode)).expect("write to a Vec");
    match kind {
        "blob" => {
            write!(b, r#","size":{},"url":"#, size.unwrap_or(0)).expect("write to a Vec");
            s(&mut b, &format!("{api}/git/blobs/{oid}"));
        }
        "tree" => {
            b.extend_from_slice(br#","url":"#);
            s(&mut b, &format!("{api}/git/trees/{oid}"));
        }
        _ => {}
    }
    b.push(b'}');
    b
}

/// GitHub's git/trees body for `tree`, written here so the gateway streams it through without
/// parsing. At most `max_entries` entries and `max_bytes` of them (GitHub's 100,000 and 7 MB);
/// past either it stops walking and says `truncated`, so neither the answer nor the work grows
/// with the tree. `api` is the repository's v3 base URL, `…/api/v3/repos/{o}/{r}`.
fn git_tree(g: &gix::Repository, tree: ObjectId, recursive: bool, api: &str, max_entries: usize, max_bytes: usize) -> Res<Vec<u8>> {
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut bytes = 0usize;
    let mut truncated = false;
    let mut stack = vec![(String::new(), tree)];
    'walk: while let Some((dir, tid)) = stack.pop() {
        let t = g.find_tree(tid)?;
        for e in t.decode()?.entries.iter() {
            if out.len() >= max_entries {
                truncated = true;
                break 'walk;
            }
            let n = e.filename.to_str_lossy();
            let p = if dir.is_empty() { n.into_owned() } else { format!("{dir}/{n}") };
            let size = if e.mode.is_blob() || e.mode.is_link() { Some(g.find_header(e.oid)?.size()) } else { None };
            let j = tree_entry_json(api, &p, e.mode, e.oid, size);
            if bytes + j.len() + 1 > max_bytes {
                truncated = true;
                break 'walk;
            }
            bytes += j.len() + 1;
            if recursive && e.mode.is_tree() {
                stack.push((p.clone(), e.oid.to_owned()));
            }
            out.push((p, j));
        }
    }
    if recursive {
        out.sort_by(|a, b| a.0.cmp(&b.0));
    }
    let mut b = Vec::with_capacity(96 + api.len() + bytes);
    let s = |b: &mut Vec<u8>, v: &str| serde_json::to_writer(&mut *b, v).expect("string to a Vec");
    b.extend_from_slice(br#"{"sha":""#);
    b.extend_from_slice(tree.to_string().as_bytes());
    b.extend_from_slice(br#"","url":"#);
    s(&mut b, &format!("{api}/git/trees/{tree}"));
    b.extend_from_slice(br#","tree":["#);
    for (i, (_, j)) in out.iter().enumerate() {
        if i > 0 {
            b.push(b',');
        }
        b.extend_from_slice(j);
    }
    write!(b, r#"],"truncated":{truncated}}}"#).expect("write to a Vec");
    Ok(b)
}

/// Objects by id, for GitHub's git database API.
/// `{oid, kind: "tree", recursive?, api}` → GitHub's git/trees body, `{sha, url, tree: [{path,
/// mode, type, sha, size?, url?}], truncated}`, at most `MAX_TREE` entries and `MAX_TREE_BYTES`, URLs under `api`
/// (a commit or tag id peels to its tree);
/// `{oid, kind: "blob", encoding?: "base64"}` → the blob's bytes (base64 text with `encoding`), with
/// `x-githost-oid` and `x-githost-size` (the decoded size), for the gateway to stream; 413 past
/// `MAX_BLOB`.
fn object(g: &gix::Repository, o: &Value) -> Res<Out> {
    let id = api::oid(o, "oid")?;
    let kind = o.get("kind").and_then(Value::as_str).unwrap_or("");
    // A blob past MAX_BLOB is refused from its header, before it is inflated.
    if kind == "blob"
        && let Ok(h) = g.find_header(id)
        && h.kind() == gix::object::Kind::Blob
        && h.size() > MAX_BLOB
    {
        return Ok(Out::Json(413, json!({"error": "blob too large", "size": h.size()})));
    }
    // A large blob counts against the builds' memory while it's read and answered (flight.rs).
    let permit = match g.find_header(id) {
        Ok(h) if kind == "blob" && h.kind() == gix::object::Kind::Blob => match crate::flight::blob_permit(h.size(), o.get("encoding").and_then(Value::as_str) == Some("base64")) {
            Ok(p) => p,
            Err(busy) => return Ok(api::busy_answer(&busy)),
        },
        _ => crate::flight::BlobPermit(None),
    };
    let Ok(obj) = g.find_object(id) else { return Ok(api::not_found("object")) };
    match kind {
        "blob" => {
            if obj.kind != gix::object::Kind::Blob {
                return Ok(api::not_found("blob"));
            }
            let size = obj.data.len();
            let data = match o.get("encoding").and_then(Value::as_str) {
                Some("base64") => base64(&obj.data).into_bytes(),
                _ => obj.detach().data,
            };
            Ok(Out::Blob { data, oid: id.to_string(), size, permit })
        }
        "tree" => {
            let Ok(tree) = obj.peel_to_tree() else { return Ok(api::not_found("tree")) };
            let recursive = o.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            let api_base = o.get("api").and_then(Value::as_str).unwrap_or("");
            Ok(Out::JsonBytes(git_tree(g, tree.id, recursive, api_base, MAX_TREE, MAX_TREE_BYTES)?))
        }
        _ => Ok(Out::Json(400, json!({"error": "kind must be tree or blob"}))),
    }
}

/// Largest README source rendered; past it the rest is cut (and `truncated` set).
pub(crate) const README_MAX: usize = 512 << 10;

/// The extensions GitHub renders as Markdown.
const MARKDOWN_EXT: [&str; 5] = [".md", ".markdown", ".mdown", ".mkdn", ".mkd"];

/// `{commit, path (a directory, default the root), links: {blob, tree, raw}}` →
/// `{path, name, oid, size, markup: "markdown"|"text", html, truncated}`, or 404 when the directory
/// has no README. The pick follows GitHub: `README.md` (any case, any Markdown extension) first,
/// then any other `README*` (rendered as text). `links` are URL templates with `{path}` (the
/// repository path, percent-encoded): relative links go to `tree` for directories and `blob`
/// otherwise, relative images to `raw`. Without templates, relative URLs are left as written.
///
/// With `file: true`, `path` may also name a Markdown file (any extension in `MARKDOWN_EXT`), which
/// is rendered the same way, its relative links resolved from its own directory; any other file is
/// a 422. Same bounds: one blob, at most `README_MAX` of it.
pub(crate) fn readme(g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let mut dir = api::clean_path(o);
    let is_md = |lower: &str| MARKDOWN_EXT.iter().any(|x| lower.ends_with(x));
    let found = if o.get("file").and_then(Value::as_bool) == Some(true)
        && !dir.is_empty()
        && let Some(e) = g.find_commit(commit)?.tree()?.lookup_entry_by_path(&dir)?
        && e.mode().is_blob()
    {
        let (parent, name) = dir.rsplit_once('/').map(|(p, n)| (p.to_owned(), n.to_owned())).unwrap_or((String::new(), dir.clone()));
        if !is_md(&name.to_ascii_lowercase()) {
            return Ok(Out::Json(422, json!({"error": "not a Markdown file"})));
        }
        dir = parent;
        Some((1, name, e.object_id()))
    } else {
        let Some(tree) = api::tree_at(g, commit, &dir)? else { return Ok(api::not_found("directory")) };
        let mut best: Option<(u8, String, ObjectId)> = None;
        for e in tree.decode()?.entries.iter() {
            if !e.mode.is_blob() {
                continue;
            }
            let name = e.filename.to_str_lossy();
            let lower = name.to_ascii_lowercase();
            let rank = match lower.strip_prefix("readme") {
                Some("") => 3,
                Some(ext) if MARKDOWN_EXT.contains(&ext) => 1,
                Some(ext) if ext.starts_with('.') => if ext == ".txt" { 2 } else { 4 },
                _ => continue,
            };
            if best.as_ref().is_none_or(|(r, n, _)| (rank, lower.as_str()) < (*r, n.to_ascii_lowercase().as_str())) {
                best = Some((rank, name.into_owned(), e.oid.to_owned()));
            }
        }
        best
    };
    let Some((rank, name, id)) = found else { return Ok(api::not_found("README")) };
    let blob = g.find_blob(id)?;
    let size = blob.data.len();
    let truncated = size > README_MAX;
    // Cut on a character boundary (a UTF-8 continuation byte is 0b10xxxxxx).
    let mut end = size.min(README_MAX);
    while end > 0 && end < size && blob.data[end] & 0xC0 == 0x80 {
        end -= 1;
    }
    let src = String::from_utf8_lossy(&blob.data[..end]);
    let path = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
    let template = |k: &str| o.get("links").and_then(|l| l.get(k)).and_then(Value::as_str).map(str::to_owned);
    let (blob_t, tree_t, raw_t) = (template("blob"), template("tree"), template("raw"));
    let root = g.find_commit(commit)?.tree_id()?.detach();
    let resolve = |url: &str, kind: markdown::Target| -> Option<String> {
        let target = markdown::join(&dir, url);
        let t = match kind {
            markdown::Target::Image => raw_t.as_ref()?,
            markdown::Target::Link => {
                let is_dir = target.is_empty()
                    || url.ends_with('/')
                    || or_missed(&format!("readme link {target}"), is_folder(g, root, &target)) == Some(true);
                if is_dir { tree_t.as_ref()? } else { blob_t.as_ref()? }
            }
        };
        Some(t.replace("{path}", &markdown::encode_path(&target)))
    };
    let (markup, html) = if rank == 1 { ("markdown", markdown::render(&src, &resolve)) } else { ("text", markdown::plain(&src)) };
    Ok(Out::Json(200, json!({"path": path, "name": name, "oid": id.to_string(), "size": size,
        "markup": markup, "html": html, "truncated": truncated})))
}

/// Whether `path` under the tree `root` names a folder, said by the trees on the way alone: nothing is under a file, so
/// one in the middle of a path isn't read (by_range.rs `readme` holds only the trees).
fn is_folder(g: &gix::Repository, root: ObjectId, path: &str) -> Res<bool> {
    let mut at = root;
    for name in path.split('/').filter(|n| !n.is_empty()) {
        match g.find_tree(at)?.lookup_entry_by_path(name)? {
            Some(e) if e.mode().is_tree() => at = e.object_id(),
            _ => return Ok(false),
        }
    }
    Ok(true)
}

/// FNV-1a, for cache file names (the file records what it's for, and is checked on read).
fn fnv(s: &[u8]) -> u64 {
    s.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3))
}

fn cache_dir(cfg: &Cfg, repo: &str, what: &str) -> PathBuf {
    cfg.data.join(repo).join("cache").join(what)
}

/// Write `data` to `path` atomically (temp file and rename).
fn write_atomic(path: &std::path::Path, data: &[u8]) -> Res<()> {
    std::fs::create_dir_all(path.parent().ok_or("bad path")?)?;
    let tmp = path.with_extension(format!("tmp-{}", super::unique_id()));
    std::fs::File::create(&tmp)?.write_all(data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// `{commit, path, ranges?: [[start, end]] (1-based, inclusive)}` →
/// `{commit, path, lines, ranges: [{start, lines, commit, origStart, origPath}], commits: {oid: commit}}`.
/// Every line of the file at `commit` is in exactly one range (or of the requested ranges).
/// Cached on disk by (commit, path, ranges): a commit's blame never changes.
fn blame(cfg: &Cfg, repo: &str, g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let path = api::clean_path(o);
    let ranges: Vec<(u32, u32)> = match o.get("ranges") {
        None | Some(Value::Null) => vec![],
        Some(v) => serde_json::from_value::<Vec<(u32, u32)>>(v.clone()).map_err(|_| "ranges must be [[start, end], ...]")?,
    };
    if ranges.iter().any(|&(a, b)| a == 0 || b < a) {
        return Ok(Out::Json(400, json!({"error": "ranges are 1-based and inclusive: [[start, end], ...]"})));
    }
    // Before the cache: what was kept for a commit since removed isn't served.
    let root = g.find_commit(commit)?.tree()?;
    let what = format!("{path}\0{ranges:?}");
    let file = cache_dir(cfg, repo, "blame").join(commit.to_string()).join(format!("{:016x}.json", fnv(what.as_bytes())));
    if let Ok(data) = std::fs::read(&file)
        && let Ok(v) = serde_json::from_slice::<Value>(&data)
        && v["path"].as_str() == Some(path.as_str())
        && v["key"].as_str() == Some(what.as_str())
    {
        let mut v = v;
        v.as_object_mut().map(|m| m.remove("key"));
        v["cached"] = json!(true);
        return Ok(Out::Json(200, v));
    }
    let id = match root.lookup_entry_by_path(&path)? {
        Some(e) if e.mode().is_blob() => e.object_id(),
        _ => return Ok(api::not_found("file")),
    };
    let size = g.find_header(id)?.size();
    if size > MAX_BLAME_BYTES {
        return Ok(Out::Json(422, json!({
            "error": format!("Too large: {path} is {size} bytes, and blame reads files up to {MAX_BLAME_BYTES} bytes."),
            "cap": "size", "size": size,
        })));
    }
    // A binary file has no lines to blame: said as a 422, not gix's error, which is a 500.
    if api::is_binary(&g.find_blob(id)?.data) {
        return Ok(Out::Json(422, blame_binary(&path)));
    }
    let mut opts = gix::repository::blame_file::Options { rewrites: Some(Default::default()), ..Default::default() };
    if !ranges.is_empty() {
        opts.ranges = gix::blame::BlameRanges::from_one_based_inclusive_ranges(ranges.iter().map(|&(a, b)| a..=b).collect())?;
    }
    let t = std::time::Instant::now();
    let caps = Caps::new(g, BLAME_TIME, BLAME_COMMITS);
    let res = caps.blame(g, path.as_bytes().as_bstr(), commit, opts);
    // Checked before the result: a capped read ends the blame whether gix reports it or not.
    if let Some(cap) = caps.hit.get() {
        eprintln!("blame {repo} {path}: over the {cap:?} cap after {} commits, {:?}", caps.commits.get(), t.elapsed());
        return Ok(Out::Json(422, blame_capped(&path, cap, caps.commits.get(), t.elapsed())));
    }
    let out = match res {
        Ok(out) => out,
        // A version of it further back was binary. gix says so only in its message (gix-blame 0.21).
        Err(e) if e.to_string().contains("a diff resource is binary") => return Ok(Out::Json(422, blame_binary(&path))),
        Err(e) => return Err(e),
    };
    let lines = if out.blob.is_empty() { 0 } else { out.blob.lines_with_terminator().count() };
    let mut commits = serde_json::Map::new();
    let mut hunks = Vec::with_capacity(out.entries.len());
    for e in &out.entries {
        let id = e.commit_id.to_string();
        if !commits.contains_key(&id) {
            commits.insert(id.clone(), api::commit_json(&g.find_commit(e.commit_id)?)?);
        }
        hunks.push(json!({
            "start": e.start_in_blamed_file + 1, "lines": e.len.get(), "commit": id,
            "origStart": e.start_in_source_file + 1,
            "origPath": e.source_file_name.as_ref().map_or(path.clone(), |p| p.to_str_lossy().into_owned()),
        }));
    }
    let s = &out.statistics;
    let mut v = json!({"commit": commit.to_string(), "path": path, "lines": lines, "ranges": hunks,
        "commits": commits, "stats": {"commitsTraversed": s.commits_traversed, "blobsDiffed": s.blobs_diffed,
        "ms": t.elapsed().as_millis() as u64}, "key": what});
    // Not kept when the walk missed an object: `handle` runs it again over every pack, and that
    // answer is the one to keep.
    if !MISSED.get() {
        write_atomic(&file, &serde_json::to_vec(&v)?).ok();
    }
    v.as_object_mut().map(|m| m.remove("key"));
    v["cached"] = json!(false);
    Ok(Out::Json(200, v))
}

/// The 422 body of a blame of a binary file, or of one that was binary further back in its history.
fn blame_binary(path: &str) -> Value {
    json!({"error": format!("Binary: {path} is a binary file, or was one in its history, so it has no lines to blame.")})
}

/// Blame's caps, as GitHub times blame out: past either, blame stops and answers 422 with the
/// cap it hit. Commits read bound both time and memory (at 1M commits an uncapped blame of a
/// line that never changed took 43–95 s and +4.6 GB of engine: ~4.6 KB per commit walked).
const BLAME_TIME: std::time::Duration = std::time::Duration::from_secs(10);
const BLAME_COMMITS: usize = 50_000;

/// The 422 body of a capped blame: GitHub's "Timeout", which cap, and how to narrow it.
fn blame_capped(path: &str, cap: Cap, walked: usize, took: std::time::Duration) -> Value {
    timeout_json(
        &format!("blame of {path}"),
        (cap, BLAME_TIME, BLAME_COMMITS, walked, took),
        "Narrow it: blame a range of lines (ranges=10-20), or a range of commits by starting from an older one (ref=<commit>).",
    )
}

/// A capped walk's 422 body, as GitHub times out: `Timeout: <what> took too long to compute
/// (<which cap>). <advice>`, plus `{cap: "time"|"commits", commitsTraversed, ms}`.
pub(crate) fn timeout_json(what: &str, (cap, time, max, walked, took): (Cap, std::time::Duration, usize, usize, std::time::Duration), advice: &str) -> Value {
    let (name, why) = match cap {
        Cap::Time => ("time", format!("it took longer than {} s", time.as_secs())),
        Cap::Commits => ("commits", format!("it walked more than {max} commits of history")),
    };
    json!({
        "error": format!("Timeout: {what} took too long to compute ({why}). {advice}"),
        "cap": name, "commitsTraversed": walked, "ms": took.as_millis() as u64,
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Cap {
    Time,
    Commits,
}

/// The repository's objects, counting the commits blame reads and refusing reads past a cap,
/// which ends gix's blame with an error (it has no interrupt of its own).
pub(crate) struct Caps {
    started: std::time::Instant,
    time: std::time::Duration,
    deadline: std::time::Instant,
    max_commits: usize,
    commits: std::cell::Cell<usize>,
    hit: std::cell::Cell<Option<Cap>>,
    odb: gix::OdbHandle,
}

impl Caps {
    pub(crate) fn new(g: &gix::Repository, time: std::time::Duration, max_commits: usize) -> Self {
        let odb = g.objects.clone();
        let started = std::time::Instant::now();
        Caps { started, time, deadline: started + time, max_commits, commits: 0.into(), hit: None.into(), odb }
    }

    /// The 422 body if a cap was hit (whether or not the walk reported the refused read).
    pub(crate) fn timeout(&self, what: &str, advice: &str) -> Option<Value> {
        let cap = self.hit.get()?;
        eprintln!("{what}: over the {cap:?} cap after {} commits, {:?}", self.commits.get(), self.started.elapsed());
        Some(timeout_json(what, (cap, self.time, self.max_commits, self.commits.get(), self.started.elapsed()), advice))
    }

    /// `g.blame_file`, through the caps.
    fn blame(&self, g: &gix::Repository, path: &gix::bstr::BStr, commit: ObjectId, o: gix::repository::blame_file::Options) -> Res<gix::blame::Outcome> {
        let options = gix::blame::Options {
            diff_algorithm: match o.diff_algorithm {
                Some(a) => a,
                None => g.diff_algorithm()?,
            },
            ranges: o.ranges,
            since: o.since,
            rewrites: o.rewrites,
            debug_track_path: false,
        };
        let mut cache = g.diff_resource_cache_for_tree_diff()?;
        Ok(gix::blame::file(self, gix::blame::Start::Commit(commit), g.commit_graph_if_enabled()?, &mut cache, path, options)?)
    }

    fn stop(&self, cap: Cap) -> gix::Error {
        self.hit.set(Some(cap));
        gix::Error::from_error(std::io::Error::other(format!("blame over its {cap:?} cap")))
    }
}

impl gix::objs::Find for Caps {
    fn try_find<'a>(&self, id: &gix::oid, buffer: &'a mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'a>>> {
        if let Some(cap) = self.hit.get() {
            return Err(self.stop(cap));
        }
        if std::time::Instant::now() > self.deadline {
            return Err(self.stop(Cap::Time));
        }
        let found = self.odb.try_find(id, buffer)?;
        if found.is_none() {
            // gix's commit graph takes a parent it can't find as no parent (a merge base walk
            // answers "none" for it): noted, so a narrowed read runs again over every pack.
            let _: Option<()> = or_missed("a walk", Err(format!("{id} not found")));
        }
        if found.as_ref().is_some_and(|d| d.kind == gix::objs::Kind::Commit) {
            self.commits.set(self.commits.get() + 1);
            if self.commits.get() > self.max_commits {
                return Err(self.stop(Cap::Commits));
            }
        }
        Ok(found)
    }
}

impl gix::objs::FindHeader for Caps {
    fn try_header(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>> {
        self.odb.try_header(id)
    }
}

/// `{commit, format: "tar.gz"|"zip", prefix, force?}` → `{key, bytes, cached}`.
/// The archive is written to R2 under `<repo>/archive-<tree>-<prefix hash>.<ext>` (the gateway
/// keeps it under `tmp/`, which expires), and remembered on disk: the same tree and prefix
/// reuse it until ARCHIVE_TTL. `force` rebuilds (the gateway found the object gone).
fn archive(cfg: &Cfg, repo: &str, g: &gix::Repository, o: &Value) -> Res<Out> {
    let commit = api::oid(o, "commit")?;
    let (format, ext) = match o.get("format").and_then(Value::as_str) {
        Some("tar.gz") => (gix_archive::Format::TarGz { compression_level: None }, "tar.gz"),
        Some("zip") => (gix_archive::Format::Zip { compression_level: None }, "zip"),
        _ => return Ok(Out::Json(400, json!({"error": "format must be tar.gz or zip"}))),
    };
    let prefix = o.get("prefix").and_then(Value::as_str).unwrap_or("");
    if prefix.split('/').any(|p| p == ".." || p == ".") || prefix.starts_with('/') || prefix.len() > 300 {
        return Ok(Out::Json(400, json!({"error": "bad prefix"})));
    }
    let prefix = if prefix.is_empty() || prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
    let force = o.get("force").and_then(Value::as_bool).unwrap_or(false);
    let c = g.find_commit(commit)?;
    let tree = c.tree_id()?.detach();
    let name = format!("archive-{tree}-{:016x}.{ext}", fnv(prefix.as_bytes()));
    let key = format!("{repo}/{name}");
    let marker = cache_dir(cfg, repo, "archives").join(&name);
    if !force
        && let Ok(m) = std::fs::metadata(&marker)
        && m.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < ARCHIVE_TTL)
        && let Ok(bytes) = std::fs::read_to_string(&marker).map(|s| s.trim().parse::<u64>())
        && let Ok(bytes) = bytes
    {
        return Ok(Out::Json(200, json!({"key": key, "bytes": bytes, "cached": true})));
    }
    if let Some(over) = archive_over(g, tree, MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_BYTES)? {
        return Ok(Out::Json(413, over));
    }
    // Streamed to R2 in parts as it is written (`Upload`): no copy on disk.
    let bytes = {
        let (stream, _index) = g.worktree_stream(tree)?;
        let mut up = super::Upload::new(cfg, &format!("{}/internal/packs/{key}", cfg.gateway), &key);
        let opts = gix_archive::Options {
            format,
            tree_prefix: if prefix.is_empty() { None } else { Some(prefix.clone().into()) },
            modification_time: commit_time(&c),
        };
        let stop = std::sync::atomic::AtomicBool::new(false);
        g.worktree_archive(stream, Forward { inner: &mut up, at: 0 }, gix::progress::Discard, &stop, opts)?;
        up.finish()?
    };
    write_atomic(&marker, bytes.to_string().as_bytes())?;
    Ok(Out::Json(200, json!({"key": key, "bytes": bytes, "cached": false})))
}

/// The 413 body when a tree is past an archive's caps (entries or bytes, from object headers), or
/// None. Stops at the first cap passed, so it reads at most `max_entries` + 1 entries.
fn archive_over(g: &gix::Repository, tree: ObjectId, max_entries: usize, max_bytes: u64) -> Res<Option<Value>> {
    let (mut entries, mut bytes) = (0usize, 0u64);
    let mut stack = vec![tree];
    while let Some(tid) = stack.pop() {
        let t = g.find_tree(tid)?;
        for e in t.decode()?.entries.iter() {
            entries += 1;
            if e.mode.is_tree() {
                stack.push(e.oid.to_owned());
            } else if e.mode.is_blob() || e.mode.is_link() {
                bytes += g.find_header(e.oid)?.size();
            }
            if entries > max_entries || bytes > max_bytes {
                return Ok(Some(json!({
                    "error": format!("Too large: an archive holds at most {max_entries} entries and {max_bytes} bytes; clone the repository instead."),
                    "cap": if entries > max_entries { "entries" } else { "bytes" },
                    "entriesRead": entries,
                })));
            }
        }
    }
    Ok(None)
}

/// A writer gix's archive call accepts (it asks for `Seek`, for zip) that only goes forward:
/// rawzip writes each entry's sizes in a data descriptor after its data and never seeks, and
/// tar.gz is a stream. It answers where it is, and refuses any real seek, so a gix that starts
/// seeking fails the archive instead of writing a wrong one.
struct Forward<W> {
    inner: W,
    at: u64,
}

impl<W: std::io::Write> std::io::Write for Forward<W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(data)?;
        self.at += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<W> std::io::Seek for Forward<W> {
    fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
        match to {
            std::io::SeekFrom::Current(0) => Ok(self.at),
            std::io::SeekFrom::Start(n) if n == self.at => Ok(self.at),
            _ => Err(std::io::Error::other("archive: the writer streams to R2 and can't seek")),
        }
    }
}

pub(crate) fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for ch in data.chunks(3) {
        let n = (ch[0] as u32) << 16 | (*ch.get(1).unwrap_or(&0) as u32) << 8 | *ch.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if ch.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if ch.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

/// Most documents one `markdown` call renders, and the most bytes of each (longer ones are cut).
/// A pull request's page is its body, a page of 100 reviews and one of 100 review comments, each
/// cut where it suggests a change (apps/gateway/src/bodies.ts): 512 leaves room for that.
const MAX_DOCS: usize = 512;
/// Most commit id prefixes one `markdown` call resolves.
const MAX_SHAS: usize = 100;
const MAX_DOC: usize = 128 * 1024;

/// `{docs: [markdown], github?: [index]}` → `{html: [html]}` (`github`: the docs copied from there): each rendered as a README is (CommonMark plus GitHub's
/// extensions, sanitized), relative links left as written. At most MAX_DOCS, each cut at MAX_DOC.
fn markdown_docs(o: &Value, refs: Option<&markdown::Refs>) -> Value {
    let github: Vec<u64> = o.get("github").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_u64).collect();
    let copied = refs.filter(|_| !github.is_empty()).map(|r| markdown::Refs { from_github: true, ..r.clone() });
    let html: Vec<String> = o
        .get("docs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_DOCS)
        .enumerate()
        .map(|(i, d)| {
            let s = d.as_str().unwrap_or("");
            let mut end = s.len().min(MAX_DOC);
            while !s.is_char_boundary(end) {
                end -= 1;
            }
            let refs = if github.contains(&(i as u64)) { copied.as_ref() } else { refs };
            markdown::render_with(&s[..end], &|_, _| None, refs)
        })
        .collect();
    json!({ "html": html })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_orders_versions_by_value() {
        use std::cmp::Ordering::*;
        assert_eq!(natural("v1.10.0", "v1.9.0"), Greater);
        assert_eq!(natural("v1.0.0", "v0.9.0"), Greater);
        assert_eq!(natural("v2", "v2"), Equal);
        assert_eq!(natural("v2", "v2.1"), Less);
        assert_eq!(natural("release-007", "release-7"), Greater);
        assert_eq!(natural("alpha", "beta"), Less);
        let mut tags = vec!["v0.9.0", "v1.10.0", "v1.0.0", "v1.9.0"];
        tags.sort_by(|a, b| natural(b, a));
        assert_eq!(tags, ["v1.10.0", "v1.9.0", "v1.0.0", "v0.9.0"]);
    }

    /// Long enough to highlight a test's file on a busy machine: what waits goes on as soon as it's done.
    const A_MINUTE: std::time::Duration = std::time::Duration::from_secs(60);

    /// `CodeAction` names (apps/engine/src/engine.ts) that code::handle doesn't serve, each with
    /// why. Adding a name to the union means an arm, or a line here.
    const NOT_HERE: &[(&str, &str)] = &[
        ("search", "its own route, /repos/:r/search/:op (main.rs)"),
        ("suggest", "writes a commit: the same as merge"),
        ("tree-delta", "the mirror's, served by api::handle only"),
    ];

    /// A merge writes its pack only with the `write` EngineDomain passes on a push grant, for its
    /// own repository, and a key under it: a read's body (no `write`) is refused before any work.
    #[test]
    fn a_merge_without_its_repositorys_write_is_refused() {
        let cfg = Cfg {
            data: std::env::temp_dir().join(format!("code-merge-{}", std::process::id())),
            gateway: String::new(),
            inbound: String::new(),
            egress: String::new(),
            grants: std::sync::Arc::default(),
            fill: std::sync::Arc::default(),
            wait: crate::flight::WAIT_CAP,
        };
        let status = |body: Value| match handle(&cfg, "merge", &serde_json::to_vec(&body).unwrap(), None) {
            Out::Json(s, _) => s,
            _ => 0,
        };
        let (ours, theirs) = ("1".repeat(40), "2".repeat(40));
        let at = |write: Value, key: &str| json!({"repo": "m1", "packs": [], "write": write, "key": key, "ours": ours, "theirs": theirs});
        assert_eq!(status(at(Value::Null, "m1/1-merge.pack")), 403, "a read's body");
        assert_eq!(status(at(json!("m2"), "m1/1-merge.pack")), 403, "another repository's write");
        assert_eq!(status(at(json!("m1"), "m2/1-merge.pack")), 403, "a key outside the write");
        // Past the gate, the merge itself: its commits aren't here (500), but it ran.
        assert_eq!(status(at(json!("m1"), "m1/1-merge.pack")), 500);
        std::fs::remove_dir_all(&cfg.data).ok();
    }

    /// Every name in the `CodeAction` union has an arm in code::handle or a reason in NOT_HERE: a
    /// missing arm answers 404 "unknown action" to callers whose unit suites see only a fake engine
    /// (dirs, mergeability and tags once did).
    #[test]
    fn every_code_action_has_an_arm_or_a_reason() {
        let ts = include_str!("../../../apps/engine/src/engine.ts");
        let start = ts.find("export type CodeAction =").expect("CodeAction in engine.ts");
        let union = &ts[start + "export type CodeAction =".len()..];
        let union = &union[..union.find(';').expect("CodeAction's end")];
        let names: Vec<&str> = union.split('|').map(|s| s.trim().trim_matches('"')).filter(|s| !s.is_empty()).collect();
        assert!(
            names.iter().all(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')),
            "CodeAction parsed as plain names: {names:?}"
        );
        assert!(names.contains(&"tree") && names.contains(&"dirs"), "read the union: {names:?}");
        for (n, _) in NOT_HERE {
            assert!(names.contains(n), "NOT_HERE names {n}, which CodeAction doesn't");
        }
        let cfg = Cfg {
            data: std::env::temp_dir().join(format!("code-arms-{}", std::process::id())),
            gateway: String::new(),
            inbound: String::new(),
            egress: String::new(),
            grants: std::sync::Arc::default(),
            fill: std::sync::Arc::default(),
            wait: crate::flight::WAIT_CAP,
        };
        // An empty repository and no params: each action may refuse its input, but none may be
        // unknown.
        let unknown = |n: &str| match handle(&cfg, n, br#"{"repo":"arms","packs":[]}"#, None) {
            Out::Json(404, v) => v["error"] == "unknown action",
            _ => false,
        };
        assert!(unknown("no-such-action"), "the check itself sees an unknown action");
        let missing: Vec<&&str> = names.iter().filter(|n| !NOT_HERE.iter().any(|(m, _)| m == *n) && unknown(n)).collect();
        let served: Vec<&&str> = NOT_HERE.iter().map(|(n, _)| n).filter(|n| !unknown(n)).collect();
        std::fs::remove_dir_all(&cfg.data).ok();
        assert!(missing.is_empty(), "CodeAction names with no arm in code::handle and no reason: {missing:?}");
        assert!(served.is_empty(), "NOT_HERE names code::handle serves: {served:?}");
    }

    #[test]
    fn patch_hl_follows_both_sides() {
        let tok = |t: &str| json!([["t-k", t]]);
        let old = vec![tok("a"), tok("b"), tok("c")];
        let new = vec![tok("a"), tok("B"), tok("c"), tok("d")];
        let patch = "@@ -1,3 +1,4 @@\n a\n-b\n+B\n c\n+d\n\\ No newline at end of file\n";
        let v = patch_hl(patch, Some(&old), Some(&new));
        let v = v.as_array().unwrap();
        assert_eq!(v.len(), 7);
        assert!(v[0].is_null() && v[6].is_null());
        assert_eq!(v[1], tok("a"));
        assert_eq!(v[2], tok("b"));
        assert_eq!(v[3], tok("B"));
        assert_eq!(v[5], tok("d"));
        // Tokens that don't spell the line are dropped, and a file with none has no hl.
        assert!(patch_hl("@@ -1 +1 @@\n-x\n+y\n", Some(&old), Some(&new)).is_null());
        assert!(patch_hl(patch, None, None).is_null());
    }

    /// tree-commits' answer for `path` at `commit`: each name's commit, and complete.
    fn last_commits(g: &gix::Repository, commit: ObjectId, path: &str, max_scan: Option<u64>) -> (HashMap<String, String>, bool, Value) {
        let mut o = json!({"commit": commit.to_string(), "path": path});
        if let Some(n) = max_scan {
            o["maxScan"] = json!(n);
        }
        let Out::Json(200, v) = tree_commits(g, &o).unwrap() else { panic!("not a 200") };
        let entries = v["entries"].as_object().unwrap().iter().map(|(k, x)| (k.clone(), x.as_str().unwrap().to_owned())).collect();
        for id in v["entries"].as_object().unwrap().values() {
            assert!(v["commits"][id.as_str().unwrap()].is_object(), "each commit is answered once, in commits");
        }
        (entries, v["complete"].as_bool().unwrap(), v["before"].clone())
    }

    #[test]
    fn tree_commits_names_each_rows_last_change() {
        let r = crate::merge::tests::Repo::new("tree-commits");
        let a = r.commit("a.txt", "1", "a");
        let b = r.commit("docs/b.md", "1", "b");
        let c = r.commit("a.txt", "2", "a again");
        let d = r.commit("docs/c.md", "1", "c");
        let g = r.open();
        let (root, complete, before) = last_commits(&g, d, "", None);
        assert!(complete && before.is_null());
        assert_eq!(root["a.txt"], c.to_string());
        assert_eq!(root["docs"], d.to_string(), "a directory's last change is its newest file's");
        let (docs, complete, _) = last_commits(&g, d, "docs", None);
        assert!(complete);
        assert_eq!(docs["b.md"], b.to_string());
        assert_eq!(docs["c.md"], d.to_string());
        let _ = a;
    }

    #[test]
    fn tree_commits_follows_the_parent_a_merge_kept() {
        // A side branch changes x.txt later than main does, and the merge keeps main's x.txt: git
        // log -1 -- x.txt names main's commit, not the side's newer one the merge discarded.
        let r = crate::merge::tests::Repo::new("tree-commits-merge");
        r.commit("x.txt", "base", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("y.txt", "side", "side y");
        r.git(&["checkout", "-q", "main"]);
        let main_x = r.commit("x.txt", "main", "main x");
        r.git(&["checkout", "-q", "side"]);
        r.commit("x.txt", "side", "side x, later");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "-X", "ours", "--no-edit", "side"]);
        r.commit("z.txt", "after", "after the merge");
        let tip = r.head();
        let g = r.open();
        let (rows, complete, _) = last_commits(&g, tip, "", None);
        assert!(complete);
        assert_eq!(rows["x.txt"], main_x.to_string());
        let logged = r.git(&["log", "-1", "--format=%H", "--", "x.txt"]);
        assert_eq!(rows["x.txt"], logged.trim());
        let logged_y = r.git(&["log", "-1", "--format=%H", "--", "y.txt"]);
        assert_eq!(rows["y.txt"], logged_y.trim());
    }

    /// `noMerges`: the log walks through a merge to both its sides' commits but doesn't list it, and
    /// the commits it joined name it.
    #[test]
    fn log_leaves_merges_out_when_asked() {
        let r = crate::merge::tests::Repo::new("log-no-merges");
        r.commit("x.txt", "0", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        r.commit("y.txt", "side", "side y");
        r.commit("z.txt", "side", "side z");
        r.git(&["checkout", "-q", "main"]);
        r.commit("x.txt", "1", "main x");
        r.git(&["merge", "-q", "--no-ff", "--no-edit", "side"]);
        let tip = r.head().to_string();
        let g = r.open();
        let page = |o: serde_json::Value| crate::api::log_page(&g.objects, &g.objects, &o).unwrap();
        let subject = |c: &serde_json::Value| c["message"].as_str().unwrap().lines().next().unwrap().to_string();
        let all = page(serde_json::json!({"start": [tip]}));
        assert_eq!(all.len(), 5);
        assert!(subject(&all[0]).starts_with("Merge branch"));
        let plain = page(serde_json::json!({"start": [tip], "noMerges": true}));
        let mut subjects: Vec<_> = plain.iter().map(subject).collect();
        subjects.sort();
        assert_eq!(subjects, ["base", "main x", "side y", "side z"]);
        // Only the side's commits landed in the merge: main's own were on main already.
        let landed: Vec<_> = plain.iter().map(|c| (subject(c), c.get("landedIn").and_then(|v| v.as_str()).map(str::to_owned))).collect();
        let want = |s: &str| landed.iter().find(|(x, _)| x == s).unwrap().1.clone();
        assert_eq!(want("side y").as_deref(), Some(tip.as_str()));
        assert_eq!(want("side z").as_deref(), Some(tip.as_str()));
        assert_eq!(want("main x"), None);
        assert_eq!(want("base"), None);
    }

    /// `hide`: a landing's own commits, through a merge, without what the branch already had; and no
    /// answer rather than a part of one when there are more than the walk's cap.
    #[test]
    fn history_hides_what_the_old_tip_reaches() {
        let r = crate::merge::tests::Repo::new("history-hide");
        r.commit("x.txt", "0", "base");
        let old = r.commit("x.txt", "1", "main x");
        r.git(&["checkout", "-q", "-b", "side", "HEAD~1"]);
        r.commit("y.txt", "side", "side y");
        let side_x = r.commit("x.txt", "1", "side x, the same");
        let side_x2 = r.commit("x.txt", "2", "side x again");
        r.git(&["checkout", "-q", "main"]);
        // Both sides changed x.txt: the merge takes the side's.
        r.git(&["merge", "-q", "--no-ff", "--no-edit", "-X", "theirs", "side"]);
        let new = r.head();
        let g = r.open();
        let ask = |more: Value| {
            let mut o = json!({"start": [new.to_string()], "path": "x.txt"});
            o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            let v = history(&g, &o).unwrap();
            let oids: Vec<String> = v["commits"].as_array().unwrap().iter().map(|c| c["oid"].as_str().unwrap().to_owned()).collect();
            (oids, v["next"].clone())
        };
        let hide = json!([old.to_string()]);
        let (got, next) = ask(json!({"hide": hide}));
        assert_eq!((got, next), (vec![side_x2.to_string(), side_x.to_string()], Value::Null));
        let (all, _) = ask(json!({}));
        assert!(all.len() > 2, "{all:?}");
        let (none, next) = ask(json!({"hide": hide, "maxScan": 2}));
        assert_eq!((none.len(), next), (0, json!("")));
    }

    /// A time's and a person's commits fill their pages from past the ones left out, with a path and without.
    #[test]
    fn history_keeps_a_time_and_a_person() {
        let r = crate::merge::tests::Repo::new("history-filter");
        let start = 1_700_000_000_i64;
        let made: Vec<String> = (0..12)
            .map(|i| {
                r.write("x.txt", &i.to_string());
                r.git(&["add", "-A"]);
                let email = if i % 5 == 0 { "7+Mona@noreply.githost.test" } else { "kai@example.com" };
                r.git_as(&["commit", "-q", "-m", "one more"], email, Some(start + i * 60));
                r.head().to_string()
            })
            .collect();
        let g = r.open();
        let ms = |i: i64| (start + i * 60) * 1000;
        for path in ["", "x.txt"] {
            let ask = |more: Value| {
                let mut o = json!({"start": [made[11]], "path": path});
                o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
                let v = history(&g, &o).unwrap();
                let at: Vec<usize> =
                    v["commits"].as_array().unwrap().iter().map(|c| made.iter().position(|m| c["oid"] == json!(m)).unwrap()).collect();
                (at, v["next"].clone())
            };
            assert_eq!(ask(json!({"since": ms(3), "until": ms(5)})), (vec![5, 4, 3], Value::Null));
            // Full, with nothing left that's new enough: no page after it.
            assert_eq!(ask(json!({"since": ms(3), "until": ms(5), "limit": 3})), (vec![5, 4, 3], Value::Null));
            for asked in ["7+mona@noreply.githost.test", "7+*@noreply.githost.test"] {
                assert_eq!(ask(json!({"authors": [asked], "committers": ["7+*"]})), (vec![10, 5, 0], Value::Null), "{asked}");
                let (first, next) = ask(json!({"authors": [asked], "limit": 2}));
                assert_eq!(first, [10, 5]);
                assert_eq!(ask(json!({"authors": [asked], "limit": 2, "cursor": next})).0, [0]);
                assert_eq!(ask(json!({"authors": [asked], "limit": 1, "skip": 1})).0, [5]);
            }
            assert_eq!(ask(json!({"authors": ["mona@noreply.githost.test"]})), (vec![], Value::Null));
            assert_eq!(ask(json!({"authors": []})), (vec![], Value::Null));
            // It stops at the walk's cap, and goes on from there.
            let (none, next) = ask(json!({"until": ms(2), "maxScan": 4}));
            assert_eq!(none.len(), 0);
            assert_eq!(ask(json!({"until": ms(2), "cursor": next})).0, [2, 1, 0]);
        }
        // Through a merge by somebody else, to a match only its second parent leads to.
        r.git(&["checkout", "-q", "-b", "side"]);
        r.write("y.txt", "side");
        r.git(&["add", "-A"]);
        r.git_as(&["commit", "-q", "-m", "side"], "lin@example.com", Some(start + 20 * 60));
        let side = r.head().to_string();
        r.git(&["checkout", "-q", "-"]);
        r.git_as(&["merge", "-q", "--no-ff", "--no-edit", "side"], "kai@example.com", Some(start + 30 * 60));
        let g = r.open();
        for path in ["", "y.txt"] {
            let v = history(&g, &json!({"start": [r.head().to_string()], "path": path, "authors": ["lin@example.com"]})).unwrap();
            assert_eq!((v["commits"].as_array().unwrap().len(), &v["commits"][0]["oid"]), (1, &json!(side)), "{path}");
        }
    }

    #[test]
    fn workflows_answer_the_head_commit_and_what_changed_when_a_file_asks() {
        let r = crate::merge::tests::Repo::new("workflows-changed");
        r.commit(".github/workflows/ci.yml", "on: push\n", "plain");
        let g = r.open();
        let plain = workflows(&g, &json!({"commit": r.head().to_string()})).unwrap();
        assert_eq!(plain["files"][0]["path"], ".github/workflows/ci.yml");
        assert_eq!(plain["head"]["message"].as_str().unwrap().trim(), "plain");
        assert_eq!(plain["head"]["id"], r.head().to_string());
        assert!(plain["changed"].is_null(), "no file says paths, so nothing is compared");

        let base = r.commit(".github/workflows/ci.yml", "on: {push: {paths: [src/**]}}\n", "asks");
        r.git(&["checkout", "-q", "-b", "side"]);
        let first = r.commit("src-a.txt", "a", "a");
        r.commit("src-b.txt", "b", "b");
        let side = r.head().to_string();
        r.git(&["checkout", "-q", "main"]);
        let moved = r.commit("other.txt", "o", "main moves");
        let g = r.open();
        let ask = |o: Value| workflows(&g, &o).unwrap()["changed"].clone();
        // A push: from where the branch was, or from the parent when it's new.
        assert_eq!(ask(json!({"commit": side, "since": base.to_string()})), json!(["src-a.txt", "src-b.txt"]));
        assert_eq!(ask(json!({"commit": side, "since": first.to_string()})), json!(["src-b.txt"]));
        assert_eq!(ask(json!({"commit": side})), json!(["src-b.txt"]));
        // Read at one commit, counted at another: main's files, the side's change.
        assert_eq!(ask(json!({"commit": moved.to_string(), "changed_of": side, "since": moved.to_string(), "fork_point": true})), json!(["src-a.txt", "src-b.txt"]));
        // Asked for, whatever the files say.
        assert_eq!(ask(json!({"commit": base.to_string(), "since": base.to_string(), "changes": true})), json!([]));
        assert!(ask(json!({"commit": plain["head"]["id"], "since": base.to_string()})).is_null());
        assert_eq!(ask(json!({"commit": plain["head"]["id"], "since": base.to_string(), "changes": true})), json!([".github/workflows/ci.yml"]));
        // A pull request: what it changes, not what its base did since.
        assert_eq!(ask(json!({"commit": side, "since": moved.to_string(), "fork_point": true})), json!(["src-a.txt", "src-b.txt"]));
        // A base that isn't here: not known.
        assert!(ask(json!({"commit": side, "since": "1".repeat(40)})).is_null());
    }

    #[test]
    fn tree_commits_stops_at_its_cap_and_says_what_it_reached() {
        let r = crate::merge::tests::Repo::new("tree-commits-cap");
        let old = r.commit("old.txt", "1", "old");
        for i in 0..5 {
            r.commit("new.txt", &i.to_string(), "new");
        }
        let tip = r.head();
        let g = r.open();
        let (rows, complete, before) = last_commits(&g, tip, "", Some(3));
        assert!(!complete);
        assert_eq!(rows["new.txt"], tip.to_string());
        assert!(!rows.contains_key("old.txt"), "a row past the cap is absent, not guessed");
        let old_ms = g.find_commit(old).unwrap().time().unwrap().seconds * 1000;
        assert!(before.as_i64().unwrap() >= old_ms, "the missing row is older than `before`");
        let (rows, complete, _) = last_commits(&g, tip, "", None);
        assert!(complete);
        assert_eq!(rows["old.txt"], old.to_string());
    }

    #[test]
    fn pull_diff_carries_hl_within_the_budget() {
        let r = crate::merge::tests::Repo::new("diff-hl");
        let a = r.commit("a.rs", "fn main() {\n    let x = 1;\n}\n", "one");
        let b = r.commit("a.rs", "fn main() {\n    let x = 2;\n}\n", "two");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-hl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        // Without hl: no tokens. With it: the changed lines carry tokens that spell them.
        let plain = api::diff_trees(&g, Some(tree(a)), tree(b), None).unwrap();
        assert!(plain[0].get("hl").is_none());
        let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, A_MINUTE, HlLine::new(1));
        let files = api::diff_trees(&g, Some(tree(a)), tree(b), Some(&mut hl)).unwrap();
        let lines = files[0]["hl"].as_array().expect("hl");
        let added = files[0]["patch"].as_str().unwrap().split('\n').position(|l| l.starts_with('+')).unwrap();
        let spelled: String = lines[added].as_array().unwrap().iter().filter_map(|t| t[1].as_str()).collect();
        assert_eq!(spelled, "    let x = 2;");
        // A spent budget highlights nothing new (cached blobs stay free): a fresh cache, no hl.
        let mut spent = DiffHl::at(cache.join("other"), 0, HL_WAIT, HlLine::new(1));
        let files = api::diff_trees(&g, Some(tree(a)), tree(b), Some(&mut spent)).unwrap();
        assert!(files[0].get("hl").is_none());
        let _ = std::fs::remove_dir_all(&cache);
    }

    /// A response that goes before its highlighting is done says so, and once that's done behind it
    /// the next says nothing and carries it all.
    #[test]
    fn highlighting_out_of_time_is_said_and_done_behind_the_response() {
        let r = crate::merge::tests::Repo::new("diff-hl-late");
        let source = |x: usize| (0..4_000).map(|i| format!("fn f{i}() -> usize {{ {i} + {x} }}\n")).collect::<String>();
        let a = r.commit("a.rs", &source(1), "one");
        let b = r.commit("a.rs", &source(1).replace("{ 7 + 1 }", "{ 7 + 2 }"), "two");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-hl-late-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        let line = HlLine::new(1);
        let view = |wait: std::time::Duration| {
            let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, wait, line.clone());
            let mut v = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
            DiffHl::say_late(Some(&hl), &mut v);
            v
        };
        // One that doesn't wait starts nothing: nobody may be looking.
        let unasked = view(std::time::Duration::ZERO);
        assert_eq!((&unasked["hlLate"], unasked["files"][0].get("hl")), (&json!(true), None));
        assert!(unasked["files"][0]["patch"].is_string());
        assert!(line.state().jobs.is_empty() && line.state().threads == 0 && !cache.exists());
        // The thread is another page's: this one goes plain, and its blobs wait their turn.
        line.state().threads = 1;
        let soon = std::time::Duration::from_millis(1);
        let first = view(soon);
        assert_eq!((&first["hlLate"], first["files"][0].get("hl")), (&json!(true), None));
        assert!(first["files"][0]["patch"].is_string());
        assert!(!cache.exists());
        assert_eq!(line.state().jobs.len(), 2);
        // Viewed again, they wait once.
        view(soon);
        assert_eq!(line.state().jobs.len(), 2);
        // The thread comes to them, with nobody looking, and the next view has the colors.
        line.work();
        assert!(line.state().jobs.is_empty() && line.state().doing.is_empty());
        let next = view(std::time::Duration::ZERO);
        assert!(next.get("hlLate").is_none());
        assert!(next["files"][0]["hl"].is_array());
        let _ = std::fs::remove_dir_all(&cache);
    }

    /// A patch's colors are what whole files would give it, though each side is highlighted only as far as it's shown,
    /// and a page that shows more of a blob than was highlighted has it all.
    #[test]
    fn a_diff_highlights_only_as_far_as_it_shows_with_the_same_colors() {
        let r = crate::merge::tests::Repo::new("diff-hl-shown");
        let source = |a: &str, b: &str| {
            let filler = |from: usize| (from..from + 200).map(|i| format!("fn f{i}() {{}}\n")).collect::<String>();
            format!("/* a comment\n   {a} */\n{}{b}{}", filler(0), filler(200))
        };
        let one = r.commit("a.rs", &source("one", ""), "one");
        let two = r.commit("a.rs", &source("two", ""), "two");
        let three = r.commit("a.rs", &source("two", "let s = \"three\";\n"), "three");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-hl-shown-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        let line = HlLine::new(1);
        let diff = |a: ObjectId, b: ObjectId| {
            let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, A_MINUTE, line.clone());
            let mut v = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
            DiffHl::say_late(Some(&hl), &mut v);
            assert!(v.get("hlLate").is_none());
            v["files"][0].clone()
        };
        let blob = |c: ObjectId| g.find_tree(tree(c)).unwrap().lookup_entry_by_path("a.rs").unwrap().unwrap().object_id();
        let kept = |c: ObjectId| hl_cached(&hl_file(&cache, "a.rs", &blob(c))).map(|v| v.as_array().unwrap().len());
        let whole = |c: ObjectId| {
            let at = cache.join("whole").join(c.to_string());
            hl_store(&mut highlight::Seen::default(), &at, "a.rs", &g.find_blob(blob(c)).unwrap().data);
            hl_cached(&at).unwrap().as_array().unwrap().clone()
        };
        let same = |v: &Value, a: ObjectId, b: ObjectId| assert_eq!(v["hl"], patch_hl(v["patch"].as_str().unwrap(), Some(&whole(a)), Some(&whole(b))));
        // The second line changed: the old side to it, the new to the three lines under it.
        let v = diff(one, two);
        assert_eq!((kept(one), kept(two)), (Some(2), Some(5)));
        same(&v, one, two);
        // Only added to, the old side isn't highlighted at all.
        let v = diff(two, three);
        assert_eq!((kept(two), kept(three)), (Some(5), Some(206)));
        same(&v, two, three);
        // Taken out again, it's shown further down, and has its colors to there.
        let v = diff(three, one);
        assert_eq!((kept(three), kept(one)), (Some(206), Some(205)));
        same(&v, three, one);
        // A shorter want doesn't cut what's kept.
        same(&diff(one, two), one, two);
        assert_eq!(kept(one), Some(205));
        let _ = std::fs::remove_dir_all(&cache);
    }

    /// The newest page's blobs go first, its smallest first, and past what may wait the oldest go.
    #[test]
    fn blobs_wait_to_be_highlighted_newest_page_first() {
        let line = HlLine::new(0);
        let job = |n: u8, size: usize| HlJob { file: PathBuf::from(n.to_string()), path: "a.rs".into(), data: vec![b'x'; size] };
        let waiting = || {
            let s = line.state();
            assert_eq!(s.waiting, s.jobs.iter().map(|j| j.file.clone()).collect());
            s.jobs.iter().map(|j| j.file.to_string_lossy().parse::<u8>().unwrap()).collect::<Vec<_>>()
        };
        line.join(vec![job(1, 30), job(2, 10)]);
        line.join(vec![job(3, 20), job(4, 5)]);
        assert_eq!(waiting(), [4, 3, 2, 1]);
        // A page viewed again goes to the front; one being highlighted isn't queued twice.
        let two = line.state().jobs.remove(2).unwrap();
        line.state().waiting.remove(&two.file);
        line.state().doing.insert(two.file);
        line.join(vec![job(1, 30), job(2, 10)]);
        assert_eq!(waiting(), [1, 4, 3]);
        line.join(vec![job(5, HL_WAITING - 30)]);
        assert_eq!(waiting(), [5, 1]);
    }

    #[test]
    fn a_read_says_how_long_it_waits_for_its_highlighting() {
        let ms = |o: Value| hl_wait(&o).as_millis();
        assert_eq!([ms(json!({})), ms(json!({"hlWait": 0})), ms(json!({"hlWait": 3_000})), ms(json!({"hlWait": 60_000}))], [1_000, 0, 3_000, 5_000]);
    }

    /// What a view's budget leaves out is the next view's: the answer isn't kept without it.
    #[test]
    fn blobs_past_the_budget_are_said_to_be_late() {
        let r = crate::merge::tests::Repo::new("diff-hl-budget");
        let a = r.commit("a.rs", "fn a() {}\n", "one");
        let b = r.commit("a.rs", "fn b() {}\n", "two");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let mut hl = DiffHl::at(std::env::temp_dir().join("githost-diff-hl-budget"), 0, HL_WAIT, HlLine::new(1));
        let mut v = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
        DiffHl::say_late(Some(&hl), &mut v);
        assert_eq!(v["hlLate"], true);
    }

    #[test]
    fn a_read_at_a_blobs_or_trees_id_is_a_commit_not_here() {
        let r = crate::merge::tests::Repo::new("another-kind");
        let c = r.commit("a.txt", "a\n", "one");
        let g = r.open();
        let tree = g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let blob = g.find_tree(tree).unwrap().lookup_entry_by_path("a.txt").unwrap().unwrap().object_id();
        let at = |action: &str, id: ObjectId| at_another_kind(&g, action, &json!({"commit": id.to_string(), "path": "a.txt"}));
        let not_here = |id: ObjectId| format!("no object {id} in this repository: it was never pushed here, or it's gone");
        for id in [blob, tree] {
            for action in READS_AT_COMMIT {
                let Some(Out::Json(404, v)) = at(action, id) else { panic!("{action} at {id}") };
                assert_eq!(v["error"], not_here(id), "the words of an id not here, never its kind");
            }
        }
        // A commit's id reads on; one not here is left to the read's own answer; other actions aren't asked.
        assert!(at("blob", c).is_none());
        assert!(at("blob", ObjectId::from_hex(&[b'7'; 40]).unwrap()).is_none());
        assert!(at("object", blob).is_none());
    }

    #[test]
    fn a_prefix_finds_the_commits_it_starts_and_nothing_else() {
        // Two thousand commits, so some four-digit prefix is surely shared (the birthday bound).
        let r = crate::merge::tests::Repo::new("prefix");
        let mut stream = String::new();
        for i in 0..2000 {
            let msg = format!("c{i}");
            stream += &format!("commit refs/heads/main\ncommitter a <a@x> {} +0000\ndata {}\n{msg}\n", 1_700_000_000 + i, msg.len());
        }
        let mut child = std::process::Command::new("git")
            .args(["fast-import", "--quiet"])
            .current_dir(&r.dir)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), stream.as_bytes()).unwrap();
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
        let g = r.open();
        let all: Vec<String> = r.git(&["rev-list", "--all"]).lines().map(str::to_owned).collect();
        assert_eq!(all.len(), 2000);
        let find = |p: &str, keep: &dyn Fn(&ObjectId) -> bool| {
            let mut ids = HashSet::new();
            g.objects.lookup_prefix(gix::hash::Prefix::from_hex(p).unwrap(), Some(&mut ids)).unwrap();
            commits_among(ids.into_iter().collect(), |id| Ok(g.find_header(*id).ok().map(|h| h.kind())), |id| Ok(keep(id))).unwrap().unwrap()
        };
        let sharing = |p: &str| {
            let mut v: Vec<String> = all.iter().filter(|c| c.starts_with(p)).cloned().collect();
            v.sort();
            v
        };
        let head = r.head().to_string();
        // A kind that can't be read fails the answer, never leaves a candidate out: two commits
        // with one unread would look like one, unique where git says ambiguous.
        let two: Vec<ObjectId> = all.iter().take(2).map(|c| ObjectId::from_hex(c.as_bytes()).unwrap()).collect();
        let first = two[0];
        let failing = commits_among(two, |id| if *id == first { Err("a get failed".into()) } else { Ok(Some(gix::object::Kind::Commit)) }, |_| Ok(true));
        assert!(failing.is_err());
        // Seven digits of one commit: that commit alone.
        assert_eq!(find(&head[..7], &|_| true), vec![head.clone()]);
        // A prefix two commits share: both, so ambiguous.
        let shared = all.iter().map(|c| &c[..4]).find(|p| sharing(p).len() >= 2).expect("a shared prefix");
        assert_eq!(find(shared, &|_| true), sharing(shared));
        // The tree's id names no commit (every commit here has the empty tree).
        let tree = r.git(&["rev-parse", "HEAD^{tree}"]);
        assert_eq!(find(&tree[..12], &|_| true), Vec::<String>::new());
        // What the caller can't read isn't there.
        assert_eq!(find(&head[..7], &|_| false), Vec::<String>::new());
        // More share it than have their kind read, and one is a commit: ambiguous, never that commit
        // alone, wherever it sorts. Those the caller can't read don't count, nor hide it.
        for at in [0, PREFIX_HEADERS] {
            let ids: Vec<ObjectId> = (0..=PREFIX_HEADERS).map(|i| ObjectId::from_hex(format!("abcdef0{i:033x}").as_bytes()).unwrap()).collect();
            let commit = ids[at];
            let kind = |id: &ObjectId| Ok(Some(if *id == commit { gix::object::Kind::Commit } else { gix::object::Kind::Blob }));
            assert_eq!(commits_among(ids.clone(), kind, |_| Ok(true)).unwrap(), None);
            assert_eq!(commits_among(ids, kind, |id| Ok(*id == commit)).unwrap(), Some(vec![commit.to_string()]));
        }
    }

    #[test]
    fn markdown_files_render_like_readmes_when_asked() {
        let r = crate::merge::tests::Repo::new("md-file");
        r.write("README.md", "# top\n");
        r.write("docs/b.md", "x\n");
        r.write("docs/notes.txt", "plain\n");
        let c = r.commit("docs/Guide.MD", "# Guide\n\n[b](b.md) ![i](img.png)\n\n```mermaid\ngraph TD; A-->B\n```\n", "docs");
        let g = r.open();
        let links = json!({"blob": "/b/{path}", "tree": "/t/{path}", "raw": "/r/{path}"});
        let ask = |path: &str, file: bool| match readme(&g, &json!({"commit": c.to_string(), "path": path, "file": file, "links": links})).unwrap() {
            Out::Json(s, v) => (s, v),
            _ => panic!("not json"),
        };
        let (s, v) = ask("docs/Guide.MD", true);
        assert_eq!(s, 200);
        assert_eq!((v["path"].as_str(), v["name"].as_str(), v["markup"].as_str()), (Some("docs/Guide.MD"), Some("Guide.MD"), Some("markdown")));
        let html = v["html"].as_str().unwrap();
        assert!(html.contains("<h1") && html.contains("href=\"/b/docs/b.md\"") && html.contains("src=\"/r/docs/img.png\""), "{html}");
        assert!(html.contains("language-mermaid"), "{html}");
        // The marks a kept front page has for its links come through as they are, path and fragment in
        // place: apps/repo/src/code/code-front.ts reads them back.
        let marked = r.commit("README.md", "[b](docs/b.md#x) [d](docs/) [w](a%20&b.md) ![i](img.png)\n", "links");
        let g2 = r.open();
        let marks = json!({"blob": "front-0a-b:{path}:", "tree": "front-0a-t:{path}:", "raw": "front-0a-r:{path}:"});
        let Out::Json(200, v) = readme(&g2, &json!({"commit": marked.to_string(), "path": "", "file": true, "links": marks})).unwrap() else { panic!() };
        let html = v["html"].as_str().unwrap();
        for want in ["href=\"front-0a-b:docs/b.md:#user-content-x\"", "href=\"front-0a-t:docs:\"", "href=\"front-0a-b:a%20%26b.md:\"", "src=\"front-0a-r:img.png:\""] {
            assert!(html.contains(want), "{want} in {html}");
        }
        // Not Markdown: 422. Without `file`, a file path is still "no such directory".
        assert_eq!(ask("docs/notes.txt", true).0, 422);
        assert_eq!(ask("docs/Guide.MD", false).0, 404);
        // Directories still pick their README.
        let (s, v) = ask("", true);
        assert_eq!((s, v["path"].as_str()), (200, Some("README.md")));
    }

    #[test]
    fn a_file_whose_path_is_listed_twice_says_so() {
        let r = crate::merge::tests::Repo::new("contents-twice");
        let base = r.commit("README.md", "# r\n", "base");
        let (one, two) = (r.blob("one\n"), r.blob("two\n"));
        let g = r.open();
        let read = |c: ObjectId, path: &str| {
            let Out::Json(200, v) = contents(&g, &json!({"commit": c.to_string(), "path": path})).unwrap() else { panic!("{path}") };
            v
        };
        let sound = r.folder(&[("a.ts", one), ("b.ts", two)]);
        let twice = r.folder(&[("a.ts", one), ("a.ts", two), ("b.ts", two)]);
        let c = r.commit_of(&[(".githost", r.folder(&[("mods", twice)])), ("d", sound), ("d", twice)], base);
        let v = read(c, ".githost/mods/a.ts");
        assert_eq!((&v["twice"], &v["oid"]), (&json!({"folder": ".githost/mods", "name": "a.ts"}), &json!(one.to_string())));
        assert_eq!(read(c, "d/b.ts")["twice"], json!({"folder": "", "name": "d"}));
        // Its neighbor is in no doubt, nor is a folder's own listing, which shows both.
        assert_eq!(read(c, ".githost/mods/b.ts").get("twice"), None);
        assert_eq!(read(c, ".githost/mods").get("twice"), None);
        assert_eq!(read(base, "README.md").get("twice"), None);
    }

    #[test]
    fn big_directories_list_up_to_the_limit_and_say_truncated() {
        let r = crate::merge::tests::Repo::new("big-dir");
        for i in 0..12 {
            r.write(&format!("big/f{i:02}.txt"), &format!("{i}\n"));
        }
        r.write("big/sub/x.txt", "x\n");
        let c = r.commit("README.md", "# r\n", "twelve and a subdirectory");
        let g = r.open();
        let Out::Json(200, v) = contents(&g, &json!({"commit": c.to_string(), "path": "big", "limit": 5})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (5, &json!(true), &json!(13)));
        let Out::Json(200, v) = contents(&g, &json!({"commit": c.to_string(), "path": "big"})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"]), (13, &json!(false)));
        // /api tree: a directory counts all; recursive stops at the limit, total unknown (null).
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "path": "big", "limit": 5})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (5, &json!(true), &json!(13)));
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "recursive": true, "limit": 4})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (4, &json!(true), &Value::Null));
        let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "recursive": true})).unwrap() else { panic!() };
        assert_eq!((v["entries"].as_array().unwrap().len(), &v["truncated"], &v["total"]), (16, &json!(false), &json!(16)));
        // Only the files that are one blob, wherever they are; past the limit, the rest isn't known.
        r.write("copy/again.txt", "x\n");
        let c = r.commit("README.md", "# r2\n", "one blob twice");
        let g = r.open();
        let blob = g.rev_parse_single(format!("{c}:copy/again.txt").as_str()).unwrap().detach().to_string();
        let find = |limit: usize| {
            let Out::Json(200, v) = api::tree(&g, &json!({"commit": c.to_string(), "recursive": true, "blob": blob, "limit": limit})).unwrap() else { panic!() };
            let paths: Vec<String> = v["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap().to_owned()).collect();
            (paths, v["truncated"].as_bool().unwrap())
        };
        assert_eq!(find(1000), (vec!["big/sub/x.txt".to_owned(), "copy/again.txt".to_owned()], false));
        assert_eq!(find(2), (vec![], true));
    }

    #[test]
    fn git_trees_stop_at_their_entry_and_byte_caps() {
        let r = crate::merge::tests::Repo::new("git-trees-caps");
        for i in 0..12 {
            r.write(&format!("big/f{i:02}.txt"), &format!("{i}\n"));
        }
        let c = r.commit("README.md", "# r\n", "twelve in a directory");
        let g = r.open();
        let tree = g.find_object(c).unwrap().peel_to_tree().unwrap().id;
        let read = |entries: usize, bytes: usize| -> Value { serde_json::from_slice(&git_tree(&g, tree, true, "https://h/api/v3/repos/o/r", entries, bytes).unwrap()).unwrap() };
        let count = |v: &Value| v["tree"].as_array().unwrap().len();
        // Whole: the root's two entries and big's twelve, sorted, not truncated.
        let whole = read(MAX_TREE, MAX_TREE_BYTES);
        assert_eq!((count(&whole), &whole["truncated"]), (14, &json!(false)));
        let paths: Vec<&str> = whole["tree"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
        assert!(paths.windows(2).all(|w| w[0] < w[1]), "recursive entries come sorted");
        // Exactly at the entry cap is whole; one under it is truncated.
        assert_eq!(read(14, MAX_TREE_BYTES)["truncated"], json!(false));
        let v = read(13, MAX_TREE_BYTES);
        assert_eq!((count(&v), &v["truncated"]), (13, &json!(true)));
        // The byte cap: the entries written stay within it, and the answer says truncated.
        let entries_bytes = |v: &Value| v["tree"].as_array().unwrap().iter().map(|e| serde_json::to_vec(e).unwrap().len() + 1).sum::<usize>();
        let cap = entries_bytes(&whole) / 3;
        let v = read(MAX_TREE, cap);
        assert!(count(&v) > 0 && count(&v) < 14, "some entries, not all: {}", count(&v));
        assert!(entries_bytes(&v) <= cap, "{} bytes of entries past a cap of {cap}", entries_bytes(&v));
        assert_eq!(v["truncated"], json!(true));
    }

    #[test]
    fn blob_head_sends_only_the_head_and_the_whole_size() {
        let r = crate::merge::tests::Repo::new("blob-head");
        let c = r.commit("big.txt", &"0123456789\n".repeat(1000), "11,000 bytes");
        let g = r.open();
        let Out::Blob { data, size, .. } = api::blob(&g, &json!({"commit": c.to_string(), "path": "big.txt", "head": 100})).unwrap() else { panic!() };
        assert_eq!((data.len(), size), (100, 11_000));
        let Out::Blob { data, size, .. } = api::blob(&g, &json!({"commit": c.to_string(), "path": "big.txt"})).unwrap() else { panic!() };
        assert_eq!((data.len(), size), (11_000, 11_000));
    }

    #[test]
    fn pull_diff_pages_build_only_their_files() {
        let r = crate::merge::tests::Repo::new("diff-page");
        let a = r.commit("seed.txt", "0\n", "seed");
        for i in 0..5 {
            r.write(&format!("f{i}.txt"), &format!("{i}\n{i}\n"));
        }
        let b = r.commit("seed.txt", "1\n", "five more");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        // Page 2 of 2 per page: the third and fourth paths, of 6; the sums cover every file.
        let d = api::diff_paged(&g, Some(tree(a)), tree(b), Some((2, 2)), true, Whitespace::Shown, None).unwrap();
        assert_eq!(d.total, 6);
        assert_eq!(d.files.iter().map(|f| f["path"].as_str().unwrap()).collect::<Vec<_>>(), ["f2.txt", "f3.txt"]);
        assert_eq!(d.stats, Some((11, 1, false)));
        // No page (perPage 0): no files built, the count and sums still there; past the end: none.
        let d = api::diff_paged(&g, Some(tree(a)), tree(b), Some((0, 0)), true, Whitespace::Shown, None).unwrap();
        assert!(d.files.is_empty() && d.total == 6 && d.stats == Some((11, 1, false)));
        assert!(api::diff_paged(&g, Some(tree(a)), tree(b), Some((10, 2)), false, Whitespace::Shown, None).unwrap().files.is_empty());
    }

    /// A picture that only moved has nothing changed in it: said as a moved text is, never as binary data left out.
    #[test]
    fn a_moved_binary_is_a_rename_with_nothing_changed() {
        let r = crate::merge::tests::Repo::new("diff-moved-binary");
        r.write("tide.png", "\0\x01\x02 a picture");
        let a = r.commit("seed.txt", "seed\n", "one");
        r.write("art/notes.md", "Where the pictures are.\n");
        r.git(&["mv", "tide.png", "art/tide.png"]);
        let b = r.commit("seed.txt", "seed\nmore\n", "moved");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let f = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, None).unwrap();
        let moved = f["files"].as_array().unwrap().iter().find(|x| x["path"] == "art/tide.png").unwrap();
        assert_eq!(
            (&moved["status"], &moved["oldPath"], &moved["binary"], &moved["omitted"], &moved["patch"]),
            (&json!("renamed"), &json!("tide.png"), &json!(false), &Value::Null, &json!(""))
        );
    }

    /// One diff budget for compare, commit and pull files: patches (and `hl`) for the first files
    /// until it runs out, every file's header always, and why a patch is left out.
    #[test]
    fn diffs_inline_within_one_budget_and_say_why_not() {
        let r = crate::merge::tests::Repo::new("diff-budget");
        let a = r.commit("seed.rs", "fn seed() {}\n", "seed");
        for i in 0..60 {
            r.write(&format!("src/f{i:02}.rs"), &format!("fn f{i}() {{\n    let x = {i};\n}}\n"));
        }
        r.write("big.txt", &"line\n".repeat(600));
        r.write("Cargo.lock", "# generated\nversion = 3\n");
        r.write("bin.dat", "\0\x01\x02");
        let b = r.commit("seed.rs", "fn seed() { 1 }\n", "sixty files and three left out");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let cache = std::env::temp_dir().join(format!("githost-diff-budget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache);
        let mut hl = DiffHl::at(cache.clone(), HL_BUDGET, A_MINUTE, HlLine::new(1));
        let f = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, Some(&mut hl)).unwrap();
        let files = f["files"].as_array().unwrap();
        assert_eq!((files.len(), &f["totalFiles"], &f["truncated"]), (64, &json!(64), &json!(false)));
        let why = |p: &str| files.iter().find(|x| x["path"] == p).unwrap()["omitted"].clone();
        assert_eq!((why("big.txt"), why("Cargo.lock"), why("bin.dat")), (json!("large"), json!("generated"), json!("binary")));
        // Counts for every file read, patches only inline: 50 files, then "budget".
        assert!(files.iter().all(|x| x["additions"].is_u64() && x["lines"].is_u64()));
        let inline = files.iter().filter(|x| x["omitted"].is_null()).count();
        assert_eq!(inline, 50);
        assert!(files.iter().filter(|x| x["omitted"] == "budget").all(|x| x["patch"].is_null() && x.get("hl").is_none()));
        // Highlighting spends from the same budget: never more files highlighted than inline.
        let highlighted = files.iter().filter(|x| x.get("hl").is_some()).count();
        assert!(highlighted > 0 && highlighted <= inline, "{highlighted} highlighted of {inline} inline");
        assert_eq!((f["additions"].as_u64(), f["statsPartial"].as_bool()), (Some(60 * 3 + 600 + 2 + 1), Some(false)), "a binary file counts no lines");
        // One file on its own: the large one comes inline.
        let one = changed_files(&g, Some(tree(a)), tree(b), Some("big.txt"), Whitespace::Shown, None).unwrap();
        assert_eq!((one["files"].as_array().unwrap().len(), &one["files"][0]["omitted"]), (1, &Value::Null));
        assert!(one["files"][0]["patch"].as_str().is_some_and(|p| p.lines().count() > 600));
        let lock = changed_files(&g, Some(tree(a)), tree(b), Some("Cargo.lock"), Whitespace::Shown, None).unwrap();
        assert!(lock["files"][0]["omitted"].is_null() && lock["files"][0]["patch"].is_string(), "asked for, a lockfile comes");
        // The list stops at its cap and says so.
        let (list, more) = api::tree_changes(&g, Some(tree(a)), tree(b), 10, "copied").unwrap();
        assert_eq!((list.len(), more), (10, true));
        let (list, more) = api::tree_changes(&g, Some(tree(a)), tree(b), 64, "copied").unwrap();
        assert_eq!((list.len(), more), (64, false));
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[test]
    fn hidden_whitespace_lists_a_spacing_only_file_without_a_patch_and_counts_real_changes() {
        let r = crate::merge::tests::Repo::new("diff-whitespace");
        r.write("notes.md", "Low water at noon.\n");
        let a = r.commit("tides.rs", "fn table() {\nlet a = 1;\nlet b = 2;\n}\n", "seed");
        r.write("notes.md", "Low  water at noon.   \n");
        let b = r.commit("tides.rs", "fn table() {\n    let a = 1;\n    let b = 3;\n}\n", "indent, and one change");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        let file = |f: &Value, p: &str| f["files"].as_array().unwrap().iter().find(|x| x["path"] == p).unwrap().clone();
        let hidden = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Hidden, None).unwrap();
        let notes = file(&hidden, "notes.md");
        assert_eq!((&notes["omitted"], &notes["patch"], &notes["additions"], &notes["deletions"]), (&json!("whitespace"), &Value::Null, &json!(0), &json!(0)));
        let tides = file(&hidden, "tides.rs");
        assert_eq!((&tides["omitted"], &tides["additions"], &tides["deletions"]), (&Value::Null, &json!(1), &json!(1)));
        assert!(tides["patch"].as_str().is_some_and(|p| p.contains("+    let b = 3;") && p.contains("     let a = 1;")), "{}", tides["patch"]);
        // The same change with whitespace shown: every line, and the spacing-only file's patch.
        let shown = changed_files(&g, Some(tree(a)), tree(b), None, Whitespace::Shown, None).unwrap();
        let notes = file(&shown, "notes.md");
        assert_eq!((&notes["omitted"], &notes["additions"], &notes["deletions"]), (&Value::Null, &json!(1), &json!(1)));
        let tides = file(&shown, "tides.rs");
        assert_eq!((&tides["additions"], &tides["deletions"]), (&json!(2), &json!(2)));
    }

    /// Blame under its caps: a line that never changed walks the whole history; with room the
    /// answer is gix's own, and past the commit or time cap it stops and says which.
    #[test]
    fn blame_stops_at_its_caps() {
        let r = crate::merge::tests::Repo::new("blame-caps");
        let mut first = None;
        for i in 0..30 {
            let c = r.commit("hot.txt", &format!("stays\nline {i}\n"), &format!("c{i}"));
            first.get_or_insert(c);
        }
        let (g, head, path) = (r.open(), r.head(), "hot.txt".as_bytes().as_bstr());
        let blame = |time, commits| {
            let caps = Caps::new(&g, time, commits);
            let out = caps.blame(&g, path, head, Default::default());
            (out, caps.hit.get(), caps.commits.get())
        };
        let (out, hit, walked) = blame(std::time::Duration::from_secs(60), 1000);
        let out = out.unwrap();
        assert_eq!(hit, None);
        assert!(walked >= 30, "walked {walked}");
        let plain = g.blame_file(path, head, Default::default()).unwrap();
        assert_eq!(format!("{:?}", out.entries), format!("{:?}", plain.entries));
        assert_eq!(out.entries[0].commit_id, first.unwrap(), "line 1 is the first commit's");
        let (out, hit, walked) = blame(std::time::Duration::from_secs(60), 10);
        assert_eq!(hit, Some(Cap::Commits));
        assert!(out.is_err() && walked == 11, "stopped at the 11th commit, walked {walked}");
        let (out, hit, _) = blame(std::time::Duration::ZERO, 1000);
        assert_eq!(hit, Some(Cap::Time));
        assert!(out.is_err());
        let v = blame_capped("hot.txt", Cap::Commits, 50_001, std::time::Duration::from_millis(1500));
        assert_eq!((v["cap"].as_str(), v["commitsTraversed"].as_u64()), (Some("commits"), Some(50_001)));
        assert_eq!(
            v["error"].as_str().unwrap(),
            "Timeout: blame of hot.txt took too long to compute (it walked more than 50000 commits of history). \
             Narrow it: blame a range of lines (ranges=10-20), or a range of commits by starting from an older one (ref=<commit>)."
        );
        let v = blame_capped("hot.txt", Cap::Time, 7, std::time::Duration::from_secs(10));
        assert!(v["error"].as_str().unwrap().contains("(it took longer than 10 s)"), "{v}");
    }

    /// A binary file, or a text file that was binary further back, answers blame's 422, not gix's error.
    #[test]
    fn blame_refuses_a_binary_file() {
        let r = crate::merge::tests::Repo::new("blame-binary");
        r.commit("shot.webp", "RIFF\0\0WEBP", "a picture");
        r.commit("was.dat", "\0\x01", "binary at first");
        r.commit("was.dat", "text now\n", "then text");
        let cfg = Cfg { data: r.dir.join("data"), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        let g = r.open();
        for path in ["shot.webp", "was.dat"] {
            let Out::Json(status, v) = blame(&cfg, "o/r", &g, &json!({"commit": r.head().to_string(), "path": path})).unwrap() else {
                panic!("{path}: not JSON");
            };
            assert_eq!(status, 422, "{path}: {v}");
            assert!(v["error"].as_str().unwrap().starts_with(&format!("Binary: {path} is a binary file")), "{v}");
        }
    }

    /// What a reviewer is shown once a pull request goes into another branch than the one it did as they read it.
    #[test]
    fn a_new_base_shows_what_merging_does_now_that_it_didnt() {
        let r = crate::merge::tests::Repo::new("rebased");
        r.commit("a.txt", "a\n", "start");
        r.git(&["checkout", "-q", "-b", "low"]);
        let low = r.commit("low.txt", "low\n", "the lower one");
        r.git(&["checkout", "-q", "-b", "top"]);
        let top = r.commit("top.txt", "top\n", "the upper one");
        let more = r.commit("more.txt", "more\n", "one more push");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("main.txt", "main\n", "main goes on");
        // The lower one squashed into main, and main going on after it.
        r.git(&["checkout", "-q", "-b", "squashed"]);
        r.commit("low.txt", "low\n", "the lower one (#1)");
        let squashed = r.commit("later.txt", "later\n", "main goes on");
        // Squashed, and then undone.
        r.git(&["checkout", "-q", "-b", "undone"]);
        r.git(&["rm", "-q", "low.txt"]);
        r.git(&["commit", "-q", "-m", "undo the lower one"]);
        let undone = r.head();
        r.git(&["checkout", "-q", "-b", "clash", &main.to_string()]);
        let clash = r.commit("top.txt", "another\n", "the same file, otherwise");
        // The change as it is now, on another line of history that has its file already, otherwise.
        r.git(&["checkout", "-q", "-b", "rewrote", &clash.to_string()]);
        let rewrote = r.commit("last.txt", "last\n", "the upper one, over again");
        r.git(&["checkout", "-q", "clash"]);
        let clash = r.commit("last.txt", "taken\n", "the same file, otherwise");
        let g = r.open();
        let cfg = Cfg { data: r.dir.join("data"), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP };
        let now = |head: ObjectId, onto: ObjectId| {
            let Out::Json(200, v) = compare(&cfg, &g, &json!({"base": top.to_string(), "wasOnto": low.to_string(), "head": head.to_string(), "onto": onto.to_string()})).unwrap() else { panic!("not 200") };
            let files = v["files"].as_array().map(|a| a.iter().map(|f| f["path"].as_str().unwrap().to_owned()).collect::<Vec<_>>());
            (v["since"].clone(), files, v["totalCommits"].as_u64().unwrap())
        };
        let told = |rewritten: bool, moved: bool| json!({"rewritten": rewritten, "moved": moved, "carried": true, "fromStart": false, "why": null});
        let files = |of: &[&str]| Some(of.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>());
        // Moved to main by hand: the lower one comes along, and nothing of main's is in it.
        assert_eq!(now(top, main), (told(false, true), files(&["low.txt"]), 1));
        // The lower one squashed into it: it does what it did, though its commits still list the lower one's.
        assert_eq!(now(top, squashed), (told(false, true), files(&[]), 1));
        // A push meanwhile is in the same difference.
        assert_eq!(now(more, squashed), (told(true, true), files(&["more.txt"]), 2));
        assert_eq!(now(more, main), (told(true, true), files(&["low.txt", "more.txt"]), 2));
        // Still where it was.
        assert_eq!(now(top, low), (told(false, false), files(&[]), 0));
        // Squashed and then undone there: merging it would bring the lower one back.
        assert_eq!(now(top, undone).1, files(&["low.txt"]));
        // It can't be merged there: compared from where it starts, and said.
        assert_eq!(now(top, clash), (json!({"rewritten": false, "moved": true, "carried": true, "fromStart": true, "why": null}), files(&["low.txt"]), 1));
        // Nor put where it starts: nothing is shown, rather than a part of it.
        assert_eq!(now(rewrote, clash).0, json!({"rewritten": true, "moved": true, "carried": false, "fromStart": false, "why": "conflict"}));
        assert_eq!(now(rewrote, clash).1, None);
        // Without the branch it goes into, there's nothing to say.
        assert!(compare(&cfg, &g, &json!({"base": top.to_string(), "wasOnto": low.to_string(), "head": top.to_string()})).is_err());
    }

    /// What a reviewer of an older head is shown of a newer one that was rebased, amended or rewritten.
    #[test]
    fn a_rewritten_pull_request_shows_what_changed_in_it() {
        let r = crate::merge::tests::Repo::new("rewritten");
        let body = |first: &str, last: &str| format!("{first}\n2\n3\n4\n5\n6\n7\n8\n{last}\n");
        let start = r.commit("a.txt", &body("1", "9"), "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let read = r.commit("a.txt", &body("one", "9"), "topic edits the first line");
        r.git(&["checkout", "-q", "main"]);
        r.commit("a.txt", &body("1", "nine"), "main edits the last line");
        let main = r.commit("other.txt", "main\n", "main adds a file");
        // The topic put on main's tip again, as `git rebase` does, with `first` for its line.
        let on_main = |name: &str, first: &str| {
            r.git(&["checkout", "-q", "-b", name, &main.to_string()]);
            r.commit("a.txt", &body(first, "nine"), "topic edits the first line")
        };
        let same = on_main("same", "one");
        let more = on_main("more", "uno");
        r.git(&["checkout", "-q", "-b", "amended", &start.to_string()]);
        let amended = r.commit("a.txt", &body("uno", "9"), "topic edits the first line");
        r.git(&["checkout", "-q", "topic"]);
        let pushed = r.commit("b.txt", "b\n", "topic adds a file");
        // Main merged into it, and then one more push.
        r.git(&["checkout", "-q", "-b", "took", &read.to_string()]);
        r.git(&["merge", "-q", "--no-ff", "-m", "take main in", "main"]);
        let took = r.head();
        let after = r.commit("b.txt", "b\n", "topic adds a file");
        // Main goes on after the rebase: none of that is anybody's change here.
        r.git(&["checkout", "-q", "main"]);
        let later = r.commit("later.txt", "main\n", "main adds another file");
        let g = r.open();
        let cfg = Cfg { data: r.dir.join("data"), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP };
        let since = |head: ObjectId, onto: ObjectId| {
            let Out::Json(200, v) = compare(&cfg, &g, &json!({"base": read.to_string(), "head": head.to_string(), "onto": onto.to_string()})).unwrap() else { panic!("not 200") };
            let files: Vec<(String, String)> = v["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().to_owned(), f["patch"].as_str().unwrap_or("").to_owned())).collect();
            (v["since"].clone(), files)
        };
        // Rebased, and the same change: nothing, though main moved under it.
        assert_eq!(since(same, main), (json!({"rewritten": true, "moved": true, "carried": true}), vec![]));
        assert_eq!(since(same, later), (json!({"rewritten": true, "moved": true, "carried": true}), vec![]));
        // Main merged in: nothing by itself, then what was pushed after it, and neither with main's own.
        let taken = json!({"rewritten": false, "moved": true, "carried": true});
        assert_eq!(since(took, later), (taken.clone(), vec![]));
        let (how, files) = since(after, later);
        assert_eq!((how, files.len(), files[0].0.as_str()), (taken, 1, "b.txt"), "{files:?}");
        // Rebased and changed: that alone, over the older change and not over main.
        let (how, files) = since(more, main);
        assert_eq!(how, json!({"rewritten": true, "moved": true, "carried": true}));
        assert_eq!(files.len(), 1, "{files:?}");
        assert!(files[0].1.contains("-one\n+uno") && !files[0].1.contains("+nine"), "{files:?}");
        // Amended where it was.
        let (how, files) = since(amended, main);
        assert_eq!(how, json!({"rewritten": true, "moved": false, "carried": true}));
        assert!(files.len() == 1 && files[0].1.contains("-one\n+uno"), "{files:?}");
        // Pushed to: as without `onto`.
        let (how, files) = since(pushed, main);
        assert_eq!((how, files.len(), files[0].0.as_str()), (Value::Null, 1, "b.txt"));
        // Put on another branch than the one it goes into: what that one had is among it, never left out unsaid.
        r.git(&["checkout", "-q", "-b", "dev", &start.to_string()]);
        r.commit("dev.txt", "dev\n", "dev adds a file");
        r.git(&["checkout", "-q", "-b", "on-dev"]);
        let on_dev = r.commit("a.txt", &body("one", "9"), "topic edits the first line");
        let (how, files) = since(on_dev, later);
        assert_eq!((how, files.len(), files[0].0.as_str()), (json!({"rewritten": true, "moved": false, "carried": true}), 1, "dev.txt"), "{files:?}");
        // And now it goes into that one, and was read when it was on main: nothing of its own changed.
        assert_eq!(since(on_dev, r.git(&["rev-parse", "dev"]).trim().parse().unwrap()), (json!({"rewritten": true, "moved": true, "carried": true}), vec![]));
        // Main has the older one by now, and it was only pushed to: nothing of main's is in it. Then main merged in.
        assert_eq!(since(pushed, read).0, Value::Null);
        r.git(&["checkout", "-q", "-b", "landed", &later.to_string()]);
        r.git(&["merge", "-q", "--no-ff", "-m", "take the older one", &read.to_string()]);
        let landed = r.head();
        r.git(&["checkout", "-q", "-b", "took-landed", &pushed.to_string()]);
        r.git(&["merge", "-q", "--no-ff", "-m", "take main in", "landed"]);
        let (how, files) = since(r.head(), landed);
        assert_eq!((how, files.len(), files[0].0.as_str()), (json!({"rewritten": false, "moved": true, "carried": true}), 1, "b.txt"), "{files:?}");
        // Merged since: main has it, so where it left main isn't known, and it's all that differs.
        assert_eq!(since(more, more).0, json!({"rewritten": true, "moved": true, "carried": false}));
        // Main edited the line the topic had: the older change doesn't go onto it, so it's what differs, main's too.
        r.git(&["checkout", "-q", "main"]);
        let clash = r.commit("a.txt", &body("ONE", "nine"), "main edits the first line");
        r.git(&["checkout", "-q", "-b", "resolved"]);
        let resolved = r.commit("a.txt", &body("one!", "nine"), "topic edits the first line");
        let g = r.open();
        let Out::Json(200, v) = compare(&cfg, &g, &json!({"base": read.to_string(), "head": resolved.to_string(), "onto": clash.to_string()})).unwrap() else { panic!("not 200") };
        assert_eq!((&v["since"], v["totalFiles"].as_u64()), (&json!({"rewritten": true, "moved": true, "carried": false}), Some(3)), "{v}");
        // Its own commit, and none of main's three.
        assert_eq!((v["status"].as_str(), v["totalCommits"].as_u64(), v["commits"][0]["oid"].as_str()), (Some("diverged"), Some(1), Some(resolved.to_string().as_str())), "{v}");
    }

    /// The older change put on a newer base is in no pack: its diff and the diff's colors are read from memory.
    #[test]
    fn a_rebased_change_nobody_committed_is_shown_in_color() {
        let r = crate::merge::tests::Repo::new("rebased-held");
        let body = |first: &str, last: &str| format!("let a = {first};\n{}let z = {last};\n", "// between\n".repeat(8));
        r.commit("a.rs", &body("1", "1"), "start");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let read = r.commit("a.rs", &body("2", "1"), "topic");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.rs", &body("1", "9"), "main");
        r.git(&["checkout", "-q", "-b", "rebased"]);
        let head = r.commit("a.rs", &body("3", "9"), "topic, rebased and changed");
        let g = r.open();
        let data = r.dir.join("data");
        let cfg = Cfg { data, gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP };
        let o = json!({"base": read.to_string(), "head": head.to_string(), "onto": main.to_string(), "hl": true, "hlWait": 5000});
        let Out::Json(200, v) = compare(&cfg, &g, &o).unwrap() else { panic!("not 200") };
        let file = &v["files"][0];
        let patch = file["patch"].as_str().unwrap();
        assert!(patch.contains("-let a = 2;\n+let a = 3;") && !patch.contains("let z"), "{patch}");
        let removed = patch.split('\n').position(|l| l.starts_with('-')).unwrap();
        let spelled: String = file["hl"][removed].as_array().expect("colors").iter().filter_map(|t| t[1].as_str()).collect();
        assert_eq!(spelled, "let a = 2;");
        // Main far ahead: past the walk's caps where it goes is unknown, and the two are compared as they are, never
        // refused for that.
        r.git(&["checkout", "-q", "main"]);
        for i in 0..60 {
            r.commit("b.txt", &format!("{i}\n"), &format!("main {i}"));
        }
        let mut far = o.clone();
        far["onto"] = json!(r.head().to_string());
        let g = r.open();
        let Out::Json(200, v) = compare_capped(&cfg, &g, &far, std::time::Duration::from_secs(60), 30).unwrap() else { panic!("not 200") };
        assert_eq!(v["since"], json!({"rewritten": true, "moved": false, "carried": false}));
    }

    /// Log and compare under their caps: with room, the answers walks gave before (rev_walk's
    /// order, merge base and counts); past a cap, a 422 that says which and what to do.
    #[test]
    fn log_and_compare_stop_at_their_caps() {
        let r = crate::merge::tests::Repo::new("walk-caps");
        let base = r.commit("a", "0\n", "base");
        for i in 1..20 {
            r.commit("a", &format!("{i}\n"), &format!("main {i}"));
        }
        let main = r.head();
        r.git(&["checkout", "-q", "-b", "side", &base.to_string()]);
        for i in 0..5 {
            r.commit("b", &format!("{i}\n"), &format!("side {i}"));
        }
        r.git(&["merge", "-q", "--no-ff", "-m", "merge", "main"]);
        let side = r.head();
        let g = r.open();
        let json = |out: Out| match out {
            Out::Json(status, v) => (status, v),
            _ => panic!("not json"),
        };
        let long = std::time::Duration::from_secs(60);
        // Log: the same commits in the same order as rev_walk by commit time, hidden excluded.
        let o = json!({"start": [side.to_string()], "hide": [base.to_string()], "limit": 1000});
        let (status, v) = json(api::log_capped(&g, &o, long, 1000).unwrap());
        assert_eq!(status, 200);
        let want: Vec<String> = g
            .rev_walk([side])
            .sorting(gix::revision::walk::Sorting::ByCommitTime(Default::default()))
            .with_hidden([base])
            .all()
            .unwrap()
            .map(|i| i.unwrap().id.to_string())
            .collect();
        let got: Vec<String> = v.as_array().unwrap().iter().map(|c| c["oid"].as_str().unwrap().to_owned()).collect();
        assert_eq!(got, want);
        let deep = json!({"start": [side.to_string()], "limit": 5, "after": want[20]});
        let (status, v) = json(api::log_capped(&g, &deep, long, 10).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert_eq!(
            v["error"].as_str().unwrap(),
            "Timeout: listing this page of history took too long to compute (it walked more than 10 commits of history). \
             Start nearer: list from an older commit (ref=<commit id>) rather than paging deep with after."
        );
        let (status, v) = json(api::log_capped(&g, &deep, std::time::Duration::ZERO, 1000).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("time")));
        // Compare: merge base and counts as before; past the cap, a 422.
        let cfg = Cfg { data: r.dir.join("data"), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Default::default(), fill: Default::default(), wait: crate::flight::WAIT_CAP };
        let o = json!({"base": main.to_string(), "head": side.to_string(), "files": false});
        let (status, v) = json(compare_capped(&cfg, &g, &o, long, 1000).unwrap());
        assert_eq!(status, 200);
        assert_eq!((v["mergeBase"].as_str(), v["aheadBy"].as_u64(), v["behindBy"].as_u64()), (Some(main.to_string().as_str()), Some(6), Some(0)));
        let (status, v) = json(compare_capped(&cfg, &g, &o, long, 10).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert!(v["error"].as_str().unwrap().starts_with(&format!("Timeout: comparing {main}...{side} took too long to compute (it walked more than 10 commits")), "{v}");

        // A pull request's diff finds its merge base through the same caps: past them, compare's 422.
        let pr = json!({"base": main.to_string(), "head": side.to_string()});
        let (status, v) = json(api::diff(&cfg, &g, &pr).unwrap());
        assert_eq!((status, v["mergeBase"].as_str()), (200, Some(main.to_string().as_str())), "{v}");
        // Any walk reads the merge, the side's five and main's tip. Past those it varies with the second
        // each commit was made in, so the cap is below them.
        let (status, v) = json(api::diff_with(&cfg, &g, &pr, &|b, h| merge_base_capped(&g, b, h, long, 5)).unwrap());
        assert_eq!((status, v["cap"].as_str()), (422, Some("commits")), "{v}");
        assert!(v["error"].as_str().unwrap().starts_with(&format!("Timeout: finding the merge base of {main} and {side} took too long")), "{v}");
        assert_eq!(merge_base_capped(&g, main, side, std::time::Duration::ZERO, 1000).unwrap_err()["cap"], "time");
        // A pull's commits: what its head has and its base lacks, or not known past a cap.
        let ahead = compare_capped(&cfg, &g, &json!({"base": main.to_string(), "head": side.to_string(), "files": false}), long, 1000).unwrap();
        let ahead = json(ahead).1["aheadBy"].as_u64().unwrap() as usize;
        assert!(ahead > 0);
        assert_eq!(commits_ahead_capped(&g, main, side, long, 1000).unwrap(), Some(ahead));
        assert_eq!(commits_ahead_capped(&g, main, main, long, 1000).unwrap(), Some(0));
        assert_eq!(commits_ahead_capped(&g, main, side, std::time::Duration::ZERO, 1000).unwrap(), None);
    }

    #[test]
    fn archives_and_blame_refuse_past_their_caps_before_the_work() {
        let r = crate::merge::tests::Repo::new("archive-caps");
        for i in 0..5 {
            r.write(&format!("d/f{i}.txt"), &format!("{i}\n"));
        }
        let c = r.commit("big.txt", &"x".repeat((MAX_BLAME_BYTES + 1) as usize), "files");
        let g = r.open();
        let tree = g.find_commit(c).unwrap().tree_id().unwrap().detach();
        // 7 entries (d, its 5 files, big.txt): within the caps, None.
        assert_eq!(archive_over(&g, tree, 100, 1 << 30).unwrap(), None);
        // Past 3 entries it stops at the 4th: what it read is bounded by the cap, not the tree.
        let v = archive_over(&g, tree, 3, 1 << 30).unwrap().expect("over");
        assert_eq!((v["cap"].as_str(), v["entriesRead"].as_u64()), (Some("entries"), Some(4)));
        let v = archive_over(&g, tree, 100, MAX_BLAME_BYTES).unwrap().expect("over");
        assert_eq!(v["cap"].as_str(), Some("bytes"));
        // Blame refuses a file past MAX_BLAME_BYTES from its header, with no walk.
        let cfg = Cfg { data: r.dir.join("data"), ..crate::upload_tests::cfg("http://127.0.0.1:9") };
        let o = json!({"commit": c.to_string(), "path": "big.txt"});
        let Out::Json(422, v) = blame(&cfg, "o/r", &g, &o).unwrap() else { panic!("blame of a big file") };
        assert_eq!((v["cap"].as_str(), v["size"].as_u64()), (Some("size"), Some(MAX_BLAME_BYTES + 1)));
        assert!(v["error"].as_str().unwrap().starts_with("Too large: big.txt"), "{v}");
        let o = json!({"commit": c.to_string(), "path": "d/f1.txt"});
        assert!(matches!(blame(&cfg, "o/r", &g, &o).unwrap(), Out::Json(200, _)));
    }

    #[test]
    fn archives_stream_to_storage_and_read_back_whole() {
        // Built through the forward-only writer (`Forward`, `Upload`) to a gateway that keeps
        // what it is sent: each format must read back with every file, under its prefix.
        let r = crate::merge::tests::Repo::new("archive-stream");
        r.write("docs/a.txt", "alpha\n");
        let c = r.commit("b.txt", &"bravo\n".repeat(10_000), "files");
        let g = r.open();
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = crate::upload_tests::cfg(&url);
        let cfg = Cfg { data: r.dir.join("data"), ..cfg };
        let out = std::env::temp_dir().join(format!("githost-archive-stream-{}", std::process::id()));
        std::fs::create_dir_all(&out).unwrap();
        for (format, list) in [("zip", ["unzip", "-Z1"]), ("tar.gz", ["tar", "-tzf"])] {
            let o = json!({"commit": c.to_string(), "format": format, "prefix": "p"});
            let Out::Json(200, v) = archive(&cfg, "o/r", &g, &o).unwrap() else { panic!("archive {format}") };
            let put = seen.lock().unwrap().iter().rev().find(|(m, p, _)| crate::upload_tests::stores(m, p)).cloned().expect("a put");
            assert!(put.1.ends_with(v["key"].as_str().unwrap()), "{} {v}", put.1);
            assert_eq!(put.2.len() as u64, v["bytes"].as_u64().unwrap());
            let file = out.join(format!("a.{format}"));
            std::fs::write(&file, &put.2).unwrap();
            let listed = std::process::Command::new(list[0]).arg(list[1]).arg(&file).output().unwrap();
            assert!(listed.status.success(), "{format}: {}", String::from_utf8_lossy(&listed.stderr));
            let names = String::from_utf8_lossy(&listed.stdout);
            assert!(names.contains("p/docs/a.txt") && names.contains("p/b.txt"), "{format}: {names}");
            if format == "zip" {
                let t = std::process::Command::new("unzip").arg("-tq").arg(&file).output().unwrap();
                assert!(t.status.success(), "zip CRCs: {}", String::from_utf8_lossy(&t.stdout));
            }
        }
        // Nothing was written to the engine's disk but the archive markers.
        assert!(!cfg.data.join("tmp").exists() || std::fs::read_dir(cfg.data.join("tmp")).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&out);
    }

    #[test]
    fn base64_matches_rfc4648() {
        for (i, o) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(i.as_bytes()), o);
        }
    }

    #[test]
    fn repo_names() {
        assert!(valid_repo("a"));
        assert!(valid_repo("acceptance/a-b.c"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("../x"));
        assert!(!valid_repo(""));
        assert!(!valid_repo("a/"));
    }
}
