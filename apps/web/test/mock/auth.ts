// test/mock's stand-in for auth as a Worker, as ui.test runs it beside web: the two calls a served
// page makes of auth, answered from auth's own fixtures. Its types are stripped before Miniflare
// loads it, so it imports nothing but the runtime; the fixed answers come in as text bindings
// (ui.test builds them from @githost/auth/fixtures/credential): VERIFIED for verify, SIGN_IN for the
// sign-in info, TOKEN, the one personal token POST /sessions takes, opening OPENED, and ACCOUNT,
// ada's Account as she reads it herself (GET /; PATCH / answers it changed, bounded as auth), and
// RUNNER, the one runner ada and the acceptance org each have (r1 and r2: a code adds a computer
// that's ready for the page's yes, capacity answers it resized, remove answers 204), and AGENTS, ada's and
// the org's agents (list, create with its token, resolve by name; revoke and restore on the agent's
// own Account, restore with a new token; creating "taken" is refused as auth refuses a name in use). The
// Account is a plain class, as the runtime takes a Durable Object: (state, env), and a fetch.

import type * as Codespace from "@githost/auth/codespace";
import type * as Question from "@githost/auth/question";
import type * as Session from "@githost/auth/session";
import type { Starts } from "@githost/auth/agents";
import type * as Service from "@githost/auth/service";

interface Env {
  readonly VERIFIED: string;
  /** ada's session a token opened, and what it verifies as. */
  readonly TOKEN_SESSION: string;
  readonly VERIFIED_BY_TOKEN: string;
  readonly SIGN_IN: string;
  /** "none": ada has made no codespace. */
  readonly CODESPACES: string;
  /** The limit ada's machines have reached this month: "minutes", "cost" or "none". */
  readonly LIMIT: string;
  /** What builder-1 asks to run: which of ASKS, "away", with nothing there to take an answer for its first 6 seconds, or "there", settled on its computer while the page is open. */
  readonly ASK: string;
  readonly TOKEN: string;
  readonly OPENED: string;
  readonly ACCOUNT: string;
  readonly RUNNER: string;
  readonly AGENTS: string;
  readonly VERIFIED_AGENT: string;
  /** builder-1's session as its run opens it, and what it verifies as: auth keeps its own tokens from it. */
  readonly RUN_SESSION: string;
  readonly VERIFIED_RUN: string;
  /** a104's: past its limit, no seal. */
  readonly VERIFIED_LIMITED: string;
  readonly TOKENS: string;
  /** Ada's web session's text: what makes her a full-access token. */
  readonly SESSION: string;
  readonly SESSIONS: string;
}

/** ada/old-scribe, retired (test/mock/repo-worker.ts has its directory row). */
const OLD_SCRIBE = 2 ** 40 + 40;
/** What its machine couldn't save. */
let leftRows: readonly object[] = [];
/** builder-1 read "tomorrow", said so in its session, and stopped with its goal open three minutes ago (githost#1067). */
let told = false;
/** builder-1's session was told to end: its computer hasn't yet, or had half an hour ago. Or it hasn't, and builder-1 is hopper's. Or it had, and what ada wrote since couldn't start it, or its budget is spent, or has been funded since. Or what it hadn't pushed was refused for a key in it (githost#902). Or it has no budget, and ledger-bot, which made it, has spent the one it spends from (githost#1081). */
let ending:
  | "yet"
  | "theirs"
  | "over"
  | "refused"
  | "spent"
  | "funded"
  | "keyed"
  | "above"
  | null = null;
/** acceptance/tidy, which hopper made before leaving the organization, until ada takes it over (githost#835). */
const TIDY = 2 ** 40 + 60;
let tidyTaken = false;
/** ada/tern, which nobody has started (its directory row is there too). */
const TERN = 2 ** 40 + 42;
/** ada/plover, whose one start ended with its codespace before it began (its directory row is there too). */
const PLOVER = 2 ** 40 + 43;

/** A question of its own is answered or closed (githost/githost#948). */
const CAN_REPLY = ["reply", "no"] as const;

/** A yes to a command it doesn't wait for (githost/githost#918). */
const YES = {
  held: false,
  rule: "Bash(make deploy:*)",
  input: JSON.stringify({ command: "make deploy ENV=staging" }),
  answer: "yes" as const,
  answeredBy: 101,
};
const YES_AT = (now: number) => ({
  answeredAt: now - 600_000,
  goodUntil: now + 85_800_000,
  endedAt: now - 60_000,
});
/** One of its own, as Claude Code sends it. */
const DATABASE: Partial<Question.View> = {
  tool: "AskUserQuestion",
  input: JSON.stringify({
    questions: [
      {
        question: "Which database should the harbor table live in?",
        header: "Database",
        multiSelect: false,
        options: [
          {
            label: "Postgres (Recommended)",
            description:
              "It's already running for the index, so there's nothing new to look after.",
          },
          {
            label: "SQLite",
            description: "One file beside the app. Simple, with one writer.",
            preview: "data/\n  harbor.db\nsrc/\n  tables.ts",
          },
        ],
      },
    ],
  }),
  can: CAN_REPLY,
};
/** What builder-1's Claude Code asks (githost/githost#841): two open, the first as `ASK` says. */
const ASKS: Readonly<Record<string, Partial<Question.View>>> = {
  edit: {
    tool: "Edit",
    input: JSON.stringify({
      file_path: "/srv/atlas/src/index.ts",
      old_string: "const LIMIT = 100;",
      new_string: "const LIMIT = 1000;",
    }),
  },
  masked: {
    hidden: "masked",
    input: JSON.stringify({ command: "curl -H 'Authorization: [hidden]' x" }),
    can: ["no"],
  },
  off: { hidden: "off", input: "", can: [] },
  rule: { hidden: "rule", tool: "", input: "", folder: null, can: [] },
  unsaid: { hidden: "unsaid", tool: "", input: "", folder: null, can: [] },
  unshared: { hidden: "unshared", tool: "", input: "", folder: null, can: [] },
  question: DATABASE,
  // Its session fell asleep on it (githost/githost#1004).
  late: {
    ...DATABASE,
    held: false,
    state: "late",
    get askedAt() {
      return Date.now() - 12 * 3_600_000;
    },
  },
  // So did one on a step it wanted to run.
  latestep: {
    held: false,
    state: "late",
    get askedAt() {
      return Date.now() - 12 * 3_600_000;
    },
  },
  questions: {
    tool: "AskUserQuestion",
    input: JSON.stringify({
      questions: [
        {
          question: "How long should tide readings be kept?",
          multiSelect: false,
          options: [
            { label: "30 days", description: "Enough for the charts." },
            { label: "A year (Recommended)", description: "Compares seasons." },
          ],
        },
        {
          question: "Who should hear when a reading is missing?",
          multiSelect: true,
          options: [
            { label: "The harbor team" },
            { label: "Whoever is on call" },
            { label: "Nobody" },
          ],
        },
      ],
    }),
    can: CAN_REPLY,
  },
  // On githost's own machine, where it goes on meanwhile (githost/githost#918).
  went: {
    held: false,
    rule: "Bash(make deploy:*)",
    input: JSON.stringify({
      command: "make deploy ENV=staging",
      description: "Deploys to staging",
    }),
    saidNo: {
      by: 101,
      // Read as the page asks: the clock stands at 0 while the worker loads.
      get at() {
        return Date.now() - 7_200_000;
      },
    },
  },
  // It says its goal is done, and still asks for this and one more (githost/githost#1075).
  finished: {
    held: false,
    input: JSON.stringify({ command: "npm run tides", description: "Tides" }),
  },
  kept: { ...YES, state: "allowed", can: ["back"] },
  ran: { ...YES, state: "over", ended: "allowed" },
  back: { ...YES, state: "over", ended: "taken_back" },
  unused: { ...YES, state: "over", ended: "expired" },
  steps: {
    input: JSON.stringify({
      command: `sed -i 's/teh harbor/the harbor/' README.md && git diff --stat && git add README.md && git -c user.name="mara/scout" -c user.email="1+mara.scout@noreply.githost.ai" commit -q -m "Fix typo: teh -> the in README

Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>" && git push origin HEAD:main 2>&1 && git push origin --delete old-notes 2>&1; git ls-remote --heads origin`,
      description: "Fix the typo and push to main",
    }),
  },
  search: { tool: "WebSearch", input: '{"query":"tide tables lisbon"}' },
  web: {
    tool: "WebFetch",
    input: JSON.stringify({
      url: "https://tides.example/lisbon/2027",
      prompt: "List the high tides in January",
    }),
  },
  server: {
    tool: "mcp__linear__create_issue",
    input: JSON.stringify({
      team: "Harbor",
      title: "The index reloads twice",
      description: "Seen on every page with more than 100 notes.",
    }),
    reason:
      "Creates an issue in a Linear team.\n\nThe issue is visible to everybody in the workspace, and its team is notified.",
  },
  unsaidserver: { tool: "mcp__linear__list_teams", input: "{}" },
};
/**
 * What it asks as it stands: at rest after "tomorrow", nothing (githost#1067). Stopped, what its session held is gone with
 * the session, and a command that nothing holds still stands, as auth keeps it (permission-ops.ts).
 */
function askedNow(which: string): Question.List {
  const list = askedList(which);
  if (told) return { ...list, open: [] };
  if (!stops.has(2 ** 40 + 1)) return list;
  const [first] = askedList("went").open;
  return {
    ...list,
    open: first === undefined || answer?.id === first.id ? [] : [first],
  };
}
let answer: { said: Question.Answer; at: number; id: string } | null = null;
let firstRead = 0;
const isLate = (which: string): boolean =>
  which === "late" || which === "latestep";
/** Pressed, an answer is on its way for 3 seconds, then taken for 3, then it has worked. */
function askedList(which: string): Question.List {
  const now = Date.now();
  if (firstRead === 0) firstRead = now;
  const open = (id: string, command: string): Question.View => ({
    id,
    tool: "Bash",
    input: JSON.stringify({ command, description: "Runs the index's tests" }),
    digest: `digest-${id}`,
    hidden: null,
    reason: null,
    folder: "/srv/atlas",
    helper: null,
    askedAt: now - 240_000,
    firstAskedAt: null,
    answer: null,
    answeredBy: null,
    through: null,
    answeredAt: null,
    takenAt: null,
    result: null,
    session: "5c8d15a04e8d25ff3c7a",
    missedAt: null,
    held: true,
    message: null,
    rule: null,
    goodUntil: null,
    saidNo: null,
    ended: null,
    endedAt: null,
    state: "open",
    can: ["yes", "no"],
  });
  const over = (
    q: Question.View,
    ended: Question.Ended,
    at: number,
  ): Question.View => ({
    ...q,
    input: null,
    digest: null,
    can: [],
    state: "over",
    ended,
    endedAt: at,
  });
  const all = [
    {
      ...open("q1", "pnpm test --filter index -- --run"),
      ...ASKS[which],
      ...(["kept", "ran", "back", "unused"].includes(which) ? YES_AT(now) : {}),
    },
    ...(isLate(which)
      ? []
      : [
          {
            ...open("q2", "git push origin index-speed"),
            held: which !== "finished",
          },
        ]),
  ].map((q): Question.View => {
    if (which === "there" && q.id === "q1" && now > firstRead + 9_000)
      return over(q, "allowed_there", firstRead + 9_000);
    if (answer === null || answer.id !== q.id) return q;
    const given: Question.View = {
      ...q,
      answer: answer.said,
      answeredBy: 101,
      answeredAt: answer.at,
      can: [],
    };
    const ms = now - answer.at;
    if (which === "latestep" && answer.said === "yes")
      return {
        ...given,
        state: "allowed",
        goodUntil: answer.at + 86_400_000,
        can: ["back"],
      };
    if (isLate(which))
      return {
        ...over(
          given,
          answer.said === "no" && which === "late" ? "refused" : "told",
          answer.at,
        ),
        held: true,
        message: answer.said === "no" && which === "late" ? null : `${q.id}d`,
      };
    return which === "missed"
      ? { ...given, state: "missed", can: q.can }
      : ms < 3_000
        ? { ...given, state: "sending" }
        : ms < 6_000
          ? { ...given, state: "taken" }
          : over(
              given,
              answer.said === "no" ? "refused" : "allowed",
              answer.at + 6_000,
            );
  });
  return {
    open: all.filter((q) => q.state !== "over"),
    ended: all.filter((q) => q.state === "over"),
    there: which !== "away" || now > firstRead + 6_000,
  };
}
const json = (body: string, status = 200): Response =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });

