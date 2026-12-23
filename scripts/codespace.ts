#!/usr/bin/env node
// A person's codespace, made and used from start to finish on this commit's own agent image:
// tests/system/walk-codespace-of-ones-own.ts says what it does. In every full run, since agents in a new codespace once
// couldn't run a command with every suite passing (deploy 48): the tests built a codespace's settings by hand.
// Then the same image as githost's own machines run it: the real Claude Code and githostd, with a stand-in for githost
// and for Claude (tests/runner/container/run.ts), on a key and on a plan's token.
//
//   node scripts/codespace.ts    on GitHub's Linux machines, which build the image; elsewhere it says it checked nothing
//
// About seventeen minutes, the second part half of it.
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

const IMAGE = "githost-agent:main";

function run(cmd: string, ...args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd: dirname(import.meta.dirname),
    stdio: "inherit",
    env: { ...process.env, GITHOST_AGENT_IMAGE: IMAGE },
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux") {
  console.log(
    "codespace: not checked here, only on GitHub's Linux machines (away.ts, and main's own runs)",
  );
  process.exit(0);
}
run(
  "docker",
  "build",
  "--quiet",
  "--target",
  "agent",
  "-f",
  "crates/githostd/Dockerfile",
  "-t",
  IMAGE,
  ".",
);
run("node", "tests/system/walk-codespace-of-ones-own.ts");
for (const claude of ["key", "token"])
  run("node", "tests/runner/container/run.ts", IMAGE, claude);
