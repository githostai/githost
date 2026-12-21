// lib/search/issue-query.ts: a search's qualifiers as repo's reviews read and merged search take them.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  involvingYou,
  issueQuery,
  leftOut,
  readOrder,
  repoQuery,
} from "../src/lib/search/issue-query.ts";

const involved = { filter: "involved", kind: null, state: "all" } as const;

void test("words go to the titles; nothing typed searches nothing", () => {
  assert.deepEqual(issueQuery("quoted  fields", involved), {
    words: "quoted fields",
    state: "all",
    kind: null,
    filter: "involved",
    author: null,
    assignee: null,
    noAssignee: false,
    requested: null,
    mentions: null,
    commenter: null,
    involves: null,
    labels: [],
    notLabels: [],
    noLabel: false,
    milestone: null,
    noMilestone: false,
    parent: null,
    blocked: false,
    blocking: false,
    blockedBy: null,
    blockingOf: null,
    issueType: null,
    hasParent: undefined,
    typed: undefined,
    subIssues: undefined,
    repo: null,
    owner: null,
    merged: undefined,
    draft: undefined,
    base: null,
    review: undefined,
    status: undefined,
    archived: undefined,
    comments: undefined,
    updated: undefined,
    created: undefined,
    closed: undefined,
    mergedAt: undefined,
    sort: undefined,
    ignored: [],
    in: [],
  });
  assert.equal(issueQuery("", involved).words, null);
});

void test("is: and author:@me narrow the read", () => {
  const q = issueQuery("is:open is:pr author:@me parse", involved);
  assert.equal(q.state, "open");
  assert.equal(q.kind, "pull");
  assert.equal(q.filter, "authored");
  assert.equal(q.words, "parse");
  assert.equal(issueQuery("IS:Issue", involved).kind, "issue");
});

void test("is:merged and is:unmerged ask closed pull requests, merged or not", () => {
  const q = issueQuery("is:merged", {
    filter: "all",
    kind: null,
    state: "all",
  });
  assert.equal(q.state, "closed");
  assert.equal(q.kind, "pull");
  assert.equal(q.merged, true);
  assert.equal(issueQuery("is:unmerged", involved).merged, false);
  assert.equal(issueQuery("is:closed", involved).merged, undefined);
});

void test("author:, assignee: and repo: name whom and where; draft: and is:draft narrow pull requests", () => {
  const q = issueQuery(
    "author:Grace assignee:@me repo:acme/kiosk is:draft",
    involved,
  );
  assert.deepEqual(
    [q.author, q.assignee, q.repo, q.draft, q.filter],
    ["Grace", "@me", "acme/kiosk", true, "involved"],
  );
  assert.equal(issueQuery("author:acme/scout", involved).author, "acme/scout");
  // in:title, in:body and in:comments say where the words are matched, alone or together (#585);
  // an in: it doesn't know is left out by name.
  const within = issueQuery("deploy in:title in:body", involved);
  assert.deepEqual(
    [within.words, within.in, within.ignored],
    ["deploy", ["body", "title"], []],
  );
  assert.deepEqual(issueQuery("deploy in:comments,body", involved).in, [
    "body",
    "comments",
  ]);
  assert.deepEqual(issueQuery("deploy in:readme", involved).ignored, [
    "in:readme",
  ]);
  // An agent as gh prints it, an app's login: `app/owner/name`.
  const app = issueQuery(
    "author:app/acme/scout assignee:APP/acme/w mentions:app/acme/r",
    involved,
  );
  assert.deepEqual(
    [app.author, app.assignee, app.mentions, app.ignored],
    ["acme/scout", "acme/w", "acme/r", []],
  );
  assert.equal(issueQuery("draft:false", involved).draft, false);
});

void test("comments: and updated: read GitHub's ranges; a bare date is its whole UTC day", () => {
  const c = (v: string) => issueQuery("comments:" + v, involved).comments;
  assert.deepEqual(c("5"), { min: 5, max: 5 });
  assert.deepEqual(c(">5"), { min: 6, max: null });
  assert.deepEqual(c(">=5"), { min: 5, max: null });
  assert.deepEqual(c("<5"), { min: null, max: 4 });
  assert.deepEqual(c("<=5"), { min: null, max: 5 });
  assert.deepEqual(c("2..7"), { min: 2, max: 7 });
  assert.deepEqual(c("*..7"), { min: null, max: 7 });
  const day = Date.parse("2026-12-01T00:00:00Z");
  const u = (v: string) => issueQuery("updated:" + v, involved).updated;
  assert.deepEqual(u("2026-12-01"), { min: day, max: day + 86_400_000 - 1 });
  assert.deepEqual(u(">2026-12-01"), { min: day + 86_400_000, max: null });
  assert.deepEqual(u("<2026-12-01"), { min: null, max: day - 1 });
  assert.deepEqual(u("2026-12-01..2026-12-02"), {
    min: day,
    max: day + 2 * 86_400_000 - 1,
  });
  assert.deepEqual(u("2026-12-01T12:00:00Z"), {
    min: day + 43_200_000,
    max: day + 43_200_000,
  });
});

