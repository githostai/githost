// What the round trip's comparison of a restored copy calls the same, and what it doesn't (snapshot.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { issueId, nodeId } from "../../packages/github-shapes/src/ids.ts";
import { compare, withoutItsId } from "./snapshot.ts";

const issue = (repoId: number, number: number, title: string) => ({
  id: issueId(repoId, number),
  node_id: nodeId("Issue", { id: repoId, owner: "o", name: "r" }, number),
  number,
  title,
  user: { login: "ada", id: repoId + 1, node_id: "x" },
});

/** One repository with two issues and two labels, as an instance that calls it `repoId` answers. */
const repository = (repoId: number) => ({
  v3: { id: repoId, name: "r", full_name: "o/r" },
  issues: [issue(repoId, 1, "One"), issue(repoId, 2, "Two")],
  labels: [
    { id: 1, name: "bug" },
    { id: 2, name: "docs" },
  ],
  hook: { url: `/issues/${String(issueId(repoId, 2))}`, repository_id: repoId },
});
const was = withoutItsId(repository(1_200_000_000));

void test("a copy with ids of its own is the same repository", () => {
  const is = withoutItsId(repository(1_300_000_007));
  assert.deepEqual(compare(was, is), []);
  assert.deepEqual(is, was);
});

void test("a changed title, a lost label and an issue that names another are each told", () => {
  const copy = repository(1_300_000_007);
  copy.issues[1] = { ...issue(1_300_000_007, 2, "Three") };
  copy.labels.pop();
  copy.hook.url = `/issues/${String(issueId(1_300_000_007, 1))}`;
  assert.deepEqual(compare(was, withoutItsId(copy)), [
    'issues.<number 2>.title: "Two" → "Three"',
    'labels[id=2]: missing (was {"id":2,"name":"docs"})',
    'hook.url: "/issues/<number 2>" → "/issues/<number 1>"',
  ]);
});

void test("a merged pull request in a list of issues may gain its time, and never lose or change it", () => {
  const listed = (merged_at: string | null) => ({
    issues: [{ number: 3, pull_request: { merged_at } }],
  });
  const [at, later] = ["2026-12-01T10:00:00Z", "2026-12-02T10:00:00Z"];
  const path = "issues.3.pull_request.merged_at";
  assert.deepEqual(compare(listed(null), listed(at)), []);
  assert.deepEqual(compare(listed(at), listed(null)), [
    `${path}: "${at}" → null`,
  ]);
  assert.deepEqual(compare(listed(at), listed(later)), [
    `${path}: "${at}" → "${later}"`,
  ]);
});
