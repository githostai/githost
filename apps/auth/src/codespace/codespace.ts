// The codespace aspect of the Account Domain, at a person's object: the codespaces they made
// (githost/program#474). A codespace is a computer of theirs that githost runs: a runner of its own
// kind, with no one agent, and this record beside it. Only its person opens it (codespace-ops.ts
// requirePerson), and its name is looked up nowhere but at the caller's own object, so somebody else's
// is answered exactly as one that doesn't exist.
import { isAgentImage, type AgentImage } from "@githost/lib/agent-image";
import type { AgentSize } from "@githost/lib/agent-size";
import * as Inbound from "@githost/lib/inbound";
import type { RunnerCodespaceMessage } from "@githost/lib/inbound";
import { isAgentSize } from "@githost/lib/agent-size";
import { isCodespaceName } from "@githost/lib/app-address";
import type { GitIdentity } from "@githost/lib/git-identity";
import {
  imageAskedOf,
  type ImageAsked,
  type JobDevcontainer,
} from "@githost/lib/devcontainer";
import { machineSetupOf, type MachineSetup } from "@githost/lib/machine-setup";
import { machineCrashOf, type MachineCrash } from "@githost/lib/machine-crash";
import {
  machineUnsavedOf,
  type MachineUnsaved,
} from "@githost/lib/machine-unsaved";
import {
  machineUnpushedOf,
  type MachineUnpushed,
} from "@githost/lib/machine-unpushed";
import { isRefName } from "@githost/repo/refs";
import type { OrgCodespaces } from "@githost/repo/tenant";
import type { AgentFolders } from "@githost/lib/agent-folders";
import { isMachineState, type MachineState } from "@githost/lib/machine-state";
import type * as Runner from "../runner/runner.ts";

/** Most made in one press, and most named in one stop or delete. */
const MAX_AT_ONCE = 20;
/** Counts past this say so rather than read on: there's no limit on how many a person has. */
const COUNTED = 100;
/** Most characters of a display name, as on GitHub. */
const MAX_DISPLAY_NAME = 48;
/** Idle minutes before one sleeps: GitHub's default, and its least and most. */
const IDLE_MINUTES = { default: 30, min: 5, max: 240 } as const;
/** Minutes asleep before one is deleted: GitHub's 30 days, its default and its most; 0: as it sleeps. */
const RETENTION_MINUTES = { default: 43_200, max: 43_200 } as const;

/**
 * The longest one is kept asleep, whatever it's set to: its saved disk goes 30 days after it was last
 * saved or woken (Cloudflare's snapshots), so githost deletes it, and says so, half a day before that.
 */
const KEPT_MS = 29.5 * 24 * 60 * 60_000;
/**
 * The least one is kept when it failed, or when an organization's owner stopped it, whatever it's set to:
 * its person didn't choose that moment, and may want what's on it.
 */
const KEPT_LEAST_MS = 7 * 24 * 60 * 60_000;

/** Where a clone's remote is: `repository` "owner/name" on githost, else `url`, the remote without credentials. */
type CodespaceKeepWhere =
  /** `own`: the codespace's own repository, whose owners hear when its work there couldn't be kept. */
  | { readonly repository: string; readonly own?: true }
  | { readonly url: string }
  | Record<never, never>;

/**
 * One clone's answer to a keep (codespace-keep-ops.ts): kept at its ref; nothing unpushed; `failed`, a push
 * githost should have taken that didn't go, which holds its disk; or `unkept`, unpushed work githost can't
 * take (a repository its person can't push to, or a remote elsewhere), which is named to them and holds nothing.
 */
type CodespaceKeepClone = { readonly path: string } & CodespaceKeepWhere &
  (
    | {
        readonly kept: { readonly ref: string; readonly sha: string };
        readonly left?: CodespaceLeft | undefined;
      }
    | { readonly nothing: true; readonly left?: CodespaceLeft | undefined }
    | {
        readonly failed: string;
        readonly because?: CodespaceUnsavedFor | undefined;
      }
    | { readonly unkept: string }
  );

/** The files of a clone that no push takes (over 100 MB), so they're on its disk alone: how many, and the first few. */
interface CodespaceLeft {
  readonly files: number;
  readonly named: readonly string[];
}

/**
 * Why a clone's work couldn't be saved, where somebody can do something about it: its owner's storage is used up, or
 * it holds keys push protection refuses. `slow`: a file kept in Git LFS had all the time one its size is given, and
 * didn't arrive. `parts`: nothing is wrong, and it's so large that the next try goes on with it.
 */
type CodespaceUnsavedFor = "storage" | "secrets" | "slow" | "parts";

const UNSAVED_FOR: readonly CodespaceUnsavedFor[] = [
  "storage",
  "secrets",
  "slow",
  "parts",
];

const unsavedFor = (v: unknown): CodespaceUnsavedFor | undefined =>
  UNSAVED_FOR.find((one) => one === v);

/** The names an answer gives of a clone's files that weren't saved, at most. */
const LEFT_NAMED = 3;

