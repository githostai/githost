//! Workflow jobs on Windows (workflows.rs is every other system's): none are taken. The job runner runs
//! steps with Unix's processes and shells, so a job here asks for WSL, where githost-runner is Linux's.

use crate::api::{Client, Job};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

/// What a `workflow` job names (workflows.rs).
#[derive(Deserialize, Clone, Debug)]
pub struct Workflow {
    pub repo_id: String,
    pub job_id: u64,
    /// `owner/name`.
    pub repo: String,
}

pub const TAKE_WITHIN: Duration = Duration::ZERO;

const WHY: &str =
    "githost-runner runs workflow jobs on Linux and macOS. On Windows, run it in WSL for them";

pub struct Workflows;

/// A job to run: never made here.
pub enum Go {}

impl Workflows {
    pub fn new(_: &Path, _: bool) -> Workflows {
        Workflows
    }

    pub fn prepare(&self) {}

    pub fn announce(&self, _: &Client) {}

    pub fn said(&self) -> Value {
        json!({ "refused": WHY })
    }

    pub fn here(&self) -> Vec<String> {
        Vec::new()
    }

    pub fn take_back(&self, _: &[String]) {}

    pub fn busy(&self) -> bool {
        false
    }

    pub fn take(
        &self,
        _: &Client,
        _: &Job,
        _: Duration,
        _: &AtomicBool,
    ) -> Option<(Value, Option<Go>)> {
        Some((json!({ "ok": false, "error": WHY }), None))
    }

    pub fn go(&self, g: Go) {
        match g {}
    }

    pub fn stop(&self, _: Duration) {}
}

pub fn platform() -> Value {
    Value::Null
}
