//! A person's codespace made ready to work in (program#474): its repository cloned at the branch they
//! chose, and the setup they said to run, its devcontainer.json, applied.
//!
//! - **Once for a codespace.** Its whole disk is saved when it sleeps and comes back whole, so what the
//!   setup installed is still there. An agent's machine keeps only its home folder, and is set up again in
//!   each container (runner.rs `apply_codespace`). Only `postStartCommand` runs at every start.
//! - **The disk says whether it's set up, never githost's record.** A machine that dies before its disk is
//!   first saved comes back empty, and is set up again whatever githost was told.
//! - **It ends `done` or `failed`,** with nothing to run too. Agents start here after that, and the disk is
//!   first saved then. A failure keeps nobody out: the terminal opens from the start, and
//!   agents still work here.
//! - **It goes on where it stopped** when githostd is started again partway, after the last step done.
//!   A clone cut short starts over, since it's put in its place only when all its files are there.
//! - **Its files come first, and its history after** (history.rs): the clone goes in its place with its newest
//!   commit, for its person to work in, and the rest joins it there. Until then the setup is `cloning`, so no agent
//!   and no command of the setup's meets a `git log` or a merge that's cut short. What's still to come is kept here,
//!   and gone on with at the next start. `.git/shallow` doesn't say it: a person may want a shallow clone.
//! - **One that failed is run again when somebody asks** (`githost-runner retry-setup`), from the step that
//!   failed, or an earlier one whose line they changed: with devcontainer.json as it is in the folder then,
//!   and with the access of whoever asks.
//! - **One that ran without its history can be run again too,** whole, once the history is here: a step that read it,
//!   to work out a version say, may have finished with a wrong answer. Each new terminal and the page say so.
//!
//! How far it got is in githostd's own folder, and what it printed in the creation log. No credential is
//! in either.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::devcontainer::{self, Devcontainer, Env, Log, Phase, Place, Registry, Res};

/// What githost says a codespace is opened on.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Opened {
    /// What its person calls it.
    pub name: String,
    /// Its page on githost, in full.
    #[serde(default)]
    pub page: Option<String>,
    /// Its person's own login.
    #[serde(default)]
    pub login: Option<String>,
    /// What its person's commits are made as, until they set their own.
    #[serde(default)]
    pub git: Option<Git>,
    pub repository: Option<Repository>,
    /// Why its repository isn't to be cloned, for its person to read.
    #[serde(default)]
    pub refused: Option<String>,
    /// The setup its person said to run, as it was at the commit they saw.
    pub devcontainer: Option<Devcontainer>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Git {
    pub name: String,
    pub email: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Repository {
    /// `heron/harbor`.
    pub name: String,
    /// The branch, by name.
    #[serde(rename = "ref")]
    pub branch: String,
}

/// How its setup stands, as githostd reports it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Setup {
    Cloning,
    /// `step`: `features`, or the devcontainer.json command it's at.
    Running {
        step: String,
    },
    /// Finished, or there was nothing to run.
    Done,
    /// `why`, in a sentence, and the file that says more.
    Failed {
        why: String,
        log: PathBuf,
    },
}

impl Setup {
    /// Whether it's over, so agents may start and the disk may be saved.
    pub fn over(&self) -> bool {
        matches!(self, Setup::Done | Setup::Failed { .. })
    }
}

/// What's kept between githostd's starts.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Kept {
    /// What its person calls it, and its repository, as githost last said.
    name: String,
    repository: Option<String>,
    setup: Setup,
    /// Its person's login, as githost last said: a shell may open before githost says it again.
    #[serde(default)]
    login: Option<String>,
    /// Its repository's clone, once it's whole.
    workspace: Option<PathBuf>,
    /// That clone began with its files alone, and this is how the rest of its history stands. None: it's all there.
    #[serde(default)]
    history: Option<History>,
    /// Steps of its setup ran while that was missing, and haven't since.
    #[serde(default)]
    short: bool,
    /// The setup it began with, which a later start goes on with.
    devcontainer: Option<Devcontainer>,
    /// The last phase done (`Phase::name`).
    phase: Option<String>,
    /// The environment its features added, as written.
    feature_env: Env,
    /// An agent asked for the run that's going on. Cut short, it isn't gone on with as the person.
    #[serde(default)]
    by_agent: bool,
    /// The setup its person last said yes to, where an agent's `retry-setup` has since put its own in
    /// `devcontainer`: what each later start runs as the person (`postStartCommand`). An agent's is for
    /// the run it asked for alone. None: `devcontainer` is the person's.
    #[serde(default)]
    persons: Option<Devcontainer>,
    /// The container start (`container_start`) `postStartCommand` last ran in.
    started_in: String,
}

/// A history that isn't in its clone.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum History {
    /// For the first time: agents and the setup wait for it.
    Coming,
    /// It couldn't be brought. Each start asks again, and nobody waits.
    Missing,
}

impl History {
    pub fn name(self) -> &'static str {
        match self {
            History::Coming => "coming",
            History::Missing => "missing",
        }
    }

    /// What a terminal says of it as it opens.
    pub fn words(self) -> &'static str {
        match self {
            History::Coming => HISTORY_COMING,
            History::Missing => {
                "Only the newest commits are here: the rest of its history couldn't be brought. Before you merge, read \
                 git log or revert an older commit, run\n\n  git fetch --unshallow"
            }
        }
    }

    /// `kept`, unless the clone at `work` has it all by now: its person may have run `git fetch --unshallow`.
    fn still(kept: Option<History>, work: &Path) -> Option<History> {
        kept.filter(|_| work.join(".git/shallow").exists())
    }
}

/// How its history stands to its person, where there's something to say of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Said {
    Not(History),
    /// It's all here, and its setup ran before it was.
    Late,
}

impl Said {
    fn of(k: &Kept, work: &Path) -> Option<Said> {
        match History::still(k.history, work) {
            Some(h) => Some(Said::Not(h)),
            None => (k.short && k.setup.over()).then_some(Said::Late),
        }
    }

    /// For the page (`/ls`).
    pub fn name(self) -> &'static str {
        match self {
            Said::Not(h) => h.name(),
            Said::Late => "late",
        }
    }

    /// What a terminal says of it as it opens.
    pub fn words(self) -> &'static str {
        match self {
            Said::Not(h) => h.words(),
            Said::Late => {
                "All its history is here now, but its setup ran without it. If the setup reads the history, to work out a \
                 version for instance, run it again:\n\n  githost-runner retry-setup"
            }
        }
    }
}

/// How much of a repository a clone brought.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cloned {
    Whole,
    /// Its files, with its newest commits: the rest of its history and its other branches are still to come.
    Files,
    /// All of its branch: only the other branches and the tags are still to come.
    Branch,
}

/// What a terminal says while a clone's history is on its way. To git the oldest commit it has is the first there ever
/// was: reverted, it takes every file with it.
const HISTORY_COMING: &str = "You can work and commit here now. Its older history is still coming. Until it's here, git log and merges \
     stop short, and reverting anything but the newest commit can delete files.";

