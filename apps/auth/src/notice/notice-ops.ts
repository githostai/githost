// The notice aspect's ops: what a payer's people should hear about the account itself (billing's
// failed payment, a plan that lapsed), kept at the payer's Account and read there: GET /notice, the
// newest still current, and GET /notices, the list. Each
// notice is also delivered into its people's Inboxes (repo's POST /deliver, an AccountNotice
// thread keyed by its event), the person's own or an organization's owners, OWNERS_PAGE at a
// time, by the queue (notice-actor.ts).
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as Budget from "../budget/budget.ts";
import type * as Codespace from "../codespace/codespace.ts";
import * as PlanConfig from "@githost/lib/plan-config";
import type * as Plan from "../plan/plan.ts";
import { signService } from "../sign.ts";
import * as DeletionSql from "../deletion/deletion-sql.ts";
import * as DeletionWords from "../deletion/deletion-words.ts";
import * as NoticeSql from "./notice-sql.ts";

/** A notice is the account's current one for this long. */
const CURRENT_MS = 30 * 24 * 3600_000;

/** An organization's owners one notice/page delivers to. */
const OWNERS_PAGE = 8;

/** A notice/page's subrequests at most: the owners' page, and a delivery to each. */
const PAGE_COST = 1 + OWNERS_PAGE;

/** Most notices one page lists. */
const MAX_PAGE = 50;

/** The payer's plan page, where a notice links when it names none: a person's or an org's. */
function planPage(entity: Account.Val): string {
  return PlanConfig.planPage({
    login: entity.login,
    organization: entity.type === "Organization",
  });
}

/**
 * Tell the account's people `title`, once per `key` (a repeat is the same notice), linking to `url`
 * or the plan page. Synchronous: it's written in the stretch that decided it.
 */
