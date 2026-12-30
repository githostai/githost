// The runner aspect's wire types: the machines a person or an org registers to run its agents'
// sessions. The owner's object keeps the list and each runner's credential (its hash); the runner's
// job queue is its RunnerQueue, in repo. A `container` runner is githost's own, one for each agent
// that runs in one (the wiki's What-we-learned-about-Cloudflare-Containers): nobody registers it,
// and it speaks the same protocol, signed for by the engine Worker.

import type { CodespaceShut } from "@githost/lib/codespace-shut";
import { type CannotStart, cannotStartOf } from "@githost/lib/cannot-start";
import * as Caps from "../caps/caps.ts";
import type * as Codespace from "../codespace/codespace.ts";
import type * as InCodespaces from "../place/in-codespaces.ts";
import type * as Place from "../place/place.ts";
import type * as WaitingStart from "../waiting-start/waiting-start.ts";

/** What a runner is: a computer someone registered, or the container githost runs an agent in. */
const RUNNER_KINDS = ["local", "container", "codespace"] as const;
type RunnerKind = (typeof RUNNER_KINDS)[number];

/** A runner's name, at most, in characters. */
const MAX_RUNNER_NAME = 100;
/**
 * Most runners any account can register, at the highest an administrator raises its cap to (its own
 * is CapsOps.capOf "runners"): what the lists hold.
 */
const MAX_RUNNERS = Caps.CEILINGS.runners;
/**
 * How long a removed computer is still listed to its owner, with who removed it, so a computer that
 * removed itself (githostd's `leave`) isn't simply gone from their page. Older ones aren't listed.
 */
const REMOVED_SHOWN_MS = 30 * 24 * 60 * 60 * 1000;
/** Accounts on one computer's list, besides whoever registered it. */
const MAX_ALLOWED = 100;
/** Computers one step ends: those of whoever may no longer add one (RunnerOps.endAddedBy), or of a deleted organization (endWithOrgStep). */
const ENDED_PAGE = 20;
/** Most sessions a runner runs at once. */
const MAX_CAPACITY = 64;
/** A runner's capacity when its owner doesn't say. */
const DEFAULT_CAPACITY = 4;
/** What a container's runner is called, where a session says where it runs. */
const CONTAINER_NAME = "githost container";
/** What a start names to run in githost's own container rather than on a computer. */
const CONTAINER_RUNNER = "githost";
/** What a start names to run in one of its person's own codespaces (program#474), as "in your codespaces" kept does. */
const CODESPACES_RUNNER = "codespaces";
/** A runner with no socket is online when it called within this long. */
const ONLINE_MS = 3 * 60_000;
/**
 * The lastUsedAt of a runner with no socket is written at most this often: it's how that one is seen
 * online, so it moves well within ONLINE_MS. With its socket open, the socket says so, and its use is
 * written as a token's is (Credential.TOUCH_MS): an idle computer's reports write nothing between.
 */
const SEEN_MS = 60_000;
/**
 * A removed runner's RunnerQueue revoke (runner/removed) that failed is tried again after this, doubling
 * up to REMOVED_RETRY_CAP_MS, for as long as it takes: the queue hears of every removal.
 */
const REMOVED_RETRY_BASE_MS = 2_000;
const REMOVED_RETRY_CAP_MS = 10 * 60_000;
/** Tries at a queue that answers 404 to a computer's new name, over about 17 minutes: longer than a deploy takes to reach every object. */
const RENAMED_TRIES = 10;

/** The wait before runner/removed's next try, after `attempt` failures before this one. */
function removedRetryMs(attempt: number): number {
  return Math.min(
    REMOVED_RETRY_BASE_MS * 2 ** Math.min(attempt, 20),
    REMOVED_RETRY_CAP_MS,
  );
}

/**
 * Who removed a runner: its owner (DELETE /runners/:id, the person or an org owner), the computer
 * itself, on its own credential (POST /runner/leave, githost-runner's `leave`), the end of the token it was
 * added with (`token`), or whoever added it no longer being able to add one there (`adder`: they left
 * the organization, aren't its owner, or their account ended; githost#549), or its organization's deletion (`org`;
 * githost#862).
 */
