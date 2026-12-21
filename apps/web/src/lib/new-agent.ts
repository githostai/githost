// "Where should it work?" on the new-agent form (githost#648), without its reads: the repositories typed,
// and why each of them can't be given.
import type { FieldError } from "@githost/lib/http-error";

/** A repository as it was typed, and why it can't be given; null where nothing's said against it. */
export interface NamedRepo {
  readonly typed: string;
  readonly why: string | null;
}

/** The most repositories one form names: more are added from each repository's settings. */
export const MOST_NAMED = 10;

/** The most owners whose repositories a making names (auth's `MAX_NAMED_OWNERS`); the rest are added once it's made. */
export const MOST_OWNERS = 2;

/** The owners of the repositories typed, each once, in the order first named; a name with no owner part is left out. */
export function ownersOf(typed: readonly string[]): string[] {
  const byLower = new Map<string, string>();
  for (const name of typed) {
    const owner = repoParts(name)?.owner;
    if (owner !== undefined && !byLower.has(owner.toLowerCase()))
      byLower.set(owner.toLowerCase(), owner);
  }
  return [...byLower.values()];
}

/**
 * The id sent for a name no repository has. No repository has this id either, so auth answers it as it
 * answers one the person can't see, and the form never tells the two apart.
 */
export const NO_REPOSITORY = Number.MAX_SAFE_INTEGER;

const ADDRESS = /^https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?\/?$/;

/**
 * The repositories named in the form's boxes, each once: `owner/name`, or its page's address. One box
 * takes several with spaces or commas between them, so a pasted list works, and so does the form without
 * its script.
 */
export function typedRepos(boxes: readonly string[]): string[] {
  const byName = new Map<string, string>();
  for (const typed of boxes.flatMap((box) => box.split(/[\s,]+/))) {
    if (typed === "") continue;
    const name = ADDRESS.exec(typed)?.[1] ?? typed;
    if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), name);
  }
  return [...byName.values()];
}

/** `owner/name` in its two parts; null for anything else, which names no repository. */
export function repoParts(
  typed: string,
): { readonly owner: string; readonly name: string } | null {
  const [owner = "", name = "", ...rest] = typed.split("/");
  return owner === "" || name === "" || rest.length > 0
    ? null
    : { owner, name };
}

/**
 * Why a named repository wasn't given, as a key a link may carry: the step after Create reads these from its address
 * and writes the words itself, so a link can't put a sentence of its own under githost's heading.
 */
export type NotGiven =
  | "bad-name"
  | "not-found"
  | "not-found-here"
  | "not-public"
  | "with-others"
  | "refused";

const NOT_GIVEN: ReadonlySet<string> = new Set<NotGiven>([
  "bad-name",
  "not-found",
  "not-found-here",
  "not-public",
  "with-others",
  "refused",
]);

/** Whether a key a link carries is one of githost's own. */
export function isNotGiven(key: string): key is NotGiven {
  return NOT_GIVEN.has(key);
}

/** The words for a key, said beside the name they're about; `org` is the organization whose agent it is. */
export function notGivenWords(key: string, org: string | null): string {
  switch (key) {
    case "bad-name":
      return "Name it by its owner and its name, such as maya/field-notes.";
    case "not-found":
      return "No repository by that name that you can see. Check the name, or ask whoever runs it.";
    case "not-found-here":
      return `${org ?? "Its organization"} has no repository by that name that you can see.`;
    case "not-public":
      // Another owner's: auth doesn't say whether it's there, only that it isn't public (checkNamed).
      return `No public repository by that name that you can see. In another owner's repositories, ${org ?? "an organization"}'s agents are named only where they're public. An administrator of a private one can add it under Collaborators.`;
    case "with-others":
      return "It wasn't added, because another of the same owner's couldn't be. Name it again on its own.";
    default:
      return "It couldn't be added. Whoever administers it can add it under Collaborators.";
  }
}

/**
 * Each repository typed, with why auth won't give it: `ids` are the ones sent for them, in the same order,
 * and `org` the organization whose agent it is, null for a person's. `key` is what a link carries; `why` is the
 * words, auth's own where it said something more particular than a key does.
 */
export function whyNotGiven(
  typed: readonly string[],
  ids: readonly number[],
  errors: readonly FieldError[],
  org: string | null,
): (NamedRepo & { readonly key: NotGiven | null })[] {
  // Each reason is said beside the name it's about (a box, or a bold name in a list), so it doesn't name it again.
  return typed.map((name, i) => {
    const said = errors.find((e) => e.field === String(ids[i]));
    if (said === undefined) return { typed: name, why: null, key: null };
    const key: NotGiven =
      said.code !== "missing"
        ? "refused"
        : repoParts(name) === null
          ? "bad-name"
          : org === null
            ? "not-found"
            : repoParts(name)?.owner.toLowerCase() === org.toLowerCase()
              ? "not-found-here"
              : "not-public";
    return {
      typed: name,
      key,
      why:
        key === "refused"
          ? `${said.message ?? "It can't be given here"}.`
          : notGivenWords(key, org),
    };
  });
}