function record(
  context: Account.Context,
  key: string,
  title: string,
  url: string | null,
  now: number,
): void {
  const { sql, entity } = context;
  if (
    !NoticeSql.insertNotice(sql, {
      noticeKey: key,
      title,
      url: url ?? planPage(entity),
      at: now,
    })
  )
    return;
  NoticeSql.pruneNotices(sql);
  // Its delivery, in the same stretch: queued, so a write that commits always delivers.
  QueueSql.enqueue(
    sql,
    { type: "notice/page", key, after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** A cent, micro-dollars. */
const CENT = 10_000;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * " Using the most: ada/scout ($20.10) and ada/planner ($11.00)."; "" when none is known here. One that used
 * less than a cent isn't named: it would read as $0.00.
 */
function usingMost(
  context: Account.Context,
  used: readonly Inbound.UsageBy[],
): string {
  const named = used.flatMap((u) => {
    if (u.micros < CENT) return [];
    const spent = " (" + Budget.usdDown(u.micros) + ")";
    if ("codespace" in u) return ["codespace " + u.codespace + spent];
    if ("workflow" in u)
      return [
        u.workflow.slice(u.workflow.lastIndexOf("/") + 1) +
          (u.repo === null
            ? ""
            : " in " + context.entity.login + "/" + u.repo) +
          spent,
      ];
    const name = AgentsSql.selectOwned(context.sql, u.id)?.name;
    return name === undefined
      ? []
      : [context.entity.login + "/" + name + spent];
  });
  const last = named.pop();
  if (last === undefined) return "";
  return (
    " Using the most: " +
    (named.length === 0 ? "" : named.join(", ") + " and ") +
    last +
    "."
  );
}

/**
 * What's said of a payer's use of a metric against its limit, by key: `limit:<metric>:<at>:<level>:<period>`,
 * `at` and the level padded, so a metric's last key is what was said of it last, and of two said in the
 * same millisecond, the one that warns. Level 0 settles what was said before.
 */
const LIMIT = "limit:";

interface LimitKey {
  readonly metric: string;
  readonly at: number;
  readonly level: number;
  readonly period: string;
}

const limitKey = (k: LimitKey): string =>
  LIMIT +
  [
    k.metric,
    String(k.at).padStart(15, "0"),
    String(k.level).padStart(3, "0"),
    k.period,
  ].join(":");

/** A limit's key read back; undefined for any other notice's. */
function limitKeyOf(key: string): LimitKey | undefined {
  if (!key.startsWith(LIMIT)) return undefined;
  const [metric = "", at, level, period = ""] = key
    .slice(LIMIT.length)
    .split(":");
  return { metric, at: Number(at), level: Number(level), period };
}

/** What was said last of `metric`; undefined when nothing was. */
function lastLimit(
  context: Account.Context,
  metric: string,
): LimitKey | undefined {
  const last = NoticeSql.selectLast(context.sql, LIMIT + metric + ":");
  return last === undefined ? undefined : limitKeyOf(last.noticeKey);
}

const monthOf = (period: string): string =>
  MONTHS[Number(period.slice(5, 7)) - 1] ?? period;

/** The month after `period` starts, ms. */
const nextMonth = (period: string): number =>
  Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 1);

/** " (82%)"; "" of nothing. */
const share = (used: number, included: number): string =>
  included === 0
    ? ""
    : " (" + String(Math.floor((used * 100) / included)) + "%)";

/** Machine time's words, after "<login>: ". */
function machineWords(
  context: Account.Context,
  n: Inbound.UsageNoticeMessage,
): string {
  const month = monthOf(n.period);
  if (n.included === null) return "machine time has no monthly limit now.";
  if (n.level === 100 && n.included === 0)
    return "a workflow run wasn't started, because the monthly limit on machine time is $0.00. Agents, codespaces and workflows share it, so none of them starts on githost's machines until the limit is raised. Agents and jobs can run on a computer of your own.";
  if (n.level === 100)
    return (
      month +
      "'s machine time is used up (" +
      Budget.usd(n.included) +
      "). What runs on githost's machines saves its work and sleeps within about 20 minutes, until the month turns or the limit is raised. No workflow job starts there until then either; one that's running finishes. Agents and jobs can go on now on a computer of your own."
    );
  const amount = Budget.usdDown(n.used) + " of the " + Budget.usd(n.included);
  if (n.level === 0)
    return (
      "machine time is at " +
      amount +
      " limit for " +
      month +
      " now" +
      share(n.used, n.included) +
      "."
    );
  return (
    amount +
    " limit on machine time for " +
    month +
    share(n.used, n.included) +
    ", which agents, codespaces and workflows share." +
    usingMost(context, n.agents ?? [])
  );
}

/** A plan's storage's words, or its CI minutes', after "<login>: ". */
function planWords(n: Inbound.UsageNoticeMessage): string {
  const storage = n.metric === "storage";
  const what = storage ? "storage" : "CI minutes";
  const be = storage ? " is " : " are ";
  if (n.included === null)
    return what + (storage ? " has" : " have") + " no limit now.";
  const amount = (n: number): string =>
    storage ? PlanConfig.formatBytes(n) : n.toLocaleString("en-US");
  const over = n.level === 0;
  return (
    what +
    (over ? be : " ") +
    amount(n.used) +
    " of " +
    amount(n.included) +
    (over ? " now" : "") +
    share(n.used, n.included) +
    (storage ? "" : " for " + monthOf(n.period)) +
    " on the " +
    n.plan +
    " plan." +
    (storage || over
      ? ""
      : " Agents and codespaces on githost's machines use them too.") +
    (n.level !== 100
      ? ""
      : storage
        ? " Pushes and uploads are refused once the account is past its grace; nothing stored is removed."
        : " Once the account is past its grace, no CI run, agent or codespace starts on githost's machines until the month turns or the plan has more. What's already running goes on, and nothing saved is lost.")
  );
}

/**
 * The payer crossed 80% or 100% of its plan's storage or CI minutes, or of the monthly limit on machine
 * time, or what was said of one is no longer true (its Tenant's githost-usage-notice): its people are
 * told, in main's words, on one line a metric in their Inboxes (deliverPage). The Tenant sends each once;
 * a repeat, or one older than what was said last, says nothing. A month's own is over when the month is.
 */
function usage(
  context: Account.Context,
  n: Inbound.UsageNoticeMessage,
  now: number,
): void {
  const last = lastLimit(context, n.metric);
  if (
    last !== undefined &&
    (limitKey(last) >= limitKey(n) || (last.level === 0 && n.level === 0))
  )
    return;
  record(
    context,
    limitKey(n),
    context.entity.login +
      ": " +
      (n.metric === "machine" ? machineWords(context, n) : planWords(n)),
    // The section of the page that has the limit (web's askOf offers it as a button).
    n.metric === "machine" ? planPage(context.entity) + "#machines" : null,
    now,
  );
  if (n.metric !== "storage" && n.level !== 0)
    QueueSql.ensure(
      context.sql,
      { type: "notice/over", metric: n.metric, period: n.period },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: nextMonth(n.period),
      },
    );
}

/** `period` is over: what was said of its machine time or CI minutes is settled, unless something newer was. */
function monthOver(
  context: Account.Context,
  metric: "machine" | "ci",
  period: string,
  now: number,
): void {
  const last = lastLimit(context, metric);
  if (last === undefined || last.level === 0 || last.period !== period) return;
  const at = nextMonth(period);
  const next = monthOf(new Date(at).toISOString());
  record(
    context,
    limitKey({ metric, at: Math.max(at, last.at + 1), level: 0, period }),
    context.entity.login +
      ": " +
      monthOf(period) +
      (metric === "machine"
        ? "'s machine time is over, and " + next + "'s counts from zero."
        : "'s CI minutes are over, and " + next + "'s count from zero."),
    null,
    now,
  );
}

const DAY_MS = 24 * 3600_000;

/** "in about 3 days", "in about a day". */
function inDays(at: number, now: number): string {
  const days = Math.max(1, Math.round((at - now) / DAY_MS));
  return "in about " + (days === 1 ? "a day" : String(days) + " days");
}

/**
 * At a repository's owner: a codespace on one of its repositories, whose person's access ended, had its unpushed
 * work saved there, told once with a link to the branch; or couldn't (codespace-keep-ops.ts). Its people are told as it first couldn't,
 * soon before the codespace goes, and as it goes, once each for that save; an organization's owners can
 * act while it's there: let the save through, or give the person access back. Its link is the owners'
 * list of codespaces, or for a person's own repository, their profile.
 */
function codespaceSave(
  context: Account.Context,
  n: Codespace.SaveNotice,
  now: number,
): void {
  const { entity } = context;
  const branch = n.ref.slice("refs/heads/".length);
  const lead =
    n.login +
    "'s access to " +
    (n.name === undefined
      ? "a repository of " + entity.login
      : entity.login + "/" + n.name) +
    " ended, and the work they hadn't pushed from a codespace on it ";
  if (n.kind === "saved") {
    record(
      context,
      "codespace-save:" +
        n.ref +
        (n.already === true ? ":already:" + String(n.at) : ":saved"),
      lead +
        (n.already === true ? "had already been" : "was") +
        " saved to it at " +
        branch +
        (n.more === undefined
          ? ""
          : " and " +
            String(n.more) +
            (n.more === 1 ? " more branch" : " more branches")) +
        ".",
      // An earlier save's branch may have been deleted since.
      n.name === undefined || n.already === true
        ? ownersPage(entity)
        : "/" +
            [entity.login, n.name, "tree", ...branch.split("/")]
              .map(encodeURIComponent)
              .join("/"),
      now,
    );
    return;
  }
  record(
    context,
    "codespace-save:" +
      n.ref +
      ":" +
      n.kind +
      (n.because === undefined ? "" : ":" + n.because),
    n.kind === "deleted"
      ? lead +
          "couldn't be saved to it at " +
          branch +
          ". The codespace was deleted with it."
      : lead +
          (n.kind === "soon" ? "still can't" : "couldn't") +
          " be saved to it at " +
          branch +
          (n.because === "storage"
            ? ", because " + entity.login + "'s storage is used up"
            : n.because === "secrets"
              ? ", because it has keys in it that push protection refuses"
              : n.because === "slow"
                ? ", because a large file in it took too long to send"
                : "") +
          ". githost tries again each day until the codespace is deleted with that work, " +
          inDays(n.at, now) +
          ". " +
          (n.because === "storage"
            ? "Freeing some storage, or giving "
            : n.because === "secrets"
              ? "Turning push protection off there until then, or giving "
              : n.because === "slow"
                ? "Giving "
                : "Letting the push through, or giving ") +
          n.login +
          (n.because === "slow"
            ? " access again keeps it."
            : " access again, keeps it."),
    ownersPage(entity),
    now,
  );
}

/** Where an organization's owners see codespaces on its repositories; for a person, their profile. */
const ownersPage = (entity: Account.Context["entity"]): string =>
  entity.type === "Organization"
    ? "/orgs/" + encodeURIComponent(entity.login) + "/settings/codespaces"
    : "/" + encodeURIComponent(entity.login);

/**
 * Who hears what's said to the account, a page at a time: a person, themself; an agent (a credential of
 * its found leaked), itself and its person; an organization, its owners after `after`, OWNERS_PAGE of
 * them (the Tenant's page, 1). `next`: where the next page starts, null when there's none.
 */
async function peoplePage(
  context: Account.Context,
  after: number,
): Promise<{
  readonly recipients: readonly number[];
  readonly next: number | null;
}> {
  const { entity, env } = context;
  if (entity.type === "User")
    return { recipients: [entity.accountId], next: null };
  if (entity.type === "Bot")
    return { recipients: [entity.accountId, entity.ownerId], next: null };
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: crypto.randomUUID(),
  });
  const page = await TenantClient.members(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: entity.accountId },
    { after, limit: OWNERS_PAGE, role: "owner" },
  );
  return { recipients: page.members.map((m) => m.accountId), next: page.next };
}

