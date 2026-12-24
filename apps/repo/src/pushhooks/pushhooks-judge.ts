// Judging ref updates by the push hooks, with the Loader calls
// made through the hooks leaf's client (apps/hooks), and the day's registrations admitted from the
// count start read (commit counts them). Runs in RepoService on a push, between the engine's answer
// and commit, and in RepoDomain on its own writes (pushhooks-write.ts). Pure but for the leaf.
//
// Subrequests: none when nothing matches; one /pre-receive when a mod's hook matches, whichever mods' they are;
// one /register when the update brings new mods. Fixed, whatever the push carries. The hooks Worker runs each
// file in a sandbox of its own, JUDGES_MAX at most, and registers any number in as many.
import {
  register as leafRegister,
  judge as leafJudge,
  type HooksService,
} from "@githost/hooks/client";
import { HOOKS_WALL_MS, type HooksAnswer } from "@githost/hooks/contract";
import {
  hookId,
  isModFile,
  JUDGES_MAX,
  MODS_DIR,
  MODS_MAX,
  nameIn,
  reactsTo,
  type EngineConfig,
  type EngineGithost,
  type EngineHooks,
  type HookEvent,
  type Mod,
  type RegisteredHook,
  type Run,
  type SandboxRef,
  type Verdict as HookVerdict,
} from "@githost/hooks/types";
import type { HookChanges, HookSpec } from "@githost/engine/contract";
import { isEnded } from "../refs/refs.ts";
import {
  checkRef,
  checkRegistered,
  registrationProblem,
} from "./pushhooks-check.ts";
import {
  MAX_GLOBS,
  MAX_MATCHERS,
  MAX_SPEC,
  SKIP_OPTION,
  type ModsWrite,
  type ModWrite,
  type Registering,
  type Verdict,
} from "./pushhooks.ts";

// ---- the matchers sent to the engine ----

/**
 * A path glob nothing matches: git paths never hold NUL. Hooks of the other event keep their index
 * in the spec (the answer's `m` is registration order), at one glob step a path.
 */
const NEVER = "\u0000";

/**
 * The engine's matchers for a mod's hooks of `event`: every hook in registration order, another event's
 * matching nothing. A mod that fails its checks sends none: judge() refuses for it.
 */
function matchers(mod: Mod, event: HookEvent): HookSpec["m"] {
  if (registrationProblem(mod) !== null) return [];
  return mod.hooks.map((h) =>
    h.event === event
      ? { p: h.paths ?? [], c: h.content }
      : { p: [NEVER], c: false },
  );
}

/** One hook that judges pushes: its file, and its place there. */
interface Judge {
  readonly mod: Mod;
  readonly i: number;
  readonly h: RegisteredHook;
}

/** Every hook that judges a push, by file and then by place: what the push's spec numbers. */
const judgesOf = (mods: readonly Mod[]): Judge[] =>
  mods.flatMap((mod) =>
    registrationProblem(mod) !== null
      ? []
      : mod.hooks.flatMap((h, i) =>
          h.event === "pre-receive" ? [{ mod, i, h }] : [],
        ),
  );

/** The engine's spec for the hooks that judge a push, null without one: what ReceiveHead.hooks carries. */
function specOf(mods: readonly Mod[]): HookSpec | null {
  const judges = judgesOf(mods);
  return judges.length === 0
    ? null
    : { m: judges.map(({ h }) => ({ p: h.paths ?? [], c: h.content })) };
}

// ---- refs ----

/**
 * A ref glob: `*` within a segment, `**` across; anything else literal. Matched in
 * O(pattern × ref) steps, never backtracking: the globs are a mod's.
 */
function refMatches(pattern: string, ref: string): boolean {
  // can[j]: the pattern so far matches ref's first j characters.
  let can = new Uint8Array(ref.length + 1);
  can[0] = 1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    const next = new Uint8Array(ref.length + 1);
    if (c === "*") {
      const across = pattern.charAt(i + 1) === "*";
      if (across) i++;
      for (let j = 0; j <= ref.length; j++)
        next[j] =
          can[j] === 1 ||
          (j > 0 && next[j - 1] === 1 && (across || ref.charAt(j - 1) !== "/"))
            ? 1
            : 0;
    } else
      for (let j = 1; j <= ref.length; j++)
        next[j] = can[j - 1] === 1 && ref.charAt(j - 1) === c ? 1 : 0;
    can = next;
  }
  return can[ref.length] === 1;
}

