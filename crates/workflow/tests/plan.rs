//! Planning a run, as Repo drives it: `start` once, then `step` each time a job ends.
use githost_workflow::plan::{self, StartIn, StartOut, StepIn, StepOut};
use serde_json::{Value, json};

const PATH: &str = ".github/workflows/w.yml";

fn start_with(files: &[(&str, &str)], event: Value, rest: Value) -> StartOut {
    let files: Vec<Value> = files.iter().map(|(p, c)| json!({"path": p, "content": c})).collect();
    let mut i = json!({"files": files, "event": event});
    i.as_object_mut().unwrap().extend(rest.as_object().unwrap().clone());
    plan::start(&serde_json::from_value::<StartIn>(i).unwrap())
}

fn push() -> Value {
    json!({"repo": "acme/app", "event": "push", "sha": "a".repeat(40), "ref": "refs/heads/main", "actor": "ann", "vars": {"REGION": "eu"}})
}

/// A run driven as Repo would: what's ready is started, and `done` ends a job.
struct Run {
    source: String,
    github: Value,
    inputs: Value,
    jobs: Vec<Value>,
    cancelled: bool,
    calls: Value,
}

impl Run {
    fn new(jobs: &str) -> Run {
        Run::calling(jobs, &[])
    }
    /// A run whose file's jobs may call `others`, the commit's other workflow files.
    fn calling(jobs: &str, others: &[(&str, &str)]) -> Run {
        let source = format!("on: push\njobs:\n{jobs}");
        let mut files = vec![(PATH, source.as_str())];
        files.extend_from_slice(others);
        let out = start_with(&files, push(), json!({}));
        let [r] = out.runs.as_slice() else { panic!("{out:?}") };
        assert_eq!(r.error, None);
        let jobs = json!(r.jobs).as_array().unwrap().clone();
        // Repo keeps those the commit has.
        let calls = others.iter().filter(|(p, _)| r.calls.iter().any(|c| c == p)).map(|(p, c)| json!({"path": p, "content": c})).collect();
        Run { source, github: r.github.clone(), inputs: r.inputs.clone(), jobs, cancelled: false, calls }
    }
    fn step(&mut self) -> StepOut {
        let i = json!({"path": PATH, "source": self.source, "github": self.github, "inputs": self.inputs, "vars": {"REGION": "eu"}, "cancelled": self.cancelled, "jobs": self.jobs, "calls": self.calls});
        let out = plan::step(&serde_json::from_value::<StepIn>(i).unwrap()).unwrap();
        for x in &out.expand {
            let at = self.at(&x.key);
            self.jobs.splice(at..=at, json!(x.jobs).as_array().unwrap().clone());
        }
        for e in &out.end {
            self.set(&e.key, json!({"state": "done", "conclusion": e.conclusion}));
        }
        for r in &out.ready {
            self.set(&r.key, json!({"state": "active", "continues": r.continues}));
        }
        out
    }
    fn at(&self, key: &str) -> usize {
        self.jobs.iter().position(|j| j["key"] == key).unwrap_or_else(|| panic!("no job {key}"))
    }
    fn set(&mut self, key: &str, to: Value) {
        let at = self.at(key);
        self.jobs[at].as_object_mut().unwrap().extend(to.as_object().unwrap().clone());
    }
    fn done(&mut self, key: &str, conclusion: &str, outputs: Value) -> StepOut {
        assert_eq!(self.jobs[self.at(key)]["state"], "active", "{key} isn't running");
        self.set(key, json!({"state": "done", "conclusion": conclusion, "outputs": outputs}));
        self.step()
    }
}

fn ready(o: &StepOut) -> Vec<&str> {
    o.ready.iter().map(|r| r.key.as_str()).collect()
}
fn ended(o: &StepOut) -> Vec<(&str, &str)> {
    o.end.iter().map(|e| (e.key.as_str(), e.conclusion)).collect()
}

