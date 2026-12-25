// A repository's mods in words, for its Mods page and the Overview's panel (githost#574): what sets each
// one off, what it may do, when it next runs and how its last run went, from GET /push-hooks; and what
// its author says it does, from its file's comments. Pure: the reads are ./mods-here.ts.
//
// A mod is one file in .githost/mods, which somebody put in place and answers for. It has one or more hooks,
// each with what sets it off and its own runs.
//
// The facts are githost's and the sentence is the author's, so the page keeps them apart: a comment can
// be wrong, and what githost registered can't.

import {
  type Listing,
  ONLY_MODS,
  type Refusals,
  SAW_PART,
} from "@githost/repo/pushhooks";
import type { RuleHook, RuleLine, RuleSpent } from "./rules-shown";
import { saidOnOneLine } from "./said-by-mod.ts";

type Listed = Listing["mods"][number];
type Hook = Listed["hooks"][number];
type Run = Listing["runs"][number];

/** A refusal's words, and who pushed: by login, or null where nothing says. */
export interface Told {
  readonly to: string | null;
  readonly words: string;
}

/** A mod's last run, as far as the runs read go. */
export interface LastRun {
  readonly at: number;
  /** "ran", "refused a push", "failed", "didn't run". */
  readonly word: string;
  /** It didn't do what it was meant to: said in the row, with why. */
  readonly trouble: boolean;
  readonly why: string | null;
  /** What whoever pushed was told, where it refused: for a reader who can write here, since it may quote what it kept out. */
  readonly told: Told | null;
  /** What it wasn't shown of a push it let through ("the text of video.mov was left out"): for a reader who can write here. */
  readonly unseen: string | null;
  /** Set off and not finished: waiting its turn, or running now. */
  readonly running: boolean;
  /** It called githost for something other than a read, so it may have changed something. */
  readonly wrote: boolean;
}

/** A run that stopped partway after asking for a change, which githost won't run again (githost#562). */
export interface Stopped {
  readonly at: number;
  /** What it was about, to look at what it did; null: this reader isn't told, or nothing was recorded. */
  readonly on: NonNullable<Run["cause"]>["subject"] | null;
}

/** A run that failed before its mod's last one, which went better or hasn't ended (githost#574). */
export interface Failed {
  readonly at: number;
  /** What it was about; null: this reader isn't told, or nothing was recorded. */
  readonly on: NonNullable<Run["cause"]>["subject"] | null;
  readonly why: string | null;
  /** Every run since that has ended went well, or had nothing to do: githost can't tell which. */
  readonly wellSince: boolean;
}

/** A push its hook refused, before its last run (githost#881). */
export interface Refusal {
  readonly at: number;
  /** Null: this reader isn't told. */
  readonly told: Told | null;
}

/** One hook of a mod. */
export interface ModHook {
  /** Its name in the repository, as its runs have it: `triage/unanswered`. */
  readonly id: string;
  /** Its name in its file: `unanswered`. */
  readonly name: string;
  /** Its author's words: the comment above it in its file. Null: none was found. */
  readonly says: string | null;
  /** Where it is in its file, by line; null: not found. */
  readonly line: number | null;
  /** What sets it off: "every day", "when an issue is labeled", or what it can refuse: "can refuse a commit or a push to main". */
  readonly when: string;
  readonly kind: "schedule" | "event" | "push";
  readonly starts: RuleHook["starts"] | null;
  /** Why its start would be refused now; null: it wouldn't, or this reader isn't told. */
  readonly wontStart: {
    readonly why: string;
    /** Its last run's start was refused too: said with this, so the row gives one reason and not two. */
    readonly lastToo: boolean;
  } | null;
  /** When a schedule next runs (ms); null for any other. */
  readonly next: number | null;
  /** Null: no run of it is known. */
  readonly last: LastRun | null;
  /** What its last run was about; null: nothing with a page, or this reader isn't told. */
  readonly lastOn: Failed["on"];
  /** It may call this repository's API as it runs (its matcher's `fetch`). */
  readonly calls: boolean;
  /** It may call addresses outside githost as it runs. */
  readonly outside: boolean;
  /** It reads what's in the files it judges, and not only their names and sizes. */
  readonly reads: boolean;
  /** Its latest run that stopped partway, however old: someone may need to look at what it did. */
  readonly stopped: Stopped | null;
  /** Its latest failure, once it has run again: a later run that went well may not have been the same work. */
  readonly failed: Failed | null;
  /** The latest push it refused, once it has run again: what shows that it's worth having. */
  readonly refused: Refusal | null;
  /** What the agents it started have spent, as this reader may see it; null: it starts none. */
  readonly spent: RuleSpent | null;
}

