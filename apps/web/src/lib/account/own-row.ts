// An agent's own row in its home, for its page (repo's listing, which Home and the Agents list read): what the agent's
// Account doesn't know of itself. That whoever it answers to wrote to it before it stopped (githost#1067), and whether
// its machine is still up once its session has ended (githost#902).
import type * as Page from "@githost/auth/page";
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { onTenant } from "./on-tenant";
import { isCurrent, partOrNull } from "./page-parts";

export type OwnRow = Pick<Tenant.Listing.Listed, "held" | "machine">;

/** Whoever it answers to has written to it, and with its goal still open it needs nobody. */
export interface Written {
  /** When, where its row keeps that: null for a word that came once it had already stopped. */
  readonly at: number | null;
}

/** Null where it isn't the viewer's to read, or couldn't be read: the page then says what its Account knows. Calls: 1. */
export async function readOwnRow(
  s: Services,
  agent: { readonly id: number; readonly ownerId: number },
): Promise<OwnRow | null> {
  try {
    const rows = await onTenant(s, "tenant agent row", (on) =>
      Tenant.listingRows(on, { tenantId: agent.ownerId }, [agent.id]),
    );
    return rows?.agents.find((a) => a.accountId === agent.id) ?? null;
  } catch (error) {
    console.error(failureLine("agent page: its row", error));
    return null;
  }
}

/** Whether its row may say that it was written to: it has stopped for now, with a goal it hasn't said is done. */
export function mayBeWritten(page: Page.View): boolean {
  const tree = partOrNull(page.tree);
  const goal = partOrNull(page.goal)?.goal ?? null;
  const current = partOrNull(page.sessions)?.sessions.find(isCurrent);
  return (
    tree !== null &&
    tree.stopped === null &&
    tree.retired === null &&
    goal !== null &&
    goal.state !== "says_done" &&
    current !== undefined &&
    (goal.state === "idle" || current.state === "asleep")
  );
}

export function writtenOf(row: OwnRow | null): Written | null {
  const held = row?.held ?? null;
  if (held === null || held.state === "says_done") return null;
  const at = held.answeredAt ?? null;
  return at !== null || (held.state === "idle" && held.idleSince === null)
    ? { at }
    : null;
}

/**
 * Whether its machine at githost is still up. One that failed is gone, or never came: counted, it would say "still on" of
 * an agent stopped long ago.
 */
export const machineUp = (row: OwnRow | null): boolean =>
  row?.machine?.state === "Starting" ||
  row?.machine?.state === "Available" ||
  row?.machine?.state === "ShuttingDown";
