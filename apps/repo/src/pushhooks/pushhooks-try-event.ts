// What a mod is tried on (githost#880): an event that happened here, or one made up in its likeness.
//
// Asked for by name, an event is the newest of that name still in the log (about `number`, by `by`), so the
// hook sees what githost really sent. Where there's none it's made up: on an issue or a pull request that's
// here, its body is built by the webhook's own code; what only the event would say (which label) is asked
// for. `payload` is laid over either. Nobody has to be a second person to see what one would set off.
//
// Who did it is judged as they are here now: the log doesn't keep what they were then.
import {
  deliveryBody,
  WEBHOOK_EVENTS,
  type WebhookEvent,
  type WebhookEventName,
} from "@githost/github-shapes/webhooks";
import type { CodeActions } from "@githost/engine/contract";
import { isHookEvent, type HookEvent } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { isRefName, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { rank, type Action } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody, withNames } from "../webhooks/webhooks-body.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import { nameOf } from "./pushhooks-about.ts";
import { movedBy, type Moved } from "./pushhooks-events.ts";

/** What a trial is on, as it's asked for. */
type TryOn =
  | { readonly schedule: true }
  | FilesAsk
  | { readonly past: PastAsk }
  | {
      /** An event in the log, by its place there, as an earlier trial's answer named it. */
      readonly id?: number | undefined;
      /** Which event, as a hook names it: `issues.labeled`. */
      readonly event?: string | undefined;
      /** The issue or pull request it's about. */
      readonly number?: number | undefined;
      /** The branch or tag a push moved, or its whole ref name. */
      readonly ref?: string | undefined;
      /** A branch, pushed to `ref` (the default branch, unless it says) from where the two part: one not made yet. */
      readonly head?: string | undefined;
      /** Whose act it is, by login; whoever asks, unless the event says. */
      readonly by?: string | undefined;
      /** Laid over the event's body: objects joined, anything else in place of what was there. */
      readonly payload?: Body | undefined;
    };

/** A push to `ref` (the default branch, unless it says) that adds these files, made up whole: nothing of it is stored. */
interface FilesAsk {
  readonly files: readonly MadeFile[];
  readonly ref: string | undefined;
}

/** A file somebody made up: its text, or only how big it is. */
interface MadeFile {
  readonly path: string;
  readonly text: string | undefined;
  /** Bytes. */
  readonly size: number;
}

/** Every event of the last `days`, a few at each request: those before the event `before`, the last answer's `next`. */
interface PastAsk {
  readonly days: number;
  readonly before: number | undefined;
}

/** An event asked for by name, or by its place in the log. */
type OneEvent = Exclude<
  TryOn,
  { schedule: true } | { past: PastAsk } | FilesAsk
>;

type Body = Readonly<Record<string, unknown>>;

/** The event a trial's hooks hear. */
interface Tried {
  readonly ev: Events.Val;
  readonly by: Repo.Actor;
  readonly w: WebhookEvent;
  readonly body: Record<string, unknown>;
  readonly moved: Moved | null;
  readonly standing: Events.Standing;
  /** It happened: `ev` is the log's. */
  readonly past: boolean;
}

const OID = /^[0-9a-f]{40}$/;

/** Events read back over, newest first, to find one by its name. */
const LOOK_BACK = 1000;
/** Files one made-up push adds, and what their text comes to, at most. */
const FILES_MAX = 20;
const FILES_BYTES = 256 * 1024;
/** A file's text, at most, that a hook is given (pushhooks.rs SIDE). */
const TEXT_MAX = 64 * 1024;
/** Days the log keeps an event. */
const KEPT = 90;
/** Whom one page of past events asks the Tenant about, at most. */
const PEOPLE_MAX = 64;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const isObject = (v: unknown): v is Body =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** What githost says of an event itself, which `payload` can't. */
const OURS: Readonly<Record<string, string>> = {
  action: "name it in `event`, as issues.labeled",
  sender: "say whose act it is in `by`",
  repository: "it's this repository",
  organization: "it's this repository's",
};

