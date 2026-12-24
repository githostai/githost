// What a push's updates are checked against once the engine has answered: the checks that need the
// pushed objects. can() decided, at
// start, everything that doesn't: the role, ref scopes, a lock, deletion, the merge queue's refs.
// Pure: no I/O.
import type {
  PathsOutside,
  ProtectCheck,
  TipInfo,
} from "@githost/engine/contract";
import type * as Protection from "../protection/protection.ts";
import { exempts } from "../protection/protection-held.ts";
import { pathsAllowed, type PathScope } from "../repo/path-gate.ts";
import { covering, normalizePattern, rulesNamed } from "../repo/patterns.ts";
import { ENDED, ZERO_OID } from "../refs/refs.ts";
import type { RefusalCode } from "@githost/lib/http-error";
import type { Command } from "../packs/packs.ts";
import type * as Refs from "../refs/refs.ts";
import type * as Merge from "../merge/merge.ts";

/**
 * Why `c` may not move its protected ref, or null. Creations and deletions are can()'s. `admin`:
 * the writer is an admin, whom a rule that doesn't enforce admins doesn't hold at all, as can() has it;
 * a pull request bypass covers neither force pushes nor merge commits.
 */
function protectedPush(
  c: Command,
  rule: Protection.Summary,
  check: ProtectCheck | undefined,
  admin = false,
): string | null {
  if (c.old === ZERO_OID || c.new === ZERO_OID) return null;
  if (exempts(rule, admin)) return null;
  // The engine checks every update within one budget per push; past it, a protected ref is
  // refused rather than moved unchecked.
  if (check === undefined)
    return "protected: more updates than this host checks in one push";
  if (check.forced && !rule.forcePushes)
    return "protected: force pushes are not allowed (allow_force_pushes)";
  // Fails closed: anything but a definite "no merges" refuses.
  if (rule.linearHistory && check.merges !== false)
    return check.merges === null
      ? `protected: couldn't verify linear history${check.limit !== undefined ? ` within ${String(check.limit)} commits` : ""} (required_linear_history)`
      : "protected: merge commits are not allowed (required_linear_history)";
  return null;
}

/**
 * The parts of its branch's rules an allowed update was let past, by GitHub's rule names: what can() let
 * the pusher bypass (a lock, the pull request requirement, that the rule refuses creating or deleting the
 * branch), and the force push or merge commits of an admin the rule doesn't hold (protectedPush).
 */
function skippedRules(
  c: Command,
  facts: PushFacts,
  rules: readonly Protection.Summary[],
  bypassed: boolean,
  admin: boolean,
  /** It adds to the pusher's own save, as anyone's may (growRefusal): what it went past is a rule's. */
  ownSave = false,
): string[] {
  // Ended work an administrator moved, as nobody else may: audited as that, not a rule's.
  if (bypassed && !ownSave && c.ref.startsWith(ENDED) && c.old !== ZERO_OID)
    return ["ended_work"];
  const check = facts.protect.get(c.ref);
  // The update was allowed, so what any rule that covers its branch refuses, it was let past.
  return [
    ...new Set(
      covering(normalizePattern(c.ref), rules).flatMap((rule) =>
        skippedOf(c, check, rule, bypassed, admin),
      ),
    ),
  ];
}

/** skippedRules' for one rule. */
function skippedOf(
  c: Command,
  check: ProtectCheck | undefined,
  rule: Protection.Summary,
  bypassed: boolean,
  admin: boolean,
): string[] {
  const locked = bypassed && rule.lock ? ["update"] : [];
  if (c.new === ZERO_OID)
    return bypassed && !rule.deletions ? [...locked, "deletion"] : locked;
  if (c.old === ZERO_OID)
    return bypassed && rule.blockCreations ? [...locked, "creation"] : locked;
  const exempt = exempts(rule, admin);
  return [
    ...locked,
    ...(bypassed && rule.pr ? ["pull_request"] : []),
    ...(exempt && !rule.forcePushes && check?.forced === true
      ? ["non_fast_forward"]
      : []),
    ...(exempt && rule.linearHistory && check?.merges === true
      ? ["required_linear_history"]
      : []),
  ];
}

