// What the statuses on a page point to: the title and state of each issue and pull request they name,
// in one read (repo's POST /reads/named), however many agents the page lists.
//
// Bounds, in subrequests: 1, or none with no reference. Someone who isn't signed in has what public
// repositories' point to.
import { failureLine } from "@githost/lib/failure-line";
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "./services/request";
import {
  refKey,
  statusRefs,
  type RefNow,
  type RefsNow,
  type SaidStatus,
  type StatusRef,
} from "./status-refs.ts";

/**
 * What `said` point to, looked up in their order: the first MAX_NAMED, so put the newest first. `as`
 * is who it's read for: the viewer, or anyone, for a page that says the same to everyone.
 */
export async function readStatusLinks(
  s: Services,
  said: readonly SaidStatus[],
  {
    as = "viewer",
    landedSince,
  }: {
    readonly as?: "viewer" | "anyone";
    /** Ask what landed for each issue since then too. */
    readonly landedSince?: number | undefined;
  } = {},
): Promise<RefsNow> {
  const refs = [
    ...new Map(
      said.flatMap((s) => statusRefs(s)).map((r) => [refKey(r), r]),
    ).values(),
  ].slice(0, ReadsClient.MAX_NAMED);
  if (refs.length === 0) return new Map();
  const answer = await s
    .withSeal(async (on) => {
      s.budget.spend("repo reads named");
      const { reads } = await s.rest(as === "anyone" ? null : on);
      return ReadsClient.named(reads, { refs: refs.map(asked), landedSince });
    })
    .catch((e: unknown) => {
      // The words stand without it, every reference linked by name alone.
      console.error(failureLine("status links", e));
      return null;
    });
  if (answer === null) return new Map();
  const now = new Map<string, RefNow | null>(
    refs.map((r) => [refKey(r), null]),
  );
  for (const { ref, closedAt, ...to } of answer.found) {
    const r = refs[ref];
    if (r !== undefined)
      now.set(refKey(r), closedAt === null ? to : { ...to, closedAt });
  }
  for (const { ref } of answer.unread) {
    const r = refs[ref];
    if (r !== undefined) now.delete(refKey(r));
  }
  return now;
}

function asked(r: StatusRef) {
  const slash = r.repo.indexOf("/");
  return {
    owner: r.repo.slice(0, slash),
    name: r.repo.slice(slash + 1),
    number: r.number,
  };
}
