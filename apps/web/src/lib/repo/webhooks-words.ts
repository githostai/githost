// The words the Settings › Webhooks pages use (githost#722), apart from the reads (webhooks.ts)
// so they can be tested alone.
import type * as Webhooks from "@githost/repo/webhooks";

/** Where a hook sends, as a reader scans it: the host and path, the scheme only when it isn't https. */
export function hookTarget(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.protocol === "https:" ? "" : `${u.protocol}//`}${u.host}${path}`;
  } catch {
    return url;
  }
}

/** The events a hook is sent, in GitHub's names: "every event" for `*`. */
export function eventsText(events: readonly string[]): string {
  if (events.includes("*")) return "every event";
  if (events.length === 0) return "no events";
  return events.join(", ");
}

/** How a delivery went, in the page's words. */
export interface Outcome {
  readonly ok: boolean;
  /** Whether the address answered at all: `code` is then its status, set as code. */
  readonly answered: boolean;
  /** "200", or "No answer" where the receiver never answered. */
  readonly code: string;
  /** Said beside a failure: the status line, or what stopped it. */
  readonly why: string | undefined;
}

/** A delivery is ok on a 2xx; 0 means the receiver never answered (refused, unreachable, timed out). */
export function outcomeOf(
  d: Pick<Webhooks.DeliverySummary, "statusCode" | "status">,
): Outcome {
  const ok = d.statusCode >= 200 && d.statusCode < 300;
  const status = d.status.trim();
  if (d.statusCode === 0)
    return {
      ok: false,
      answered: false,
      code: "No answer",
      why: status === "" ? undefined : status,
    };
  return {
    ok,
    answered: true,
    code: String(d.statusCode),
    why: ok || status === "" ? undefined : status,
  };
}

/** What a hook's last delivery says, for its row; undefined when it hasn't sent anything yet. */
export function lastDelivery(
  hook: Pick<Webhooks.Val, "lastResponse">,
): Outcome | undefined {
  const r = hook.lastResponse;
  if (r.status === "unused") return undefined;
  if (r.status === "active")
    return {
      ok: true,
      answered: r.code !== null,
      code: r.code === null ? "OK" : String(r.code),
      why: undefined,
    };
  const message = r.message?.trim() ?? "";
  const answered = r.code !== null && r.code !== 0;
  return {
    ok: false,
    answered,
    code: answered ? String(r.code) : "No answer",
    why: message === "" ? undefined : message,
  };
}

/** How long a failure is still news on a hook whose last delivery went well. */
const FAILED_LATELY_MS = 7 * 86_400_000;

/** When a delivery failed lately though the last one went well, for the hook's row; else undefined. */
export function failedLately(
  hook: Pick<Webhooks.Val, "lastResponse" | "lastFailedAt">,
  now: number,
): number | undefined {
  const at = hook.lastFailedAt;
  return at !== null &&
    hook.lastResponse.status === "active" &&
    now - at < FAILED_LATELY_MS
    ? at
    : undefined;
}

/** A delivery's event as GitHub names it: `issues.opened`, `push`, `ping`. */
export function eventOf(
  d: Pick<Webhooks.DeliverySummary, "event" | "action">,
): string {
  return d.action === null || d.action === ""
    ? d.event
    : `${d.event}.${d.action}`;
}

/** A body as stored, laid out to read: JSON indented, anything else as it came. */
export function bodyText(payload: string | null): string | undefined {
  if (payload === null || payload === "") return undefined;
  try {
    return JSON.stringify(JSON.parse(payload), null, 2);
  } catch {
    return payload;
  }
}

/** A cursor or id from the address, or undefined when it isn't one. */
export function deliveryParam(v: string | null): number | undefined {
  if (v === null || !/^[1-9][0-9]{0,15}$/.test(v)) return undefined;
  return Number(v);
}

/** What a hook's page is asked for: a page of its deliveries, only those that failed or went well, and one of them opened. */
export function hookAsked(url: URL): {
  readonly cursor: string | undefined;
  readonly open: number | undefined;
  readonly status: Webhooks.DeliveryKind | undefined;
} {
  const cursor = url.searchParams.get("cursor") ?? "";
  const status = url.searchParams.get("status");
  return {
    cursor: cursor === "" ? undefined : cursor,
    open: deliveryParam(url.searchParams.get("delivery")),
    status: status === "failure" || status === "success" ? status : undefined,
  };
}