function parseOn(v: unknown): TryOn {
  if (!isObject(v))
    return invalid(
      'on: what to try it on, as {"event": "issues.opened", "number": 12} or {"schedule": true}',
    );
  if (v.schedule === true) return { schedule: true };
  if (v.past !== undefined) return { past: parsePast(v.past) };
  if (v.files !== undefined) return parseFiles(v);
  const { id, number, ref, head, by, payload } = v;
  // The hooks that judge a push before it goes in are tried on the same push as those that hear of it after.
  const event =
    v.event === "pre-receive" || (v.event === undefined && head !== undefined)
      ? "push"
      : v.event;
  if (id === undefined && event === undefined)
    return invalid(
      'on: name an event a hook can hear, as {"event": "issues.opened"}, or say {"schedule": true}',
    );
  if (id !== undefined && (!Number.isSafeInteger(id) || Number(id) < 1))
    return invalid("on.id: an event's id, as an earlier trial's answer gave");
  if (event !== undefined && !(isHookEvent(event) && happens(event)))
    return invalid(
      `on.event: ${JSON.stringify(event).slice(0, 80)} isn't an event a hook hears after it happened; the guide lists them`,
    );
  if (
    number !== undefined &&
    (!Number.isSafeInteger(number) || Number(number) < 1)
  )
    return invalid("on.number: an issue's or a pull request's number");
  if (
    ref !== undefined &&
    (typeof ref !== "string" || !isRefName(wholeRef(ref)))
  )
    return invalid("on.ref: the branch or ref a push moved, as main");
  if (head !== undefined) {
    if (typeof head !== "string" || !isRefName(wholeRef(head)))
      return invalid("on.head: the branch to push, as my-branch");
    if (event !== "push" || id !== undefined || number !== undefined)
      return invalid(
        'on.head: a branch as it would be pushed, as {"event": "push", "ref": "main", "head": "my-branch"}',
      );
  }
  if (by !== undefined && (typeof by !== "string" || by === ""))
    return invalid("on.by: a login");
  if (payload !== undefined && !isObject(payload))
    return invalid(
      'on.payload: an object laid over the event\'s body, as {"label": {"name": "bug"}}',
    );
  for (const [key, why] of Object.entries(OURS))
    if (payload !== undefined && key in payload)
      return invalid(`on.payload: ${key} isn't yours to set: ${why}`);
  return {
    ...(typeof id === "number" ? { id } : {}),
    ...(typeof event === "string" ? { event } : {}),
    ...(typeof number === "number" ? { number } : {}),
    ...(typeof ref === "string" ? { ref: wholeRef(ref) } : {}),
    ...(typeof head === "string" ? { head: wholeRef(head) } : {}),
    ...(typeof by === "string" ? { by } : {}),
    ...(payload === undefined ? {} : { payload }),
  };
}

/** `on` with `files`: a push of its own, which nothing else in `on` but `ref` says more of. */
function parseFiles(v: Body): FilesAsk {
  const { files, ref } = v;
  const other = Object.keys(v).find(
    (k) => k !== "files" && k !== "ref" && k !== "event",
  );
  if (
    other !== undefined ||
    (v.event !== undefined && v.event !== "pre-receive" && v.event !== "push")
  )
    return invalid(
      'on.files: a push that adds them, with `ref` and nothing else, as {"files": [{"path": "notes.md", "text": "Hello"}]}',
    );
  if (
    ref !== undefined &&
    (typeof ref !== "string" || !isRefName(wholeRef(ref)))
  )
    return invalid("on.ref: the branch to push to, as main");
  if (!Array.isArray(files) || files.length === 0 || files.length > FILES_MAX)
    return invalid(`on.files: a list of 1 to ${String(FILES_MAX)} files`);
  const made = files.map(madeFile);
  if (new Set(made.map((f) => f.path)).size < made.length)
    return invalid("on.files: each path once");
  if (
    made.reduce((n, f) => n + (f.text === undefined ? 0 : f.size), 0) >
    FILES_BYTES
  )
    return invalid(
      `on.files: ${String(FILES_BYTES / 1024)} KiB of text at most. For a big file, say its size in bytes in place of its text: {"path": "video.mov", "size": 50000000}`,
    );
  return { files: made, ref: ref === undefined ? undefined : wholeRef(ref) };
}

function madeFile(v: unknown): MadeFile {
  const { path, text, size }: Body = isObject(v) ? v : {};
  if (
    typeof path !== "string" ||
    path.length > 1024 ||
    path.split("/").some((s) => s === "" || s === "." || s === "..")
  )
    return invalid("on.files: each has a path, as docs/notes.md");
  if (typeof text === "string" && size === undefined)
    return { path, text, size: new TextEncoder().encode(text).length };
  if (
    text === undefined &&
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size > TEXT_MAX
  )
    return { path, text: undefined, size };
  return invalid(
    `on.files: ${path.slice(0, 200)} has its text, or, where it's over ${String(TEXT_MAX / 1024)} KiB, its size in bytes in place of it`,
  );
}

