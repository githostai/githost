//! What keeps the agents on one person's computer apart, where their person limits them. They run as the same user, so
//! what holds one is Claude Code's: its sandbox, for the commands an agent runs, and its rules and the hook before each
//! tool, for Claude Code's own.
//!
//! githost-runner's folder has every agent's folder and every session's files, and its own credential. All of it is
//! closed to a session, and what's the session's own is open in it: as whole folders, so that an agent which starts
//! later is covered, and a file githost-runner keeps there one day is too.

use serde_json::{Value, json};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

/// What an agent hears of what's closed to it.
const CLOSED: &str = "That's in githost-runner's own folder on this computer, or another agent's, which this computer's \
     owner keeps closed to you. Work in your own folder. To give another agent something, push it or write to them on \
     githost.";

/// What's closed to a session, and what it may open of that.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Apart {
    pub closed: Vec<PathBuf>,
    /// To read and to change.
    pub open: Vec<PathBuf>,
    /// To read alone: what its shell, its git and every agent's Claude Code run.
    pub readable: Vec<PathBuf>,
    /// githost-runner's home here, whose keys are closed in each project's home too, one joined since included.
    pub home: PathBuf,
}

/// Where a session's is kept, in its folder, for the hook before each tool.
pub const FILE: &str = "apart.json";

/// What in the homes of githost-runner beside `home`, and in it, a session or this computer is known to githost by.
pub fn keys(home: &Path) -> Vec<PathBuf> {
    std::iter::once(home.to_path_buf())
        .chain(crate::config::beside(home))
        .flat_map(|h| ["sessions", "state.json", "runner-token"].map(|k| h.join(k)))
        .collect()
}

/// Whether `root` can be closed: where closing it closes only what's githost-runner's: a person may have put their agents' folders somewhere that
/// has much else, such as their home folder, and then an agent couldn't read its own tools.
pub fn closable(root: &Path, person: Option<&Path>, needed: &[&Path]) -> bool {
    root.parent().is_some()
        && person.is_none_or(|p| !p.starts_with(root))
        && !needed.iter().any(|n| n.starts_with(root))
}

impl Apart {
    /// For Claude Code's sandbox. It's nothing where that's off.
    pub fn sandbox(&self) -> Value {
        let open: Vec<PathBuf> = [&self.open[..], &self.readable].concat();
        json!({ "denyRead": said(&self.closed), "allowRead": said(&open) })
    }

