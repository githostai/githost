// What the viewer's Inbox holds of what was asked of them on some issues and pull requests, read or not
// (githost#666): one call however many they are, and none for none. For the lists that quote an agent's
// question: the Agents pages (./asked-in.ts) and Home (../home/read.ts).
import * as InboxClient from "@githost/repo/inbox";
import type { Services } from "../services/request";
import type { AskedThere, On } from "./ask-words.ts";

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