/**
 * Each of the rule's required checks that hasn't passed at a pushed commit, as GitHub's push says
 * it: still running or never reported is "expected", a failure "failing", and a check the rule wants
 * from githost's runner that only someone else reported, expected from the runner. `states` is what
 * the merge gate reads (CiSql.checkStates), so a push and a merge judge one commit alike; it may
 * carry other failing checks after the required ones, which don't hold a push.
 */
function unmetChecks(
  required: readonly string[],
  states: readonly Merge.CheckState[],
): string[] {
  return required.flatMap((context) => {
    const state = states.find((s) => s.context === context)?.state ?? "pending";
    const how =
      state === "success"
        ? null
        : state === "failure"
          ? "is failing"
          : state === "reported"
            ? "is expected from githost's runner"
            : "is expected";
    return how === null ? [] : [`required status check "${context}" ${how}`];
  });
}

/** Each skipped rule in GitHub's words, as its push prints them; githost's own in plain words. */
const SKIPPED_WORDS: Readonly<Record<string, string>> = {
  update: "Cannot update this protected ref.",
  deletion: "Cannot delete this protected branch.",
  required_linear_history: "This branch must not contain merge commits.",
  pull_request: "Changes must be made through a pull request.",
  non_fast_forward: "Cannot force-push to this branch.",
  creation: "Cannot create ref due to creations being restricted.",
  ended_work: "Ended work is moved only by an administrator.",
};

/**
 * What a push tells its pusher of the rules its moved refs went past, as GitHub's push does:
 * "Bypassed rule violations for <ref>:" and a line for each, each required check it went past by
 * name (`unmet`, unmetChecks' by ref). Only refs that moved: a refused one bypassed nothing.
 * Nothing when none was let past a rule.
 */
function bypassLines(
  moved: readonly Refs.Command[],
  unmet: ReadonlyMap<string, readonly string[]>,
): string[] {
  const sentence = (s: string): string =>
    s.charAt(0).toUpperCase() + s.slice(1) + ".";
  return moved.flatMap((c) => {
    const skipped = c.skipped ?? [];
    return skipped.length === 0
      ? []
      : [
          "Bypassed rule violations for " + c.name + ":",
          "",
          ...skipped.flatMap((r) =>
            r === "required_status_checks"
              ? (unmet.get(c.name) ?? []).map((u) => "- " + sentence(u))
              : ["- " + (SKIPPED_WORDS[r] ?? r)],
          ),
          "",
        ];
  });
}

/**
 * A branch's, tag's or proposal's refusal under path grants, or null. `check` missing means the
 * engine didn't answer for the ref: refused, as unknown is (fail closed). What the engine excused
 * because an older commit of the default branch has it stands, for someone held to some folders, only
 * when that commit was a tip here: one in the middle of a push was never checked, and may hold what
 * its pusher couldn't change. For someone who only may not change workflows or githost's own files it
 * always stands: a run whose workflow file isn't the default branch's gets no secrets.
 */
