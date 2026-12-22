import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { goneSince, newSince } from "./routes.ts";

void test("a route that's gone is named while the older code asks for it, and not once nothing does", () => {
  const root = mkdtempSync(join(tmpdir(), "githost-routes-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const commit = (
    routes: readonly (readonly [string, string])[],
    client: string,
  ): string => {
    writeFileSync(
      join(root, "apps/repo/src/reach-routes.ts"),
      routes
        .map(([m, p]) => `  {\n    method: "${m}",\n    path: "${p}",\n  },\n`)
        .join(""),
    );
    writeFileSync(join(root, "apps/repo/src/reach-client.ts"), client);
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    mkdirSync(join(root, "apps/repo/src"), { recursive: true });
    const from = commit(
      [
        ["GET", "/grants/:id"],
        ["GET", "/roles/:id"],
        ["PUT", "/roles/:id"],
        ["GET", "/who"],
        ["GET", "/unasked/:id"],
      ],
      // Said in a comment alone, a route isn't asked for; nor is one whose path only starts the same.
      '// "/unasked/" + id\ncall("GET", "/grants/" + id);\ncall("PUT", `/roles/${id}`);\ncall("GET", "/who?all=1");\n',
    );
    const renamed = commit(
      [
        ["GET", "/standings/:id"],
        ["GET", "/roles/:id"],
        ["GET", "/whoever"],
      ],
      'call("GET", "/standings/" + id);\ncall("GET", "/whoever");\n',
    );
    const by = ", which apps/repo/src/reach-client.ts asks for";
    assert.deepEqual(goneSince(root, from, renamed), [
      `repo: GET /grants/:id${by}`,
      `repo: PUT /roles/:id${by}`,
      `repo: GET /who${by}`,
    ]);
    assert.deepEqual(newSince(root, from, renamed), [
      "repo: GET /standings/:id",
      "repo: GET /whoever",
    ]);
    // Kept for a release that no longer asks, it's free to go in the next.
    const kept = commit(
      [
        ["GET", "/grants/:id"],
        ["GET", "/standings/:id"],
      ],
      'call("GET", "/standings/" + id);\n',
    );
    const dropped = commit(
      [["GET", "/standings/:id"]],
      'call("GET", "/standings/" + id);\n',
    );
    assert.deepEqual(goneSince(root, kept, dropped), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
