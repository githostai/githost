// The RunnerQueue Domain's contract:
// one per registered runner, holding the runner row, its jobs and their leases, its view of the
// sessions on it, the folders it last reported, and the outbox of session moves for Account.
//
// Two kinds of shape live here. What the runner itself speaks (Job, JobResult, Report,
// ReportAnswer, KeptWork) is snake_case, because githostd speaks it.
// githost's own side (the row, enqueue, the session view, the moves) is keyed by account ids.

import type { MachineSetup } from "@githost/lib/machine-setup";
import type { AgentImage } from "@githost/lib/agent-image";
import type { RanOn } from "@githost/lib/agent-model";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import type { RunnerVersions } from "@githost/lib/runner-versions";
import type { AgentSize } from "@githost/lib/agent-size";
import type { JobDevcontainer } from "@githost/lib/devcontainer";
import type { MachineState } from "@githost/lib/machine-state";
import type { DomainStub } from "@githost/lib/domain-fetch";

/** The address of a RunnerQueue: its runner's id. */
interface RunnerQueueRef {
  readonly runnerId: string;
}

/**
 * What a runner is: a computer somebody registered (`local`), a container githost starts for one
 * agent when a job waits (`container`; the wiki's What-we-learned-about-Cloudflare-Containers), or a
 * person's own codespace, which githost runs and any agent they put there works in (`codespace`).
 */
const RUNNER_KINDS = ["local", "container", "codespace"] as const;
type RunnerKind = (typeof RUNNER_KINDS)[number];

/** Whether githost runs the machine: it boots it, counts its minutes and hears of its end from the engine. */
const isCloud = (kind: RunnerKind): boolean => kind !== "local";

/** `PUT /codespace`: a person's own codespace as they have it now; with `start`, they want it up. */
interface CodespaceBody extends RunnerQueueRef {
  readonly ownerId: number;
  /** Its address, which its machine time is counted under. */
  readonly name: string;
  /** Most sessions it runs at once, as it's made; after that, its machine's own setting. */
  readonly capacity: number;
  /** What its next start is. */
  readonly size: AgentSize;
  readonly idleMinutes: number;
  readonly start: boolean;
  /** Whether it stands by for their agents, as their record of it has it: taken when it's the newer. */
  readonly standing: StandingBy;
  /** What they just pressed about that; left out, nothing. */
  readonly press?: boolean | undefined;
}

/** Whether a codespace is standing by for its person's agents, and the number of that choice, 0 as made. */
interface StandingBy {
  readonly on: boolean;
  readonly choice: number;
}

/**
 * Why a start waits in its codespace: Claude Code's sandbox can't start there, its person isn't signed in
 * to Claude there, or hasn't had it stand by. In that order, the most pressing first.
 */
type Wait = "sandbox" | "sign-in" | "not-standing-by";

/** Most sessions a runner runs at once. */
const MAX_CAPACITY = 64;

/** `POST /`: the runner as its owner registers it. The owner is the person or org on the row. */
interface RunnerQueueDef extends RunnerQueueRef {
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  readonly kind: RunnerKind;
  /** 1 to MAX_CAPACITY. */
  readonly capacity: number;
}

interface RunnerQueueVal extends RunnerQueueDef {
  /** The one agent a `container` runner runs; null for a registered computer and a codespace. */
  readonly agentId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly seenAt: number | null;
  /** When it last asked for work, ms; null if it never has. */
  readonly askedAt: number | null;
  readonly diskFree: number | null;
  /** Whether it can keep a budget, as it last reported; null until it has. */
  readonly budgets: boolean | null;
  /** A container's size, as the last start that chose one asked; null for the engine's default. */
  readonly size: AgentSize | null;
  /** A container's image, as the last start that chose one asked; null for the engine's default. */
  readonly image: AgentImage | null;
  /** A self-hosted runner's: when its socket last closed with none left, ms; null if it never has. */
  readonly leftAt: number | null;
  /** How it left then: githostd said it was shutting down, or the socket dropped or went silent. */
  readonly leftHow: LeftHow | null;
  /**
   * What stands on a self-hosted runner, as githostd last said it, a sentence each: a permission mode
   * it replaced, say, or a folder Claude Code doesn't trust. Empty when nothing does or it hasn't said.
   */
  readonly conditions: readonly string[];
  /** Its container's machine as its agent's Account was last told; null before any was. */
  readonly machineState: MachineState | null;
  /** The idle timeout told with it, in minutes: 0 never; null: githostd didn't say. */
  readonly machineIdleMinutes: number | null;
  /** A self-hosted runner's githost-runner version running, as githostd last reported it; null: not said. */
  readonly runnerVersion: string | null;
  /** The version installed at the path it was run as, which it goes on as between jobs; null: not said. */
  readonly runnerInstalledVersion: string | null;
  /** Claude Code's version on it; null: not said. */
  readonly claudeCodeVersion: string | null;
  /** Whether Claude Code is signed in on it, as githostd last said; null: not said. */
  readonly claudeSignedIn: boolean | null;
  /** What its owner's Account was last told it says of itself (said-actor.ts); null: nothing yet. */
  readonly saidTold: string | null;
}

