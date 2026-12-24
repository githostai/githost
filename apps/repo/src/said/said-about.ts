// Which repositories a status is about, worked out by the front it's said to (REST or MCP) as the agent
// reads them: the first issue its words name, which indexes it, and the other repositories they name,
// each of which is given a copy (said-client.ts share). Each repository judges its own copy.
import type * as Reads from "../reads/reads.ts";
import * as Status from "../tenant/status/status.ts";
import type * as Said from "./said.ts";
import { MAX_NAMES, reposNamedIn } from "./said-names.ts";

/** Another repository a status names, and the first issue there that it names. */
interface SaidCopy {
  readonly repoId: number;
  readonly repo: string;
  readonly issue: Said.Issue | null;
}

/**
 * The repository a `#12` alone is in, by the agent's goal. "none": it's known that no goal names one.
 * "unknown": it wasn't asked, or couldn't be read, so a private one's `#12` can't be told from another's.
 */
type SaidGoalRepo =
  | { readonly kind: "repo"; readonly repo: string }
  | { readonly kind: "none" }
  | { readonly kind: "unknown" };

interface SaidAbout {
  readonly issue: Status.Issue | null;
  /** Whether `issue` was a number alone, taken as in the one repository the words name. */
  readonly inferred: boolean;
  /** At most Status.MAX_COPIES, in the order they're named. None where there's no issue. */
  readonly copies: readonly SaidCopy[];
}

type Name = Reads.ReadableBody["names"][number];

const split = (name: string): Name => {
  const slash = name.indexOf("/");
  return { owner: name.slice(0, slash), name: name.slice(slash + 1) };
};

const NONE: SaidAbout = { issue: null, inferred: false, copies: [] };

/** `mention`, a `#12` alone, in the one repository `text` names that the agent reads (1 call, or none). */
async function inTheOneNamed(
  text: string,
  origin: string,
  mention: Status.Mention,
  readable: (names: readonly Name[]) => Promise<Reads.ReadableAnswer>,
): Promise<SaidAbout> {
  const named = reposNamedIn(text, origin);
  if (named.length === 0 || named.length > MAX_NAMES) return NONE;
  const { found, unread } = await readable(named.map(split));
  // One that didn't answer may be read too, and then which it's in isn't known.
  if (unread.names.length > 0) return NONE;
  // By id: a repository's old name and its new one are one repository.
  const [one, ...more] = new Map(
    found.map(({ repo }) => [repo.repoId, repo] as const),
  ).values();
  if (one === undefined || more.length > 0) return NONE;
  const repo = one.ownerLogin + "/" + one.name;
  return {
    issue: { repo, repoId: one.repoId, number: mention.number },
    inferred: true,
    copies: [],
  };
}

/**
 * What `text` is about. `goalRepo` is the repository a `#12` alone is in, asked only when the first
 * issue is one: while that's unknown, it's only words. With no goal that names one, the first issue named with its repository is the one; with none of
 * those either, the `#12` is in the one repository the words name that the agent reads ("PR #3 on
 * maya/parcel"), and with two or more it's only words. `readable` is asked once, with every name, only
 * when there's an issue. A status that names no issue the agent reads is copied nowhere: it stays with
 * those the agent answers to.
 */
async function about(
  text: string,
  origin: string,
  goalRepo: () => Promise<SaidGoalRepo>,
  readable: (names: readonly Name[]) => Promise<Reads.ReadableAnswer>,
): Promise<SaidAbout> {
  const mentions = Status.mentionsIn(text);
  const [opening] = mentions;
  if (opening === undefined) return NONE;
  const goal: SaidGoalRepo =
    opening.repo === null
      ? await goalRepo()
      : { kind: "repo", repo: opening.repo };
  if (goal.kind === "unknown") return NONE;
  const first =
    goal.kind === "repo"
      ? { repo: goal.repo, number: opening.number }
      : mentions.find((m) => m.repo !== null);
  if (first === undefined || first.repo === null)
    return inTheOneNamed(text, origin, opening, readable);
  const name = first.repo;
  const key = name.toLowerCase();
  const others = reposNamedIn(text, origin).filter((n) => n !== key);
  // One that names more is shown on no repository's pages, so there's no copy to give.
  const asked = others.length > MAX_NAMES ? [] : others;
  const { found } = await readable([name, ...asked].map(split));
  const read = new Map(found.map((f) => [f.asked.toLowerCase(), f.repo]));
  const repo = read.get(key);
  if (repo === undefined) return NONE;
  const copies = new Map<number, SaidCopy>();
  for (const other of asked) {
    const r = read.get(other);
    if (r === undefined || r.repoId === repo.repoId || copies.has(r.repoId))
      continue;
    if (copies.size === Status.MAX_COPIES) break;
    const there = mentions.find((m) => m.repo?.toLowerCase() === other);
    copies.set(r.repoId, {
      repoId: r.repoId,
      repo: r.ownerLogin + "/" + r.name,
      issue: there === undefined ? null : { number: there.number },
    });
  }
  return {
    issue: { repo: name, repoId: repo.repoId, number: first.number },
    inferred: false,
    copies: [...copies.values()],
  };
}

export type { SaidAbout as About, SaidCopy as Copy, SaidGoalRepo as GoalRepo };
export { about };
