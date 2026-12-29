// What repo tells Account, by Workers Queue, never a call: it mustn't be lost, and nobody waits for it. auth consumes
// both queues. Each message names its agent by id, never by login. A Workers Queue keeps no order,
// so every message carries what lets its receiver drop a stale one: a wake or a take its time, a
// session's move RunnerQueue's outbox seq.
//
// Producer and consumer share this copy. Pure: no Env and no I/O.
//
// The producers' contract: repo's Inbox puts `WakeMessage` and `TookMessage` on `githost-wake`,
// repo's RunnerQueue puts `SessionMovedMessage` and its machine's messages (`runner/…`) on `githost-session-moved`, and repo's Tenant puts
// `MemberLeftMessage`, `OwnerDemotedMessage` and `CodespaceLookMessage` on `githost-member-left` and `UsageNoticeMessage` on `githost-usage-notice`.
// repo's push hooks put `ModStartMessage` on `githost-mod-start`, and auth answers each on the
// repository's `POST /push-hooks/start-answer`; repo's issues put `AssignStartMessage` there too. repo's receive puts `CredentialLeakedMessage` on
// `githost-credential-leaked` for the githost tokens a refused push held.
// The validators
// below are what auth's consumers accept, and repo's producer tests use them too.

import type { DiskFolder } from "./disk-largest.ts";
import { type CodespaceShut, isCodespaceShut } from "./codespace-shut.ts";
import { type CannotStart, cannotStartOf } from "./cannot-start.ts";
import { isVersion } from "./runner-versions.ts";
import { type AgentFolders, agentFoldersOf } from "./agent-folders.ts";
import { type SessionAsking, sessionAskingOf } from "./session-asking.ts";
import {
  type SessionFailedTurn,
  sessionFailedTurnOf,
} from "./session-failed-turn.ts";
import { type SessionSetup, sessionSetupOf } from "./session-setup.ts";
import { type DeletedWith, deletedWithOf } from "./codespace-deleted.ts";
import { machineCrashOf, type MachineCrash } from "./machine-crash.ts";
import { machineUnsavedOf, type MachineUnsaved } from "./machine-unsaved.ts";
import { machineSetupOf, type MachineSetup } from "./machine-setup.ts";
import { machineUnpushedOf, type MachineUnpushed } from "./machine-unpushed.ts";
import { ranOnOf, type RanOn } from "./agent-model.ts";
import {
  remoteControlLinkOf,
  type RemoteControlLink,
} from "./remote-control.ts";
import {
  isIdleMinutes,
  isMachineState,
  type MachineState,
} from "./machine-state.ts";

/** The queues auth consumes. */
/** A session move's cause, at most: longer than any key of lib's causes table. */
const MAX_CAUSE = 40;

const WAKE_QUEUE = "githost-wake";
const SESSION_MOVED_QUEUE = "githost-session-moved";
const MEMBER_LEFT_QUEUE = "githost-member-left";
const USAGE_NOTICE_QUEUE = "githost-usage-notice";
const MOD_START_QUEUE = "githost-mod-start";
const CREDENTIAL_LEAKED_QUEUE = "githost-credential-leaked";

/** Most hashes one credential-leaked message names: auth's `/service/credential/leaked` takes as many. */
const LEAKED_HASHES = 32;
/** The longest `where` one names: a repository's full name and a few words. */
const LEAKED_WHERE = 400;

/** The most characters of a mod's first message to the agent it starts (hooks EFFECT_CAPS.startChars). */
const MOD_START_CHARS = 4000;

/** What a usage notice is about: the plan's CI minutes this period, its storage, or the month's machine time. */
const USAGE_METRICS = ["ci", "storage", "machine"] as const;
type InboundUsageMetric = (typeof USAGE_METRICS)[number];
/** Most agents a machine-time notice names. */
const USAGE_AGENTS = 3;

/** The most authors one wake names; the producer cuts to these, newest first. */
const WAKE_AUTHORS = 100;

const WROTE_WHATS = ["comment", "review_comment", "review"] as const;
const ON_WHATS = ["assignment", "review_request"] as const;

/** The longest message id a wake names (the Inbox's are 16 hex digits). */
const MESSAGE_ID_MAX = 64;

/** The most things one wake names beside `from`; it counts the rest (`count`). */
const WAKE_ALSO = 4;

/** The most of what others wrote that one wake says (`wrote`), newest first. */
const WAKE_WROTE = 20;

/**
 * One thing that woke an agent, as its page names and links it: whose it was (one of the wake's authors),
 * and where. A comment, review or line comment they wrote on an issue or pull request; their
 * assigning it an issue or pull request, or asking it for a review of one; or their message to it.
 */
type InboundWakeFrom =
  | {
      readonly by: number;
      readonly repoId: number;
      /** The issue's or pull request's number. */
      readonly number: number;
      readonly what: (typeof WROTE_WHATS)[number];
      readonly id: number;
    }
  | {
      readonly by: number;
      readonly repoId: number;
      readonly number: number;
      readonly what: (typeof ON_WHATS)[number];
    }
  | {
      readonly by: number;
      readonly what: "message";
      /** The message's id, as its sender's messages with the agent show it. */
      readonly id: string;
    };

/** Something addressed to an agent (but an assignment, a start of its own) by its owner or someone in its chain: whose, and when. */
interface InboundWakeAsked {
  readonly by: number;
  readonly at: number;
}

/**
 * The last someone wrote to an agent, or did where it takes part, in one conversation: whose, when, and
 * where. `on` null: a message to it.
 */
interface InboundWakeWrote {
  readonly by: number;
  readonly at: number;
  readonly on: { readonly repoId: number; readonly number: number } | null;
  /** For a message: the one question it was written under, or up to when it answers what they'd been asked (repo's Inbox Subject). */
  readonly answers?: string | undefined;
  readonly covers?: number | undefined;
  /** They closed what the agent had asked them, and wrote nothing: its wait is over, and nobody wrote back (githost#1089). */
  readonly closed?: true | undefined;
  /** To the agent itself: a message, or a comment that names it or came with its assignment. It may be asking (githost#1198). */
  readonly named?: true | undefined;
}

/** What a message says it answers, where it says. */
const answersIn = (
  of: Pick<InboundWakeWrote, "answers" | "covers"> | undefined,
): Pick<InboundWakeWrote, "answers" | "covers"> => ({
  ...(of?.answers === undefined ? {} : { answers: of.answers }),
  ...(of?.covers === undefined ? {} : { covers: of.covers }),
});

/**
 * Something addressed to an agent waits and nothing is taking it. Whoever caused it, the agent's own
 * Account says whether that wakes a session: its state, its budget and its owner's Claude limit.
 */
interface InboundWakeMessage {
  readonly kind: "wake";
  readonly agentId: number;
  /**
   * Who caused what waits, by account id or one of githost's bots' (isAuthor; at most WAKE_AUTHORS): the
   * session says who woke it.
   */
  readonly authors: readonly number[];
  /**
   * What its first author did that waits, so the session can say what woke it: on the newest line that
   * waits. Absent when that's nothing the session can name (a bare approval, a run's end).
   */
  readonly from?: InboundWakeFrom | undefined;
  /** The other things that wait that it can name, newest first, at most WAKE_ALSO. Absent when none. */
  readonly also?: readonly InboundWakeFrom[] | undefined;
  /** How many lines wait that others caused, when more than one: `from` and `also` name some of them. */
  readonly count?: number | undefined;
  /**
   * The newest that its owner or someone in its chain addressed to it, of what waits: the one thing that
   * starts it again once its session was canceled. Absent when none of it is.
   */
  readonly asked?: InboundWakeAsked | undefined;
  /**
   * What each of them wrote last, in each conversation that waits, newest first, at most WAKE_WROTE: an
   * agent that said it can't go on without someone's answer has it. Absent when nobody wrote.
   */
  readonly wrote?: readonly InboundWakeWrote[] | undefined;
  /** Why it's waiting ("message", "mention", …). */
  readonly reasons: readonly string[];
  /**
   * When the newest of what waits happened, on the Inbox's clock: what's from before its session gave up
   * on it wakes nothing (causes.ts needsNews). Absent: judged as new.
   */
  readonly newest?: number | undefined;
  /** When the Inbox says it again, on its clock, if nothing takes what waits by then. Absent: this is the last. */
  readonly again?: number | undefined;
  /** The Inbox's clock when it found nothing taking. */
  readonly at: number;
}

/** Something takes the agent's deliveries again, after a wake was asked for or it was said gone. */
interface InboundTookMessage {
  readonly kind: "took";
  readonly agentId: number;
  /** The take's time on the Inbox's clock. A wake from before it marks nothing. */
  readonly at: number;
  /** It was the agent's live window that took: its session's own. Absent: something that names none. */
  readonly window?: true | undefined;
}

/** Nothing has listened for the agent's deliveries for a while (the Inbox's GONE_AFTER_MS). */
interface InboundGoneMessage {
  readonly kind: "gone";
  readonly agentId: number;
  /** The Inbox's clock when it found so. A take after it wins, whichever arrives first. */
  readonly at: number;
}