function pathRefusal(
  scopes: readonly PathScope[],
  check: PathsOutside | undefined,
  wasTip: (oid: string) => { readonly ok: boolean },
): UpdateRefusal | null {
  if (check === undefined || check.unknown === true) {
    const r = pathsAllowed(scopes, [], false, FEWER);
    return r.ok
      ? null
      : {
          error: r.reason,
          code: r.code ?? "path_limit",
          cause: { missing: r.missing ?? [], checked: false, shared: r.reason },
        };
  }
  const outside = check.outside ?? [];
  if (outside.length === 0) {
    const { excused } = check;
    if (
      excused === undefined ||
      wasTip(excused.base).ok ||
      scopes.every((s) => s.needs !== undefined)
    )
      return null;
    return {
      error:
        "this starts from " +
        excused.base.slice(0, 7) +
        ", a commit in the default branch's history that was never a branch's tip here, and takes " +
        excused.path +
        " from it, which is outside the paths you may change: rebase onto the default branch's latest commit and push again",
      code: "path_limit",
    };
  }
  // The engine names its first few in order, `.githost/config` before any workflow or mod: so when two
  // permissions are missing, both show in them.
  const r = pathsAllowed(scopes, outside, true);
  if (r.ok) return null;
  const more = (check.count ?? 1) - (r.missing?.length ?? 1);
  const error = more > 0 ? `${r.reason} (and ${String(more)} more)` : r.reason;
  return {
    // After a criss-cross merge the engine excuses nothing, so those paths may be the default branch's.
    error:
      check.crissCross === true
        ? `${error}. This branch and the default branch have each been merged into the other, so githost can't tell which of these you changed: merge the default branch's latest commit into it and push again`
        : error,
    code: r.code ?? "path_limit",
    ...(r.missing === undefined ||
    r.shared === undefined ||
    check.crissCross === true
      ? {}
      : { cause: { missing: r.missing, checked: true, shared: r.shared } }),
  };
}

/** What to do about a push with more to check than githost reads at once. */
const FEWER = "push fewer branches and tags at a time";

/** Refs refused for one cause that each still say it whole; more of them say it once, above. */
const SAID_WHOLE = 3;

/** A push's refusal of one ref, before it's told. */
interface RefRefusal extends UpdateRefusal {
  readonly ref: string;
}

/**
 * The refs a push's token kept back, told once for each cause: past SAID_WHOLE of them, a line for
 * the pusher says why in full, with how many, and each ref's own report only what it lacks. So a
 * repository brought here with a hundred tags reads one refusal, not a hundred (githost#1011).
 */
function toldOnce(refusals: readonly RefRefusal[]): {
  readonly refs: {
    ref: string;
    error: string;
    code?: RefusalCode | undefined;
  }[];
  readonly lines: string[];
} {
  const groups = new Map<string, RefRefusal[]>();
  for (const r of refusals)
    if (r.cause !== undefined) {
      const key = JSON.stringify([r.cause.missing, r.cause.checked]);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [r]);
      else group.push(r);
    }
  const short = new Map<string, string>();
  const lines: string[] = [];
  for (const group of groups.values()) {
    const [first] = group;
    if (first?.cause === undefined || group.length <= SAID_WHOLE) continue;
    const { missing, checked } = first.cause;
    const what = !checked ? "not checked" : "needs " + missing.join(" and ");
    for (const r of group) short.set(r.ref, what + ": see above");
    lines.push(
      `githost: ${countRefs(group.map((r) => r.ref))} refused for one reason: ${first.cause.shared}`,
    );
  }
  return {
    refs: refusals.map(({ ref, error, code }) => ({
      ref,
      error: short.get(ref) ?? error,
      code,
    })),
    lines,
  };
}

/** `2 branches and 81 tags were`. */
function countRefs(refs: readonly string[]): string {
  const tags = refs.filter((r) => r.startsWith("refs/tags/")).length;
  const n = (k: number, one: string, many: string): string[] =>
    k === 0 ? [] : [`${String(k)} ${k === 1 ? one : many}`];
  return (
    [
      ...n(refs.length - tags, "branch", "branches"),
      ...n(tags, "tag", "tags"),
    ].join(" and ") + (refs.length === 1 ? " was" : " were")
  );
}

/** What the engine said about a push, by ref and by tip: what the checks read. */
interface PushFacts {
  readonly tips: ReadonlyMap<string, TipInfo>;
  readonly protect: ReadonlyMap<string, ProtectCheck>;
  readonly outside: ReadonlyMap<string, PathsOutside>;
  /** The default branch, when the push changes its `.githost/`; else null. */
  readonly githost: string | null;
  /** Per pushed branch, what it changes (null: unknown). */
  readonly changed: ReadonlyMap<string, Refs.Changed | null>;
}