const REVOKED_BY = ["owner", "self", "token", "adder", "org"] as const;
type RunnerRevokedBy = (typeof REVOKED_BY)[number];

/** A runner as its owner sees it. */
interface RunnerView {
  readonly id: string;
  readonly name: string;
  /** What githost-runner there calls it, where its owner gave it another name; null where that's its name. */
  readonly callsItself: string | null;
  readonly kind: RunnerKind;
  readonly capacity: number;
  readonly createdAt: number;
  readonly createdBy: number;
  readonly lastUsedAt: number | null;
  /** Whether githost can reach it now (`isOnline`). */
  readonly online: boolean;
  readonly revokedAt: number | null;
  /** Who removed it; null while it isn't removed. */
  readonly revokedBy: RunnerRevokedBy | null;
  /** When it ends without anyone removing it: the token it was added with ends then. Null: never. */
  readonly endsAt: number | null;
  /** Whether Claude Code is signed in there, as it last said; null: it hasn't. */
  readonly claudeSignedIn: boolean | null;
  /** What stands on it, as it last said, a sentence each. */
  readonly conditions: readonly string[];
  /** What stops every agent from starting there, as it last said; null: nothing it knows of, or it hasn't said. */
  readonly cannotStart: CannotStart | null;
  /** The githost-runner it has, as it last said; null: it hasn't. */
  readonly version: string | null;
}

/** Where a computer's credential was last found leaked: it still works, and its owner ends it. */
interface RunnerKeyFound {
  readonly at: number;
  /** After "was": "in a push by scout to acme/atlas". */
  readonly where: string;
  /** Whether what held it may still be there to read, not only seen and kept out. */
  readonly kept: boolean;
}

/** A computer that keeps its githost-runner up to date by itself: who turned that on, and when (githost#1182). */
interface RunnerKeepUpdated {
  readonly by: number;
  readonly at: number;
}

/**
 * What a computer asks with (POST /runner/next-version): the githost-runner it runs, and which of a version's archives
 * it uses (RunnerList.TARGETS). Nothing says which computer: its credential does.
 */
interface RunnerAsks {
  readonly version: string;
  readonly target: string;
}

/** The version a computer may update to by itself, and the SHA-256 of its archive there, from the signed list. */
interface RunnerOffer {
  readonly version: string;
  readonly sum: string;
}

/** GET /runners/:id: one runner; and to an owner, who can end it, where its credential was found. */
interface RunnerDetail extends RunnerView {
  /** Null: it's updated only when somebody says so. */
  readonly keepUpdated: RunnerKeepUpdated | null;
  readonly keyFound: RunnerKeyFound | null;
}

/**
 * POST /runners/ended's body, a runners-end delivery from the person's object (githost#549): the token
 * `tokenId` that computer `runnerId` was added with ends at `endsAt` (ms; now, for a revoke).
 */
interface RunnerEndBody {
  readonly runnerId: string;
  readonly tokenId: string;
  readonly endsAt: number;
}

/** A runner's address: its owner's account and its id (its RunnerQueue is `r<id>`). */
interface RunnerRef {
  readonly accountId: number;
  readonly id: string;
}

/** What defines a runner. Its credential is kept only as its hash (credential.ts `hash`). */
interface RunnerDef extends RunnerRef {
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  /** SHA-256 of its credential, hex; null for a container, which has none. */
  readonly hash: string | null;
  /** The one agent a container is for; null for a computer. */
  readonly agentId: number | null;
  /** The person who registered it, or first started the container's agent. */
  readonly createdBy: number;
}