/** Whether a computer can take a start now (`GET /placement`). */
interface Placement {
  /** Its socket is open, and heard from. */
  readonly online: boolean;
  /** How many more sessions it runs at once, less the starts already waiting for it. */
  readonly room: number;
}

/** How a self-hosted runner's socket closed: §8's `ShuttingDown`/`Shutdown`, or `Failed`. */
type LeftHow = "shutdown" | "failed";

function runnerQueueObjectName(ref: RunnerQueueRef): string {
  return "r" + ref.runnerId;
}

const JOB_KINDS = [
  "start",
  "wake",
  "fresh",
  "stop",
  "retire",
  "resume",
  "remove",
  /**
   * A person's visit to an asleep agent's machine (program#394, "Wake its machine"): the container up, its
   * folder restored and githostd's machine door served, with no Claude started. The session stays asleep.
   */
  "open",
] as const;
type JobKind = (typeof JOB_KINDS)[number];

/** A goal: an issue (a number in a repository), which may carry words too, or words alone. */
type Goal =
  | {
      readonly repo: string;
      readonly number: number;
      readonly text?: string | undefined;
    }
  | { readonly text: string };

/** The agent a job is for, as the runner needs it: its login names its folder, and name and email are its git identity. With a budget, it runs only where githost's plugin can keep it; with `remote_control`, under Remote Control. */
interface JobAgent {
  readonly login: string;
  readonly name: string;
  readonly email: string;
  readonly budget: boolean;
  /**
   * Its sessions run under Remote Control, as its owner (a person) chose: the runner starts them so the
   * owner can talk to them from the Claude app, on the owner's Claude login. Absent: they don't.
   */
  readonly remote_control?: true | undefined;
  /** The model its session runs on and its effort, in its harness's own words. Absent: the runner's own setting. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** The model its harness's own small calls go to, where its session's limit leaves out the usual one. */
  readonly small_model?: string | undefined;
}

/** One repository's work at a session's end, as the runner kept it (or couldn't). */
interface KeptWork {
  readonly repo: string;
  /** The repository on githost, `owner/name`: from the URL the runner pushed to. */
  readonly repository?: string | undefined;
  readonly ref?: string | undefined;
  readonly sha?: string | undefined;
  readonly result?: "nothing" | "skipped" | "failed" | undefined;
  readonly notes?: readonly string[] | undefined;
}

/**
 * What a role's program gives its agents beyond githost's own: `.githost/settings.json` (Claude Code
 * settings) and `.githost/mcp.json`'s `mcpServers`, read with its guide at the same commit. The
 * runner lays them under its own (crates/githostd/src/kit.rs). Never a secret: they're files in a
 * repository.
 */
interface JobKit {
  readonly settings?: { readonly [key: string]: unknown } | undefined;
  readonly mcpServers?: { readonly [name: string]: unknown } | undefined;
}

/** A kit's most bytes, as JSON: a program's settings and servers are a few lines each. */
const MAX_KIT = 32 * 1024;