function parsePast(v: unknown): PastAsk {
  const { days = 30, before }: Body = isObject(v)
    ? v
    : invalid('on.past: how far back to look, as {"days": 30}');
  if (!Number.isSafeInteger(days) || Number(days) < 1 || Number(days) > KEPT)
    return invalid(
      `on.past.days: 1 to ${String(KEPT)}, as long as events are kept`,
    );
  if (
    before !== undefined &&
    (!Number.isSafeInteger(before) || Number(before) < 1)
  )
    return invalid("on.past.before: the last answer's next");
  return {
    days: Number(days),
    before: before === undefined ? undefined : Number(before),
  };
}

const wholeRef = (ref: string): string =>
  ref.startsWith("refs/") ? ref : "refs/heads/" + ref;

/** Whether `event` tells of something that happened. */
const happens = (event: HookEvent): boolean =>
  event !== "pre-receive" && event !== "schedule";

/**
 * What someone must be let read to try a mod on an event: its body says it, and a hook can repeat it. Each
 * asks what the routes that read the same thing ask, so an event new to githost has to say here.
 */
const READS: Readonly<Record<WebhookEventName, readonly Action[]>> = {
  // Its body lists the open pull requests it's about.
  push: ["contents:read", "pulls:read"],
  create: ["contents:read"],
  delete: ["contents:read"],
  fork: ["contents:read"],
  status: ["checks:read"],
  issues: ["issues:read"],
  sub_issues: ["issues:read"],
  issue_dependencies: ["issues:read"],
  // A conversation's comments, an issue's or a pull request's.
  issue_comment: ["issues:read", "pulls:read"],
  pull_request: ["pulls:read"],
  pull_request_review: ["pulls:read"],
  pull_request_review_comment: ["pulls:read"],
  pull_request_review_thread: ["pulls:read"],
  release: ["contents:read"],
  repository: ["contents:read"],
  workflow_run: ["actions:read"],
  workflow_job: ["actions:read"],
  check_suite: ["checks:read"],
  check_run: ["checks:read"],
  label: ["issues:read"],
  milestone: ["issues:read"],
  branch_protection_rule: ["contents:read"],
  member: ["contents:read"],
  provenance: ["contents:read"],
  budget: ["issues:read"],
};

const baseOf = (event: string): WebhookEventName => {
  const base = event.split(".")[0] ?? "";
  return (
    Object.keys(WEBHOOK_EVENTS).find(
      (e): e is WebhookEventName => e === base,
    ) ?? invalid(`on.event: githost has no ${base}`)
  );
};

/** The number of the issue or pull request `ev` is about; undefined: neither. */
function numberOf(ev: Events.Val): number | undefined {
  const { kind, id } = ev.subject;
  if (kind === "issue" || kind === "pull") return Number(id);
  const n = ev.payload["issue"] ?? ev.payload["pull"];
  return typeof n === "number" ? n : undefined;
}

/**
 * Whether the issue or the comment `ev` is about has been deleted since. A comment's words are kept a while after, for
 * the webhook of its deletion, but no page shows them, so a trial doesn't read them out either.
 */
function isDeleted(
  { sql, entity }: Repo.Context,
  ev: Events.Val,
  event: string,
): boolean {
  const id = Number(ev.subject.id);
  if (event === "issues")
    return IssuesSql.select(sql, entity.repoId, id) === undefined;
  if (event === "issue_comment")
    return IssuesSql.selectComment(sql, entity.repoId, id) === undefined;
  if (event === "pull_request_review_comment")
    return PullsSql.selectReviewComment(sql, entity.repoId, id) === undefined;
  return false;
}