interface RunnerVal extends RunnerDef {
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /** Who removed it; null while it isn't removed. */
  readonly revokedBy: RunnerRevokedBy | null;
  /** Whether its socket is open, as its queue last said, and since when; null: it never had one. */
  readonly link: { readonly open: boolean; readonly at: number } | null;
  /**
   * The person's own full-access token it was added with, by its id at the person's (createdBy's)
   * object, and when it ends: no later than that token. Null for one added signed in, and a container.
   */
  readonly madeWith: string | null;
  readonly endsAt: number | null;
  /** What it says of itself, as its queue last told it: null and none before it has. */
  readonly claudeSignedIn: boolean | null;
  readonly conditions: readonly string[];
  readonly cannotStart: CannotStart | null;
  readonly version: string | null;
  /** What it called itself as it was added, once its owner gave it a name; null: `name` is that. */
  readonly callsItself: string | null;
}

/** The SQL row: its kind as text, checked on the way out. */
type RunnerRow = {
  readonly accountId: number;
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly capacity: number;
  readonly hash: string | null;
  readonly agentId: number | null;
  readonly createdBy: number;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly revokedBy: string | null;
  readonly linked: number | null;
  readonly linkedAt: number | null;
  readonly madeWith: string | null;
  readonly endsAt: number | null;
  readonly claudeSignedIn: number | null;
  readonly conditions: string | null;
  readonly cannotStart: string | null;
  readonly version: string | null;
  readonly callsItself: string | null;
};

function isRunnerKind(value: unknown): value is RunnerKind {
  return RUNNER_KINDS.some((kind) => kind === value);
}

function isRevokedBy(value: unknown): value is RunnerRevokedBy {
  return REVOKED_BY.some((by) => by === value);
}

/** The conditions as kept: a JSON list of sentences. */
function conditionsOf(text: string | null): readonly string[] {
  if (text === null) return [];
  const kept: unknown = JSON.parse(text);
  if (!Array.isArray(kept) || !kept.every((c) => typeof c === "string"))
    throw new Error("runner row: malformed conditions");
  return kept;
}

/** A row as a runner; a row that doesn't decode throws rather than pass for one. */
function fromRunnerRow(row: RunnerRow): RunnerVal {
  if (!isRunnerKind(row.kind)) throw new Error("runner row: malformed kind");
  if (row.revokedBy !== null && !isRevokedBy(row.revokedBy))
    throw new Error("runner row: malformed revokedBy");
  return {
    accountId: row.accountId,
    id: row.id,
    name: row.name,
    kind: row.kind,
    capacity: row.capacity,
    hash: row.hash,
    agentId: row.agentId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    revokedBy: row.revokedBy,
    link:
      row.linked === null || row.linkedAt === null
        ? null
        : { open: row.linked === 1, at: row.linkedAt },
    madeWith: row.madeWith,
    endsAt: row.endsAt,
    claudeSignedIn:
      row.claudeSignedIn === null ? null : row.claudeSignedIn === 1,
    conditions: conditionsOf(row.conditions),
    cannotStart: cannotStartOf(row.cannotStart),
    version: row.version,
    callsItself: row.callsItself,
  };
}

/**
 * Whether a runner is online at `now`: its socket is open; or, for a githostd that polls instead, it
 * called within ONLINE_MS, and since its socket closed if it ever had one.
 */
function isOnline(
  runner: Pick<RunnerVal, "lastUsedAt" | "link" | "revokedAt" | "endsAt">,
  now: number,
): boolean {
  const { lastUsedAt, link, revokedAt, endsAt } = runner;
  // Removed or ended, its credential is refused, though its socket may take a moment to close.
  if (revokedAt !== null || (endsAt !== null && endsAt <= now)) return false;
  if (link?.open === true) return true;
  return (
    lastUsedAt !== null &&
    now - lastUsedAt < ONLINE_MS &&
    lastUsedAt > (link?.at ?? -1)
  );
}

/** A runner as its owner sees it at `now`: never its hash. */
function viewOfRunner(runner: RunnerVal, now: number): RunnerView {
  return {
    id: runner.id,
    name: runner.name,
    callsItself: runner.callsItself === runner.name ? null : runner.callsItself,
    kind: runner.kind,
    capacity: runner.capacity,
    createdAt: runner.createdAt,
    createdBy: runner.createdBy,
    lastUsedAt: runner.lastUsedAt,
    online: isOnline(runner, now),
    revokedAt: runner.revokedAt,
    revokedBy: runner.revokedBy,
    endsAt: runner.endsAt,
    claudeSignedIn: runner.claudeSignedIn,
    conditions: runner.conditions,
    cannotStart: runner.cannotStart,
    version: runner.version,
  };
}