/** An answer's `left`, or undefined where it isn't one. */
function leftOf(v: unknown): CodespaceLeft | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const files: unknown = Reflect.get(v, "files");
  const named: unknown = Reflect.get(v, "named");
  return typeof files === "number" &&
    Number.isSafeInteger(files) &&
    files > 0 &&
    Array.isArray(named) &&
    named.length <= Math.min(files, LEFT_NAMED) &&
    named.every((n: unknown) => typeof n === "string" && n.length <= 1000)
    ? { files, named }
    : undefined;
}

/** "a.bin", "a.bin and b.bin", "a.bin, b.bin, c.bin and 4 more": the files `left` says. */
function leftNames({ files, named }: CodespaceLeft): string {
  const more = files - named.length;
  const names = more > 0 ? [...named, String(more) + " more"] : named;
  return names.length < 2
    ? names.join("")
    : names.slice(0, -1).join(", ") + " and " + (names.at(-1) ?? "");
}

/** All that `clones` say weren't saved, as one; null: none. */
function leftIn(clones: readonly unknown[]): CodespaceLeft | null {
  const all = clones.flatMap((one) => {
    const left =
      typeof one === "object" && one !== null
        ? leftOf(Reflect.get(one, "left"))
        : undefined;
    return left === undefined ? [] : [left];
  });
  return all.length === 0
    ? null
    : {
        files: all.reduce((n, l) => n + l.files, 0),
        named: all.flatMap((l) => l.named).slice(0, LEFT_NAMED),
      };
}

/** POST /codespaces/keep/:id: its githostd's answer, each clone's; `failed` when it couldn't do the job at all. */
interface CodespaceKeepAnswer {
  readonly clones: readonly CodespaceKeepClone[];
  readonly failed?: string | undefined;
}

/** The same, for a job that asked for downloads: what was sent (codespace-last-ops.ts `sentOf`); `failed`: not all. */
interface CodespaceLastAnswer {
  readonly downloads: readonly unknown[];
  readonly failed?: string | undefined;
}

/** How keeping a codespace's work stands (CodespaceVal's `save`). */
interface CodespaceSave {
  readonly failed: string | null;
  readonly unkept: readonly string[];
  /** Files no push takes, so not saved with the rest. */
  readonly left: CodespaceLeft | null;
}

/** A clone's remote, for its person: "owner/name", or its URL; "a clone at <path>" with neither. */
function keepCloneName(one: CodespaceKeepClone): string {
  return "repository" in one
    ? one.repository
    : "url" in one
      ? one.url
      : "a clone at " + one.path;
}

/** The clones in a keep's last answer as stored (CodespaceKeep's clones). */
function clonesIn(stored: string | null): readonly unknown[] {
  if (stored === null) return [];
  const answer: unknown = JSON.parse(stored);
  const clones: unknown =
    typeof answer === "object" && answer !== null
      ? Reflect.get(answer, "clones")
      : undefined;
  return Array.isArray(clones) ? clones : [];
}

/** The unkept clones' names in a keep's last answer as stored (CodespaceKeep's clones), each once. */
function unkeptOf(stored: string | null): readonly string[] {
  const names = clonesIn(stored).flatMap((one: unknown): string[] => {
    if (typeof one !== "object" || one === null) return [];
    if (typeof Reflect.get(one, "unkept") !== "string") return [];
    const repository: unknown = Reflect.get(one, "repository");
    const url: unknown = Reflect.get(one, "url");
    const path: unknown = Reflect.get(one, "path");
    return [
      typeof repository === "string"
        ? repository
        : typeof url === "string"
          ? url
          : "a clone at " + String(path),
    ];
  });
  return [...new Set(names)];
}

/**
 * What its repository's owners are told of a codespace's work: that it was kept there; or that it couldn't be, as
 * it first couldn't, soon before the codespace goes, and as it goes.
 */
type CodespaceSaveKind = "saved" | "failed" | "soon" | "deleted";

/**
 * POST /notices/codespace-save at the repository's owner: whose work, where it was to go, and when its disk
 * goes. Never githostd's words for why, which may name the person's other repositories: only `because`.
 */
interface CodespaceSaveNotice {
  readonly kind: CodespaceSaveKind;
  /** The codespace's person. */
  readonly login: string;
  /** Where it's kept, `refs/heads/ended/…`. */
  readonly ref: string;
  /** When it's deleted, with that work; for "deleted", when it was; for "saved", when it was kept. */
  readonly at: number;
  /** The repository's name, while it's still that owner's. */
  readonly name?: string | undefined;
  /** For "saved", how many branches beside `ref` its work is on: a clone or a worktree each. */
  readonly more?: number | undefined;
  /** For "failed", why, where its owner can do something about it. */
  readonly because?: CodespaceUnsavedFor | undefined;
  /** For "saved", that an earlier save has it all, though they were told since that it couldn't be saved. */
  readonly already?: true | undefined;
}

const SAVE_KINDS: readonly CodespaceSaveKind[] = [
  "saved",
  "failed",
  "soon",
  "deleted",
];

/** The longest reason kept for a keep that failed, in its githostd's words. */
const SAVE_WHY_MAX = 300;

/** Whether it's a branch under ended/ that git would take, of a length a notice can say. */
const isEndedRef = (v: unknown): v is string =>
  typeof v === "string" &&
  v.startsWith("refs/heads/ended/") &&
  v.length <= 512 &&
  isRefName(v);