/** One mod: a file, whoever answers for it, and its hooks in the file's order. */
export interface Mod {
  /** `triage.ts`. */
  readonly file: string;
  /** From the repository's root. */
  readonly path: string;
  /** Its blob id, which a change to it is made over. */
  readonly bundle: string;
  /** What its author calls it; null: its file's name is all it has. */
  readonly title: string | null;
  /** Its author's words for the whole of it: the comment its file opens with. Null: there's none. */
  readonly says: string | null;
  /** Who put it in place, and so answers for it; null: not recorded. */
  readonly by: string | null;
  /** The pull request it landed in. */
  readonly pull: number | null;
  /** What it can do here, beyond what any can (canOf). */
  readonly can: string | null;
  readonly hooks: readonly ModHook[];
}

export interface Mods {
  /** Those that act with nobody at the keyboard first: on a schedule, soonest first, then those that start agents. */
  readonly mods: readonly Mod[];
  /** Every run the repository keeps was read, so a mod without one hasn't run. */
  readonly allRuns: boolean;
}

/** GitHub's events as things things happen to. */
const NOUNS: Readonly<Record<string, string>> = {
  issues: "an issue",
  issue_comment: "a comment",
  pull_request: "a pull request",
  pull_request_review: "a review",
  pull_request_review_comment: "a comment on a pull request's changes",
  pull_request_review_thread: "a thread on a pull request's changes",
  release: "a release",
  workflow_run: "a workflow run",
  workflow_job: "a workflow job",
  check_suite: "a check suite",
  check_run: "a check",
  repository: "the repository",
  label: "a label",
  milestone: "a milestone",
  branch_protection_rule: "a branch protection rule",
  member: "a collaborator",
};

/** The events "<noun> is <action>" doesn't say well. */
const WHENS: Readonly<Record<string, string>> = {
  create: "when a branch or tag is made",
  delete: "when a branch or tag is deleted",
  fork: "when someone forks the repository",
  status: "when a commit gets a status",
  "budget.spent": "when an agent's budget is used up on an issue",
  "pull_request.synchronize": "when a pull request is pushed to",
  "pull_request.review_requested": "when a review is requested",
  "pull_request.review_request_removed": "when a review request is withdrawn",
  "pull_request.auto_merge_enabled": "when auto-merge is turned on",
  "pull_request.auto_merge_disabled": "when auto-merge is turned off",
  "pull_request.enqueued": "when a pull request joins the merge queue",
  "pull_request.dequeued": "when a pull request leaves the merge queue",
};

/**
 * A schedule's words. Not the day or the hour: its file gives those in UTC, and a Monday there is a
 * Sunday for some readers. When it next runs says both, in the reader's own zone.
 */
const EVERY = {
  hour: "every hour",
  day: "every day",
  week: "every week",
} as const;

const listed = (xs: readonly string[], most: number): string =>
  xs.length > most
    ? `${xs.slice(0, most).join(", ")} and ${String(xs.length - most)} more`
    : xs.length === 2
      ? xs.join(" and ")
      : xs.join(", ");