/** It was woken for what waits as many times as the Inbox tries, and nothing has listened since. */
interface InboundGaveUpMessage {
  readonly kind: "gave-up";
  readonly agentId: number;
  /** The Inbox's clock when it gave up. */
  readonly at: number;
}

/**
 * Lines only people and agents outside asked for wait: the Inbox lets them in if a budget covers the agent, or else
 * those messages among them by an owner of its organization that would start it again after a cancel (githost#902).
 */
interface InboundCoverMessage {
  readonly kind: "cover";
  readonly agentId: number;
  /** Each writer's newest message among them, whose and when, newest first, at most WAKE_WROTE. Absent when there are none. */
  readonly wrote?: readonly InboundWakeWrote[] | undefined;
  readonly at: number;
}

/**
 * Somebody else merged a pull request the agent opened, or asked for changes there (githost#1038). It wakes nothing by
 * itself. So changes are sent only for a review that wakes the agent, by the same test: they may give it back a goal it
 * said was done, and it would sleep on with nobody asked anything.
 */
interface InboundPullMessage {
  readonly kind: "pull";
  /**
   * `landed`: recorded as merged because something else brought its commits into the base, as another pull request's
   * merge does. Nobody acted on this one, so it answers nothing, but there's no review of it to wait for.
   */
  readonly what: "merged" | "landed" | "changes";
  readonly agentId: number;
  /** Who did. */
  readonly by: number;
  readonly repoId: number;
  /** The repository's full name then, `owner/name`. */
  readonly repo: string;
  readonly number: number;
  /** When they did, or said to: with auto-merge or the merge queue, when they turned that on. */
  readonly at: number;
}

type InboundWakeQueueMessage =
  | InboundPullMessage
  | InboundWakeMessage
  | InboundTookMessage
  | InboundGoneMessage
  | InboundGaveUpMessage
  | InboundCoverMessage;

/** A session's states, as the runner reports them. */
const SESSION_STATES = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
] as const;
type InboundSessionState = (typeof SESSION_STATES)[number];

/**
 * A kept entry's `repo` for the agent's whole folder, when saving it failed with work only in it. No
 * repository's is: theirs are relative to that folder.
 */
const WHOLE_FOLDER = "/";

/** A kept entry's `repo` for the files that were in none of the agent's repositories. */
const NO_REPOSITORY = "/files";

/** The download made of what couldn't be saved, on a retired agent's own machine at githost (kept_zip.rs). */
interface InboundLeftDownload {
  readonly name: string;
  readonly bytes: number;
  readonly files: number;
  /** What should be in it and isn't. Absent: it's whole, or a runner from before this said nothing of it. */
  readonly missing?: InboundLeftMissing | undefined;
}

/**
 * What couldn't be read for a download, which has the rest (githost#1023). No files and no folders: it lacks something,
 * and what couldn't be made out.
 */
interface InboundLeftMissing {
  readonly files: number;
  /** The first few of them. Fewer than `files` where there are more, or one has no name to give. */
  readonly names: readonly string[];
  /** Some folders couldn't be looked in, so what else is missing isn't known. */
  readonly folders: boolean;
}

/** Of what a download lacks, the names kept: kept_zip.rs sends no more. */
const LEFT_NAMES = 5;
const LEFT_NAMED_MAX = 400;

/** What a download may be called: also what its object is, beside the agent's saved home. */
const LEFT_NAME = /^left-[a-z0-9]{1,20}\.zip$/;

/** `v` as what a download lacks. Whatever it is, something was said to be missing, so it's never read as nothing. */
function leftMissingOf(v: unknown): InboundLeftMissing {
  const { files, names, folders } = isRecord(v) ? v : {};
  if (!isTime(files)) return { files: 0, names: [], folders: false };
  return {
    files,
    names: (Array.isArray(names) ? names : [])
      .filter(
        (n): n is string =>
          typeof n === "string" && n !== "" && n.length <= LEFT_NAMED_MAX,
      )
      .slice(0, Math.min(files, LEFT_NAMES)),
    folders: folders === true,
  };
}

/** `v` as a download, or undefined. */
function leftDownloadOf(v: unknown): InboundLeftDownload | undefined {
  if (!isRecord(v)) return undefined;
  const { name, bytes, files } = v;
  const missing =
    v["missing"] === undefined ? undefined : leftMissingOf(v["missing"]);
  return typeof name === "string" &&
    LEFT_NAME.test(name) &&
    isTime(bytes) &&
    isTime(files)
    ? { name, bytes, files, ...(missing === undefined ? {} : { missing }) }
    : undefined;
}

/** One repository's work at a session's end, as the runner kept it (or couldn't). */
interface InboundKeptWork {
  /** The repository's folder, relative to the agent's, or WHOLE_FOLDER. */
  readonly repo: string;
  /**
   * The repository on githost the work went to, `owner/name`, where the runner said; absent from
   * moves made before it was carried.
   */
  readonly repository?: string | null | undefined;
  readonly ref: string | null;
  readonly sha: string | null;
  /** Not kept: nothing to keep, skipped, or failed; null when kept. */
  readonly result: "nothing" | "skipped" | "failed" | null;
  /** Why, in a few short lines. */
  readonly notes: readonly string[];
  /** Where its person can have what couldn't be saved. Absent where there's no download of it. */
  readonly download?: InboundLeftDownload | undefined;
  /** How many of its files weren't saved with the rest, and are only in the agent's folder. Absent: none. */
  readonly leftOut?: number | undefined;
  /** All the rest of it was saved, and another try may read what couldn't be: `notes[0]` says why it wasn't. */
  readonly again?: true | undefined;
}

/** Whether some of one repository's work is still only where the agent ran, for another try or for a person. */
const isUnsaved = (k: Pick<InboundKeptWork, "result" | "again">): boolean =>
  k.result === "failed" || k.result === "skipped" || k.again === true;

/** A count of files left out, as a runner or a stored entry says it; undefined for none, or for anything else. */
function leftOutCountOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? v
    : undefined;
}

/** The files an end couldn't save with the rest, in every repository of its. */
function leftOutOf(kept: readonly InboundKeptWork[] | null): number {
  return (kept ?? []).reduce((n, k) => n + (k.leftOut ?? 0), 0);
}

/**
 * What became of a retired agent's work in the codespace it ran in: all of it is on githost (`saved`); some is still
 * only there, to try again (`later`), or that githost can't take, whose clone is of another host or not its person's to
 * push to (`left`); its folder wasn't there (`none`); or the codespace was deleted first (`gone`).
 */
const RETIRED_WORK = ["saved", "later", "left", "none", "gone"] as const;
type InboundRetiredWork = (typeof RETIRED_WORK)[number];

const retiredWorkOf = (v: unknown): InboundRetiredWork | undefined =>
  RETIRED_WORK.find((w) => w === v);

/**
 * A runner moved an agent's session. `seq` is the RunnerQueue's outbox seq for this session's moves:
 * Account applies a move only when its seq is past the last one it applied for that session, so a
 * move that arrives after a newer one changes nothing.
 */
interface InboundSessionMovedMessage {
  readonly kind: "session/moved";
  readonly agentId: number;
  readonly session: string;
  readonly runner: string;
  readonly seq: number;
  readonly state: InboundSessionState;
  readonly why: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: readonly InboundKeptWork[] | null;
  /**
   * Asleep on its owner's Claude limit until then (ms, the limit's reset), with no why: githost holds
   * its wakes until then, and wakes it then.
   */
  readonly until: number | null;
  /**
   * The session's Remote Control link (`https://claude.ai/code/…`) as of the move; null without one.
   */
  readonly remoteControlUrl: string | null;
  /**
   * Whether that link is live, since when and why not, as of the move; null until its runner says.
   */
  readonly remoteControlLink: RemoteControlLink | null;
  /** The question Claude Code has open in it as of the move; null for none. */
  readonly asking: SessionAsking | null;
  /** How its machine's setup went, as of the move; left out for nothing to say. */
  readonly setup?: SessionSetup | undefined;
  /** How its last turn ended while it's still up, where Claude refused it, as of the move; left out for no such thing. */
  readonly failedTurn?: SessionFailedTurn | undefined;
  /**
   * What its newest answer really ran on, as of the move; null until a turn said.
   */
  readonly ran: RanOn | null;
  /**
   * The cause this move shares with others, as one key (`runner:<runner>:<report>` for the sessions
   * one runner's report ended, later `deploy:<version>` and `limit:<until>`): their makers
   * hear one line for them all (program#393 journey 6). Absent for a move of its own.
   */
  readonly incident?: string | undefined;
  /**
   * Why it ended or sleeps, as a key of lib's causes table: as its runner said it, or as githost set it
   * for a move of its own. Absent where none was said, and then its words (`why`) are all there is.
   * Any short word passes here: a key the reader's table doesn't have yet (a deploy rolling out, or
   * rolled back) is read as none there (causeOfWire), and never loses the move it came with.
   */
  readonly cause?: string | undefined;
  /**
   * Asleep because its machine stopped in the middle of its turn, and how: the agent's Account wakes
   * it to carry on, unless something holds it (a stop, a spent budget, a goal done or cleared).
   * Absent for any other move.
   */
  readonly cut?: string | undefined;
  /**
   * Who asked for a stopping move, where a person asked its runner for it rather than the agent's own
   * Account (the computer's owner stopping every session on it, githost#245): the Account records it
   * as it does a stop asked of the agent. Absent for any other move.
   */
  readonly by?: number | undefined;
  /**
   * A retire's answer in a person's codespace: what became of the agent's work there (RetiredWork). It's said of a
   * session that had ended already, too. Absent for any other move. Any short word passes here, as `cause` does: one
   * the reader doesn't have yet is read as none (retiredWorkOf).
   */
  readonly work?: string | undefined;
  /**
   * Its codespace was deleted, and what of the agent's went with it. It's said of a session that had ended already, too,
   * where something of its was lost. Absent for any other move.
   */
  readonly deleted?: DeletedWith | undefined;
}

