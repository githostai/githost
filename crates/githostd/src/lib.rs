//! githostd: githost's local runner. See `main.rs` for what it does, and
//! docs/contributing/runners.md for why.

pub mod api;
pub mod cause;
pub mod claude_login;
pub mod cli;
pub mod clones;
pub mod config;
pub mod devcontainer;
pub mod disk;
pub mod ended;
pub mod harness;
pub mod helper;
pub mod join;
pub mod kit;
pub mod machine_door;
pub mod memory;
pub mod own_codespace;
pub mod plugin;
pub mod runner;
#[cfg(unix)]
pub mod screen;
pub mod secrets;
pub mod session_env;
pub mod socket;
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
pub mod tunnel_sshd;
pub mod util;
pub mod walls;
pub mod web_door;
