// A repository's webhooks and their deliveries for its Settings › Webhooks pages (githost#722): the reads,
// on the viewer's seal; their words are in webhooks-words.ts. The Repo decides who may (hooks:admin) and answers
// anyone else as if there were no hook, so a page checks lib/can.ts first and says why it's shut.
//
// Bounds, in subrequests: hooksList 1 (the hooks); hookPage 2 (the hook, a page of its deliveries), and 1
// more with a delivery opened; hookOne, addHook, changeHook, removeHook, pingOne and redeliverOne 1 each.
import { HttpError } from "@githost/lib/http-error";
import type * as Webhooks from "@githost/repo/webhooks";
import * as WebhooksClient from "@githost/repo/webhooks-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import type { FoundRepo } from "./page";

/** Deliveries a hook's page lists at a time, as GitHub's own page does. */
export const DELIVERIES_SHOWN = 30;

/** Every webhook of the repository, oldest first. */
export async function hooksList(
  s: Services,
  found: FoundRepo,
): Promise<readonly Webhooks.Val[]> {
  return onRepo(s, "webhooks", (a) =>
    WebhooksClient.listHooks(a, found.repoId),
  );
}

export interface HookPage {
  readonly hook: Webhooks.Val;
  readonly deliveries: readonly Webhooks.DeliverySummary[];
  /** The cursor of the next, older page; undefined at the end. */
  readonly older: string | undefined;
  /** The delivery asked for by `open`, with its request and response; undefined when none was asked or it's gone. */
  readonly opened: Webhooks.DeliveryVal | undefined;
}

/** One hook with a page of its deliveries, newest first; undefined when there's no such hook. */
export async function hookPage(
  s: Services,
  found: FoundRepo,
  webhookId: number,
  page: {
    readonly cursor: string | undefined;
    readonly open: number | undefined;
  },
): Promise<HookPage | undefined> {
  const hook = await onRepo(s, "webhook", (a) =>
    WebhooksClient.getHook(a, found.repoId, webhookId),
  ).catch(gone);
  if (hook === undefined) return undefined;
  const open = page.open;
  const [listed, opened] = await Promise.all([
    onRepo(s, "webhook deliveries", (a) =>
      WebhooksClient.listDeliveries(a, found.repoId, webhookId, {
        limit: DELIVERIES_SHOWN,
        cursor: page.cursor ?? null,
      }),
    ),
    open === undefined
      ? Promise.resolve(undefined)
      : onRepo(s, "webhook delivery", (a) =>
          WebhooksClient.getDelivery(a, found.repoId, webhookId, open),
        ).catch(gone),
  ]);
  return {
    hook,
    deliveries: listed.items,
    older: listed.next ?? undefined,
    opened,
  };
}

/** A 404 is "not there"; anything else is the page's error. */
function gone(e: unknown): undefined {
  if (e instanceof HttpError && e.status === 404) return undefined;
  throw e;
}

/** Send a delivery again, as it was first sent: 1 subrequest. The Repo allows a hook a few an hour. */
export async function redeliverOne(
  s: Services,
  found: FoundRepo,
  webhookId: number,
  deliveryId: number,
): Promise<void> {
  await onRepo(s, "webhook redelivery", (a) =>
    WebhooksClient.redeliver(a, found.repoId, webhookId, deliveryId),
  );
}

/** A new hook, which the Repo pings when it's on: 1 subrequest. */
export async function addHook(
  s: Services,
  found: FoundRepo,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return onRepo(s, "webhook add", (a) =>
    WebhooksClient.createHook(a, found.repoId, write),
  );
}

/** A change to a hook, absent fields kept: 1 subrequest. */
export async function changeHook(
  s: Services,
  found: FoundRepo,
  webhookId: number,
  write: Webhooks.Write,
): Promise<Webhooks.Val> {
  return onRepo(s, "webhook change", (a) =>
    WebhooksClient.updateHook(a, found.repoId, webhookId, write),
  );
}

/** A hook and its deliveries, gone: 1 subrequest. */
export async function removeHook(
  s: Services,
  found: FoundRepo,
  webhookId: number,
): Promise<void> {
  await onRepo(s, "webhook delete", (a) =>
    WebhooksClient.deleteHook(a, found.repoId, webhookId),
  );
}

/** Ping a hook, as GitHub's Ping does: 1 subrequest, and one of the hour's few asks. */
export async function pingOne(
  s: Services,
  found: FoundRepo,
  webhookId: number,
): Promise<void> {
  await onRepo(s, "webhook ping", (a) =>
    WebhooksClient.pingHook(a, found.repoId, webhookId),
  );
}

/** One hook alone, for its change form; undefined when there's none: 1 subrequest. */
export async function hookOne(
  s: Services,
  found: FoundRepo,
  webhookId: number,
): Promise<Webhooks.Val | undefined> {
  return onRepo(s, "webhook", (a) =>
    WebhooksClient.getHook(a, found.repoId, webhookId),
  ).catch(gone);
}
