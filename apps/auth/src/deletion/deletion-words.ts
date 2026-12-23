// What an organization's owners are told a week before nobody can restore it (deletion-ops.ts remind).
import { endDay } from "@githost/lib/end-day";
import type * as Deletion from "./deletion.ts";

const ENDS = "org-ends:";

/** The notice's key: one for each deletion. */
const endsKey = (mark: Deletion.Mark): string => ENDS + String(mark.at);

const isEndsKey = (key: string): boolean => key.startsWith(ENDS);

/** To an owner: whoever deleted it hears that they did. */
const endsWords = (
  login: string,
  mark: Deletion.Mark,
  reader: number | null,
): string =>
  `${login} is gone for good after ${endDay(mark.until, true)}. ${reader === mark.byId ? "You" : mark.byLogin} deleted it. Until then you can restore ${login} from its page.`;

export { endsKey, endsWords, isEndsKey };