/** The newest event in the log that `on` describes, and which of GitHub's events it is. */
function findPast(
  context: Repo.Context,
  on: OneEvent,
  by: Repo.AccountId | undefined,
): Pick<Tried, "ev" | "w"> | undefined {
  const { sql } = context;
  const rows =
    on.id === undefined
      ? EventsSql.newest(sql, LOOK_BACK)
      : EventsSql.selectAfter(sql, on.id - 1, 1).filter((e) => e.seq === on.id);
  for (const ev of rows) {
    // What a mod, a workflow or githost itself did sets no hook off.
    if (ev.actor === null || ev.actor.accountId <= 0) continue;
    if (on.number !== undefined && numberOf(ev) !== on.number) continue;
    if (on.ref !== undefined && movedBy(ev)?.ref !== on.ref) continue;
    if (by !== undefined && ev.actor.accountId !== by) continue;
    const w = WebhooksEvents.githubEvents(ev).find(
      (x) =>
        on.event === undefined ||
        nameOf(x) === on.event ||
        x.event === on.event,
    );
    if (w !== undefined && !isDeleted(context, ev, w.event)) return { ev, w };
  }
  return undefined;
}

/**
 * What pushing the branch `head` to `ref` would move, from where the two part, so that what `ref` has had since doesn't
 * read as taken out by it. The engine 1.
 */
async function pushOf(
  context: Repo.Context,
  head: string,
  ref: string,
): Promise<Moved> {
  const { sql } = context;
  const nameOfRef = (r: string): string => r.replace(/^refs\/heads\//, "");
  const to = RefsSql.select(sql, head)?.oid;
  if (to === undefined)
    return invalid(`on.head: there's no branch ${nameOfRef(head)} here`);
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined) return { ref, old: ZERO_OID, new: to };
  const got = await context.ports.engine.code<CodeActions["compare"]["answer"]>(
    await grantWith(context, null, "code", []),
    "compare",
    { base: tip, head: to, page: 1, perPage: 1, files: false, hl: false },
  );
  if (!got.ok)
    return invalid(
      `on.head: githost couldn't compare ${nameOfRef(head)} with ${nameOfRef(ref)} (${got.message})`,
    );
  const base = got.value.mergeBase ?? tip;
  if (base === to)
    return invalid(
      `on.head: ${nameOfRef(ref)} already has all of ${nameOfRef(head)}, so there's nothing to push`,
    );
  return { ref, old: base, new: to };
}

/** What an action says beside its issue or pull request: the field, and how to give it. */
const NEEDS: Readonly<Record<string, readonly [field: string, as: string]>> = {
  labeled: ["label", '{"label": {"name": "bug"}}'],
  unlabeled: ["label", '{"label": {"name": "bug"}}'],
  assigned: ["assignee", '{"assignee": {"login": "ines"}}'],
  unassigned: ["assignee", '{"assignee": {"login": "ines"}}'],
  milestoned: ["milestone", '{"milestone": {"title": "v1"}}'],
  demilestoned: ["milestone", '{"milestone": {"title": "v1"}}'],
  review_requested: [
    "requested_reviewer",
    '{"requested_reviewer": {"login": "ines"}}',
  ],
  review_request_removed: [
    "requested_reviewer",
    '{"requested_reviewer": {"login": "ines"}}',
  ],
};

/** `b` laid over `a`: objects joined, anything else `b`'s. */
function laidOver(a: unknown, b: unknown): unknown {
  if (!isObject(a) || !isObject(b)) return b;
  const out = new Map(Object.entries(a));
  for (const [k, v] of Object.entries(b))
    out.set(k, out.has(k) ? laidOver(out.get(k), v) : v);
  return Object.fromEntries(out);
}

const CONVERSATIONS: readonly string[] = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
];

/** A made-up event `w` by `by`: a row the log doesn't have. */
const madeUp = (
  by: Repo.Actor,
  subject: Events.Subject,
  type: Events.Type,
  payload: Events.Val["payload"] = {},
): Events.Val => ({
  seq: 0,
  at: Date.now(),
  type,
  actor: by,
  subject,
  payload,
});

/** Which of an event's actions: `event`'s, which has to say where there are several. */
function actionOf(event: string, base: WebhookEventName): string | null {
  const actions: readonly string[] = WEBHOOK_EVENTS[base];
  const action = event.split(".").slice(1).join(".");
  if (actions.length === 0) return null;
  return action === ""
    ? invalid(
        `on.event: nothing like ${base} is in this repository's log to try it on. Say which to make up: ${actions.map((a) => `${base}.${a}`).join(", ")}`,
      )
    : action;
}