    /// Why Claude Code's own tool mayn't do what it asks, from what the hook before it hears; none if it may.
    pub fn refusal(&self, asked: &Value) -> Option<String> {
        let tool = asked["tool_name"].as_str()?;
        let input = &asked["tool_input"];
        let cwd = Path::new(asked["cwd"].as_str().unwrap_or("/"));
        // A server's words aren't paths here, but for the pictures githost's plugin sends from this disk.
        if tool.starts_with("mcp__") {
            // A list, or one in words, which the plugin takes too.
            let images = match input["images"].as_str() {
                Some(words) => serde_json::from_str(words).unwrap_or_default(),
                None => input["images"].clone(),
            };
            return images
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|i| i["path"].as_str())
                .any(|p| self.is_closed(&cwd.join(p), true))
                .then(|| CLOSED.into());
        }
        let at = |k: &str| input[k].as_str().map(|p| cwd.join(p));
        let searches = matches!(tool, "Grep" | "Glob" | "LS");
        let mut paths: Vec<PathBuf> = ["file_path", "notebook_path", "path"]
            .iter()
            .filter_map(|k| at(k))
            .collect();
        if searches && paths.is_empty() {
            paths.push(cwd.to_path_buf());
        }
        // A pattern can lead out of the folder it's looked for in.
        if tool == "Glob"
            && let Some(pattern) = input["pattern"].as_str()
        {
            let plain: PathBuf = Path::new(pattern)
                .components()
                .take_while(|c| {
                    !c.as_os_str()
                        .to_string_lossy()
                        .contains(['*', '?', '[', '{'])
                })
                .collect();
            let from = paths.first().cloned().unwrap_or_default();
            paths.push(from.join(plain));
        }
        let reads = searches || tool == "Read";
        if paths.iter().any(|p| self.is_closed(p, reads)) {
            return Some(CLOSED.into());
        }
        if searches && paths.iter().any(|p| self.is_around(p)) {
            return Some(
                "A search from there would go through other agents' folders on this computer, which are closed to \
                 you. Search a folder further in."
                    .into(),
            );
        }
        None
    }

    /// Whether `p` leads into what's closed, as it's written or where its links go, to a tool that only `reads` or to
    /// any other. The nearest folder around it that a list names decides.
    fn is_closed(&self, p: &Path, reads: bool) -> bool {
        [p.to_path_buf(), plain(p)].iter().any(|p| {
            let Some(p) = real(p) else {
                return true;
            };
            p.ancestors()
                .find_map(|a| {
                    let is = |all: &[PathBuf]| all.iter().any(|x| same(a, x));
                    if is(&self.open) || reads && is(&self.readable) {
                        Some(false)
                    } else if is(&self.readable) || is(&self.closed) {
                        Some(true)
                    } else {
                        None
                    }
                })
                .unwrap_or(false)
        })
    }

    /// Whether what's closed is somewhere inside `p`.
    fn is_around(&self, p: &Path) -> bool {
        let Some(p) = real(&plain(p)) else {
            return true;
        };
        self.closed
            .iter()
            .any(|c| real(c).is_none_or(|c| c.ancestors().skip(1).any(|a| same(a, &p))))
    }
}

/// Why the tool Claude Code asked about (`asked`) is refused, by what's kept at `file`; none if it may go on. What
/// can't be read holds everything, or a file lost would open what it closes.
pub fn refused(file: &Path, asked: Option<&Value>) -> Option<String> {
    let kept = std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Apart>(&b).ok());
    match (kept, asked) {
        (Some(mut apart), Some(asked)) => {
            apart.closed.extend(keys(&apart.home));
            apart.refusal(asked)
        }
        _ => Some(format!(
            "githost-runner couldn't tell what's closed to you on this computer, so you can't use this tool. Tell \
             the computer's owner that {} can't be read, and end your turn here.",
            file.display()
        )),
    }
}

/// By where they really are, which is what the system holds a command to.
fn said(paths: &[PathBuf]) -> Vec<String> {
    let real = |p: &PathBuf| real(p).unwrap_or_else(|| p.clone());
    paths
        .iter()
        .map(|p| real(p).display().to_string())
        .collect()
}