void test("a value that doesn't read is ignored, as typed, never guessed", () => {
  const q = issueQuery(
    "comments:lots comments:7..2 comments:<0 updated:yesterday updated:*..* draft:maybe repo:kiosk author:-x",
    involved,
  );
  assert.deepEqual(q.ignored, [
    "comments:lots",
    "comments:7..2",
    "comments:<0",
    "updated:yesterday",
    "updated:*..*",
    "draft:maybe",
    "repo:kiosk",
    "author:-x",
  ]);
  assert.deepEqual(
    [q.comments, q.updated, q.draft, q.repo, q.author],
    [undefined, undefined, undefined, null, null],
  );
});

void test("review-requested:, mentions:, commenter:, involves: and no:assignee name who an item involves", () => {
  const q = issueQuery(
    "review-requested:@me mentions:grace commenter:mona/scout involves:Linus no:assignee",
    { filter: "all", kind: null, state: "all" },
  );
  assert.deepEqual(
    [q.requested, q.mentions, q.commenter, q.involves, q.noAssignee],
    ["@me", "grace", "mona/scout", "Linus", true],
  );
  // involves:@me is the qualifier, not the page's own filter.
  assert.equal(
    issueQuery("involves:@me", { filter: "all", kind: null, state: "all" })
      .filter,
    "all",
  );
  assert.deepEqual(issueQuery("mentions:-x no:project", involved).ignored, [
    "mentions:-x",
    "no:project",
  ]);
});

void test("milestone: is a title, quoted with spaces, and no:milestone is none", () => {
  const q = issueQuery('milestone:"Next up" fix', involved);
  assert.deepEqual([q.milestone, q.words, q.ignored], ["Next up", "fix", []]);
  assert.equal(issueQuery("no:milestone", involved).noMilestone, true);
  // An issue has one milestone: another title can't be applied too.
  assert.deepEqual(issueQuery("milestone:a milestone:b", involved).ignored, [
    "milestone:b",
  ]);
});

void test("label: is a name, quoted with spaces, or any of several; each one more the item must carry", () => {
  const q = issueQuery(
    'label:bug label:"good first issue",Docs fix no:label',
    involved,
  );
  assert.deepEqual(q.labels, [["bug"], ["good first issue", "Docs"]]);
  assert.equal(q.noLabel, true);
  assert.equal(q.words, "fix");
  const not = issueQuery('-label:bug -label:"on hold",Docs', involved);
  assert.deepEqual(not.notLabels, [["bug"], ["on hold", "Docs"]]);
  assert.deepEqual([not.labels, not.ignored], [[], []]);
  // A blank name doesn't read, and past ten the rest are searched without.
  assert.deepEqual(issueQuery("label:a,,b", involved).ignored, ["label:a,,b"]);
  const many = issueQuery(
    Array.from({ length: 11 }, (_, i) => "label:l" + String(i)).join(" "),
    involved,
  );
  assert.equal(many.labels.length, 10);
  assert.deepEqual(many.ignored, ["label:l10"]);
});

void test("type: with any other name is an issue type, and parent-issue: names its parent and repo:", () => {
  const q = issueQuery("type:Bug parent-issue:octo/app#12 crash", involved);
  assert.deepEqual(
    [q.issueType, q.kind, q.parent, q.repo, q.words, q.ignored],
    ["Bug", "issue", { repo: "octo/app", number: 12 }, "octo/app", "crash", []],
  );
  // An issue type and is:pr can't both hold; a parent needs its repository.
  assert.deepEqual(issueQuery("is:pr type:Bug", involved).ignored, [
    "type:Bug",
  ]);
  assert.deepEqual(issueQuery("parent-issue:12", involved).ignored, [
    "parent-issue:12",
  ]);
});