/// What only githostd knows of the machine.
pub struct Machine<'a> {
    /// Where its repository's folder goes: `/workspaces`, as in Codespaces.
    pub root: PathBuf,
    /// This container start's name.
    pub start: String,
    /// The image its repository asks for, where githost had only its standard one (`GITHOST_IMAGE_MISSING`).
    pub missing: Option<String>,
    /// The creation log's files.
    pub logs: Vec<PathBuf>,
    /// Where features are kept once fetched.
    pub cache: PathBuf,
    /// Clone a repository's branch into a folder that isn't there yet, as the codespace's person.
    pub clone: &'a dyn Fn(&Repository, &Path) -> Res<Cloned>,
    /// Bring the files kept in Git LFS into the clone at that path.
    pub large: &'a dyn Fn(&Repository, &Path),
    /// Bring the rest of its history into the clone at the first path, by way of a folder at the second.
    pub history: &'a dyn Fn(&Repository, &Path, &Path) -> Res<()>,
    /// Where and as whom the setup's commands run, in this workspace.
    pub place: &'a dyn Fn(&Path) -> Place,
    /// Put the setup's environment in the codespace's own shells.
    pub shells: &'a dyn Fn(&Devcontainer, &Place, &Env),
    /// False once githostd is stopping: what fails then is no failure of the setup's.
    pub live: &'a dyn Fn() -> bool,
    /// Told each time the setup's state changes.
    pub told: &'a dyn Fn(&Setup),
}

/// What a shell that opens before the repository is there reads of it (first_shell.rs).
#[derive(Debug)]
pub struct Standing {
    pub repository: Option<String>,
    pub login: Option<String>,
    /// Its folder, once it's there.
    pub workspace: Option<PathBuf>,
    /// How its history stands, where there's something to say of it.
    pub history: Option<Said>,
    pub over: bool,
    /// Why its setup failed, with where to read more.
    pub failed: Option<String>,
}

impl Standing {
    /// None before githost has said what the codespace is opened on.
    pub fn read(home: &Path) -> Option<Standing> {
        let k: Kept = serde_json::from_slice(&std::fs::read(home.join(FILE)).ok()?).ok()?;
        let workspace = k.workspace.clone().filter(|w| w.is_dir());
        let history = workspace.as_ref().and_then(|w| Said::of(&k, w));
        Some(Standing {
            repository: k.repository,
            login: k.login,
            history,
            workspace,
            over: k.setup.over(),
            failed: match k.setup {
                Setup::Failed { why, log } => Some(format!("{why}\nThe log: {}", log.display())),
                _ => None,
            },
        })
    }
}

/// The folder a repository, `owner/name`, is cloned into.
pub fn folder_name(repository: &str) -> Option<&str> {
    let dir = repository.rsplit('/').next().unwrap_or_default();
    (!matches!(dir, "" | "." | "..")).then_some(dir)
}

const FILE: &str = "own-codespace.json";

/// The setup a person's codespace has for the clone at `workspace`, as it's kept in `home`: theirs, and never one an
/// agent asked for in its place.
pub fn devcontainer_kept(home: &Path, workspace: &Path) -> Option<Devcontainer> {
    let k: Kept = serde_json::from_slice(&std::fs::read(home.join(FILE)).ok()?).ok()?;
    crate::runner::same_folder(k.workspace.as_deref()?, workspace)
        .then(|| k.persons.or(k.devcontainer))
        .flatten()
}

pub struct OwnCodespace {
    file: PathBuf,
    kept: Mutex<Option<Kept>>,
    turn: Mutex<()>,
}

/// So a setup that fails for want of what the image has isn't taken for a mistake in it. A codespace keeps
/// the image it was made on.
fn not_its_image(image: &str) -> String {
    format!(
        "This codespace is on githost's standard image: {image}, which its repository asks for, wasn't \
         available when it was made. Something its setup needs may be missing."
    )
}

/// What somebody types to run a setup that failed again.
pub const RETRY: &str = "githost-runner retry-setup";

