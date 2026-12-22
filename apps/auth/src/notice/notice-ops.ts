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

/** " Using the most: ada/scout ($20.10) and ada/planner ($11.00)."; "" when none is known here. */
function usingMost(
  context: Account.Context,
  used: readonly Inbound.UsageBy[],
): string {
  const named = used.flatMap((u) => {
    const spent = " (" + Budget.usdDown(u.micros) + ")";
    if ("codespace" in u) return ["codespace " + u.codespace + spent];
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
 * The payer crossed 80% or 100% of its plan's storage or CI minutes, or of the operator's monthly
 * limit on machine time (its Tenant's githost-usage-notice): its people are told, in main's words.
 * CI's once a level a month, and machine time's once a level for each limit it had that month, so a
 * raised one is heard of before it's reached too; storage's once a crossing, since its bytes can go back
 * under and over. A repeat is the same notice.
 */
function usage(
  context: Account.Context,
  n: Inbound.UsageNoticeMessage,
  now: number,
): void {
  const month = MONTHS[Number(n.period.slice(5, 7)) - 1] ?? n.period;
  const pct = Math.floor((n.used * 100) / n.included);
  if (n.metric === "machine") {
    record(
      context,
      "usage:machine:" +
        String(n.level) +
        ":" +
        n.period +
        ":" +
        String(n.included),
      n.level === 100
        ? context.entity.login +
            ": " +
            month +
            "'s machine time is used up (" +
            Budget.usd(n.included) +
            "). What runs on githost's machines saves its work and sleeps within about 20 minutes, until the month turns or the limit is raised. Agents can go on now on a computer of your own."
        : context.entity.login +
            ": " +
            Budget.usdDown(n.used) +
            " of the " +
            Budget.usd(n.included) +
            " limit on machine time for " +
            month +
            " (" +
            String(pct) +
            "%)." +
            usingMost(context, n.agents ?? []),
      null,
      now,
    );
    return;
  }
  const storage = n.metric === "storage";
  const [used, included] = storage
    ? [PlanConfig.formatBytes(n.used), PlanConfig.formatBytes(n.included)]
    : [String(n.used), String(n.included)];
  record(
    context,
    "usage:" +
      n.metric +
      ":" +
      String(n.level) +
      ":" +
      (storage ? String(n.at) : n.period),
    context.entity.login +
      (storage ? ": storage " : ": CI minutes ") +
      used +
      " of " +
      included +
      " (" +
      String(pct) +
      "%)" +
      (storage ? "" : " for " + month) +
      " on the " +
      n.plan +
      " plan." +
      (storage
        ? ""
        : " Agents and codespaces on githost's machines use them too.") +
      (n.level === 100
        ? storage
          ? " Pushes and uploads are refused once the account is past its grace; nothing stored is removed."
          : " Once the account is past its grace, no CI run, agent or codespace starts on githost's machines until the month turns or the plan has more. What's already running goes on, and nothing saved is lost."
        : ""),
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
    "'s access to a repository of " +
    entity.login +
    " ended, and the work they hadn't pushed from a codespace on it ";
  if (n.kind === "saved") {
    // Its codespace names the repository, so it's taken only as one of this account's.
    const [owner, name] = n.repository?.split("/") ?? [];
    const at =
      name !== undefined && owner?.toLowerCase() === entity.login.toLowerCase()
        ? "/" +
          encodeURIComponent(entity.login) +
          "/" +
          encodeURIComponent(name)
        : undefined;
    record(
      context,
      "codespace-save:" + n.ref + ":saved",
      n.login +
        "'s access to " +
        (at === undefined || name === undefined
          ? "a repository of " + entity.login
          : entity.login + "/" + name) +
        " ended, and the work they hadn't pushed from their codespace on it was saved there, at " +
        branch +
        ".",
      at === undefined
        ? ownersPage(entity)
        : at + "/tree/" + branch.split("/").map(encodeURIComponent).join("/"),
      now,
    );
    return;
  }
  record(
    context,
    "codespace-save:" + n.ref + ":" + n.kind,
    n.kind === "deleted"
      ? lead +
          "couldn't be saved to it at " +
          branch +
          ". The codespace was deleted with it."
      : lead +
          (n.kind === "soon" ? "still can't" : "couldn't") +
          " be saved to it at " +
          branch +
          ". githost tries again until the codespace is deleted with that work, " +
          inDays(n.at, now) +
          ". Letting the push through, or giving " +
          n.login +
          " access again, keeps it.",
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
 * page while more follow. A notice pruned meanwhile is dropped. Throws when a call fails, and the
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
          title: notice.title,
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
  peoplePage,
  planPage,
  codespaceSave,
  record,
  usage,
};
