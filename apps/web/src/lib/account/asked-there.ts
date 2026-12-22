// What the viewer's Inbox holds of what was asked of them on some issues and pull requests, read or not
// (githost#666): one call however many they are, and none for none. For the lists that quote an agent's
// question: the Agents pages (./asked-in.ts) and Home (../home/read.ts).
import * as InboxClient from "@githost/repo/inbox";
import type { Services } from "../services/request";
import type { AskedThere, On } from "./ask-words.ts";

export async function askedThere(
  s: Services,
  on: readonly On[],
): Promise<readonly AskedThere[]> {
  const { viewerId: accountId } = s;
  if (accountId === null || on.length === 0) return [];
  return s.withSeal(async (seal) => {
    s.budget.spend("inbox asked");
    return (
      await InboxClient.asked((await s.rest(seal)).inbox, { accountId }, on)
    ).asked;
  });
}
