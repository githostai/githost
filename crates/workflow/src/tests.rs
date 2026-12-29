use super::*;
use serde_json::json;

fn ok(src: &str) -> Workflow {
    parse(".github/workflows/ci.yml", src).unwrap_or_else(|e| panic!("{e}"))
}

fn errs(src: &str) -> String {
    parse(".github/workflows/ci.yml", src).map(|_| ()).unwrap_err().to_string()
}

#[test]
fn full_workflow() {
    let w = ok(r#"
name: CI
on:
  push:
    branches: [main, 'releases/**']
    paths-ignore: ['docs/**']
  pull_request:
    types: [opened, synchronize]
    branches: main
  workflow_dispatch:
    inputs:
      level:
        description: Log level
        required: true
        default: warning
        type: choice
        options: [info, warning]
      dry:
        type: boolean
  schedule:
    - cron: '0 0 * * *'
env:
  GLOBAL: g
  NUM: 3
defaults:
  run:
    shell: bash
    working-directory: src
jobs:
  build:
    name: Build ${{ matrix.os }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    strategy:
      fail-fast: false
      max-parallel: 2
      matrix:
        os: [a, b]
        include:
          - os: c
    outputs:
      v: ${{ steps.s1.outputs.v }}
    env:
      JOB: j
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - id: s1
        name: Step one
        run: |
          echo "v=1" >> "$GITHUB_OUTPUT"
        env:
          STEP: s
        if: ${{ github.event_name == 'push' }}
        continue-on-error: true
        timeout-minutes: 1
        shell: sh
        working-directory: other
  test:
    needs: build
    if: always()
    runs-on: [self-hosted, linux]
    permissions:
      contents: read
    steps:
      - run: echo ${{ needs.build.outputs.v }}
"#);
    assert_eq!(w.name.as_deref(), Some("CI"));
    let push = w.on.push.as_ref().unwrap();
    assert_eq!(push.branches.as_ref().unwrap(), &vec!["main".to_string(), "releases/**".to_string()]);
    assert_eq!(push.paths_ignore.as_ref().unwrap(), &vec!["docs/**".to_string()]);
    let pr = w.on.pull_request.as_ref().unwrap();
    assert_eq!(pr.types.as_ref().unwrap().len(), 2);
    assert_eq!(pr.refs.branches.as_ref().unwrap(), &vec!["main".to_string()]);
    let d = w.on.workflow_dispatch.as_ref().unwrap();
    assert_eq!(d.inputs.len(), 2);
    assert_eq!(d.inputs[0].kind, "choice");
    assert!(d.inputs[0].required);
    assert_eq!(d.inputs[0].default, Some(json!("warning")));
    assert_eq!(d.inputs[1].kind, "boolean");
    assert_eq!(w.on.ignored, vec!["schedule".to_string()]);
    assert_eq!(w.env.get("NUM"), Some(&json!("3")));
    assert_eq!(w.defaults.shell.as_deref(), Some("bash"));
    assert_eq!(w.defaults.working_directory.as_deref(), Some("src"));
    assert_eq!(w.jobs.len(), 2);
    let b = &w.jobs[0];
    assert_eq!(b.id, "build");
    assert_eq!(b.name.as_deref(), Some("Build ${{ matrix.os }}"));
    assert_eq!(b.timeout_minutes, Some(json!(10)));
    let st = b.strategy.as_ref().unwrap();
    assert_eq!(st.fail_fast, Some(json!(false)));
    assert_eq!(st.max_parallel, Some(json!(2)));
    assert_eq!(st.matrix["os"], json!(["a", "b"]));
    assert_eq!(b.outputs, vec![("v".to_string(), "${{ steps.s1.outputs.v }}".to_string())]);
    assert_eq!(b.steps.len(), 2);
    match &b.steps[0].kind {
        StepKind::Uses { action, with } => {
            assert!(is_checkout(action));
            assert_eq!(with["fetch-depth"], json!(0));
        }
        _ => panic!(),
    }
    let s1 = &b.steps[1];
    assert_eq!(s1.id.as_deref(), Some("s1"));
    assert_eq!(s1.continue_on_error, Some(json!(true)));
    assert_eq!(s1.timeout_minutes, Some(json!(1)));
    assert_eq!(s1.cond.as_deref(), Some("${{ github.event_name == 'push' }}"));
    match &s1.kind {
        StepKind::Run { script, shell, working_directory } => {
            assert!(script.contains("GITHUB_OUTPUT"));
            assert_eq!(shell.as_deref(), Some("sh"));
            assert_eq!(working_directory.as_deref(), Some("other"));
        }
        _ => panic!(),
    }
    let t = &w.jobs[1];
    assert_eq!(t.needs, vec!["build".to_string()]);
    assert_eq!(t.cond.as_deref(), Some("always()"));
    assert_eq!(t.runs_on, json!(["self-hosted", "linux"]));
    assert_eq!(t.environment, None);
    assert_eq!(job_permissions(&w, t), [("contents", "read"), ("metadata", "read")].map(|(k, v)| (k.to_string(), v.to_string())).into());
    assert_eq!(t.steps[0].default_name(), "Run echo ${{ needs.build.outputs.v }}");
}

#[test]
fn on_forms() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.pull_request.is_none());
    let w = ok("on: [push, pull_request]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.pull_request.is_some());
    let w = ok("on:\n  push:\n  workflow_dispatch:\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.workflow_dispatch.is_some());
    // A YAML 1.1 reader's `true:` key (from a quoted-less `on` in another tool) reads as on.
    let w = ok("true: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some());
    let w = ok("'on': {push: {tags: ['v*']}}\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert_eq!(w.on.push.unwrap().tags.unwrap(), vec!["v*".to_string()]);
}

#[test]
fn errors_name_file_and_line() {
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo ${{ github.ref \n");
    assert!(e.contains(":6:") && e.contains("closing"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: x\n        uses: y\n");
    assert!(e.contains(":6:") && e.contains("both run and uses"), "{e}");
    let e = errs("on: pushh\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":1: unknown event \"pushh\""), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("runs-on"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    needs: b\n    steps: [{run: x}]\n");
    assert!(e.contains("needs \"b\""), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    needs: b\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    needs: a\n    steps: [{run: x}]\n");
    assert!(e.contains("cycle: a -> b -> a"), "{e}");
    let e = errs("on:\n  push:\n    branches: [a]\n    branches-ignore: [b]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("not both"), "{e}");
    let e = errs("jobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("no on:"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    if: github.ref ==\n    steps: [{run: x}]\n");
    assert!(e.contains(":5:") && e.contains("invalid expression"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - id: s\n        run: x\n      - id: s\n        run: y\n");
    assert!(e.contains("used twice"), "{e}");
    let e = errs("on: push\njobs:\n  a b:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("job id"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n  a:\n    runs-on: y\n");
    assert!(e.contains("invalid YAML") && e.contains("duplicate"), "{e}");
    let e = errs("on: push\njobs: {}\n");
    assert!(e.contains("empty"), "{e}");
    let e = errs("on:\n  push:\n    branches: ['?bad']\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("must follow a character"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix:\n        os: linux\n    steps: [{run: x}]\n");
    assert!(e.contains(":7:") && e.contains("must be a list"), "{e}");
}

#[test]
fn containers_calls_and_job_keys() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    container: node:20\n    services:\n      db: {image: 'postgres:${{ matrix.v }}', ports: [5432]}\n    steps: [{run: x}]\n  b:\n    uses: ./.github/workflows/other.yml\n");
    assert_eq!(w.jobs[0].unsupported, None);
    assert_eq!(w.jobs[0].container, Some(json!("node:20")));
    assert_eq!(w.jobs[0].services, [("db".to_string(), json!({"image": "postgres:${{ matrix.v }}", "ports": [5432]}))]);
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    services: {db: {ports: 5432, img: x}}\n    steps: [{run: x}]\n");
    assert!(e.contains("ports must be a list") && e.contains("needs an image"), "{e}");
    assert_eq!(w.jobs[1].call.as_ref().map(|c| c.uses.as_str()), Some("./.github/workflows/other.yml"));
    assert_eq!(w.jobs[1].unsupported, None);
    let e = errs("on: push\njobs:\n  a:\n    uses: ./.github/workflows/x.yml\n    runs-on: x\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    with: {a: 1}\n    steps: [{run: x}]\n");
    assert!(e.contains("has no runs-on of its own") && e.contains("has no steps of its own") && e.contains("with and secrets go with uses"), "{e}");
    let w = ok("on:\n  workflow_call:\n    inputs: {n: {type: number, default: 2}}\n    secrets: {key: {required: true}}\n    outputs: {o: {value: x}}\njobs: {a: {runs-on: x, steps: [{run: x}]}}\n");
    let c = w.on.workflow_call.unwrap();
    assert_eq!((c.inputs[0].kind.as_str(), &c.secrets[0], &c.outputs[0].0), ("number", &("KEY".to_string(), true), &"o".to_string()));
    let w = ok("on: push\npermissions: read-all\nconcurrency: x\njobs:\n  a:\n    runs-on: x\n    environment: prod\n    concurrency: y\n    steps: [{uses: actions/setup-node@v4}]\n");
    assert_eq!(w.jobs[0].environment, Some(Environment { name: "prod".into(), ..Default::default() }));
    assert_eq!(w.concurrency, Some(Concurrency { group: "x".into(), ..Default::default() }));
    assert_eq!(w.jobs[0].concurrency, Some(Concurrency { group: "y".into(), ..Default::default() }));
    assert!(matches!(&w.jobs[0].steps[0].kind, StepKind::Uses { action, .. } if !is_checkout(action)));
    assert!(is_checkout("actions/checkout@v4") && is_checkout("actions/checkout@main") && is_checkout("Actions/Checkout"));
}

#[test]
fn environment_forms_and_evaluation() {
    let of = |e: &str| ok(&format!("on: push\njobs:\n  a:\n    runs-on: x\n    environment: {e}\n    steps: [{{run: x}}]\n")).jobs.remove(0).environment.unwrap();
    let mut s = expr::Scope::default();
    s.set("github", json!({"ref_name": "main"}));
    let e = of("{name: 'at-${{ github.ref_name }}', url: 'https://${{ steps.d.outputs.host }}'}");
    assert_eq!(e.url.as_deref(), Some("https://${{ steps.d.outputs.host }}"));
    assert_eq!(e.eval(&s), Ok(Some(("at-main".to_string(), true))));
    assert_eq!(of("{name: prod, deployment: false}").eval(&s), Ok(Some(("prod".to_string(), false))));
    assert_eq!(of("{name: prod, deployment: \"${{ github.ref_name == 'main' }}\"}").eval(&s), Ok(Some(("prod".to_string(), true))));
    assert_eq!(of("\"${{ github.ref_name == 'x' && 'prod' || '' }}\"").eval(&s), Ok(None), "an empty name is none");
    assert!(of(&"p".repeat(256)).eval(&s).unwrap_err().contains("at most 255"));
    for (bad, why) in [("{url: x}", "needs a name"), ("[a]", "must be an environment's name")] {
        let e = errs(&format!("on: push\njobs:\n  a:\n    runs-on: x\n    environment: {bad}\n    steps: [{{run: x}}]\n"));
        assert!(e.contains(why), "{e}");
    }
    let e = errs("on: push\njobs:\n  a:\n    uses: ./.github/workflows/x.yml\n    environment: prod\n");
    assert!(e.contains("has no environment of its own"), "{e}");
}

#[test]
fn concurrency_forms_and_evaluation() {
    let w = ok("on: push\nconcurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: true\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix:\n        n: [1]\n    concurrency:\n      group: deploy-${{ matrix.n }}\n      cancel-in-progress: ${{ matrix.n == 1 }}\n    steps: [{run: x}]\n");
    let c = w.concurrency.clone().unwrap();
    assert_eq!(c.cancel_in_progress, Some(json!(true)));
    let mut s = expr::Scope::default();
    s.set("github", json!({"ref": "refs/heads/main"}));
    assert_eq!(c.eval(&s).unwrap(), Some(plan::Group { group: "ci-refs/heads/main".into(), cancel_in_progress: true, queue_max: false }));
    s.set("matrix", json!({"n": 1}));
    assert_eq!(w.jobs[0].concurrency.as_ref().unwrap().eval(&s).unwrap(), Some(plan::Group { group: "deploy-1".into(), cancel_in_progress: true, queue_max: false }));
    s.set("matrix", json!({"n": 2}));
    assert_eq!(w.jobs[0].concurrency.as_ref().unwrap().eval(&s).unwrap(), Some(plan::Group { group: "deploy-2".into(), cancel_in_progress: false, queue_max: false }));
    // An empty group means no concurrency; a bad one is an error.
    let empty = Concurrency { group: "  ${{ '' }} ".into(), ..Default::default() };
    assert_eq!(empty.eval(&s).unwrap(), None);
    let long = Concurrency { group: "x".repeat(401), ..Default::default() };
    assert!(long.eval(&s).unwrap_err().contains("400"));
    // Errors: no group, unknown keys, a list, a bad template.
    let e = errs("on: push\nconcurrency:\n  cancel-in-progress: true\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("needs a group"), "{e}");
    let e = errs("on: push\nconcurrency: [a]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:") && e.contains("group name or a mapping"), "{e}");
    let e = errs("on: push\nconcurrency: ${{ github.ref\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:"), "{e}");
}

#[test]
fn matrix_from_expression_and_env_expression() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix: ${{ fromJSON('{\"a\":[1]}') }}\n    env: ${{ fromJSON('{}') }}\n    steps: [{run: x}]\n");
    assert_eq!(w.jobs[0].strategy.as_ref().unwrap().matrix, json!("${{ fromJSON('{\"a\":[1]}') }}"));
}

#[test]
fn permissions_forms_and_defaults() {
    let perms = |pairs: &[(&str, &str)]| -> Permissions { pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() };
    // None anywhere: GitHub's restricted default.
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("contents", "read"), ("metadata", "read")]));
    // Workflow level applies to jobs without their own; a job's replaces it entirely.
    let w = ok("on: push\npermissions:\n  contents: write\n  statuses: write\n  checks: read\n  pull-requests: read\n  packages: write\n  id-token: write\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    permissions: {}\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("checks", "write"), ("contents", "write"), ("metadata", "read"), ("pull_requests", "read")]));
    assert_eq!(job_permissions(&w, &w.jobs[1]), perms(&[("metadata", "read")]));
    // write-all / read-all: githost's scopes only (no secrets, hooks or administration exist here).
    let w = ok("on: push\npermissions: write-all\njobs:\n  a:\n    runs-on: x\n    permissions: read-all\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("actions", "read"), ("checks", "read"), ("contents", "read"), ("deployments", "read"), ("issues", "read"), ("metadata", "read"), ("pull_requests", "read")]));
    assert_eq!(job_permissions(&w, &w.jobs[1]), perms(&[("actions", "write"), ("checks", "write"), ("contents", "write"), ("deployments", "write"), ("issues", "write"), ("metadata", "write"), ("pull_requests", "write")]));
    // none drops a scope.
    let w = ok("on: push\npermissions:\n  contents: none\n  issues: write\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("issues", "write"), ("metadata", "read")]));
    // Errors, with lines.
    let e = errs("on: push\npermissions:\n  contnets: read\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("unknown permission permissions.contnets"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    permissions:\n      contents: admin\n    steps: [{run: x}]\n");
    assert!(e.contains(":6:") && e.contains("read, write or none"), "{e}");
    let e = errs("on: push\npermissions: all\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:") && e.contains("read-all, write-all"), "{e}");
}

#[test]
fn release_trigger() {
    assert_eq!(ok("on: release\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.release, Some(None));
    let w = ok("on:\n  release:\n    types: [published, released]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert_eq!(w.on.release, Some(Some(vec!["published".to_string(), "released".to_string()])));
    assert!(w.on.ignored.is_empty());
    let e = errs("on:\n  release:\n    types: [shipped]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("isn't a release type"), "{e}");
    assert_eq!(ok("on:\n  release:\n    types:\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.release, Some(None));
    let e = errs("on:\n  release:\n    types: []\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("on.release.types: empty"), "{e}");
    let e = errs("on:\n  release:\n    tags: [v*]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.release.tags"), "{e}");
}

#[test]
fn pull_request_target_trigger() {
    let w = ok("on:\n  pull_request_target:\n    types: [labeled]\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    let f = w.on.pull_request_target.unwrap();
    assert_eq!(f.types.unwrap(), vec!["labeled".to_string()]);
    assert_eq!(f.refs.branches.unwrap(), vec!["main".to_string()]);
    assert!(w.on.pull_request.is_none() && w.on.ignored.is_empty());
    let e = errs("on:\n  pull_request_target:\n    tags: [v*]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.pull_request_target.tags"), "{e}");
}

#[test]
fn merge_group_trigger() {
    let w = ok("on:\n  merge_group:\n    types: [checks_requested]\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    let m = w.on.merge_group.unwrap();
    assert_eq!(m.types.unwrap(), vec!["checks_requested".to_string()]);
    assert_eq!(m.refs.branches.unwrap(), vec!["main".to_string()]);
    assert!(ok("on: [pull_request, merge_group]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.merge_group.is_some());
    let e = errs("on:\n  merge_group:\n    types: [destroyed]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("only checks_requested"), "{e}");
    let e = errs("on:\n  merge_group:\n    paths: [src/**]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.merge_group.paths"), "{e}");
}

#[test]
fn a_waiting_line_is_kept_only_where_it_is_asked_for() {
    let of = |c: &str| format!("on: push\nconcurrency: {c}\njobs:\n  a:\n    runs-on: x\n    steps: [{{run: x}}]\n");
    let mut s = expr::Scope::default();
    s.set("github", json!({"ref": "main"}));
    let max = |c: &str, s: &expr::Scope| ok(&of(c)).concurrency.unwrap().eval(s).map(|g| g.unwrap().queue_max);
    assert_eq!(max("{group: g, queue: max}", &s), Ok(true));
    assert_eq!(max("{group: g, queue: max, cancel-in-progress: false}", &s), Ok(true));
    assert_eq!(max("{group: g, queue: single, cancel-in-progress: true}", &s), Ok(false));
    assert_eq!(max("{group: g}", &s), Ok(false));
    let picked = "{group: g, queue: \"${{ github.ref == 'main' && 'max' || 'some' }}\"}";
    assert_eq!(max(picked, &s), Ok(true));
    // Both together contradict each other, in the file or once they're worked out.
    assert!(errs(&of("{group: g, queue: max, cancel-in-progress: true}")).contains(":2: concurrency: queue: max keeps every run waiting"));
    assert!(max("{group: g, queue: max, cancel-in-progress: \"${{ github.ref == 'main' }}\"}", &s).unwrap_err().contains("can't go with"));
    s.set("github", json!({"ref": "other"}));
    assert!(max(picked, &s).unwrap_err().contains("must be single or max, not \"some\""));
    assert!(errs(&of("{group: g, queue: 5}")).contains("concurrency.queue must be single or max"));
}

#[test]
fn a_key_nobody_knows_costs_its_own_job_and_no_other() {
    let of = |more: &str| ok(&format!("on: push\njobs:\n  a:\n    runs-on: x\n{more}  b:\n    runs-on: x\n    steps: [{{run: x}}]\n"));
    let step = "    steps: [{run: x}]\n";
    for (more, why) in [
        ("    stepz: []\n".into(), "5: unknown key jobs.a.stepz"),
        (format!("    cache-mode: read\n{step}"), "5: unknown key jobs.a.cache-mode"),
        (format!("    permissions: {{contnets: write}}\n{step}"), "5: unknown permission jobs.a.permissions.contnets"),
        (format!("    concurrency: {{group: g, order: 1}}\n{step}"), "5: unknown key jobs.a.concurrency.order"),
        (format!("    environment: {{name: a, on: b}}\n{step}"), "5: unknown key jobs.a.environment.on"),
        (format!("    strategy: {{matrix: {{n: [1]}}, order: 1}}\n{step}"), "5: unknown key strategy.order"),
        (format!("    services: {{db: {{image: x, img: y}}}}\n{step}"), "5: unknown key jobs.a.services.db.img"),
        (format!("    defaults: {{run: {{user: x}}}}\n{step}"), "5: unknown key jobs.a.defaults.run.user"),
        ("    steps: [{run: x, retries: 2}]\n".into(), "5: unknown key jobs.a.steps[0].retries"),
        ("    steps:\n      - run: x\n      - parallel:\n          - run: y\n".into(), "7: jobs.a.steps[1].parallel: githost doesn't run steps side by side yet"),
        ("    steps: [{wait-all: null}]\n".into(), "5: jobs.a.steps[0].wait-all: githost doesn't"),
    ] {
        let w = of(&more);
        let said = w.jobs[0].unsupported.clone().unwrap_or_default();
        assert!(said.contains(&format!(".github/workflows/ci.yml:{why}")), "{more}: {said}");
        assert_eq!(w.jobs[1].unsupported, None);
    }
    // What's wrong rather than new still costs the file, and so does a key that's about every job.
    for (bad, why) in [
        ("on: push\npermissions: {contnets: read}\njobs: {a: {runs-on: x, steps: [{run: x}]}}\n", ":2: unknown permission permissions.contnets"),
        ("on: push\ncache-mode: read\njobs: {a: {runs-on: x, steps: [{run: x}]}}\n", ":2: unknown top-level key"),
        ("on: push\nconcurrency: {group: g, order: 1}\njobs: {a: {runs-on: x, steps: [{run: x}]}}\n", ":2: unknown key concurrency.order"),
        ("on: push\njobs: {a: {runs-on: x, steps: [{name: x}]}}\n", "needs run or uses"),
    ] {
        assert!(errs(bad).contains(why), "{bad}: {}", errs(bad));
    }
}

#[test]
fn what_other_projects_have() {
    // A strategy without a matrix is one job.
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    strategy: {fail-fast: false, max-parallel: 2}\n    steps: [{run: x}]\n");
    assert_eq!((&w.jobs[0].strategy, &w.jobs[0].unsupported), (&None, &None));
    // GitHub's newer permissions are known, and grant nothing here.
    let w = ok("on: push\npermissions: {artifact-metadata: write, code-quality: write, copilot-requests: write, vulnerability-alerts: read, contents: read}\njobs: {a: {runs-on: x, steps: [{run: x}]}}\n");
    assert_eq!(json!(job_permissions(&w, &w.jobs[0])), json!({"contents": "read", "metadata": "read"}));
}
