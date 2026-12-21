// What a repository's Agents page shows of what was read (./at-work.ts), and what an open page does
// with a newer read (the page's script). Pure, so it's tested without a browser.

/** "Today", for what agents got done. */
export const A_DAY = 24 * 3600_000;
/** Merged pull requests and closed issues it lists, and an agent's own page does. */
export const DONE_SHOWN = 8;
/**
 * Agents it lists before what got done; the rest are a press away, under it. With ten, what got done
 * began on a phone's fourth screen; with six it's on the third, and on the second of a wide one.
 */
export const SAID_SHOWN = 6;

/** How many of `count` agents come first: all of them where a press would only bring one or two more. */
export const saidFirst = (count: number): number =>
  count <= SAID_SHOWN + 2 ? count : SAID_SHOWN;

/** What agents said, with each one's name, without those retired or revoked since. */
export function stillHere<T extends { readonly agentId: number }>(
  statuses: readonly T[],
  agents: ReadonlyMap<
    number,
    {
      readonly login: string;
      readonly retiredAt: number | undefined;
      readonly revoked: boolean;
    }
  >,
): { said: T; login: string }[] {
  return statuses.flatMap((said) => {
    const a = agents.get(said.agentId);
    return a === undefined || a.retiredAt !== undefined || a.revoked
      ? []
      : [{ said, login: a.login }];
  });
}

/** Of what agents finished, newest first, what was in the last day; where nothing was, the latest. */
export function doneOf<T extends { readonly at: number }>(
  finished: readonly T[],
  now: number,
): { done: readonly T[]; today: boolean } {
  const today = finished.filter((x) => now - x.at <= A_DAY);
  return today.length > 0
    ? { done: today, today: true }
    : { done: finished, today: false };
}

/** Whose agents these are, each owner once, in the order they come. */
export const ownersOf = (logins: readonly string[]): string[] => [
  ...new Map(
    logins.map((l) => {
      const owner = l.slice(0, l.indexOf("/"));
      return [owner.toLowerCase(), owner];
    }),
  ).values(),
];

/** A row of the list: the agent, and when it said what's on it. */
export interface RowAt {
  readonly agent: string;
  readonly at: number;
}

/**
 * What a newer read changes on an open page. `gone`: agents whose words left, at once. `back`: those
 * whose newest words were taken away, so earlier ones stand, at once too. `fresh`: those who have
 * said something since, newest first, which waits until the reader asks for it.
 */
export function changed(
  shown: readonly RowAt[],
  read: readonly RowAt[],
): { gone: string[]; back: string[]; fresh: string[] } {
  const was = new Map(shown.map((r) => [r.agent, r.at]));
  const is = new Set(read.map((r) => r.agent));
  return {
    gone: shown.filter((r) => !is.has(r.agent)).map((r) => r.agent),
    back: read
      .filter((r) => r.at < (was.get(r.agent) ?? -Infinity))
      .map((r) => r.agent),
    fresh: read
      .filter((r) => r.at > (was.get(r.agent) ?? -Infinity))
      .sort((a, b) => b.at - a.at)
      .map((r) => r.agent),
  };
}

/**
 * Whether the list as REST answers it (`GET …/agents/now`) has other statuses than these rows. An
 * answer that isn't that list counts as moved: the page itself then says how things stand.
 */
export function listMoved(rows: readonly RowAt[], answer: unknown): boolean {
  if (!Array.isArray(answer) || answer.length !== rows.length) return true;
  const was = new Map(rows.map((r) => [r.agent, r.at]));
  return answer.some((x: unknown) => {
    const { agent, at } = Object(x) as Readonly<Record<string, unknown>>;
    const login: unknown = Reflect.get(Object(agent), "login");
    return (
      typeof login !== "string" ||
      typeof at !== "string" ||
      was.get(login) !== Date.parse(at)
    );
  });
}
