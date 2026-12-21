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
 * Each repository typed, with why auth won't give it: `ids` are the ones sent for them, in the same order,
 * and `org` the organization whose agent it is, null for a person's.
 */
export function whyNotGiven(
  typed: readonly string[],
  ids: readonly number[],
  errors: readonly FieldError[],
  org: string | null,
): NamedRepo[] {
  return typed.map((name, i) => {
    const said = errors.find((e) => e.field === String(ids[i]));
    if (said === undefined) return { typed: name, why: null };
    if (said.code !== "missing")
      return {
        typed: name,
        why: `${said.message ?? "It can't be given here"}.`,
      };
    if (repoParts(name) === null)
      return {
        typed: name,
        why: "Name it by its owner and its name, such as maya/field-notes.",
      };
    return {
      typed: name,
      why:
        org === null
          ? `There's no ${name} that you can see. Check the name, or ask whoever runs it.`
          : repoParts(name)?.owner.toLowerCase() === org.toLowerCase()
            ? `${org} has no repository called ${name} that you can see.`
            : // Another owner's: auth doesn't say whether it's there, only that it isn't public (checkNamed).
              `There's no public ${name} that you can see. In another owner's repositories, ${org}'s agents are named only where they're public. An administrator of a private one can add it under Collaborators.`,
    };
  });
}