/**
 * A moved session's `why` that undoes a renewal: its runner never said it ended the old session (a
 * lapsed lease, a boot given up, a renewal refused first). So the old session goes back from the
 * stopping its renew put it in, to the state moved to: what it was, or asleep if no machine is up.
 */
const NOT_RENEWED = "not renewed: its renewal didn't start";

/**
 * What a container's disk came to (RunnerQueue's disk-ops.ts), each said once:
 * - `low`: it dropped past a mark. The agent hears, while there's room to act.
 * - `still-low`: the agent has had its time to make room. Whoever made it hears.
 * - `full`: next to nothing is left. Both hear.
 * - `room`: there's clearly room again, so what whoever made it was told is over.
 */
const DISK_SAYS = ["low", "still-low", "full", "room"] as const;
type DiskSays = (typeof DISK_SAYS)[number];

interface InboundRunnerDiskMessage {
  readonly kind: "runner/disk";
  readonly says: DiskSays;
  readonly agentId: number;
  readonly runner: string;
  /** Bytes free to githostd in the agent's home, as it last reported. */
  readonly free: number;
  /** Bytes of the container's disk. */
  readonly total: number;
  /** What takes the most of it, where githostd has counted that; absent where it hasn't. */
  readonly largest?: readonly DiskFolder[] | undefined;
  /** When it reported, ms. */
  readonly at: number;
}

/**
 * A container's machine changed state (RunnerQueue's machine-ops.ts): told on a transition, never again
 * while nothing changes. `at` orders them: Account drops one older than what it keeps.
 */
interface InboundRunnerMachineMessage {
  readonly kind: "runner/machine";
  readonly agentId: number;
  readonly runner: string;
  readonly state: MachineState;
  /** The idle timeout githostd runs it with, in minutes (0: never); null when it didn't say. */
  readonly idleMinutes: number | null;
  readonly at: number;
}

/**
 * A person's own codespace changed: its machine's state, or whether Claude Code is signed in there
 * (RunnerQueue's machine-ops.ts). To its person's Account, whose record of it takes the newest by `at`.
 */
interface InboundRunnerCodespaceMessage {
  readonly kind: "runner/codespace";
  readonly ownerId: number;
  readonly runner: string;
  readonly state: MachineState;
  /** Why it failed, in words its person reads; null otherwise, or when nobody knows. */
  readonly why: string | null;
  /** Whether it went down at its account's limit for the month. */
  readonly limited: boolean;
  /** Null: its machine hasn't said. */
  readonly signedIn: boolean | null;
  /** How its setup stands; null: its machine hasn't said. */
  readonly setup: MachineSetup | null;
  /** The work there that no remote has, as it came to rest; null: it's up, or nobody has looked. Absent: not said. */
  readonly unpushed?: MachineUnpushed | null | undefined;
  /** The folders agents have there, as last said (agent-folders.ts). Absent: never said. */
  readonly folders?: AgentFolders | undefined;
  /** It just stopped with nobody asking: said once. */
  readonly crash?: MachineCrash | undefined;
  /** Whether it stands by for its person's agents, and the number of that choice: the highest is the newest. */
  readonly standing: { readonly on: boolean; readonly choice: number };
  readonly at: number;
}

/** Whom a person's Stop holds in their codespace: how many agents, and the logins of the first HELD_NAMES. */
interface InboundCodespaceHeldBy {
  readonly count: number;
  readonly names: readonly string[];
}

const HELD_NAMES = 5;

/** Whom its person's Stop holds in a codespace changed (RunnerQueue's held/): the newest by `at` stands. */
interface InboundRunnerCodespaceHeldMessage {
  readonly kind: "runner/codespace-held";
  readonly ownerId: number;
  readonly runner: string;
  readonly held: InboundCodespaceHeldBy;
  readonly at: number;
}

/** Whether a codespace's disk can be saved changed (the engine's word, by RunnerQueue): the newest by `at` stands. */
interface InboundRunnerCodespaceUnsavedMessage {
  readonly kind: "runner/codespace-unsaved";
  readonly ownerId: number;
  readonly runner: string;
  /** Null: it's saved again. */
  readonly unsaved: MachineUnsaved | null;
  readonly at: number;
}

/**
 * A computer's socket to githost opened, or its last one closed (RunnerQueue's link/told-actor.ts): its
 * owner's Account keeps it, for the list of runners and the pick of one.
 */
interface InboundRunnerLinkMessage {
  readonly kind: "runner/link";
  readonly ownerId: number;
  readonly runner: string;
  readonly online: boolean;
  /** When it opened or closed, ms: an older word than the one kept changes nothing. */
  readonly at: number;
  /**
   * Gone past its grace with agents on it, or back after that was told: the leaving that stopped
   * them, how many, and the first few, for the line its person hears (githost#229).
   */
  readonly stopped?: RunnerLinkStopped | undefined;
}

/** The agents a computer's leaving stopped, as runner/link carries them. */
interface RunnerLinkStopped {
  readonly leftAt: number;
  readonly count: number;
  readonly agents: readonly number[];
}

/**
 * What a computer says of itself changed (RunnerQueue's said/said-actor.ts): its owner's Account keeps it,
 * for wherever a computer is picked.
 */
interface InboundRunnerSaidMessage {
  readonly kind: "runner/said";
  readonly ownerId: number;
  readonly runner: string;
  /** Whether Claude Code is signed in there; null: it hasn't said. */
  readonly claudeSignedIn: boolean | null;
  /** What stands on it, a sentence each. */
  readonly conditions: readonly string[];
  /** What stops every agent from starting there; null: nothing it knows of, or it hasn't said. */
  readonly cannotStart: CannotStart | null;
  /** How many sessions it runs at once, as its own config file says. */
  readonly capacity: number;
  /** How many of its places are taken: agents running there, and those starting or waking. Those asleep take none. At most its capacity. */
  readonly taken: number;
  /**
   * The githost-runner installed there, or the one running where it can't tell: what a newer one is judged against.
   * Undefined: it hasn't said, or a RunnerQueue from before githost#1177 sent this.
   */
  readonly version?: string | undefined;
  /** When it was told, ms: an older word than the one kept changes nothing. */
  readonly at: number;
}

/**
 * A computer gone past its grace is back (RunnerQueue's link/back): to each agent its going stopped,
 * whose maker's line for the incident (`runner-lost:<runner>:<leftAt>`) now says it's back online.
 */
interface InboundRunnerBackMessage {
  readonly kind: "runner/back";
  readonly agentId: number;
  readonly runner: string;
  /** Whose computer it is: its page is theirs. */
  readonly ownerId: number;
  /** The computer's name, as the line said it. */
  readonly name: string;
  /** When it left: the incident's key. */
  readonly leftAt: number;
  /** When it connected again. */
  readonly at: number;
}

/**
 * A person saved a Claude secret, or gave this agent one, and its home lists it asleep for want of one (repo's
 * claude-saved-actor.ts, githost#744). The agent's Account decides whether it goes on.
 */
interface InboundClaudeSavedMessage {
  readonly kind: "claude/saved";
  readonly agentId: number;
  /** Who saved it. */
  readonly by: { readonly id: number; readonly login: string };
  /** When, ms: an agent that fell asleep since had the new one. */
  readonly at: number;
}

/**
 * An agent asleep on a Claude limit may find that it has lifted early: another on the same sign-in got an answer, or this
 * one is asked to find out (githost#1049). Its Account decides whether it tries.
 */
interface InboundLimitPassedMessage {
  readonly kind: "limit/passed";
  readonly agentId: number;
  /** The reset it waits for, ms, as its home lists it: one that waits for another is on another limit. */
  readonly until: number;
  /** When Claude gave the answer that says so, ms: one that began to wait since was refused after it. */
  readonly at: number;
}

/**
 * An agent was given a saved key (repo's key-given-actor.ts, githost#757). Its Account has the key set in its machine
 * where that's running, and tells an agent that asked for it.
 */
interface InboundKeyGivenMessage {
  readonly kind: "key/given";
  readonly agentId: number;
  /** The key's id (`r12.7`, `a5.7`), and the variable it's set as. */
  readonly key: string;
  readonly name: string;
  /** The agent asked for it, so it waits to hear. */
  readonly asked: boolean;
}

