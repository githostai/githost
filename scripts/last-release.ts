// The newest release, as this clone knows it: what a change is compared with, for what only a release makes final.
import { execFileSync, spawnSync } from "node:child_process";

/** The newest release's branch, as live-ops names each: origin/deploy/58, then 58.1. */
export function lastRelease(root: string): string | undefined {
  // A clone that hasn't heard of the newest would name what that release already sends. CI's clone is shallow, and has none.
  if ((process.env.CI ?? "") === "")
    spawnSync(
      "git",
      [
        "fetch",
        "-q",
        "origin",
        "+refs/heads/deploy/*:refs/remotes/origin/deploy/*",
      ],
      { cwd: root, timeout: 20_000 },
    );
  const [newest] = execFileSync(
    "git",
    [
      "for-each-ref",
      "--sort=-v:refname",
      "--count=1",
      "--format=%(refname:short)",
      // Its number alone: an old clone may still hold a deploy/ branch by another name, which would sort above every release.
      "refs/remotes/origin/deploy/[0-9]*",
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((l) => l !== "");
  return newest;
}
