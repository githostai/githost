import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { beyondToken, tokenRole } from "../src/agent-roles.ts";

const WRITES = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  workflows: "write",
} as const;

void describe("the role a token may give", () => {
  void it("is write only with all that write lets an agent do, workflows included", () => {
    assert.equal(tokenRole(WRITES), "write");
    for (const missing of Object.keys(WRITES)) {
      const scopes = Object.fromEntries(
        Object.entries(WRITES).filter(([k]) => k !== missing),
      );
      assert.notEqual(tokenRole(scopes), "write", missing);
    }
    assert.notEqual(tokenRole({ ...WRITES, contents: "read" }), "write");
  });

  void it("is triage with issues and pull requests, else read, and never maintain or admin", () => {
    assert.equal(
      tokenRole({ issues: "write", pull_requests: "write" }),
      "triage",
    );
    assert.equal(tokenRole({ issues: "write" }), "read");
    assert.equal(tokenRole({}), "read");
    assert.equal(tokenRole({ ...WRITES, administration: "write" }), "write");
  });
});

void describe("what's given past a token", () => {
  const token = { scopes: WRITES, repos: [7, 9] };
  void it("is nothing for its role or less, on its repositories", () => {
    assert.deepEqual(beyondToken(token, { role: "write", repos: [7, 9] }), []);
    assert.deepEqual(beyondToken(token, { role: "read", repos: [] }), []);
    assert.deepEqual(
      beyondToken({ ...token, repos: "all" }, { role: "write", repos: "all" }),
      [],
    );
  });

  void it("names the role and each repository", () => {
    assert.deepEqual(beyondToken(token, { role: "admin", repos: [7, 8] }), [
      "role: admin (this token gives at most write)",
      "repositories: 8",
    ]);
    assert.deepEqual(beyondToken(token, { role: "triage", repos: "all" }), [
      "repositories: all",
    ]);
  });
});