/** An agent's ask for a key was answered with a no (repo's keys-asks-tell.ts): it hears, and goes on without. */
interface InboundKeyDeclinedMessage {
  readonly kind: "key/declined";
  readonly agentId: number;
  /** The ask's own id (`r12.3`, `a5.3`): a message told twice is one answer. */
  readonly ask: string;
  readonly name: string;
  /** Who said no, by login; null when nobody did, and `because` is githost's to say. */
  readonly by: string | null;
  /** Why, in their words; null when they didn't say. */
  readonly because: string | null;
}

/** Why a key given to an agent at work isn't set in its machine; "next-start": its next start sets it. */
const KEY_NOT_SET = [
  "next-start",
  "name-taken",
  "no-room",
  "no-host",
  "not-given",
] as const;
type InboundKeyNotSet = (typeof KEY_NOT_SET)[number];

/** A key's hosts as its machine says them: most, and longest, as a saved key's are; anything else is left out. */
const keyHostsOf = (v: unknown): readonly string[] =>
  Array.isArray(v)
    ? v
        .filter((host) => typeof host === "string")
        .filter((host) => /^[a-z0-9.-]{1,253}$/i.test(host))
        .slice(0, 32)
    : [];

const keyNotSetOf = (v: unknown): InboundKeyNotSet | undefined =>
  KEY_NOT_SET.find((why) => why === v);

/** What became of a key given to an agent at work, from its machine (RunnerQueue's answer-actor.ts). */
interface InboundRunnerKeyMessage {
  readonly kind: "runner/key";
  readonly agentId: number;
  /** The job's id: a message told twice is one answer. */
  readonly job: string;
  readonly name: string;
  readonly asked: boolean;
  /** null: it's set there. */
  readonly notSet: InboundKeyNotSet | null;
  /** Set there, the hosts the real key goes to in its stand-in's place; empty when its machine didn't say. */
  readonly hosts: readonly string[];
}

/**
 * A repository an agent has a role on was deleted, or restored (repo's repo-stands-actor.ts, githost#628). The
 * agent's Account decides whether that ends its session, or brings back the one it ended.
 */
interface InboundRepoStandsMessage {
  readonly kind: "repo/stands";
  readonly agentId: number;
  /** Its role there lets it write. Absent: it only reads, so it's working there only where its goal or its start says. */
  readonly writes?: true | undefined;
  /** `name` as owner/name. */
  readonly repo: { readonly id: number; readonly name: string };
  readonly deleted: boolean;
  /** When, by the repository's clock, ms: the latest word wins, whichever arrives first. */
  readonly at: number;
}

/**
 * A start waits on its runner's person (program#474; RunnerQueue's held/): in their codespace, while
 * githost-runner isn't standing by or nobody is signed in to Claude, or since they stopped it; or on a computer of theirs or their organization's while it's offline. Or it no longer does (`ask` null). The agent's
 * Account records it as an ask of that person (session's setMachineAsk), so every list says what the
 * start needs from them. Told again only when it changes.
 */
interface InboundRunnerHeldMessage {
  readonly kind: "runner/held";
  readonly agentId: number;
  readonly runner: string;
  readonly ask: InboundRunnerHeldAsk | null;
}

/** What a held start asks of its runner's person: session.ts's MachineAsk, as the queue tells it. */
interface InboundRunnerHeldAsk {
  /** The runner's owner, by account id: the person, or the organization whose computer it is. */
  readonly account: number;
  readonly on: "codespace" | "computer";
  /**
   * Of a codespace the first three and `stopped`; of a computer the rest; of either, `full`, which asks nothing of
   * them, as `setup` doesn't: it's still being set up. `limit`: their cloud machines are past a limit for the month, so it can't start whatever they do there. Nor can it
   * where it's shut to them (CodespaceShut).
   */
  readonly reason:
    | "runner"
    | "sign-in"
    | "limit"
    | "setup"
    | "offline"
    | "stopped"
    | "full"
    | CodespaceShut
    | CannotStart;
  /** `name`: the codespace's address or the computer's name; `displayName`: what it shows. */
  readonly runner: { readonly name: string; readonly displayName: string };
  /** Since when this start has been held on them. */
  readonly at: number;
  /** A person asked for it, so it waits for the computer however long that takes (githost#1156). Absent: it ends after 15 minutes. */
  readonly lasts?: true | undefined;
}

/**
 * A start a person asked for has waited for its computer, and the computer is back (RunnerQueue's jobs/stands,
 * githost#1156): the agent's Account says whether it's still wanted, to the queue's `POST /jobs/:jobId/stands`.
 * Asked again until it answers.
 */
interface InboundRunnerStandsMessage {
  readonly kind: "runner/stands";
  readonly agentId: number;
  readonly runner: string;
  /** What its person calls the computer. */
  readonly name: string;
  readonly job: string;
  readonly session: string;
}

/**
 * A remove job's answer (RunnerQueue's answer-actor.ts): a folder in the agent's home removed, or
 * not. Account tells whoever asked (`by`) and the agent.
 */
interface InboundRunnerRemovedMessage {
  readonly kind: "runner/removed";
  readonly agentId: number;
  readonly runner: string;
  /** The job's id: a message told twice is one answer. */
  readonly job: string;
  /** Whoever asked; null when it isn't known. */
  readonly by: number | null;
  /** The path asked for, relative to the agent's folder. */
  readonly path: string;
  readonly ok: boolean;
  /** Bytes freed; null when it failed. */
  readonly bytes: number | null;
  /** Whether the saved home no longer has it; null when it failed. */
  readonly saved: boolean | null;
  /** Why the save didn't, or why it failed, in the runner's words. */
  readonly why: string | null;
  readonly at: number;
}

/** Someone who answers for a mod's code: a person, or an agent (one with an owner). */
interface InboundModStartPerson {
  readonly id: number;
  readonly kind: "user" | "agent";
  /** Their login now, from the directory. */
  readonly login: string;
}

/**
 * Changing it: the guard checks only the fields it needs and ignores the rest, so a newer repo may add
 * fields to this message while an older auth still reads it. Changing or removing one makes that auth
 * refuse it (logged and acked, so the hook's run never hears): give the changed shape a new `kind`,
 * which auth learns to read before repo sends it, or a new queue.
 *
 * A mod's hook asked to start an agent (`$.start`), and the repository has checked what it can
 * alone: the act was a writer's, and the hook is under its starts an hour. auth checks the rest at the
 * agent and answers on the repository, once per `key`.
 */