/** When the work on `ref`, `refs/heads/ended/<whose>/<yyyymmddThhmmssZ>` or that and `-<folder>`, was saved: its name says so. */
function savedOn(ref: string): number | undefined {
  const m = /\/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z(?:-[^/]*)?$/.exec(ref);
  if (m === null) return undefined;
  const [, y, mo, d, h, mi, s] = m;
  const at = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  return Number.isNaN(at) ? undefined : at;
}

/** A notice's body as it came, or undefined. */
function saveNoticeOf(body: unknown): CodespaceSaveNotice | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const kind: unknown = Reflect.get(body, "kind");
  const login: unknown = Reflect.get(body, "login");
  const ref: unknown = Reflect.get(body, "ref");
  const at: unknown = Reflect.get(body, "at");
  const name: unknown = Reflect.get(body, "name");
  const more: unknown = Reflect.get(body, "more");
  const because = unsavedFor(Reflect.get(body, "because"));
  const already = Reflect.get(body, "already") === true;
  const known = SAVE_KINDS.find((k) => k === kind);
  if (
    known === undefined ||
    typeof login !== "string" ||
    login === "" ||
    login.length > 64 ||
    !isEndedRef(ref) ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    (name !== undefined &&
      (typeof name !== "string" || name === "" || name.length > 100)) ||
    (more !== undefined &&
      (typeof more !== "number" || !Number.isSafeInteger(more) || more < 1))
  )
    return undefined;
  return {
    kind: known,
    login,
    ref,
    at,
    ...(name === undefined ? {} : { name }),
    ...(more === undefined ? {} : { more }),
    ...(because === undefined ? {} : { because }),
    ...(already ? { already } : {}),
  };
}

/** How long it's kept once its person's access to its repository ended, as GitHub keeps one: after its work is saved. */
const ENDED_KEPT_MS = 7 * 24 * 60 * 60_000;

/**
 * How long after the last ask it's asked again whether its person may use it, while it's up. The repository's
 * owner says so at once when a role there changes; this is for what they can't, such as a fork's original.
 */
const LOOK_MS = 60 * 60_000;
/** The same while it's down: its work still goes to its repository's owners, or it opens again. */
const LOOK_DOWN_MS = 24 * 60 * 60_000;
/**
 * How long the credential that saves its work then lasts: a wake from a full disk, and a large push. git asks
 * again partway through a long push (each seal lasts minutes), so this has to outlast the push, not only its
 * start; githostd's answer ends it sooner.
 */
const KEEP_TOKEN_MS = 30 * 60_000;
/**
 * How long after its `asks`th ask one whose work still isn't saved is asked again: soon at first, as a large one goes
 * on in the next try, then twice as long each time up to a day. Each ask starts its machine, and what stopped the
 * last one is mostly somebody's to change.
 */
const keepAgainMs = (asks: number): number =>
  Math.min(KEEP_TOKEN_MS * 2 ** Math.min(asks, 10), 24 * 60 * 60_000);

/** How long a credential for its terminal lasts, as an agent's session's does. */
const TOKEN_MS = 60 * 60_000;
/** How many of them one codespace keeps, live or not: githostd asks for another only as one ends. */
const TOKENS_KEPT = 5;
/**
 * What it may do in each repository its person can reach, as far as they may there: what a day's work takes,
 * workflow files included. Not what makes a repository or a credential that would outlast it, or invites people
 * or changes their roles (administration, whose deploy keys do; secrets, variables, hooks), nor what isn't a
 * repository's (Projects). GitHub's leaves those out too. An agent of their own they may give a role where they
 * write, as any credential of theirs that writes there may (repo's cannotBring).
 */
const TOKEN_MAY: Readonly<Record<string, "read" | "write">> = {
  metadata: "read",
  contents: "write",
  workflows: "write",
  issues: "write",
  pull_requests: "write",
  checks: "write",
  actions: "write",
  deployments: "write",
};

/**
 * How long past its time one waits before it's deleted: a message to an agent there may have woken it, and
 * its machine's word of that takes a moment to arrive.
 */
const EXPIRE_GRACE_MS = 60_000;

/** How long past its time one waits, at most, for its files to be saved (codespace-last-ops.ts). */
const LAST_MOST_MS = 30 * 24 * 60 * 60_000;
/** How long its machine has to send them, from when it's asked. */
const LAST_ASKED_MS = 2 * 60 * 60_000;
/** How long after a try that wasn't whole the next is, `tries` made: a day, then twice as long each time. */
const lastAgainMs = (tries: number): number =>
  24 * 60 * 60_000 * 2 ** Math.max(0, tries - 1);
/** How long a download stays once its person was told of it. */
const DOWNLOAD_KEPT_MS = 30 * 24 * 60 * 60_000;
/** Most downloads one codespace makes (crates/githostd/src/last_zips.rs MOST). */
const MAX_DOWNLOADS = 100;

/**
 * Random characters a name ends with. An agent's machine ends with 12 at most, so neither reads as the other; lib's
 * app-address.ts reads a name by these 16 and MAX_SLUG (isCodespaceName).
 */