/** A job as the runner takes it (the runner's wire). */
interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly agent: JobAgent;
  readonly session: string;
  readonly ends?: string | undefined;
  /** githost's own note on a renewal: the session it ends was asleep when it was asked for. */
  readonly ends_asleep?: true | undefined;
  readonly resumes?: string | undefined;
  readonly native_id?: string | undefined;
  readonly goal?: Goal | undefined;
  readonly message?: string | undefined;
  readonly repos?:
    | readonly { readonly url: string; readonly dir?: string | undefined }[]
    | undefined;
  /** Whose act queued it; none for a wake a delivery asked for. */
  readonly by?: string | undefined;
  /** A remove's: the folder to remove, relative to the agent's folder (`<root>/<login>`), inside it. */
  readonly path?: string | undefined;
  /** A remove's: the account of whoever asked, who hears its answer. */
  readonly by_id?: number | undefined;
  readonly transcripts?: false | undefined;
  /** A wake's: how its container stopped in the middle of its work, in words (boot/cut-ops.ts). */
  readonly cut?: string | undefined;
  /** A start's, renew's or resume's in a role whose program gives one. */
  readonly kit?: JobKit | undefined;
  /**
   * A start's, renew's or resume's whose goal's repository has a devcontainer.json (lib's
   * devcontainer.ts), read as it was asked: githostd applies it in the container, and keeps it with the
   * agent's folder for the wakes after.
   */
  readonly devcontainer?: JobDevcontainer | undefined;
  /**
   * A start's, renew's, resume's or wake's: the machine's idle timeout as githost sets it, in minutes
   * (jobs/idle-timeout.ts), set as the job is taken and never stored: 0, never shut down for idleness;
   * absent, githostd's own default. GitHub's codespace field.
   */
  readonly idle_timeout_minutes?: number | undefined;
  readonly lease_until: number;
}

/** What a job asks, before it is queued. */
type JobSpec = Omit<Job, "id" | "lease_until" | "idle_timeout_minutes">;

/** `POST /jobs`: a job, and the ids githost keys it by. The row's owner must be `ownerId`. */
interface EnqueueBody {
  readonly spec: JobSpec;
  readonly agentId: number;
  /** The agent's owner: checked against the runner row's owner. */
  readonly ownerId: number;
  /**
   * For a `container` runner, which nobody registers: what its queue is made from when this is its
   * first job. It's the agent's alone. Once the queue exists only its `size` and `image` are taken, and only from auth.
   */
  readonly container?: ContainerDef | undefined;
}

/** A `container` runner's own part of its row; the rest is the job's agent and owner. */
interface ContainerDef extends RunnerQueueRef {
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  /** The size its start asked for, kept from then on; absent keeps what it has. */
  readonly size?: AgentSize | undefined;
  /** The image its start asked for, kept from then on; absent keeps what it has. */
  readonly image?: AgentImage | undefined;
  /**
   * The least size its start needs (a devcontainer's hostRequirements): the size it has, or `size`, is
   * raised to it, and never lowered by it.
   */
  readonly sizeAtLeast?: AgentSize | undefined;
}

type EnqueueRefusal =
  | "revoked"
  | "wrong-owner"
  | "wrong-agent"
  | "jobs-full"
  | "sessions-full"
  | "busy"
  | "no-session"
  | "session-exists"
  | "ended"
  | "no-plugin";

/** 201 `{ jobId }`; a refusal is 409 with its type. */
interface EnqueueAnswer {
  readonly jobId: string;
  /** A codespace's: what holds the job, every reason that does; none, nothing does. */
  readonly waits?: readonly Wait[] | undefined;
  /** A codespace's, as it stands. */
  readonly standing?: StandingBy | undefined;
}

/** `POST /sessions/stop`: how many sessions it stopped, each now stopping (githost#245). */
interface StopSessionsAnswer {
  readonly stopped: number;
}

/** `POST /jobs/take`: the next job, leased, or null. No wait: the channel says when to take. */
/**
 * A codespace's own job, once its person's access to its repository ended (program#474, 1307): githostd
 * pushes whatever wasn't pushed, of its person's workspace and each agent's folder, to `ref` (the first
 * clone of a repository) or `<ref>-<folder>` (each after), with `token`, which pushes nothing else and lasts
 * half an hour; then answers POST /api/runner/keep/:id. It needs no sign-in and starts no agent. `token` is
 * kept in githostd's memory alone, never logged or handed to a terminal or an agent.
 */