interface InboundModStartMessage {
  readonly kind: "mod-start";
  /** `r<repoId>.<run>`: the same start however often it's sent; a repeat answers as the first did. */
  readonly key: string;
  readonly agentId: number;
  /** Where the hook ran, the goal's and the answer's repository; `name` is owner/name. */
  readonly repo: {
    readonly repoId: number;
    readonly tenantId: number;
    readonly name: string;
  };
  /** The hook's run (push_hook_runs.seq) the answer is recorded on. */
  readonly run: number;
  /** The hook's name: its file's, then its own (`triage/unanswered`). */
  readonly hook: string;
  /** Whoever landed its file, who answers for it: they must be able to start the agent by hand. */
  readonly lander: InboundModStartPerson;
  /**
   * Who chose the agent, when the event named it (`start: {assignee}` or `{reviewer}`): whoever
   * assigned it or asked it to review. auth refuses an agent its own chain chose. Absent: the
   * matcher named it.
   */
  readonly picker?: InboundModStartPerson;
  /** An issue's number in `repo`, or none. */
  readonly goal: number | null;
  /** The hook's words (at most MOD_START_CHARS). */
  readonly message: string;
  /** What set it off, for the line githost writes above the message. */
  readonly cause: {
    readonly event: string;
    readonly subject: { readonly type: string; readonly id: string };
    readonly by: { readonly accountId: number; readonly login: string };
    /** It came by git: a commit's author line can name anyone, so it was brought, not written. */
    readonly brought: boolean;
    /** It was about a pull request from a fork. Absent: it wasn't. */
    readonly fork?: boolean;
  };
  /** The repository's clock when the hook ran. */
  readonly at: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
/** Who may have written something: an account, or one of githost's bots (a CI job), whose ids are below zero. */
const isAuthor = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v !== 0;
const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isNullableString = (v: unknown): v is string | null =>
  v === null || typeof v === "string";

function isKeptWork(v: unknown): v is InboundKeptWork {
  return (
    isRecord(v) &&
    typeof v["repo"] === "string" &&
    (v["repository"] === undefined || isNullableString(v["repository"])) &&
    isNullableString(v["ref"]) &&
    isNullableString(v["sha"]) &&
    (v["result"] === null ||
      v["result"] === "nothing" ||
      v["result"] === "skipped" ||
      v["result"] === "failed") &&
    isStrings(v["notes"]) &&
    (v["download"] === undefined ||
      leftDownloadOf(v["download"]) !== undefined) &&
    (v["leftOut"] === undefined ||
      leftOutCountOf(v["leftOut"]) !== undefined) &&
    (v["again"] === undefined || v["again"] === true)
  );
}

/** Is `v` one thing a wake names: something written, an assignment or review request, or a message? */
function isWakeFrom(v: unknown): v is InboundWakeFrom {
  if (!isRecord(v) || !isAuthor(v["by"])) return false;
  if (v["what"] === "message")
    return (
      typeof v["id"] === "string" &&
      v["id"] !== "" &&
      v["id"].length <= MESSAGE_ID_MAX
    );
  if (!isId(v["repoId"]) || !isId(v["number"])) return false;
  return (
    ON_WHATS.some((w) => w === v["what"]) ||
    (isId(v["id"]) && WROTE_WHATS.some((w) => w === v["what"]))
  );
}

/** Is `v` the other things a wake names (`also`)? */
const isWakeAlso = (v: unknown): v is readonly InboundWakeFrom[] =>
  Array.isArray(v) && v.length <= WAKE_ALSO && v.every(isWakeFrom);

/** Is `v` what someone addressed to an agent, as a wake names it? */
function isWakeAsked(v: unknown): v is InboundWakeAsked {
  return isRecord(v) && isId(v["by"]) && isTime(v["at"]);
}

/** Is `v` what others wrote, as a wake says it (`wrote`)? */
const isWakeWrote = (v: unknown): v is readonly InboundWakeWrote[] =>
  Array.isArray(v) &&
  v.length <= WAKE_WROTE &&
  v.every(
    (w) =>
      isRecord(w) &&
      isAuthor(w["by"]) &&
      isTime(w["at"]) &&
      (w["answers"] === undefined || typeof w["answers"] === "string") &&
      (w["covers"] === undefined || w["covers"] === 0 || isTime(w["covers"])) &&
      (w["closed"] === undefined || w["closed"] === true) &&
      (w["named"] === undefined || w["named"] === true) &&
      (w["on"] === null ||
        (isRecord(w["on"]) &&
          isId(w["on"]["repoId"]) &&
          isId(w["on"]["number"]))),
  );

/** Is `v` a message auth's `githost-wake` consumer accepts? Fields it doesn't name are let by. */
function isWakeQueueMessage(v: unknown): v is InboundWakeQueueMessage {
  if (!isRecord(v) || !isId(v["agentId"]) || !isTime(v["at"])) return false;
  if (v["kind"] === "took")
    return v["window"] === undefined || v["window"] === true;
  if (v["kind"] === "pull")
    return (
      (v["what"] === "merged" ||
        v["what"] === "landed" ||
        v["what"] === "changes") &&
      isId(v["by"]) &&
      isId(v["repoId"]) &&
      isId(v["number"]) &&
      typeof v["repo"] === "string" &&
      /^[^/\s]+\/[^/\s]+$/.test(v["repo"])
    );
  if (v["kind"] === "cover")
    return v["wrote"] === undefined || isWakeWrote(v["wrote"]);
  if (v["kind"] === "gone" || v["kind"] === "gave-up") return true;
  return (
    v["kind"] === "wake" &&
    Array.isArray(v["authors"]) &&
    v["authors"].length <= WAKE_AUTHORS &&
    v["authors"].every(isAuthor) &&
    (v["from"] === undefined || isWakeFrom(v["from"])) &&
    (v["also"] === undefined || isWakeAlso(v["also"])) &&
    (v["count"] === undefined || isId(v["count"])) &&
    (v["asked"] === undefined || isWakeAsked(v["asked"])) &&
    (v["wrote"] === undefined || isWakeWrote(v["wrote"])) &&
    (v["newest"] === undefined || isTime(v["newest"])) &&
    (v["again"] === undefined || isTime(v["again"])) &&
    isStrings(v["reasons"])
  );
}

/**
 * A person left an organization (removed, or left themselves): the credentials they made for its
 * agents end. `at` is the Tenant's clock at the removal; a rejoin after it
 * doesn't bring them back.
 */
interface InboundMemberLeftMessage {
  readonly kind: "member-left";
  readonly orgId: number;
  readonly memberId: number;
  readonly at: number;
  /** Set by `githost-dead` (repo), which puts one back on its queue when every try failed. */
  readonly again?: true | undefined;
}

/**
 * An owner of an organization became a member of it: the credentials they made for its agents end,
 * but for agents they head. `at` is the Tenant's clock at the change; being made an owner again after
 * it doesn't bring them back.
 */
interface InboundOwnerDemotedMessage {
  readonly kind: "owner-demoted";
  readonly orgId: number;
  readonly memberId: number;
  readonly at: number;
  /** Set by `githost-dead` (repo), which puts one back on its queue when every try failed. */
  readonly again?: true | undefined;
}

/**
 * Whether a person may still use codespaces on a repository may have changed: their Account asks the
 * rule again for this one (GET /codespaces/use). It says nothing of the answer, so order doesn't matter.
 */
interface InboundCodespaceLookMessage {
  readonly kind: "codespace-look";
  readonly accountId: number;
  readonly codespaceId: string;
  /** Set by `githost-dead` (repo), which puts one back on its queue when every try failed. */
  readonly again?: true | undefined;
}

const isAgain = (v: unknown): v is true | undefined =>
  v === undefined || v === true;

const CODESPACE_ID = /^[0-9a-z-]{1,40}$/;

/** Is `v` a message auth's `githost-member-left` consumer accepts? */
function isMemberLeftMessage(
  v: unknown,
): v is
  | InboundMemberLeftMessage
  | InboundOwnerDemotedMessage
  | InboundCodespaceLookMessage {
  if (isRecord(v) && v["kind"] === "codespace-look")
    return (
      isId(v["accountId"]) &&
      typeof v["codespaceId"] === "string" &&
      CODESPACE_ID.test(v["codespaceId"]) &&
      isAgain(v["again"])
    );
  return (
    isRecord(v) &&
    (v["kind"] === "member-left" || v["kind"] === "owner-demoted") &&
    isId(v["orgId"]) &&
    isId(v["memberId"]) &&
    isTime(v["at"]) &&
    isAgain(v["again"])
  );
}

/** A share of the month's machine time, in micro-dollars: an agent's, a person's own codespace's, or a workflow's. */
type InboundUsageBy = { readonly micros: number } & (
  | { readonly id: number }
  | { readonly codespace: string }
  /** Its file, and its repository's name; null once the account doesn't have it. */
  | { readonly workflow: string; readonly repo: string | null }
);

const isUsageBy = (v: unknown): v is InboundUsageBy =>
  isRecord(v) &&
  (typeof v["workflow"] === "string"
    ? v["repo"] === null || typeof v["repo"] === "string"
    : v["codespace"] === undefined
      ? isId(v["id"])
      : typeof v["codespace"] === "string") &&
  typeof v["micros"] === "number" &&
  Number.isSafeInteger(v["micros"]) &&
  v["micros"] >= 0;

/**
 * A payer crossed `level` percent of its plan's `metric` in `period` ("YYYY-MM"), and its Account tells
 * its people; or, at level 0, what they were last told of `metric` is no longer true (storage was freed,
 * a limit was raised or lifted), and what they were told is settled. The Tenant sends CI's and machine
 * time's once per period and level for each limit, storage's once per crossing. Machine time's limit is
 * the operator's or the account's own, not a plan's, and its notice names who used the most. The latest
 * by `at` stands, and a resend is the same notice.
 */
interface InboundUsageNoticeMessage {
  readonly kind: "usage-notice";
  readonly tenantId: number;
  readonly metric: InboundUsageMetric;
  readonly period: string;
  readonly level: 0 | 80 | 100;
  /** In the metric's unit (CI: minutes; storage: bytes; machine: micro-dollars). */
  readonly used: number;
  /** As `used` is; null, only at level 0: there's no limit now. It may be 0 at level 0, and where a
   * workflow's run was refused at a machine limit of $0. */
  readonly included: number | null;
  /** machine: the agents, codespaces and workflows that used the most, most first, at most USAGE_AGENTS. */
  readonly agents?: readonly InboundUsageBy[] | undefined;
  /** The plan's label, as the payer's limits carry it. */
  readonly plan: string;
  readonly at: number;
}

/** Is `v` a message auth's `githost-usage-notice` consumer accepts? */
function isUsageNoticeMessage(v: unknown): v is InboundUsageNoticeMessage {
  return (
    isRecord(v) &&
    v["kind"] === "usage-notice" &&
    isId(v["tenantId"]) &&
    USAGE_METRICS.some((m) => m === v["metric"]) &&
    typeof v["period"] === "string" &&
    /^[0-9]{4}-[0-9]{2}$/.test(v["period"]) &&
    (v["level"] === 0 || v["level"] === 80 || v["level"] === 100) &&
    typeof v["used"] === "number" &&
    Number.isSafeInteger(v["used"]) &&
    v["used"] >= 0 &&
    ((v["included"] === null && v["level"] === 0) ||
      (typeof v["included"] === "number" &&
        Number.isSafeInteger(v["included"]) &&
        v["included"] >=
          (v["level"] === 0 || (v["level"] === 100 && v["metric"] === "machine")
            ? 0
            : 1))) &&
    (v["agents"] === undefined ||
      (Array.isArray(v["agents"]) &&
        v["agents"].length <= USAGE_AGENTS &&
        v["agents"].every(isUsageBy))) &&
    typeof v["plan"] === "string" &&
    v["plan"].length <= 100 &&
    isTime(v["at"])
  );
}

const isPerson = (v: unknown): v is InboundModStartPerson =>
  isRecord(v) &&
  isId(v["id"]) &&
  (v["kind"] === "user" || v["kind"] === "agent") &&
  typeof v["login"] === "string";

/** Is `v` a message auth's `githost-mod-start` consumer accepts? */
function isModStartMessage(v: unknown): v is InboundModStartMessage {
  if (!isRecord(v) || v["kind"] !== "mod-start") return false;
  const { repo, cause } = v;
  if (!isRecord(repo) || !isRecord(cause)) return false;
  const { subject, by } = cause;
  return (
    typeof v["key"] === "string" &&
    v["key"].length <= 100 &&
    isId(v["agentId"]) &&
    isId(repo["repoId"]) &&
    isId(repo["tenantId"]) &&
    typeof repo["name"] === "string" &&
    isId(v["run"]) &&
    typeof v["hook"] === "string" &&
    v["hook"].length <= 200 &&
    isPerson(v["lander"]) &&
    (v["goal"] === null || isId(v["goal"])) &&
    typeof v["message"] === "string" &&
    v["message"].length <= MOD_START_CHARS &&
    typeof cause["event"] === "string" &&
    isRecord(subject) &&
    typeof subject["type"] === "string" &&
    typeof subject["id"] === "string" &&
    isRecord(by) &&
    isId(by["accountId"]) &&
    typeof by["login"] === "string" &&
    typeof cause["brought"] === "boolean" &&
    (cause["fork"] === undefined || typeof cause["fork"] === "boolean") &&
    (v["picker"] === undefined || isPerson(v["picker"])) &&
    isTime(v["at"])
  );
}

/**
 * A start that waited for somewhere to run (githost#870), sent again by auth itself: the account it waited at, which
 * is the agent's owner as it was asked for. Absent the first time.
 */
interface InboundWaited {
  readonly ownerId: number;
}

const isWaited = (v: unknown): boolean =>
  v === undefined || (isRecord(v) && isId(v["ownerId"]));

/**
 * Someone assigned an issue or a pull request to an agent (program#393 journey 4: assigning is
 * handing over), and the repository checked what it can alone: the assigner was a writer here acting
 * as themselves, and the assignee is an agent that isn't the assigner. auth starts the agent at its
 * Account as the assigner, as a start by hand would be checked, with the issue as its goal: an agent
 * already running or asleep is left as it is, since it hears the assignment anyway. A refusal reaches
 * the assigner's Notifications. Same queue as mod-start; answered once per `key`, to no one.
 *
 * Changing it: as InboundModStartMessage says, a changed shape is a new `kind`.
 */
interface InboundAssignStartMessage {
  readonly kind: "assign-start";
  /** `a<repoId>.<seq>`, the assignment's event: the same start however often it's sent. */
  readonly key: string;
  readonly agentId: number;
  /** Where the issue is; `name` is owner/name. */
  readonly repo: {
    readonly repoId: number;
    readonly tenantId: number;
    readonly name: string;
  };
  /** The issue's or pull request's number: the goal. */
  readonly issue: number;
  /** It's a pull request. */
  readonly pull: boolean;
  /** Who assigned it: the start goes as them. */
  readonly by: InboundModStartPerson;
  /** Their owner, when they're an agent; null for a person. */
  readonly byOwner: number | null;
  /** The repository's clock when it was assigned. */
  readonly at: number;
  readonly waited?: InboundWaited | undefined;
}

/** Is `v` an assign-start auth's `githost-mod-start` consumer accepts? */
function isAssignStartMessage(v: unknown): v is InboundAssignStartMessage {
  if (!isRecord(v) || v["kind"] !== "assign-start") return false;
  const { repo } = v;
  return (
    typeof v["key"] === "string" &&
    v["key"].length <= 100 &&
    isId(v["agentId"]) &&
    isRecord(repo) &&
    isId(repo["repoId"]) &&
    isId(repo["tenantId"]) &&
    typeof repo["name"] === "string" &&
    repo["name"].length <= 200 &&
    isId(v["issue"]) &&
    typeof v["pull"] === "boolean" &&
    isPerson(v["by"]) &&
    (v["byOwner"] === null || isId(v["byOwner"])) &&
    isTime(v["at"]) &&
    isWaited(v["waited"])
  );
}

/**
 * Someone wrote to an agent that has never called its Inbox (githost#813), on a credential that could start one
 * by hand. auth starts it as them if nothing shows that it has ever been at work, here or anywhere else, and
 * they could have pressed Start. The words stay in its Inbox, where its session reads them. Same queue as
 * mod-start; answered once per `key`, to no one.
 *
 * Changing it: as InboundModStartMessage says, a changed shape is a new `kind`.
 */
interface InboundMessageStartMessage {
  readonly kind: "message-start";
  /** `m<message id>`: the same start however often it's sent. */
  readonly key: string;
  readonly agentId: number;
  /** The message, as its Inbox knows it. */
  readonly message: string;
  /** Who wrote it: the start goes as them. */
  readonly by: InboundModStartPerson;
  /** Their owner, when they're an agent; null for a person. */
  readonly byOwner: number | null;
  /** The Inbox's clock when it was written. */
  readonly at: number;
  readonly waited?: InboundWaited | undefined;
}

/** Is `v` a message-start auth's `githost-mod-start` consumer accepts? */
function isMessageStartMessage(v: unknown): v is InboundMessageStartMessage {
  return (
    isRecord(v) &&
    v["kind"] === "message-start" &&
    typeof v["key"] === "string" &&
    v["key"].length <= 100 &&
    isId(v["agentId"]) &&
    typeof v["message"] === "string" &&
    v["message"].length <= 64 &&
    isPerson(v["by"]) &&
    (v["byOwner"] === null || isId(v["byOwner"])) &&
    isTime(v["at"]) &&
    isWaited(v["waited"])
  );
}

/**
 * Somebody pressed Start on an agent while there was nowhere for it to run, and there may be now (githost#870).
 * Only auth sends it, to itself: what the start asked stays with the agent, which has at most one waiting. Same
 * queue as mod-start; answered to no one.
 */
interface InboundAskedStartMessage {
  readonly kind: "asked-start";
  readonly key: typeof ASKED_KEY;
  readonly agentId: number;
  /** Who pressed Start: the start goes as them. */
  readonly by: InboundModStartPerson;
  /** The issue or pull request it was given as its goal, for its owner's pages to name; null without one. */
  readonly on: { readonly repo: string; readonly number: number } | null;
  /** When they did. */
  readonly at: number;
  readonly waited?: InboundWaited | undefined;
}

/** An agent's one start by hand that waits: pressed again, the newer takes the older's place. */
const ASKED_KEY = "asked";

/** Is `v` an asked-start auth's `githost-mod-start` consumer accepts? */
function isAskedStartMessage(v: unknown): v is InboundAskedStartMessage {
  if (!isRecord(v)) return false;
  const { on } = v;
  return (
    v["kind"] === "asked-start" &&
    (on === null ||
      (isRecord(on) &&
        typeof on["repo"] === "string" &&
        on["repo"].length <= 200 &&
        isId(on["number"]))) &&
    v["key"] === ASKED_KEY &&
    isId(v["agentId"]) &&
    isPerson(v["by"]) &&
    isTime(v["at"]) &&
    isWaited(v["waited"])
  );
}

const isBytes = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Is `v` a runner's disk message, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerDiskMessage(v: unknown): v is InboundRunnerDiskMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/disk" &&
    DISK_SAYS.some((says) => says === v["says"]) &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    isBytes(v["free"]) &&
    isBytes(v["total"]) &&
    v["total"] > 0 &&
    isBytes(v["at"])
  );
}

