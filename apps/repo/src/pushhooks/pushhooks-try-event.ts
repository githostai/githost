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
import { isHookEvent, type HookEvent } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import { isRefName } from "../refs/refs.ts";
import { rank, type Action } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody, withNames } from "../webhooks/webhooks-body.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import { nameOf } from "./pushhooks-about.ts";
import { movedBy, type Moved } from "./pushhooks-events.ts";

/** What a trial is on, as it's asked for. */
type TryOn =
  | { readonly schedule: true }
  | {
      /** An event in the log, by its place there, as an earlier trial's answer named it. */
      readonly id?: number | undefined;
      /** Which event, as a hook names it: `issues.labeled`. */
      readonly event?: string | undefined;
      /** The issue or pull request it's about. */
      readonly number?: number | undefined;
      /** The branch or tag a push moved, or its whole ref name. */
      readonly ref?: string | undefined;
      /** Whose act it is, by login; whoever asks, unless the event says. */
      readonly by?: string | undefined;
      /** Laid over the event's body: objects joined, anything else in place of what was there. */
      readonly payload?: Body | undefined;
    };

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
  const { id, event, number, ref, by, payload } = v;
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
    ...(typeof by === "string" ? { by } : {}),
    ...(payload === undefined ? {} : { payload }),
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

/** The newest event in the log that `on` describes, and which of GitHub's events it is. */
function findPast(
  context: Repo.Context,
  on: Exclude<TryOn, { schedule: true }>,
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
    if (w !== undefined) return { ev, w };
  }
  return undefined;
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
): Events.Val => ({
  seq: 0,
  at: Date.now(),
  type,
  actor: by,
  subject,
  payload: {},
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

/** A body for an event that hasn't happened here. ≤ 1 call, the names. */
async function makeUp(
  access: Repo.ContextAccess,
  event: string,
  on: Exclude<TryOn, { schedule: true }>,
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
        `no ${event} is in this repository's log to try it on. Make one up by saying what it's about in on.payload: {"${key}": ${base === "push" ? '"refs/heads/main"' : "{…}"}}`,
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
  const { roles } = await context.ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: [by.accountId],
  });
  return roles.some(
    (r) => r.accountId === by.accountId && rank(r.role) >= rank("write"),
  )
    ? "writer"
    : "stranger";
}

/**
 * The event `on` asks for. `mayRead` refuses whoever may not read what it's about, before any of it is
 * read out. The directory 1, the event's body ≤ 3, the Tenant 1.
 */
async function eventFor(
  access: Repo.ContextAccess,
  on: Exclude<TryOn, { schedule: true }>,
  asker: Repo.Actor,
  mayRead: (actions: readonly Action[]) => Promise<void>,
): Promise<Tried> {
  const { context } = access;
  if (on.event !== undefined) await mayRead(READS[baseOf(on.event)]);
  const named =
    on.by === undefined ? undefined : await whoOf(context, on.by, asker);
  const found = findPast(context, on, named?.accountId);
  let got: Pick<Tried, "ev" | "w" | "body">;
  if (found === undefined) {
    if (on.event === undefined || on.id !== undefined)
      return invalid(
        "on.id: no such event is in this repository's log, which keeps 90 days",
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
    past: found !== undefined,
    moved: w.event !== "push" ? null : movedIn(body),
  };
}

export type { Tried, TryOn };
export { eventFor, isObject, parseOn };