interface KeepJob {
  readonly id: string;
  readonly kind: "keep";
  readonly ref: string;
  readonly token: string;
  readonly author: { readonly name: string; readonly email: string };
}

/** `PUT /codespace/keep`: auth's, for the codespace's person. */
type KeepBody = Omit<KeepJob, "kind">;

interface TakeAnswer {
  readonly job: Job | KeepJob | null;
  /** A codespace's, as it stands: a press on its page reaches a githostd that's waiting for work. */
  readonly standing_by?: StandingBy | undefined;
}

/** The runner's answer to a job (the runner's wire). */
interface JobResult {
  readonly ok: boolean;
  readonly native_id?: string | undefined;
  readonly workdir?: string | undefined;
  /** The session's Remote Control link (isRemoteControlUrl), when it runs under it and has one. */
  readonly remote_control_url?: string | undefined;
  readonly error?: string | undefined;
  readonly resumed?: boolean | undefined;
  readonly why?: string | undefined;
  readonly kept?: readonly KeptWork[] | undefined;
  readonly swept?:
    | readonly { readonly pid: number; readonly command: string }[]
    | undefined;
  readonly reclaimed?:
    | { readonly bytes: number; readonly path: string }
    | undefined;
  /** A remove's: whether its saved home was saved again without the folder; false says `why`. */
  readonly saved?: boolean | undefined;
  /**
   * In a container: why the agent's folder couldn't be saved before this was answered, so what's only
   * in it goes with the container.
   */
  readonly save_failed?: string | undefined;
  /**
   * A renewal's (`fresh`) old session, as its runner answered for it: ended there, or not on that
   * runner at all. Absent when the runner never said: no answer (a lease that lapsed, a boot given
   * up), or an answer that failed before it got that far. Only a runner that says it ended the old
   * session has renewed it; otherwise it may still run.
   */
  readonly ended?: RenewedOld | undefined;
}

/** What a renewal's runner did with the old session (JobResult.ended). */
type RenewedOld =
  | { readonly kind: "ended"; readonly kept?: readonly KeptWork[] | undefined }
  | { readonly kind: "not-here" };

const SESSION_STATES = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
] as const;
type SessionState = (typeof SESSION_STATES)[number];

/** A session as its runner's queue sees it. */
interface QueueSession {
  readonly id: string;
  readonly agentId: number;
  readonly state: SessionState;
  readonly nativeId: string | null;
  readonly since: number;
  readonly why: string | null;
}

interface StoredJob {
  readonly id: string;
  readonly kind: JobKind;
  readonly agentId: number;
  readonly session: string;
  readonly state: "queued" | "leased" | "done";
  readonly tries: number;
  readonly createdAt: number;
  readonly doneAt: number | null;
  readonly result: JobResult | null;
  readonly spec: JobSpec;
}

/** `POST /jobs/:id/ack`: the job as done. 404 if it isn't this runner's. */
interface AckAnswer {
  readonly job: StoredJob;
}

/** What cut a session's turn off, as its runner says: githost wakes it to carry on (cut-ops.ts). */
type CutCause =
  | "machine-stopped"
  | "harness-failed"
  /** Claude refused its turn for want of a sign-in. Only in a codespace, whose person signs in there again. */
  | "credential";

/** `PUT /sessions/:id/state`. */
interface StateBody {
  readonly state: "running" | "asleep";
  /** Asleep because its last turn failed for good, and how. Absent: it finished what it was doing. */
  readonly why?: string | undefined;
  /**
   * Asleep, with no why, because its turn met its owner's Claude limit: when that resets (ms, the
   * limit's resetsAt). The agent isn't woken before it, and is woken then.
   */
  readonly until?: number | undefined;
  /**
   * Asleep because its turn was cut off: its machine stopped in the middle of it (`machine-stopped`),
   * or Claude Code crashed in the middle of it (`harness-failed`). The queue has its Account wake it to
   * carry on, as it does a container's cut off, up to MAX_CUTS in a row (cut-ops.ts).
   */
  readonly cut?: CutCause | undefined;
  /** With `cut`: a turn ended since it was last started, so this cut begins a new row (cut-ops.ts). */
  readonly after_turn?: true | undefined;
}