/** Is `v` a machine's transition, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerMachineMessage(v: unknown): v is InboundRunnerMachineMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/machine" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    isMachineState(v["state"]) &&
    (v["idleMinutes"] === null || isIdleMinutes(v["idleMinutes"])) &&
    isBytes(v["at"])
  );
}

/** Is `v` a codespace's change, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerCodespaceMessage(
  v: unknown,
): v is InboundRunnerCodespaceMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/codespace" &&
    isId(v["ownerId"]) &&
    typeof v["runner"] === "string" &&
    isMachineState(v["state"]) &&
    (v["why"] === null || typeof v["why"] === "string") &&
    typeof v["limited"] === "boolean" &&
    (v["signedIn"] === null || typeof v["signedIn"] === "boolean") &&
    (v["setup"] === null || machineSetupOf(v["setup"]) !== undefined) &&
    (v["unpushed"] === undefined ||
      v["unpushed"] === null ||
      machineUnpushedOf(v["unpushed"]) !== undefined) &&
    (v["folders"] === undefined ||
      agentFoldersOf(v["folders"]) !== undefined) &&
    (v["crash"] === undefined || machineCrashOf(v["crash"]) !== undefined) &&
    isRecord(v["standing"]) &&
    typeof v["standing"]["on"] === "boolean" &&
    isBytes(v["standing"]["choice"]) &&
    isBytes(v["at"])
  );
}

/** Is `v` a computer's socket opening or closing, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerLinkMessage(v: unknown): v is InboundRunnerLinkMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/link" &&
    isId(v["ownerId"]) &&
    typeof v["runner"] === "string" &&
    typeof v["online"] === "boolean" &&
    isBytes(v["at"]) &&
    (v["stopped"] === undefined || isRunnerLinkStopped(v["stopped"]))
  );
}

function isRunnerLinkStopped(v: unknown): v is RunnerLinkStopped {
  if (!isRecord(v)) return false;
  const agents = v["agents"];
  return (
    isBytes(v["leftAt"]) &&
    isBytes(v["count"]) &&
    Array.isArray(agents) &&
    agents.length <= 10 &&
    agents.every((a) => isId(a))
  );
}

/** Is `v` what a computer says of itself, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerSaidMessage(v: unknown): v is InboundRunnerSaidMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/said" &&
    isId(v["ownerId"]) &&
    typeof v["runner"] === "string" &&
    (v["claudeSignedIn"] === null ||
      typeof v["claudeSignedIn"] === "boolean") &&
    Array.isArray(v["conditions"]) &&
    v["conditions"].every((c) => typeof c === "string") &&
    (v["cannotStart"] === null || cannotStartOf(v["cannotStart"]) !== null) &&
    isId(v["capacity"]) &&
    isBytes(v["taken"]) &&
    (v["version"] === undefined || isVersion(v["version"])) &&
    isBytes(v["at"])
  );
}

/** Is `v` a computer's being back, to an agent it stopped, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerBackMessage(v: unknown): v is InboundRunnerBackMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/back" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    isId(v["ownerId"]) &&
    typeof v["name"] === "string" &&
    isBytes(v["leftAt"]) &&
    isBytes(v["at"])
  );
}

/** Whom a Stop holds, from JSON; undefined for anything else. */
function codespaceHeldByOf(v: unknown): InboundCodespaceHeldBy | undefined {
  if (!isRecord(v) || !isBytes(v["count"])) return undefined;
  const names: unknown = v["names"];
  if (
    !Array.isArray(names) ||
    names.length > HELD_NAMES ||
    !names.every((n) => typeof n === "string")
  )
    return undefined;
  return { count: v["count"], names };
}