const NAME_RANDOM = 16;
const MAX_SLUG = 40;
/** GitHub's id for one: from here up, past any account's id, an agent's included, and exact in JSON. */
const FIRST_NUMBER = 2 ** 52;

/** What git said of its own repository's clones there, and when it looked: what that repository's owner may know. */
interface CodespaceGit {
  readonly ref: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly uncommitted: boolean;
  readonly at: number;
}

/** What it was opened on. */
interface CodespaceOn {
  readonly repoId: number;
  /** Whose the repository was when its access was last asked. */
  readonly ownerId: number;
  /** A branch by name: the default's as it was then, when they chose none. */
  readonly ref: string;
  readonly devcontainerPath: string | null;
  /** The commit whose setup its person said to run when they made it; null: they said none. */
  readonly setupCommit: string | null;
  /** The image that setup's devcontainer.json names, as githost has built it; null: none, so the standard one. */
  readonly image: AgentImage | null;
  /** What that file asks to run in, whether or not githost has it; null: nothing. */
  readonly imageAsked: ImageAsked | null;
}

/** What its person chooses, and can change. */
interface CodespaceSettings {
  readonly displayName: string;
  readonly size: AgentSize;
  readonly idleMinutes: number;
  readonly retentionMinutes: number;
}

/**
 * Why one stays stopped until its person starts it: `at`, they signed out everywhere, or the token that made it was
 * revoked. `stood`: whether its agents could work there until then; `wasUp`: whether it was up.
 */
type CodespaceLock = {
  readonly at: number;
  readonly stood: boolean;
  readonly wasUp: boolean;
} & (
  | { readonly why: "signed-out" }
  /** By that token's name; "" where it isn't known. */
  | { readonly why: "token"; readonly token: string }
);

/** A codespace, as its person reads it. */
interface CodespaceVal extends CodespaceSettings {
  /** Its runner's id. */
  readonly id: string;
  readonly number: number;
  /** Its address, which never changes. */
  readonly name: string;
  /** Null: made with no repository. */
  readonly on: CodespaceOn | null;
  readonly createdAt: number;
  /** When it last came up. */
  readonly lastUsedAt: number;
  /** When it's deleted for age; null while it's up. */
  readonly expiresAt: number | null;
  readonly state: MachineState;
  readonly stateAt: number;
  readonly stateWhy: string | null;
  /** The organization's owner who stopped it. */
  readonly stoppedBy: number | null;
  /** Whether Claude Code says it's signed in there; null: not known. */
  readonly signedIn: boolean | null;
  readonly everSignedIn: boolean;
  /** Whether its person last chose that their agents may work there; asleep, it still stands. */
  readonly standingBy: boolean;
  /** That choice's number, which its queue counts. */
  readonly choice: number;
  /** How many agents have a live session there now. */
  readonly agents: number;
  /** How many of them run, start or wake there now, by its runner's last word; null: it hasn't said. */
  readonly working: number | null;
  /** Counts its changes, so the owner of its repository never takes an older word for a newer one. */
  readonly seq: number;
  /** Since when its person may not use codespaces on its repository; null while they may. */
  readonly accessEndedAt: number | null;
  /**
   * Since when it's stopped until its person starts it, and what did that; null: it isn't.
   */
  readonly locked: CodespaceLock | null;
  /** Where its unpushed work was kept once its person's access ended (CodespaceKeep); null: nowhere, or not yet. */
  readonly savedAs: string | null;
  /**
   * How keeping its unpushed work stands once its person's access ended; null: it isn't being kept. `failed`:
   * why the last try didn't keep it, while it's tried again; `unkept`: each clone with work githost can't take,
   * from the last answer (keepCloneName).
   */
  readonly save: CodespaceSave | null;
  /** The names of the repository's organization's secrets it has been given. */
  readonly orgSecrets: readonly string[];
  /** How its setup stands; null: its machine hasn't said. */
  readonly setup: MachineSetup | null;
  /**
   * The image its repository asked for when it was made, where it runs on githost's standard one instead: githost
   * hasn't built it, or the deploy it was made on lacked it. Null: it runs what was asked, or nothing was.
   */
  readonly imageMissing: ImageAsked | null;
  /** The branch its repository's clone was on when somebody last looked, else the one it was made on; null: on none. */
  readonly branch: string | null;
  /** Null: nobody has looked, so there may be work that was never pushed. */
  readonly git: CodespaceGit | null;
  /**
   * The work in every clone there that no remote has, as it came to rest. Its person's alone: some may be of
   * other repositories. Null: it's up, or nobody has looked.
   */
  readonly unpushed: MachineUnpushed | null;
  /** The folders agents have there, those that ended included, as last reported. Its person's alone: on the one
   * codespace's answer, never a list's, and absent where nobody has. */
  readonly folders?: AgentFolders | undefined;
  /** Whom its person's Stop holds there, until they let them go on; null: nobody. */
  readonly held: Inbound.CodespaceHeldBy | null;
  /** The times it stopped with nobody asking that its person hasn't put away, oldest first. */
  readonly crashes: readonly MachineCrash[];
  /** Its disk can't be saved now, so it stays up; null: it can, or it's down. */
  readonly unsaved: MachineUnsaved | null;
  /** Its machine is up only so that its files are saved before it's deleted (codespace-last-ops.ts). Its object's
   * own to go by; absent from one on the release before. */
  readonly saving?: boolean | undefined;
}

