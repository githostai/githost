// The words of an invited agent's row in Access settings, apart from access.ts so a test can read them alone.

/** What the row knows of the agent: AccessInvite's, named here so a test needn't load the page's types. */
interface Held {
  readonly login: string;
  readonly heldTo: string | null;
  readonly personRole: string | null | undefined;
  /** Whether anybody may read the repository, an agent whose person has no role here included. */
  readonly isPublic: boolean;
}

/**
 * What holds an invited agent once it's accepted: it does at most what the person it works for may do here, so with no
 * role of theirs it has none, accepted or not (githost#825). An organization's works for whoever started it, whom the
 * page doesn't name. The "if" is only for a role nobody could read.
 */
export function heldWords({
  login,
  heldTo,
  personRole,
  isPublic,
}: Held): string {
  const person = heldTo ?? "whoever started it";
  if (personRole === null)
    return `${login} ${isPublic ? "can only read" : "can't open"} this repository until ${person} has a role here too.`;
  const once =
    heldTo === null ? "Once it's accepted" : `Once ${heldTo} accepts for it`;
  if (personRole !== undefined)
    return `${once}, it can do as much here as ${person} can, at most.`;
  const none = heldTo === null ? "they have" : `${heldTo} has`;
  return `${once}, it can do no more here than ${person} can, whatever its role. If ${none} no role here, add them too.`;
}
