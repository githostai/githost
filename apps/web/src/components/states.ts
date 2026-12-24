// How each state looks, by kind (StateLabel, and islands that draw the same labels): a color
// role, an icon, and the word when it isn't the state's own. Colors mean one thing each
// (docs/contributing/ui.md, "Status"; the matrix is on /-/ui).
import type { IconName } from "./icons";

export type StateKind =
  | "deployment"
  | "pull"
  | "issue"
  | "review"
  | "run"
  | "session"
  | "runner"
  | "codespace";
export type Look = {
  v: "accent" | "success" | "danger" | "done" | "attention" | "default";
  icon: IconName;
  word?: string;
};

/** Per kind; anything a kind doesn't name falls back to `COMMON`. */
export const BY_KIND: Record<StateKind, Record<string, Look>> = {
  // A deployment's newest status (docs/api/deployments.md). Success is the one serving now, so
  // "active"; `destroyed` is a transient environment's inactive, as GitHub words it.
  deployment: {
    success: { v: "success", icon: "check-circle", word: "active" },
    inactive: { v: "default", icon: "dot-fill" },
    destroyed: { v: "default", icon: "trash" },
    failure: { v: "danger", icon: "x-circle" },
    error: { v: "danger", icon: "alert" },
    in_progress: { v: "attention", icon: "dot-fill", word: "deploying" },
    queued: { v: "attention", icon: "clock" },
    pending: { v: "attention", icon: "clock" },
    none: { v: "default", icon: "dot-fill", word: "no status" },
  },
  pull: {
    open: { v: "success", icon: "git-pull-request" },
    draft: { v: "default", icon: "git-pull-request-draft" },
    closed: { v: "danger", icon: "git-pull-request-closed" },
    merged: { v: "done", icon: "git-merge" },
  },
  issue: {
    open: { v: "success", icon: "issue-opened" },
    reopened: { v: "success", icon: "issue-reopened" },
    closed: { v: "done", icon: "issue-closed" },
    completed: { v: "done", icon: "issue-closed", word: "closed" },
    not_planned: { v: "default", icon: "skip", word: "not planned" },
  },
  review: {
    approved: { v: "success", icon: "check-circle" },
    changes_requested: {
      v: "danger",
      icon: "file-diff",
      word: "changes requested",
    },
    rejected: { v: "danger", icon: "x-circle", word: "changes requested" },
    commented: { v: "default", icon: "comment" },
    dismissed: { v: "default", icon: "x", word: "dismissed" },
    pending: { v: "attention", icon: "dot-fill" },
  },
  // Workflow runs, jobs, steps, check runs and commit statuses (lib/format.ts ciState).
  run: {
    queued: { v: "attention", icon: "clock" },
    waiting: { v: "attention", icon: "clock" },
    in_progress: { v: "attention", icon: "dot-fill", word: "in progress" },
    pending: { v: "attention", icon: "clock" },
    success: { v: "success", icon: "check-circle" },
    failure: { v: "danger", icon: "x-circle" },
    error: { v: "danger", icon: "alert" },
    timed_out: { v: "danger", icon: "clock", word: "timed out" },
    action_required: { v: "danger", icon: "alert", word: "needs action" },
    cancelled: { v: "default", icon: "stop" },
    skipped: { v: "default", icon: "skip" },
    neutral: { v: "default", icon: "dot-fill" },
    stale: { v: "default", icon: "clock" },
  },
  // An agent's sessions (docs/api/runners.md) and its compact state. Running is its healthy
  // normal, so green; `unheard` (running, but nothing takes its deliveries) is the stuck case and
  // reads "Not getting messages" (lib/account/agent-state.ts UNHEARD), in attention: githost's to fix,
  // not the agent's fault; asleep and ended are quiet.
  session: {
    starting: { v: "default", icon: "clock", word: "Starting" },
    running: { v: "success", icon: "dot-fill", word: "Running" },
    unheard: { v: "attention", icon: "alert", word: "Not getting messages" },
    // Its budget is spent (docs/api/runners.md "Budgets"): an expected stop that waits on someone's
    // decision (fund it), not a fault, so attention, as an open question is.
    exhausted: { v: "attention", icon: "stop", word: "Out of budget" },
    // One word with `done` below: either way it has stopped for now, and comes back when it's written to
    // (githost/githost#981). "Asleep" is said only of a codespace that's off, and of an agent on a computer its person
    // turned off (agent-state.ts offWords): what a message doesn't wake.
    asleep: { v: "default", icon: "moon", word: "Resting" },
    // The agent's line (githost#145): between turns it's resting, whatever its machine is
    // doing; reaching it brings it back, so no machine state shows.
    done: { v: "default", icon: "moon", word: "Resting" },
    // Between turns with its goal not done and nothing in its way: a word to it is all it takes, so attention.
    idle: { v: "attention", icon: "target", word: "Goal not done" },
    // Between turns, and it goes on by itself: something it started is still running, or its computer is offline.
    waiting: { v: "default", icon: "clock", word: "Waiting" },
    // Between turns, and it said it can't go on without someone's answer: theirs to act on, so attention.
    asking: { v: "attention", icon: "comment", word: "Waiting for you" },
    stopping: { v: "attention", icon: "clock", word: "Stopping" },
    ended: { v: "default", icon: "dot-fill", word: "Ended" },
    failed: { v: "danger", icon: "x-circle", word: "Failed to start" },
    none: { v: "default", icon: "dot-fill", word: "Not running" },
    // Stopped, out of budget or in trouble, for a viewer who isn't told which.
    unavailable: { v: "default", icon: "stop", word: "Not available" },
  },
  // A runner, by what somebody can do with it: standing by means an agent started there runs. Full is calm:
  // the next one waits its turn. With no Claude Code sign-in found there, agents most likely can't work, so it isn't
  // green: its own page says what to do. The API keeps GitHub's words, online and offline.
  runner: {
    online: { v: "success", icon: "dot-fill", word: "Standing by" },
    full: { v: "default", icon: "dot-fill", word: "Full" },
    "no-sign-in": {
      v: "attention",
      icon: "alert",
      word: "No Claude sign-in found",
    },
    // Certain, where the sign-in above isn't: no agent starts there until somebody puts it right (lib's cannot-start.ts).
    "claude-missing": {
      v: "attention",
      icon: "alert",
      word: "Claude Code can't start",
    },
    "not-trusted": {
      v: "attention",
      icon: "alert",
      word: "Folder not trusted",
    },
    "signing-in": {
      v: "attention",
      icon: "alert",
      word: "Waiting for sign-in",
    },
    offline: { v: "default", icon: "dot-fill", word: "Offline" },
  },
  // A codespace of a person's own, by its standing (lib/codespace-words.ts). Awake and able to work is
  // green; the one thing it can wait on its person for is attention; asleep is its normal rest.
  codespace: {
    queued: { v: "default", icon: "clock", word: "Waiting for a machine" },
    starting: { v: "default", icon: "clock", word: "Starting" },
    sign_in: {
      v: "attention",
      icon: "key",
      word: "Waiting for you to sign in",
    },
    standing_by: { v: "success", icon: "dot-fill", word: "Standing by" },
    // One that has finished can stay up a while, for a build or an app it left running, so it isn't said to work.
    working: { v: "success", icon: "dot-fill", word: "Agents awake" },
    awake: { v: "default", icon: "dot-fill", word: "Awake" },
    stopping: { v: "default", icon: "clock", word: "Going to sleep" },
    asleep: { v: "default", icon: "moon", word: "Asleep" },
    failed: { v: "danger", icon: "alert", word: "Couldn't start" },
    // Quiet, since nothing failed: the repository's owner took it back.
    access_ended: { v: "default", icon: "skip", word: "Access ended" },
    // Its page says which token made it, and starts it.
    locked: { v: "attention", icon: "stop", word: "Stopped" },
  },
};

export const COMMON: Record<string, Look> = {
  open: { v: "success", icon: "git-pull-request" },
  approved: { v: "success", icon: "check-circle" },
  rejected: { v: "danger", icon: "x-circle", word: "changes requested" },
  closed: { v: "danger", icon: "git-pull-request-closed" },
  merged: { v: "done", icon: "git-merge" },
  draft: { v: "default", icon: "git-pull-request-draft" },
  clean: { v: "success", icon: "check" },
  "fast-forward": { v: "success", icon: "check" },
  success: { v: "success", icon: "check-circle" },
  conflict: { v: "danger", icon: "alert" },
  failure: { v: "danger", icon: "x-circle" },
  unknown: { v: "attention", icon: "clock" },
  pending: { v: "attention", icon: "dot-fill" },
};

export const lookOf = (state: string, kind: StateKind = "pull"): Look =>
  BY_KIND[kind][state] ?? COMMON[state] ?? { v: "default", icon: "dot-fill" };

/** The word for a state: the look's, else the state with "_" as spaces. */
export const wordOf = (state: string, kind: StateKind = "pull") =>
  lookOf(state, kind).word ?? state.replace(/_/g, " ");