void test("is:blocked, is:blocking, blocked-by: and blocking: narrow to issues, and name one by its repository", () => {
  const q = issueQuery("is:blocked is:blocking crash", involved);
  assert.deepEqual(
    [q.blocked, q.blocking, q.kind, q.words, q.ignored],
    [true, true, "issue", "crash", []],
  );
  const r = issueQuery("blocked-by:octo/app#12 blocking:Octo/web#3", involved);
  assert.deepEqual(
    [r.blockedBy, r.blockingOf, r.repo, r.kind, r.ignored],
    [
      { repo: "octo/app", number: 12 },
      { repo: "Octo/web", number: 3 },
      null,
      "issue",
      [],
    ],
  );
  // A number alone is in the one repository searched: repo:'s, or the page's.
  const here = { repo: "octo/app", number: 12 };
  assert.deepEqual(
    [
      issueQuery("blocked-by:#12 repo:octo/app", involved).blockedBy,
      issueQuery("blocked-by:12", { ...involved, within: "octo/app" })
        .blockedBy,
    ],
    [here, here],
  );
  assert.deepEqual(
    issueQuery("blocked-by:12 blocking:soon is:pr", involved).ignored,
    ["blocking:soon", "is:pr", "blocked-by:12"],
  );
  assert.deepEqual(
    issueQuery("blocked-by:a/b#1 blocked-by:a/b#2", involved).ignored,
    ["blocked-by:a/b#2"],
  );
});

void test("has: and no: parent-issue, type and sub-issues narrow to issues", () => {
  const q = issueQuery("no:parent-issue has:sub-issues no:type", involved);
  assert.deepEqual(
    [q.hasParent, q.subIssues, q.typed, q.kind, q.ignored],
    [false, true, false, "issue", []],
  );
  const r = issueQuery("has:parent-issue no:sub-issues has:type", involved);
  assert.deepEqual([r.hasParent, r.subIssues, r.typed], [true, false, true]);
  assert.deepEqual(
    [
      issueQuery("", involved).hasParent,
      issueQuery("has:milestone", involved).ignored,
    ],
    [undefined, ["has:milestone"]],
  );
});

void test("other qualifiers are searched without, as typed", () => {
  const q = issueQuery("head:v1 quoted", involved);
  assert.deepEqual(q.ignored, ["head:v1"]);
  assert.equal(q.words, "quoted");
  assert.equal(q.filter, "involved");
});

void test("gh's state: and type: are is:'s, and a second value for what takes one is ignored", () => {
  const q = issueQuery("type:pr state:open is:open", involved);
  assert.deepEqual([q.kind, q.state, q.ignored], ["pull", "open", []]);
  const two = issueQuery(
    "author:grace author:linus is:issue is:merged type:issue",
    involved,
  );
  assert.deepEqual(
    [two.author, two.kind, two.merged, two.ignored],
    ["grace", "issue", undefined, ["author:linus", "is:merged"]],
  );
  assert.deepEqual(repoQuery("csv org:a user:b").ignored, ["user:b"]);
});

void test("base:, review: and status: narrow to pull requests", () => {
  const q = issueQuery(
    "base:Release/1 review:changes_requested status:failure",
    involved,
  );
  assert.deepEqual(
    [q.kind, q.base, q.review, q.status, q.ignored],
    ["pull", "Release/1", "changes_requested", "failure", []],
  );
  // Whether a review is required isn't known here, and an issue has no base.
  assert.deepEqual(issueQuery("review:required", involved).ignored, [
    "review:required",
  ]);
  assert.deepEqual(issueQuery("is:issue base:main", involved).ignored, [
    "base:main",
  ]);
});

void test("sort: orders by created, updated or comments, newest or most first unless -asc", () => {
  const s = (v: string) => issueQuery("sort:" + v, involved);
  assert.deepEqual(s("created-asc").sort, {
    by: "created",
    direction: "asc",
    typed: "sort:created-asc",
  });
  assert.equal(s("Updated").sort?.direction, "desc");
  assert.equal(s("created").words, null);
  assert.deepEqual(s("reactions").ignored, ["sort:reactions"]);
  assert.deepEqual(issueQuery("sort:created sort:updated", involved).ignored, [
    "sort:updated",
  ]);
  // Newest update first is the read's own; created is one repository's, and comments no read's.
  assert.equal(readOrder(s("updated-desc").sort, false), undefined);
  assert.equal(readOrder(s("updated-asc").sort, false), "updated-asc");
  assert.equal(readOrder(s("created-asc").sort, true), "created-asc");
  assert.deepEqual(leftOut(s("created"), true), []);
  assert.deepEqual(leftOut(s("created"), false), ["sort:created"]);
  assert.deepEqual(leftOut(s("comments"), true), ["sort:comments"]);
});