/**
 * Deliver notice `key` into its people's Inboxes: a person's own (1); an organization's owners
 * after `after`, OWNERS_PAGE of them (the Tenant's page, 1, and a delivery each), queueing the next
 * page while more follow. A notice pruned meanwhile is dropped, and so is a limit's once something newer
 * was said of that metric: each metric has one line, which says the latest and is settled when that's
 * that it's over. Throws when a call fails, and the
 * queue retries the page: each Inbox ignores an event it already has.
 */
async function deliverPage(
  context: Account.Context,
  key: string,
  after: number,
): Promise<void> {
  const { sql, entity, env } = context;
  const notice = NoticeSql.selectNotice(sql, key);
  if (notice === undefined) return;
  const limit = limitKeyOf(key);
  if (limit !== undefined) {
    const last = lastLimit(context, limit.metric);
    if (last !== undefined && limitKey(last) > key) return;
  }
  // Restored since: its end isn't coming any more.
  const ends = DeletionWords.isEndsKey(key)
    ? DeletionSql.selectMark(sql, entity.accountId)
    : undefined;
  if (
    DeletionWords.isEndsKey(key) &&
    (ends === undefined || DeletionWords.endsKey(ends) !== key)
  )
    return;
  const { recipients, next } = await peoplePage(context, after);
  for (const recipient of recipients) {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: recipient },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: recipient },
      {
        event: "notice:" + String(entity.accountId) + ":" + key,
        repo: null,
        subject: {
          type: "AccountNotice",
          ...(limit === undefined
            ? {}
            : { id: LIMIT + String(entity.accountId) + ":" + limit.metric }),
          title:
            ends === undefined
              ? notice.title
              : DeletionWords.endsWords(entity.login, ends, recipient),
          url: notice.url ?? planPage(entity),
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        ...(limit?.level === 0 ? { settled: true } : {}),
        at: notice.at,
      },
    );
  }
  if (next !== null)
    QueueSql.enqueue(
      sql,
      { type: "notice/page", key, after: next },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * The account's notices are the person's own, or an organization's owners' (its Tenant says, 1);
 * never an agent's. 403 otherwise.
 */
async function requireReader(access: Account.ContextAccess): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal !== undefined && principal.kind === "user") {
    if (entity.type === "User" && principal.id === entity.accountId) return;
    if (entity.type === "Organization") {
      const token = await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "members",
        aud: ["repo"],
        acting: { for: principal.id },
        rid: access.rid,
      });
      const which = await TenantClient.membersWhich(
        { TenantDomain: context.env.TenantDomain, token },
        { tenantId: entity.accountId },
        { ids: [principal.id] },
      );
      if (which.owners.includes(principal.id)) return;
    }
  }
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "An account's notices are its person's, or its organization's owners'",
  });
}