/** `GET /sessions/:id/agent`: the agent whose session it is (ended ones too, while kept). */
interface SessionAgentAnswer {
  readonly agentId: number;
}

/** The runner's reconcile (the runner's wire). */
interface Report {
  readonly sessions: readonly {
    readonly session: string;
    readonly agent: string;
    readonly native_id?: string | undefined;
    /** Its Remote Control link (isRemoteControlUrl), once it has one: a link can come after the start's ack. */
    readonly remote_control_url?: string | undefined;
    /** Whether that link is live, since when and why not, once its terminal has said. */
    readonly remote_control_link?: RemoteControlLink | undefined;
    /** What its newest answer really ran on, once a turn has said. */
    readonly ran?: RanOn | undefined;
    readonly state: "running" | "asleep" | "ended";
    readonly why?: string | undefined;
  }[];
  readonly folders: readonly {
    readonly agent: string;
    readonly bytes: number;
  }[];
  readonly disk_free?: number | undefined;
  /** The filesystem's whole size, as githostd reads it; left out, the size's nominal disk. */
  readonly disk_total?: number | undefined;
  /** It has githost's plugin, which counts what an agent spends and stops it at its budget. */
  readonly budgets: boolean;
  /** What stands on it, a sentence each (RunnerQueueVal's `conditions`); left out, none. */
  readonly conditions?: readonly string[] | undefined;
  /**
   * What it runs (lib's runner-versions.ts), each field kept only when it's a version. Left out, as a
   * githostd older than it does, none is known.
   */
  readonly versions?: RunnerVersions | undefined;
  /**
   * A container's machine, as its githostd says: said with every report, and told on only when it
   * changes. Absent from a githostd older than it: it reports, so it's up.
   */
  readonly machine?:
    | {
        readonly state: "Starting" | "Available" | "ShuttingDown";
        /** The idle timeout it runs with: 0 never shuts for idleness. */
        readonly idle_timeout_minutes: number | null;
      }
    | undefined;
  /** Whether Claude Code is signed in there. Absent: githostd can't say. */
  readonly claude_signed_in?: boolean | undefined;
  /** A codespace's: how its setup stands. Absent: there's been no word of one. */
  readonly setup?: MachineSetup | undefined;
  /** A codespace's: why Claude Code's sandbox can't start there, in its own words. Absent: it runs. */
  readonly sandbox_refused?: string | undefined;
  /**
   * A codespace's: what its person chose in its terminal, which githost hasn't answered for yet, and the
   * number of the choice before it as githostd knew it.
   */
  readonly standing_by?:
    | { readonly on: boolean; readonly saw: number }
    | undefined;
  /**
   * How many sessions it runs at once, as its own config file says: a person's computer is sized there and
   * nowhere else. Absent, or out of range: it stays as it is.
   */
  readonly capacity?: number | undefined;
}

/**
 * `POST /ended`: the container is gone, from the engine alone. Apart from the report, which code in the
 * container can send: a `cut` starts the container again.
 */
interface EndedBody {
  /** Nobody asked it to end: how it did. What was running was cut off. */
  readonly cut?: string | undefined;
  /**
   * It exited with an error, or went silent, and nothing had asked it to stop: its machine is Failed,
   * and Shutdown otherwise. A `cut` doesn't say: githostd going idle is also an end nobody asked for.
   */
  readonly failed?: boolean | undefined;
  /**
   * When the container started and ended, in ms: its minutes, charged once to its owner's minutes
   * (CI's), keyed by its start. Absent from an engine that doesn't say: nothing is charged.
   */
  readonly ran?: Ran | undefined;
}

/**
 * A stretch of a container's run, in ms: it started at `start`, and this charges `from` to `to`.
 * Charged each hour while it runs (POST /ran) and the rest as it ends (POST /ended).
 */
interface Ran {
  readonly start: number;
  readonly from: number;
  readonly to: number;
}

/**
 * A Remote Control link as Claude Code prints it: `https://claude.ai/code/<id>`, the id letters,
 * digits, `_` and `-`. Anything else a runner says is dropped, never shown or followed.
 */