/** A push of a branch that hasn't been made: its event, whose body is built as one that has. */
async function aPush(
  context: Repo.Context,
  head: string,
  ref: string | undefined,
  by: Repo.Actor,
): Promise<Pick<Tried, "ev" | "w">> {
  const moved = await pushOf(
    context,
    head,
    ref ?? wholeRef(context.entity.defaultBranch),
  );
  return {
    ev: madeUp(by, { kind: "ref", id: moved.ref }, "refs.pushed", {
      ...moved,
      forced: false,
      reason: "push",
    }),
    w: { event: "push", action: null },
  };
}

/** A body for an event that hasn't happened here. ≤ 1 call, the names. */
async function makeUp(
  access: Repo.ContextAccess,
  event: string,
  on: OneEvent,
  by: Repo.Actor,
): Promise<Pick<Tried, "ev" | "w" | "body">> {
  const { context } = access;
  const base = baseOf(event);
  const w: WebhookEvent = { event: base, action: actionOf(event, base) };
  const payload = on.payload ?? {};
  if (!CONVERSATIONS.includes(base)) {
    // Its subject is all in the payload: nothing here to build it from.
    const key = base === "push" ? "ref" : MAIN[base];
    if (key !== undefined && !(key in payload))
      return invalid(
        `no ${event} is in this repository's log to try it on. ${base === "push" ? 'Name a branch to try pushing, as {"event": "push", "head": "my-branch"}, or make' : "Make"} one up by saying what it's about in on.payload: {"${key}": ${base === "push" ? '"refs/heads/main"' : "{…}"}}`,
      );
    const ev = madeUp(
      by,
      { kind: "repo", id: String(context.entity.repoId) },
      "repo.edited",
    );
    const body = await withNames(context, (s) =>
      deliveryBody(
        s,
        WebhooksEvents.eventFacts(ev),
        w,
        context.entity,
        payload,
      ),
    );
    return { ev, w, body };
  }
  const { number } = on;
  if (number === undefined)
    return invalid(
      `no ${event} is in this repository's log to try it on. Say which issue or pull request to make one up on, as on.number`,
    );
  const need = NEEDS[w.action ?? ""];
  if (need !== undefined && !(need[0] in payload))
    return invalid(
      `no ${event} is in this repository's log about #${String(number)}, and a made-up one has to say which: on.payload, as ${need[1]}`,
    );
  // Comments and reviews are built on their conversation's own shape.
  const onPull = base.startsWith("pull_request");
  const ev = madeUp(
    by,
    { kind: onPull ? "pull" : "issue", id: String(number) },
    onPull ? "pulls.edited" : "issues.edited",
  );
  const own = base === "issues" || base === "pull_request";
  const got = await eventBody(access, ev, WebhooksEvents.eventFacts(ev), {
    event: onPull ? "pull_request" : "issues",
    action: own ? w.action : "edited",
  });
  const about = onPull ? "pull_request" : "issue";
  if (!isObject(got[about]))
    return invalid(
      `on.number: there's no ${onPull ? "pull request" : "issue"} #${String(number)} here`,
    );
  if (base === "issues" && "pull_request" in got[about])
    return invalid(
      `on.number: #${String(number)} is a pull request, whose events are pull_request's`,
    );
  if (own) return { ev, w, body: withLabel(w, got, about, payload) };
  const { changes: _, number: __, ...kept } = got;
  const now = new Date(ev.at).toISOString();
  const said = {
    id: 0,
    user: got["sender"],
    body: "Made up to try a mod.",
    created_at: now,
    updated_at: now,
  };
  return {
    ev,
    w,
    body: {
      ...kept,
      action: w.action,
      ...(base === "pull_request_review"
        ? { review: { ...said, state: "commented", submitted_at: now } }
        : { comment: said }),
    },
  };
}

/** A labeled issue has the label by then, as the real event's body says. */
function withLabel(
  w: WebhookEvent,
  got: Record<string, unknown>,
  about: string,
  payload: Body,
): Record<string, unknown> {
  const subject = got[about];
  const { label } = payload;
  if (w.action !== "labeled" || !isObject(subject) || !isObject(label))
    return got;
  const labels: readonly unknown[] = Array.isArray(subject["labels"])
    ? subject["labels"]
    : [];
  return labels.some((l) => isObject(l) && l["name"] === label["name"])
    ? got
    : { ...got, [about]: { ...subject, labels: [...labels, label] } };
}