/**
 * Where an owned agent's live session runs, at its owner: what pick counts a runner's load by. The
 * session aspect writes it as a session starts and ends (RunnerSql `place`). A type, so it is a row.
 */
type RunnerPlacement = {
  readonly accountId: number;
  readonly agentId: number;
  readonly runnerId: string;
  readonly since: number;
  /** Whom that session was started for, a person or an agent. Null: not told. */
  readonly startedBy: number | null;
  /** On whose right it's there: whoever added the computer, or one on its list. Null: not known. */
  readonly letIn: number | null;
};

/** An agent on a computer, and on whose right it came there (let-in.ts). Null: githost doesn't know. */
interface RunnerLetIn {
  readonly agentId: number;
  readonly letIn: number | null;
}

/** The most agents a computer's list says are on it: what its RunnerQueue keeps live (MAX_LIVE_SESSIONS). */
const MAX_ON_IT = 200;

/** A runner with its load, as pick weighs it. */
interface RunnerLoad {
  readonly runner: RunnerVal;
  /** The name its person sees: a computer's own, and a codespace's display name. */
  readonly shown: string;
  /** The owner's agents running, starting or waking on it, which take its places. Those asleep take none. */
  readonly live: number;
  /** All of its owner's agents there, asleep ones included. */
  readonly placed: number;
}

/** GET /runners. */
interface RunnerList {
  /** Not removed, by name. */
  readonly runners: readonly RunnerView[];
  /** Removed in the last REMOVED_SHOWN_MS, newest first. */
  readonly removed: readonly RunnerView[];
  /** Its person's own codespaces, a start can go to (program#474), by name: only to that person, else none. */
  readonly codespaces: readonly RunnerCodespace[];
  /** How a start "in your codespaces" stands now, of an agent that never ran in one; null to anyone but that person. */
  readonly inCodespaces: InCodespaces.Standing | null;
}

/** A person's own codespace, as a place a start can go: what the start form and an agent's place choice say of it. */
interface RunnerCodespace {
  readonly id: string;
  /** Its runner's name, which a start names it by. */
  readonly name: string;
  readonly displayName: string;
  /** How many agents it takes at once, as githost-runner there last said. */
  readonly capacity: number;
  /** The person's agents running, starting or waking there, which take its places. */
  readonly live: number;
  /** All of their agents there, asleep ones included. */
  readonly placed: number;
  /** Whether its person said agents may work there, and githost-runner stands by. */
  readonly standingBy: boolean;
  readonly state: Codespace.Val["state"];
  /** Whether Claude is signed in there, as it last said; null: it hasn't said. */
  readonly signedIn: boolean | null;
}

/** POST /runner/verify's answer: runner claims for its RunnerQueue, and whose it is. */
/**
 * POST /runner/start-secrets's answer, to api for the engine: the agent the container's claim names, its
 * owner, and what its start's codespace secrets are chosen by (Session.StartOf, read at the agent now).
 */
interface RunnerStartSecrets {
  readonly agentId: number;
  readonly ownerId: number;
  readonly personId: number;
  /** Who caps its role, nearest first (Session.StartOf). */
  readonly chain: readonly number[];
  readonly repo: string | null;
  /** The repository its goal has it work in, for an organization's Claude credential (Session.StartOf). */
  readonly worksFor: string | null;
  readonly remoteControl: boolean;
  readonly remoteControlBy: number | null;
  /** The time zone of the person who owns it, which its machine keeps time by; null: not known, or an organization's. */
  readonly zone: string | null;
}

interface RunnerVerified {
  /** The runner claims (lib's claims, iss auth), audience the runner's RunnerQueue. */
  readonly seal: string;
  readonly runner: string;
  readonly ownerId: number;
  /** The person who added the computer, or whose codespace it is: an organization's is a person's too. */
  readonly createdBy: number;
}

