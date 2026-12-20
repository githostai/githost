// Home's "What comes first", the part with no reads (./order.ts reads): an order's cards, from a
// Project's first page of items, and whether an agent's words are about one.

import type * as Projects from "@githost/repo/projects";
import { issuePath, projectHref } from "../format.ts";
import type { AgentSaid } from "./agents.ts";

/** The cards of each order Home shows. */
export const ORDER_CARDS = 3;

export interface OrderCard {
  /** Where the card leads: its issue, or (a draft) its Project. */
  readonly href: string;
  /** Its repository's id and number, to match an agent's words to it; undefined for a draft. */
  readonly repoId: number | undefined;
  readonly number: number | undefined;
  readonly title: string;
  /** Its Status, as the order names it; undefined for none. */
  readonly state: string | undefined;
  /** When its work last moved (Projects.ItemVal.movedAt); null where githost can't say. */
  readonly movedAt: number | null;
  readonly addedAt: number;
  readonly assignees: readonly string[];
}

export interface Order {
  /** A stable key for the section's heading id. */
  readonly key: string;
  /** The Project's title. */
  readonly name: string;
  /** The Project's page, where the whole order is. */
  readonly href: string;
  readonly cards: readonly OrderCard[];
  /** Open cards in the order past those shown; undefined where Home can't tell (a long Project). */
  readonly more: number | undefined;
}

/**
 * Why there's no order to show, where every read that should have answered did (one that failed is
 * Home's UNREAD instead, so nobody is told to make a Project they already have):
 * - unnamed: no agent's words name an issue the viewer reads;
 * - no-project: the issues named are on no Project; `repo` is where to look for one;
 * - nothing-open: they're on a Project, but the viewer may not open it, or the items at its top are all
 *   closed. One answer for both, so it never says a Project is there that they can't see.
 */
export type NoOrder =
  | { readonly why: "unnamed" }
  | { readonly why: "no-project"; readonly repo: string }
  | { readonly why: "nothing-open" };

/** The orders Home shows, or why there are none. */
export interface Orders {
  readonly shown: readonly Order[];
  readonly none?: NoOrder;
}

/** Why there's none, from the repositories the viewer reads: how many Projects hold the issues named in each. */
export function noOrder(
  read: readonly { readonly repo: string; readonly projects: number }[],
): NoOrder {
  const first = read.at(0);
  if (first === undefined) return { why: "unnamed" };
  return read.every((r) => r.projects === 0)
    ? { why: "no-project", repo: first.repo }
    : { why: "nothing-open" };
}

/** An item's Status, by the Project's field named Status; undefined for none. */
function statusOf(
  framed: Projects.FramedItems,
  item: Projects.ItemVal,
): string | undefined {
  const field = framed.fields.find(
    (f) => f.name.toLowerCase() === "status" && f.options.length > 0,
  );
  if (field === undefined) return undefined;
  const v = item.values.find((x) => x.fieldId === field.fieldId);
  if (v === undefined || v.kind !== "option") return undefined;
  return field.options.find((o) => o.id === v.optionId)?.name;
}

/** A Project's first open items in its own order, as cards. */
export function projectOrder(framed: Projects.FramedItems): Order | undefined {
  const p = framed.project;
  const href = projectHref(p);
  const open = framed.page.rows.flatMap((item): OrderCard[] => {
    const c = item.content;
    if (c.type === "Redacted") return [];
    if (c.type === "DraftIssue")
      return [
        {
          href,
          repoId: undefined,
          number: undefined,
          title: c.draft.title,
          state: statusOf(framed, item),
          movedAt: item.movedAt,
          addedAt: item.createdAt,
          assignees: c.draft.assignees.map((a) => a.login),
        },
      ];
    if (c.facts.state !== "open") return [];
    const repo = `${c.facts.owner}/${c.facts.repo}`;
    return [
      {
        href: issuePath(repo, c.facts.number),
        repoId: c.facts.repoId,
        number: c.facts.number,
        title: c.facts.title,
        state: statusOf(framed, item),
        movedAt: item.movedAt,
        addedAt: item.createdAt,
        assignees: c.facts.assignees.map((a) => a.login),
      },
    ];
  });
  if (open.length === 0) return undefined;
  return {
    key: `p${p.id}`,
    name: p.title,
    href,
    cards: open.slice(0, ORDER_CARDS),
    // The page read is the Project's first; past it, Home doesn't count.
    more:
      framed.page.after === null
        ? open.length - Math.min(open.length, ORDER_CARDS)
        : undefined,
  };
}

const DAY = 86_400_000;
/** How long a card goes without moving before Home says so. */
const STILL_DAYS = 2;

/**
 * Whether the card's work has moved: since the viewer last looked, or not for days. Undefined where
 * there's nothing to say, or githost doesn't know: a card that hasn't moved since githost began keeping
 * when may have moved before that. One still in Todo with nobody on it hasn't got anywhere either way,
 * so it says when it was added.
 */
export function moveWords(
  card: OrderCard,
  at: {
    readonly now: number;
    /** When the viewer last looked; undefined on a first visit. */
    readonly seen: number | undefined;
    /** Nobody is assigned, and no agent says it's on it. */
    readonly nobody: boolean;
  },
): string | undefined {
  const days = (from: number): string | undefined => {
    const n = Math.floor((at.now - from) / DAY);
    return n < STILL_DAYS ? undefined : `${String(n)} days`;
  };
  if (card.movedAt !== null) {
    if (at.seen !== undefined && card.movedAt > at.seen)
      return "Moved since you last looked";
    const still = days(card.movedAt);
    return still === undefined ? undefined : `No change in ${still}`;
  }
  if (!at.nobody || !/^to-? ?do$/i.test(card.state ?? "")) return undefined;
  const waited = days(card.addedAt);
  return waited === undefined ? undefined : `Added ${waited} ago`;
}

/** Whether an agent's newest words are about `card`. */
export function onCard(said: AgentSaid["said"], card: OrderCard): boolean {
  const i = said?.issue;
  if (
    i === undefined ||
    i === null ||
    card.repoId === undefined ||
    i.repoId !== card.repoId
  )
    return false;
  return i.number === card.number;
}