/** The field each event's body has its subject in, for those a payload has to give whole. */
const MAIN: Partial<Record<WebhookEventName, string>> = {
  create: "ref",
  delete: "ref",
  fork: "forkee",
  status: "state",
  sub_issues: "sub_issue",
  issue_dependencies: "blocked_issue",
  pull_request_review_thread: "thread",
  release: "release",
  workflow_run: "workflow_run",
  workflow_job: "workflow_job",
  check_suite: "check_suite",
  check_run: "check_run",
  label: "label",
  milestone: "milestone",
  branch_protection_rule: "rule",
  member: "member",
  budget: "issue",
};

/** What a made-up push moved, when its payload says it whole. */
function movedIn(body: Body): Moved | null {
  const { ref, before, after } = body;
  return typeof ref === "string" &&
    isRefName(ref) &&
    typeof before === "string" &&
    OID.test(before) &&
    typeof after === "string" &&
    OID.test(after)
    ? { ref, old: before, new: after }
    : null;
}

/** Whether what a build ran came from another repository: a hook hears it as a stranger's. */
function isForeign(repoId: number, base: string, body: Body): boolean {
  const run = body[base];
  const head = isObject(run) ? run["head_repository"] : undefined;
  return isObject(head) && head["id"] !== repoId;
}

/** `by`'s account: whoever asks when nobody is named. The directory 1. */
async function whoOf(
  context: Repo.Context,
  by: string | undefined,
  asker: Repo.Actor,
): Promise<Repo.Actor> {
  if (by === undefined) return asker;
  const login = by.toLowerCase();
  const slash = login.indexOf("/");
  const owner = slash === -1 ? undefined : login.slice(0, slash);
  const ids = await context.ports.directory.ids(
    owner === undefined ? [login] : [login, owner],
  );
  const accountId = ids.get(login);
  if (accountId === undefined)
    return invalid(`on.by: nobody here is called ${by.slice(0, 200)}`);
  return {
    accountId,
    ownerId: owner === undefined ? null : (ids.get(owner) ?? null),
  };
}

/** What `by` is here now, for the hooks that hear only those who can write: the Tenant 1. */
async function standingNow(
  context: Repo.Context,
  by: Repo.Actor,
  asker: Repo.Actor,
): Promise<Events.Standing> {
  const { entity } = context;
  // Whoever asks has just been let in as someone who can write here.
  if (by.accountId === asker.accountId || by.accountId === entity.ownerId)
    return "writer";
  return (await writersAmong(context, [by.accountId])).has(by.accountId)
    ? "writer"
    : "stranger";
}

/** Those of `accounts` who can write here now: the Tenant 1, none for nobody. */
async function writersAmong(
  context: Repo.Context,
  accounts: readonly Repo.AccountId[],
): Promise<ReadonlySet<Repo.AccountId>> {
  if (accounts.length === 0) return new Set();
  const { entity } = context;
  const { roles } = await context.ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts,
  });
  return new Set(
    roles.flatMap((r) => (rank(r.role) >= rank("write") ? [r.accountId] : [])),
  );
}

/**
 * The event `on` asks for. `mayRead` refuses whoever may not read what it's about, before any of it is
 * read out. The directory 1, a branch that isn't pushed yet 1, the event's body ≤ 3, the Tenant 1.
 */
async function eventFor(
  access: Repo.ContextAccess,
  on: OneEvent,
  asker: Repo.Actor,
  mayRead: (actions: readonly Action[]) => Promise<void>,
): Promise<Tried> {
  const { context } = access;
  if (on.event !== undefined) await mayRead(READS[baseOf(on.event)]);
  const named =
    on.by === undefined ? undefined : await whoOf(context, on.by, asker);
  const past =
    on.head === undefined ? findPast(context, on, named?.accountId) : undefined;
  const found =
    on.head === undefined
      ? past
      : await aPush(context, on.head, on.ref, named ?? asker);
  let got: Pick<Tried, "ev" | "w" | "body">;
  if (found === undefined) {
    if (on.event === undefined || on.id !== undefined)
      return invalid(
        "on.id: no such event is in this repository's log, which keeps 90 days, or what it was about has been deleted",
      );
    got = await makeUp(access, on.event, on, named ?? asker);
  } else {
    await mayRead(READS[baseOf(found.w.event)]);
    got = {
      ...found,
      body: await eventBody(
        access,
        found.ev,
        WebhooksEvents.eventFacts(found.ev),
        found.w,
      ),
    };
  }
  const { ev, w } = got;
  const by = ev.actor ?? asker;
  const laid = laidOver(got.body, on.payload ?? {});
  const body = isObject(laid) ? { ...laid } : {};
  const standing = isForeign(context.entity.repoId, w.event, body)
    ? "stranger"
    : await standingNow(context, by, asker);
  return {
    ev,
    by,
    w,
    body,
    standing,
    past: past !== undefined,
    moved: w.event !== "push" ? null : movedIn(body),
  };
}