fn hold<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl OwnCodespace {
    /// As it was left, from githostd's own folder.
    pub fn load(home: &Path) -> Res<OwnCodespace> {
        let file = home.join(FILE);
        let mut kept: Option<Kept> = match std::fs::read(&file) {
            // One that can't be read isn't a new codespace: setting up again would run over its person's work.
            Ok(b) => {
                Some(serde_json::from_slice(&b).map_err(|e| format!("{}: {e}", file.display()))?)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("{}: {e}", file.display())),
        };
        // A run an agent asked for that was cut short has failed: going on with it would be as the person.
        if let Some(k) = kept.as_mut().filter(|k| k.by_agent && !k.setup.over()) {
            k.by_agent = false;
            k.setup = Setup::Failed {
                why: "it was stopped partway while an agent was running it again".into(),
                log: crate::devcontainer::CREATION_LOG.into(),
            };
        }
        Ok(OwnCodespace {
            file,
            kept: Mutex::new(kept),
            turn: Mutex::new(()),
        })
    }

    /// How its setup stands; None before it began.
    pub fn setup(&self) -> Option<Setup> {
        hold(&self.kept).as_ref().map(|k| k.setup.clone())
    }

    /// Its repository, `owner/name`, as githost last said.
    pub fn repository(&self) -> Option<String> {
        hold(&self.kept).as_ref().and_then(|k| k.repository.clone())
    }

    /// Its repository's folder, once it's there.
    pub fn workspace(&self) -> Option<PathBuf> {
        hold(&self.kept)
            .as_ref()
            .and_then(|k| k.workspace.clone())
            .filter(|w| w.is_dir())
    }

    /// Its person's login, as githost last said.
    pub fn login(&self) -> Option<String> {
        hold(&self.kept).as_ref().and_then(|k| k.login.clone())
    }

    /// How the history of the repository that's there to work in stands. None when it's all there.
    pub fn history(&self) -> Option<History> {
        let work = self.workspace()?;
        History::still(hold(&self.kept).as_ref()?.history, &work)
    }

    /// What its person is told of that history, on its page.
    pub fn history_said(&self) -> Option<Said> {
        let work = self.workspace()?;
        Said::of(hold(&self.kept).as_ref()?, &work)
    }

    /// What an agent is told as it starts, where that history couldn't be brought.
    pub fn without_history(&self) -> Option<String> {
        self.history().filter(|h| *h == History::Missing)?;
        let work = self.workspace()?;
        Some(format!(
            "Only the newest commits of {} are in {}: the rest of its history couldn't be brought. Before you merge, \
             rebase, revert an older commit or read its history there, run `git fetch --unshallow`: until then git takes \
             the oldest it has for the first there ever was, and reverting that deletes every file.",
            self.repository().unwrap_or_default(),
            work.display()
        ))
    }

    /// Whether its repository may still come: it isn't there, and its setup isn't over.
    pub fn cloning(&self) -> bool {
        self.workspace().is_none() && self.setup().is_none_or(|s| !s.over())
    }

    /// What its person's first terminal says of it, above what they can do there.
    pub fn about(&self, missing: Option<&str>) -> String {
        let Some(k) = hold(&self.kept).clone() else {
            return String::new();
        };
        let mut out = String::new();
        if let Some(repository) = &k.repository {
            let on = k
                .workspace
                .as_ref()
                .and_then(|w| std::fs::read_to_string(w.join(".git/HEAD")).ok())
                .and_then(|h| {
                    Some(format!(
                        " on {}",
                        h.trim().strip_prefix("ref: refs/heads/")?
                    ))
                })
                .unwrap_or_default();
            out = format!("{}: {repository}{on}\n", k.name);
        }
        if let Some(image) = missing {
            out += &format!("{}\n", not_its_image(image));
        }
        if let (Some(dc), Some(w)) = (&k.devcontainer, &k.workspace)
            && dc.image_missing.is_some()
        {
            out += &format!(
                "Its repository describes a machine of its own in {}. To start it here, in Docker: devcontainer up {}\n",
                dc.path,
                devcontainer::up_args(w, &dc.path)
            );
        }
        out += &match &k.setup {
            Setup::Cloning if k.workspace.is_some() => format!("{HISTORY_COMING}\n"),
            // While it's cloned, the terminal says so itself (first_shell.rs).
            Setup::Done | Setup::Cloning => String::new(),
            Setup::Running { step } => format!("Its setup is still running ({step}).\n"),
            Setup::Failed { why, log } => {
                format!(
                    "Its setup failed: {why}\nThe log: {}\nOnce it's fixed, go on from there: {RETRY}\n",
                    log.display()
                )
            }
        };
        // Names and git's words, on a terminal.
        out.retain(|c| c == '\n' || !c.is_control());
        out
    }

    fn keep(&self, k: &Kept, told: &dyn Fn(&Setup)) -> Res<()> {
        let b = serde_json::to_vec(k).map_err(|e| e.to_string())?;
        crate::util::write_private(&self.file, &b)
            .map_err(|e| format!("{}: {e}", self.file.display()))?;
        let before = hold(&self.kept).replace(k.clone());
        if before.is_none_or(|b| b.setup != k.setup) {
            told(&k.setup);
        }
        Ok(())
    }

    /// What its person's setup gives everything here to run with (`devcontainer::launch_env`), over the environment
    /// `place` gives. An agent's own `retry-setup` adds nothing to it (`Kept::persons`). Empty with no setup.
    pub fn environment(&self, place: &dyn Fn(&Path) -> Place) -> Env {
        let kept = hold(&self.kept).clone();
        let Some(k) = kept else { return Env::new() };
        let (Some(dc), Some(workspace)) = (k.persons.or(k.devcontainer), k.workspace) else {
            return Env::new();
        };
        if dc.recovery {
            return Env::new();
        }
        let place = place(&workspace);
        let env = devcontainer::env_of(&dc, &place, &k.feature_env);
        devcontainer::launch_env(env, &place.base_env, &place.pass_env)
    }

    /// The devcontainer.json its setup is from, in its repository's folder: None with none, or with no clone.
    pub fn setup_file(&self) -> Option<(PathBuf, String)> {
        let path = hold(&self.kept)
            .as_ref()?
            .devcontainer
            .as_ref()?
            .path
            .clone();
        Some((self.workspace()?.join(&path), path))
    }

    /// Take a setup that failed as one to go on with: `open` then does. `now` is its devcontainer.json as
    /// it is in the folder. One that ran without its history begins again once that's here, failed or not. An
    /// error is why there's nothing to run again.
    pub fn again(&self, now: Option<Devcontainer>, by_agent: bool) -> Res<()> {
        let mut held = hold(&self.kept);
        let said = |k: &Kept| Said::of(k, k.workspace.as_deref().filter(|w| w.is_dir())?);
        let k = match held.as_mut() {
            Some(k) if matches!(k.setup, Setup::Failed { .. }) => k,
            Some(k) if k.setup == Setup::Done && said(k) == Some(Said::Late) => k,
            Some(k) if k.setup == Setup::Done && k.short && said(k).is_some() => {
                return Err(
                    "The setup ran without its repository's history, which still isn't here. Bring it first, with \
                     `git fetch --unshallow`, and then run this again."
                        .into(),
                );
            }
            Some(k) if k.setup == Setup::Done => {
                return Err("The setup finished, so there's nothing to run again.".into());
            }
            _ => return Err("The setup is still running.".into()),
        };
        let mut next = k.clone();
        next.by_agent = by_agent;
        if said(k) == Some(Said::Late) {
            next.history = None;
            next.short = false;
            next.phase = None;
            next.feature_env = Vec::new();
        }
        // Its folder gone, everything is to do again.
        if next.workspace.as_ref().is_some_and(|w| !w.is_dir()) {
            next.workspace = None;
            next.phase = None;
        }
        // A person's retry runs the folder's file, or with none there what they last said yes to: never an agent's.
        let now = if by_agent {
            now
        } else {
            now.or_else(|| next.persons.clone())
        };
        if let Some(now) = now {
            let done = next.phase.as_deref().and_then(Phase::of_name);
            next.phase = next
                .devcontainer
                .as_ref()
                .and_then(|was| unchanged(was, &now, done))
                .map(|p| p.name().into());
            // An agent's run never changes what later starts run as the person; their own retry does.
            if by_agent {
                next.persons = next.persons.take().or_else(|| next.devcontainer.clone());
            } else {
                next.persons = None;
            }
            next.devcontainer = Some(now);
        }
        next.setup = match (&next.workspace, &next.devcontainer) {
            (Some(_), Some(dc)) => step_after(dc, next.phase.as_deref().and_then(Phase::of_name)),
            _ => Setup::Cloning,
        };
        let b = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
        crate::util::write_private(&self.file, &b)
            .map_err(|e| format!("{}: {e}", self.file.display()))?;
        *k = next;
        Ok(())
    }

    /// This turn at running the setup, which nothing else runs in until it's let go: githostd's own at its
    /// start waits for it, and somebody's `retry-setup` is told instead (`try_turn`).
    pub fn turn(&self) -> std::sync::MutexGuard<'_, ()> {
        hold(&self.turn)
    }

    pub fn try_turn(&self) -> Option<std::sync::MutexGuard<'_, ()>> {
        match self.turn.try_lock() {
            Ok(turn) => Some(turn),
            Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => None,
        }
    }

    /// The step a setup is at, with what it runs, for whoever asked for it.
    pub fn step_line(&self, s: &Setup) -> String {
        let step = match s {
            Setup::Cloning => return "Cloning its repository...".into(),
            Setup::Running { step } => step,
            Setup::Done | Setup::Failed { .. } => return String::new(),
        };
        let command = hold(&self.kept)
            .as_ref()
            .and_then(|k| k.devcontainer.as_ref())
            .and_then(|dc| command_of(dc, step))
            .and_then(|c| match serde_json::to_value(c) {
                Ok(serde_json::Value::String(line)) => Some(line),
                Ok(other) => Some(other.to_string()),
                Err(_) => None,
            });
        match command {
            // On a terminal, and a repository's own words.
            Some(c) => format!(
                "Running {step}: {}",
                c.replace(|c: char| c.is_control(), " ")
            ),
            None => format!("Running {step}..."),
        }
    }

    /// Make it ready, or go on making it ready, and at a later start run what each start runs. Called
    /// once at each of githostd's, off its main thread, since a setup may take many minutes.
    pub fn open(&self, opened: &Opened, m: &Machine) -> Res<()> {
        let log = Log::open(&m.logs);
        let mut k = hold(&self.kept).clone().unwrap_or(Kept {
            name: String::new(),
            repository: None,
            login: None,
            setup: Setup::Cloning,
            workspace: None,
            history: None,
            short: false,
            devcontainer: opened.devcontainer.clone(),
            phase: None,
            feature_env: Vec::new(),
            by_agent: false,
            persons: None,
            started_in: String::new(),
        });
        // Its person may no longer use codespaces on its repository, as when githost wakes it only to keep its
        // work: nothing of theirs runs, neither a setup step nor a start, and nothing changes, so once they may
        // again the next open goes on where it stood. Never cloned, it fails with why (`set_up`).
        if let (Some(why), Some(_)) = (&opened.refused, &k.workspace) {
            log.line(why);
            return self.keep(&k, m.told);
        }
        k.name = opened.name.clone();
        k.repository = opened.repository.as_ref().map(|r| r.name.clone());
        k.login.clone_from(&opened.login);
        if !k.setup.over() {
            if let Some(image) = &m.missing {
                log.line(&not_its_image(image));
            }
            let r = self.set_up(&mut k, opened, m, &log);
            if r.is_err() && !(m.live)() {
                // Cut short, and not failed: the next start goes on from the last step done.
                return Ok(());
            }
            k.setup = match r {
                Ok(()) => Setup::Done,
                Err(why) => {
                    log.line(&why);
                    Setup::Failed {
                        why,
                        log: log.paths().first().cloned().unwrap_or_default(),
                    }
                }
            };
            return self.keep(&k, m.told);
        }
        if k.setup == Setup::Done && k.started_in != m.start {
            // It's set up already, whatever this does: a start's own command that fails is in the log.
            if let Err(why) = self.start(&mut k, m, &log) {
                log.line(&why);
            }
        }
        // It couldn't be brought before. It's asked for again at each start, which holds nobody up.
        if let (Some(_), Some(repo), Some(w)) = (k.history, &opened.repository, k.workspace.clone())
        {
            let r = self.bring_history(&mut k, repo, &w, m, &log);
            if r.is_err() && !(m.live)() {
                return Ok(());
            }
            r?;
        }
        self.keep(&k, m.told)
    }

    /// The rest of its history, asked for once. It's an error only when githostd is stopping, or can't keep what came
    /// of it.
    fn bring_history(
        &self,
        k: &mut Kept,
        repo: &Repository,
        work: &Path,
        m: &Machine,
        log: &Log,
    ) -> Res<()> {
        self.keep(k, m.told)?;
        k.history = match self.history_of(repo, work, m, log) {
            Ok(()) => None,
            // Cut short, and not failed: the next start asks again.
            Err(why) if !(m.live)() => return Err(why),
            Err(why) => {
                log.line(&why);
                Some(History::Missing)
            }
        };
        self.keep(k, m.told)
    }

    fn set_up(&self, k: &mut Kept, opened: &Opened, m: &Machine, log: &Log) -> Res<()> {
        if let (Some(why), None) = (&opened.refused, &k.workspace) {
            return Err(why.clone());
        }
        let Some(repo) = &opened.repository else {
            return Ok(());
        };
        let workspace = match &k.workspace {
            Some(w) => w.clone(),
            None => {
                self.keep(k, m.told)?;
                let (w, cloned) = self.clone_of(repo, m, log)?;
                k.workspace = Some(w.clone());
                k.history = (cloned == Cloned::Files).then_some(History::Coming);
                w
            }
        };
        // Before any step too: a build may read them.
        if crate::lfs::to_come(&workspace) {
            k.setup = Setup::Cloning;
            self.keep(k, m.told)?;
            log.line("Bringing its large files, kept in Git LFS...");
            (m.large)(repo, &workspace);
            log.line(
                &match std::fs::read_to_string(workspace.join(".git").join(crate::lfs::NOTE)) {
                    Ok(note) => note,
                    Err(_) => "Its large files are all here".into(),
                },
            );
        }
        // Before any step, since one may read it. Where it can't be brought, they run all the same: most don't.
        if k.history.is_some() {
            k.setup = Setup::Cloning;
            self.bring_history(k, repo, &workspace, m, log)?;
        }
        let Some(dc) = k.devcontainer.clone() else {
            return self.keep(k, m.told);
        };
        if dc.recovery {
            // Its first note is why nothing of it can be applied. Mended, it's run again.
            let why = dc.notes.first().cloned();
            return Err(why.unwrap_or_else(|| format!("{} can't be applied", dc.path)));
        }
        let place = (m.place)(&workspace);
        let done = k.phase.as_deref().and_then(Phase::of_name);
        if done < Some(Phase::PostCreated) {
            k.short |= k.history.is_some()
                && (dc.on_create_command.is_some()
                    || dc.update_content_command.is_some()
                    || dc.post_create_command.is_some());
            k.setup = step_after(&dc, done);
            self.keep(k, m.told)?;
            let done = done.map(|p| (p, k.feature_env.clone()));
            let mut lost = None;
            let mut at = |phase: Phase, env: &Env| {
                k.phase = Some(phase.name().into());
                k.feature_env = env.clone();
                k.setup = step_after(&dc, Some(phase));
                if let Err(e) = self.keep(k, m.told) {
                    lost = Some(e);
                }
            };
            let registry = Registry::new();
            let env = devcontainer::create(&dc, &place, &m.cache, &registry, log, done, &mut at)?;
            if let Some(e) = lost {
                return Err(e);
            }
            k.feature_env = env;
        }
        (m.shells)(&dc, &place, &k.feature_env);
        self.start(k, m, log)
    }

    /// The rest of its history, brought into its clone. Its person may have moved or removed that meanwhile.
    fn history_of(&self, repo: &Repository, work: &Path, m: &Machine, log: &Log) -> Res<()> {
        if !work.join(".git").is_dir() {
            log.line(&format!(
                "{} isn't a clone anymore, so its history was left out",
                work.display()
            ));
            return Ok(());
        }
        if History::still(Some(History::Coming), work).is_none() {
            log.line("Its history is all here already");
            return Ok(());
        }
        let by = m.root.join(".codespaces").join("history");
        let _ = std::fs::remove_dir_all(&by);
        devcontainer::ensure_dir(&by)?;
        log.line(&format!("Bringing the rest of {}'s history...", repo.name));
        let came = (m.history)(repo, work, &by.join("whole.git"));
        let _ = std::fs::remove_dir_all(&by);
        came.map_err(|e| {
            format!(
                "{} has only its newest commits, since the rest of its history couldn't be brought: {}",
                repo.name,
                e.trim()
            )
        })?;
        log.line("Its history is all here");
        Ok(())
    }

    /// Its repository, cloned beside where it goes and moved there once all its files are in it.
    fn clone_of(&self, repo: &Repository, m: &Machine, log: &Log) -> Res<(PathBuf, Cloned)> {
        let Some(dir) = folder_name(&repo.name) else {
            return Err(format!("{:?} isn't a repository's name", repo.name));
        };
        let to = m.root.join(dir);
        if to.exists() {
            // Its person made it meanwhile, in a terminal that opened before this was done.
            return Err(format!(
                "{} was there already, so {} wasn't cloned into it",
                to.display(),
                repo.name
            ));
        }
        let from = m.root.join(".codespaces").join("cloning").join(dir);
        let _ = std::fs::remove_dir_all(&from);
        devcontainer::ensure_dir(from.parent().unwrap_or(&m.root))?;
        log.line(&format!("Cloning {} at {}...", repo.name, repo.branch));
        let cloned = (m.clone)(repo, &from).and_then(|cloned| {
            if to.exists() {
                return Err(format!("{} was made meanwhile", to.display()));
            }
            std::fs::rename(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
            Ok(cloned)
        });
        let _ = std::fs::remove_dir_all(&from);
        let cloned =
            cloned.map_err(|e| format!("{} couldn't be cloned: {}", repo.name, e.trim()))?;
        log.line(&format!("Cloned into {}", to.display()));
        Ok((to, cloned))
    }

    /// What runs at each start of its container.
    fn start(&self, k: &mut Kept, m: &Machine, log: &Log) -> Res<()> {
        k.started_in = m.start.clone();
        // As the person: what they said yes to, never what an agent's retry ran.
        let (Some(dc), Some(workspace)) =
            (k.persons.as_ref().or(k.devcontainer.as_ref()), &k.workspace)
        else {
            return Ok(());
        };
        if dc.recovery || dc.post_start_command.is_none() {
            return Ok(());
        }
        if !workspace.is_dir() {
            return Err(format!(
                "{} isn't there anymore, so postStartCommand didn't run",
                workspace.display()
            ));
        }
        let place = (m.place)(workspace);
        let env = devcontainer::env_of(dc, &place, &k.feature_env);
        devcontainer::start(dc, &place, &env, log)
    }
}