const bytes = new TextEncoder();

/** The globs' bytes times the paths', at most, that mayCover tries: past it every hook may. */
const COVER_STEPS = 2_000_000;

/**
 * Whether one of `globs` may cover one of `paths`: the engine's own match (owners.rs glob: `*` and
 * `?` within a segment, `**` across, bytes), never backtracking. Null globs cover every path; more
 * than COVER_STEPS of work is a yes, since a yes is looked at again and a no is final.
 */
function mayCover(
  globs: readonly string[] | null,
  paths: readonly string[],
): boolean {
  if (globs === null || globs.length === 0) return true;
  const ps = globs.map((g) => bytes.encode(g.replace(/^\/+/, "")));
  const ss = paths.map((p) => bytes.encode(p));
  const total = (xs: readonly Uint8Array[]): number =>
    xs.reduce((n, x) => n + x.length + 1, 0);
  if (total(ps) * total(ss) > COVER_STEPS) return true;
  return ps.some((p) => ss.some((s) => covers(p, s)));
}

const SLASH = 47;
const STAR = 42;
const ANY = 63;

function covers(p: Uint8Array, s: Uint8Array): boolean {
  // can[j]: the glob so far matches s's first j bytes.
  let can = new Uint8Array(s.length + 1);
  can[0] = 1;
  for (let i = 0; i < p.length; i++) {
    const next = new Uint8Array(s.length + 1);
    if (p[i] === STAR) {
      const across = p[i + 1] === STAR;
      const dirs = across && p[i + 2] === SLASH;
      i += dirs ? 2 : across ? 1 : 0;
      /** The glob so far matched somewhere before here. */
      let before = 0;
      for (let j = 0; j <= s.length; j++) {
        const slash = j > 0 && s[j - 1] === SLASH;
        next[j] =
          can[j] === 1 ||
          (dirs
            ? slash && before === 1
            : j > 0 && next[j - 1] === 1 && (across || !slash))
            ? 1
            : 0;
        if (can[j] === 1) before = 1;
      }
    } else
      for (let j = 1; j <= s.length; j++)
        next[j] =
          can[j - 1] === 1 &&
          (p[i] === ANY ? s[j - 1] !== SLASH : s[j - 1] === p[i])
            ? 1
            : 0;
    can = next;
  }
  return can[s.length] === 1;
}

/** The hooks of `mod` that hear `event`, by index: a push's, those whose `ref` covers the one it moved. */
function hearers(mod: Mod, event: string, ref: string | null): number[] {
  return mod.hooks.flatMap((h, i) =>
    reactsTo(h, event) &&
    (ref === null || h.ref === null || h.ref.some((p) => refMatches(p, ref)))
      ? [i]
      : [],
  );
}

/**
 * Refs hooks judge: branches, not the merge queue's own. Nor saved work (ended/) where the repository
 * isn't public: a save keeps what would be lost and proposes nothing, and a branch or a merge made from it
 * is judged whole, against what it moves (pushhooks.rs), whether or not its commits are here already
 * (#691). In a public repository no list or clone shows a save to a stranger, but whoever has its full
 * commit id can still open it (#776). So a hook that keeps something from being published judges it there
 * as any branch.
 */
function judged(ref: string, isPublic: boolean): boolean {
  return (
    ref.startsWith("refs/heads/") &&
    !ref.startsWith("refs/heads/gh-readonly-queue/") &&
    (isPublic || !isEnded(ref))
  );
}

// ---- the engine's answer ----

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `.githost/config` as the engine parsed it (config.rs), read as main's types have it. */
function configOf(
  v: { [k: string]: unknown } | undefined,
): EngineConfig | undefined {
  if (v === undefined) return undefined;
  if (typeof v.error === "string") return { error: v.error };
  return {
    keys: isObject(v.keys) ? v.keys : {},
    warnings: Array.isArray(v.warnings)
      ? v.warnings.filter((w): w is string => typeof w === "string")
      : undefined,
  };
}

/** The engine contract's push-hooks answer, as the judge reads it. */
function engineHooksOf(h: HookChanges | undefined): EngineHooks | undefined {
  if (h === undefined) return undefined;
  const g = h.githost;
  return {
    refs: h.refs,
    githost:
      g === undefined
        ? undefined
        : {
            ref: g.ref,
            tree: g.tree,
            outside: g.outside,
            mods: g.mods,
            register: g.register,
            config: configOf(g.config),
            error: g.error,
          },
  };
}

