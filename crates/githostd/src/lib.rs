//! githostd: githost's local runner. See `main.rs` for what it does, and
//! docs/contributing/runners.md for why.

pub mod agent_folders;
pub mod agents_settings;
pub mod apart;
pub mod api;
// The machine door's `/port`: only githost's containers serve it.
#[cfg(unix)]
mod app_port;
// Its `/view`, likewise.
#[cfg(unix)]
mod app_view;
pub mod catch_up;
pub mod cause;
pub mod changes;
pub mod choice;
pub mod claude_code;
pub mod claude_login;
pub mod cli;
mod clock;
mod clone_state;
pub mod clones;
pub mod commit;
pub mod config;
pub mod devcontainer;
#[cfg(unix)]
pub mod devcontainer_up;
pub mod disk;
pub mod disk_save;
pub mod door_bridge;
pub mod ended;
mod find;
#[cfg(unix)]
pub mod first_shell;
pub mod follow;
pub mod harness;
pub mod helper;
mod history;
pub mod join;
pub mod kept_zip;
pub mod kit;
pub mod last_zips;
mod left_here;
pub mod lfs;
pub mod lfs_send;
pub mod machine_door;
pub mod memory;
pub mod own_codespace;
pub mod pages;
pub mod parts;
pub mod pictures;
pub mod plugin;
// The machine door's `ports`, and the tunnel's: only githost's containers serve either.
#[cfg(unix)]
pub mod ports;
pub mod repo_settings;
pub mod runner;
pub mod said;
pub mod say;
#[cfg(unix)]
pub mod screen;
pub mod secrets;
pub mod session_env;
pub mod sign_in;
pub mod socket;
pub mod sound;
#[cfg(unix)]
pub mod ssh_shell;
#[cfg(unix)]
pub mod standing_by;
pub mod subagents;
pub mod sweep;
pub mod sys;
#[cfg(unix)]
pub mod terminals;
pub mod trust;
// githost's containers, which are Linux, serve `gh codespace ssh`; nothing else does.
#[cfg(unix)]
pub mod tunnel;
#[cfg(unix)]
pub mod tunnel_grpc;
#[cfg(unix)]
pub mod tunnel_log;
#[cfg(unix)]
pub mod tunnel_sshd;
pub mod uninstall;
pub mod unpushed;
pub mod unsaved;
pub mod update;
pub mod util;
pub mod watch;
pub mod web_door;
#[cfg_attr(windows, path = "workflows_windows.rs")]
pub mod workflows;