/** Is `v` whether a codespace's disk can be saved, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerCodespaceUnsavedMessage(
  v: unknown,
): v is InboundRunnerCodespaceUnsavedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/codespace-unsaved" &&
    isId(v["ownerId"]) &&
    typeof v["runner"] === "string" &&
    (v["unsaved"] === null || machineUnsavedOf(v["unsaved"]) !== undefined) &&
    isBytes(v["at"])
  );
}

/** Is `v` whom a codespace's Stop holds, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerCodespaceHeldMessage(
  v: unknown,
): v is InboundRunnerCodespaceHeldMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/codespace-held" &&
    isId(v["ownerId"]) &&
    typeof v["runner"] === "string" &&
    codespaceHeldByOf(v["held"]) !== undefined &&
    isBytes(v["at"])
  );
}

/** Is `v` a saved Claude secret, told to an agent that waits, which auth's `githost-session-moved` consumer accepts too? */
function isClaudeSavedMessage(v: unknown): v is InboundClaudeSavedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "claude/saved" &&
    isId(v["agentId"]) &&
    isRecord(v["by"]) &&
    isId(v["by"]["id"]) &&
    typeof v["by"]["login"] === "string" &&
    isBytes(v["at"])
  );
}

/** Is `v` word that an agent's Claude limit may have lifted, which auth's `githost-session-moved` consumer accepts too? */
function isLimitPassedMessage(v: unknown): v is InboundLimitPassedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "limit/passed" &&
    isId(v["agentId"]) &&
    isTime(v["until"]) &&
    isTime(v["at"])
  );
}

/** Is `v` a key given to an agent, which auth's `githost-session-moved` consumer accepts too? */
function isKeyGivenMessage(v: unknown): v is InboundKeyGivenMessage {
  return (
    isRecord(v) &&
    v["kind"] === "key/given" &&
    isId(v["agentId"]) &&
    typeof v["key"] === "string" &&
    typeof v["name"] === "string" &&
    typeof v["asked"] === "boolean"
  );
}

/** Is `v` a no to an agent's ask for a key, which auth's `githost-session-moved` consumer accepts too? */
function isKeyDeclinedMessage(v: unknown): v is InboundKeyDeclinedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "key/declined" &&
    isId(v["agentId"]) &&
    typeof v["ask"] === "string" &&
    typeof v["name"] === "string" &&
    (v["by"] === null || typeof v["by"] === "string") &&
    (v["because"] === null || typeof v["because"] === "string")
  );
}

/** Is `v` what became of a key given to an agent at work, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerKeyMessage(v: unknown): v is InboundRunnerKeyMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/key" &&
    isId(v["agentId"]) &&
    typeof v["job"] === "string" &&
    typeof v["name"] === "string" &&
    typeof v["asked"] === "boolean" &&
    (v["notSet"] === null || keyNotSetOf(v["notSet"]) !== undefined) &&
    Array.isArray(v["hosts"]) &&
    v["hosts"].every((host) => typeof host === "string")
  );
}

/** Is `v` a repository's deletion or restore, told to an agent, which auth's `githost-session-moved` consumer accepts too? */
function isRepoStandsMessage(v: unknown): v is InboundRepoStandsMessage {
  return (
    isRecord(v) &&
    v["kind"] === "repo/stands" &&
    isId(v["agentId"]) &&
    (v["writes"] === undefined || v["writes"] === true) &&
    isRecord(v["repo"]) &&
    isId(v["repo"]["id"]) &&
    typeof v["repo"]["name"] === "string" &&
    typeof v["deleted"] === "boolean" &&
    isBytes(v["at"])
  );
}

/** Is `v` a held start's ask, or its end, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerHeldMessage(v: unknown): v is InboundRunnerHeldMessage {
  if (
    !isRecord(v) ||
    v["kind"] !== "runner/held" ||
    !isId(v["agentId"]) ||
    typeof v["runner"] !== "string"
  )
    return false;
  const ask = v["ask"];
  if (ask === null) return true;
  if (
    !isRecord(ask) ||
    !isId(ask["account"]) ||
    !isBytes(ask["at"]) ||
    (ask["lasts"] !== undefined && ask["lasts"] !== true)
  )
    return false;
  const runner = ask["runner"];
  const reason = ask["reason"];
  return (
    isRecord(runner) &&
    typeof runner["name"] === "string" &&
    typeof runner["displayName"] === "string" &&
    ((ask["on"] === "computer" &&
      (reason === "offline" ||
        reason === "full" ||
        cannotStartOf(reason) !== null)) ||
      (ask["on"] === "codespace" &&
        (reason === "runner" ||
          reason === "sign-in" ||
          reason === "limit" ||
          reason === "setup" ||
          reason === "stopped" ||
          isCodespaceShut(reason) ||
          reason === "full")))
  );
}

/** Is `v` a waiting start's question, whether it's still wanted, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerStandsMessage(v: unknown): v is InboundRunnerStandsMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/stands" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    typeof v["name"] === "string" &&
    typeof v["job"] === "string" &&
    typeof v["session"] === "string"
  );
}

/** Is `v` a remove job's answer, which auth's `githost-session-moved` consumer accepts too? */
function isRunnerRemovedMessage(v: unknown): v is InboundRunnerRemovedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "runner/removed" &&
    isId(v["agentId"]) &&
    typeof v["runner"] === "string" &&
    typeof v["job"] === "string" &&
    (v["by"] === null || isId(v["by"])) &&
    typeof v["path"] === "string" &&
    typeof v["ok"] === "boolean" &&
    (v["bytes"] === null || isBytes(v["bytes"])) &&
    (v["saved"] === null || typeof v["saved"] === "boolean") &&
    isNullableString(v["why"]) &&
    isBytes(v["at"])
  );
}

/** The longest incident key a move carries. */
const INCIDENT_MAX = 200;