// ---- registering ----

/** The refusal past the day's registrations: when it resets, and the ways out that stay open. */
function pastRegistering(a: Registering, now: number): string {
  const left = Math.max(0, a.resets - now);
  const h = Math.floor(left / 3_600_000);
  const m = Math.ceil((left % 3_600_000) / 60_000);
  return `this repository has registered ${String(a.count)} new or changed mods today, and ${String(a.limit)} is the most a day. The count starts again at ${new Date(a.resets).toISOString().slice(11, 16)} UTC, in ${h > 0 ? `${String(h)} h ` : ""}${String(m)} min. Until then, taking a mod out still works, and an admin can push past today's hooks with -o ${SKIP_OPTION}=skip: neither registers anything.`;
}

interface Registered {
  readonly write: ModsWrite;
  readonly warnings: readonly string[];
  /** Files loaded to register them: new ones, and changed ones. */
  readonly loaded: number;
}

/** What the judge needs of the world: the leaf, the repository's key, and the clock. */
interface Leaf {
  readonly hooks: HooksService;
  readonly key: string;
  readonly now: number;
}

/**
 * Where a repository's mods were before MODS_DIR (githost#573), and the name the one there is stored by. It can go
 * once no repository has one there, a deleted one that can still be restored among them: without `kept` below, the next
 * push that changes `.githost/` would end that mod without a word.
 */
const OLD_FILE = "register.ts";

/**
 * The mods an update of the default branch that changes `.githost/` leaves: config parsed, and each new or
 * changed file stripped and registered, all in one call to the leaf. A file is unchanged where its name and
 * its blob both are. A string: why the update is refused.
 */
async function register(
  leaf: Leaf,
  g: EngineGithost,
  current: readonly Mod[],
  registering: Registering,
): Promise<Registered | string> {
  if (g.error !== undefined) return g.error;
  if (g.tree === undefined)
    return { write: { ref: g.ref, mods: [] }, warnings: [], loaded: 0 };
  // An engine from before MODS_DIR: never taken as a repository with none.
  if (g.mods === undefined)
    return "githost is being updated, and couldn't read the mods: push again in a minute";
  if (g.config !== undefined && "error" in g.config)
    return `.githost/config: ${g.config.error}`;
  const old = g.register;
  // Both would be one mod twice, or one that runs on once the other is deleted.
  const twin =
    old === undefined
      ? undefined
      : g.mods.find((m) => m.name === OLD_FILE || m.oid === old.oid);
  if (twin !== undefined)
    return `.githost/${OLD_FILE} is still here beside ${MODS_DIR}/${twin.name}: delete the old one, as with git rm .githost/${OLD_FILE}`;
  // Not moved yet: what the deploy carried over goes on, until the file moves or is deleted. Known by its blob, as
  // a branch about to be the default one, or a merge queue's group, is read as if it had just been made.
  const kept = current.find(
    (m) => m.file === OLD_FILE && m.bundle === old?.oid,
  );
  if (old?.changed === true && kept === undefined)
    return `mods are in ${MODS_DIR}/ now, each in a file of its own, and .githost/${OLD_FILE} isn't read anymore: move it there, as with git mv .githost/${OLD_FILE} ${MODS_DIR}/${OLD_FILE}`;
  const warnings = (g.config?.warnings ?? []).map(
    (w) => `.githost/config: ${w}`,
  );
  const mods: ModWrite[] = [];
  const fresh: { file: string; bundle: string; code: string }[] = [];
  if (kept !== undefined) mods.push({ ...kept, code: null });
  // With the one not moved yet, which is a mod as they are.
  const count = mods.length + g.mods.length;
  if (count > MODS_MAX)
    return `this would make ${String(count)} mods, and ${String(MODS_MAX)} is the most a repository has: put some in one file, or take some out`;
  for (const m of g.mods) {
    if (!isModFile(m.name))
      return `${MODS_DIR}/${m.name}: a mod's file name is letters, digits, ".", "_" and "-", at most 64 characters with its .ts`;
    const had = current.find((c) => c.file === m.name && c.bundle === m.oid);
    if (had !== undefined) {
      mods.push({ ...had, code: null });
      continue;
    }
    if (m.source === undefined)
      return `${m.name}: ${m.error ?? "it couldn't be read"}`;
    // Only a registering update evaluates the stripper: no cost to any other request.
    const stripped = (await import("./pushhooks-strip.ts")).strip(
      m.source,
      m.name,
    );
    if ("error" in stripped) return stripped.error;
    fresh.push({ file: m.name, bundle: m.oid, code: stripped.code });
  }
  if (registering.count + fresh.length > registering.limit)
    return pastRegistering(registering, leaf.now);
  if (fresh.length > 0) {
    const answers = await leafRegister(leaf.hooks, {
      key: leaf.key,
      mods: fresh,
    });
    for (const [i, f] of fresh.entries()) {
      const made = modOf(f.file, f.bundle, answers[i]);
      if (typeof made === "string") return made;
      mods.push({ ...made, code: f.code });
    }
  }
  mods.sort((a, b) => (a.file < b.file ? -1 : 1));
  const judging = mods.filter((m) =>
    m.hooks.some((h) => h.event === "pre-receive"),
  );
  if (judging.length > JUDGES_MAX)
    return `this would make ${String(judging.length)} mods with a pre-receive hook (${judging.map((m) => m.file).join(", ")}), and ${String(JUDGES_MAX)} is the most: put some of those hooks in one file`;
  const over = tooMany(mods);
  if (over !== null) return over;
  return { write: { ref: g.ref, mods }, warnings, loaded: fresh.length };
}

