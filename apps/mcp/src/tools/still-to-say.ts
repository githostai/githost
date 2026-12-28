// What an agent hears once its pull request is open, about what it hasn't said yet: the words, and the one call that says
// it. Small models stop once it's open, and they've seldom read what the tool says of itself, but they do act on its
// answer. Each part is said only where there's reason to: said to every agent, they'd learn to skip it.
//
// What githost fills in, an agent sends or throws away whole. One was given "Wait until January 8" for a day its page only
// mentioned, beside two guesses that were right, and sent none of the three (githost#1166). So the call holds only what's
// likely so, and what isn't is said in the sentence.
import { MAX_MERGE_LINES } from "@githost/lib/merge-list";
import type { ComingDay } from "./coming-day.ts";

/** What the agent writes over, where githost knows that something's to be said and not what. */
export const YOUR_GUESS =
  "<what you chose, and what your person should check about it>";
const THEIR_LOGIN = "<their login>";

const NOT_ONLINE =
  "Nothing on githost puts this site online yet. If people can't see it anywhere, ask me to set that up";

export interface StillToSay {
  /** "owner/name". */
  readonly repo: string;
  readonly number: number;
  /** It asked nobody to look at it; `setter` is whoever set its goal, by login, where that's known. */
  readonly alone: boolean;
  readonly setter?: string | undefined;
  /** It listed what comes before the merge, if only that nothing does. */
  readonly listed: boolean;
  /** A day to come, and what names it: "It", "Your goal". */
  readonly day?: ComingDay | undefined;
  readonly where: string;
  /** What its description asks somebody to confirm (to-confirm.ts). */
  readonly confirm: readonly string[];
  /** It changes a website, so a wrong guess of its is something people will see. */
  readonly site: boolean;
  /** Nothing on githost puts that site online, and it listed nothing for after the merge: where the guide to it is. */
  readonly guide?: string | undefined;
}

/** The end of the answer, from the full stop on; "" when there's nothing left to say. */
export function stillToSay(it: StillToSay): string {
  const { day } = it;
  const asks = it.site && !it.listed;
  const waits = [
    ...(day?.waits === true ? ["Wait until " + day.said] : []),
    ...it.confirm,
  ].slice(0, MAX_MERGE_LINES);
  const parts: string[] = [];
  if (it.alone)
    parts.push(
      "You haven't asked anybody to look at it. Once it's ready for somebody to look at or merge, ask " +
        (it.setter === undefined
          ? "whoever gave you the work, with their login in `reviewers`"
          : `@${it.setter}, who set your goal`),
    );
  if (day !== undefined)
    parts.push(
      `${it.where} speaks of "${day.said}". If merging before then could put something wrong in front of people, ` +
        (day.waits
          ? "keep that line in `before_merge`"
          : `say so in \`before_merge\`: "Wait until ${day.said}"`),
    );
  if (it.confirm.length > 0)
    parts.push(
      "You wrote: " +
        it.confirm.map((c) => `“${c}”`).join(" ") +
        " List it in `before_merge` if it could be wrong in front of people",
    );
  if (asks)
    parts.push(
      `Did you${it.confirm.length > 0 ? " also" : ""} settle something yourself that nobody told you, and that would cost your person something if it's wrong: a tax, a price, a currency, a date, a promise to their customers? Look at what you changed. They may merge without reading that far. So list each in \`before_merge\`, which stands over Merge: what you chose, and what to check. How it looks or is worded doesn't belong there. If there's nothing like that, leave \`before_merge\` out`,
    );
  else if (it.alone && !it.listed && waits.length === 0 && day === undefined)
    parts.push(
      'If it shouldn\'t be merged before some day, or they have to do something first, say that in the same call, with `before_merge`: ["Wait until March 3"]',
    );
  if (it.guide !== undefined)
    parts.push(
      `Nothing on githost puts this site online, so after the merge people may still not see it. Can they see it anywhere yet? Unless you know they can, ask your person, and list it in \`after_merge\`. How to put it online, with the messages to send them word for word: \`curl -s ${it.guide}\`. Read all of it: a tool that sums it up leaves the messages out. Never ask them to send you a key`,
    );
  if (parts.length === 0) return "";
  const before = waits.length > 0 ? waits : asks ? [YOUR_GUESS] : [];
  // Shown whole, as it's to be sent: agents given several things to do each did one or two of them. Whom to ask is always
  // in it, with a blank to fill in where nobody's known: one told to leave out what doesn't apply left that out.
  const call = {
    repo: it.repo,
    number: it.number,
    ...(it.alone ? { reviewers: [it.setter ?? THEIR_LOGIN] } : {}),
    ...(before.length === 0 ? {} : { before_merge: before }),
    ...(it.guide === undefined ? {} : { after_merge: [NOT_ONLINE] }),
  };
  return (
    ". " +
    parts.join(". ") +
    (before.length > 0 || it.guide !== undefined
      ? ". Send it in one call, with every line that applies and without those that don't: update_pull_request "
      : ": update_pull_request ") +
    JSON.stringify(call)
  );
}