/** One account on a computer's list: who may start agents there besides whoever registered it. */
type RunnerAllowed = {
  readonly allowedId: number;
  readonly addedBy: number;
  readonly addedAt: number;
};

/** GET /runners/:id/allowed: the list, and whoever registered it, who's always on it. */
interface RunnerAllowedList {
  readonly createdBy: number;
  readonly allowed: readonly RunnerAllowed[];
  /** The agents with a live session on it, at most MAX_ON_IT, and on whose right each is there. */
  readonly on: readonly RunnerLetIn[];
}

/** GET /runners/:id/takes/:accountId: whether they may start agents on the runner (mayStartOn), and its name. */
interface RunnerTakes {
  readonly takes: boolean;
  readonly name: string;
}

/** A change to a computer's list: who, by whom, when. */
interface RunnerAllowedChange {
  readonly allowedId: number;
  readonly change: "added" | "removed";
  readonly changedBy: number;
  readonly at: number;
}

/**
 * Whether `by` may start agents on a computer: whoever registered it, someone on its list, or an agent
 * of the owner's whose own session runs there (`beside`, its runner), starting helpers beside itself.
 * Being chosen for a computer is the owner's choice, and its helpers live with it; an agent anywhere
 * else, the owner's own in a container included, needs the list. A person's own codespace has no list
 * (program#474): only its person, and the agents at work in it, start agents there.
 * An agent whose person is off the list since goes on there, and may still start helpers: it can already do there
 * whatever a helper could, so only stopping it ends that (githost#1037).
 */
function mayStartOn(
  runner: RunnerVal,
  by: number,
  listed: (runnerId: string) => boolean,
  beside: string | undefined,
): boolean {
  return (
    runner.createdBy === by ||
    runner.id === beside ||
    (runner.kind !== "codespace" && listed(runner.id))
  );
}

/**
 * POST /runners/adder-gone, at an organization: the person auth acts for may no longer add a computer
 * there, as of `at` (ms), so those they added by then end (RunnerOps.endAddedBy).
 */
interface RunnerAdderGoneBody {
  readonly at: number;
}

/** POST /runners/pick. */
interface RunnerPickBody {
  /** The agent whose session starts. */
  readonly agentId: number;
  /** Who's starting it, a person or an agent: a computer takes only those its list allows. */
  readonly by: number;
  /**
   * The runner asked for, or a renewed session's; null: where the agent's next start goes (Place.nextOf), and of
   * several computers the least loaded one online that `by` may start agents on.
   */
  readonly runner: string | null;
  /** The runner is a renewed session's: it stays there, whatever's chosen for its agent since. */
  readonly renews?: boolean;
  /** None named: the runner its last conversation is on, kept where that's still where the agent runs. */
  readonly resumes?: string | null;
  /** Where the agent last ran, as its own record says; null: never, or only in somebody's own Claude Code. */
  readonly ran?: LastRan | null;
  /**
   * The start is `by`'s own act just now, not githost starting it again in their name: only such a start by
   * a codespace's person brings it up (program#474). Absent: not.
   */
  readonly asked?: boolean;
  /**
   * Its session is asleep in the codespace `resumes`, and the start is for leaving it, which it may only where
   * its person stopped that codespace (githost/program#474): refused as `live` otherwise. Absent: not.
   */
  readonly leaves?: boolean;
  /**
   * `runner` is where its session sleeps, and the start named nowhere: it goes on there only while the place chosen
   * for the agent still allows it, and is refused as `live` otherwise (githost#821). Absent: not.
   */
  readonly stays?: boolean;
  /** What asked for this start, which waits here when there's nowhere for it to go (githost#870). Absent: it doesn't. */
  readonly start?: WaitingStart.Start | undefined;
  /** What says where the agent works, as its own record has it. Absent: not known, as for one that isn't made yet. */
  readonly works?: RunnerWorks | undefined;
}