/**
 * GET /codespaces/use: whether a person may make one on a repository now, as its owner answers. `setupUnasked`:
 * its setup runs without asking them, since everyone its files came from is them or an organization they're in
 * (repo's starts-from.ts, as for an agent). Anybody else's is a stranger's code, whatever role they hold there.
 */
type CodespaceUse =
  | { readonly may: true; readonly setupUnasked: boolean }
  | Extract<OrgCodespaces.Use, { may: false }>;

/**
 * POST /codespaces: what one press of "Create" asks for. `key` names the press, so the same one sent again
 * answers what it made and makes no more.
 */
interface CodespaceMake {
  readonly displayName: string;
  readonly count: number;
  /** False: the one made is called exactly `displayName`, as its person typed it. Otherwise each gets a number after it. */
  readonly numbered?: false | undefined;
  /** Null: none, an empty folder. */
  readonly repoId: number | null;
  /** A branch by name; null: the repository's default. */
  readonly ref: string | null;
  readonly devcontainerPath: string | null;
  /**
   * Whether to run the repository's setup, as it is at that branch now. `if-yours`: nobody was asked, so it runs
   * only where it may unasked (CodespaceUse's `setupUnasked`).
   */
  readonly setup: boolean | "if-yours";
  readonly size: AgentSize;
  readonly idleMinutes: number;
  readonly retentionMinutes: number;
  readonly standingBy: boolean;
  readonly key: string | null;
}

/** PATCH /codespaces/:name: what's given changes. */
interface CodespaceChange extends Partial<CodespaceSettings> {
  /** Said once they were told that keeping it for less time deletes it now. */
  readonly evenIfDue: boolean;
  /** They've been told of its crashes up to this one's `at`, which go. */
  readonly crashesSeen?: number | undefined;
}

/**
 * Why an agent's start waits in a person's codespace, most pressing first: its person hasn't let agents work
 * there, nobody is signed in to Claude there, or it runs as many as it may, and one finishing makes room. Null: nothing holds it, so it's only starting. Claude Code's
 * sandbox holds nothing: where it can't run, agents run without it, as on a laptop.
 */
type CodespaceHeldWhy = "sign-in" | "not-standing-by" | "full";

/** GET /codespaces/held/:id: which codespace an agent's start waits in, and why, for its page. */
interface CodespaceHeld {
  /** Its address, for a link to its page. */
  readonly name: string;
  readonly displayName: string;
  readonly held: CodespaceHeldWhy | null;
}

/** Why a start waits there, from what its record says now. */
function heldOf(
  c: Pick<CodespaceVal, "name" | "displayName" | "standingBy" | "signedIn">,
  /** Whether more agents are placed there than it runs at once. */
  full: boolean,
): CodespaceHeld {
  return {
    name: c.name,
    displayName: c.displayName,
    held: !c.standingBy
      ? "not-standing-by"
      : c.signedIn === false
        ? "sign-in"
        : full
          ? "full"
          : null,
  };
}

/**
 * Why nobody may be in it now, its person included, by any way in: its person's access to its repository ended, or
 * it's locked. Undefined: its person may.
 */
function shutBy(
  c: Pick<CodespaceVal, "accessEndedAt" | "locked">,
): "access-ended" | "locked" | undefined {
  if (c.accessEndedAt !== null) return "access-ended";
  return c.locked === null ? undefined : "locked";
}

/**
 * Why its machine is given nothing and nobody gets in, though it may be up: it's shut (`shutBy`), or it's up only so that
 * githost can save its files before it's deleted. Its person's start waits for that to be over, and then it's theirs.
 */
function closedBy(
  c: Pick<CodespaceVal, "accessEndedAt" | "locked" | "saving">,
): "access-ended" | "locked" | "saving" | undefined {
  return shutBy(c) ?? (c.saving === true ? "saving" : undefined);
}

/** A download of what only a codespace had, as its person's object keeps it (codespace-last-ops.ts). */
interface CodespaceDownload {
  readonly id: number;
  /** The codespace's runner, whose saved folder it's in. */
  readonly runner: string;
  /** What its person called the codespace. */
  readonly codespace: string;
  /** Its object's, there. */
  readonly name: string;
  readonly bytes: number;
  readonly files: number;
  readonly commits: number;
  /** Files and folders that couldn't be read, so they aren't in it. */
  readonly missing: number;
  /** A clone whose commits couldn't be read, so it has its files alone. */
  readonly filesOnly: boolean;
  /** The clone's folder; null for files in no repository. */
  readonly path: string | null;
  /** The agent whose it was; null for its person's own. */
  readonly agent: string | null;
  /** The clone's repository, as it was called then; null where it had none on githost. */
  readonly repository: string | null;
  readonly repoId: number | null;
  readonly repoOwnerId: number | null;
  readonly madeAt: number;
  /** Null until its person was told of it. */
  readonly goesAt: number | null;
}

/** One as its person's list has it. `there`: the codespace's name, while it isn't deleted yet and opening it keeps it. */
interface CodespaceDownloadSeen extends CodespaceDownload {
  readonly there: string | null;
}