/** What two of ada's codespaces had that was never pushed (githost#925): one deleted, and one that goes in two days. */
function savedDownloads(): readonly Codespace.DownloadSeen[] {
  const now = Date.now();
  const of = (id: number, over: Partial<Codespace.DownloadSeen>) => ({
    id,
    runner: "r-old",
    codespace: "old-harbor",
    name: `left-1x${String(id)}.zip`,
    bytes: 48_213,
    files: 2,
    commits: 3,
    missing: 0,
    filesOnly: false,
    path: "agents/builder-7/atlas",
    agent: "ada/builder-7",
    repository: "acceptance/atlas",
    repoId: 1,
    repoOwnerId: 2,
    madeAt: now,
    goesAt: now + 27 * 86_400_000,
    there: null,
    ...over,
  });
  const loose = { path: null, repository: null, commits: 0 };
  return [
    of(1, {
      runner: "r-week",
      codespace: "week numbers",
      agent: null,
      commits: 1,
      files: 0,
      there: "week-numbers-3333333333333333",
    }),
    of(2, {}),
    of(3, { ...loose, agent: null, files: 14, missing: 2, bytes: 3_412_004 }),
  ];
}

/**
 * ada's codespaces, as GET /codespaces and /codespaces/:name answer them, last used first: one waiting for
 * its sign-in, one up, one asleep with work never pushed, one that couldn't start, one asleep nobody has
 * looked in, near its deletion, on a repository she can't open any more, one with no repository, and two that signing
 * out everywhere stopped.
 */
function ownCodespaces(
  url: URL,
  none: boolean,
  saveFailed: boolean,
  limited: boolean,
): Response | undefined {
  const path = url.pathname;
  if (path !== "/codespaces" && !path.startsWith("/codespaces/"))
    return undefined;
  const now = Date.now();
  const HOUR = 3_600_000;
  const on = (
    repoId: number,
    ref: string,
  ): ({ readonly repoId: number } & Record<string, unknown>) | null => ({
    repoId,
    ownerId: repoId === 7 ? 1 : 101,
    ref,
    devcontainerPath: null,
    setupCommit: null,
  });
  const one = (
    n: number,
    displayName: string,
    of: { state: string; used: number } & Record<string, unknown>,
  ) => {
    const { used, ...rest } = of;
    return {
      id: `r${String(900 + n)}`,
      number: 2 ** 52 + n,
      name: `${displayName}-${String(n).repeat(16).slice(0, 16)}`,
      displayName,
      on: on(7, "main"),
      size: "standard-1",
      idleMinutes: 30,
      retentionMinutes: 43_200,
      createdAt: now - 200 * HOUR,
      lastUsedAt: now - used * HOUR,
      expiresAt:
        of.state === "Shutdown" ? now - used * HOUR + 708 * HOUR : null,
      stateAt: now - used * HOUR,
      stateWhy: null,
      stoppedBy: null,
      signedIn: true,
      everSignedIn: true,
      agents: 0,
      working: null,
      standingBy: false,
      seq: 1,
      accessEndedAt: null,
      locked: null,
      savedAs: null,
      save: null,
      git: null,
      setup: { state: "done" },
      unpushed: null,
      crashes: [],
      unsaved: null,
      held: null,
      ...rest,
    };
  };
  const clean = {
    ref: "main",
    ahead: 0,
    behind: 0,
    uncommitted: false,
    at: now - HOUR,
  };
  /** A clone with nothing to push, and what githost looked at an hour ago. */
  const clone = {
    path: "harbor",
    repository: "acceptance/harbor",
    own: true,
    branch: "main",
    commits: 0,
    behind: 0,
    files: 0,
    stashes: 0,
    unsure: false,
  };
  const looked = {
    at: now - HOUR,
    clones: [clone],
    more: 0,
    unread: 0,
    cut: false,
  };
  /** What retired agents left: work of each kind, one nobody could look in, one retired since, and one only stopped. */
  const left = (agent: string, more: Record<string, unknown>) => ({
    agent,
    path: `/workspaces/agents/${agent.split("/")[1] ?? ""}`,
    bytes: 42_300_000,
    last_used_at: now - 30 * HOUR,
    looked_at: now - HOUR,
    session: false,
    retired: true,
    loose: { files: 0, named: [], whole: true },
    unpushed: looked,
    ...more,
  });
  const folders = {
    folders: [
      left("ada/old-scribe", {
        loose: {
          files: 4,
          named: ["notes.md", "plan.md", "totals.csv"],
          whole: true,
        },
        unpushed: { ...looked, clones: [{ ...clone, commits: 2, files: 1 }] },
      }),
      left("ada/indexer", {
        bytes: 1_800_000_000,
        last_used_at: now - 90 * HOUR,
      }),
      left("ada/fixer", { loose: null, unpushed: null }),
      left("ada/scribe", {
        session: true,
        last_used_at: null,
        loose: null,
        unpushed: null,
      }),
      left("ada/builder", { retired: false }),
    ],
    more: 0,
  };
  /** Signing out everywhere stopped it, where agents could work. */
  const out = { at: now - HOUR, stood: true, wasUp: true, why: "signed-out" };
  const all = none
    ? []
    : [
        one(1, "harbor-2", {
          standingBy: true,
          state: "Available",
          used: 0.1,
          signedIn: false,
          everSignedIn: false,
          // plover's start waits there for her to sign in to Claude.
          agents: 1,
          setup: { state: "cloning" },
          unsaved: {
            since: now - HOUR / 10,
            savedAt: now - HOUR,
            stopping: false,
            keptUp: false,
          },
        }),
        one(2, "harbor", {
          state: "Available",
          used: 0.4,
          git: clean,
          standingBy: true,
          agents: 2,
          working: 1,
          // Opened again since she stopped it, with one still waiting for her.
          held: { count: 1, names: ["ada/scout"] },
          folders,
        }),
        one(3, "week-numbers", {
          state: "Shutdown",
          used: 20,
          on: on(7, "week-numbers"),
          size: "standard-3",
          // She stopped it with an agent in the middle of something.
          held: { count: 1, names: ["ada/scout"] },
          standingBy: true,
          folders,
          git: { ...clean, ref: "week-numbers", ahead: 3, uncommitted: true },
          // Work in its own repository, in two agents' clones of it, and in another cloned beside it, and one githost
          // couldn't read.
          unpushed: {
            ...looked,
            clones: [
              {
                ...clone,
                path: "week-numbers",
                repository: "ada/week-numbers",
                branch: "week-numbers",
                commits: 3,
                files: 1,
              },
              ...["old-scribe", "scout"].map((agent) => ({
                ...clone,
                path: `/work/.githost-runner/agents/ada/${agent}/week-numbers`,
                repository: "ada/week-numbers",
                commits: 1,
                files: 1,
              })),
              {
                ...clone,
                path: "scratch-notes",
                repository: "grace/scratch-notes",
                own: false,
                stashes: 1,
              },
            ],
            unread: 1,
          },
        }),
        one(4, "notes", {
          state: "Failed",
          used: 26,
          on: on(10, "main"),
          stateWhy: "No machine was free. Start it again to try once more.",
        }),
        one(5, "ledger", {
          state: "Shutdown",
          used: 600,
          on: on(999, "main"),
          accessEndedAt: now - 48 * HOUR,
          // What she hadn't pushed went back to its repository, but for a clone of grace's she can't push to;
          // or, with saveFailed, that save failed and is tried again.
          ...(saveFailed
            ? {
                save: { failed: "the push was refused", unkept: [] },
                // Held as long as a saved disk lasts, from when access ended.
                expiresAt: now - 48 * HOUR + 708 * HOUR,
              }
            : {
                savedAs:
                  "refs/heads/ended/ada/ledger-5555555555555555/20261219T090000Z",
                save: {
                  failed: null,
                  unkept: ["grace/scratch-notes"],
                  left: { files: 2, named: ["model.bin", "tides/all.csv"] },
                },
              }),
        }),
        one(9, "probe", {
          state: "Shutdown",
          used: 3,
          locked: {
            at: now - 2 * HOUR,
            stood: true,
            wasUp: true,
            why: "token",
            token: "laptop scripts",
          },
        }),
        one(6, "scratch", {
          state: "Shutdown",
          used: 300,
          on: null,
          unpushed: { ...looked, clones: [] },
          held: { count: 2, names: ["ada/scout", "ada/builder"] },
        }),
        one(7, "docs", {
          state: "Available",
          used: 2,
          signedIn: false,
          everSignedIn: false,
        }),
        one(8, "atlas", {
          state: "Shutdown",
          used: 1,
          agents: 2,
          locked: out,
        }),
        one(10, "tern", {
          state: "Shutdown",
          used: 1,
          locked: { ...out, stood: false, wasUp: false },
        }),
        // Asleep where agents may work, as a limit finds them: one before its sign-in to Claude, one after it.
        ...(limited
          ? [
              one(11, "wren", {
                state: "Shutdown",
                used: 2,
                standingBy: true,
                signedIn: false,
              }),
              one(12, "plover", {
                state: "Shutdown",
                used: 2,
                standingBy: true,
              }),
            ]
          : []),
      ];
  if (path === "/codespaces/downloads")
    return json(JSON.stringify(none ? [] : savedDownloads()));
  if (path === "/codespaces") {
    const repo = url.searchParams.get("repo");
    const here = all.filter(
      (c) => repo === null || (c.on !== null && String(c.on.repoId) === repo),
    );
    const limit = Number(url.searchParams.get("limit") ?? "30");
    const last = here[limit - 1];
    return json(
      JSON.stringify({
        codespaces: here.slice(0, limit),
        next:
          here.length > limit && last !== undefined
            ? `${String(last.lastUsedAt)}.${String(last.number)}`
            : null,
        all: { count: all.length, more: false },
        waiting: { count: none ? 0 : 1, more: false },
        up: { count: none ? 0 : 2, more: false },
      }),
    );
  }
  // A fresh look at one that's up: harbor has work, harbor-2 none, and docs doesn't answer.
  const asked = /^\/codespaces\/([^/]+)\/machine\/unpushed$/.exec(path)?.[1];
  if (asked !== undefined)
    return asked.startsWith("docs")
      ? json(JSON.stringify({ message: "It didn't answer" }), 503)
      : json(
          JSON.stringify({
            ...looked,
            at: now,
            clones: [
              asked.startsWith("harbor-2-")
                ? clone
                : { ...clone, commits: 2, files: 1 },
            ],
          }),
        );
  const name = decodeURIComponent(path.slice("/codespaces/".length));
  // Listed, but by itself it doesn't answer.
  if (name === `probe-${"9".repeat(16)}`)
    return json(JSON.stringify({ type: "unavailable", message: "Busy" }), 503);
  const found = all.find((c) => c.name === name);
  return found === undefined
    ? json(JSON.stringify({ type: "not-found", message: "Not Found" }), 404)
    : json(JSON.stringify(found));
}

/** Whether ada may use codespaces on a repository, by its id: on every other, she may. */
const USE: Readonly<Record<string, unknown>> = {
  "8": { may: false, why: "not-chosen", by: 1, owner: true },
  "14": { may: false, why: "off", by: 1, owner: false },
};

/** A limit reached, as `GET /machines/limit` tells the one who may raise it. */
const limitOf = (kind: string): unknown =>
  kind === "none"
    ? null
    : {
        kind,
        accountId: 101,
        account: "ada",
        setBy: kind === "minutes" ? "plan" : "account",
        until: Date.UTC(2027, 0, 1),
        mayRaise: true,
        page: "/settings/billing/plan",
        spent: { used: 2200, most: 2200 },
      };

/** The keys of presses that made some already, with what they made. */
const pressed = new Map<string, unknown>();

/**
 * What a press on ada's codespaces answers: makes them, one press once, refusing a branch named "gone" as auth
 * does; acts on those named, one named "gone" not being there; and changes one,
 * asking first where it's asleep longer than she'd keep it. Past a limit (`limited`) nothing starts and
 * nothing is made, as auth refuses it, but one that signing out everywhere stopped comes back asleep.
 */
async function codespacePress(
  request: Request,
  path: string,
  limited: boolean,
): Promise<Response | undefined> {
  if (!path.startsWith("/codespaces") || path === "/codespaces/claim")
    return undefined;
  // A retired agent's folder deleted: indexer's goes, and something in old-scribe's changed since she looked.
  if (/^\/codespaces\/[^/]+\/machine\/clear$/.test(path))
    return new URL(request.url).searchParams.get("retired") === "ada/indexer"
      ? json(JSON.stringify({ bytes: 1_800_000_000 }))
      : json(JSON.stringify({ type: "changed", message: "Changed" }), 409);
  const body = (await request.clone().json()) as Record<string, unknown>;
  const refuse = (status: number, type: string, message: string): Response =>
    json(JSON.stringify({ type, message }), status);
  const before = body["asBefore"] === true;
  if (
    limited &&
    (path === "/codespaces" || (path === "/codespaces/start" && !before))
  )
    return refuse(403, "over-limit", "You've used December's machine minutes");
  if (path === "/codespaces") {
    if (body["ref"] === "gone")
      return refuse(422, "no-branch", "The repository has no branch gone");
    const key = String(body["key"]);
    const base = String(body["displayName"]);
    const count = Number(body["count"]);
    const made =
      pressed.get(key) ??
      Array.from({ length: count }, (_, i) => {
        const displayName = count === 1 ? base : `${base}-${String(i + 1)}`;
        return {
          ...body,
          save: null,
          displayName,
          name: `${displayName}-${"9".repeat(16)}`,
        };
      });
    pressed.set(key, made);
    return json(JSON.stringify(made), 201);
  }
  if (request.method === "PATCH")
    return Number(body["retentionMinutes"] ?? 43_200) < 1440 * 2 &&
      body["evenIfDue"] !== true
      ? refuse(
          409,
          "deletes-now",
          "It has been asleep longer than that, so it would be deleted now, with everything on its disk",
        )
      : json(JSON.stringify({ ...body, save: null }));
  const names = body["names"] as string[];
  return json(
    JSON.stringify(
      names.map((name) =>
        name.startsWith("gone-")
          ? { name, done: false, why: "not-found" }
          : { name, done: true, ...(limited && before && { asleep: true }) },
      ),
    ),
  );
}