/**
 * What decides which repository an agent works in (repo's works-in.ts), which an organization's Claude credential may be
 * kept for: the repository its goal has it work in (session-ops' worksFor), `owner/name`, null for none, and the accounts
 * above it, nearest first.
 */
interface RunnerWorks {
  readonly goal: string | null;
  readonly chain: readonly number[];
}

/**
 * The runner an agent's last session ran on, and whether that was githost's own container (null: from before
 * sessions kept it).
 */
interface LastRan {
  readonly runner: string;
  readonly onGithost: boolean | null;
}

/** LastRan as another object sent it; undefined for anything else. */
function ranFrom(value: unknown): LastRan | undefined {
  if (typeof value !== "object" || value === null || !("runner" in value))
    return undefined;
  const { runner } = value;
  if (typeof runner !== "string") return undefined;
  if ("onGithost" in value && typeof value.onGithost === "boolean")
    return { runner, onGithost: value.onGithost };
  return { runner, onGithost: null };
}

/** A container's runner, as its RunnerQueue's row needs it beside the job's agent and owner. */
interface RunnerContainer {
  readonly runnerId: string;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
}

/** POST /runners/pick's answer. */
type RunnerPick =
  | {
      readonly picked: true;
      readonly id: string;
      readonly name: string;
      readonly kind: RunnerKind;
      /**
       * When it's offline or full: where else `by` could start this one now, by name, for a person to
       * choose. Computers online with room, and `by`'s own codespaces, which a start of theirs brings
       * up. Absent when it can take the start.
       */
      readonly others?: readonly RunnerOther[];
      readonly capacity: number;
      /** The owner's agents running, starting or waking on it (RunnerLoad). */
      readonly live: number;
      readonly seenAt: number | null;
      readonly online: boolean;
      /** A computer's, as it last said: what stops every agent from starting on it, so a start waits there. */
      readonly cannotStart: CannotStart | null;
      /** For a container: what its RunnerQueue is constructed with. Null for a computer. */
      readonly container: RunnerContainer | null;
      /** A computer, for an agent that goes to githost when it's offline or full, and can. */
      readonly overflows?: boolean;
      /**
       * Another computer than the one its conversation is on, because that one is offline; or githost,
       * because the computer it ran on was removed with none left and nobody chose where it runs
       * (githost#237): the start begins a new conversation here, and says why.
       */
      readonly moved?: "offline" | "removed";
      /**
       * It runs in its person's codespaces: what the start waits for there, when it does. `stopped`, in any
       * codespace: its person stopped it, and this start isn't their own act, so it waits for them.
       */
      readonly waits?: InCodespaces.Waits | "stopped";
      /** It runs in its person's codespaces, and this one isn't up: the start wakes it. */
      readonly wakes?: boolean;
      /** A codespace whose machine isn't up, whatever else a start there waits for. */
      readonly asleep?: true;
      /** A codespace's address, and whether Claude is signed in there as it last said; null: it hasn't said. */
      readonly codespace?: {
        readonly name: string;
        readonly signedIn: boolean | null;
      };
      /**
       * The codespace its conversation is in (`resumes`), by the name its person gave it, when they had stopped
       * it as this start came: one that names another place leaves it (githost/program#474).
       */
      readonly stoppedIn?: string;
    }
  | { readonly picked: false; readonly why: "none" | "full" | "offline" }
  /**
   * `leaves`, and the codespace its session is asleep in wasn't stopped by its person; or `stays`, and the place
   * chosen for the agent is another.
   */
  | { readonly picked: false; readonly why: "live" }
  | {
      /** It runs on a computer, as a person chose or it last ran, and its owner has none now. */
      readonly picked: false;
      readonly why: "no-computer";
      readonly chosen: boolean;
    }
  | {
      readonly picked: false;
      /** Their own codespace, named or chosen, which is shut to them: said to them alone. */
      readonly why: "shut";
      readonly name: string;
      readonly shut: CodespaceShut;
    }
  | {
      /** It runs in its owner's codespaces, and agents may work in none of them, or there are none. */
      readonly picked: false;
      readonly why: "no-codespace";
      /** One its person could let agents work in; null: they have none, or it's an organization's agent. */
      readonly name: string | null;
    }
  | {
      /** A renewal of an agent its person now keeps to their codespaces, whose session runs somewhere else. */
      readonly picked: false;
      readonly why: "renews-outside";
    }
  | {
      /** The runner named is none of the owner's, by id or by name. */
      readonly picked: false;
      readonly why: "unknown";
      /** The owner's computers and codespaces the starter may start on, by the names their person sees. */
      readonly runners: readonly {
        readonly id: string;
        readonly name: string;
      }[];
    }
  | {
      /** Two or more of the owner's computers and codespaces that `by` may start on have the name asked for. */
      readonly picked: false;
      readonly why: "ambiguous";
      readonly name: string;
      readonly ids: readonly string[];
    }
  | ({
      /** `githost`'s container can't be had: containers off, no Claude credential, or one not for this agent. */
      readonly picked: false;
      readonly why: "no-container";
      /** The owner's login, who can set one. */
      readonly owner: string;
      readonly ownerType: "User" | "Organization";
    } & (
      | { readonly because: "off" | "no-key" }
      /** The owner's secret that isn't for this agent. */
      | { readonly because: "not-chosen"; readonly secret: string }
      /** The owner's secret, limited to other hosts or calls than messages to Claude. */
      | { readonly because: "elsewhere"; readonly secret: string }
      | ({ readonly because: "not-here" } & RunnerNotHere)
    ))
  | {
      readonly picked: false;
      /**
       * An agent named a runner the agent it starts may not go to: a person chose elsewhere, or nobody
       * chose (`chosen` false) and it named githost, which spends the owner's money.
       */
      readonly why: "not-there";
      readonly chosen: boolean;
      /** Where it starts with no runner named; null: nowhere, until a person chooses. */
      readonly place: Place.Place | null;
      /** The computer it runs on, when one is chosen. */
      readonly name: string | null;
    }
  | {
      readonly picked: false;
      readonly why: "not-allowed";
      /** The computer's name, and the login of the person whose it is; null for an organization's. */
      readonly name: string;
      readonly owner: string | null;
    };