#[test]
fn starts_the_workflows_an_event_starts_and_shows_the_broken_ones() {
    let files = [
        ("a.yml", "name: A\non: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("b.yml", "on: pull_request\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("c.yml", "on: push\njobs: {j: {runs-on: ubuntu-latest}}"),
    ];
    let out = start_with(&files, push(), json!({"commit": {"message": "Fix it\n\nbody"}}));
    let seen: Vec<_> = out.runs.iter().map(|r| (r.path.as_str(), r.name.as_str(), r.error.is_some())).collect();
    assert_eq!(seen, [("a.yml", "A", false), ("c.yml", "c.yml", true)]);
    let others: Vec<_> = out.others.iter().map(|o| (o.path.as_str(), o.name.as_str())).collect();
    assert_eq!(others, [("b.yml", "b.yml")]);
    assert_eq!(out.runs[0].title.as_deref(), Some("Fix it"));
    assert_eq!(out.runs[0].github["event"]["head_commit"]["message"], "Fix it\n\nbody");
    assert_eq!(out.runs[0].github["event"]["repository"]["full_name"], "acme/app");
    // Named ones start whatever their `on:`, and no other does.
    let out = start_with(&files, push(), json!({"only": ["b.yml"]}));
    assert_eq!(out.runs.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["b.yml"]);
    // An event Repo judged brings its own payload.
    let mut e = push();
    e["event"] = json!("issues");
    e["payload"] = json!({"action": "opened", "issue": {"number": 3}});
    let out = start_with(&files, e, json!({"only": ["a.yml"]}));
    assert_eq!(out.runs[0].github["event"]["issue"]["number"], 3);
    assert_eq!(out.runs[0].github["event"]["sender"]["login"], "ann");
}

#[test]
fn a_release_starts_the_workflows_whose_types_name_its_action_at_its_tag() {
    let files = [
        ("any.yml", "on: release\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("out.yml", "on:\n  release:\n    types: [released]\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("push.yml", "on: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
    ];
    let release = |action: &str| {
        json!({"repo": "acme/app", "event": "release", "sha": "b".repeat(40), "ref": "refs/tags/v1.0.0", "actor": "ann", "action": action,
            "payload": {"action": action, "release": {"tag_name": "v1.0.0", "prerelease": false}}})
    };
    let paths = |o: &StartOut| o.runs.iter().map(|r| r.path.clone()).collect::<Vec<_>>();
    let out = start_with(&files, release("published"), json!({}));
    assert_eq!(paths(&out), ["any.yml"]);
    let r = &out.runs[0];
    assert_eq!(r.github["event_name"], "release");
    assert_eq!(r.github["ref"], "refs/tags/v1.0.0");
    assert_eq!(r.github["ref_name"], "v1.0.0");
    assert_eq!(r.github["ref_type"], "tag");
    assert_eq!(r.github["sha"], "b".repeat(40));
    assert_eq!(r.github["event"]["action"], "published");
    assert_eq!(r.github["event"]["release"]["tag_name"], "v1.0.0");
    assert_eq!(paths(&start_with(&files, release("released"), json!({}))), ["any.yml", "out.yml"]);
    // Without an action, nothing: a release always has one.
    let mut none = release("published");
    none.as_object_mut().unwrap().remove("action");
    assert!(start_with(&files, none, json!({})).runs.is_empty());
}

#[test]
fn pull_request_target_runs_at_the_default_branch_with_a_read_only_token_unless_it_asks() {
    let files = [
        ("target.yml", "on: {pull_request_target: {branches: [main]}}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("writes.yml", "on: pull_request_target\npermissions: {pull-requests: write}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("pull.yml", "on: pull_request\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
    ];
    let event = |base: &str| {
        json!({"repo": "acme/app", "event": "pull_request_target", "sha": "a".repeat(40), "ref": "refs/heads/main", "actor": "ann",
            "pr": {"number": 7, "baseRef": base, "baseSha": "a".repeat(40), "headRef": "fix", "action": "opened", "fork": true}})
    };
    let out = start_with(&files, event("main"), json!({}));
    let paths: Vec<_> = out.runs.iter().map(|r| r.path.clone()).collect();
    assert_eq!(paths, ["target.yml", "writes.yml"]);
    let r = &out.runs[0];
    assert_eq!(r.github["event_name"], "pull_request_target");
    assert_eq!(r.github["ref"], "refs/heads/main");
    assert_eq!(r.github["sha"], "a".repeat(40));
    assert_eq!(r.github["head_ref"], "fix");
    assert_eq!(r.github["base_ref"], "main");
    assert_eq!(r.github["event"]["pull_request"]["head"]["repo"]["fork"], true);
    // No `permissions:`, read-only; what it asks for, it has.
    assert_eq!(json!(r.jobs[0].permissions), json!({"contents": "read", "metadata": "read"}));
    assert_eq!(json!(out.runs[1].jobs[0].permissions), json!({"pull_requests": "write", "metadata": "read"}));
    // Its branches are the pull's base.
    assert_eq!(start_with(&files, event("dev"), json!({})).runs.len(), 1);
}

#[test]
fn asks_for_the_changed_files_only_when_they_decide() {
    let docs = "on: {push: {branches: [main], paths: ['docs/**']}}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}";
    let of = |rest: Value| start_with(&[("a.yml", docs)], push(), rest);
    assert!(of(json!({})).needs_changed);
    assert_eq!(of(json!({"changedRead": true, "changed": ["docs/a.md"]})).runs.len(), 1);
    assert_eq!(of(json!({"changedRead": true, "changed": ["src/a.rs"]})).runs.len(), 0);
    // Not known: it runs, rather than being missed.
    assert_eq!(of(json!({"changedRead": true, "changed": null})).runs.len(), 1);
    // Its branches rule it out already.
    let mut e = push();
    e["ref"] = json!("refs/heads/topic");
    let out = start_with(&[("a.yml", docs)], e, json!({}));
    assert!(!out.needs_changed && out.runs.is_empty());
}

#[test]
fn goes_in_needs_order_and_carries_outputs() {
    let mut r = Run::new(
        "  build: {runs-on: ubuntu-latest, outputs: {v: 1}, steps: [{run: x}]}\n  test: {needs: build, runs-on: ubuntu-latest, steps: [{run: x}]}\n  no: {needs: build, if: \"needs.build.outputs.v == '2'\", runs-on: ubuntu-latest, steps: [{run: x}]}\n  after: {needs: [test, no], runs-on: ubuntu-latest, steps: [{run: x}]}\n  always: {needs: [no], if: always(), runs-on: ubuntu-latest, steps: [{run: x}]}\n",
    );
    assert_eq!(ready(&r.step()), ["build"]);
    // Asked again with nothing new, it says nothing new.
    assert_eq!(r.step(), StepOut::default());
    let o = r.done("build", "success", json!({"v": "1"}));
    assert_eq!(ready(&o), ["test", "always"]);
    assert_eq!(o.ready[0].needs, json!({"build": {"result": "success", "outputs": {"v": "1"}}}));
    // A skipped job skips what needs it, at once or once the rest it needs is done.
    assert_eq!(ended(&o), [("no", "skipped")]);
    assert_eq!(ended(&r.done("test", "success", json!({}))), [("after", "skipped")]);
}

#[test]
fn names_each_job_and_says_what_it_may_do() {
    let r = Run::new(
        "  build:\n    runs-on: ubuntu-latest\n    strategy: {matrix: {os: [linux, mac], v: [1]}}\n    steps: [{run: x}]\n  named: {name: \"Test ${{ matrix.n }}\", runs-on: ubuntu-latest, strategy: {matrix: {n: [1, 2]}}, steps: [{run: x}]}\n  fixed: {name: Lint, runs-on: ubuntu-latest, strategy: {matrix: {n: [1, 2]}}, permissions: {}, steps: [{run: x}]}\n",
    );
    let all = |k: &str| r.jobs.iter().map(|j| j[k].as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(all("key"), ["build (linux, 1)", "build (mac, 1)", "named (1)", "named (2)", "fixed (1)", "fixed (2)"]);
    assert_eq!(all("name"), ["build (linux, 1)", "build (mac, 1)", "Test 1", "Test 2", "Lint (1)", "Lint (2)"]);
    assert_eq!((&r.jobs[1]["strategy"]["job-index"], &r.jobs[1]["strategy"]["job-total"]), (&json!(1), &json!(2)));
    assert_eq!(r.jobs[4]["permissions"], json!({"metadata": "read"}));
}

#[test]
fn says_the_group_a_job_waits_in() {
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, concurrency: {group: \"deploy-${{ github.ref_name }}\", cancel-in-progress: true}, steps: [{run: x}]}\n");
    assert_eq!(json!(r.step().ready[0].concurrency), json!({"group": "deploy-main", "cancelInProgress": true, "queueMax": false}));
}

#[test]
fn a_failure_stops_its_matrix_and_what_needs_it() {
    let matrix = "  m:\n    runs-on: ubuntu-latest\n    strategy: {max-parallel: 2, matrix: {n: [1, 2, 3]}}\n    steps: [{run: x}]\n  after: {needs: m, runs-on: ubuntu-latest, steps: [{run: x}]}\n  onfail: {needs: m, if: failure(), runs-on: ubuntu-latest, steps: [{run: x}]}\n";
    let mut r = Run::new(matrix);
    assert_eq!(ready(&r.step()), ["m (1)", "m (2)"]);
    let o = r.done("m (1)", "failure", json!({}));
    assert_eq!(o.cancel, ["m (2)"]);
    assert_eq!(ended(&o), [("m (3)", "cancelled")]);
    let o = r.done("m (2)", "cancelled", json!({}));
    assert_eq!((ready(&o), ended(&o)), (vec!["onfail"], vec![("after", "skipped")]));

    // Not fail-fast: the rest go on, max-parallel at a time.
    let mut r = Run::new(&matrix.replace("{max-parallel: 2", "{fail-fast: false, max-parallel: 2"));
    r.step();
    let o = r.done("m (1)", "failure", json!({}));
    assert_eq!((ready(&o), o.cancel.len()), (vec!["m (3)"], 0));

    // One allowed to fail stops nothing, and counts as success.
    let mut r = Run::new("  m:\n    runs-on: ubuntu-latest\n    continue-on-error: ${{ matrix.n == 1 }}\n    strategy: {matrix: {n: [1, 2]}}\n    steps: [{run: x}]\n  after: {needs: m, runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    assert_eq!(r.step().ready.iter().map(|x| x.continues).collect::<Vec<_>>(), [true, false]);
    assert_eq!(r.done("m (1)", "failure", json!({})), StepOut::default());
    assert_eq!(ready(&r.done("m (2)", "success", json!({}))), ["after"]);
}

#[test]
fn a_job_says_when_it_runs_on_somebodys_own_computer() {
    let r = Run::new("  mac: {runs-on: [self-hosted, macOS], steps: [{run: x}]}\n  ours: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  either:\n    runs-on: \"${{ github.ref == 'x' && 'self-hosted' || 'ubuntu-latest' }}\"\n    steps: [{run: x}]\n");
    assert_eq!(r.jobs.iter().map(|j| j.get("own").is_some()).collect::<Vec<_>>(), [true, false, false]);
}

#[test]
fn a_matrix_from_an_earlier_jobs_outputs_is_filled_in_when_it_ends() {
    let late = "  list: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  each:\n    needs: list\n    runs-on: ubuntu-latest\n    permissions: {contents: read}\n    strategy: {matrix: {n: \"${{ fromJSON(needs.list.outputs.ns) }}\"}}\n    steps: [{run: x}]\n  after: {needs: each, runs-on: ubuntu-latest, steps: [{run: x}]}\n";
    let mut r = Run::new(late);
    assert_eq!(r.jobs.iter().map(|j| j["late"].as_bool().unwrap()).collect::<Vec<_>>(), [false, true, false]);
    assert_eq!(ready(&r.step()), ["list"]);
    let o = r.done("list", "success", json!({"ns": "[\"a\",\"b\"]"}));
    assert_eq!(o.expand[0].key, "each");
    assert_eq!(ready(&o), ["each (a)", "each (b)"]);
    assert_eq!(json!(o.expand[0].jobs[0].permissions), json!({"contents": "read", "metadata": "read"}));
    r.done("each (a)", "success", json!({}));
    assert_eq!(ready(&r.done("each (b)", "success", json!({}))), ["after"]);

    // Skipped before its matrix is looked at, and failed with a reason when the matrix is wrong.
    let mut r = Run::new(late);
    r.step();
    assert_eq!(ended(&r.done("list", "failure", json!({}))), [("each", "skipped"), ("after", "skipped")]);
    let mut r = Run::new(late);
    r.step();
    let o = r.done("list", "success", json!({"ns": "oops"}));
    assert_eq!(ended(&o), [("each", "failure"), ("after", "skipped")]);
    assert!(o.end[0].error.as_ref().unwrap().contains("jobs.each"), "{:?}", o.end[0].error);
    // More jobs than a run may have.
    let mut r = Run::new(late);
    r.step();
    let many: Vec<u32> = (0..255).collect();
    let o = r.done("list", "success", json!({"ns": json!(many).to_string()}));
    assert!(o.end[0].error.as_ref().unwrap().contains("at most 256"), "{:?}", o.end[0].error);
}

#[test]
fn a_cancelled_run_starts_nothing_more() {
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  b: {needs: a, if: always(), runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    r.step();
    r.cancelled = true;
    assert_eq!(ended(&r.step()), [("b", "cancelled")]);
}

#[test]
fn a_job_that_cannot_run_ends_failed_and_its_matrix_with_it() {
    let mut r = Run::new("  a: {if: \"fromJSON('x')\", runs-on: ubuntu-latest, steps: [{run: x}]}\n  s: {uses: ./.github/workflows/other.yml}\n  m:\n    runs-on: ubuntu-latest\n    concurrency: \"${{ matrix.n == 2 && fromJSON('x') || 'g' }}\"\n    strategy: {matrix: {n: [1, 2]}}\n    steps: [{run: x}]\n");
    let o = r.step();
    assert_eq!(ready(&o), Vec::<&str>::new());
    assert_eq!(ended(&o), [("a", "failure"), ("s", "failure"), ("m (2)", "failure"), ("m (1)", "cancelled")]);
    assert!(o.end[1].error.as_ref().unwrap().contains("uses"), "{:?}", o.end[1].error);
}

#[test]
fn names_the_secrets_a_job_reads() {
    let of = |job: &str, top: &str| {
        let source = format!("on: push\n{top}jobs:\n{job}");
        let out = start_with(&[(PATH, &source)], push(), json!({}));
        let r = &out.runs[0];
        assert_eq!(r.error, None);
        let i = json!({"path": PATH, "source": source, "github": r.github, "vars": {"REGION": "eu"}, "jobs": r.jobs});
        let o = plan::step(&serde_json::from_value::<StepIn>(i).unwrap()).unwrap();
        let names = |r: &plan::Ready| r.secrets.iter().filter(|s| !s.starts_with("ACTIONS_")).cloned().collect::<Vec<_>>().join(" ");
        o.ready.iter().map(|r| (names(r), r.all_secrets)).collect::<Vec<_>>()
    };
    let one = |step: &str| of(&format!("  j: {{runs-on: ubuntu-latest, steps: [{step}]}}\n"), "").remove(0);
    let s = |names: &str, all: bool| (names.to_string(), all);

    assert_eq!(one("{run: echo hi}"), s("", false));
    assert_eq!(one("{run: 'echo ${{ secrets.npm_token }} ${{ secrets.GITHUB_TOKEN }}'}"), s("NPM_TOKEN", false));
    assert_eq!(one("{run: x, env: {A: \"${{ secrets['B'] || secrets.C }}\"}}"), s("B C", false));
    assert_eq!(one("{uses: a/b@v1, with: {t: \"${{ format('{0}', secrets.T) }}\"}, if: \"secrets.COND != ''\"}"), s("COND T", false));
    assert_eq!(one("{run: \"${{ secrets[format('{0}_KEY', vars.REGION)] }}\"}"), s("EU_KEY", false));
    // What names none gives them all, and says so.
    assert_eq!(one("{run: \"${{ toJSON(secrets) }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ join(secrets.*, ',') }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ secrets[env.WHICH] }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ secrets[secrets.WHICH] }}\"}"), s("WHICH", true));
    // What its containers sign in and start with.
    let c = "  j:\n    runs-on: ubuntu-latest\n    container: {image: a/b, credentials: {username: u, password: '${{ secrets.HUB }}'}}\n    services: {db: {image: pg, env: {P: '${{ secrets.DB }}'}}}\n    steps: [{run: x}]\n";
    assert_eq!(of(c, ""), [s("DB HUB", false)]);
    // Another job's aren't this one's; the workflow's own env is every job's.
    let two = "  a: {runs-on: ubuntu-latest, steps: [{run: \"${{ secrets.A }}\"}]}\n  b: {runs-on: ubuntu-latest, steps: [{run: \"${{ secrets.B }}\"}]}\n";
    assert_eq!(of(two, ""), [s("A", false), s("B", false)]);
    assert_eq!(of(two, "env: {E: \"${{ secrets.E }}\"}\n"), [s("A E", false), s("B E", false)]);
    // A matrix's value is known by the time each starts.
    let m = "  m:\n    runs-on: ubuntu-latest\n    strategy: {matrix: {k: [ONE, TWO]}}\n    steps: [{run: \"${{ secrets[matrix.k] }}\"}]\n";
    assert_eq!(of(m, ""), [s("ONE", false), s("TWO", false)]);
}

#[test]
fn a_run_past_the_most_jobs_says_so() {
    let n: Vec<u32> = (0..200).collect();
    let j = |id: &str| format!("  {id}: {{runs-on: ubuntu-latest, strategy: {{matrix: {{n: {}}}}}, steps: [{{run: x}}]}}\n", json!(n));
    let out = start_with(&[(PATH, &format!("on: push\njobs:\n{}{}", j("a"), j("b")))], push(), json!({}));
    assert!(out.runs[0].error.as_ref().unwrap().contains("at most 256"));
}

#[test]
fn a_run_without_its_id_yet_says_where_it_goes() {
    let file = "on: push\nconcurrency: \"${{ github.head_ref || github.run_id }}\"\njobs:\n  j:\n    name: \"${{ toJSON(github.run_number) }} at ${{ github.server_url }}\"\n    runs-on: ubuntu-latest\n    strategy: {matrix: {id: [\"${{ github.run_id }}\"], again: [\"${{ github.run_attempt > 1 }}\"]}}\n    steps: [{run: x}]\n";
    let mut e = push();
    e["serverUrl"] = json!("https://git.example");
    e["runAttempt"] = json!(2);
    let out = start_with(&[(PATH, file)], e, json!({}));
    // As Repo does: in the answer's text, once the run has them.
    let r: Value = serde_json::from_str(&json!(out.runs[0]).to_string().replace(plan::RUN_ID, "71").replace(plan::RUN_NUMBER, "8")).unwrap();
    assert_eq!(r["concurrency"]["group"], "71");
    assert_eq!((&r["jobs"][0]["name"], &r["jobs"][0]["key"]), (&json!("\"8\" at https://git.example"), &json!("j (71, true)")));
    assert_eq!((&r["github"]["run_id"], &r["github"]["run_number"], &r["github"]["run_attempt"]), (&json!("71"), &json!("8"), &json!("2")));
    assert_eq!(r["github"]["api_url"], "https://git.example/api/v3");
}

#[test]
fn says_where_the_repository_is_and_its_default_branch() {
    let file = "on: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let mut e = push();
    e["serverUrl"] = json!("https://githost.example");
    e["defaultBranch"] = json!("trunk");
    let r = start_with(&[(PATH, file)], e, json!({})).runs.remove(0);
    let repo = &r.github["event"]["repository"];
    assert_eq!(repo["default_branch"], "trunk");
    assert_eq!(repo["html_url"], "https://githost.example/acme/app");
    assert_eq!(repo["clone_url"], "https://githost.example/acme/app.git");
    // Without them, it says only what it knows.
    let r = start_with(&[(PATH, file)], push(), json!({})).runs.remove(0);
    assert!(r.github["event"]["repository"].get("default_branch").is_none());
}

#[test]
fn a_run_is_titled_by_its_run_name() {
    let file = "run-name: ${{ inputs.title || github.event.head_commit.message }}\non:\n  push:\n  workflow_dispatch:\n    inputs:\n      title: {}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let commit = json!({"commit": {"message": "Fix it\n\nbody"}});
    let mut e = push();
    e["event"] = json!("workflow_dispatch");
    e["inputs"] = json!({"title": "ann: tries a thing"});
    assert_eq!(start_with(&[(PATH, file)], e, commit.clone()).runs[0].title.as_deref(), Some("ann: tries a thing"));
    // A push has no inputs, so it takes the commit's message.
    let pushed = start_with(&[(PATH, file)], push(), commit.clone());
    assert_eq!(pushed.runs[0].title.as_deref(), Some("Fix it\n\nbody"));
    // Empty, or failing, it leaves the usual title: the commit's subject.
    for name in ["${{ inputs.nothing }}", "${{ fromJSON('nope') }}"] {
        let file = format!("run-name: {name}\non: push\njobs: {{j: {{runs-on: ubuntu-latest, steps: [{{run: x}}]}}}}\n");
        assert_eq!(start_with(&[(PATH, &file)], push(), commit.clone()).runs[0].title.as_deref(), Some("Fix it"), "{name}");
    }
}

#[test]
fn types_a_dispatchs_inputs() {
    let file = "on:\n  workflow_dispatch:\n    inputs:\n      a: {required: true}\n      b: {type: boolean, default: true}\n      c: {type: choice, options: [x, y], default: x}\n      n: {type: number}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let of = |inputs: Value| {
        let mut e = push();
        e["event"] = json!("workflow_dispatch");
        e["inputs"] = inputs;
        start_with(&[(PATH, file)], e, json!({})).runs.remove(0)
    };
    let r = of(json!({"a": "hi", "n": "4"}));
    assert_eq!(r.inputs, json!({"a": "hi", "b": true, "c": "x", "n": 4}));
    assert_eq!(r.github["event"]["inputs"]["b"], "true");
    for (inputs, why) in [(json!({}), "'a' is required"), (json!({"a": "1", "c": "z"}), "one of"), (json!({"a": "1", "zz": 1}), "Unexpected input")] {
        let r = of(inputs);
        assert!(r.error.as_ref().unwrap().contains(why), "{:?}", r.error);
    }
}

#[test]
fn a_job_githost_has_no_machine_for_ends_without_running() {
    let matrix = |more: &str| format!("  t:\n    strategy:\n{more}      matrix: {{os: [macos-latest, ubuntu-latest]}}\n    runs-on: ${{{{ matrix.os }}}}\n    steps: [{{run: x}}]\n  after: {{needs: t, runs-on: ubuntu-latest, steps: [{{run: x}}]}}\n");
    let mut r = Run::new(&matrix(""));
    let o = r.step();
    assert_eq!(ready(&o), ["t (ubuntu-latest)"], "the other combination still runs");
    assert_eq!(ended(&o), [("t (macos-latest)", "failure")]);
    assert!(o.end[0].error.as_ref().unwrap().starts_with("jobs.t.runs-on: githost runs jobs on x86 Linux (ubuntu-latest), and macos-latest asks for macOS"), "{o:?}");
    assert!(o.cancel.is_empty());
    let o = r.done("t (ubuntu-latest)", "success", json!({}));
    assert_eq!(ended(&o), [("after", "skipped")], "the run doesn't pass without it");

    let o = Run::new(&matrix("      fail-fast: true\n")).step();
    assert_eq!(ready(&o), Vec::<&str>::new());
    assert_eq!(ended(&o), [("t (macos-latest)", "failure"), ("t (ubuntu-latest)", "cancelled"), ("after", "skipped")]);

    // What it asks for may come from an earlier job.
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, outputs: {os: x}, steps: [{run: x}]}\n  b: {needs: a, runs-on: '${{ needs.a.outputs.os }}', steps: [{run: x}]}\n");
    r.step();
    let o = r.done("a", "success", json!({"os": "windows-2025"}));
    assert!(o.end[0].error.as_ref().unwrap().contains("Windows"), "{o:?}");
}

const SHARED: &str = ".github/workflows/shared.yml";
const SHARED_SRC: &str = "on:
  workflow_call:
    inputs:
      target: {type: string, required: true}
      fast: {type: boolean, default: false}
    secrets:
      DEPLOY_KEY: {required: true}
    outputs:
      url: {value: '${{ jobs.ship.outputs.url }}'}
permissions: {contents: write, issues: write}
jobs:
  build:
    runs-on: ubuntu-latest
    steps: [{run: 'make ${{ inputs.target }}'}]
  ship:
    needs: build
    if: ${{ !inputs.fast }}
    runs-on: ubuntu-latest
    outputs: {url: '${{ steps.s.outputs.url }}'}
    steps: [{id: s, run: 'ship --key ${{ secrets.DEPLOY_KEY }} ${{ secrets.TYPO }}'}]
";

#[test]
fn a_call_runs_the_called_workflows_jobs_in_its_place() {
    let mut r = Run::calling(
        "  lint: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  deploy:\n    needs: lint\n    uses: ./.github/workflows/shared.yml\n    permissions: {contents: read}\n    with: {target: '${{ needs.lint.outputs.t }}'}\n    secrets: {DEPLOY_KEY: '${{ secrets.PROD_KEY }}'}\n  after:\n    needs: deploy\n    runs-on: ubuntu-latest\n    steps: [{run: 'echo ${{ needs.deploy.outputs.url }}'}]\n",
        &[(SHARED, SHARED_SRC)],
    );
    // The calling job waits as one, and the run keeps the called file.
    assert_eq!(r.jobs.iter().map(|j| (j["key"].as_str().unwrap(), j["late"].as_bool().unwrap())).collect::<Vec<_>>(), [("lint", false), ("deploy", true), ("after", false)]);
    assert_eq!(r.calls[0]["path"], SHARED);
    assert_eq!(ready(&r.step()), ["lint"]);
    // Its turn: the called jobs take its place, under its name, with its inputs.
    let o = r.done("lint", "success", json!({"t": "prod"}));
    let [x] = o.expand.as_slice() else { panic!("{o:?}") };
    assert_eq!(x.key, "deploy");
    let keys: Vec<_> = x.jobs.iter().map(|j| j.key.as_str()).collect();
    assert_eq!(keys, ["deploy / build", "deploy / ship"]);
    let call = x.jobs[0].call.as_ref().unwrap();
    assert_eq!((call.via.as_str(), call.path.as_str()), ("deploy", SHARED));
    assert_eq!(call.inputs, json!({"target": "prod", "fast": false}));
    assert_eq!(call.secrets.get("DEPLOY_KEY").map(String::as_str), Some("PROD_KEY"));
    // No more than the caller may: its write is read here, and what it doesn't have is dropped.
    assert_eq!(json!(x.jobs[0].permissions), json!({"contents": "read", "metadata": "read"}));
    assert_eq!(ready(&o), ["deploy / build"]);
    // Within the call, its own needs; the secret it names is the caller's, and one not passed on is none.
    let o = r.done("deploy / build", "success", json!({}));
    assert_eq!(ready(&o), ["deploy / ship"]);
    let ship = &o.ready[0];
    assert_eq!(ship.secrets, ["ACTIONS_RUNNER_DEBUG", "ACTIONS_STEP_DEBUG", "PROD_KEY"]);
    assert!(!ship.all_secrets);
    assert_eq!(ship.needs["build"]["result"], "success");
    // What needs the caller waits for the whole call, and reads its workflow's outputs.
    let o = r.done("deploy / ship", "success", json!({"url": "https://x"}));
    assert_eq!(ready(&o), ["after"]);
    assert_eq!(o.ready[0].needs["deploy"], json!({"result": "success", "outputs": {"url": "https://x"}}));
}

#[test]
fn a_call_is_skipped_as_one_and_fails_as_its_worst_job() {
    let shared = SHARED_SRC.replace("DEPLOY_KEY: {required: true}", "DEPLOY_KEY: {required: false}");
    let mut r = Run::calling(
        "  a:\n    if: false\n    uses: ./.github/workflows/shared.yml\n    with: {target: x}\n  b:\n    uses: ./.github/workflows/shared.yml\n    secrets: inherit\n    with: {target: x, fast: 'true'}\n  c:\n    needs: b\n    if: always()\n    runs-on: ubuntu-latest\n    steps: [{run: x}]\n",
        &[(SHARED, &shared)],
    );
    let o = r.step();
    assert_eq!(ended(&o), [("a", "skipped")]);
    assert_eq!(ready(&o), ["b / build"]);
    // inherit passes the caller's secrets by their own names.
    assert!(r.jobs.iter().any(|j| j["call"]["inherit"] == json!(true)));
    let o = r.done("b / build", "failure", json!({}));
    assert_eq!(ended(&o), [("b / ship", "skipped")]);
    assert_eq!(ready(&o), ["c"]);
    assert_eq!(o.ready[0].needs["b"]["result"], "failure");
}

#[test]
fn a_matrix_calls_once_for_each_of_its_combinations() {
    let mut r = Run::calling(
        "  d:\n    strategy: {matrix: {env: [staging, prod]}}\n    uses: ./.github/workflows/shared.yml\n    with: {target: '${{ matrix.env }}', fast: true}\n    secrets: {DEPLOY_KEY: '${{ secrets.K }}'}\n",
        &[(SHARED, SHARED_SRC)],
    );
    let o = r.step();
    let keys: Vec<_> = o.expand[0].jobs.iter().map(|j| j.key.as_str()).collect();
    assert_eq!(keys, ["d (staging) / build", "d (staging) / ship", "d (prod) / build", "d (prod) / ship"]);
    assert_eq!(o.expand[0].jobs[2].call.as_ref().unwrap().inputs["target"], "prod");
    assert_eq!(ready(&o), ["d (staging) / build", "d (prod) / build"]);
    // Each call's jobs wait for their own.
    let o = r.done("d (prod) / build", "success", json!({}));
    assert_eq!(ended(&o), [("d (prod) / ship", "skipped")]);
}

#[test]
fn a_call_to_another_repository_is_named_whole_and_never_inherits_secrets_from_another_owner() {
    let calling = |uses: &str, secrets: &str, file: Value| {
        let mut r = Run::calling(&format!("  a:\n    uses: {uses}\n    with: {{target: x}}\n    secrets: {secrets}\n"), &[]);
        let mut f = json!({"path": uses});
        f.as_object_mut().unwrap().extend(file.as_object().unwrap().clone());
        r.calls = json!([f]);
        r.step()
    };
    // The run asks for it by its whole `uses`.
    let theirs = "docs/shared/.github/workflows/build.yml@v1";
    let source = format!("on: push\njobs:\n  a: {{uses: {theirs}}}\n");
    assert_eq!(start_with(&[(PATH, &source)], push(), json!({})).runs[0].calls, [theirs]);

    let read = json!({"content": SHARED_SRC});
    let o = calling(theirs, "{DEPLOY_KEY: '${{ secrets.K }}'}", read.clone());
    assert_eq!(o.expand[0].jobs[0].key, "a / build");
    assert_eq!(o.expand[0].jobs[0].call.as_ref().unwrap().path, theirs);
    let why = |o: &StepOut| o.end[0].error.clone().unwrap();
    assert!(why(&calling(theirs, "inherit", read.clone())).contains("only for a workflow of the same owner"));
    // The run's own owner, however it's cased.
    assert!(!calling("Acme/lib/.github/workflows/build.yml@v1", "inherit", read).expand.is_empty());
    // One that couldn't be had says what Repo was told.
    assert!(why(&calling(theirs, "inherit", json!({"why": "there's no v1"}))).contains("there's no v1"));
}

#[test]
fn a_called_job_run_again_without_its_file_says_why_and_so_does_what_reads_its_outputs() {
    let again = |again: &str| {
        let mut r = Run::calling(
            "  a:\n    uses: ./.github/workflows/shared.yml\n    with: {target: x}\n    secrets: inherit\n  b: {needs: a, runs-on: ubuntu-latest, steps: [{run: 'echo ${{ needs.a.outputs.url }}'}]}\n  c: {runs-on: ubuntu-latest, steps: [{run: x}]}\n",
            &[(SHARED, SHARED_SRC)],
        );
        r.step();
        for key in ["a / build", "a / ship", "b", "c"] {
            r.done(key, "success", json!({}));
        }
        for key in [again, "c"] {
            r.set(key, json!({"state": "waiting", "conclusion": null}));
        }
        r.calls = json!([{"path": SHARED, "why": "it's gone"}]);
        r.step()
    };
    for (key, why) in [("a / ship", "it's gone"), ("b", "the outputs of a can't be read again: it's gone")] {
        let o = again(key);
        assert_eq!(ended(&o), [(key, "failure")]);
        assert_eq!(o.end[0].error.as_deref(), Some(why));
        assert_eq!(ready(&o), ["c"], "the run's other jobs go on");
    }
}

#[test]
fn a_call_that_cant_be_made_says_why() {
    // The calling job ends failed at its turn, saying why; the run's other jobs go on.
    let start = |jobs: &str, others: &[(&str, &str)]| {
        let mut r = Run::calling(&format!("{jobs}  b: {{runs-on: ubuntu-latest, steps: [{{run: x}}]}}\n"), others);
        let o = r.step();
        assert_eq!(ready(&o), ["b"]);
        o.end[0].error.clone().unwrap_or_default()
    };
    let call = |uses: &str| format!("  a:\n    uses: {uses}\n");
    for wrong in ["acme/lib/.github/workflows/x.yml", "acme/lib@v1", "acme/lib/build/x.yml@v1", "acme/lib/.github/workflows/in/x.yml@v1", "./.github/workflows/../x.yml", "./x.yml"] {
        assert!(start(&call(wrong), &[]).contains("workflow"), "{wrong}");
    }
    assert!(start(&call("./.github/workflows/none.yml"), &[]).contains("isn't a workflow file in this commit"));
    let plain = "on: pull_request\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}";
    assert!(start(&call("./.github/workflows/shared.yml"), &[(SHARED, plain)]).contains("has no workflow_call"));
    let nested = "on: workflow_call\njobs: {j: {uses: ./.github/workflows/other.yml}}";
    assert!(start(&call("./.github/workflows/shared.yml"), &[(SHARED, nested)]).contains("one level of calls"));
    // What it passes is checked as its turn comes: a required input or secret missing, one it doesn't take.
    let mut r = Run::calling("  a:\n    uses: ./.github/workflows/shared.yml\n    with: {target: x}\n", &[(SHARED, SHARED_SRC)]);
    let o = r.step();
    assert_eq!(ended(&o), [("a", "failure")]);
    assert!(o.end[0].error.as_deref().unwrap().contains("requires the secret DEPLOY_KEY"), "{o:?}");
    let mut r = Run::calling("  a:\n    uses: ./.github/workflows/shared.yml\n    with: {target: x}\n    secrets: {DEPLOY_KEY: '${{ secrets.A }}-${{ secrets.B }}'}\n", &[(SHARED, SHARED_SRC)]);
    assert!(r.step().end[0].error.as_deref().unwrap().contains("as ${{ secrets.NAME }}"));
    let mut r = Run::calling("  a:\n    uses: ./.github/workflows/shared.yml\n    with: {target: x, colour: red}\n    secrets: inherit\n", &[(SHARED, SHARED_SRC)]);
    assert!(r.step().end[0].error.as_deref().unwrap().contains("Unexpected input 'colour'"));
    let mut r = Run::calling("  a:\n    uses: ./.github/workflows/shared.yml\n    secrets: inherit\n", &[(SHARED, SHARED_SRC)]);
    assert!(r.step().end[0].error.as_deref().unwrap().contains("Input 'target' is required"));
}

#[test]
fn a_called_jobs_matrix_comes_from_its_inputs_and_says_when_it_cant() {
    // As GitHub's own basic-validation.yml has it, single quotes and all.
    let theirs = "on:\n  workflow_call:\n    inputs: {systems: {type: string, default: \"['ubuntu-latest']\"}}\njobs:\n  build:\n    runs-on: ${{matrix.systems}}\n    strategy: {fail-fast: false, matrix: {systems: \"${{fromJson(inputs.systems)}}\"}}\n    steps: [{run: x}]\n";
    let call = |with: &str| Run::calling(&format!("  c:\n    uses: ./{SHARED}\n{with}"), &[(SHARED, theirs)]);
    assert_eq!(ready(&call("").step()), ["c / build (ubuntu-latest)"]);
    let o = call("    with: {systems: nope}\n").step();
    assert_eq!(ended(&o), [("c / build", "failure")]);
    assert!(o.end[0].error.as_ref().unwrap().contains("fromJSON: invalid JSON \"nope\""), "{o:?}");
}

#[test]
fn a_jobs_environment_is_worked_out_as_its_turn_comes() {
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  b:\n    needs: a\n    strategy: {matrix: {at: [eu, us]}}\n    environment: {name: '${{ needs.a.outputs.to }}-${{ matrix.at }}', url: 'https://${{ steps.x.outputs.h }}'}\n    runs-on: ubuntu-latest\n    steps: [{run: x}]\n  c: {environment: \"${{ inputs.none }}\", runs-on: ubuntu-latest, steps: [{run: x}]}\n  d: {environment: {name: p, deployment: false}, runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    let at = |o: &StepOut| o.ready.iter().map(|r| r.environment.as_ref().map(|e| (e.name.clone(), e.deployment))).collect::<Vec<_>>();
    assert_eq!(at(&r.step()), [None, None, Some(("p".into(), false))]);
    let o = r.done("a", "success", json!({"to": "prod"}));
    assert_eq!(at(&o), [Some(("prod-eu".into(), true)), Some(("prod-us".into(), true))]);
}

#[test]
fn a_commit_that_says_so_starts_nothing() {
    let files = [(PATH, "on: [push, pull_request, pull_request_target]\njobs: {a: {runs-on: x, steps: [{run: x}]}}"), ("bad.yml", "on: [")];
    let started = |event: &str, message: &str, rest: Value| {
        let mut e = push();
        e["event"] = json!(event);
        if event != "push" {
            e["pr"] = json!({"number": 1, "headRef": "topic", "baseRef": "main", "baseSha": "b".repeat(40)});
        }
        let mut i = json!({"commit": {"message": message}});
        i.as_object_mut().unwrap().extend(rest.as_object().unwrap().clone());
        let out = start_with(&files[..1], e, i);
        assert_eq!(out.runs.len() + out.others.len(), 1, "it's listed, started or not");
        !out.runs.is_empty()
    };
    for words in ["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]"] {
        assert!(!started("push", &format!("1.2.3 {words}"), json!({})), "{words}");
        assert!(!started("pull_request", &format!("1.2.3\n\nBy the release tool. {words}"), json!({})), "{words}");
    }
    assert!(!started("push", "1.2.3\n\n\nReviewed-by: Ann\nskip-checks: true\n", json!({})));
    assert!(!started("push", "1.2.3\n\nskip-checks:true", json!({})));
    // Not the trailer, or not the last.
    assert!(started("push", "skip-checks: true", json!({})));
    assert!(started("push", "1.2.3\n\nskip-checks: true\nReviewed-by: Ann", json!({})));
    assert!(started("push", "Skip CI on docs", json!({})));
    // Whoever can't change the default branch's workflows can't skip them there, and a run asked for by hand goes.
    assert!(started("pull_request_target", "[skip ci]", json!({})));
    assert!(started("push", "[skip ci]", json!({"only": [PATH]})));
    // A file that can't be read isn't said to have failed.
    assert!(start_with(&files, push(), json!({"commit": {"message": "[skip ci]"}})).runs.is_empty());
}

#[test]
fn a_job_for_github_pages_ends_before_it_starts_and_says_what_to_do() {
    let mut r = Run::new(
        "  build: {runs-on: ubuntu-latest, steps: [{run: x}, {uses: actions/upload-pages-artifact@v3}]}\n  deploy: {needs: build, runs-on: ubuntu-latest, steps: [{uses: Actions/deploy-pages@v4}]}\n",
    );
    r.github["server_url"] = json!("https://githost.test");
    // What builds the site runs as ever.
    assert_eq!(ready(&r.step()), ["build"]);
    let out = r.done("build", "success", json!({}));
    assert_eq!(ended(&out), [("deploy", "failure")]);
    let why = out.end[0].error.clone().unwrap();
    assert!(why.contains("githost doesn't serve websites"), "{why}");
    assert!(why.contains("https://githost.test/docs/start/github#if-it-puts-a-website-online"), "{why}");

    let one = |step: &str| ended(&Run::new(&format!("  j: {{runs-on: ubuntu-latest, steps: [{{run: x}}, {step}]}}\n")).step()).len();
    assert_eq!(one("{uses: actions/configure-pages@v5}"), 1);
    assert_eq!(one("{uses: actions/configure-pages@v5, if: \"github.ref == 'refs/heads/main'\"}"), 1);
    // A step that won't run, or that only the running job can say, doesn't stop the rest of the job.
    assert_eq!(one("{uses: actions/configure-pages@v5, if: \"github.event_name == 'release'\"}"), 0);
    assert_eq!(one("{uses: actions/deploy-pages@v4, if: \"steps.a.outcome != 'failure'\"}"), 0);
    assert_eq!(one("{uses: somebody/deploy-pages@v4}"), 0);
}

#[test]
fn a_job_skipped_only_for_the_repositorys_name_says_so() {
    let said = |cond: &str| {
        let out = Run::new(&format!("  j:\n    if: {cond}\n    runs-on: ubuntu-latest\n    steps: [{{run: x}}]\n")).step();
        assert_eq!(ended(&out), [("j", "skipped")], "{cond}");
        out.end[0].error.clone()
    };
    let why = said("github.repository == 'old/App.js' && github.event_name == 'push'").unwrap();
    assert!(why.contains("the repository is old/App.js, and here it's acme/app.") && why.contains("\"if:\" in .github/workflows/w.yml"), "{why}");
    assert!(said("${{ !cancelled() && github.repository_owner == 'old' }}").unwrap().contains("the owner is old, and here it's acme."));
    // Something else is against it too, or the name isn't what it asks about.
    assert_eq!(said("github.repository == 'old/app' && github.event_name == 'release'"), None);
    assert_eq!(said("github.event_name == 'release'"), None);
    assert_eq!(said("github.repository != 'acme/app'"), None);
    // A job whose needs were skipped is skipped for that.
    let mut r = Run::new("  a: {if: false, runs-on: ubuntu-latest, steps: [{run: x}]}\n  b: {needs: a, if: \"github.repository == 'old/app'\", runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    assert!(r.step().end.iter().all(|e| e.error.is_none()));
}
