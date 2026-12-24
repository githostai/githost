// Path grants on a write. can() answers the caller's PathGate; a write
// whose changed paths it reads (a merge's, a server-side commit's, a push's) checks them with it.
// Pure: no I/O.
import { MODS_DIR } from "@githost/hooks/types";
import { inside } from "./paths.ts";

/** A limit on the folders and files a caller may change, and whose it is (for the refusal). */
interface PathScope {
  /** Whose limit this is: "builder-7's role here" (a row here), "this token". */
  readonly source: string;
  /** Folders (`projects/geocoding/`) and files (`AGENTS.md`). */
  readonly paths: readonly string[];
  /** `paths` are the ones the caller may not change, and it may change every other. */
  readonly except?: boolean;
  /**
   * Set when a permission would lift this limit (a token's `workflows: write`): the
   * refusal names it, says who can give it, and carries `accepted` for GitHub's header.
   */
  readonly needs?: PathNeeds;
}

/** The permission a limit stands for, and what to do about it. */
interface PathNeeds {
  /** GitHub's X-Accepted-GitHub-Permissions value: `workflows=write`. */
  readonly accepted: string;
  /** The permission in words: `workflows: write`. */
  readonly permission: string;
  /** Which refusal it is. */
  readonly code: "token_limit";
}

/** A repository's mods, which judge its pushes: the whole folder, whatever else is kept in it. */
const MODS_PATH = `${MODS_DIR}/`;

/**
 * What runs with a repository's secrets: workflows, in GitHub's folder and ours, and the mods.
 * Changing one takes `workflows: write` on a fine-grained token (GitHub's rule for workflows; ours
 * for the mods), and a CI job's token can't at all. Without one, a person's role or an agent's decides.
 */
const WORKFLOW_PATHS: readonly string[] = [
  ".github/workflows/",
  ".githost/workflows/",
  MODS_PATH,
  // Where they were (githost#573): deleting it there ends the mod kept from it, until every one has moved.
  ".githost/register.ts",
];

/**
 * A repository's own settings in a file, `.githost/config` (where its record lives, whether agents'
 * transcripts are kept): policy, as a repository's settings are on GitHub. Changing it takes
 * `administration: write` on a token.
 */
const CONFIG_PATH = ".githost/config";

/**
 * A job's limit: as GitHub's GITHUB_TOKEN, it can't create or change a workflow, whatever its
 * `permissions`, so a run can't leave behind a workflow that outlives it. Nor, ours, the mods that
 * judge pushes, on any branch, nor the repository's settings: a job's token never
 * carries `administration`, as GitHub's can't change them.
 */
const JOB_SCOPE: PathScope = {
  source: "a workflow's GITHUB_TOKEN",
  paths: [...WORKFLOW_PATHS, CONFIG_PATH],
  except: true,
};

/** The same limit on a repository's mods: none lands another, or changes what the repository allows. */
const MODS_SCOPE: PathScope = { ...JOB_SCOPE, source: "a repository's mods" };

/** The permissions a narrowed credential needs to change some paths, and those paths. */
type HeldBy = "workflows" | "administration";
const HELD_PATHS: Readonly<Record<HeldBy, readonly string[]>> = {
  workflows: WORKFLOW_PATHS,
  administration: [CONFIG_PATH],
};

/**
 * The limit on a token without `permission: write`: it may change everything but that permission's paths.
 * `source` names whose limit it is.
 */
function heldScope(permission: HeldBy, source = "this token"): PathScope {
  return {
    source,
    paths: HELD_PATHS[permission],
    except: true,
    needs: {
      accepted: permission + "=write",
      permission: permission + ": write",
      code: "token_limit",
    },
  };
}

/** The limits as the engine takes them (pathgrant.rs Spec), or null without any. */
function engineScopes(
  scopes: readonly PathScope[],
): { s: string[][]; n?: string[] } | null {
  if (scopes.length === 0) return null;
  const not = scopes.filter((s) => s.except === true).flatMap((s) => s.paths);
  return {
    s: scopes.filter((s) => s.except !== true).map((s) => [...s.paths]),
    ...(not.length > 0 ? { n: not } : {}),
  };
}

/** Whether `sc` lets its caller change `path`. */
function permits(sc: PathScope, path: string): boolean {
  return sc.paths.some((e) => inside(path, e)) !== (sc.except === true);
}

/** A path write's refusal. */
interface PathRefusal {
  readonly ok: false;
  readonly status: 403;
  readonly reason: string;
  /** The first path outside, or null when the change couldn't be read whole. */
  readonly path: string | null;
  readonly source: string;
  /** The refusal's code, and GitHub's header value, when a permission would lift the limit. */
  readonly code?: PathNeeds["code"];
  readonly accepted?: string;
  /** Every permission it takes, in words (`workflows: write`): together they'd lift the refusal. */
  readonly missing?: readonly string[];
  /** The reason as it's true of other changes that lack the same: its paths are only examples there. */
  readonly shared?: string;
}