/** An organization's Claude credential for other repositories than the one the agent works in. */
interface RunnerNotHere {
  readonly secret: string;
  /** Its goal's, `owner/name`; null: another, which isn't named, or none. */
  readonly repo: string | null;
  /** It works in none: its goal is in none, and it may write in none or in several. */
  readonly nowhere: boolean;
}

/** Where a start would go, apart from whether the session it leaves may be left (`live`). */
/** What POST /runners/pick answers: `startWaits`, refused, with what asked for the start waiting here (githost#870). */
type RunnerPicked = RunnerPick & {
  readonly startWaits?: true;
  /** With it, to the codespaces' own person: the one of theirs where signing in to Claude would start it. */
  readonly signInAt?: string;
};

type RunnerPlaced = Exclude<RunnerPick, { readonly why: "live" }>;

/** A pick that found nowhere for the start. */
type RunnerRefused = Extract<RunnerPlaced, { readonly picked: false }>;

/**
 * Whether a refusal is for want of anywhere to run, which a key, a computer or a codespace would put right
 * (githost#870). A computer that doesn't take whoever asked isn't: somebody decided that.
 */
const isNowhere = (pick: RunnerRefused): boolean =>
  pick.why === "none" ||
  pick.why === "no-computer" ||
  pick.why === "no-codespace" ||
  (pick.why === "no-container" && pick.because !== "off");

/** Another place a start could go: a computer, or a person's own codespace (told to them alone). */
interface RunnerOther {
  readonly id: string;
  readonly name: string;
  readonly kind: RunnerKind;
}

/** What stops every agent from starting on a computer, as it last said; a codespace's own reasons hold it instead. */
const cannotStartNow = (
  runner: Pick<RunnerVal, "kind" | "cannotStart">,
): CannotStart | null => (runner.kind === "local" ? runner.cannotStart : null);