void test("created:, closed: and merged: are date ranges, as updated: is", () => {
  const q = issueQuery(
    "created:>=2026-12-01 closed:2026-12-10 merged:<2026-12-02 is:merged",
    involved,
  );
  const day = (d: string): number => Date.parse(d + "T00:00:00Z");
  assert.deepEqual(q.created, { min: day("2026-12-01"), max: null });
  assert.deepEqual(q.closed, {
    min: day("2026-12-10"),
    max: day("2026-12-11") - 1,
  });
  assert.deepEqual(q.mergedAt, { min: null, max: day("2026-12-02") - 1 });
  // is:merged stays whether it merged; merged: when.
  assert.equal(q.merged, true);
  assert.deepEqual(issueQuery("created:soon", involved).ignored, [
    "created:soon",
  ]);
});

void test("a repository search takes in:, org:, user:, topic:, pushed: and sort:updated, and says what it ignored", () => {
  assert.deepEqual(repoQuery("csv  toolkit"), {
    words: "csv toolkit",
    in: undefined,
    owner: null,
    topic: null,
    pushed: undefined,
    sort: undefined,
    ignored: [],
  });
  const q = repoQuery(
    "csv in:NAME org:Acceptance pushed:>=2026-01-02 stars:>5",
  );
  assert.equal(q.words, "csv");
  assert.equal(q.in, "name");
  assert.equal(q.owner, "Acceptance");
  assert.deepEqual(q.pushed, {
    min: Date.parse("2026-01-02T00:00:00Z"),
    max: null,
  });
  assert.deepEqual(q.ignored, ["stars:>5"]);
  assert.equal(repoQuery("in:description").in, "description");
  assert.equal(repoQuery("in:name,description").in, undefined);
  assert.equal(repoQuery("user:mona").owner, "mona");
  assert.equal(repoQuery("topic:Tide-Tables").topic, "tide-tables");
  assert.equal(repoQuery("topic:harbor").words, "");
  assert.deepEqual(repoQuery("topic:-bad topic:a_b").ignored, [
    "topic:-bad",
    "topic:a_b",
  ]);
  assert.equal(repoQuery("csv sort:updated").sort, "updated");
  assert.equal(repoQuery("csv sort:updated-desc").words, "csv");
  assert.deepEqual(
    repoQuery("in:readme org:-bad pushed:soon sort:stars").ignored,
    ["in:readme", "org:-bad", "pushed:soon", "sort:stars"],
  );
});

void test("user: and org: name the account owning the repository, one of them", () => {
  const q = issueQuery("crash user:Geo", involved);
  assert.deepEqual([q.owner, q.words, q.ignored], ["Geo", "crash", []]);
  assert.equal(issueQuery("org:acme", involved).owner, "acme");
  // One owner: a second, different one can't also apply.
  assert.deepEqual(issueQuery("user:geo org:acme", involved).ignored, [
    "org:acme",
  ]);
  assert.deepEqual(issueQuery("user:a/b", involved).ignored, ["user:a/b"]);
});

void test("gh's parentheses around what was typed aren't words; one typed in a word or in quotes is", () => {
  const q = issueQuery(
    "( author:geo/bot ) repo:geo/x state:open type:issue",
    involved,
  );
  assert.equal(q.words, null);
  assert.equal(q.author, "geo/bot");
  assert.equal(issueQuery("( one two ) is:pr", involved).words, "one two");
  assert.equal(issueQuery('f() "("', involved).words, 'f() "("');
  assert.equal(repoQuery("( tool ) org:geo").words, "tool");
});

void test("the site's search reads what involves you, but under repo:, user: or org: all there is (#669)", () => {
  const all = { filter: "all", kind: null, state: "all" } as const;
  assert.equal(involvingYou(issueQuery("crash", all)).involves, "@me");
  assert.equal(
    involvingYou(issueQuery("crash user:githost", all)).involves,
    null,
  );
  assert.equal(involvingYou(issueQuery("org:githost", all)).involves, null);
  assert.equal(involvingYou(issueQuery("repo:a/b crash", all)).involves, null);
  // One the query names stays.
  assert.equal(
    involvingYou(issueQuery("org:githost involves:mona", all)).involves,
    "mona",
  );
});