/** Why one ref is refused: git's words for it, and which refusal it is where a program can act on it. */
interface UpdateRefusal {
  readonly error: string;
  readonly code?: RefusalCode | undefined;
  /** What a limited writer lacks, when other refs of the push may be refused for the same (toldOnce). */
  readonly cause?: {
    /** The permissions that would let it through; none: its folders are what limits it. */
    readonly missing: readonly string[];
    /** False: githost couldn't tell what the ref changes. */
    readonly checked: boolean;
    /** Why, in words true of every ref refused for it. */
    readonly shared: string;
  };
}

/**
 * Why `c` may not apply, given the engine's answer, or null: a branch must point to a commit, a
 * protected ref's force and merge rules hold, and a path-limited writer's branch or tag stays in
 * its scopes (a tag's commit runs CI too, and needn't be on any branch). A new branch or tag at a
 * commit that was a tip here brings nothing in, so it needs no such check; moving one there may
 * undo someone's changes, so it does. `rules`: the repository's protection rules, each that
 * covers the ref holding it. `admin`: the writer is an admin (protectedPush).
 */
function updateRefusal(
  c: Command,
  facts: PushFacts,
  rules: readonly Protection.Summary[],
  scopes: readonly PathScope[],
  wasTip: (oid: string) => { readonly ok: boolean },
  admin = false,
): UpdateRefusal | null {
  const branch = c.ref.startsWith("refs/heads/");
  if (branch && c.new !== ZERO_OID && facts.tips.get(c.new)?.kind !== "commit")
    return { error: "branch must point to a commit" };
  const over = covering(normalizePattern(c.ref), rules);
  // Every rule that refuses it, as can() names them.
  const held = over.flatMap((rule) => {
    const why = protectedPush(c, rule, facts.protect.get(c.ref), admin);
    return why === null
      ? []
      : over.length === 1
        ? [why]
        : [`${why}, by the ${rulesNamed([rule])}`];
  });
  if (held.length > 0)
    return { error: held.join("; "), code: "branch_protected" };
  if (
    scopes.length > 0 &&
    (branch || c.ref.startsWith("refs/tags/")) &&
    c.new !== ZERO_OID
  ) {
    const there =
      c.old === ZERO_OID && wasTip(facts.tips.get(c.new)?.peeled ?? c.new).ok;
    const refused = there
      ? null
      : pathRefusal(scopes, facts.outside.get(c.ref), wasTip);
    if (refused !== null) return refused;
  }
  return null;
}

/** How long a save too big for one push may go on adding to its branch: several tries, and no more. */
const GROW_MS = 24 * 3_600_000;

/**
 * Why a push may not add to a branch of saved work (githost#904), or null. Its runner saves what's too big for
 * one push in several, each building on the last. Past that the branch is what somebody may have looked
 * at, so it stays as it was: not forced, not after a day, and not once a pull request was opened from it,
 * open or closed. `madeAt`: git-receive.ts savedAt. Fails closed: only a definite "not forced" passes.
 */
function growRefusal(
  check: ProtectCheck | undefined,
  madeAt: number | null,
  now: number,
): UpdateRefusal | null {
  return check?.forced === false && madeAt !== null && now - madeAt <= GROW_MS
    ? null
    : {
        error:
          "ended work is kept as it was: a save adds to its own branch for a day, until a pull request is opened from it. Push to a new one",
        code: "ref_reserved",
      };
}

export type { PushFacts, RefRefusal, UpdateRefusal };
export {
  bypassLines,
  GROW_MS,
  growRefusal,
  pathRefusal,
  protectedPush,
  skippedRules,
  toldOnce,
  unmetChecks,
  updateRefusal,
};