/** POST /codespaces/save: what saves a retired agent's work, the one ref it creates, and when it ends. */
interface CodespaceSaveCredential {
  readonly token: string;
  readonly expiresAt: number;
  readonly ref: string;
}

/** What an organization's owner is told of one they stopped. */
interface CodespaceStopped {
  readonly state: MachineState;
  readonly stateAt: number;
}

/** What one act did to each codespace it named, in the order they were named. */
type CodespaceActed = { readonly name: string } &
  // `asleep`: it was up before its lock, and a limit for the month keeps it from starting now.
  (
    | { readonly done: true; readonly asleep?: true | undefined }
    | { readonly done: false; readonly why: "not-found" }
    // Its person's access to its repository ended: it doesn't come up again, as it doesn't open.
    | { readonly done: false; readonly why: "access-ended" }
    // It's locked, and this wasn't its person saying to start it all the same.
    | { readonly done: false; readonly why: "locked" }
  );

/**
 * POST /codespaces/credential: its terminal's, with whose it is and when it ends; or why there's none: its
 * person can't read its repository any more, or codespaces aren't allowed on it, `by` the organization that
 * decided so where one did.
 */
type CodespaceCredential =
  | {
      readonly token: string;
      readonly expiresAt: number;
      readonly login: string;
    }
  | {
      readonly token: null;
      readonly why: "no-access";
    }
  | {
      readonly token: null;
      readonly why: "not-allowed";
      readonly by: number | null;
    };

/**
 * POST /codespaces/start-secrets: whose Codespaces secrets its start gets, and for which repository (null: none).
 * Null: none at all, since its person's access to its repository has ended and it's up only to keep their work.
 */
type CodespaceStartSecrets = {
  readonly personId: number;
  readonly repoId: number | null;
} | null;

/**
 * POST /codespaces/agent-secrets: what the secrets of one agent's session there are chosen by, as its own container's
 * would be (Runner.StartSecrets), and who owns the codespace's own repository (null: it has none). Null: none.
 */
type CodespaceAgentSecrets =
  | (Runner.StartSecrets & { readonly repoOwnerId: number | null })
  | null;

/** Its machine's word of itself, or its queue's (Inbound.RunnerCodespaceMessage). */
type CodespaceTold = Omit<RunnerCodespaceMessage, "kind" | "ownerId">;

/** POST /codespaces/opened: what its machine makes ready. */
interface CodespaceOpened {
  /** What its person calls it. */
  readonly name: string;
  /** Its page on githost, in full. */
  readonly page: string;
  /** Its person's login, which their terminals there name them by. */
  readonly login: string;
  /** What their commits there are made as, until they set their own. */
  readonly git: GitIdentity;
  readonly on: { readonly repoId: number; readonly ref: string } | null;
  /** Why its repository isn't to be cloned, in words its person reads; null: it is, or there's none. */
  readonly refused: string | null;
  /** The setup its person said to run, as it was at the commit they saw; null: none. */
  readonly devcontainer: JobDevcontainer | null;
}

/** What its queue is still to be asked: up or down, and what they pressed about standing by. */
interface CodespaceAsk {
  readonly up: boolean | null;
  readonly standing: boolean | null;
  /** What their Stop held there goes on too; false, it stays held. */
  readonly letGo: boolean;
  /** Its stop is githost's, as its person's access ended, and not one somebody pressed. */
  readonly kept: boolean;
  readonly asks: number;
}

/** A count, or that there are more than were counted. */
interface CodespaceCount {
  readonly count: number;
  readonly more: boolean;
}

/** GET /codespaces: a page of them, last used first, and counts of all of them. */
interface CodespacePage {
  readonly codespaces: readonly CodespaceVal[];
  readonly next: string | null;
  readonly all: CodespaceCount;
  readonly waiting: CodespaceCount;
  readonly up: CodespaceCount;
}

/** Where a page starts: past this one. */
interface CodespaceAfter {
  readonly lastUsedAt: number;
  readonly number: number;
}

/** What a page of them asks: one repository's or those waiting, never both, as each has an index alone. */
interface CodespaceQuery {
  readonly repoId: number | null;
  /** Only those standing by with nobody signed in to Claude there. */
  readonly waiting: boolean;
  readonly after: CodespaceAfter | null;
  readonly limit: number;
}

/**
 * What the owner of its repository asks: stop it. Whose repository it must be on is the seal's to say,
 * never the body's.
 */
interface CodespaceStop {
  /** Which of the organization's owners did it, whom its person is told of. */
  readonly by: number;
}

