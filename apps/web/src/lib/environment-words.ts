// An environment's rules in words (githost#579): on its settings, the list of environments and a run that
// waits. No imports, so a unit test reads it as it is.

/** "ines, mara or @geo/ops". */
export const oneOfThem = (names: readonly string[]): string =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1] ?? ""}`;

/** The same names for a reader who's among them: "you", first. */
export const youFirst = (
  names: readonly string[],
  reader: string | undefined,
): readonly string[] =>
  reader !== undefined && names.includes(reader)
    ? ["you", ...names.filter((n) => n !== reader)]
    : names;

/** A wait in the largest whole unit it is: "10 minutes", "2 hours", "3 days". */
export function waitFor(minutes: number): string {
  const said = (n: number, unit: string): string =>
    `${n.toLocaleString("en-US")} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes % 1440 === 0) return said(minutes / 1440, "day");
  if (minutes % 60 === 0) return said(minutes / 60, "hour");
  return said(minutes, "minute");
}

interface RulesSaid {
  readonly waitMinutes: number;
  /** Their names. */
  readonly reviewers: readonly string[];
  readonly refs:
    | "protected"
    | {
        readonly policies: readonly {
          readonly name: string;
          readonly type: "branch" | "tag";
        }[];
      }
    | null;
}

/** What an environment asks of a job before it deploys there, in a line. */
export function rulesWords(r: RulesSaid): string {
  const { refs } = r;
  const asks = [
    ...(r.reviewers.length === 0
      ? []
      : [`needs approval from ${oneOfThem(r.reviewers)}`]),
    ...(r.waitMinutes === 0 ? [] : [`waits ${waitFor(r.waitMinutes)}`]),
    ...(refs === null
      ? []
      : refs === "protected"
        ? ["only from protected branches"]
        : refs.policies.length === 0
          ? ["from no branch or tag yet"]
          : [
              `only from ${oneOfThem(refs.policies.map((p) => (p.type === "tag" ? `tag ${p.name}` : p.name)))}`,
            ]),
  ];
  const said = asks.join("; ");
  return said === ""
    ? "Any job can deploy there."
    : `${said.charAt(0).toUpperCase()}${said.slice(1)}.`;
}

/**
 * The one person nobody could approve for, where whoever starts a run can't approve it: every reviewer is
 * them or an agent of theirs. Undefined while a team or anyone else reviews too. `reviewers`: logins, an
 * agent's `owner/name`; null for a team.
 */
export function onlySide(
  reviewers: readonly (string | null)[],
): string | undefined {
  const sides = new Set(reviewers.map((r) => r?.split("/")[0] ?? null));
  const [one] = sides;
  return sides.size === 1 && one !== null ? one : undefined;
}