/** The refs and paths a push's hook covers: " to main that changes docs/**". */
function pushed(h: Hook): string {
  const refs =
    h.ref?.map((r) => r.replace(/^refs\/(?:heads|tags)\//, "")) ?? [];
  const to = refs.length === 0 ? "" : ` to ${listed(refs, 2)}`;
  // `**` alone covers every path, which is what leaving it out says.
  const paths = (h.paths ?? []).filter((p) => p !== "**");
  const narrow = h.paths !== null && paths.length === h.paths.length;
  return narrow && paths.length > 0
    ? `${to} that changes ${listed(paths, 2)}`
    : to;
}

/** What sets `h` off. */
export function whenOf(h: Hook): string {
  if (h.schedule !== undefined) return EVERY[h.schedule.every];
  // A file saved on the website is a push to a mod. Whoever is about to press Commit there doesn't know that.
  if (h.event === "pre-receive")
    return `can refuse a commit or a push${pushed(h)}`;
  if (h.event === "push") return `after a commit or a push${pushed(h)}`;
  const [base = "", action] = h.event.split(".");
  const noun = NOUNS[base];
  const when =
    WHENS[h.event] ??
    (noun === undefined
      ? `on ${h.event.replace(".", " ").replaceAll("_", " ")}`
      : action === undefined
        ? `when anything happens to ${noun}`
        : action.startsWith("sub_issue") || action.startsWith("parent_issue")
          ? `on ${h.event}`
          : `when ${noun} is ${action.replaceAll("_", " ")}`);
  return h.from === "anyone" ? `${when}, by anyone` : when;
}

/** The most of a comment a row shows; past it, the file has the rest. */
const SAYS_MAX = 220;

/** A comment's first paragraph, whole sentences as far as they fit. */
function firstWords(lines: readonly string[]): string | null {
  const end = lines.indexOf("");
  const text = (end === -1 ? lines : lines.slice(0, end))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  if (text.length <= SAYS_MAX) return text;
  const cut = text.slice(0, SAYS_MAX);
  const stop = cut.lastIndexOf(". ");
  if (stop > 0) return cut.slice(0, stop + 1);
  return `${cut.slice(0, cut.lastIndexOf(" ")).trimEnd()}…`;
}

/** Whether position `at` of a line is inside a string that began on it. */
const inString = (line: string, at: number): boolean => {
  let open = "";
  for (let i = 0; i < at; i++) {
    const c = line.charAt(i);
    if (c === "\\") i++;
    else if (open !== "") open = c === open ? "" : open;
    else if (c === '"' || c === "'" || c === "`") open = c;
  }
  return open !== "";
};

const isComment = (s: string): boolean => /^(?:\/\/|\/\*|\*)/.test(s);

/** The lines above a registration looked at for its `on(`. */
const LOOK_UP = 8;

/** A comment's line without its marks. */
const unmarked = (l: string): string =>
  l
    .replace(/^(?:\/\/+|\/\*+|\*(?!\/))\s?/, "")
    .replace(/\s*\*\/$/, "")
    .trim();

/** The most a comment's first line can be and still be its mod's title. */
const TITLE_MAX = 80;

/**
 * What a mod's file says of itself, in the comment it opens with, but not a compiler's `/// <…>`. As in a commit's
 * message, a short first line alone, with an empty one after it and no full stop, is its title.
 */
export function opensWith(source: string): {
  readonly title: string | null;
  readonly says: string | null;
} {
  const lines = source.split("\n").map((l) => l.trim());
  const from = lines.findIndex((l) => l !== "" && !l.startsWith("///"));
  const above: string[] = [];
  for (const l of from === -1 ? [] : lines.slice(from)) {
    if (!isComment(l)) break;
    above.push(unmarked(l));
  }
  while (above[0] === "") above.shift();
  const [first = "", gap, ...rest] = above;
  while (rest[0] === "") rest.shift();
  const says = firstWords(rest);
  return gap === "" &&
    says !== null &&
    first.length <= TITLE_MAX &&
    !/[.:;,]$/.test(first)
    ? { title: first, says }
    : { title: null, says: firstWords(above) };
}

/**
 * Where the hook `name` is in its mod's file, and the comment directly above it. Found by the name as the
 * matcher's `name: "x"` or as `function x`, whichever comes first, then up to the `on(` it belongs to.
 * It would rather say nothing than give one mod another's words, so it stops at the end of a statement.
 */
export function saidOf(
  source: string,
  name: string,
): { readonly line: number | null; readonly says: string | null } {
  const none = { line: null, says: null };
  const lines = source.split("\n").map((l) => l.trim());
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(
    `\\bname:\\s*(["'\`])${quoted}\\1|\\bfunction\\s+${quoted}\\s*\\(`,
  );
  let at = lines.findIndex((l) => {
    const m = isComment(l) ? null : named.exec(l);
    return m !== null && !inString(l, m.index);
  });
  if (at === -1) return none;
  for (let i = at; i >= 0 && i > at - LOOK_UP; i--) {
    const l = lines[i] ?? "";
    if (/^on\(/.test(l)) {
      at = i;
      break;
    }
    if (i < at && (l === "" || isComment(l) || /[;}]$/.test(l))) break;
  }
  const above: string[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (!isComment(l)) break;
    above.unshift(unmarked(l));
  }
  while (above[0] === "") above.shift();
  return { line: at + 1, says: firstWords(above) };
}

/** The most of a refusal's words a row shows: enough for what and why. */
const TOLD_MAX = 300;

/** `text` on one line, ended with an ellipsis past `most` characters. */
const cut = (text: string, most: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= most ? line : `${line.slice(0, most).trimEnd()}…`;
};

const WORDS: Readonly<Record<string, string>> = {
  pass: "ran",
  refuse: "refused a push",
  skipped: "was skipped",
  running: "was set off",
  // Stopped partway with nothing asked for, it's githost's own failure, read as one.
  stopped: "stopped partway",
};

/** The first thing a run's message says, when it's about something that didn't happen. */
const undone = (message: string | null): string | null => {
  const first = message?.split(/;\s|\n/)[0] ?? "";
  return /^didn't (?:start|wake|run)\b/.test(first) ? first : null;
};

/**
 * What went wrong in a run that failed. A hook that threw says so first. One that ran, and then couldn't do what
 * it asked for, has that added after whatever it logged (pushhooks-sql.ts failRun), so that's looked for.
 */
const failure = (message: string | null): string | null => {
  if (message === null) return null;
  const after = /(?:^|; )((?:did nothing|couldn't comment|didn't start)\b.*)$/m;
  const said = after.exec(message)?.[1] ?? message.split("\n")[0] ?? "";
  // Its own full stop goes: a sentence follows it, or the row ends it.
  return said === "" ? null : said.replace(/^threw: /, "").replace(/\.$/, "");
};

/**
 * How a run went. Its message is for whoever looks after the mod, so a reader who can write here gets it (`words`);
 * any other gets how it came out, and that it didn't start its agent.
 */
function lastOf(
  outcome: string,
  at: number,
  message: string | null,
  words: boolean,
  refused: Pick<Run, "startRefused" | "refusal" | "wrote" | "agent"> = {
    startRefused: false,
    refusal: null,
    wrote: false,
    agent: "",
  },
): LastRun {
  const running = outcome === "running";
  const well = outcome === "pass" || outcome === "refuse" || running;
  const said = undone(message);
  // Everyone is told a start was refused; why, only whoever could start that agent (githost#680).
  const unstarted =
    refused.refusal !== null
      ? `didn't start ${refused.refusal.agent}: ${refused.refusal.why}`
      : refused.startRefused
        ? "didn't start its agent"
        : null;
  // A run that failed after asking for a change may have made it: everyone is told, with no words of its own.
  const changed =
    !well && refused.wrote && outcome !== "stopped"
      ? "it may have changed something before it failed"
      : null;
  // One that stopped partway has its own line on the row (Stopped), which says all its message does.
  const failed = words && outcome !== "stopped" ? failure(message) : null;
  const why = !well
    ? failed === null
      ? changed
      : changed === null
        ? failed
        : `${failed}. It may have changed something before it failed`
    : refused.refusal !== null
      ? unstarted
      : words
        ? (said ?? unstarted)
        : unstarted;
  return {
    at,
    word: WORDS[outcome] ?? "failed",
    trouble: !well || said !== null || refused.startRefused,
    why,
    told:
      words && outcome === "refuse" && message !== null && message !== ""
        ? {
            to: refused.agent === "" ? null : refused.agent,
            words: cut(saidOnOneLine(message), TOLD_MAX),
          }
        : null,
    unseen:
      words && outcome === "pass" && message?.startsWith(SAW_PART) === true
        ? (message.slice(SAW_PART.length).split("\n")[0] ?? null)
        : null,
    running,
    wrote: refused.wrote,
  };
}

/** `run`, a mod's latest failure, beside `last`, the run since that its row already tells of. */
function failedOf(run: Run, last: LastRun, words: boolean): Failed | null {
  const then = lastOf(run.outcome, run.at, run.message, words, run);
  // It ran, and why its agent wasn't started isn't this reader's to know, nor that it wasn't.
  if (!then.trouble) return null;
  return {
    at: run.at,
    on: run.cause?.subject ?? null,
    why: then.why,
    wellSince: !last.running,
  };
}

/**
 * What a mod can do in its repository that the page's words for them all don't say: that a mod can notify people and
 * comment on issues and pull requests. Null: that's all. Given its permissions, a ceiling, and whether any of its
 * hooks calls githost's API (`calls`), which lets it do more (docs/using/mods.md, "Call githost's API"). A mod that
 * only judges pushes (`judges`) has nothing to say to anyone but whoever pushed, so not being able to isn't said.
 */
export function canOf(
  permissions: Readonly<Record<string, string | undefined>>,
  calls = false,
  judges = false,
): string | null {
  const issues = permissions["issues"] === "write";
  const pulls = permissions["pull_requests"] === "write";
  if (!issues && !pulls)
    return judges ? null : "It can notify people here, but not comment.";
  const base = issues ? null : "It can comment on pull requests, not issues.";
  if (!calls) return base;
  const what =
    issues && pulls
      ? "issues and pull requests here (open, close, label, assign, ask for reviews)"
      : issues
        ? "issues here (open, close, label, assign, set milestones)"
        : "pull requests here (close, reopen, ask for reviews)";
  const more = `It can also manage ${what}, but can't merge or change what anyone wrote.`;
  return base === null ? more : `${base} ${more}`;
}

/** How a hook names a secret it sends, exactly: the hooks Worker's door matches the same (apps/hooks/src/door.ts). */
const PLACEHOLDER = /\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** The lines of a mod's code (`source`) that name secret `name`, from 1: what taking it back would touch. */
export function linesNaming(source: string, name: string): readonly number[] {
  return source
    .split("\n")
    .flatMap((line, i) =>
      [...line.matchAll(PLACEHOLDER)].some((m) => m[1] === name) ? [i + 1] : [],
    );
}

/** `why` with `agent`, which the row has just named, not said again. */
const ofAgent = (why: string, agent: string | undefined): string =>
  agent === undefined || !why.startsWith(agent)
    ? why
    : /^(?:'s| (?:is|has)) /.test(why.slice(agent.length))
      ? `the agent${why.slice(agent.length)}`
      : why;

/** One push a mod refused, for its own page. */
export interface RefusedPush {
  readonly at: number;
  /** Who pushed, by login; null: this reader isn't told, or nothing says. */
  readonly by: string | null;
  /** The branch or tag, by its short name; null as `by`. */
  readonly to: string | null;
  /** What whoever pushed was told, whole; null: this reader isn't told. */
  readonly words: string | null;
}

/** What a mod has refused: the reader's own latest first, since they may have just been stopped by it (githost#881). */
export interface Refused {
  readonly yours: RefusedPush | null;
  /** The rest of the latest, newest first. */
  readonly others: readonly RefusedPush[];
  /** "12 pushes", "more than 1,000 pushes", "none". */
  readonly many: string;
  /** Whether `yours` is the only one of them. */
  readonly onlyYours: boolean;
  /** Since when `many` counts: runs older than that are gone. Null: no mod has run here. */
  readonly since: number | null;
}

/** What GET /push-hooks/mods/:file/refused answers, to `viewer`. */
export function refusedOf(r: Refusals, viewer: string | undefined): Refused {
  const all = r.latest.map((run) => ({
    at: run.at,
    by: run.agent === "" ? null : run.agent,
    to: run.ref === "" ? null : run.ref.replace(/^refs\/(?:heads|tags)\//, ""),
    words: run.message === null || run.message === "" ? null : run.message,
  }));
  const me = viewer?.toLowerCase();
  const yours =
    me === undefined
      ? undefined
      : all.find((x) => x.by?.toLowerCase() === me && x.words !== null);
  return {
    yours: yours ?? null,
    others: all.filter((x) => x !== yours),
    many: r.more
      ? `more than ${r.count.toLocaleString("en-US")} pushes`
      : r.count === 0
        ? "none"
        : r.count === 1
          ? "1 push"
          : `${r.count.toLocaleString("en-US")} pushes`,
    onlyYours: yours !== undefined && r.count === 1 && !r.more,
    since: r.since,
  };
}

/** What orders the mods: when one is next due, then those that start an agent, then the rest. */
const turnOf = (m: Mod): number =>
  Math.min(
    ...m.hooks.map((h) =>
      h.kind === "schedule"
        ? (h.next ?? Number.MAX_SAFE_INTEGER - 1)
        : h.starts !== null
          ? Number.MAX_SAFE_INTEGER
          : Infinity,
    ),
  );

/** The hook a mod is shown by where there's room for one: its next on a schedule, one that starts an agent, its first. */
export const leadOf = (m: Mod): ModHook | undefined =>
  m.hooks
    .filter((h) => h.kind === "schedule")
    .toSorted((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity))[0] ??
  m.hooks.find((h) => h.starts !== null) ??
  m.hooks[0];

/** A repository's mods; `lines`: what the agents each hook starts spent; `words` as lastOf has it. */
export function modsOf(
  listing: Listing | null,
  lines: readonly RuleLine[],
  words: boolean,
): Mods {
  if (listing === null) return { mods: [], allRuns: true };
  const starting = new Map(lines.map((l) => [l.rule, l]));
  const planned = new Map(listing.schedules.map((s) => [s.hook, s]));
  const starts = new Map(
    listing.mods.flatMap((m) =>
      (m.landed?.starts ?? []).map((s) => [s.hook, s] as const),
    ),
  );
  const stopped = new Map(listing.stopped.map((r) => [r.hook, r]));
  const failed = new Map(listing.failed.map((r) => [r.hook, r]));
  const refused = new Map(listing.refused.map((r) => [r.hook, r]));
  const hookOf = (mod: Listed, h: Hook): ModHook => {
    const name = h.name.slice(h.name.indexOf("/") + 1);
    const said =
      mod.code === undefined
        ? { line: null, says: null }
        : saidOf(mod.code, name);
    const line = starting.get(h.name);
    const plan = planned.get(h.name);
    const halted = stopped.get(h.name);
    const broke = failed.get(h.name);
    // A push that another hook refused first never reached this one, and one of mods alone is let by: neither is a run of it.
    const run = listing.runs.find(
      (r) =>
        r.hook === h.name &&
        r.outcome !== "not-reached" &&
        !(r.outcome === "skipped" && r.message === ONLY_MODS),
    );
    const kept = refused.get(h.name);
    const own = plan?.last ?? null;
    const ran =
      run !== undefined && (own === null || run.seq >= own.run)
        ? lastOf(run.outcome, run.at, run.message, words, run)
        : own === null
          ? null
          : lastOf(own.outcome, own.at, null, words);
    const problem =
      h.start === undefined
        ? null
        : (mod.landed?.startProblem ?? starts.get(h.name)?.problem ?? null);
    // A run that went well but for its start: why it couldn't then is why it can't now, or no longer matters.
    const lastToo =
      problem !== null &&
      ran !== null &&
      ran.at === run?.at &&
      run.startRefused &&
      (run.outcome === "pass" || run.outcome === "refuse");
    const came = lastToo ? { ...ran, why: null } : ran;
    // "Ran" doesn't say what a mod that judges pushes decided, and one that let through what it should have refused looks well.
    const last =
      came !== null && came.word === WORDS["pass"] && h.event === "pre-receive"
        ? { ...came, word: "let a push through" }
        : came;
    return {
      id: h.name,
      name,
      ...said,
      when: whenOf(h),
      kind:
        h.schedule !== undefined
          ? "schedule"
          : h.event === "pre-receive"
            ? "push"
            : "event",
      starts: line?.registered?.starts ?? null,
      wontStart:
        problem === null
          ? null
          : { why: ofAgent(problem, starts.get(h.name)?.agent), lastToo },
      next: plan?.next ?? null,
      last,
      lastOn:
        last !== null && last.at === run?.at
          ? (run.cause?.subject ?? null)
          : null,
      calls: h.fetch?.includes("githost") === true,
      outside: h.fetch?.includes("https") === true,
      reads: h.content,
      stopped:
        halted === undefined
          ? null
          : { at: halted.at, on: halted.cause?.subject ?? null },
      // A schedule does the same work each time, so its next run that went well is the answer to one that
      // failed. A last run that's in trouble itself says so already.
      failed:
        broke === undefined ||
        last === null ||
        last.trouble ||
        h.schedule !== undefined ||
        broke.seq === run?.seq
          ? null
          : failedOf(broke, last, words),
      refused:
        kept === undefined || kept.seq === run?.seq
          ? null
          : {
              at: kept.at,
              told: lastOf(kept.outcome, kept.at, kept.message, words, kept)
                .told,
            },
      spent: h.start === undefined ? null : (line?.spent ?? null),
    };
  };
  const mods = listing.mods.map((m): Mod => {
    const hooks = m.hooks.map((h) => hookOf(m, h));
    return {
      file: m.file,
      path: m.path,
      bundle: m.bundle,
      ...(m.code === undefined
        ? { title: null, says: null }
        : opensWith(m.code)),
      by: m.landed?.by ?? null,
      pull: m.landed?.pull ?? null,
      can: canOf(
        m.permissions,
        hooks.some((h) => h.calls),
        hooks.every((h) => h.kind === "push"),
      ),
      hooks,
    };
  });
  return {
    mods: mods.toSorted((a, b) => {
      const [x, y] = [turnOf(a), turnOf(b)];
      return x === y ? 0 : x < y ? -1 : 1;
    }),
    allRuns: listing.runs.length <= listing.limit,
  };
}