type CodespaceRow = {
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly displayName: string;
  readonly repoId: number | null;
  readonly repoOwnerId: number | null;
  readonly ref: string | null;
  readonly devcontainerPath: string | null;
  readonly setupCommit: string | null;
  readonly image: string | null;
  readonly imageAsked: string | null;
  readonly size: string;
  readonly idleMinutes: number;
  readonly retentionMinutes: number;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly expiresAt: number | null;
  readonly state: string;
  readonly stateAt: number;
  readonly stateWhy: string | null;
  readonly stoppedBy: number | null;
  readonly signedIn: number | null;
  readonly everSignedIn: number;
  readonly standingBy: number;
  readonly choice: number;
  readonly agents: number;
  readonly working: number | null;
  readonly gitRef: string | null;
  readonly gitAhead: number | null;
  readonly gitBehind: number | null;
  readonly gitUncommitted: number | null;
  readonly gitAt: number | null;
  readonly seq: number;
  readonly accessEndedAt: number | null;
  readonly lockedAt: number | null;
  readonly lockedWith: string | null;
  readonly lockedBy: "token" | "signed-out" | null;
  readonly lockedStood: number | null;
  readonly lockedUp: number | null;
  readonly savedAs: string | null;
  readonly keepId: string | null;
  readonly keepFailed: string | null;
  readonly keepClones: string | null;
  readonly lastAskedUntil: number | null;
  readonly lastClosingUntil: number | null;
  readonly orgSecrets: string;
  readonly setup: string | null;
  readonly unpushed: string | null;
  readonly held: string | null;
  readonly crashes: string;
  readonly unsaved: string | null;
};

function onOfRow(row: CodespaceRow): CodespaceOn | null {
  if (row.repoId === null) return null;
  if (row.repoOwnerId === null || row.ref === null)
    throw new Error("codespace row: a repository with no owner or branch");
  return {
    repoId: row.repoId,
    ownerId: row.repoOwnerId,
    ref: row.ref,
    devcontainerPath: row.devcontainerPath,
    setupCommit: row.setupCommit,
    image: row.image === null ? null : imageOfRow(row.image),
    imageAsked:
      row.imageAsked === null
        ? null
        : (imageAskedOf(JSON.parse(row.imageAsked)) ?? null),
  };
}

function imageOfRow(image: string): AgentImage {
  if (!isAgentImage(image)) throw new Error("codespace row: malformed image");
  return image;
}

/** A row as a codespace; one that doesn't decode throws rather than pass for one. */
function fromCodespaceRow(row: CodespaceRow): CodespaceVal {
  if (!isAgentSize(row.size)) throw new Error("codespace row: malformed size");
  if (!isMachineState(row.state))
    throw new Error("codespace row: malformed state");
  const on = onOfRow(row);
  const setup =
    row.setup === null ? null : (machineSetupOf(JSON.parse(row.setup)) ?? null);
  return {
    id: row.id,
    number: row.number,
    name: row.name,
    displayName: row.displayName,
    on,
    size: row.size,
    idleMinutes: row.idleMinutes,
    retentionMinutes: row.retentionMinutes,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    state: row.state,
    stateAt: row.stateAt,
    stateWhy: row.stateWhy,
    stoppedBy: row.stoppedBy,
    signedIn: row.signedIn === null ? null : row.signedIn === 1,
    everSignedIn: row.everSignedIn === 1,
    standingBy: row.standingBy === 1,
    choice: row.choice,
    agents: row.agents,
    working: row.working,
    seq: row.seq,
    accessEndedAt: row.accessEndedAt,
    locked:
      row.lockedAt === null
        ? null
        : {
            at: row.lockedAt,
            stood: row.lockedStood === 1,
            wasUp: row.lockedUp === 1,
            ...(row.lockedBy === "signed-out"
              ? { why: "signed-out" }
              : { why: "token", token: row.lockedWith ?? "" }),
          },
    savedAs: row.savedAs,
    save:
      row.keepId === null
        ? null
        : {
            failed: row.keepFailed,
            unkept: unkeptOf(row.keepClones),
            left: leftIn(clonesIn(row.keepClones)),
          },
    // Answered, the same machine may be up a moment more.
    saving:
      row.lastAskedUntil !== null || (row.lastClosingUntil ?? 0) > Date.now(),
    orgSecrets: JSON.parse(row.orgSecrets) as string[],
    setup,
    imageMissing:
      on !== null && (on.image === null || setup?.imageMissing === true)
        ? on.imageAsked
        : null,
    branch: row.gitAt === null ? (row.gitRef ?? on?.ref ?? null) : row.gitRef,
    git:
      row.gitAt === null
        ? null
        : {
            ref: row.gitRef,
            ahead: row.gitAhead ?? 0,
            behind: row.gitBehind ?? 0,
            uncommitted: row.gitUncommitted === 1,
            at: row.gitAt,
          },
    unpushed:
      row.unpushed === null
        ? null
        : (machineUnpushedOf(JSON.parse(row.unpushed)) ?? null),
    held:
      row.held === null
        ? null
        : (Inbound.codespaceHeldByOf(JSON.parse(row.held)) ?? null),
    crashes: (JSON.parse(row.crashes) as unknown[])
      .map(machineCrashOf)
      .filter((c) => c !== undefined),
    unsaved:
      row.unsaved === null
        ? null
        : (machineUnsavedOf(JSON.parse(row.unsaved)) ?? null),
  };
}

const LETTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Base36 characters, each as likely as any other: a byte past the last whole 36 is drawn again. */
function randomLetters(length: number): string {
  let out = "";
  while (out.length < length)
    for (const byte of crypto.getRandomValues(new Uint8Array(length)))
      if (byte < 252 && out.length < length) out += LETTERS[byte % 36] ?? "";
  return out;
}

