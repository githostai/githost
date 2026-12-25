// The work in a person's codespace that no remote has (githost/program#474): what deleting it would lose. Its
// githostd looks as it comes to rest (crates/githostd/src/left_here.rs), and afresh when somebody asks one that's up.
// Somebody deletes on "nothing", so it says what it couldn't look at too.

interface UnpushedClone {
  readonly path: string;
  /** `owner/name` on this githost; null: it's from elsewhere, or has no remote. */
  readonly repository: string | null;
  /** Of the codespace's own repository. Only these are ever told to that repository's owner. */
  readonly own: boolean;
  /** Null: on no branch. */
  readonly branch: string | null;
  /** On any branch there, that no remote had when it was last fetched. */
  readonly commits: number;
  /** What its branch lacks of the same one at `origin`. */
  readonly behind: number;
  /** Files changed, new or gone since the last commit. */
  readonly files: number;
  readonly stashes: number;
  /** There was too much to compare or count, so the numbers are about right. */
  readonly unsure: boolean;
  /**
   * The branch at its own repository that all of this was saved to as its agent ended, there only while nothing in
   * the clone has changed since (githost/githost#778). Absent: it's saved nowhere.
   */
  readonly saved?: string | undefined;
}

interface MachineUnpushed {
  /** When it looked, ms, by its own clock. */
  readonly at: number;
  /** The codespace's own repository's first, work or none; of the others, those with work. */
  readonly clones: readonly UnpushedClone[];
  /** How many more have work. */
  readonly more: number;
  /** How many couldn't be read. */
  readonly unread: number;
  /** The search for clones stopped before it had been everywhere. */
  readonly cut: boolean;
}

/** As githostd bounds them (left_here.rs), and held to here: whoever's machine it is decides what it says. */
const MAX_CLONES = 20;
const MAX_NAME = 200;

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Far past any real one, and few enough clones that a sum of them is still a count. */
const MAX_COUNT = 1_000_000;

const nameOf = (v: unknown): string | undefined =>
  typeof v === "string" ? v.slice(0, MAX_NAME) : undefined;

const nameOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : nameOf(v);

function cloneOf(v: unknown): UnpushedClone | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const path = nameOf(Reflect.get(v, "path"));
  const repository = nameOrNull(Reflect.get(v, "repository"));
  const own: unknown = Reflect.get(v, "own");
  const branch = nameOrNull(Reflect.get(v, "branch"));
  const commits: unknown = Reflect.get(v, "commits");
  const behind: unknown = Reflect.get(v, "behind");
  const files: unknown = Reflect.get(v, "files");
  const stashes: unknown = Reflect.get(v, "stashes");
  const unsure: unknown = Reflect.get(v, "unsure");
  const saved = nameOf(Reflect.get(v, "saved"));
  return path !== undefined &&
    repository !== undefined &&
    typeof own === "boolean" &&
    branch !== undefined &&
    isCount(commits) &&
    isCount(behind) &&
    isCount(files) &&
    isCount(stashes) &&
    typeof unsure === "boolean"
    ? {
        path,
        repository,
        own,
        branch,
        commits: Math.min(commits, MAX_COUNT),
        behind: Math.min(behind, MAX_COUNT),
        files: Math.min(files, MAX_COUNT),
        stashes: Math.min(stashes, MAX_COUNT),
        unsure,
        ...(saved === undefined || saved === "" ? {} : { saved }),
      }
    : undefined;
}

/**
 * What a machine said, or as it was kept; undefined for anything that isn't one. A clone that can't be read here is
 * `unread` as one that couldn't be there, and those past MAX_CLONES are `more`: neither is ever nothing.
 */
function machineUnpushedOf(v: unknown): MachineUnpushed | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const at: unknown = Reflect.get(v, "at");
  const said: unknown = Reflect.get(v, "clones");
  const more: unknown = Reflect.get(v, "more");
  const unread: unknown = Reflect.get(v, "unread");
  const cut: unknown = Reflect.get(v, "cut");
  if (
    !isCount(at) ||
    !Array.isArray(said) ||
    !isCount(more) ||
    !isCount(unread) ||
    typeof cut !== "boolean"
  )
    return undefined;
  const kept = said.slice(0, MAX_CLONES).map(cloneOf);
  const clones = kept.filter((c) => c !== undefined);
  return {
    at,
    clones,
    more: more + said.length - kept.length,
    unread: unread + kept.length - clones.length,
    cut,
  };
}

/** Whether a clone has work that no remote has. */
const hasWork = (c: UnpushedClone): boolean =>
  c.commits + c.files + c.stashes > 0;

/** Whether it looked everywhere and no remote lacks anything: the only answer that's "nothing". */
const nothingUnpushed = (u: MachineUnpushed): boolean =>
  u.more === 0 &&
  u.unread === 0 &&
  !u.cut &&
  u.clones.every((c) => !hasWork(c) && !c.unsure);

const inWords = (parts: readonly string[]): string =>
  parts.length <= 1
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;

/** What a clone has that was never pushed: "2 commits and 1 changed file". */
function unpushedCounts(c: UnpushedClone): string {
  const counts = (
    [
      [c.commits, "commit", "commits"],
      [c.files, "changed file", "changed files"],
      [c.stashes, "stash", "stashes"],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(
      ([n, one, many]) =>
        `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`,
    );
  return `${c.unsure ? "about " : ""}${inWords(counts)}`;
}

/** The agent whose folder a clone is in, by its name without its owner's, where githost-runner gave an agent one. */
const cloneAgent = ({
  path,
}: Pick<UnpushedClone, "path">): string | undefined =>
  inAgentFolder(path)?.agent;

/** Where in an agent's folder a path is, and whose that is; undefined for one that's in none. */
function inAgentFolder(
  path: string,
): { readonly agent: string; readonly rest: string } | undefined {
  const [, agent, rest] =
    /(?:^|\/)\.githost-runner\/agents\/[^/]+\/([^/]+)\/(.*)$/.exec(path) ?? [];
  return agent === undefined || rest === undefined || rest === ""
    ? undefined
    : { agent, rest };
}

export type { MachineUnpushed, UnpushedClone };
export {
  cloneAgent,
  hasWork,
  inAgentFolder,
  inWords,
  machineUnpushedOf,
  nothingUnpushed,
  unpushedCounts,
};
