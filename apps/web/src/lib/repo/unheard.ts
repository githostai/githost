// What a rename, a move or a delete says when githost didn't answer (githost/githost#858). The call may have
// done its work and only its answer been lost, so these never say that nothing changed: each says it may have
// happened, and where to see whether it did.
import { isUnanswered } from "../unanswered.ts";

export type Asked =
  | { readonly did: "rename"; readonly to: string }
  | { readonly did: "transfer"; readonly to: string }
  /** `restore`: where its owner restores a deleted repository. */
  | { readonly did: "delete"; readonly restore: string };

/** The sentence for `fullName`, or null for an error that says what happened: a refusal, or a 503 with its own reason. */
export function unheard(
  e: unknown,
  fullName: string,
  asked: Asked,
): string | null {
  if (!isUnanswered(e)) return null;
  switch (asked.did) {
    case "rename":
      return `githost didn't answer, so ${fullName} may be ${asked.to} now. The name on this page is the one it has. If that's still ${fullName} in a minute, try again.`;
    case "transfer":
      return `githost didn't answer, so ${fullName} may have moved to ${asked.to}. The name on this page says who has it. If that's still ${fullName} in a minute, try again.`;
    case "delete":
      return `githost didn't answer, so ${fullName} may have been deleted. If it was, it's in ${asked.restore}. If it's not there in a minute, try again.`;
  }
}
