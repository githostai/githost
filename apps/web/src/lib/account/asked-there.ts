// What the viewer's Inbox holds of what was asked of them on some issues and pull requests, read or not
// (githost#666): one call however many they are, and none for none. For the lists that quote an agent's
// question: the Agents pages (./asked-in.ts) and Home (../home/read.ts).
import * as InboxClient from "@githost/repo/inbox";
import type { Services } from "../services/request";
import type { Listing } from "@githost/repo/tenant";
import { onOf, overOn, type AskedThere, type On } from "./ask-words.ts";

export const askedThere = async (
  s: Services,
  on: readonly On[],
): Promise<readonly AskedThere[]> => (await askedWords(s, on, [])).asked;

/** What the viewer's Inbox holds of what they were asked. */
export interface AskedWords {
  readonly asked: readonly AskedThere[];
  readonly messages: ReadonlyMap<string, string>;
  /** When they answered each, by id, whether or not its sender has read that: only those they have (githost#953). */
  readonly answered: ReadonlyMap<string, number>;
}

export const NOTHING_ASKED: AskedWords = {
  asked: [],
  messages: new Map(),
  answered: new Map(),
};

/** The same, and in the same call the messages they were sent, by id: where an agent asked in one (githost#716). */
export async function askedWords(
  s: Services,
  on: readonly On[],
  messages: readonly string[],
): Promise<AskedWords> {
  const { viewerId: accountId } = s;
  if (accountId === null || on.length + messages.length === 0)
    return NOTHING_ASKED;
  return s.withSeal(async (seal) => {
    s.budget.spend("inbox asked");
    const { inbox } = await s.rest(seal);
    const got = await InboxClient.asked(inbox, { accountId }, on, messages);
    return {
      asked: got.asked,
      messages: new Map(got.messages.map((m) => [m.id, m.text])),
      answered: new Map(
        got.messages.flatMap((m) =>
          m.answeredAt === null ? [] : [[m.id, m.answeredAt] as const],
        ),
      ),
    };
  });
}

/** A listing row, as far as what it asks somebody goes: read with `withMe`, it says which message it asked in. */
type Asking = Pick<Listing.Listed, "accountId" | "asks" | "withMe">;

/** The message `row` asked `viewer` in; null where it asked them in none. */
const messageOf = ({ asks, withMe }: Asking, viewer: number | null) =>
  asks !== null &&
  viewer !== null &&
  asks.account === viewer &&
  (asks.on === null || asks.on === "message")
    ? (withMe?.asked?.id ?? null)
    : null;

/** The issue or pull request it asked them on; null where it asked them on none. */
const placeOf = ({ asks }: Asking, viewer: number | null): On | null =>
  asks !== null && viewer !== null && asks.account === viewer
    ? onOf(asks.repoId, asks.thing)
    : null;

/** Everything `rows` asked `viewer`, for askedWords to ask their Inbox about in its one call. */
export const askedBy = (
  rows: readonly Asking[],
  viewer: number | null,
): { readonly on: readonly On[]; readonly messages: readonly string[] } => ({
  on: rows.flatMap((r) => placeOf(r, viewer) ?? []),
  messages: rows.flatMap((r) => messageOf(r, viewer) ?? []),
});

/** What an answer in a comment or a message ends: a review it waits for besides is still waited for. */
const ANSWERED: ReadonlySet<string> = new Set(["message", "mention"]);

/**
 * `row` once the viewer has answered what it asked them: it asks no more, and waits on no answer, though the row says
 * both until the agent reads theirs (githost#981).
 */
export function onceAnswered<T extends Pick<Listing.Listed, "asks" | "run">>(
  row: T,
): T {
  const { rests } = row.run;
  return {
    ...row,
    asks: null,
    run:
      rests === undefined
        ? row.run
        : {
            ...row.run,
            rests: { ...rests, on: rests.on.filter((k) => !ANSWERED.has(k)) },
          },
  };
}

/**
 * Whether `viewer` has answered what `row` asked them, or put it away: it waits on nobody then, though its row still
 * says that it asks until the agent reads the answer (githost#388, #981).
 */
export function answeredOf(
  row: Asking,
  viewer: number | null,
  { asked, answered }: Pick<AskedWords, "asked" | "answered">,
): boolean {
  const message = messageOf(row, viewer);
  if (message !== null) return answered.has(message);
  const on = placeOf(row, viewer);
  return (
    on !== null &&
    row.asks !== null &&
    overOn(asked, on, row.asks.at, row.accountId) !== null
  );
}