/** An Account: POST /verify answers every session with the one fixture Verified (builder-1's, as the
 * agent); POST /sessions
 * opens a session for TOKEN and refuses any other. */
export class AccountDomain {
  readonly env: Env;
  /** The name the object is addressed by: a101 is ada's, a1 the acceptance org's. */
  readonly name: string;
  constructor(state: { id: { name?: string } }, env: Env) {
    this.env = env;
    this.name = state.id.name ?? "";
  }
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    // a106 doesn't answer (githost#787).
    if (this.name === "a106") return new Promise((r) => setTimeout(r, 60_000));
    // builder-1's Account verifies as the agent; every other, as ada.
    // a105 is met mid-deploy: lib's changeover answer (claims.ts `changeover`).
    if (request.method === "POST" && path === "/verify" && this.name === "a105")
      return new Response(
        JSON.stringify({
          type: "claims-invalid",
          message:
            "The seal's payload has a key this Worker doesn't know; retry shortly",
        }),
        {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "5" },
        },
      );
    if (request.method === "GET" && this.name === "a101") {
      const url = new URL(request.url);
      if (url.pathname === "/codespaces/use")
        return json(
          JSON.stringify(
            USE[url.searchParams.get("repo") ?? ""] ?? {
              may: true,
              setupUnasked: true,
            },
          ),
        );
      if (url.pathname === "/machines/limit")
        return json(JSON.stringify({ limit: limitOf(this.env.LIMIT) }));
      const answer = ownCodespaces(
        url,
        this.env.CODESPACES === "none",
        this.env.CODESPACES === "save-failed",
        this.env.LIMIT !== "none",
      );
      if (answer !== undefined) return answer;
    }
    if (path === "/codespaces/owner-stop")
      return request.headers.get("authorization") === "Bearer stop-claim"
        ? json(JSON.stringify({ state: "ShuttingDown", stateAt: Date.now() }))
        : json(JSON.stringify({ type: "claims-invalid", message: "" }), 401);
    if (this.name === "a101" && request.method !== "GET") {
      const answer = await codespacePress(
        request,
        path,
        this.env.LIMIT !== "none",
      );
      if (answer !== undefined) return answer;
    }
    // ada decides on her own secrets and the acceptance org's.
    if (request.method === "POST" && path === "/codespaces/claim")
      return json(
        JSON.stringify({
          token: "codespaces-claim",
          actor: {
            by: { kind: "user", id: 101, owner: null, chain: [] },
            through: null,
            login: null,
          },
        }),
      );
    if (request.method === "POST" && path === "/verify")
      return json(
        this.name === `a${2 ** 40 + 1}`
          ? request.headers.get("authorization") ===
            `Bearer ${this.env.RUN_SESSION}`
            ? this.env.VERIFIED_RUN
            : this.env.VERIFIED_AGENT
          : this.name === "a104"
            ? this.env.VERIFIED_LIMITED
            : request.headers.get("authorization") ===
                `Bearer ${this.env.TOKEN_SESSION}`
              ? this.env.VERIFIED_BY_TOKEN
              : this.env.VERIFIED,
      );
    // ledger-bot's goal, with its brief: a change must keep that brief, and a next goal has none.
    // Anything else, the sentence the test has refused, or any other agent's, is refused.
    if (path === "/goal" && this.name === `a${String(2 ** 40 + 5)}`) {
      if (request.method === "GET")
        return json(
          JSON.stringify({
            goal: {
              sentence: "The March ledger balances",
              body: "Both refunds count.",
              issue: null,
              state: "working",
              stateAt: 1,
              setBy: 2 ** 40 + 1,
              setAt: Date.UTC(2026, 11, 1),
              version: 2,
              claim: null,
              heard: { at: null },
            },
            // ada said not yet to its claim on this goal: the page says who, when and why.
            lastCall: {
              verdict: "not_yet",
              reason: "The refunds aren't in it yet.\nSee the March sheet.",
              evidence: [],
              overrules: null,
              seq: 3,
              by: 101,
              at: Date.UTC(2026, 11, 2),
              version: 2,
            },
            met: null,
            mayCall: true,
            // It wrote to ada, saying it can't go on without her answer (githost#653).
            rest: {
              as: "waiting",
              on: ["message"],
              at: Date.now() - 300_000,
              wakeAt: null,
              lookAt: null,
              personOnly: true,
              version: 2,
              what: [
                {
                  on: "message",
                  account: 101,
                  repoId: null,
                  thing: null,
                  asks: true,
                },
              ],
            },
          }),
        );
      const sent = (await request.json()) as {
        goal: { sentence: string; body: string; issue: unknown };
      };
      if (
        request.method === "PUT" &&
        sent.goal.sentence !== "Refused, as the test asks" &&
        (sent.goal.body === "Both refunds count." || sent.goal.body === "")
      )
        return json(
          JSON.stringify({
            goal: null,
            lastCall: null,
            met: null,
            mayCall: false,
          }),
        );
    }
    // A funding made from a budget it no longer has, as auth refuses it.
    if (request.method === "POST" && path === "/budget/fund") {
      const { was, key, amount } = (await request.json()) as {
        was?: number | null;
        key?: string;
        amount: number;
      };
      const state = {
        budget: 10_000_000,
        spent: 0,
        allotted: 0,
        exhaustedAt: null,
        unpriced: [],
      };
      // A key this page's test has sent before: the same funding again, or another under its name.
      if (key === "sent-before")
        return amount === 5_000_000
          ? json(JSON.stringify({ state, resumed: false, replayed: true }))
          : new Response(
              JSON.stringify({ type: "key-reused", message: "Reused" }),
              {
                status: 422,
                headers: { "content-type": "application/json" },
              },
            );
      // tern has no budget yet, which is what its form showed.
      if (was === null && this.name !== `a${String(TERN)}`)
        return new Response(
          JSON.stringify({
            type: "changed",
            message:
              "Its budget changed since you saw it (it's $5.00 now): nothing was added. Set it again from that",
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      return json(JSON.stringify({ state, resumed: false }));
    }
    if (request.method === "PUT" && path === "/goal")
      return new Response(JSON.stringify({ message: "Not yours to set" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    // An answer to builder-1's goal goes through, with a reason where it's Not yet, as auth requires; any other agent's is refused.
    if (request.method === "POST" && path === "/goal/calls") {
      const { reason, verdict } = (await request.json()) as {
        reason?: unknown;
        verdict?: unknown;
      };
      if (
        typeof reason !== "string" ||
        (reason.trim() === "" && verdict !== "done")
      )
        return new Response(JSON.stringify({ message: "reason: why" }), {
          status: 422,
          headers: { "content-type": "application/json" },
        });
      return this.name === `a${2 ** 40 + 1}`
        ? json(
            JSON.stringify({
              goal: null,
              lastCall: null,
              met: null,
              mayCall: false,
            }),
          )
        : new Response(JSON.stringify({ message: "Not yours to call" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
    }
    // builder-1 ran on ada's laptop, whose transcripts she sends to githost; her choice for builder-1
    // alone is kept here for the next read, as auth keeps it.
    if (this.name === `a${2 ** 40 + 1}` && path === "/machine-choices")
      return json(
        JSON.stringify({
          machines: [
            builderOnLaptop(),
            // One she has removed since: it isn't among her `GET /machines`.
            {
              ...builderOnLaptop(),
              machineId: "laptop-0000",
              name: "Ada's old laptop",
              choice: "githost",
            },
          ],
        }),
      );
    if (
      this.name === `a${2 ** 40 + 1}` &&
      request.method === "PUT" &&
      path === "/machine-choices/laptop-0001"
    ) {
      const body = record(await request.json());
      const answer = body["answer"];
      builderChoice =
        answer === "githost" || answer === "machine" ? answer : null;
      builderEarlier = answer === "githost" && body["earlier"] === true;
      builderPictures = answer === "githost" && body["pictures"] === true;
      builderSubagents = answer === "githost" && body["subagents"] === true;
      return json(JSON.stringify(builderOnLaptop()));
    }
    // Whether builder-1 starts agents, as ada reads it: on Sonnet 5.5 and Haiku 5.5, up to high effort
    // (githost#236); ledger-bot doesn't. Every other Account's isn't the mock's to answer.
    if (request.method === "GET" && path === "/starts") {
      const starts: Readonly<Record<string, Starts>> = {
        [`a${2 ** 40 + 1}`]: {
          mayStart: true,
          models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
          effort: "high",
        },
        [`a${2 ** 40 + 5}`]: { mayStart: false, models: null, effort: null },
      };
      const its = starts[this.name];
      if (its !== undefined) return json(JSON.stringify(its));
    }
    // builder-1's: its owner's limit, ada's.
    if (path === "/machines/limit" && this.name === `a${2 ** 40 + 1}`)
      return json(JSON.stringify({ limit: limitOf(this.env.LIMIT) }));
    // What builder-1 asks to run, and ada's answer: another to the same one is refused, as auth refuses it.
    if (this.name === `a${2 ** 40 + 1}` && path === "/questions")
      return json(JSON.stringify(askedNow(this.env.ASK)));
    const answering = /^\/questions\/([^/]+)\/answer$/.exec(path);
    if (answering !== null) {
      const body: unknown = await request.json();
      const sent: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "answer")
          : null;
      const pressed = sent === "yes" || sent === "reply" ? sent : "no";
      const q = askedNow(this.env.ASK).open.find((o) => o.id === answering[1]);
      if (pressed === "yes" && stops.has(2 ** 40 + 1))
        return json(
          JSON.stringify({
            type: "suspended",
            message: "The agent is suspended: unsuspend it first",
          }),
          409,
        );
      if (q === undefined || !q.can.includes(pressed))
        return json(
          JSON.stringify({ type: "answered", message: "answered already" }),
          409,
        );
      answer = { said: pressed, at: Date.now(), id: q.id };
      return json(JSON.stringify({ question: q, there: true }));
    }
    // tern's goal, which ada finished by merging the pull request it gave (githost#1038).
    if (
      request.method === "GET" &&
      path === "/goal" &&
      this.name === `a${String(TERN)}`
    )
      return json(
        JSON.stringify({
          goal: null,
          lastCall: {
            verdict: "done",
            reason: "Merged acceptance/atlas#12.",
            evidence: [{ kind: "pull_request", ref: "acceptance/atlas#12" }],
            overrules: null,
            pull: {
              what: "merged",
              repo: "acceptance/atlas",
              number: 12,
              at: Date.now() - 840_000,
            },
            seq: 3,
            by: 101,
            at: Date.now() - 840_000,
            version: 1,
          },
          met: { sentence: "The map's tiles are cached", issue: null },
          rest: null,
          mayCall: true,
        }),
      );
    // builder-1's goal, set by ada, with its brief, and x-sync's without; every other Account has none here.
    if (request.method === "GET" && path === "/goal")
      return this.name === `a${2 ** 40 + 1}`
        ? json(
            JSON.stringify({
              goal: {
                sentence: "Atlas's index loads in under a second",
                body: "Measure first.\nThen fix the slowest query.",
                issue: { repository: "ada/atlas", number: 3 },
                state:
                  this.env.ASK === "finished"
                    ? "says_done"
                    : told
                      ? "idle"
                      : "working",
                stateAt: told ? Date.now() - 180_000 : 1,
                setBy: 101,
                setAt: Date.UTC(2026, 11, 1),
                version: 1,
                claim: null,
                heard: { at: Date.now() - 120_000 },
              },
              lastCall: null,
              met: null,
              rest: null,
              mayCall: true,
            }),
          )
        : this.name === `a${String(2 ** 40 + 9)}`
          ? // x-sync's, read as by someone outside its chain: the brief withheld.
            json(
              JSON.stringify({
                goal: {
                  sentence: "Sync keeps up with every push",
                  body: null,
                  issue: null,
                  state: "working",
                  stateAt: 1,
                  setBy: 101,
                  setAt: Date.UTC(2026, 11, 1),
                  version: 1,
                  claim: null,
                },
                lastCall: null,
                met: null,
                mayCall: false,
              }),
            )
          : new Response("not in the mock", { status: 404 });
    // builder-1's goals so far, newest first.
    if (request.method === "GET" && path === "/goal/history") {
      if (this.name !== `a${2 ** 40 + 1}`)
        return new Response("not in the mock", { status: 404 });
      const on = (day: number): number => Date.UTC(2026, 10, day, 17);
      const set = (seq: number, day: number, sentence: string, body = "") => ({
        kind: "set",
        seq,
        at: on(day),
        by: 101,
        version: seq,
        goal: { sentence, body, issue: null },
      });
      return json(
        JSON.stringify({
          acts: [
            {
              ...set(8, 31, "Atlas's index loads in under a second"),
              goal: {
                sentence: "Atlas's index loads in under a second",
                body: "Measure first.\nThen fix the slowest query.",
                issue: { repository: "ada/atlas", number: 3 },
              },
            },
            set(7, 27, "Atlas's search answers while you type"),
            {
              kind: "call",
              seq: 6,
              at: on(26),
              by: 101,
              version: 1,
              verdict: "done",
              reason: "Every page prints on one sheet now.",
              evidence: [],
              overrules: null,
            },
            {
              kind: "claim",
              seq: 5,
              at: on(25),
              by: 2 ** 40 + 1,
              version: 1,
              evidence: [],
            },
            {
              kind: "call",
              seq: 4,
              at: on(24),
              by: 101,
              version: 1,
              verdict: "not_yet",
              reason: "The last page still spills over.",
              evidence: [],
              overrules: null,
            },
            {
              kind: "claim",
              seq: 3,
              at: on(24),
              by: 2 ** 40 + 1,
              version: 1,
              evidence: [],
            },
            set(
              2,
              20,
              "Atlas prints one region to a page",
              "Letter and A4 both.",
            ),
          ],
          next: null,
        }),
      );
    }
    // GET /page: each part as its own route answers it here, a refusal (403, 404) kept as that part's.
    if (request.method === "GET" && path === "/page") {
      const q = new URL(request.url).searchParams;
      const part = async (route: string): Promise<unknown> => {
        const r = await this.fetch(
          new Request(new URL(route, request.url), {
            headers: request.headers,
          }),
        );
        if (r.status === 403 || r.status === 404) return { refused: r.status };
        if (!r.ok) throw new Error(`page part ${route}: ${String(r.status)}`);
        const value: unknown = await r.json();
        return { value };
      };
      const [account, tree, starts, goal, sessions, budget, machines, tokens] =
        await Promise.all([
          part("/"),
          part("/tree"),
          part("/starts"),
          part("/goal"),
          part(`/session/list?limit=${q.get("sessions") ?? "10"}`),
          part(`/budget?limit=${q.get("ledger") ?? "1"}`).then((b) =>
            // ledger-bot's, from a midnight: the number the mock's team page opens with, one that retired included.
            this.name === `a${2 ** 40 + 5}` &&
            Number(q.get("spent_since") ?? "1") % 86_400_000 === 0 &&
            typeof b === "object" &&
            b !== null &&
            "value" in b &&
            typeof b.value === "object"
              ? {
                  value: {
                    ...b.value,
                    below: { microUsd: 185_200_000, since: null },
                  },
                }
              : b,
          ),
          part("/machine-choices"),
          q.get("tokens") === "1" ? part("/tokens") : Promise.resolve(null),
        ]);
      return json(
        JSON.stringify({
          account,
          tree,
          starts,
          goal,
          sessions,
          budget,
          machines,
          // builder-1's app runs on ada's laptop, and ledger-bot's stopped as it went to sleep in her codespace.
          apps: {
            value:
              this.name === `a${2 ** 40 + 1}` || this.name === `a${2 ** 40 + 5}`
                ? {
                    session: this.name === `a${2 ** 40 + 1}` ? "s2" : "s14",
                    running: this.name === `a${2 ** 40 + 1}`,
                    apps: [{ port: 5173, program: "node vite" }],
                    at: Date.now() - 600_000,
                  }
                : null,
          },
          tokens,
          // ada's agents, read by ada: all hers to steer, fund, revoke and restore; giving is an agent's.
          may: {
            goal: true,
            bio: true,
            start: true,
            wake: true,
            stop: true,
            fund: true,
            give: false,
            revoke: true,
            restore: true,
            revokeAsAdmin: false,
            startAsAdmin: false,
            restoreAsAdmin: false,
            retire: true,
            adopt: true,
            manages: true,
            startSwitch: true,
          },
        }),
      );
    }
    const runners = await runnerRoutes(this, request.method, path, request);
    if (runners !== undefined) return runners;
    // An administrator signs a person out everywhere (auth's DELETE /credentials).
    if (request.method === "DELETE" && path === "/credentials")
      return json(JSON.stringify({ ended: 2 }));
    const tokens = await tokenRoutes(this, request.method, path, request);
    if (tokens !== undefined) return tokens;
    const agents = await agentRoutes(this, request.method, path, request);
    if (agents !== undefined) return agents;
    const sessions = await sessionRoutes(this, request.method, path, request);
    if (sessions !== undefined) return sessions;
    const plan = planRoutes(this, request.method, path);
    if (plan !== undefined) return plan;
    if (request.method === "GET" && path === "/")
      return json(
        this.name === "a1"
          ? JSON.stringify(ORG)
          : this.name in PUBLIC
            ? JSON.stringify(PUBLIC[this.name])
            : this.env.ACCOUNT,
      );
    if (request.method === "PATCH" && path === "/") {
      // auth's bounds on a profile change (account.ts MAX_BIO), refused as auth refuses them.
      const change = (await request.json()) as { name?: string; bio?: string };
      if (change.bio !== undefined && change.bio.length > 160)
        return new Response(
          JSON.stringify({
            type: "invalid",
            message: "bio: a string of at most 160",
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      return json(
        JSON.stringify({ ...JSON.parse(this.env.ACCOUNT), ...change }),
      );
    }
    if (request.method === "GET" && path === "/web-sessions")
      return json(
        JSON.stringify(
          new URL(request.url).searchParams.has("by")
            ? { ...BROWSERS, opened: OPENED_BY }
            : BROWSERS,
        ),
      );
    if (request.method === "DELETE" && path.startsWith("/web-sessions/"))
      return path.endsWith("/laptop")
        ? new Response(null, { status: 204 })
        : refused(404, "not-signed-in", "That browser isn't signed in");
    if (request.method === "POST" && path === "/sessions")
      return request.headers.get("authorization") === `Bearer ${this.env.TOKEN}`
        ? json(this.env.OPENED)
        : new Response(
            JSON.stringify({
              type: "bad_credentials",
              message: "Bad credentials",
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
    return new Response("not in the mock", { status: 404 });
  }
}

/** The browsers ada is signed in on: her phone, a laptop, one from before githost kept which, and a token's. */
const BROWSERS = {
  signedIn: [
    {
      id: "before",
      current: false,
      agent: null,
      near: null,
      signedInAt: 1_780_000_000_000,
      lastUsedAt: 1_780_000_000_000,
      expiresAt: 1_900_000_000_000,
      provider: null,
      link: false,
      openedBy: null,
    },
    {
      id: "laptop",
      current: false,
      agent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      near: "Lisbon, PT",
      signedInAt: 1_781_000_000_000,
      lastUsedAt: 1_781_100_000_000,
      expiresAt: 1_900_000_000_000,
      provider: "github",
      link: true,
      openedBy: null,
    },
    {
      id: "phone",
      current: true,
      agent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      near: "Portland, US",
      signedInAt: 1_780_500_000_000,
      lastUsedAt: 1_780_500_000_000,
      expiresAt: 1_900_000_000_000,
      provider: "github",
      link: false,
      openedBy: null,
    },
  ],
  opened: {
    by: null,
    tokens: [
      {
        id: "7e1c0c5e-4c1b-4f0e-9c56-2f6f6f0a1b2c",
        name: "deploy <script>",
        browsers: 200,
        more: true,
        lastUsedAt: 1_781_000_000_000,
        current: false,
      },
    ],
    next: null,
  },
};

/** One of ada's tokens, and a browser it opened. */
const OPENED_BY = {
  by: { id: "7e1c0c5e-4c1b-4f0e-9c56-2f6f6f0a1b2c", name: "deploy <script>" },
  browsers: [
    {
      id: "script",
      current: false,
      agent: "curl/8.7.1",
      near: null,
      signedInAt: 1_781_000_000_000,
      lastUsedAt: 1_781_000_000_000,
      expiresAt: 1_900_000_000_000,
      provider: null,
      link: false,
      openedBy: {
        id: "7e1c0c5e-4c1b-4f0e-9c56-2f6f6f0a1b2c",
        name: "deploy <script>",
      },
    },
  ],
  next: null,
};

/**
 * Plans and billing, as auth's plan routes answer them: ada (a101) on Free with no subscription,
 * the acceptance org (a1) on Team, subscribed; a checkout for one already subscribed is a 409.
 * Stripe's URLs are stand-ins.
 */
function planRoutes(
  at: { name: string },
  method: string,
  path: string,
): Response | undefined {
  if (at.name !== "a101" && at.name !== "a1") return undefined;
  const org = at.name === "a1";
  const plans = [
    {
      name: "free",
      label: "Free",
      price: "Free",
      description: null,
      limits: {
        ciMinutes: 2000,
        storage: 1e9,
        repositories: null,
        agents: null,
      },
      purchasable: false,
    },
    {
      name: "team",
      label: "Team",
      price: "$10 a month",
      description: "For a team",
      limits: {
        ciMinutes: 10000,
        storage: 5e10,
        repositories: null,
        agents: null,
      },
      purchasable: true,
    },
  ];
  if (method === "GET" && path === "/plan/usage") {
    const start = Date.UTC(2026, 11, 1);
    return json(
      JSON.stringify({
        accountId: org ? 1 : 101,
        plan: org
          ? {
              name: "team",
              label: "Team",
              description: "For a team",
              price: "$10 a month",
            }
          : { name: "free", label: "Free", description: null, price: "Free" },
        period: "2026-12",
        periodStart: start,
        periodEnd: Date.UTC(2027, 0, 1),
        ciMinutes: { used: 1700, included: 2000, refusedAt: 2200 },
        storage: { bytes: 120e6, included: 1e9, refusedAt: 1.1e9 },
        repositories: { count: 3, included: org ? null : 10 },
        agents: { count: org ? 1 : 2, included: null },
        warnings: [
          {
            code: "ci_minutes_warning",
            level: 80,
            planLabel: org ? "Team" : "Free",
            used: 1700,
            included: 2000,
            refusedAt: 2200,
            message: "CI minutes are at 85% of what the plan includes.",
          },
        ],
        engineMinutes: null,
        assignment: null,
      }),
    );
  }
  if (method === "GET" && path === "/billing")
    return json(
      JSON.stringify({
        plan: org ? "team" : "free",
        plans,
        hasCustomer: org,
        subscription: org
          ? {
              status: "active",
              plan: "team",
              cancelAtPeriodEnd: false,
              // Stripe's, and so auth's, in seconds.
              currentPeriodEnd: Date.UTC(2027, 0, 1) / 1000,
            }
          : null,
        paymentFailedAt: null,
      }),
    );
  if (method === "POST" && path === "/billing/checkout")
    return org
      ? new Response(
          JSON.stringify({ type: "conflict", message: "already subscribed" }),
          { status: 409, headers: { "content-type": "application/json" } },
        )
      : json(JSON.stringify({ url: "https://checkout.stripe.test/c/1" }));
  if (method === "POST" && path === "/billing/portal")
    return org
      ? json(JSON.stringify({ url: "https://billing.stripe.test/p/1" }))
      : new Response(
          JSON.stringify({
            type: "conflict",
            message: "no billing account yet: subscribe first",
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
  return undefined;
}

/** ada's choice for builder-1 alone on her laptop; null follows the laptop's answer. */
let builderChoice: "githost" | "machine" | null = null;
let builderEarlier = false;
let builderPictures = false;
let builderSubagents = false;
/** Whether the wrong words were just typed for the computer that answered a code. */
let joinEnded = false;
const builderOnLaptop = () => ({
  machineId: "laptop-0001",
  name: "Ada's laptop",
  transcripts: builderChoice ?? "githost",
  choice: builderChoice,
  earlier: builderEarlier,
  pictures: builderPictures,
  subagents: builderSubagents,
});

/** A JSON value as an object's fields; anything else, none. */
function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? { ...v } : {};
}

/** A runner answer, as auth's runner routes give it, on a101 (r1) and a1 (r2). */
async function runnerRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  if (at.name !== "a101" && at.name !== "a1") return undefined;
  // ada's laptop, which hasn't been asked about yet; her answer is echoed back.
  const laptop = {
    machineId: "laptop-0001",
    name: "Ada's laptop",
    callsItself: null,
    answer: "unasked",
    earlier: false,
    pictures: false,
    subagents: false,
    askedAt: 1,
    answeredAt: null,
    // builder-1 was the last there.
    used: [
      {
        agentId: 2 ** 40 + 1,
        at: Date.now() - 21 * 24 * 60 * 60_000,
      },
    ],
    usedAll: true,
  };
  // One she said yes for before the question named pictures (githost#764), and one before it named
  // subagents (githost#612).
  const desktop = {
    machineId: "desktop-0001",
    name: "Ada's desktop",
    callsItself: null,
    answer: "githost",
    earlier: true,
    pictures: false,
    subagents: false,
    askedAt: 1,
    answeredAt: 2,
    used: [],
    usedAll: false,
  };
  const studio = {
    ...desktop,
    // old-bot, revoked since, was the only one there.
    used: [{ agentId: 2 ** 40 + 3, at: Date.now() - 60 * 60_000 }],
    usedAll: true,
    machineId: "studio-0001",
    name: "Ada's studio",
    callsItself: null,
    pictures: true,
  };
  // The same, and never answered for.
  const attic = {
    ...studio,
    machineId: "attic-0001",
    name: "Ada's attic",
    callsItself: null,
    answer: "unasked",
    answeredAt: null,
  };
  if (at.name === "a101" && method === "GET" && path === "/machines")
    return json(JSON.stringify({ machines: [laptop, desktop, studio, attic] }));
  if (
    at.name === "a101" &&
    method === "DELETE" &&
    path === "/machines/laptop-0001"
  )
    return new Response(null, { status: 204 });
  if (
    at.name === "a101" &&
    method === "PUT" &&
    path === "/machines/laptop-0001"
  )
    return json(
      JSON.stringify({
        ...laptop,
        ...record(await request.json()),
        answeredAt: Date.now(),
      }),
    );
  const mine = {
    callsItself: null,
    ...record(JSON.parse(at.env.RUNNER)),
    // What repo's stand-in says is installed there: older than review-serve's newest.
    version: "0.2.0",
    ...(at.name === "a1"
      ? {
          id: "r2",
          name: "rack",
          // Its key turned up in a push: the page says so, and how to end it.
          keyFound: {
            at: Date.now() - 3_600_000,
            where: "in a push by scout to acme/atlas",
            kept: false,
          },
        }
      : {}),
  };
  // ada's claude.ai sign-in, held by builder-1 for Remote Control: its page says so, with Revoke.
  if (method === "GET" && path === "/claude-login" && at.name === "a101")
    return json(
      JSON.stringify({
        kept: true,
        holder: { agentId: 2 ** 40 + 1, until: Date.now() + 5 * 60_000 },
      }),
    );
  // A start in each state its page has before the lead is there, by its id's one digit repeated: 1 nothing made
  // yet, 2 its repository made, 3 stopped on its files, 4 stopped on the lead's name. Its files in a pull request
  // (mock/repo.ts has them): 5 waiting and can't be merged yet, 6 merged a moment ago, 7 closed, 8 theirs to merge.
  // 9 is under way in acceptance/atlas, led by builder-1, and a (10) is led there by plover, whose session ended.
  const start = /^\/proposals\/([1-9a])\1{31}$/.exec(path);
  if (method === "GET" && start !== null) {
    const which = parseInt(start[1] ?? "", 16);
    const had = which === 3 || which > 4;
    const pull = { 5: 3, 6: 1, 7: 3, 8: 77 }[which];
    const why =
      which === 3
        ? "The files couldn't be added to ada/field-guide: You can't write to roles/ there."
        : which === 7
          ? "ada/field-guide#3 was closed by hubot without being merged, so nothing was started."
          : "There's an agent named ada/lead already. Give this one another name.";
    return json(
      JSON.stringify({
        id: path.split("/")[2],
        words:
          "I want a field guide to our valley's birds.\nMy walking group is mostly over seventy, so large type.",
        understood: null,
        repository: null,
        lead: null,
        budget: null,
        client: null,
        version: 2,
        createdAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
        plan: {
          words:
            "I want a field guide to our valley's birds.\nMy walking group is mostly over seventy, so large type.",
          understood: null,
          repository: {
            ownerId: 101,
            owner: which > 8 ? "acceptance" : "ada",
            name: which > 8 ? "atlas" : had ? "field-guide" : "valley-birds",
            visibility: "private",
            repoId: had ? 7 : null,
          },
          files: [
            "AGENTS.md",
            "roles/program-lead.md",
            "roles/worker.md",
            "roles/project-lead.md",
          ],
          lead: which === 9 ? "builder-1" : which === 10 ? "plover" : "lead",
          budget: 20_000_000,
          place: { place: "githost", runner: null },
        },
        pressedAt: Date.now(),
        made:
          which > 8
            ? {
                repoId: 7,
                commit: "none",
                issue: 1,
                agentId: which === 9 ? 2 ** 40 + 1 : PLOVER,
                sessionId: "s2",
              }
            : pull !== undefined
              ? { repoId: 7, byPull: true, pull }
              : which === 2 || which === 4
                ? { repoId: 8, commit: "none" }
                : {},
        stopped:
          which === 3 || which === 4 || which === 7
            ? {
                at: which === 3 ? "files" : which === 4 ? "lead" : "closed",
                why,
              }
            : null,
        doneAt: null,
        state:
          which === 3 || which === 4 || which === 7 ? "stopped" : "starting",
      }),
    );
  }
  // Given up, but the first: its steps are going.
  if (method === "DELETE" && /^\/proposals\/[0-9a-f]{32}$/.test(path))
    return path.endsWith("1")
      ? json(
          JSON.stringify({
            type: "proposal-pressed",
            message: "This one is being started now, so it can't be given up",
          }),
          409,
        )
      : json("{}");
  // A start pressed: kept, with its steps still to run.
  if (method === "PUT" && /^\/proposals\/[0-9a-f]{32}\/plan$/.test(path)) {
    const sent: unknown = await request.json();
    const plan: unknown =
      typeof sent === "object" && sent !== null && "plan" in sent
        ? sent.plan
        : null;
    return json(
      JSON.stringify({
        ...(typeof plan === "object" ? plan : {}),
        id: path.split("/")[2],
        client: null,
        version: 1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
        plan,
        pressedAt: Date.now(),
        made: {},
        stopped: null,
        doneAt: null,
        state: "starting",
      }),
    );
  }
  // Runners asks whether this instance runs containers, and the start form whether the agent could run in
  // one: it does, and no Claude credential is kept.
  if (method === "GET" && path === "/claude")
    return json(
      JSON.stringify({ containers: true, credential: { state: "none" } }),
    );
  // Where an agent runs: nobody chose, until a form does (its answer isn't kept here), so on ada's computer,
  // where its sessions ran.
  if (method === "GET" && path.startsWith("/places/"))
    return json(
      JSON.stringify({
        chosen: null,
        holds: null,
        next: { place: "computer", runner: null },
      }),
    );
  if (method === "PUT" && path.startsWith("/places/")) {
    const choice: unknown = await request.json();
    return json(
      JSON.stringify({ chosen: choice, holds: choice, next: choice }),
    );
  }
  // ada's old laptop took itself off two hours ago (githost-runner leave).
  if (method === "GET" && path === "/runners")
    return json(
      JSON.stringify({
        // ada's laptop is on, and her studio is off: its person stopped githost-runner there.
        runners:
          at.name === "a101"
            ? [
                { ...mine, online: true },
                { ...mine, id: "r3", name: "studio", online: false },
              ]
            : [mine],
        removed:
          at.name === "a101"
            ? [
                {
                  ...mine,
                  id: "r9",
                  name: "old laptop",
                  revokedAt: Date.now() - 2 * 3_600_000,
                  revokedBy: "self",
                },
              ]
            : [],
        // A person's own codespaces (program#474): ada's, where ledger-bot works.
        codespaces:
          at.name === "a101"
            ? [
                {
                  id: "cs1",
                  name: "harbor-2222222222222222",
                  displayName: "harbor",
                  capacity: 3,
                  live: 1,
                  standingBy: true,
                  state: "Available",
                  signedIn: true,
                },
              ]
            : [],
        // How a start in any of them stands: theirs has room where ada has one.
        inCodespaces:
          at.name === "a101"
            ? {
                state: "ready",
                wakes: false,
                at: {
                  id: "cs1",
                  name: "harbor-2222222222222222",
                  displayName: "harbor",
                },
              }
            : { state: "none" },
      }),
    );
  // A code to add a computer, and the one computer that answered it, ready for the page's yes.
  const joinId = `${at.name.slice(1)}-${"0".repeat(31)}1`;
  if (method === "POST" && path === "/joins")
    return json(
      JSON.stringify({
        id: joinId,
        code: "7QK2-M4XD-9TWH",
        expiresAt: Date.now() + 900_000,
      }),
      201,
    );
  const joinView = (state: string, givenName: unknown = null) =>
    JSON.stringify({
      id: joinId,
      givenName,
      state,
      expiresAt: Date.now() + 600_000,
      computer: {
        name: "Sam's MacBook",
        system: "macOS 26.1 (arm64)",
        ip: "192.0.2.1",
        place: "Lisbon, PT",
        words: ["apple", "river", "stone"],
        answeredAt: Date.now() - 60_000,
      },
      runnerId: state === "adding" ? "r9" : null,
      others: 0,
      refusedBy: null,
    });
  if (method === "GET" && path === `/joins/${joinId}`)
    return json(joinView(joinEnded ? "refused" : "ready"));
  if (method === "POST" && path === `/joins/${joinId}/add`) {
    const b = record(await request.json());
    // Auth ends the code for a wrong word on a token. Here the right ones still work after, for the next test.
    joinEnded = b.words !== "apple river stone";
    if (b.name === "rack")
      return json(
        JSON.stringify({
          type: "invalid",
          message:
            "There's already a computer called rack. Choose another name.",
        }),
        422,
      );
    return !joinEnded
      ? json(joinView("adding", b.name === "Studio" ? "Studio" : null))
      : json(JSON.stringify({ type: "not-found", message: "Not Found" }), 404);
  }
  if (method === "POST" && path === `/joins/${joinId}/refuse`)
    return new Response(null, { status: 204 });
  if (path.startsWith("/joins/"))
    return json(
      JSON.stringify({ type: "not-found", message: "Not Found" }),
      404,
    );
  if (path === `/runners/${mine.id}`) {
    if (method === "GET") return json(JSON.stringify(mine));
    if (method === "PATCH") {
      const { name } = record(await request.json());
      return name === "rack"
        ? json(
            JSON.stringify({
              type: "invalid",
              message:
                "There's already a computer called rack. Choose another name.",
            }),
            422,
          )
        : json(JSON.stringify({ ...mine, name, callsItself: mine.name }));
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
  }
  if (method === "POST" && path === `/runners/${mine.id}/update`)
    return new Response(null, { status: 204 });
  if (method === "PUT" && path === `/runners/${mine.id}/capacity`) {
    const b = record(await request.json());
    return json(JSON.stringify({ ...mine, capacity: b.capacity }));
  }
  // builder-1 may start agents on either; r2 is someone else's machine, so ada can't add to it.
  const allowed = `/runners/${mine.id}/allowed`;
  if (path === allowed || path.startsWith(allowed + "/"))
    return json(
      JSON.stringify({
        createdBy: at.name === "a101" ? 101 : 102,
        allowed:
          method === "DELETE"
            ? []
            : [
                {
                  allowedId: 2 ** 40 + 1,
                  addedBy: 101,
                  addedAt: Date.UTC(2026, 11, 10),
                },
              ],
        // On the rack, scout came on builder-1's right, and builder-1 is there itself on its adder's.
        on:
          at.name === "a101"
            ? []
            : [
                { agentId: 2 ** 40 + 1, letIn: 102 },
                { agentId: 2 ** 40 + 2, letIn: 2 ** 40 + 1 },
              ],
      }),
    );
  if (path.startsWith("/runners/"))
    return new Response(
      JSON.stringify({ type: "not-found", message: "No such runner" }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  return undefined;
}

/**
 * A tokens answer, as auth's credential routes give it: ada's own (a101), or her agent
 * builder-1's (she's its person owner); any other account's answer 403, as auth refuses them.
 */
async function tokenRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  if (path !== "/tokens" && !path.startsWith("/tokens/")) return undefined;
  // Her agents whose tokens end soon, and carrying on the ones she picks; or one, at its own Account.
  if (path === "/tokens/ending" && at.name === "a101") {
    if (method === "GET")
      return json(
        JSON.stringify({ agents: endingAt(Date.now()), more: false }),
      );
    const b = record(await request.json());
    return Array.isArray(b.agents) &&
      b.agents.length > 0 &&
      Number(b.expiresAt) > Date.now()
      ? new Response(null, { status: 202 })
      : refused(422, "invalid", "Expected agents and a later end");
  }
  if (method === "PUT" && path === "/tokens/end")
    return json(JSON.stringify(await request.json()));
  // builder-1 signed in as its run does, by its session: auth keeps its own tokens from it.
  if ([...request.headers.values()].some((v) => v.includes("v2.seal.run")))
    return refused(
      403,
      "forbidden",
      "A session's token makes no lasting change to the account or its tokens",
    );
  const fixture = record(JSON.parse(at.env.TOKENS));
  const list = record(record(fixture.lists)[at.name]);
  if (Object.keys(list).length === 0)
    return refused(403, "forbidden", "Not allowed");
  if (method === "GET" && path === "/tokens") return json(JSON.stringify(list));
  if (method === "POST" && path === "/tokens") {
    const b = record(await request.json());
    const created = record(fixture.created);
    return new Response(
      JSON.stringify({
        token: "ghp_tokenonce",
        view: { ...record(created.view), ...b, tokenId: "t9" },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  // A person's full-access token: only on their session's own text, never a seal or a token.
  if (method === "POST" && path === "/tokens/full") {
    if (request.headers.get("authorization") !== `Bearer ${at.env.SESSION}`)
      return refused(403, "forbidden", "Not a signed-in session");
    const b = record(await request.json());
    return new Response(
      JSON.stringify({
        token: "ghp_fullonce",
        view: {
          ...record(record(fixture.created).view),
          name: b.name,
          full: true,
          tokenId: "t10",
        },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  // The agents "enroll" made: scout (the org's), and old-bot, revoked since. The others', none.
  if (method === "GET" && /^\/tokens\/[^/]+\/agents$/.test(path))
    return json(
      JSON.stringify({
        agents: path.startsWith("/tokens/t3/")
          ? [2, 3].map((n) => ({
              agentId: 2 ** 40 + n,
              at: Date.UTC(2026, 11, 2),
            }))
          : [],
        next: null,
      }),
    );
  // A change answers the token as changed. With no new name, its name says which fields were sent,
  // so a test sees that the page sends only what changed. A later end is auth's 422.
  if (method === "PATCH" && /^\/tokens\/[^/]+$/.test(path)) {
    const tokenId = path.slice("/tokens/".length);
    const rows: unknown[] = Array.isArray(list.tokens) ? list.tokens : [];
    const was = rows.map(record).find((t) => t.tokenId === tokenId);
    if (was === undefined) return refused(404, "not-found", "No such token");
    const b = record(await request.json());
    if (
      typeof b.expiresAt === "number" &&
      typeof was.expiresAt === "number" &&
      b.expiresAt > was.expiresAt
    )
      return refused(422, "invalid", "A later end comes by renewing it");
    return json(
      JSON.stringify({
        ...was,
        ...b,
        name:
          typeof b.name === "string"
            ? b.name
            : `sent ${Object.keys(b).join(" ")}`,
      }),
    );
  }
  if (method === "POST" && /^\/tokens\/[^/]+\/rotate$/.test(path)) {
    const b = record(await request.json());
    const expires = record(b.expires);
    return new Response(
      JSON.stringify({
        token: "ghp_renewedonce",
        view: {
          ...record(record(fixture.created).view),
          name: `renewed ${String(expires.kind)}`,
          tokenId: "t11",
          // Given in a browser a token opened that ends in five days, so this does too.
          createdAt: Date.now(),
          expiresAt: Date.now() + 5 * 86_400_000,
        },
        ended: { tokenId: path.split("/")[2], sessions: 0 },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  }
  if (method === "DELETE" && path.startsWith("/tokens/"))
    return new Response(null, { status: 204 });
  return undefined;
}

/** A JSON error answer, as auth gives one. */
const refused = (status: number, type: string, message: string): Response =>
  new Response(JSON.stringify({ type, message }), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * An agents answer, as auth's agents routes give it: the owner's, or an agent's own. The caller is
 * always ada (101), and auth's checks hold: an owner's list and create only for the Account itself
 * or an owner of the org (ada owns the acceptance org, a1), revoke and restore only for the agent's
 * person owner or an owner of its org owner; any other owner answers 403.
 */
async function agentRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  const fixture = record(JSON.parse(at.env.AGENTS));
  const owners = record(fixture.owners);
  const created = record(fixture.created);
  const page = record(owners[at.name]);
  const rows: unknown[] = Array.isArray(page.agents) ? page.agents : [];
  const keys = rows.map((r) => record(record(r).key));
  const token = (accountId: unknown) => ({
    token: "ghp_shownonce",
    // auth's first token takes the default lifetime (credential DEFAULT_TOKEN_MS, 90 days).
    view: {
      ...record(record(created.token).view),
      accountId,
      expiresAt: Date.now() + 90 * 86_400_000,
    },
  });
  const forbidden = () => refused(403, "forbidden", "Forbidden");
  if (Object.keys(page).length > 0) {
    // ada's own (the Account itself), or the acceptance org's, which she owns.
    if (path === "/agents" || path.startsWith("/agents/"))
      if (at.name !== "a101" && at.name !== "a1") return forbidden();
    // The tree (?tree=1), or below one agent (?under=): a cursor it didn't give is 400.
    const asked = new URL(request.url).searchParams;
    if (method === "GET" && path === "/agents" && asked.has("tree"))
      return asked.get("after") !== null
        ? refused(400, "invalid", "after: not a cursor")
        : json(
            JSON.stringify(
              record(fixture.trees)[
                asked.has("under")
                  ? `${at.name}:${asked.get("under") ?? ""}`
                  : at.name
              ] ?? { agents: [], next: null },
            ),
          );
    // Of one state, with how many there are of each; by a part of the name, those of both.
    const revoked = (r: unknown) => record(record(r).key).revoked === true;
    const state = asked.get("state");
    if (method === "GET" && path === "/agents" && state !== null) {
      const agents = rows.filter((r) => revoked(r) === (state === "revoked"));
      return Response.json({
        agents,
        next: null,
        total: agents.length,
        counts: {
          active: rows.filter((r) => !revoked(r)).length,
          revoked: rows.filter(revoked).length,
        },
      });
    }
    if (method === "GET" && path === "/tree/named") {
      // An account whose object can't answer it yet.
      if (asked.get("part") === "unanswered")
        return refused(404, "not-found", "Not Found");
      const agents = rows.filter((r) =>
        String(record(record(r).key).name).includes(asked.get("part") ?? ""),
      );
      return Response.json({ agents, total: agents.length, within: null });
    }
    if (method === "GET" && path === "/agents")
      return json(JSON.stringify(page));
    if (method === "POST" && path === "/agents") {
      const b = record(await request.json());
      const name = typeof b.name === "string" ? b.name : "";
      if (name === "taken")
        return refused(422, "already_exists", `${name} already exists`);
      // Refused with the role it was to have, so a test reads what the form asked for.
      if (name === "says-role") {
        const given = record(b.given);
        return refused(
          422,
          "invalid",
          `asked for ${String(given.role)} in ${JSON.stringify(given.repos)}`,
        );
      }
      const first = keys[0]?.login;
      const owner = typeof first === "string" ? first.split("/")[0] : "";
      const agent: Record<string, unknown> = {
        ...record(created.agent),
        ownerId: Number(at.name.slice(1)),
        name,
        login: `${owner}/${name}`,
      };
      return new Response(
        // As auth answers (githost#648): every repository named was given.
        JSON.stringify({
          agent,
          token: token(agent.accountId),
          chain: [],
          notGiven: [],
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (method === "GET" && path.startsWith("/agents/")) {
      const name = decodeURIComponent(path.slice("/agents/".length));
      const key = keys.find((k) => k.name === name);
      return key === undefined
        ? refused(404, "not-found", "Not Found")
        : json(JSON.stringify(key));
    }
  }
  // An agent's own Account (a<id>, id ≥ 2^40): revoke, and restore with a new token.
  const id = Number(at.name.slice(1));
  // grace's, revoked by an administrator: it leaves quarry, which she owns alone, with no owner.
  if (id === 102 && method === "POST" && path === "/revoke")
    return json(
      JSON.stringify({
        accountId: 102,
        revokedAt: Date.now(),
        withoutOwner: {
          organizations: [{ id: 122, login: "quarry" }],
          more: false,
          complete: true,
        },
      }),
    );
  if (id < 2 ** 40) return undefined;
  const all = Object.values(owners).flatMap((p) => {
    const list: unknown = record(p).agents;
    return Array.isArray(list) ? list.map((r) => record(record(r).key)) : [];
  });
  const key = all.find((k) => k.accountId === id);
  if (key === undefined) return undefined;
  if (key.ownerId !== 101 && key.ownerId !== 1) return forbidden();
  if (method === "POST" && path === "/revoke")
    return json(JSON.stringify({ accountId: id, revokedAt: Date.now() }));
  if (method === "POST" && path === "/retire")
    return Response.json({ already: false }, { status: 202 });
  if (method === "POST" && path === "/restore")
    return json(
      JSON.stringify({ agent: { ...key, revoked: false }, token: token(id) }),
    );
  return undefined;
}

/** Others' accounts as anyone reads them (auth's public view): grace, hopper, and ada's agents. */
const view = (
  accountId: number,
  login: string,
  type: "User" | "Bot",
  name: string,
  more: { ownerId?: number; revokedAt?: number } = {},
) => ({
  accountId,
  login,
  type,
  name,
  bio:
    type === "User"
      ? "Compilers, mostly."
      : login === "ada/ledger-bot"
        ? "Keeps the books balanced."
        : "",
  // As the directory has them: people since January 5, agents since November 3.
  createdAt: type === "User" ? Date.UTC(2026, 0, 5) : Date.UTC(2026, 10, 3),
  retiredAt: null,
  ownerId: more.ownerId ?? null,
  revokedAt: more.revokedAt ?? null,
  siteAdmin: false,
});
const PUBLIC: Record<string, ReturnType<typeof view>> = {
  a102: view(102, "grace", "User", "Grace"),
  // hopper has no public repository (only her private diary) and no display name.
  a103: view(103, "hopper", "User", ""),
  [`a${String(2 ** 40 + 1)}`]: view(
    2 ** 40 + 1,
    "ada/builder-1",
    "Bot",
    "Builder",
    {
      ownerId: 101,
    },
  ),
  [`a${String(2 ** 40 + 2)}`]: view(
    2 ** 40 + 2,
    "acceptance/scout",
    "Bot",
    "scout",
    {
      ownerId: 1,
    },
  ),
  [`a${String(2 ** 40 + 3)}`]: view(
    2 ** 40 + 3,
    "ada/old-bot",
    "Bot",
    "old-bot",
    {
      ownerId: 101,
      revokedAt: Date.UTC(2026, 10, 20),
    },
  ),
  [`a${String(2 ** 40 + 5)}`]: view(
    2 ** 40 + 5,
    "ada/ledger-bot",
    "Bot",
    "ledger-bot",
    {
      ownerId: 101,
    },
  ),
  [`a${String(2 ** 40 + 9)}`]: view(
    2 ** 40 + 9,
    "ada/x-sync",
    "Bot",
    "x-sync",
    {
      ownerId: 101,
    },
  ),
  [`a${String(TERN)}`]: view(TERN, "ada/tern", "Bot", "tern", { ownerId: 101 }),
  [`a${String(PLOVER)}`]: view(PLOVER, "ada/plover", "Bot", "plover", {
    ownerId: 101,
  }),
  [`a${String(TIDY)}`]: view(TIDY, "acceptance/tidy", "Bot", "tidy", {
    ownerId: 1,
  }),
  // Retired: auth still answers its reads (its tree says who retired it).
  [`a${String(OLD_SCRIBE)}`]: view(
    OLD_SCRIBE,
    "ada/old-scribe",
    "Bot",
    "old-scribe",
    {
      ownerId: 101,
    },
  ),
};

/**
 * ada's agents whose tokens end soon, as auth's GET /tokens/ending lists them: one that ended
 * yesterday; then, in three days, one made with a token since revoked, one given its token with another owner's, one never used, two that start
 * ticked, and one whose organization she doesn't own. Made at each call: a Worker has no clock before.
 */
const endingAt = (now: number) => {
  const one = (agentId: number, login: string) => ({
    agentId,
    login,
    endsAt: now + 3 * 86_400_000,
    madeAt: Date.UTC(2026, 11, 1),
    usedAt: now - 3_600_000,
    until: null,
    refused: null,
    madeWith: null,
    givenWith: null,
  });
  return [
    { ...one(2 ** 40 + 9, "ada/x-sync"), endsAt: now - 86_400_000 },
    { ...one(2 ** 40 + 11, "ada/y-sync"), madeWith: "revoked" },
    { ...one(2 ** 40 + 14, "acceptance/relay"), givenWith: "revoked" },
    { ...one(2 ** 40 + 12, "ada/z-sync"), usedAt: null },
    one(2 ** 40 + 2, "acceptance/scout"),
    one(2 ** 40 + 1, "ada/builder-1"),
    one(2 ** 40 + 13, "elsewhere/bot"),
    // More that start ticked than show before the rest fold away.
    ...[1, 2, 3, 4, 5].map((n) =>
      one(2 ** 40 + 20 + n, "ada/worker-" + String(n)),
    ),
  ];
};

/** The acceptance org's profile, as anyone reads it (auth's public view). */
const ORG = {
  accountId: 1,
  login: "acceptance",
  type: "Organization",
  name: "Acceptance",
  bio: "Where the acceptance tests live.",
  createdAt: Date.UTC(2026, 10, 1),
  retiredAt: null,
  ownerId: null,
  revokedAt: null,
};

/** An OAuth request as auth reads it back for /connect: `?req=expired` is gone (410). */
const OAUTH_REQUEST = {
  clientId: "https://app.example/oauth/client.json",
  clientName: "<b>Notes</b> app",
  redirectUri: "https://app.example/callback",
  scopes: ["mcp"],
  resource: "http://127.0.0.1/mcp",
};

/** The one connection the person has: c1, ended by DELETE. */
const CONNECTION = {
  id: "c1",
  clientId: "https://app.example/oauth/client.json",
  clientName: "Notes app",
  redirectUri: "https://app.example/callback",
  scopes: ["mcp"],
  createdAt: Date.UTC(2026, 11, 1),
  lastUsedAt: null,
  endsAt: Date.UTC(2026, 11, 31),
};

/** ada's one linked identity, and the instance's sign-in settings (no invites yet). */
const LINKED: Service.Identity = {
  provider: "github",
  issuer: "https://github.com",
  subject: "1001",
  email: "ada@example.com",
  createdAt: Date.UTC(2026, 10, 1),
  lastUsedAt: null,
  standing: "good",
  linkedBy: "person",
};
let identities: readonly Service.Identity[] = [LINKED];
/**
 * What a DELETE of one the list never held leaves her with, so a test sees each standing: `paused` links one from
 * something that leaked beside her own, `byLink` the same from an administrator's link, `leaked` leaves only that one, and `reset` her own again.
 */
const FROM_LEAKED: Service.Identity = {
  ...LINKED,
  subject: "6666",
  email: "mallory@example.com",
  standing: "paused",
};
const SCENES: Record<string, readonly Service.Identity[]> = {
  paused: [LINKED, FROM_LEAKED],
  leaked: [{ ...FROM_LEAKED, standing: "leaked" }],
  byLink: [LINKED, { ...FROM_LEAKED, linkedBy: "administrator" }],
  reset: [LINKED],
};
const SETTINGS = {
  name: "githost",
  join: "invite",
  domains: [],
  verifiedEmail: true,
  claimed: { accountId: 101, at: Date.UTC(2026, 10, 1) },
  invites: [],
  providers: [],
};

/**
 * Two releases on: the older of the two fixes a fault this one has. It heard an hour ago until it's turned off.
 * Turned back on, it has heard nothing for five days, as one left off that long would have.
 */
let offOnce = false;
const VERSION = {
  commit: "0123456789ab",
  deployedAt: Date.UTC(2026, 11, 1),
  release: "1.2.0",
  exact: false,
  reading: true,
  stuck: "access",
  newer: [
    {
      version: "1.4.0",
      date: "2026-12-19",
      changes: "Pull requests can be merged from the API.",
      before: "Make a new R2 token first.",
      securitySince: null,
      urgent: false,
    },
    {
      version: "1.3.0",
      date: "2026-12-12",
      changes: "Anybody signed in could read a branch's <name>.",
      before: null,
      securitySince: "1.0.0",
      urgent: true,
    },
  ],
};

/** What's stuck: a cut that hasn't reached six accounts' work and a private repository, and a list that's behind. */
const STUCK: Service.Stuck["steps"] = [
  {
    step: "delta/list",
    means: "tidying",
    kind: "tenant",
    number: 101,
    since: Date.UTC(2026, 11, 18, 9),
  },
  {
    step: "machine-time/told",
    means: "money",
    kind: "computers",
    number: 101,
    since: Date.UTC(2026, 11, 19, 9),
  },
  ...[101, 120, 999_001, 999_002, 999_003, 999_004].map((number, k) => ({
    step: "reach/cut",
    means: "access",
    kind: "tenant" as const,
    number,
    since: Date.UTC(2026, 11, 20, 9 + k),
  })),
  {
    step: "refs/cut",
    means: "access",
    kind: "repository",
    number: 41,
    since: Date.UTC(2026, 11, 20, 8),
  },
];

/** auth's service routes: sign-in info (joining closed), and OAuth consent's request and answer. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/service/signin/info")
      return json(env.SIGN_IN);
    if (request.method === "GET" && path === "/service/oauth/request")
      return url.searchParams.get("req") === "expired"
        ? new Response(
            JSON.stringify({
              type: "gone",
              message: "That request has expired.",
            }),
            { status: 410, headers: { "content-type": "application/json" } },
          )
        : json(JSON.stringify(OAUTH_REQUEST));
    if (request.method === "GET" && path === "/service/signin/identities")
      return json(JSON.stringify({ identities }));
    const way = /^\/service\/signin\/identities\/github\/(\w+)(\/keep)?$/.exec(
      path,
    );
    if (request.method === "DELETE" && way?.[1] !== undefined) {
      identities =
        SCENES[way[1]] ?? identities.filter((i) => i.subject !== way[1]);
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && way?.[2] !== undefined) {
      identities = identities.map((i) =>
        i.subject === way[1] ? { ...i, standing: "good" } : i,
      );
      return new Response(null, { status: 204 });
    }
    // ada, who signs in to these pages, is a site administrator.
    if (request.method === "GET" && path === "/service/site-admin")
      return new Response(null, { status: 204 });
    if (request.method === "GET" && path === "/service/signin/settings")
      return json(JSON.stringify(SETTINGS));
    // An administrator's one-time sign-in link: grace's is made; nobody else is there.
    if (request.method === "POST" && path === "/service/signin/links") {
      const { login, hours } = (await request.json()) as {
        login: string;
        hours: number;
      };
      if (login !== "grace") return refused(404, "not-found", "No such person");
      return new Response(
        JSON.stringify({
          login,
          url: "https://githost.example/signin/link?code=onceonly",
          expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "DELETE" && path === "/service/signin/links/grace")
      return new Response(null, { status: 204 });
    if (request.method === "GET" && path === "/service/version")
      return json(
        JSON.stringify({
          ...VERSION,
          heardAt: Date.now() - (offOnce ? 5 * 86_400_000 : 3_600_000),
        }),
      );
    if (request.method === "GET" && path === "/service/stuck")
      return json(JSON.stringify({ steps: STUCK }));
    if (request.method === "PUT" && path === "/service/version") {
      const { reading } = (await request.json()) as { reading: boolean };
      VERSION.reading = reading;
      if (!reading) offOnce = true;
      return json(JSON.stringify({ reading }));
    }
    if (request.method === "PUT" && path === "/service/signin/instance")
      return json(await request.text());
    // A new organization (/organizations/new): lab is made (120), taken is taken, settings reserved.
    if (request.method === "POST" && path === "/service/accounts") {
      const body = (await request.json()) as { login: string; type: string };
      if (body.type !== "Organization") return refused(403, "forbidden", "No");
      if (body.login === "taken")
        return refused(422, "already_exists", "Login is taken");
      if (body.login === "settings")
        return refused(
          422,
          "invalid",
          'login: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit: "settings" is reserved',
        );
      return new Response(
        JSON.stringify({ accountId: 120, login: body.login }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "GET" && path === "/service/connections")
      return json(JSON.stringify({ connections: [CONNECTION] }));
    if (request.method === "DELETE" && path === "/service/connections/c1")
      return new Response(null, { status: 204 });
    if (request.method === "POST" && path === "/service/oauth/consent") {
      const body = (await request.json()) as {
        approve: boolean;
        acts: string[];
      };
      return json(
        JSON.stringify({
          location: `https://app.example/callback?${body.approve ? "code=c1" : "error=access_denied"}`,
        }),
      );
    }
    return new Response("not in the mock", { status: 404 });
  },
};

/**
 * Agents someone suspended (PUT /stop), by account id, with when and why (auth keeps "" for none):
 * until DELETE /stop lifts it.
 */
const stops = new Map<number, { readonly at: number; readonly why: string }>();

/** This is builder-1, made by ledger-bot and spending from its budget. */
const builderAbove = (at: AccountDomain): boolean =>
  ending === "above" && at.name === `a${String(2 ** 40 + 1)}`;

/** An agent's sessions, transcripts and budget (SESSIONS, by its Account): builder-1's and scout's. */
async function sessionRoutes(
  at: AccountDomain,
  method: string,
  path: string,
  request: Request,
): Promise<Response | undefined> {
  // Its tree: made by its owner, whose chain it is (ada's builder-1; the org's scout by ada).
  // No agent here left work that githost made a download of, but for what a test puts here.
  if (method === "PUT" && path === "/__told") {
    told = (await request.json()) === true;
    return new Response(null, { status: 204 });
  }
  if (method === "PUT" && path === "/__ending") {
    const said: unknown = await request.json();
    ending =
      said === "yet" ||
      said === "theirs" ||
      said === "over" ||
      said === "refused" ||
      said === "spent" ||
      said === "funded" ||
      said === "keyed" ||
      said === "above"
        ? said
        : null;
    return new Response(null, { status: 204 });
  }
  if (method === "PUT" && path === "/__left") {
    leftRows = (await request.json()) as readonly object[];
    return new Response(null, { status: 204 });
  }
  if (method === "GET" && path === "/left")
    return json(
      JSON.stringify({
        left: at.name === `a${String(OLD_SCRIBE)}` ? leftRows : [],
        more: 0,
      }),
    );
  if (
    Number(at.name.slice(1)) >= 2 ** 40 &&
    method === "GET" &&
    path === "/tree"
  ) {
    const accountId = Number(at.name.slice(1));
    const tidy = accountId === TIDY;
    const ownerId = accountId === 2 ** 40 + 2 || tidy ? 1 : 101;
    // ada's old-scribe, which builder-1 made: ada retired it, and $3.25 went back to builder-1.
    const scribe = accountId === OLD_SCRIBE;
    return json(
      JSON.stringify({
        accountId,
        creatorId: scribe
          ? 2 ** 40 + 1
          : tidy && !tidyTaken
            ? 103
            : builderAbove(at)
              ? 2 ** 40 + 5
              : 101,
        chain: scribe
          ? [2 ** 40 + 1, 101]
          : builderAbove(at)
            ? [2 ** 40 + 5, 101]
            : [(tidy && !tidyTaken) || ending === "theirs" ? 103 : 101],
        ownerId,
        retired: scribe
          ? { at: Date.now() - 30 * 3_600_000, by: "ada", returned: 3_250_000 }
          : null,
        cascade: null,
        stopped:
          tidy && !tidyTaken
            ? // builder-1 only sees it in acceptance's list, so it isn't told why.
              request.headers.get("authorization") ===
              "Bearer v2.seal.builder-1"
              ? { reason: "unavailable" }
              : { reason: "creator_left", orgId: 1 }
            : stops.has(accountId)
              ? {
                  reason: "stopped",
                  stops: [],
                  by: "ada",
                  rank: "person",
                  ...stops.get(accountId),
                }
              : null,
      }),
    );
  }
  if (
    at.name === `a${String(TIDY)}` &&
    method === "PUT" &&
    path === "/creator"
  ) {
    tidyTaken = true;
    return json(
      JSON.stringify({
        accountId: TIDY,
        creatorId: 101,
        chain: [101],
        endedTokens: [
          { name: "deploy-script", madeBy: 103, lastUsedAt: Date.now() },
        ],
      }),
    );
  }
  // Stop it, and lift its stop: ada may, for her agents.
  if (Number(at.name.slice(1)) >= 2 ** 40 && path === "/stop") {
    const accountId = Number(at.name.slice(1));
    if (method === "PUT") {
      // auth's body: {why: string | null}; a second suspension keeps the first.
      const body: unknown = await request.json();
      const said: unknown =
        typeof body === "object" && body !== null && "why" in body
          ? body.why
          : null;
      const mark = stops.get(accountId) ?? {
        // One stopped a while ago, whose session still hasn't ended.
        at:
          Date.now() -
          (typeof said === "string" && said.startsWith("twelve minutes ago")
            ? 12 * 60_000
            : 0),
        why: typeof said === "string" ? said : "",
      };
      stops.set(accountId, mark);
      return json(
        JSON.stringify({ stopped: { by: "ada", ...mark }, session: null }),
      );
    }
    if (method === "DELETE") {
      stops.delete(accountId);
      return new Response(null, { status: 204 });
    }
  }
  // builder-1's, held in ada's codespace: let go on, or ended.
  if (
    at.name === `a${String(2 ** 40 + 1)}` &&
    ((method === "POST" && path === "/session/wake") ||
      (method === "DELETE" && path === "/session"))
  )
    return new Response(null, { status: 204 });
  // tern has no role in acceptance/atlas, and is given one there (githost#1002).
  if (at.name === `a${String(TERN)}`) {
    // The call to end its session never arrives, so it isn't refused either: it throws.
    if (method === "DELETE" && path === "/session")
      throw new Error("Network connection lost.");
    if (method === "GET" && path === "/goal/opens")
      return json(
        JSON.stringify({
          opens:
            new URL(request.url).searchParams.get("repo") !==
            "acceptance/atlas",
        }),
      );
    if (method === "POST" && path === "/repositories")
      return json(JSON.stringify({ notGiven: [] }));
  }
  // Started again, it's on its way (nothing here goes on to run it). ada's laptop takes no start here.
  if (
    method === "POST" &&
    path === "/session" &&
    record(await request.clone().json()).runner !== "r1"
  )
    return new Response(
      JSON.stringify({ id: "s9", state: "starting", place: "githost" }),
      { status: 202, headers: { "content-type": "application/json" } },
    );
  if (
    method === "GET" &&
    path === "/session/list" &&
    at.name === `a${String(TERN)}`
  )
    return json(
      JSON.stringify({
        sessions: [],
        begun: false,
        offline: null,
        lost: null,
        waitsToStart: null,
        next: null,
        ...(ending === "refused"
          ? {
              unstarted: {
                at: Date.now(),
                said: "ada/tern wasn't started by your message: tidepool is a computer whose list doesn't have ada on it",
              },
            }
          : {}),
      }),
    );
  const fixture = record(record(JSON.parse(at.env.SESSIONS))[at.name]);
  if (Object.keys(fixture).length === 0) return undefined;
  const byId = record(fixture.byId);
  const notFound = () => refused(404, "no-session", "Not Found");
  // Stopped for this, its session ends at once, on a machine of githost's that repo.ts says is still up (githost#902).
  const halted = stops.get(Number(at.name.slice(1)));
  const endedAt = halted?.why === "leaked a key" ? halted.at : null;
  // Its sessions, newest first, each with its usage and what renewed it.
  if (method === "GET" && path === "/session/list")
    return json(
      JSON.stringify({
        sessions: Object.values(byId)
          .map((x) =>
            told &&
            at.name === `a${String(2 ** 40 + 1)}` &&
            record(x).endedAt === null
              ? { ...record(x), state: "asleep", since: Date.now() - 180_000 }
              : x,
          )
          .map((x) =>
            ending === null ||
            at.name !== `a${String(2 ** 40 + 1)}` ||
            record(x).endedAt !== null
              ? x
              : ending === "yet" || ending === "theirs"
                ? { ...record(x), state: "stopping", since: Date.now() }
                : {
                    ...record(x),
                    state: "ended",
                    endedAt: Date.now() - 30 * 60_000,
                    endedBy: 101,
                    endedWhy: null,
                    stopCause: "stopped",
                    ...(ending === "above"
                      ? { runner: "m1", place: "githost" }
                      : {}),
                    ...(ending === "keyed"
                      ? {
                          nativeId: "n-keyed",
                          runner: "m1",
                          place: "githost",
                          kept: [
                            {
                              repo: "atlas",
                              repository: "acceptance/atlas",
                              ref: "ended/ada/builder-1/20261225T144948Z-atlas",
                              sha: "237c81fdd08c1d82f46a4af23a7b27e99ca874bb",
                              result: "failed",
                              notes: [
                                "githost didn't take the push to https://githost.example/acceptance/atlas.git: unpack ok; ng refs/heads/ended/ada/builder-1/20261225T144948Z-atlas push declined due to repository rule violations",
                                "kept instead in the agent's folder, at .githost-kept/20261225T144948Z-atlas.bundle (637 B)",
                              ],
                            },
                          ],
                        }
                      : {}),
                  },
          )
          .map((x) =>
            // Asleep on what it asked until it's answered; then up again, asking nothing.
            !isLate(at.env.ASK) || record(x).id !== "s2"
              ? x
              : answer === null
                ? {
                    ...record(x),
                    state: "asleep",
                    since: Date.now() - 1_800_000,
                    asking: {
                      for: "permission prompt",
                      since: Date.now() - 12 * 3_600_000,
                    },
                  }
                : { ...record(x), asking: null },
          )
          .map((x) =>
            endedAt === null || record(x).endedAt !== null
              ? x
              : { ...record(x), state: "ended", place: "githost", endedAt },
          )
          .map((x) =>
            halted?.why === "twelve minutes ago, at githost" &&
            record(x).endedAt === null
              ? { ...record(x), place: "githost", runner: "m1" }
              : x,
          )
          .sort(
            (a, b) => Number(record(b).startedAt) - Number(record(a).startedAt),
          ),
        begun: true,
        offline: null,
        lost: null,
        waitsToStart: null,
        afresh: at.name === `a${String(TIDY)}`,
        ...((ending === "refused" ||
          ending === "spent" ||
          ending === "funded") &&
        at.name === `a${String(2 ** 40 + 1)}`
          ? {
              unstarted: {
                at: Date.now() - 60_000,
                said:
                  ending !== "refused"
                    ? "ada/builder-1 didn't start again: ada/builder-1 has nothing left of its $5.00004 budget: fund it first"
                    : "ada/builder-1 didn't start again: ada has no computer connected to run it on",
                ...(ending === "refused" ? {} : { waits: "budget" }),
              },
            }
          : {}),
        // builder-1 has six subagents at work.
        tasks:
          at.name === `a${String(2 ** 40 + 1)}`
            ? {
                count: 6,
                longest: [
                  "Try the wikis page",
                  "Try the issues page",
                  "Try the codespaces page on a phone, in the dark",
                  "Try the runners page",
                  "Check every link in the docs",
                ].map((words, i) => ({
                  callId: `toolu_${String(i)}`,
                  words,
                  at: Date.now() - (14 - 2 * i) * 60_000,
                })),
              }
            : null,
        // ledger-bot, asleep, comes back for a build; builder-1, at work, looks at its open work each hour.
        timer:
          at.name === `a${String(2 ** 40 + 5)}`
            ? {
                dueAt: Date.now() + 2 * 3_600_000,
                words:
                  "Check whether the nightly build passed, and say so on #3.",
                repeats: false,
                every: "Once",
                wakes: true,
                more: 0,
              }
            : at.name === `a${String(2 ** 40 + 1)}`
              ? {
                  dueAt: Date.now() + 1_800_000,
                  words: "Look at what's open.",
                  repeats: true,
                  every: "Every hour",
                  wakes: true,
                  more: 2,
                }
              : null,
        next: null,
      }),
    );
  // What a comment box reads of it: its live session (s2, else its own) and whether it's spent.
  if (method === "GET" && path === "/session/reach") {
    const live = record(byId.s2 ?? Object.values(byId)[0]);
    return json(
      JSON.stringify({
        ownerId: 101,
        creatorId: 101,
        chain: [101],
        grant: null,
        session: { state: live.state, goal: live.goal },
        halted: false,
        held: null,
        limitedUntil: null,
        startsAgain: false,
        unheardAt: null,
        asks: false,
        exhausted: false,
        manage: true,
        sees: true,
      }),
    );
  }
  // What an agent said back to a message (githost#874): to one of them, first and last, and to no other.
  if (method === "GET" && path === "/answers") {
    const asked = (new URL(request.url).searchParams.get("of") ?? "").split(
      ",",
    );
    const answeredAt = Date.now() - 8 * 60_000;
    const answers: Session.Answers = {
      answers: asked.flatMap((key) => {
        const [session = "", delivery = ""] = key.split(".");
        return delivery === "1ed9e700"
          ? [
              {
                session,
                delivery,
                first: {
                  text: "I'll start with March.",
                  cut: false,
                  at: answeredAt,
                  from: 10,
                },
                last: {
                  text: "March is **balanced**. Its largest line is",
                  cut: true,
                  at: answeredAt + 60_000,
                  from: 900,
                },
                over: true,
              },
            ]
          : [];
      }),
    };
    // The last thing ledger-bot or plover said in its session, where the page asks: once it has stopped.
    const last = new URL(request.url).searchParams.get("last");
    return json(
      JSON.stringify({
        ...answers,
        ...(last === null ||
        ![2 ** 40 + 5, PLOVER].some((id) => at.name === `a${String(id)}`)
          ? {}
          : {
              last: {
                session: last,
                text: "I've stopped there: the March file has two totals, and I can't tell which is right.\n\nThe rest of the quarter **balances**. If you say which total to use, I'll finish the report.",
                cut: false,
                at: Date.now() - 60_000,
                from: 4_000,
              },
            }),
      }),
    );
  }
  if (method === "GET" && path.startsWith("/session/")) {
    const one = byId[decodeURIComponent(path.slice("/session/".length))];
    return one === undefined ? notFound() : json(JSON.stringify(one));
  }
  // A picture its conversation names: one kept, one whose conversation was deleted, and no other.
  const picture = /^\/transcripts\/[^/]+\/pictures\/(.+)$/.exec(path)?.[1];
  if (method === "GET" && picture === "a".repeat(64))
    return new Response("a picture", {
      headers: { "content-type": "image/png", "content-length": "9" },
    });
  if (method === "GET" && picture === "d".repeat(64))
    return json(JSON.stringify({ message: "Deleted" }), 410);
  if (method === "GET" && picture !== undefined) return notFound();
  if (method === "GET" && path.startsWith("/transcripts/")) {
    const id = decodeURIComponent(path.slice("/transcripts/".length));
    if (byId[id] === undefined) return notFound();
    // Its latest page starts past its first words.
    if (id === "s3" && new URL(request.url).searchParams.get("latest") === "1")
      return json(
        JSON.stringify({
          from: 5_000_000,
          text: '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"The **newest** words."}]}}\n',
          next: null,
          before: 5_000_000,
          final: false,
          pluginOld: false,
        }),
      );
    // From a line a little before the moment asked for: 09:42 AM and 09:55 AM in Los Angeles.
    if (id === "s3" && new URL(request.url).searchParams.has("at"))
      return json(
        JSON.stringify({
          from: 3_000_000,
          text: ["2026-12-17T17:42:00.000Z", "2026-12-17T17:55:00.000Z"]
            .map(
              (timestamp, i) =>
                JSON.stringify({
                  type: "assistant",
                  timestamp,
                  message: {
                    role: "assistant",
                    content: [
                      {
                        type: "text",
                        text: i === 0 ? "Just before." : "Just after.",
                      },
                    ],
                  },
                }) + "\n",
            )
            .join(""),
          next: null,
          before: 3_000_000,
          final: false,
          pluginOld: false,
        }),
      );
    // What came before that, ending where it starts.
    if (id === "s3" && new URL(request.url).searchParams.has("before"))
      return json(
        JSON.stringify({
          from: 4_000_000,
          text: '{"type":"assistant","timestamp":"2026-12-17T17:43:03.048Z","message":{"role":"assistant","content":[{"type":"text","text":"Earlier words."}]}}\n{"type":"assistant","timestamp":"2026-12-17T17:55:30.471Z","message":{"role":"assistant","content":[{"type":"text","text":"And later ones."}]}}\n',
          next: 5_000_000,
          before: 4_000_000,
          final: false,
          pluginOld: false,
        }),
      );
    // s3's first page is cut mid-line, as auth cuts a page at a character.
    if (id === "s3")
      return json(
        JSON.stringify({
          from: 0,
          text: '{"type":"summary","summary":"Read the issue."}\n{"type":',
          next: 55,
          before: null,
          final: false,
          pluginOld: false,
        }),
      );
    // s12's computer has a plugin too old for githost to take more from.
    const pluginOld = id === "s12";
    const text = pluginOld
      ? '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Before the update."}]}}\n'
      : "";
    return json(
      JSON.stringify({
        from: 0,
        text,
        next: null,
        before: null,
        final: id === "s1",
        pluginOld,
      }),
    );
  }
  if (method === "GET" && path === "/budget/above" && builderAbove(at))
    return json(JSON.stringify({ next: { budgetId: 2 ** 40 + 5, left: 0 } }));
  if (method === "GET" && path === "/budget")
    return json(
      JSON.stringify(
        builderAbove(at)
          ? {
              ...record(fixture.budget),
              state: {
                ...record(record(fixture.budget).state),
                budget: null,
                exhaustedAt: null,
              },
            }
          : ending === "spent" && at.name === `a${String(2 ** 40 + 1)}`
            ? {
                ...record(fixture.budget),
                state: {
                  ...record(record(fixture.budget).state),
                  spent: 5_000_000,
                  exhaustedAt: Date.now() - 600_000,
                },
              }
            : fixture.budget,
      ),
    );
  if (method === "GET" && path === "/usage/goals")
    return json(
      JSON.stringify({
        goals: [
          {
            goal: "acceptance/atlas#3",
            microUsd: 1_250_000,
            firstAt: 1_765_000_000_000,
            lastAt: 1_765_000_600_000,
          },
        ],
        others: 0,
        notSaid: 300_000,
        total: 1_550_000,
      }),
    );
  return undefined;
}
