// A name that a deleted repository still holds, told to whoever wants it for a new one (/new and /new/import): what
// holds it, and both ways on. Somebody who deletes a copy to begin again meets it at once (githost#1180).
import type { HttpError } from "@githost/lib/http-error";

export interface HeldName {
  readonly why: string;
  /** Where the deleted one is, to be restored or deleted for good. */
  readonly link: { readonly href: string; readonly text: string };
}

/** Undefined where `e` is any other refusal. `me`: who's asking, whose own are on another page than an organization's. */
export function heldName(
  e: Pick<HttpError, "type">,
  me: string,
  owner: string,
  name: string,
): HeldName | undefined {
  if (e.type !== "restorable") return undefined;
  return {
    why: `${owner}/${name} was deleted, and its name is kept for 90 days in case it's wanted back. Choose another name, or delete the old one for good first.`,
    link: {
      href:
        owner.toLowerCase() === me.toLowerCase()
          ? "/settings/repositories"
          : `/orgs/${encodeURIComponent(owner)}/settings/repositories`,
      text: "See deleted repositories",
    },
  };
}