type PathAnswer = { readonly ok: true } | PathRefusal;

/** What a writer may do about a change too large to check: one that isn't a push has only this. */
const SMALLER = "make it smaller";

/** A limit that a permission would lift. */
type Lifted = PathScope & { readonly needs: PathNeeds };

const isLifted = (sc: PathScope): sc is Lifted => sc.needs !== undefined;

/**
 * Whether every changed path lies inside every scope; the first refusal names the path and the scope.
 * One that permissions would lift names every permission missing, each with the first path that takes it,
 * so a token made after it is the last one to make. `complete` false: the list was capped, so a
 * path-limited writer fails closed; `smaller` says what else it could do then.
 */
function pathsAllowed(
  scopes: readonly PathScope[],
  changed: readonly string[],
  complete: boolean,
  smaller = SMALLER,
): PathAnswer {
  const first = scopes[0];
  if (first === undefined) return { ok: true };
  const missing = new Map<Lifted, string>();
  for (const p of changed)
    for (const sc of scopes) {
      if (permits(sc, p)) continue;
      if (isLifted(sc)) {
        if (!missing.has(sc)) missing.set(sc, p);
        continue;
      }
      return {
        ok: false,
        status: 403,
        reason:
          sc.except === true
            ? `${sc.source} can't create or change ${sc.paths.join(" or ")}; this changes ${p}`
            : `${sc.source} allows writing ${sc.paths.join(", ")} only; this changes ${p}`,
        path: p,
        source: sc.source,
      };
    }
  const [lacking] = missing;
  if (lacking !== undefined) {
    const [{ source }, path] = lacking;
    const lifted = [...missing.keys()];
    const lacks = `${source} lacks ${permissionsOf(lifted).join(" and ")}, which changing`;
    const paths = [...new Set(missing.values())].join(" and ");
    const takes = `takes (${hintOf(lifted)})`;
    return {
      ok: false,
      status: 403,
      reason: `${lacks} ${paths} ${takes}`,
      shared: `${lacks} files such as ${paths} ${takes}`,
      path,
      source,
      ...needsOf(lifted),
    };
  }
  if (!complete) {
    // Unread paths may be any: the limits a permission would lift say what would.
    const lifted = scopes.filter(isLifted);
    const lead = lifted[0];
    return {
      ok: false,
      status: 403,
      reason:
        lead !== undefined && scopes.every((sc) => sc.except === true)
          ? `githost can't tell whether this changes ${[...new Set(lifted.flatMap((sc) => sc.paths))].join(" or ")}, which ${lead.source} may not, because it's more than githost checks at once (${hintOf(lifted)}, or ${smaller})`
          : `this is more than githost checks against ${first.source} at once: ${smaller}`,
      path: null,
      source: first.source,
      ...needsOf(lifted),
    };
  }
  return { ok: true };
}

/** The permissions these limits stand for, in words, each once. */
function permissionsOf(lifted: readonly Lifted[]): string[] {
  return [...new Set(lifted.map((sc) => sc.needs.permission))];
}

/** Who can lift these limits, all at once: `create a token with workflows: write and administration: write`. */
function hintOf(lifted: readonly Lifted[]): string {
  return "create a token with " + permissionsOf(lifted).join(" and ");
}

/** A refusal's code, header value and permissions, from the limits that permissions would lift. */
function needsOf(
  lifted: readonly Lifted[],
): Pick<PathRefusal, "code" | "accepted" | "missing"> {
  const [first] = lifted;
  return first === undefined
    ? {}
    : {
        code: first.needs.code,
        accepted: [...new Set(lifted.map((sc) => sc.needs.accepted))].join(","),
        missing: permissionsOf(lifted),
      };
}

/** A caller's path check for a write: its changed paths against every limit on what it may change. */
interface PathGate {
  /** Its write is path-limited, so a write must read its paths at all. */
  readonly limited: boolean;
  /** The limits themselves: a push hands them to the engine, which answers what lies outside. */
  readonly scopes: readonly PathScope[];
  check(changed: readonly string[], complete: boolean): PathAnswer;
}

function pathGate(scopes: readonly PathScope[]): PathGate {
  return {
    limited: scopes.length > 0,
    scopes,
    check: (changed, complete) => pathsAllowed(scopes, changed, complete),
  };
}

export type { HeldBy, PathNeeds, PathScope, PathRefusal, PathAnswer, PathGate };
export {
  CONFIG_PATH,
  MODS_PATH,
  JOB_SCOPE,
  MODS_SCOPE,
  WORKFLOW_PATHS,
  engineScopes,
  pathsAllowed,
  heldScope,
  pathGate,
};
