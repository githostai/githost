// Webhooks and their deliveries for the pages under Settings › Webhooks, a repository's (githost#722) and an
// organization's (githost#604): the reads and changes, on the viewer's seal; their words are in
// webhooks-words.ts. Whoever keeps the hooks decides who may: a repository answers anyone but its
// administrators as if there were none, an organization anyone but its owners.
//
// Bounds, in subrequests: hooksList 1 (the hooks); hookPage 2 (the hook, a page of its deliveries), 1 more
// with a delivery opened and, for an organization's, 1 for the names of the deliveries' repositories; hookOne,
// addHook, changeHook, removeHook, pingOne and redeliverOne 1 each.
import { reposByNamesAndIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Webhooks from "@githost/repo/webhooks";
import * as WebhooksClient from "@githost/repo/webhooks-client";
import type { OrgRef } from "../account/orgs";
import { orgSettingsPath, repoSettingsPath } from "../format";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** Deliveries a hook's page lists at a time, as GitHub's own page does. */
export const DELIVERIES_SHOWN = 30;

/** Whose webhooks a page is about. */
export interface HooksOf {
  /** `owner/name`, or the organization's login. */
  readonly name: string;
  /** Its list's page. */
  readonly list: string;
  /** Every repository of an organization's, not one repository's own. */
  readonly org: boolean;
  /** One call about them, counted as `what`. */
  readonly ask: <T>(
    what: string,
    call: (keeper: WebhooksClient.Keeper) => Promise<T>,
  ) => Promise<T>;
  /** `owner/name` of each repository in `ids` that's still there. */
  readonly named: (
    ids: readonly number[],
  ) => Promise<ReadonlyMap<number, string>>;
}

export const repoHooks = (s: Services, found: FoundRepo): HooksOf => ({
  name: found.detail.name,
  list: repoSettingsPath(found.detail.name, "hooks"),
  org: false,
  ask: (what, call) =>
    onRepo(s, what, (a) => call(WebhooksClient.ofRepo(a, found.repoId))),
  named: () => Promise.resolve(new Map()),
});

export const orgHooks = (s: Services, org: OrgRef): HooksOf => ({
  name: org.login,
  list: `${orgSettingsPath(org.login)}/hooks`,
  org: true,
  ask: (what, call) =>
    s.withSeal(async (on) => {
      s.budget.spend(`organization's ${what}`);
      return call(
        WebhooksClient.ofOrg(
          {
            TenantDomain: (await s.env()).TenantDomain,
            token: on ?? undefined,
          },
          { tenantId: org.id },
        ),
      );
    }),
  async named(ids) {
    if (ids.length === 0) return new Map();
    s.budget.spend("directory repositories by id");
    const { byId } = await reposByNamesAndIds(await s.directory(), [], ids);
    return new Map(
      [...byId].map(([id, r]) => [id, `${r.owner}/${r.name}`] as const),
    );
  },
});

/** Every webhook, oldest first. */
export const hooksList = (of: HooksOf): Promise<readonly Webhooks.Val[]> =>
  of.ask("webhooks", (k) => WebhooksClient.listHooks(k));

export interface HookPage {
  readonly hook: Webhooks.Val;
  readonly deliveries: readonly Webhooks.DeliverySummary[];
  /** The cursor of the next, older page; undefined at the end. */
  readonly older: string | undefined;
  /** The delivery asked for by `open`, with its request and response; undefined when none was asked or it's gone. */
  readonly opened: Webhooks.DeliveryVal | undefined;
  /** The deliveries' repositories, for an organization's hook; one that's gone has no name. */
  readonly repos: ReadonlyMap<number, string>;
}

/** One hook with a page of its deliveries, newest first, all or one kind; undefined when there's no such hook. */
export async function hookPage(
  of: HooksOf,
  webhookId: number,
  page: {
    readonly cursor: string | undefined;
    readonly open: number | undefined;
    readonly status: Webhooks.DeliveryKind | undefined;
  },
): Promise<HookPage | undefined> {
  const hook = await hookOne(of, webhookId);
  if (hook === undefined) return undefined;
  const open = page.open;
  const [listed, opened] = await Promise.all([
    of.ask("webhook deliveries", (k) =>
      WebhooksClient.listDeliveries(k, webhookId, {
        limit: DELIVERIES_SHOWN,
        cursor: page.cursor ?? null,
        status: page.status,
      }),
    ),
    open === undefined
      ? Promise.resolve(undefined)
      : of
          .ask("webhook delivery", (k) =>
            WebhooksClient.getDelivery(k, webhookId, open),
          )
          .catch(gone),
  ]);
  return {
    hook,
    deliveries: listed.items,
    older: listed.next ?? undefined,
    opened,
    repos: await of.named([
      ...new Set(
        listed.items.flatMap((d) => (d.repoId === null ? [] : [d.repoId])),
      ),
    ]),
  };
}

/** A 404 is "not there"; anything else is the page's error. */
function gone(e: unknown): undefined {
  if (e instanceof HttpError && e.status === 404) return undefined;
  throw e;
}

/** Send a delivery again, as it was first sent. A hook is allowed a few an hour. */
export const redeliverOne = (
  of: HooksOf,
  webhookId: number,
  deliveryId: number,
): Promise<void> =>
  of.ask("webhook redelivery", (k) =>
    WebhooksClient.redeliver(k, webhookId, deliveryId),
  );

/** A new hook, pinged when it's on. */
export const addHook = (
  of: HooksOf,
  write: Webhooks.Write,
): Promise<Webhooks.Val> =>
  of.ask("webhook add", (k) => WebhooksClient.createHook(k, write));

/** A change to a hook, absent fields kept. */
export const changeHook = (
  of: HooksOf,
  webhookId: number,
  write: Webhooks.Write,
): Promise<Webhooks.Val> =>
  of.ask("webhook change", (k) =>
    WebhooksClient.updateHook(k, webhookId, write),
  );

/** A hook and its deliveries, gone. */
export const removeHook = (of: HooksOf, webhookId: number): Promise<void> =>
  of.ask("webhook delete", (k) => WebhooksClient.deleteHook(k, webhookId));

/** Ping a hook, as GitHub's Ping does: one of the hour's few asks. */
export const pingOne = (of: HooksOf, webhookId: number): Promise<void> =>
  of.ask("webhook ping", (k) => WebhooksClient.pingHook(k, webhookId));

/** One hook alone; undefined when there's none. */
export const hookOne = (
  of: HooksOf,
  webhookId: number,
): Promise<Webhooks.Val | undefined> =>
  of.ask("webhook", (k) => WebhooksClient.getHook(k, webhookId)).catch(gone);