/** A new codespace's name: its display name as an address would write it, then random characters. */
function nameOf(displayName: string): string {
  const slug = displayName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG)
    .replace(/^-+|-+$/g, "");
  return (slug === "" ? "codespace" : slug) + "-" + randomLetters(NAME_RANDOM);
}

/** A new codespace's number: FIRST_NUMBER and up, from 51 random bits. */
function newNumber(): number {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  return FIRST_NUMBER + (high % 2 ** 19) * 2 ** 32 + low;
}

/**
 * The display names of `count` made at once: the base with a number from 1 ("harbor-1"), past every
 * name in `taken` (the person's own codespaces'), so no two of theirs share one and each says its repository.
 * Bounded by `taken`'s size and `count`: an account keeps at most its cap of codespaces.
 */
function displayNames(
  base: string,
  count: number,
  taken: ReadonlySet<string>,
): readonly string[] {
  const names: string[] = [];
  for (let n = 1; names.length < count; n++) {
    const end = "-" + String(n);
    const name = base.slice(0, MAX_DISPLAY_NAME - end.length) + end;
    if (!taken.has(name)) names.push(name);
  }
  return names;
}

/** A page's cursor: past this one. */
const cursorOf = (last: CodespaceAfter): string =>
  String(last.lastUsedAt) + "." + String(last.number);

/** The place a cursor names; undefined for text that's none. */
function parseCursor(text: string): CodespaceAfter | undefined {
  const m = /^(\d{1,16})\.(\d{1,16})$/.exec(text);
  if (m === null) return undefined;
  const after = { lastUsedAt: Number(m[1]), number: Number(m[2]) };
  return Number.isSafeInteger(after.lastUsedAt) &&
    Number.isSafeInteger(after.number)
    ? after
    : undefined;
}

export type {
  CodespaceActed as Acted,
  CodespaceStopped as Stopped,
  CodespaceAfter as After,
  CodespaceAsk as Ask,
  CodespaceChange as Change,
  CodespaceMake as Make,
  CodespaceUse as Use,
  CodespaceTold as Told,
  CodespaceCount as Count,
  CodespaceDownload as Download,
  CodespaceDownloadSeen as DownloadSeen,
  CodespaceCredential as Credential,
  CodespaceGit as Git,
  CodespaceHeld as Held,
  CodespaceLock as Lock,
  CodespaceHeldWhy as HeldWhy,
  CodespaceOn as On,
  CodespaceOpened as Opened,
  CodespaceKeepAnswer as KeepAnswer,
  CodespaceLastAnswer as LastAnswer,
  CodespaceSaveCredential as SaveCredential,
  CodespaceKeepClone as KeepClone,
  CodespaceKeepWhere as KeepWhere,
  CodespaceSave as Save,
  CodespaceLeft as Left,
  CodespaceUnsavedFor as UnsavedFor,
  CodespaceSaveKind as SaveKind,
  CodespaceSaveNotice as SaveNotice,
  CodespacePage as Page,
  CodespaceQuery as Query,
  CodespaceRow as Row,
  CodespaceSettings as Settings,
  CodespaceAgentSecrets as AgentSecrets,
  CodespaceStartSecrets as StartSecrets,
  CodespaceStop as Stop,
  CodespaceVal as Val,
};
/**
 * What a notice of its delete says of its agents that never began, for want of a Claude sign-in there; else empty
 * (githost/githost#983). Only where its machine said that nobody is signed in: not known is not a no.
 */
function unbegunWords(
  c: Pick<CodespaceVal, "agents" | "signedIn" | "everSignedIn">,
): string {
  if (c.agents === 0 || c.signedIn !== false || c.everSignedIn) return "";
  return (
    (c.agents === 1
      ? " An agent there hasn't begun"
      : " " + String(c.agents) + " agents there haven't begun") +
    ", as you never signed in to Claude there. What " +
    (c.agents === 1
      ? "the agent was asked stays on its page."
      : "they were asked stays on their pages.")
  );
}

export {
  SAVE_WHY_MAX,
  unbegunWords,
  keepCloneName,
  leftIn,
  leftNames,
  leftOf,
  unsavedFor,
  isEndedRef,
  savedOn,
  saveNoticeOf,
  COUNTED,
  ENDED_KEPT_MS,
  EXPIRE_GRACE_MS,
  DOWNLOAD_KEPT_MS,
  LAST_ASKED_MS,
  lastAgainMs,
  LAST_MOST_MS,
  MAX_DOWNLOADS,
  FIRST_NUMBER,
  IDLE_MINUTES,
  LOOK_DOWN_MS,
  LOOK_MS,
  KEEP_TOKEN_MS,
  keepAgainMs,
  KEPT_LEAST_MS,
  KEPT_MS,
  MAX_AT_ONCE,
  MAX_DISPLAY_NAME,
  RETENTION_MINUTES,
  TOKENS_KEPT,
  TOKEN_MAY,
  TOKEN_MS,
  cursorOf,
  displayNames,
  fromCodespaceRow as fromRow,
  heldOf,
  isCodespaceName as isName,
  nameOf,
  newNumber,
  parseCursor,
  shutBy,
  closedBy,
};
