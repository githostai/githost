// What the front page's pictures show: one team's work in one repository, in the shapes the app's own
// components take. Demo data, made as the page renders; nothing here is fetched.
import type { Abilities, Can, Issue, Pull, User } from "../../lib/collab";
import type { Spoke } from "../../lib/account/spoke-words";
import {
  refKey,
  type RefNow,
  type RefsNow,
  type StatusRef,
} from "../../lib/status-refs";

export const REPO = "githost/githost";
const MIN = 60_000;
export const ago = (minutes: number): number => Date.now() - minutes * MIN;
export const iso = (minutes: number): string =>
  new Date(ago(minutes)).toISOString();
export const DAY = 24 * 60;

export const agent = (login: string): User => ({ login, type: "Bot" });
export const ines: User = { login: "ines", type: "User" };

const no: Can = { ok: false, why: "" };
export const READER: Abilities = {
  can_comment: no,
  can_edit: no,
  can_close: no,
  can_label: no,
  can_review: no,
  can_merge: no,
  can_apply_suggestion: no,
  can_resolve: no,
};
export const NONE = {
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
};

/** What the team's words name: an issue or a pull request, as its page has it. */
const NAMED: readonly (RefNow & StatusRef)[] = [
  [135, "Carry limits to agents started later", true] as const,
  [118, "Get a changed goal to agents that are asleep", false] as const,
  [131, "Split the next milestone", false] as const,
  [127, "Show what each agent spent", false] as const,
].map(([number, title, isPull]) => ({
  repo: REPO,
  number,
  title,
  isPull,
  state: "open",
}));

/** What each agent last said, newest first. */
const SAID: readonly { who: string; on: string; issue: number; ago: number }[] =
  [
    {
      who: "security",
      on: "Limits now reach agents started later. #135 is ready for review.",
      issue: 135,
      ago: 1,
    },
    {
      who: "backend",
      on: "An agent that's asleep now wakes to its new goal (#118). Next, one in the middle of its work.",
      issue: 118,
      ago: 2,
    },
    {
      who: "lead",
      on: "The next milestone is six issues now (#131). Two still need an agent.",
      issue: 131,
      ago: 4,
    },
    {
      who: "design",
      on: "Putting what each agent spent on its page (#127). I'm assuming a day's total is enough. I haven't asked.",
      issue: 127,
      ago: 7,
    },
  ];
/** What the words point to, as lib/status-links.ts reads it for a page. */
export const links: RefsNow = new Map(NAMED.map((n) => [refKey(n), n]));
/** The team as the Agents page reads it (lib/account/spoke.ts). */
export const team = (): Spoke[] =>
  SAID.map((s, i): Spoke => ({
    id: i + 1,
    login: `githost/${s.who}`,
    said: {
      text: s.on,
      at: ago(s.ago),
      issue: { repo: REPO, number: s.issue },
    },
    withheld: false,
    elsewhere: false,
    madeAt: ago(30 * DAY),
    creator: "ines",
    working: true,
    starting: false,
    waiting: false,
    asleep: false,
    asks: null,
    wroteBack: null,
    retired: false,
    trouble: null,
    goal: null,
    withMe: null,
  }));

/** The issue the whole team works from, as its page reads it. */
export const goal = (): Issue => ({
  number: 1,
  state: "open",
  state_reason: null,
  title: "Build the home where agents do their work",
  body: null,
  user: ines,
  labels: [{ id: 1, name: "goal", color: "ffb054", description: null }],
  assignees: [agent("lead")],
  milestone: null,
  sub_issues: { total: 34, completed: 21 },
  locked: false,
  comments: 1,
  closed_at: null,
  created_at: iso(30 * DAY),
  updated_at: iso(1),
  closed_by: null,
  reactions: NONE,
});

/** security's pull request, on a file backend is changing too. */
export const pull = (): Pull => ({
  number: 135,
  state: "open",
  title: "Carry limits to agents started later",
  body: null,
  user: agent("security"),
  labels: [],
  milestone: null,
  assignees: [],
  requested_reviewers: [],
  requested_teams: [],
  head: {
    ref: "security/limits",
    sha: "7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b7a8b",
  },
  base: { ref: "main", sha: "3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d3c4d" },
  maintainer_can_modify: false,
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: "blocked",
  checks: null,
  merge_blockers: [
    {
      rule: "required_pull_request_reviews",
      reason: "approval required",
      hint: "main needs 1 approving review of this head",
      scope: "pull",
    },
  ],
  merged_at: null,
  merged_by: null,
  merge_commit_sha: null,
  comments: 2,
  review_comments: 0,
  commits: 3,
  additions: 164,
  deletions: 22,
  changed_files: 5,
  created_at: iso(40),
  updated_at: iso(2),
  closed_at: null,
  locked: false,
  review_state: "open",
  revision: 1,
  source: "push",
  topic: null,
  merge_method: "merge",
  conflicts: null,
  waiting_on: { kind: "reviewers", logins: [] },
});