/// `p` without its `.` and `..`, as Claude Code reads one.
fn plain(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// How many links a path may go through, as the system's own limit.
const MOST_LINKS: usize = 40;

/// Where `p`, a whole path, leads: each link in it followed as the system would, those to what isn't there yet
/// included, since a file written through one is made where it leads. None where there are too many to follow.
fn real(p: &Path) -> Option<PathBuf> {
    let mut left: Vec<OsString> = parts(p);
    let mut at = PathBuf::new();
    let mut links = 0;
    while let Some(next) = left.pop() {
        match Path::new(&next).components().next() {
            Some(Component::ParentDir) => {
                at.pop();
                continue;
            }
            Some(Component::CurDir) => continue,
            _ => {}
        }
        // A link's own whole path starts again from the top.
        let to = at.join(&next);
        match std::fs::read_link(&to) {
            Ok(link) => {
                links += 1;
                if links > MOST_LINKS {
                    return None;
                }
                left.extend(parts(&link));
            }
            Err(_) => at = to,
        }
    }
    // No link is left in it. What's there is asked its own name, which Windows has two of.
    let there = at
        .ancestors()
        .find_map(|a| Some((a, a.canonicalize().ok()?)));
    Some(match there {
        Some((a, real)) => match at.strip_prefix(a) {
            Ok(rest) if !rest.as_os_str().is_empty() => real.join(rest),
            _ => real,
        },
        None => at,
    })
}

/// A path's parts, the last first.
fn parts(p: &Path) -> Vec<OsString> {
    let mut all: Vec<OsString> = p.components().map(|c| c.as_os_str().into()).collect();
    all.reverse();
    all
}

/// Whether both are the same file or folder: by what they are where that can be asked, since a Mac's disk takes any case
/// of a name.
fn same(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (a.metadata(), b.metadata()) {
            return (a.dev(), a.ino()) == (b.dev(), b.ino());
        }
    }
    let lower = |p: &Path| {
        real(p)
            .unwrap_or_else(|| p.into())
            .display()
            .to_string()
            .to_lowercase()
    };
    if cfg!(windows) {
        lower(a) == lower(b)
    } else {
        a == b
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// githost-runner's folder with two agents in it, and what's open to the first.
    fn two(d: &Path) -> Apart {
        let d = d.canonicalize().unwrap();
        for f in [
            "agents/one/work",
            "agents/two",
            "sessions/s1",
            "tmp/s1",
            "../out",
        ] {
            std::fs::create_dir_all(d.join("home").join(f)).unwrap();
        }
        std::fs::write(d.join("home/state.json"), "{}").unwrap();
        std::fs::write(d.join("home/sessions/s1/gitconfig"), "").unwrap();
        Apart {
            closed: vec![d.join("home")],
            open: vec![d.join("home/agents/one"), d.join("home/tmp/s1")],
            readable: vec![d.join("home/sessions/s1/gitconfig"), d.join("home/plugin")],
            home: d.join("home"),
        }
    }

    #[test]
    fn a_tool_opens_the_sessions_own_and_nothing_else_there() {
        let d = crate::util::TestDir::new("apart");
        let a = two(&d);
        let home = a.closed[0].clone();
        let cwd = home.join("agents/one");
        let refused = |tool: &str, input: Value| {
            a.refusal(&json!({ "tool_name": tool, "tool_input": input, "cwd": cwd }))
                .is_some()
        };
        let file = |p: &str| json!({ "file_path": home.join(p) });
        for open in [
            "agents/one/a.txt",
            "agents/one/new/deep/b",
            "tmp/s1/x",
            "../out/x",
        ] {
            for tool in ["Read", "Write", "Edit"] {
                assert!(!refused(tool, file(open)), "{tool} {open}");
            }
        }
        for closed in [
            "state.json",
            "runner-token",
            "sessions/s1/settings.json",
            "sessions/later/settings.json",
            "agents/two/.claude/settings.json",
            "agents/later/x",
            "agents/one/../two/x",
            "agents/one-more/x",
        ] {
            for tool in ["Read", "Write", "Edit"] {
                assert!(refused(tool, file(closed)), "{tool} {closed}");
            }
        }
        assert!(refused(
            "NotebookEdit",
            json!({ "notebook_path": home.join("agents/two/n.ipynb") })
        ));
        // What every agent's Claude Code runs is for reading.
        for f in ["sessions/s1/gitconfig", "plugin/v1/hooks/register.ts"] {
            assert!(!refused("Read", file(f)), "{f}");
            for tool in ["Write", "Edit", "SomethingNew"] {
                assert!(refused(tool, file(f)), "{tool} {f}");
            }
        }
        // A search by where it starts, or where its pattern leads; from around what's closed, not at all.
        assert!(!refused("Grep", json!({ "pattern": "x" })));
        assert!(!refused("Glob", json!({ "pattern": "**/*.ts" })));
        assert!(refused("Grep", json!({ "pattern": "x", "path": "../two" })));
        assert!(refused("Glob", json!({ "pattern": "../two/**" })));
        assert!(refused(
            "Grep",
            json!({ "pattern": "x", "path": home.join("..") })
        ));
        assert!(!refused("Read", json!({ "file_path": home.join("..") })));
        // What a command names is the sandbox's to hold, and a server's words aren't paths here.
        assert!(!refused("Bash", json!({ "command": "ls" })));
        assert!(!refused("mcp__githost__read_file", file("state.json")));
        let picture =
            |p: &str| json!({ "images": [{ "path": "own.png" }, { "path": home.join(p) }] });
        assert!(!refused(
            "mcp__githost__comment",
            picture("agents/one/a.png")
        ));
        assert!(refused(
            "mcp__githost__comment",
            picture("agents/two/a.png")
        ));
        let words = json!({ "images": picture("agents/two/a.png")["images"].to_string() });
        assert!(refused("mcp__githost__comment", words));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_what_it_leads_to() {
        use std::os::unix::fs::symlink;
        let d = crate::util::TestDir::new("apart-links");
        let a = two(&d);
        let home = a.closed[0].clone();
        let own = home.join("agents/one");
        symlink(home.join("agents/two"), own.join("friend")).unwrap();
        symlink("../two/not-yet", own.join("later")).unwrap();
        symlink(&own, d.join("way-in")).unwrap();
        let refused = |p: PathBuf| {
            a.refusal(
                &json!({ "tool_name": "Write", "tool_input": { "file_path": p }, "cwd": own }),
            )
            .is_some()
        };
        assert!(refused(own.join("friend/x")));
        assert!(refused(own.join("later")));
        assert!(!refused(d.join("way-in/x")));
        // A link to a link, and one whose own words go up from a folder that's a link: neither leads anywhere yet.
        symlink("hop", own.join("first")).unwrap();
        symlink("../two/hopped", own.join("hop")).unwrap();
        assert!(refused(own.join("first")));
        std::fs::create_dir_all(own.join("d1/d2")).unwrap();
        symlink(&own, own.join("d1/d2/l")).unwrap();
        assert!(refused(own.join("d1/d2/l/later")));
        symlink("mine/new", own.join("fine")).unwrap();
        assert!(!refused(own.join("fine")));
        symlink("round", own.join("round")).unwrap();
        assert!(refused(own.join("round")));
        // As it's opened, `..` after a link goes up from where the link leads.
        assert!(refused(own.join("friend/../two/x")));
    }

    #[test]
    fn a_project_joined_since_has_its_keys_closed() {
        let d = crate::util::TestDir::new("apart-joined");
        let home = d.canonicalize().unwrap().join("home");
        std::fs::create_dir_all(home.join("sessions")).unwrap();
        let kept = Apart {
            closed: keys(&home),
            home: home.clone(),
            ..Apart::default()
        };
        let file = home.join("kept.json");
        std::fs::write(&file, serde_json::to_vec(&kept).unwrap()).unwrap();
        let key = home.join("projects/0011223344556677-web/runner-token");
        std::fs::create_dir_all(key.parent().unwrap()).unwrap();
        std::fs::write(&key, "t").unwrap();
        let read = |p: &Path| {
            let asked =
                json!({ "tool_name": "Read", "tool_input": { "file_path": p }, "cwd": home });
            refused(&file, Some(&asked))
        };
        assert!(read(&key).is_some());
        assert!(read(&home.join("agents/x")).is_none());
        // What can't be read opens nothing.
        assert!(refused(&file, None).is_some());
        assert!(refused(&home.join("gone"), Some(&json!({ "tool_name": "Bash" }))).is_some());
    }

    #[test]
    fn a_folder_with_much_else_in_it_isnt_closed() {
        let me = Path::new("/srv/ada");
        let exe = Path::new("/opt/githost/githost-runner");
        let closable = |root: &str| closable(Path::new(root), Some(me), &[exe]);
        assert!(closable("/srv/ada/.githost-runner"));
        assert!(closable("/srv/agents"));
        assert!(!closable("/srv/ada"));
        assert!(!closable("/srv"));
        assert!(!closable("/opt/githost"));
        assert!(!closable("/"));
    }
}