/**
 * The mod a file is, from what the leaf answered of it; a string: why it isn't one. Checked, never trusted:
 * the file shares the runtime's isolate.
 */
function modOf(
  file: string,
  bundle: string,
  got: HooksAnswer | undefined,
): Mod | string {
  if (got === undefined) return `${file}: it wasn't answered for`;
  if (!got.ran) return `${file}: ${got.message}`;
  const checked = checkRegistered(got.result);
  if ("error" in checked) return `${file}: ${checked.error}`;
  return {
    file,
    bundle,
    hooks: checked.hooks.map((h) => ({ ...h, name: hookId(file, h.name) })),
    permissions: checked.permissions,
  };
}

/** Why the mods have more hooks or globs than githost takes; null: they fit. */
function tooMany(mods: readonly Mod[]): string | null {
  const hooks = mods.flatMap((m) => m.hooks);
  const spec = specOf(mods);
  return hooks.length > MAX_MATCHERS ||
    hooks.some((h) => (h.paths ?? []).length > MAX_GLOBS) ||
    encodeURIComponent(JSON.stringify(spec)).length > MAX_SPEC
    ? `too many hooks or globs: at most ${String(MAX_MATCHERS)} hooks over all the mods here, ${String(MAX_GLOBS)} globs a hook, and ${String(MAX_SPEC)} bytes of globs over the hooks that judge pushes. Combine hooks, or use broader globs.`
    : null;
}

// ---- judging ----

