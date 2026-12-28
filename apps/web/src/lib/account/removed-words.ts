// Why a computer isn't on githost anymore, said the same in Settings › Computers and on the list of agents it stopped.
import type { RemovedRunner } from "./runners";

/** What ended it, to go before the time: "Removed by you". `whose`: "you", or the organization's login. */
export function removedWords(by: RemovedRunner["by"], whose: string): string {
  switch (by) {
    case "self":
      return "Removed itself";
    case "token":
      return "Ended with the token it was added with";
    case "adder":
      return "Ended when whoever added it could no longer add one";
    case "org":
      return `Removed when ${whose} was deleted`;
    case "owner":
      return whose === "you"
        ? "Removed by you"
        : `Removed by an owner of ${whose}`;
  }
}

/** A computer of the reader's own that's gone, in a sentence that names it: whoever wakes up to it didn't expect it (githost#1156). */
export function goneWords(r: Pick<RemovedRunner, "name" | "by">): string {
  switch (r.by) {
    case "self":
      return `${r.name} took itself off githost.`;
    case "token":
      return `githost removed ${r.name}, because the token it was added with ended.`;
    case "adder":
      return `githost removed ${r.name}, because whoever added it can no longer add one.`;
    case "org":
      return `${r.name} went when its organization was deleted.`;
    case "owner":
      return `You removed ${r.name} from githost.`;
  }
}