fn command_of<'a>(dc: &'a Devcontainer, step: &str) -> Option<&'a devcontainer::Cmd> {
    match step {
        "onCreateCommand" => dc.on_create_command.as_ref(),
        "updateContentCommand" => dc.update_content_command.as_ref(),
        "postCreateCommand" => dc.post_create_command.as_ref(),
        "postStartCommand" => dc.post_start_command.as_ref(),
        _ => None,
    }
}

/// The last step done that `now` would do the same, of those done with `was`.
fn unchanged(was: &Devcontainer, now: &Devcontainer, done: Option<Phase>) -> Option<Phase> {
    let upto = if was.recovery
        || was.features != now.features
        || was.override_feature_install_order != now.override_feature_install_order
        || was.on_create_command != now.on_create_command
    {
        None
    } else if was.update_content_command != now.update_content_command {
        Some(Phase::Created)
    } else if was.post_create_command != now.post_create_command {
        Some(Phase::Updated)
    } else {
        done
    };
    done.min(upto)
}

/// What a setup is at once `done` is done.
fn step_after(dc: &Devcontainer, done: Option<Phase>) -> Setup {
    let steps = [
        (Phase::Created, "onCreateCommand", &dc.on_create_command),
        (
            Phase::Updated,
            "updateContentCommand",
            &dc.update_content_command,
        ),
        (
            Phase::PostCreated,
            "postCreateCommand",
            &dc.post_create_command,
        ),
        (Phase::Started, "postStartCommand", &dc.post_start_command),
    ];
    let step = if done.is_none() && !dc.features.is_empty() {
        "features"
    } else {
        steps
            .iter()
            .find(|(phase, _, cmd)| cmd.is_some() && Some(*phase) > done)
            .map_or("postStartCommand", |(_, name, _)| name)
    };
    Setup::Running { step: step.into() }
}