const REMOTE_CONTROL_URL = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,200}$/;

function isRemoteControlUrl(value: unknown): value is string {
  return typeof value === "string" && REMOTE_CONTROL_URL.test(value);
}

/** Most sessions and folders one report may carry (413 past it). */
const REPORT_MAX_SESSIONS = 200;
const REPORT_MAX_FOLDERS = 500;

interface ReportAnswer {
  readonly stop: readonly string[];
  readonly unknown: readonly string[];
  /** A codespace's, as it stands with this report's own choice taken or not. */
  readonly standing_by?: StandingBy | undefined;
}

/** An agent's folder on the runner, as it last reported it: its size, and when it said so (ms). */
interface Folder {
  readonly agent: string;
  readonly bytes: number;
  readonly at: number;
}

/** `GET /`: the runner, its live sessions, its folders and its newest jobs. */
interface ViewAnswer {
  readonly runner: RunnerQueueVal;
  readonly sessions: readonly QueueSession[];
  readonly folders: readonly Folder[];
  readonly jobs: readonly StoredJob[];
  /** Jobs queued or leased, not done: with none, and no session up, the runner has nothing to do. */
  readonly openJobs: number;
  /** A container's: when its owner's cloud machines reach the month's limit, ms, past or to come. */
  readonly limitedAt: number | null;
  /** Done jobs at or before this (ms) may be gone. */
  readonly jobsPrunedBefore: number | null;
  /** When the runner last asked for work (ms); null if it never has. */
  readonly askedAt: number | null;
  /** A self-hosted runner's: whether its socket is open now (link-ops.ts). A container's is false. */
  readonly online: boolean;
}

/** A frame on `GET /channel`'s WebSocket: there's something to take. */
/**
 * What the queue says down a socket. `ready`: api's take channel, which then takes over HTTP. `job`: a
 * self-hosted runner's own socket (`GET /socket`), the job itself, leased to it while it's connected.
 */
type ChannelFrame =
  | { readonly kind: "ready"; readonly queued: number }
  | { readonly kind: "job"; readonly job: Job };

/** What a client needs to call a RunnerQueue (backend-client): the namespace, and the caller's seal (the owner's, the runner's, or a service's for this call). */
interface RunnerQueueDomainAccess {
  /** The namespace binding, as far as the client uses it (env.RunnerQueueDomain satisfies it). */
  readonly RunnerQueueDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/**
 * Whether the runner is online, from its queue's view and its owner's row (auth's runner aspect). The
 * queue knows its socket; a githostd with none is online by the row, unless its last call was before
 * its socket closed.
 */
function isOnline(
  view: Pick<ViewAnswer, "online" | "runner">,
  row: { readonly online: boolean; readonly lastUsedAt: number | null },
): boolean {
  return (
    view.online ||
    (row.online && (row.lastUsedAt ?? 0) > (view.runner.leftAt ?? -1))
  );
}

export type {
  KeepBody,
  KeepJob,
  Placement,
  RunnerQueueDomainAccess as DomainAccess,
  RunnerQueueRef as Ref,
  RunnerQueueDef as Def,
  RunnerQueueVal as Val,
  CodespaceBody,
  StandingBy,
  Wait,
  RunnerKind,
  JobKind,
  Goal,
  JobAgent,
  JobKit,
  KeptWork,
  Job,
  JobSpec,
  ContainerDef,
  EnqueueBody,
  EnqueueRefusal,
  EnqueueAnswer,
  StopSessionsAnswer,
  TakeAnswer,
  JobResult,
  RenewedOld,
  SessionState,
  QueueSession,
  StoredJob,
  AckAnswer,
  CutCause,
  StateBody,
  SessionAgentAnswer,
  EndedBody,
  Ran,
  Folder,
  Report,
  ReportAnswer,
  ViewAnswer,
  ChannelFrame,
  LeftHow,
};
export {
  JOB_KINDS,
  MAX_CAPACITY,
  MAX_KIT,
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  RUNNER_KINDS,
  isCloud,
  SESSION_STATES,
  isOnline,
  isRemoteControlUrl,
  runnerQueueObjectName as objectName,
};