/** What an event says before its body is built. */
type Heading = Omit<Tried, "body">;

/** A page of the past's events, newest first. */
interface PastPage {
  readonly events: readonly Heading[];
  /** `before` for the next page; null: that was the last. */
  readonly next: number | null;
  /** How far back this page looked. */
  readonly through: number;
}

/**
 * The next `most` events of the last `on.days` that `hears`, looking at LOOK_BACK rows and PEOPLE_MAX people
 * at most: so a page can come back short, or empty, with more to ask for. The Tenant 1.
 */
async function pastPage(
  context: Repo.Context,
  on: PastAsk,
  asker: Repo.Actor,
  most: number,
  hears: (h: Heading) => boolean,
): Promise<PastPage> {
  const now = Date.now();
  const since = now - on.days * 86_400_000;
  const rows = EventsSql.selectBefore(context.sql, on.before, LOOK_BACK);
  const known = new Set([asker.accountId, context.entity.ownerId]);
  const people = new Set<Repo.AccountId>();
  const found: Heading[] = [];
  let next = rows.last;
  let through = rows.last === null ? since : (rows.events.at(-1)?.at ?? now);
  for (const ev of rows.events) {
    if (ev.at < since) {
      next = null;
      through = since;
      break;
    }
    const by = ev.actor;
    // What a mod, a workflow or githost itself did sets no hook off.
    if (by !== null && by.accountId > 0) {
      const heard = WebhooksEvents.githubEvents(ev)
        .map((w): Heading => ({
          ev,
          by,
          w,
          moved: w.event === "push" ? movedBy(ev) : null,
          standing: "writer",
          past: true,
        }))
        .filter(hears);
      if (heard.length > 0 && !known.has(by.accountId)) {
        if (people.size === PEOPLE_MAX && !people.has(by.accountId)) {
          next = ev.seq + 1;
          through = ev.at;
          break;
        }
        people.add(by.accountId);
      }
      found.push(...heard);
    }
  }
  const writers = await writersAmong(context, [...people]);
  const events: Heading[] = [];
  for (const h of found) {
    const standing =
      known.has(h.by.accountId) || writers.has(h.by.accountId)
        ? "writer"
        : "stranger";
    const as: Heading = { ...h, standing };
    if (!hears(as)) continue;
    // Never part of what one row says: the next page starts at a whole one.
    if (events.length >= most && events.at(-1)?.ev.seq !== h.ev.seq)
      return { events, next: h.ev.seq + 1, through: h.ev.at };
    events.push(as);
  }
  return { events, next, through };
}

/** `h` with its body, read as things are now; undefined: what it was about is gone. ≤ 3 calls. */
async function pastEvent(
  access: Repo.ContextAccess,
  h: Heading,
): Promise<Tried | undefined> {
  if (isDeleted(access.context, h.ev, h.w.event)) return undefined;
  const body = await eventBody(
    access,
    h.ev,
    WebhooksEvents.eventFacts(h.ev),
    h.w,
  );
  if (
    CONVERSATIONS.includes(h.w.event) &&
    !isObject(
      body[h.w.event.startsWith("pull_request") ? "pull_request" : "issue"],
    )
  )
    return undefined;
  return {
    ...h,
    body,
    standing: isForeign(access.context.entity.repoId, h.w.event, body)
      ? "stranger"
      : h.standing,
  };
}

/** What trying a mod on every event of `events` takes, each asked once. */
const readsOfAll = (events: readonly string[]): readonly Action[] => [
  ...new Set(events.flatMap((e) => READS[baseOf(e)])),
];

export type { FilesAsk, Heading, OneEvent, PastAsk, Tried, TryOn };
export {
  eventFor,
  happens,
  isObject,
  parseOn,
  pastEvent,
  pastPage,
  readsOfAll,
  TEXT_MAX,
  wholeRef,
};