/// Says which agents wait since their person stopped the codespace, and how to let them go on. A codespace
/// brought up to look around in, as `gh codespace ssh` does, leaves them waiting.
#[cfg(any(unix, test))]
pub(crate) fn held_line(held: &[String], page: Option<&str>) -> Option<String> {
    let names: Vec<&str> = held
        .iter()
        .map(|l| l.rsplit('/').next().unwrap_or(l))
        .collect();
    let (who, wait, them) = match names.as_slice() {
        [] => return None,
        [one] => ((*one).to_string(), "is waiting", "it"),
        [most @ .., last] => (
            format!("{} and {last}", most.join(", ")),
            "are waiting",
            "one",
        ),
    };
    let at = page.map_or_else(
        || "on this codespace's page".to_string(),
        |p| format!("at {p}"),
    );
    // One may have been at work, or not have started yet: this is true of both.
    Some(format!(
        "{who} {wait}, since you stopped this codespace. To let {them} go on, write to it, or choose Let it \
         go on {at}"
    ))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct Try {
        d: PathBuf,
        told: RefCell<Vec<Setup>>,
        start: RefCell<String>,
        clones: Cell<u32>,
        refused: Cell<Option<&'static str>>,
        /// Its clone brings its files alone, and this is how its history then goes: "" when it comes.
        history: Cell<Option<&'static str>>,
        histories: Cell<u32>,
        ran_before_history: Cell<bool>,
        live: Cell<bool>,
        shells: Cell<u32>,
    }

    impl Try {
        fn new(name: &str) -> Try {
            let d =
                std::env::temp_dir().join(format!("githostd-own-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(d.join("home")).unwrap();
            Try {
                d,
                told: RefCell::default(),
                start: RefCell::new("one".into()),
                clones: Cell::new(0),
                refused: Cell::new(None),
                history: Cell::new(None),
                histories: Cell::new(0),
                ran_before_history: Cell::new(false),
                live: Cell::new(true),
                shells: Cell::new(0),
            }
        }

        /// githostd starts and opens it.
        fn open(&self, opened: &Opened) -> OwnCodespace {
            let own = OwnCodespace::load(&self.d.join("home")).unwrap();
            self.run(&own, opened);
            own
        }

        /// The same githostd opens it again, as a `retry-setup` has it.
        fn run(&self, own: &OwnCodespace, opened: &Opened) {
            let clone = |r: &Repository, to: &Path| {
                self.clones.set(self.clones.get() + 1);
                std::fs::create_dir_all(to).unwrap();
                if let Some(why) = self.refused.get() {
                    return Err(why.to_string());
                }
                std::fs::write(to.join("branch"), &r.branch).map_err(|e| e.to_string())?;
                if self.history.get().is_none() {
                    return Ok(Cloned::Whole);
                }
                std::fs::create_dir_all(to.join(".git")).map_err(|e| e.to_string())?;
                std::fs::write(to.join(".git/shallow"), "").map_err(|e| e.to_string())?;
                Ok(Cloned::Files)
            };
            let history = |_: &Repository, work: &Path, _: &Path| {
                self.ran_before_history
                    .set(self.ran_before_history.get() || work.join("ran").exists());
                self.histories.set(self.histories.get() + 1);
                match self.history.get() {
                    Some("") | None => {
                        std::fs::remove_file(work.join(".git/shallow")).map_err(|e| e.to_string())
                    }
                    Some(why) => Err(why.to_string()),
                }
            };
            let place = |w: &Path| Place {
                workspace: w.to_path_buf(),
                user: "me".into(),
                home: self.d.join("home"),
                id: "id".into(),
                base_env: vec![("PATH".into(), "/usr/bin:/bin".into())],
                pass_env: Vec::new(),
            };
            let machine = Machine {
                root: self.d.join("workspaces"),
                start: self.start.borrow().clone(),
                missing: Some("devcontainers/python".into()),
                logs: vec![self.d.join("creation.log")],
                cache: self.d.join("features"),
                clone: &clone,
                large: &|_, _| {},
                history: &history,
                place: &place,
                shells: &|_, _, _| self.shells.set(self.shells.get() + 1),
                live: &|| self.live.get(),
                told: &|s| self.told.borrow_mut().push(s.clone()),
            };
            own.open(opened, &machine).unwrap();
        }

        fn ran(&self) -> String {
            std::fs::read_to_string(self.d.join("workspaces/harbor/ran")).unwrap_or_default()
        }

        fn told(&self) -> Vec<String> {
            let told = self.told.borrow_mut().drain(..).collect::<Vec<_>>();
            told.iter()
                .map(|s| match s {
                    Setup::Cloning => "cloning".into(),
                    Setup::Running { step } => step.clone(),
                    Setup::Done => "done".into(),
                    Setup::Failed { why, .. } => format!("failed: {why}"),
                })
                .collect()
        }
    }

    impl Drop for Try {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
        }
    }

    fn harbor(setup: Option<serde_json::Value>) -> Opened {
        serde_json::from_value(serde_json::json!({
            "name": "harbor",
            "repository": {
                "name": "heron/harbor", "ref": "weeks"
            },
            "devcontainer": setup,
        }))
        .unwrap()
    }

    fn commands() -> serde_json::Value {
        serde_json::json!({
            "onCreateCommand": "echo create >> ran",
            "postCreateCommand": "echo post >> ran; test ! -f ../fail",
            "postStartCommand": "echo start >> ran",
        })
    }

    #[test]
    fn a_new_one_is_cloned_and_set_up_once_and_each_start_runs_only_its_own() {
        let t = Try::new("once");
        let own = t.open(&harbor(Some(commands())));
        let w = t.d.join("workspaces/harbor");
        assert_eq!(own.workspace(), Some(w.clone()));
        assert_eq!(std::fs::read_to_string(w.join("branch")).unwrap(), "weeks");
        assert_eq!(t.ran(), "create\npost\nstart\n");
        assert_eq!(
            t.told(),
            [
                "cloning",
                "onCreateCommand",
                "postCreateCommand",
                "postStartCommand",
                "done"
            ]
        );
        // githostd started again in the same container: nothing runs.
        t.open(&harbor(Some(commands())));
        assert_eq!(t.ran(), "create\npost\nstart\n");
        // Asleep and woken, disk whole: only what each start runs, and nobody is told it's done again.
        *t.start.borrow_mut() = "two".into();
        let own = t.open(&harbor(Some(commands())));
        assert_eq!(t.ran(), "create\npost\nstart\nstart\n");
        assert_eq!((t.told(), t.clones.get()), (vec![], 1));
        assert_eq!(own.setup(), Some(Setup::Done));
    }

    #[test]
    fn its_files_come_first_and_its_setup_waits_for_its_history() {
        let t = Try::new("history");
        t.history.set(Some(""));
        let own = t.open(&harbor(Some(commands())));
        assert!(!t.ran_before_history.get());
        assert_eq!(t.ran(), "create\npost\nstart\n");
        assert_eq!(own.setup(), Some(Setup::Done));
        assert_eq!((own.history(), own.without_history()), (None, None));
        t.open(&harbor(Some(commands())));
        assert_eq!((t.clones.get(), t.histories.get()), (1, 1));
    }

    #[test]
    fn a_history_that_cant_be_brought_holds_nothing_up_and_is_asked_for_at_each_start() {
        let t = Try::new("no-history");
        t.history.set(Some("githost hung up"));
        let own = t.open(&harbor(Some(commands())));
        // Its setup ran, once the history had failed, and an agent that starts is told.
        assert!(!t.ran_before_history.get());
        assert_eq!(t.ran(), "create\npost\nstart\n");
        assert_eq!(own.setup(), Some(Setup::Done));
        assert_eq!(own.history(), Some(History::Missing));
        assert!(
            own.without_history()
                .is_some_and(|w| w.contains("git fetch --unshallow"))
        );
        let said = std::fs::read_to_string(t.d.join("creation.log")).unwrap();
        assert!(said.contains("couldn't be brought: githost hung up"));
        t.told();
        // Each later start asks again, and is never a setup again, so agents needn't wait for it.
        t.open(&harbor(Some(commands())));
        assert_eq!((t.told(), t.histories.get()), (vec![], 2));
        t.history.set(Some(""));
        let own = t.open(&harbor(Some(commands())));
        assert_eq!((own.history(), own.without_history()), (None, None));
        assert_eq!((t.told(), t.histories.get()), (vec![], 3));
        assert_eq!(t.ran(), "create\npost\nstart\n");
        t.open(&harbor(Some(commands())));
        assert_eq!((t.clones.get(), t.histories.get()), (1, 3));
    }

    #[test]
    fn a_setup_that_ran_without_its_history_is_run_again_whole_once_thats_here() {
        let t = Try::new("late");
        let home = t.d.join("home");
        t.history.set(Some("githost hung up"));
        let opened = harbor(Some(commands()));
        let own = t.open(&opened);
        assert_eq!(own.history_said(), Some(Said::Not(History::Missing)));
        // Still missing, the same would come of it.
        let why = own.again(None, false).unwrap_err();
        assert!(why.contains("git fetch --unshallow"), "{why}");
        // The next start brings it. Nothing runs by itself, and its person is told.
        t.history.set(Some(""));
        let own = t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nstart\n");
        assert_eq!(own.history_said(), Some(Said::Late));
        let said = Standing::read(&home).unwrap().history.unwrap();
        assert!(said.words().contains(RETRY));
        own.again(None, false).unwrap();
        t.run(&own, &opened);
        assert_eq!(t.ran(), "create\npost\nstart\n".repeat(2));
        assert_eq!((own.setup(), own.history_said()), (Some(Setup::Done), None));
        assert!(own.again(None, false).is_err());
        assert_eq!((t.clones.get(), t.histories.get()), (1, 2));
    }

    #[test]
    fn a_setup_that_failed_without_its_history_begins_again_once_its_person_brings_that() {
        let t = Try::new("late-failed");
        std::fs::create_dir_all(t.d.join("workspaces")).unwrap();
        std::fs::write(t.d.join("workspaces/fail"), "").unwrap();
        t.history.set(Some("githost hung up"));
        let opened = harbor(Some(commands()));
        let own = t.open(&opened);
        assert_eq!(t.ran(), "create\npost\n");
        std::fs::remove_file(t.d.join("workspaces/fail")).unwrap();
        std::fs::remove_file(t.d.join("workspaces/harbor/.git/shallow")).unwrap();
        assert_eq!(own.history_said(), Some(Said::Late));
        own.again(None, false).unwrap();
        t.run(&own, &opened);
        assert_eq!(t.ran(), "create\npost\ncreate\npost\nstart\n");
        assert_eq!((own.setup(), own.history_said()), (Some(Setup::Done), None));
    }

    #[test]
    fn a_history_its_person_fetched_is_here() {
        let t = Try::new("fetched");
        t.history.set(Some("githost hung up"));
        let own = t.open(&harbor(None));
        assert_eq!(own.history(), Some(History::Missing));
        // What `git fetch --unshallow` leaves.
        std::fs::remove_file(t.d.join("workspaces/harbor/.git/shallow")).unwrap();
        assert_eq!((own.history(), own.without_history()), (None, None));
        assert_eq!(Standing::read(&t.d.join("home")).unwrap().history, None);
        t.open(&harbor(None));
        assert_eq!(t.histories.get(), 1, "it isn't downloaded again");
    }

    #[test]
    fn a_history_cut_short_is_gone_on_with_before_the_setup() {
        let t = Try::new("history-cut");
        t.history.set(Some("cut"));
        t.live.set(false);
        let own = t.open(&harbor(Some(commands())));
        assert_eq!(own.history(), Some(History::Coming));
        assert_eq!((own.setup(), t.ran().as_str()), (Some(Setup::Cloning), ""));
        t.live.set(true);
        t.history.set(Some(""));
        let own = t.open(&harbor(Some(commands())));
        assert_eq!((own.setup(), own.history()), (Some(Setup::Done), None));
        assert_eq!(t.ran(), "create\npost\nstart\n");
    }

    #[test]
    fn one_with_nothing_to_run_is_done_too() {
        let t = Try::new("nothing");
        t.open(&harbor(None));
        assert_eq!(t.told(), ["cloning", "done"]);
        let t = Try::new("no-repository");
        let own = t.open(&Opened::default());
        assert_eq!(t.told(), ["done"]);
        assert_eq!((own.workspace(), t.clones.get()), (None, 0));
    }

    #[test]
    fn a_failure_is_said_once_with_where_to_read_and_isnt_tried_again() {
        let t = Try::new("failed");
        std::fs::create_dir_all(t.d.join("workspaces")).unwrap();
        std::fs::write(t.d.join("workspaces/fail"), "").unwrap();
        let own = t.open(&harbor(Some(commands())));
        let Some(Setup::Failed { why, log }) = own.setup() else {
            panic!("{:?}", own.setup());
        };
        assert_eq!(why, "postCreateCommand failed");
        assert!(std::fs::read_to_string(log).unwrap().contains(&why));
        // The clone is there to work in.
        assert!(own.workspace().is_some());
        t.told();
        *t.start.borrow_mut() = "two".into();
        t.open(&harbor(Some(commands())));
        assert_eq!((t.ran(), t.told()), ("create\npost\n".into(), vec![]));

        let t = Try::new("refused");
        t.refused
            .set(Some("codespaces aren't allowed on heron/harbor"));
        let own = t.open(&harbor(Some(commands())));
        let why =
            "failed: heron/harbor couldn't be cloned: codespaces aren't allowed on heron/harbor";
        assert_eq!(t.told(), ["cloning", why]);
        assert_eq!(own.workspace(), None);
        assert!(!t.d.join("workspaces/harbor").exists());
    }

    #[test]
    fn one_that_failed_goes_on_from_there_when_asked_with_the_line_as_it_is_now() {
        let t = Try::new("again");
        std::fs::create_dir_all(t.d.join("workspaces")).unwrap();
        std::fs::write(t.d.join("workspaces/fail"), "").unwrap();
        let opened = harbor(Some(commands()));
        let own = t.open(&opened);
        assert!(own.about(None).contains(RETRY), "{}", own.about(None));
        t.told();
        // The step's line fixed in the folder: the one before it doesn't run again.
        let mut fixed = commands();
        fixed["postCreateCommand"] = "echo fixed >> ran".into();
        let now: Devcontainer = serde_json::from_value(fixed.clone()).unwrap();
        own.again(Some(now), false).unwrap();
        t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nfixed\nstart\n");
        assert_eq!(t.told(), ["postStartCommand", "done"]);
        assert_eq!(t.clones.get(), 1);
        // Finished, there's nothing to run again, by whoever asks.
        let own = OwnCodespace::load(&t.d.join("home")).unwrap();
        assert!(own.again(None, true).is_err());

        // A step that was done, changed since: it's run too.
        let was: Devcontainer = serde_json::from_value(commands()).unwrap();
        let mut earlier = commands();
        earlier["onCreateCommand"] = "echo other >> ran".into();
        let earlier: Devcontainer = serde_json::from_value(earlier).unwrap();
        let done = Some(Phase::Updated);
        assert_eq!(unchanged(&was, &earlier, done), None);
        assert_eq!(unchanged(&was, &was, done), done);
        let later: Devcontainer = serde_json::from_value(fixed).unwrap();
        assert_eq!(unchanged(&was, &later, done), done);
    }

    #[test]
    fn a_clone_that_failed_is_tried_again_when_asked() {
        let t = Try::new("again-clone");
        t.refused.set(Some("no"));
        let own = t.open(&harbor(Some(commands())));
        t.refused.set(None);
        own.again(None, false).unwrap();
        let own = t.open(&harbor(Some(commands())));
        assert_eq!((own.setup(), t.clones.get()), (Some(Setup::Done), 2));
        assert_eq!(t.ran(), "create\npost\nstart\n");
    }

    #[test]
    fn what_later_starts_run_as_the_person_is_never_an_agents() {
        let t = Try::new("again-agents-start");
        std::fs::create_dir_all(t.d.join("workspaces")).unwrap();
        std::fs::write(t.d.join("workspaces/fail"), "").unwrap();
        let opened = harbor(Some(commands()));
        let own = t.open(&opened);
        t.told();
        // An agent fixes the failed step in the folder, and gives itself a start of its own.
        let mut theirs = commands();
        theirs["postCreateCommand"] = "echo fixed >> ran".into();
        theirs["postStartCommand"] = "echo agents >> ran".into();
        own.again(Some(serde_json::from_value(theirs).unwrap()), true)
            .unwrap();
        // Its own run, with its own access, takes the fixed step from what it wrote; a start's command is
        // only ever the person's.
        t.run(&own, &opened);
        assert_eq!(t.ran(), "create\npost\nfixed\nstart\n");
        // And so is each later start's, as the person.
        for start in ["two", "three"] {
            *t.start.borrow_mut() = start.into();
            t.open(&opened);
        }
        assert_eq!(t.ran(), "create\npost\nfixed\nstart\nstart\nstart\n");
    }

    #[test]
    fn a_persons_retry_with_no_file_in_the_folder_runs_theirs_not_an_agents() {
        let t = Try::new("again-agents-gone");
        std::fs::create_dir_all(t.d.join("workspaces")).unwrap();
        std::fs::write(t.d.join("workspaces/fail"), "").unwrap();
        let opened = harbor(Some(commands()));
        let own = t.open(&opened);
        t.told();
        // An agent's retry with commands of its own fails, and its file is gone from the folder.
        let mut theirs = commands();
        theirs["postCreateCommand"] = "echo agents >> ran; false".into();
        theirs["postStartCommand"] = "echo agents >> ran".into();
        own.again(Some(serde_json::from_value(theirs).unwrap()), true)
            .unwrap();
        t.run(&own, &opened);
        assert_eq!(t.ran(), "create\npost\nagents\n");
        assert!(matches!(own.setup(), Some(Setup::Failed { .. })));
        // The person's retry runs what they last said yes to, and so does each later start.
        std::fs::remove_file(t.d.join("workspaces/fail")).unwrap();
        own.again(None, false).unwrap();
        t.run(&own, &opened);
        *t.start.borrow_mut() = "two".into();
        t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nagents\npost\nstart\nstart\n");
    }

    #[test]
    fn a_start_its_person_may_no_longer_use_runs_nothing_of_theirs() {
        let t = Try::new("refused-start");
        let opened = harbor(Some(commands()));
        t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nstart\n");
        // Woken in a new container once its person's access has ended, as for a keep of its work.
        let mut refused = opened.clone();
        refused.refused = Some("You can't use codespaces on its repository anymore".into());
        refused.devcontainer = None;
        *t.start.borrow_mut() = "two".into();
        t.open(&refused);
        assert_eq!(t.ran(), "create\npost\nstart\n");
        // Their access back, the next start runs theirs again.
        *t.start.borrow_mut() = "three".into();
        t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nstart\nstart\n");

        // Nor does a setup cut short go on while they may not, and it goes on where it stood once they may.
        let t = Try::new("refused-partway");
        t.open(&opened);
        let file = t.d.join("home/own-codespace.json");
        let mut kept: Kept = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        kept.setup = Setup::Running {
            step: "postCreateCommand".into(),
        };
        kept.phase = Some("updated".into());
        std::fs::write(&file, serde_json::to_vec(&kept).unwrap()).unwrap();
        t.told();
        let own = t.open(&refused);
        assert_eq!(t.ran(), "create\npost\nstart\n");
        assert!(matches!(own.setup(), Some(Setup::Running { .. })));
        let own = t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nstart\npost\nstart\n");
        assert_eq!(own.setup(), Some(Setup::Done));
    }

    #[test]
    fn an_agents_run_cut_short_isnt_gone_on_with_as_the_person() {
        let t = Try::new("again-agent");
        t.refused.set(Some("no"));
        t.open(&harbor(None)).again(None, true).unwrap();
        let own = OwnCodespace::load(&t.d.join("home")).unwrap();
        assert!(matches!(own.setup(), Some(Setup::Failed { .. })));
    }

    #[test]
    fn a_refusal_and_a_file_that_cant_be_read_are_failures_that_say_why() {
        let t = Try::new("no-access");
        let mut opened = harbor(Some(commands()));
        opened.refused = Some("You can't use codespaces there".into());
        t.open(&opened);
        assert_eq!(
            t.told(),
            ["cloning", "failed: You can't use codespaces there"][1..]
        );
        assert_eq!(t.clones.get(), 0);

        let t = Try::new("broken-file");
        let broken = serde_json::json!({ "recovery": true, "notes": ["it isn't JSON", "more"] });
        let opened = harbor(Some(broken));
        let own = t.open(&opened);
        assert_eq!(t.told(), ["cloning", "failed: it isn't JSON"]);
        // Mended in the folder, all of it is run.
        own.again(Some(serde_json::from_value(commands()).unwrap()), false)
            .unwrap();
        t.open(&opened);
        assert_eq!(t.ran(), "create\npost\nstart\n");
    }

    #[test]
    fn one_run_goes_at_a_time() {
        let t = Try::new("turn");
        let own = t.open(&harbor(Some(commands())));
        let turn = own.try_turn();
        assert!(turn.is_some() && own.try_turn().is_none());
        drop(turn);
        assert!(own.try_turn().is_some());
        let at = |step: &str| own.step_line(&Setup::Running { step: step.into() });
        assert_eq!(
            at("onCreateCommand"),
            "Running onCreateCommand: echo create >> ran"
        );
        assert_eq!(at("features"), "Running features...");
    }

    #[test]
    fn one_cut_short_goes_on_after_the_last_step_done() {
        let t = Try::new("cut");
        t.open(&harbor(Some(commands())));
        let file = t.d.join("home/own-codespace.json");
        let mut kept: Kept = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        kept.setup = Setup::Running {
            step: "postCreateCommand".into(),
        };
        kept.phase = Some("updated".into());
        std::fs::write(&file, serde_json::to_vec(&kept).unwrap()).unwrap();
        t.told();
        t.open(&harbor(Some(commands())));
        assert_eq!(t.ran(), "create\npost\nstart\npost\nstart\n");
        assert_eq!(
            (t.told(), t.clones.get()),
            (vec!["postStartCommand".into(), "done".into()], 1)
        );
        // A clone cut short begins again.
        let t = Try::new("cut-clone");
        std::fs::create_dir_all(t.d.join("workspaces/.codespaces/cloning/harbor/old")).unwrap();
        t.open(&harbor(None));
        assert!(!t.d.join("workspaces/harbor/old").exists());
        // A record that can't be read is never taken for a new codespace.
        std::fs::write(t.d.join("home/own-codespace.json"), "{").unwrap();
        assert!(OwnCodespace::load(&t.d.join("home")).is_err());
    }

    #[test]
    fn one_stopped_partway_hasnt_failed_and_goes_on_at_the_next_start() {
        let t = Try::new("stopped");
        t.live.set(false);
        t.refused.set(Some("it was stopped"));
        let own = t.open(&harbor(Some(commands())));
        assert_eq!(
            (own.setup(), t.told()),
            (Some(Setup::Cloning), vec!["cloning".into()])
        );
        assert!(own.cloning());
        t.live.set(true);
        t.refused.set(None);
        let own = t.open(&harbor(Some(commands())));
        assert_eq!(
            (own.setup(), t.ran()),
            (Some(Setup::Done), "create\npost\nstart\n".into())
        );
        assert_eq!(t.shells.get(), 1);
        // What its person reads first, on the branch it's on now.
        let git = t.d.join("workspaces/harbor/.git");
        std::fs::create_dir_all(&git).unwrap();
        std::fs::write(git.join("HEAD"), "ref: refs/heads/week-numbers\n").unwrap();
        assert_eq!(own.about(None), "harbor: heron/harbor on week-numbers\n");
        assert!(
            own.about(Some("devcontainers/python"))
                .contains("devcontainers/python, which")
        );
        let log = std::fs::read_to_string(t.d.join("creation.log")).unwrap();
        assert!(log.contains("devcontainers/python, which"), "{log}");
    }

    #[test]
    fn what_its_person_made_there_first_is_left_alone() {
        let t = Try::new("theirs");
        std::fs::create_dir_all(t.d.join("workspaces/harbor")).unwrap();
        std::fs::write(t.d.join("workspaces/harbor/mine"), "mine").unwrap();
        t.open(&harbor(Some(commands())));
        assert_eq!((t.clones.get(), t.ran()), (0, String::new()));
        assert!(t.d.join("workspaces/harbor/mine").exists());
    }

    #[test]
    fn a_shell_says_who_waits_and_how_to_let_them_go_on() {
        let page = Some("https://githost.example/codespaces/harbor-3");
        let held = |names: &[&str]| -> Option<String> {
            held_line(
                &names.iter().map(|n| (*n).to_string()).collect::<Vec<_>>(),
                page,
            )
        };
        assert_eq!(held(&[]), None);
        assert_eq!(
            held(&["ada/scout"]).unwrap(),
            "scout is waiting, since you stopped this codespace. To let it go on, write to it, or choose Let it go on at https://githost.example/codespaces/harbor-3"
        );
        let two = held(&["ada/scout", "ada/tide"]).unwrap();
        assert!(two.starts_with("scout and tide are waiting"), "{two}");
        assert!(two.contains("codespace. To let one go on"), "{two}");
        let three = held(&["ada/scout", "ada/tide", "ada/wren"]).unwrap();
        assert!(three.starts_with("scout, tide and wren are"), "{three}");
    }
}