/** Is `v` a message auth's `githost-session-moved` consumer accepts? */
function isSessionMovedMessage(v: unknown): v is InboundSessionMovedMessage {
  return (
    isRecord(v) &&
    v["kind"] === "session/moved" &&
    isId(v["agentId"]) &&
    typeof v["session"] === "string" &&
    typeof v["runner"] === "string" &&
    typeof v["seq"] === "number" &&
    Number.isSafeInteger(v["seq"]) &&
    v["seq"] > 0 &&
    SESSION_STATES.some((s) => s === v["state"]) &&
    isNullableString(v["why"]) &&
    isNullableString(v["nativeId"]) &&
    isNullableString(v["workdir"]) &&
    (v["kept"] === null ||
      (Array.isArray(v["kept"]) && v["kept"].every(isKeptWork))) &&
    (v["until"] === null ||
      (typeof v["until"] === "number" && Number.isSafeInteger(v["until"]))) &&
    isNullableString(v["remoteControlUrl"]) &&
    (v["remoteControlLink"] === null ||
      remoteControlLinkOf(v["remoteControlLink"]) !== undefined) &&
    (v["asking"] === null || sessionAskingOf(v["asking"]) !== undefined) &&
    (v["setup"] === undefined || sessionSetupOf(v["setup"]) !== undefined) &&
    (v["failedTurn"] === undefined ||
      sessionFailedTurnOf(v["failedTurn"]) !== undefined) &&
    (v["ran"] === null || ranOnOf(v["ran"]) !== undefined) &&
    (v["incident"] === undefined ||
      (typeof v["incident"] === "string" &&
        v["incident"] !== "" &&
        v["incident"].length <= INCIDENT_MAX)) &&
    (v["cause"] === undefined ||
      (typeof v["cause"] === "string" && v["cause"].length <= MAX_CAUSE)) &&
    (v["cut"] === undefined ||
      (typeof v["cut"] === "string" &&
        v["cut"] !== "" &&
        v["cut"].length <= INCIDENT_MAX)) &&
    (v["by"] === undefined || isId(v["by"])) &&
    (v["work"] === undefined ||
      (typeof v["work"] === "string" && v["work"].length <= MAX_CAUSE)) &&
    (v["deleted"] === undefined || deletedWithOf(v["deleted"]) !== undefined)
  );
}

/**
 * githost tokens a push held, refused by their form alone (the engine's leaked.rs), for `accountId`'s
 * Account to end: hashes only (SHA-256 hex of each token's text), never a token, and `where` in words
 * its holder may read (the repository's name only when public or the holder pushed it). Ending one
 * twice ends it once, so a resend is harmless.
 */
interface InboundCredentialLeakedMessage {
  readonly kind: "credential-leaked";
  readonly accountId: number;
  readonly hashes: readonly string[];
  readonly where: string;
  /** Whether the write that held them wasn't stopped, so they may be there to read; not said is yes. */
  readonly kept?: boolean;
  /** Set by `githost-dead` (repo), which puts one back on its queue when every try failed. */
  readonly again?: true | undefined;
}

/** Is `v` a message auth's `githost-credential-leaked` consumer accepts? */
function isCredentialLeakedMessage(
  v: unknown,
): v is InboundCredentialLeakedMessage {
  if (!isRecord(v)) return false;
  const hashes = v["hashes"];
  const where = v["where"];
  const kept = v["kept"];
  return (
    v["kind"] === "credential-leaked" &&
    isId(v["accountId"]) &&
    Array.isArray(hashes) &&
    hashes.length > 0 &&
    hashes.length <= LEAKED_HASHES &&
    hashes.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) &&
    typeof where === "string" &&
    where.length > 0 &&
    where.length <= LEAKED_WHERE &&
    (kept === undefined || typeof kept === "boolean") &&
    isAgain(v["again"])
  );
}

export type {
  InboundCredentialLeakedMessage as CredentialLeakedMessage,
  InboundWakeAsked as WakeAsked,
  InboundWakeFrom as WakeFrom,
  InboundWakeWrote as WakeWrote,
  InboundWakeMessage as WakeMessage,
  InboundGoneMessage as GoneMessage,
  InboundTookMessage as TookMessage,
  InboundPullMessage as PullMessage,
  InboundCoverMessage as CoverMessage,
  InboundWakeQueueMessage as WakeQueueMessage,
  InboundSessionState as SessionState,
  InboundKeptWork as KeptWork,
  InboundLeftDownload as LeftDownload,
  InboundRetiredWork as RetiredWork,
  InboundRunnerDiskMessage as RunnerDiskMessage,
  InboundRunnerMachineMessage as RunnerMachineMessage,
  InboundRunnerCodespaceMessage as RunnerCodespaceMessage,
  InboundRunnerCodespaceHeldMessage as RunnerCodespaceHeldMessage,
  InboundRunnerCodespaceUnsavedMessage as RunnerCodespaceUnsavedMessage,
  InboundCodespaceHeldBy as CodespaceHeldBy,
  InboundRunnerLinkMessage as RunnerLinkMessage,
  RunnerLinkStopped,
  InboundRunnerSaidMessage as RunnerSaidMessage,
  InboundRunnerBackMessage as RunnerBackMessage,
  InboundClaudeSavedMessage as ClaudeSavedMessage,
  InboundLimitPassedMessage as LimitPassedMessage,
  InboundRepoStandsMessage as RepoStandsMessage,
  InboundKeyGivenMessage as KeyGivenMessage,
  InboundKeyDeclinedMessage as KeyDeclinedMessage,
  InboundKeyNotSet as KeyNotSet,
  InboundRunnerKeyMessage as RunnerKeyMessage,
  InboundRunnerHeldMessage as RunnerHeldMessage,
  InboundRunnerHeldAsk as RunnerHeldAsk,
  InboundRunnerStandsMessage as RunnerStandsMessage,
  InboundRunnerRemovedMessage as RunnerRemovedMessage,
  InboundSessionMovedMessage as SessionMovedMessage,
  InboundCodespaceLookMessage as CodespaceLookMessage,
  InboundMemberLeftMessage as MemberLeftMessage,
  InboundOwnerDemotedMessage as OwnerDemotedMessage,
  InboundUsageBy as UsageBy,
  InboundUsageMetric as UsageMetric,
  InboundUsageNoticeMessage as UsageNoticeMessage,
  InboundModStartMessage as ModStartMessage,
  InboundModStartPerson as ModStartPerson,
  InboundAssignStartMessage as AssignStartMessage,
  InboundMessageStartMessage as MessageStartMessage,
  InboundAskedStartMessage as AskedStartMessage,
};
/**
 * The id of what githost tells whoever set an agent's goal about it, sent at `at`: it says it's done, it stopped
 * short. Auth sends it, and the Inbox reads it once they call the goal (githost#895), so its order is its age.
 */
export const goalMessageId = (agent: number, at: number): string =>
  `goal-${String(agent)}-${String(at).padStart(15, "0")}`;

const OVER = "over-";

/** The id of what githost tells an agent of another it wrote to, which stopped at `at` (githost#1198). */
export const overMessageId = (agent: number, at: number): string =>
  `${OVER}${String(agent)}-${String(at).padStart(15, "0")}`;

/** Whether a message is such a one: githost's own word to that agent alone, so it's no question, and nobody's who stands in for it. */
export const isOverMessage = (id: string | undefined): boolean =>
  id?.startsWith(OVER) === true;

/** Whether githost itself wrote a message to an agent of another's work: its goal, or that it stopped. */
export const isOwnNews = (id: string | undefined): boolean =>
  isOverMessage(id) || id?.startsWith("goal-") === true;

const SAYS_DONE = " says its goal is done: ";

/** How such a message opens where the agent says its goal is done: who, and the goal in the words it was set in. */
export const goalSaidDone = (login: string, sentence: string): string =>
  login + SAYS_DONE + sentence;

/** The goal such a message is about; null for any other. */
export function goalInMessage(text: string): string | null {
  const [opens = ""] = text.split("\n\n");
  const at = opens.indexOf(SAYS_DONE);
  return at < 0 ? null : opens.slice(at + SAYS_DONE.length);
}

export {
  ASKED_KEY,
  isAskedStartMessage,
  HELD_NAMES,
  NOT_RENEWED,
  LEFT_NAME,
  NO_REPOSITORY,
  leftDownloadOf,
  leftMissingOf,
  leftOutCountOf,
  isUnsaved,
  leftOutOf,
  WHOLE_FOLDER,
  WAKE_QUEUE,
  SESSION_MOVED_QUEUE,
  MEMBER_LEFT_QUEUE,
  USAGE_NOTICE_QUEUE,
  MOD_START_QUEUE,
  CREDENTIAL_LEAKED_QUEUE,
  LEAKED_HASHES,
  LEAKED_WHERE,
  isCredentialLeakedMessage,
  MOD_START_CHARS,
  USAGE_AGENTS,
  USAGE_METRICS,
  WAKE_AUTHORS,
  WAKE_ALSO,
  WAKE_WROTE,
  SESSION_STATES,
  isAuthor,
  isWakeAsked,
  isWakeFrom,
  isWakeAlso,
  answersIn,
  isWakeWrote,
  isWakeQueueMessage,
  isRunnerDiskMessage,
  isRunnerMachineMessage,
  isRunnerCodespaceMessage,
  isRunnerCodespaceHeldMessage,
  isRunnerCodespaceUnsavedMessage,
  codespaceHeldByOf,
  isRunnerLinkMessage,
  isRunnerSaidMessage,
  isRunnerBackMessage,
  isClaudeSavedMessage,
  isLimitPassedMessage,
  isKeyGivenMessage,
  isKeyDeclinedMessage,
  isRunnerKeyMessage,
  keyHostsOf,
  keyNotSetOf,
  isRepoStandsMessage,
  isRunnerHeldMessage,
  isRunnerStandsMessage,
  isRunnerRemovedMessage,
  isSessionMovedMessage,
  retiredWorkOf,
  isMemberLeftMessage,
  isUsageNoticeMessage,
  isModStartMessage,
  isAssignStartMessage,
  isMessageStartMessage,
};