/** GET /notice: the newest notice of the last CURRENT_MS; null: none. */
async function current(
  access: Account.ContextAccess,
): Promise<Plan.NoticeView> {
  await requireReader(access);
  const [newest] = NoticeSql.selectNotices(access.context.sql, null, 1);
  return {
    notice:
      newest === undefined || newest.at < Date.now() - CURRENT_MS
        ? null
        : {
            key: newest.noticeKey,
            title: newest.title,
            url: newest.url,
            at: newest.at,
          },
  };
}

/** GET /notices?before=&limit=: newest first; `next` is the `before` of the next page. */
async function list(
  access: Account.ContextAccess,
  url: URL,
): Promise<Plan.NoticeList> {
  await requireReader(access);
  const before = url.searchParams.get("before");
  const limit = Number(url.searchParams.get("limit") ?? String(MAX_PAGE));
  if (
    (before !== null && !/^\d{1,16}$/.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "before: a time in ms; limit: 1 to " + String(MAX_PAGE),
    });
  const rows = NoticeSql.selectNotices(
    access.context.sql,
    before === null ? null : Number(before),
    limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    notices: page.map((n) => ({
      key: n.noticeKey,
      title: n.title,
      url: n.url,
      at: n.at,
    })),
    next: rows.length > limit ? (page.at(-1)?.at ?? null) : null,
  };
}

export {
  OWNERS_PAGE,
  PAGE_COST,
  current,
  deliverPage,
  list,
  monthOver,
  peoplePage,
  planPage,
  codespaceSave,
  record,
  usage,
};