interface Update {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

interface JudgeInput {
  readonly leaf: Leaf;
  /** The mods registered now, and the code of those that judge pushes, by file. */
  readonly mods: readonly Mod[];
  readonly codes: Readonly<Record<string, string>>;
  readonly engine: EngineHooks | undefined;
  readonly updates: readonly Update[];
  readonly pusher: { readonly name: string; readonly kind: string };
  readonly admin: boolean;
  /** `-o githost.hooks=skip`, an admin's. */
  readonly skip: boolean;
  /** Anyone may read the repository, saved work included (judged). */
  readonly isPublic: boolean;
  readonly registering: Registering;
}

/** Who refuses: a hook, by its name here; a file that failed; or a `.githost/` githost can't take. */
const whoOf = (by: string): string => (by.includes("/") ? `mod ${by}` : by);

const refusalLine = (
  ref: string,
  v: { refuse: string; by: string },
): string => {
  return `${whoOf(v.by)} refused ${ref}:\n  ${v.refuse.split("\n").join("\n  ")}`;
};

/** The most of a refusal's first line its `ng` reason carries. */
const REASON_MAX = 100;

/** The most hooks a refusal names; the record of runs has them all. */
const NAMED = 3;

/** The hooks of one mod a push ran, for a refusal about all of them at once: they're run in one call, so any of them may be why. */
function named(names: readonly string[]): string {
  if (names.length === 1) return `the hook ${names[0] ?? ""}`;
  const more = names.length - NAMED;
  const shown =
    more > 0
      ? `${names.slice(0, NAMED).join(", ")} and ${String(more)} more`
      : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
  return `the hooks ${shown}`;
}

/**
 * The refusal's first line, bounded: git prints the `ng` reason on the `! [remote rejected]` line,
 * which survives a pusher's `| tail` when the `remote:` lines above it don't (program#396).
 */
const reasonOf = (refuse: string): string => {
  const first =
    refuse
      .split("\n")
      .find((l) => l.trim() !== "")
      ?.trim() ?? "";
  // By code point, so a cut never splits a surrogate pair into U+FFFD.
  const points = Array.from(first);
  return points.length > REASON_MAX
    ? `${points.slice(0, REASON_MAX - 1).join("")}…`
    : first;
};

const ngOf = (v: { refuse: string; by: string }): string => {
  const said = reasonOf(v.refuse);
  const base = v.by.includes("/")
    ? `refused by mod ${v.by}`
    : `refused: ${v.by} failed`;
  return said === "" ? base : `${base}: ${said}`;
};

/** Judge `x.updates` by the mods registered now, and register what the push changes in .githost/. */
async function judge(x: JudgeInput): Promise<Verdict> {
  const refused = new Map<string, string>();
  const lines: string[] = [];
  const runs: Run[] = [];
  let write: ModsWrite | null = null;
  let registered = 0;
  const refuse = (ref: string, v: { refuse: string; by: string }): void => {
    // Each that refuses is said; the reason git prints beside the ref is the first's.
    if (!refused.has(ref)) refused.set(ref, ngOf(v));
    lines.push(refusalLine(ref, v));
  };
  const verdict = (): Verdict => ({
    judgedBy: versionOf(x.mods),
    refused: [...refused],
    lines,
    runs,
    write,
    registered,
  });
  const g = x.engine?.githost;
  // The mods this push leaves, if it changes .githost/ on the default branch: code in the
  // repository, so it's whoever's may push there.
  if (g !== undefined && x.updates.some((u) => u.ref === g.ref)) {
    let made: Registered | string;
    try {
      made = await register(x.leaf, g, x.mods, x.registering);
    } catch (e) {
      made = `they couldn't be registered: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (typeof made === "string")
      refuse(g.ref, { refuse: made, by: "the mods" });
    else {
      write = made.write;
      registered = made.loaded;
      lines.push(...made.warnings);
    }
  }
  if (x.mods.length === 0) return verdict();
  // A stored mod that fails the checks: its file doesn't load. Every judged update is refused but a repair (a
  // push that changes only .githost/), whoever's: no push can make a stored one fail, so this lets no one past
  // a rule, where a hook that throws on a push would.
  const broken = x.mods.flatMap((m) => {
    const p = registrationProblem(m);
    return p === null ? [] : [`${m.file}: ${p}`];
  })[0];
  const skipLine = (ref: string, recovery: boolean): string =>
    `hooks skipped for ${ref}: ${recovery ? "a push that changes only .githost/" : `-o ${SKIP_OPTION}=skip by an admin`}`;
  if (broken !== undefined) {
    for (const u of x.updates) {
      if (!judged(u.ref, x.isPublic) || refused.has(u.ref)) continue;
      const recovery = g !== undefined && g.ref === u.ref && !g.outside;
      if (x.skip || recovery) lines.push(skipLine(u.ref, recovery));
      else
        refuse(u.ref, {
          refuse: `a registered mod is invalid (${broken}). Push a fix to .githost/ on its own, or an admin can push with -o ${SKIP_OPTION}=skip.`,
          by: "the mods",
        });
    }
    return verdict();
  }
  const byRef = new Map((x.engine?.refs ?? []).map((r) => [r.ref, r]));
  const judges = judgesOf(x.mods);
  const toRun: SandboxRef[] = [];
  const run = (
    u: Update,
    { mod, h }: Judge,
    outcome: Run["outcome"],
    message: string | null,
    ms = 0,
  ): Run => ({
    ref: u.ref,
    old: u.old,
    new: u.new,
    hook: h.name,
    event: "pre-receive",
    outcome,
    message,
    ms,
    bundle: mod.bundle,
  });
  for (const u of x.updates) {
    if (!judged(u.ref, x.isPublic) || refused.has(u.ref)) continue;
    const e = byRef.get(u.ref);
    const changes = e?.changes ?? [];
    const cut = new Set(e?.cut ?? []);
    // The hooks that match: by ref, and by path (a hook without paths: every update).
    const matched = judges.flatMap(({ h }, i) =>
      (h.ref === null ? true : h.ref.some((p) => refMatches(p, u.ref))) &&
      (h.paths === null || changes.some((c) => c.m.includes(i)) || cut.has(i))
        ? [i]
        : [],
    );
    // An admin's .githost/-only push to the default branch skips them (the way out of a broken
    // hook), and so does an admin's `-o githost.hooks=skip`. Recorded as skipped, never passed.
    const recovery =
      x.admin && g !== undefined && g.ref === u.ref && !g.outside;
    if (matched.length > 0 && (x.skip || recovery)) {
      for (const j of matched.flatMap((i) => judges[i] ?? []))
        runs.push(
          run(
            u,
            j,
            "skipped",
            recovery
              ? "an admin's push that changes only .githost/"
              : `an admin skipped hooks (-o ${SKIP_OPTION}=skip)`,
          ),
        );
      lines.push(skipLine(u.ref, recovery));
      continue;
    }
    // Fail closed on what a matched hook asked for and couldn't see. One that takes part of a push says a push may be
    // too big to show it whole, and not that a file githost couldn't read may go by unseen (githost#1020).
    const unread = matched.flatMap((i) => {
      const j = judges[i];
      const c = changes.find(
        (x) =>
          x.m.includes(i) && x.omitted === "unreadable" && x.size === undefined,
      );
      return j === undefined || c === undefined ? [] : [{ j, path: c.path }];
    });
    const lost = unread[0];
    if (lost !== undefined) {
      for (const { j, path } of unread)
        runs.push(run(u, j, "cut", `githost couldn't read ${path}`));
      refuse(u.ref, {
        refuse: `githost couldn't read ${lost.path}, so this couldn't be checked and nothing was changed. The trouble is githost's and not the file's: try again.`,
        by: lost.j.h.name,
      });
      continue;
    }
    const blind = matched.flatMap((i) => {
      const j = judges[i];
      if (j === undefined || j.h.partial) return [];
      const { h } = j;
      if (cut.has(i))
        return [
          {
            j,
            why: "over 1,000 changed paths, or versions of files in its commits, or too large a tree",
          },
        ];
      const om = changes.find(
        (c) => c.m.includes(i) && c.omitted !== undefined && h.content,
      );
      if (om !== undefined)
        return [
          {
            j,
            why:
              om.omitted === "size"
                ? `${om.path}${om.commit === undefined ? "" : ` in ${om.commit.slice(0, 7)}`} is over 64 KiB`
                : om.omitted === "total"
                  ? om.commit === undefined
                    ? "the push's text is over 1 MiB in all"
                    : "the text its commits bring is over 2 MiB in all"
                  : `${om.path} couldn't be read`,
          },
        ];
      return [];
    });
    const first = blind[0];
    if (first !== undefined) {
      for (const b of blind)
        runs.push(
          run(u, b.j, "cut", `couldn't see all of this push: ${b.why}`),
        );
      refuse(u.ref, {
        refuse: `couldn't see all of this push: ${first.why}. Push in smaller pieces, or, if the hook can judge part of a push, set partial: true in its matcher.`,
        by: first.j.h.name,
      });
      continue;
    }
    if (matched.length === 0) continue;
    toRun.push({
      ref: u.ref,
      old: u.old,
      new: u.new,
      changes: changes.filter((c) => c.m.some((i) => matched.includes(i))),
      cut: matched.filter((i) => cut.has(i)),
      hooks: matched,
    });
  }
  if (toRun.length === 0) return verdict();
  // Each file runs apart, on the refs its own hooks matched, which its sandbox knows by their place there.
  const asked = x.mods.flatMap((mod) => {
    const at = new Map(
      judges.flatMap((j, i) => (j.mod === mod ? [[i, j.i] as const] : [])),
    );
    const here = (is: readonly number[]): number[] =>
      is.flatMap((i) => at.get(i) ?? []);
    const refs = toRun.flatMap((r): SandboxRef[] =>
      here(r.hooks).length === 0
        ? []
        : [
            {
              ...r,
              hooks: here(r.hooks),
              cut: here(r.cut),
              changes: r.changes.flatMap((c) =>
                here(c.m).length === 0 ? [] : [{ ...c, m: here(c.m) }],
              ),
            },
          ],
    );
    return refs.length === 0 ? [] : [{ mod, refs }];
  });
  const sent = asked.flatMap(({ mod, refs }) => {
    const code = x.codes[mod.file];
    return code === undefined
      ? []
      : [
          {
            file: mod.file,
            bundle: mod.bundle,
            code,
            input: { pusher: x.pusher, refs },
          },
        ];
  });
  const answers =
    sent.length === 0
      ? []
      : await leafJudge(x.leaf.hooks, { key: x.leaf.key, mods: sent });
  const answerOf = new Map(
    sent.flatMap(({ file }, k) => {
      const a = answers[k];
      return a === undefined ? [] : [[file, a] as const];
    }),
  );
  for (const { mod, refs } of asked) {
    // One whose code is missing, or that wasn't answered for, refuses: no mod is passed over.
    const answer = answerOf.get(mod.file) ?? {
      ran: false,
      why: "threw",
      message: "couldn't be run",
      ms: 0,
    };
    for (const r of refs) {
      const hooks = r.hooks.flatMap((i): Judge[] => {
        const h = mod.hooks[i];
        return h === undefined ? [] : [{ mod, i, h }];
      });
      if (!answer.ran) {
        const why =
          answer.why === "timeout"
            ? `timed out after ${String(HOOKS_WALL_MS / 1000)} s`
            : answer.message;
        for (const j of hooks)
          runs.push(
            run(
              r,
              j,
              answer.why === "timeout" ? "timeout" : "threw",
              why,
              answer.ms,
            ),
          );
        refuse(r.ref, {
          refuse: `${named(hooks.map(({ h }) => nameIn(h.name)))} ${why}. An admin can push a fix to .githost/ on its own, or push with -o ${SKIP_OPTION}=skip.`,
          by: mod.file,
        });
        continue;
      }
      // Checked, never trusted: a refusal is a matched hook's, or its file's.
      const got = checkRef(
        answer.result,
        r.ref,
        hooks.map(({ h }) => nameIn(h.name)),
        HOOKS_WALL_MS,
      );
      const v: HookVerdict =
        got === null
          ? { refuse: "its hooks gave no answer", by: mod.file }
          : got.verdict === null
            ? null
            : {
                refuse: got.verdict.refuse,
                by:
                  got.verdict.by === ""
                    ? mod.file
                    : hookId(mod.file, got.verdict.by),
              };
      // Inside the isolate the clock stands still between I/O, so a hook can't time itself: every run of this
      // call records the call, isolate start included, as the leaf timed it.
      for (const h of got?.runs ?? []) {
        const j = hooks.find((x) => nameIn(x.h.name) === h.hook);
        if (j !== undefined)
          runs.push(
            run(
              r,
              j,
              h.outcome,
              h.outcome === "pass" && h.message === null
                ? unseen(r, j)
                : h.message,
              h.outcome === "not-reached" ? 0 : answer.ms,
            ),
          );
      }
      lines.push(...(got?.logs ?? []).map((l) => `${mod.file}: ${l}`));
      if (v !== null) refuse(r.ref, v);
    }
  }
  return verdict();
}

/** What a hook that passed an update didn't see of it (only one that takes part of a push is run then), or null. */
function unseen(r: SandboxRef, { i, h }: Judge): string | null {
  if (r.cut.includes(i))
    return "saw only part of this push: it changes too much to show all of it";
  const left = h.content
    ? r.changes.filter((c) => c.m.includes(i) && c.omitted !== undefined)
    : [];
  const [first] = left;
  if (first === undefined) return null;
  return left.length === 1
    ? `saw only part of this push: the text of ${first.path} was left out`
    : `saw only part of this push: the text of ${String(left.length)} files was left out, ${first.path} among them`;
}

/** Which files these mods are, at which version: what a verdict was judged by. */
const versionOf = (mods: readonly Mod[]): string[] =>
  mods.map((m) => `${m.file} ${m.bundle}`);

export type { JudgeInput, Leaf, Registered, Update };
export {
  engineHooksOf,
  judge,
  judged,
  hearers,
  matchers,
  modOf,
  mayCover,
  refMatches,
  register,
  specOf,
  tooMany,
  versionOf,
};
