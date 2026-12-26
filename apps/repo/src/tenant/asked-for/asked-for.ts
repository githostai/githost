// The asked-for aspect's types: the owner's agents found by the words of what each was asked for (githost#1126).
import type * as Listing from "../listing/listing.ts";

/** GET /agents/asked-for's question. */
interface Query {
  /** As typed. */
  readonly q: string;
  /** At most Listing.MAX_PAGE. */
  readonly limit: number;
}

/**
 * Its answer: the agents whose goal has the words, of those whose goal the reader may read, whoever was asked last
 * first. Nothing in it, how many there are and their order included, depends on a goal they may not read.
 */
interface Found {
  readonly agents: readonly Listing.Listed[];
  readonly more: boolean;
  /** No goal they may read has every word: these have some, those with the most of them first. */
  readonly some?: true;
}

/** An entry whose words are an issue's title: which, and the goal that names it. */
interface OnIssue {
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
  readonly named: string;
}

/** An issue as a goal names it: its owner's login in lower case. */
interface Named {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
}

/** An agent's entry in the index. */
interface Entry {
  readonly asked: string;
  readonly chain: string;
}

export type { Entry, Found, Named, OnIssue, Query };