/** How a runner stands, as pick answers it. */
function pickedOf(
  load: RunnerLoad,
  now: number,
  container: RunnerContainer | null = null,
): RunnerPlaced {
  const seenAt = load.runner.lastUsedAt;
  return {
    picked: true,
    id: load.runner.id,
    name: load.shown,
    kind: load.runner.kind,
    capacity: load.runner.capacity,
    live: load.live,
    seenAt,
    online: isOnline(load.runner, now),
    cannotStart: cannotStartNow(load.runner),
    container,
  };
}

/**
 * The runner a start that names none goes to: an online one with room, the one
 * with the most room, then the fewest agents asleep there, then the most recently seen; else the most recently seen, online or not, full
 * or not, because its queue holds the start until it has a place. Ties go to the lower id. Only an
 * owner with no runner gets none.
 */
function chooseRunner(loads: readonly RunnerLoad[], now: number): RunnerPlaced {
  const online = (l: RunnerLoad): boolean => isOnline(l.runner, now);
  const roomy = (l: RunnerLoad): boolean =>
    online(l) &&
    l.live < l.runner.capacity &&
    cannotStartNow(l.runner) === null;
  const room = (l: RunnerLoad): number => l.runner.capacity - l.live;
  const seen = (l: RunnerLoad): number => l.runner.lastUsedAt ?? -1;
  const best = [...loads].sort((x, y) => {
    if (roomy(x) !== roomy(y)) return roomy(x) ? -1 : 1;
    if (roomy(x) && room(x) !== room(y)) return room(y) - room(x);
    // Those asleep there will want its room when they wake.
    if (roomy(x) && x.placed !== y.placed) return x.placed - y.placed;
    if (seen(x) !== seen(y)) return seen(y) - seen(x);
    return x.runner.id < y.runner.id ? -1 : 1;
  })[0];
  return best === undefined
    ? { picked: false, why: "none" }
    : pickedOf(best, now);
}

export type {
  RunnerRef as Ref,
  RunnerEndBody as EndBody,
  RunnerDef as Def,
  RunnerVal as Val,
  RunnerRow as Row,
  RunnerRevokedBy as RevokedBy,
  RunnerPlacement as Placement,
  RunnerLetIn as LetIn,
  RunnerLoad as Load,
  RunnerKind as Kind,
  RunnerView as View,
  RunnerKeyFound as KeyFound,
  RunnerKeepUpdated as KeepUpdated,
  RunnerAsks as Asks,
  RunnerOffer as Offer,
  RunnerDetail as Detail,
  RunnerList as List,
  RunnerCodespace as CodespaceEntry,
  RunnerStartSecrets as StartSecrets,
  RunnerVerified as Verified,
  RunnerContainer as Container,
  RunnerPickBody as PickBody,
  RunnerWorks as Works,
  RunnerNotHere as NotHere,
  RunnerAdderGoneBody as AdderGoneBody,
  LastRan,
  RunnerOther as Other,
  RunnerPick as Pick,
  RunnerPlaced as Placed,
  RunnerPicked as Picked,
  RunnerRefused as Refused,
  RunnerAllowed as Allowed,
  RunnerAllowedList as AllowedList,
  RunnerTakes as Takes,
  RunnerAllowedChange as AllowedChange,
};
export {
  isNowhere,
  REMOVED_SHOWN_MS,
  ENDED_PAGE,
  MAX_ALLOWED,
  mayStartOn,
  MAX_ON_IT,
  CONTAINER_NAME,
  CONTAINER_RUNNER,
  CODESPACES_RUNNER,
  DEFAULT_CAPACITY,
  MAX_CAPACITY,
  MAX_RUNNER_NAME,
  MAX_RUNNERS,
  ONLINE_MS,
  REMOVED_RETRY_CAP_MS,
  RENAMED_TRIES,
  SEEN_MS,
  removedRetryMs,
  RUNNER_KINDS,
  cannotStartNow,
  chooseRunner as choose,
  fromRunnerRow as fromRow,
  pickedOf,
  ranFrom,
  isRunnerKind as isKind,
  isOnline,
  viewOfRunner as viewOf,
};
