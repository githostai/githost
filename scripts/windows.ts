#!/usr/bin/env node
// Whether githost-runner compiles for Windows: clippy over githostd and its tests, for Windows, from Linux. Every other
// suite builds for the machine it's on, so code behind `cfg(unix)` that Windows needs showed only when a release was built.
// It says what doesn't compile there, not what behaves differently: a release tries that on Windows itself (release.yml).
//
//   node scripts/windows.ts    on GitHub's Linux machines, where it installs what it needs; elsewhere it says it checked nothing
//
// The GNU target, not the released MSVC one, whose C headers only Windows has: aws-lc is C, and is compiled on the way.
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TARGET = "x86_64-pc-windows-gnu";
const root = dirname(import.meta.dirname);

function run(cmd: string, ...args: string[]): void {
  const r = spawnSync(cmd, args, {
    cwd: root,
    stdio: "inherit",
    // Outside target/, which GitHub keeps between runs: this takes a minute from nothing, less than a larger cache costs
    // every other machine to fetch.
    env: {
      ...process.env,
      CARGO_TARGET_DIR: join(tmpdir(), "githost-windows"),
    },
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

/**
 * A download, which can stall for good: stopped after three minutes, and tried three times. Under sudo the limit is too,
 * since nobody but root can stop what root runs.
 */
function fetches(...line: string[]): void {
  const limit = ["timeout", "--kill-after=10s", "3m"];
  const [cmd = "", ...args] =
    line[0] === "sudo"
      ? ["sudo", ...limit, ...line.slice(1)]
      : [...limit, ...line];
  for (let left = 2; left >= 0; left--) {
    const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
    if (r.status === 0) return;
    console.log(
      `windows: "${line.join(" ")}" ended with ${String(r.status)}; tries left: ${String(left)}`,
    );
  }
  process.exit(1);
}

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux") {
  console.log(
    "windows: not checked here, only on GitHub's Linux machines (away.ts, and main's own runs)",
  );
  process.exit(0);
}
fetches("rustup", "target", "add", TARGET);
fetches("sudo", "apt-get", "update", "-qq");
fetches(
  "sudo",
  "apt-get",
  "install",
  "-y",
  "-qq",
  "gcc-mingw-w64-x86-64",
  "nasm",
);
run(
  "cargo",
  "clippy",
  "--locked",
  "-p",
  "githostd",
  "--all-targets",
  "--target",
  TARGET,
  "--",
  "-D",
  "warnings",
);
