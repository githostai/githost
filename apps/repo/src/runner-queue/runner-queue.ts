// The RunnerQueue Domain's contract:
// one per registered runner, holding the runner row, its jobs and their leases, its view of the
// sessions on it, the folders it last reported, and the outbox of session moves for Account.
//
// Two kinds of shape live here. What the runner itself speaks (Job, JobResult, Report,
// ReportAnswer, KeptWork) is snake_case, because githostd speaks it.
// githost's own side (the row, enqueue, the session view, the moves) is keyed by account ids.

import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import type { CodespaceShut } from "@githost/lib/codespace-shut";
import type * as Inbound from "@githost/lib/inbound";
import type { CannotStart } from "@githost/lib/cannot-start";
import type { DiskFolder } from "@githost/lib/disk-largest";
import type { MachineSetup } from "@githost/lib/machine-setup";
import type { AgentFolders } from "@githost/lib/agent-folders";
import type { MachineUnpushed } from "@githost/lib/machine-unpushed";
import type { AgentImage } from "@githost/lib/agent-image";
import type { RanOn } from "@githost/lib/agent-model";
import type { SessionAsking } from "@githost/lib/session-asking";
import type { SessionFailedTurn } from "@githost/lib/session-failed-turn";
import type { SessionSetup } from "@githost/lib/session-setup";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import type {
  RunnerUpdate,
  RunnerVersions,
} from "@githost/lib/runner-versions";
import type { AgentSize } from "@githost/lib/agent-size";
import type { JobDevcontainer, Stranger } from "@githost/lib/devcontainer";
import type { MachineState } from "@githost/lib/machine-state";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { Cause } from "@githost/lib/causes";
import type { DeletedWith } from "@githost/lib/codespace-deleted";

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

/** `gone`: nothing of it is left. `going`: its disk's end or a session's last word hasn't been taken yet. */
interface OrgRemovedAnswer {
  readonly answer: "gone" | "going" | "not-its";
}

/** `PUT /codespace`: a person's own codespace as they have it now; with `start`, they want it up. */
interface CodespaceBody extends RunnerQueueRef {
  readonly ownerId: number;
  /** Its address, which its machine time is counted under. */
  readonly name: string;
  /** The name its person gave it, which a start it holds says it waits in. */
  readonly displayName: string;
  /** Most sessions it runs at once, as it's made; after that, its machine's own setting. */
  readonly capacity: number;
  /** What its next start is. */
  readonly size: AgentSize;
  /** The image its devcontainer.json named when it was made; left out, the standard one. */
  readonly image?: AgentImage | undefined;
  readonly idleMinutes: number;
  readonly start: boolean;
  /** With `start` or `press`: what their Stop held goes on too. Left out, it stays held. */
  readonly letGo?: boolean | undefined;
  /** Whether it's locked: until it isn't, nothing brings its machine up but what githost keeps of it. */
  readonly locked: boolean;
  /** Why it's locked; left out while it isn't. */
  readonly shut?: CodespaceShut | undefined;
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
 * Why a start waits in its codespace: its person isn't signed in to Claude there, or hasn't had it stand
 * by.
 */
type Wait = "sign-in" | "not-standing-by";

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
  /** A container's image: the base its repository's file asks for, or what a start chose; null for the default. */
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
  /** It can update its githost-runner itself, when its person asks (update/update-ops.ts). */
  readonly canUpdate: boolean;
  /** When its person last asked, ms; null once it has said how that went. */
  readonly updateAskedAt: number | null;
  /** How the last updates went, newest first. */
  readonly updates: readonly KeptUpdate[];
  /** Its system and processor, as githostd last reported them (`platform`); null: not said. */
  readonly os: WorkflowOs | null;
  readonly arch: WorkflowArch | null;
  /** Why githostd takes no workflow jobs, as it last said (`workflows.refused`); null: it takes them, or hasn't said. */
  readonly workflowsRefused: string | null;
  /** Whether Claude Code is signed in on it, as githostd last said; null: not said. */
  readonly claudeSignedIn: boolean | null;
  /** What stops every agent from starting on it, as githostd last said; null: nothing, or not said. */
  readonly cannotStart: CannotStart | null;
  /** What its owner's Account was last told it says of itself (said-actor.ts); null: nothing yet. */
  readonly saidTold: string | null;
}

/** A computer's system, as githostd reports it and a workflow's `runs-on` matches it. */
const WORKFLOW_OS = ["linux", "macos"] as const;
type WorkflowOs = (typeof WORKFLOW_OS)[number];
/** A computer's processor. */
const WORKFLOW_ARCH = ["x64", "arm64"] as const;
type WorkflowArch = (typeof WORKFLOW_ARCH)[number];

/** Most repositories one computer takes workflow jobs for (githost#463). */
const MAX_WORKFLOW_REPOS = 50;

/** One of a computer's updates as kept: `at` is when githost heard of it, `saidAt` the computer's own time for it. */
interface KeptUpdate extends RunnerUpdate {
  readonly saidAt: number;
}

/** How many of a computer's updates are kept, for its page. */
const UPDATES_KEPT = 5;
/** How long an update asked for is waited on: a download on a slow line, and a report. Then it can be asked again. */
const UPDATE_WITHIN_MS = 15 * 60_000;
/** After one that failed, how long before another is asked: githost-runner's own UPDATE_AGAIN. */
const UPDATE_AGAIN_MS = 5 * 60_000;

/** Whether an update asked for at `askedAt` is still being waited on. */
const isUpdating = (askedAt: number | null, now: number): boolean =>
  askedAt !== null && now - askedAt < UPDATE_WITHIN_MS;

/**
 * What a computer that hasn't said whether it takes workflow jobs is taken to say: one that has just joined,
 * or whose githostd is too old to say. Its page and its queue's refusal say this, so "hasn't said" has one
 * form, a refusal.
 */
const WORKFLOWS_UNSAID =
  "This computer hasn't said whether it can run workflow jobs. If it doesn't soon, update githost-runner on it";

/** A report's `platform` (githost#463): the computer's system and processor. */
interface ReportPlatform {
  readonly os: WorkflowOs;
  readonly arch: WorkflowArch;
}

/** A report's `workflows`: why githostd takes no workflow jobs (null: it takes them). */
interface ReportWorkflows {
  readonly refused: string | null;
  /** The jobs it's running, as `<repoId>/<jobId>`: the answer names those to stop (`stop_workflows`). */
  readonly running?: readonly string[] | undefined;
}

/** A repository a computer takes workflow jobs for, as its person offered it. */
interface WorkflowRepo {
  readonly repoId: number;
  /** `owner/name` when it was offered: for the page, never for deciding. */
  readonly fullName: string;
  readonly offeredBy: number;
  readonly offeredAt: number;
}

/** `PUT /workflows/repos/:repoId`: a repository offered. */
interface WorkflowOfferBody {
  readonly fullName: string;
}

/** `GET /workflows`: what a computer does with workflow jobs. */
interface WorkflowsAnswer {
  /** The computer's name, as its person gave it: what a repository's list shows. */
  readonly name: string;
  readonly os: WorkflowOs | null;
  readonly arch: WorkflowArch | null;
  /** Why it takes none (WORKFLOWS_UNSAID when githostd never said); null: it takes them. */
  readonly refused: string | null;
  readonly repos: readonly WorkflowRepo[];
}

/**
 * A workflow job as its queue is asked for it (`POST /jobs` with `spec.kind` "workflow", repo's
 * `dispatch` seal): which job, of which repository. The queue holds only that: githostd takes the job
 * itself, secrets and all, from the repository at `POST /api/runner/ci/take`.
 */
interface WorkflowSpec {
  readonly repo_id: string;
  readonly job_id: number;
  /** `owner/name`, for githostd's log and folder name. */
  readonly repo: string;
}

/** `POST /jobs` for a workflow job: the job's own part; the queue fills the rest. */
interface WorkflowEnqueueBody {
  readonly spec: {
    readonly kind: "workflow";
    readonly workflow: WorkflowSpec;
  };
}

/** How a workflow job's enqueue went, as `enqueueWorkflow` reads its answer. */
type WorkflowEnqueued =
  | { readonly kind: "taken" }
  | { readonly kind: "offline" }
  | { readonly kind: "not-offered" }
  | { readonly kind: "refused"; readonly why: string };

/**
 * A workflow job's agent and session on the wire, which are an agent's job's: it has no agent, so
 * its agent is empty, and its session is `<repo_id>/<job_id>`, the key it's deduplicated by.
 */
const NO_AGENT: JobAgent = { login: "", name: "", email: "", budget: false };
const workflowKey = (w: Pick<WorkflowSpec, "repo_id" | "job_id">): string =>
  w.repo_id + "/" + String(w.job_id);

const isWorkflowOs = (v: unknown): v is WorkflowOs =>
  WORKFLOW_OS.some((o) => o === v);
const isWorkflowArch = (v: unknown): v is WorkflowArch =>
  WORKFLOW_ARCH.some((a) => a === v);

/** A report's `platform`, or undefined when it says none or anything else: never refused. */
function platformOf(value: unknown): ReportPlatform | undefined {
  const os: unknown = Reflect.get(Object(value), "os");
  const arch: unknown = Reflect.get(Object(value), "arch");
  return isWorkflowOs(os) && isWorkflowArch(arch) ? { os, arch } : undefined;
}

/** The most workflow jobs a report names as running: past what githostd runs at once (workflows.rs), waiting ones included. */
const MAX_WORKFLOWS_RUNNING = 100;

/** A report's `workflows`, its sentence cut; undefined when it says none or isn't one: never refused. */
function reportWorkflowsOf(value: unknown): ReportWorkflows | undefined {
  const refused: unknown = Reflect.get(Object(value), "refused");
  const running: unknown = Reflect.get(Object(value), "running");
  if (refused !== null && typeof refused !== "string") return undefined;
  return {
    refused:
      refused === null || refused.trim() === "" ? null : refused.slice(0, 500),
    running: Array.isArray(running)
      ? running
          .filter(
            (j): j is string =>
              typeof j === "string" && /^\d{1,15}\/\d{1,15}$/.test(j),
          )
          .slice(0, MAX_WORKFLOWS_RUNNING)
      : [],
  };
}

/** Whether a computer can take a start now (`GET /placement`). */
interface Placement {
  /** Its socket is open, and heard from. */
  readonly online: boolean;
  /** How many more sessions it runs at once, less the starts already waiting for it. */
  readonly room: number;
  /** What stops every agent from starting on it now, whatever room it has: a start waits there. */
  readonly cannotStart: CannotStart | null;
  /** While it isn't online: what it's called, and when it was last connected (ms). Null: it's online, or never was. */
  readonly gone: { readonly name: string; readonly at: number } | null;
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
  /** A saved key given to the agent while its machine runs (githost#757): set there, with no session started or moved. */
  "key",
  /**
   * What an agent left on a machine githost runs as it went on somewhere else (githost#780): its session there has
   * ended, and what it hadn't pushed is saved to ended/. Its folder stays.
   */
  "save",
  /**
   * A person's visit to an asleep agent's machine (program#394, "Wake its machine"): the container up, its
   * folder restored and githostd's machine door served, with no Claude started. The session stays asleep.
   */
  "open",
  /**
   * A workflow job with `runs-on: self-hosted`, for a repository this computer's person offered
   * (githost#463). No agent and no session: githostd takes the job itself from the repository, runs it
   * in a thread of its own and deletes its folder after. Never queued for a computer that's offline,
   * and dropped, not requeued, when one is lost: githost's CI pump sends it elsewhere.
   */
  "workflow",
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
  /** The model its harness goes on with where its own is refused; absent: none, as where somebody chose its model. */
  readonly fallback_model?: string | undefined;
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
  /** A retire's, on githost's own machine: the download made of what couldn't be saved. */
  readonly download?: Inbound.LeftDownload | undefined;
  /** How many files of it weren't saved with the rest: too large, or past what a save takes. */
  readonly left_out?: number | undefined;
  /** All the rest of it was saved, and another try may read what couldn't be: notes[0] says why it wasn't. */
  readonly again?: true | undefined;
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

/** Where an agent moved from (githost#237): its computer by name, left out where that was removed. */
interface JobMovedFrom {
  readonly session: string;
  readonly computer?: string | undefined;
  /** githost has a transcript of that session, for the agent to read; absent: none was kept. */
  readonly transcript?: true | undefined;
  /** What that session was started with. */
  readonly message?: string | undefined;
  /**
   * What it hadn't pushed there may be only in its folder, which githost saves and tells it of: now, or when that
   * codespace next starts. Absent where its session's end saved it.
   */
  readonly saves?: "now" | "next-start" | undefined;
  /** Some of it couldn't be saved as that session ended, and is still in its folder there. */
  readonly unsaved?: true | undefined;
  /** The branches that session's end saved it on, by repository. */
  readonly saved?:
    | readonly { readonly repo: string; readonly ref: string }[]
    | undefined;
  /** It was a codespace, deleted since with what the agent had only there (githost#860). */
  readonly deleted?: DeletedWith | undefined;
}

/** Who the agent answers to now, by login, and since when, an ISO time. */
interface JobTakenOver {
  readonly by: string;
  readonly at: string;
}

/**
 * The one repository a start clones: its session begins in that clone, with the Claude Code settings and instructions
 * the repository keeps, unless `stranger` says they're from somebody its agent's owner hasn't accepted, by the rule its
 * devcontainer.json is applied by (githost/githost#942).
 */
interface JobBeginsIn {
  readonly url: string;
  readonly stranger?: Stranger | undefined;
}

/** A repository's wiki, as a start is told of it. */
interface JobWiki {
  readonly url: string;
  readonly bytes: number;
}

/** A saved key given to an agent whose machine runs: its id (`r12.7`), and the variable it's set as. */
interface JobKey {
  readonly id: string;
  readonly name: string;
  /** The agent asked for it, so it's told what became of it even while it sleeps. */
  readonly asked: boolean;
}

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
  /** A start's, when its agent moved here: the session it left, and the computer that went offline. */
  readonly moved_from?: JobMovedFrom | undefined;
  /**
   * githost's own note on a start, resume or renewal a person asked for: on their computer it waits until that's
   * back, however long that takes, and begins if it's still wanted (githost#1156).
   */
  readonly lasts?: true | undefined;
  /** When it was asked for, where it `lasts` and is handed over long after (jobs-ops.ts, `handed`): its words may name a time that has passed. */
  readonly asked_at?: string | undefined;
  /** Where the agent was stopped, for a start on another machine, which has none of that conversation (githost#742). */
  readonly stopped_on?: JobMovedFrom | undefined;
  /** A start's or a renew's, of an agent somebody took over since its last conversation began (githost#835). */
  readonly taken_over?: JobTakenOver | undefined;
  /** A start's or a renew's that begins without the conversation its agent had before (githost#913). */
  readonly worked_before?: true | undefined;
  readonly repos?:
    | readonly { readonly url: string; readonly dir?: string | undefined }[]
    | undefined;
  /** Whose act queued it; none for a wake a delivery asked for. */
  readonly by?: string | undefined;
  /** A stop's: nobody asked for it. Its agent went on somewhere else while this computer was offline (githost#237). */
  readonly moved?: true | undefined;
  /** A remove's: the folder to remove, relative to the agent's folder (`<root>/<login>`), inside it. */
  readonly path?: string | undefined;
  /** A remove's: the account of whoever asked, who hears its answer. */
  readonly by_id?: number | undefined;
  /** A `key` job's: which one. */
  readonly key?: JobKey | undefined;
  readonly transcripts?: false | undefined;
  /** A wake's: how its container stopped in the middle of its work, in words (boot/cut-ops.ts). */
  readonly cut?: string | undefined;
  /** A wake's: somebody asked for it just now (Wake, or Start it again), rather than githost by itself (githost#844). */
  readonly pressed?: true | undefined;
  /** A start's, renew's or resume's in a role whose program gives one. */
  readonly kit?: JobKit | undefined;
  /**
   * A start's, renew's or resume's whose goal's repository has a devcontainer.json (lib's
   * devcontainer.ts), read as it was asked: githostd applies it in the container, and keeps it with the
   * agent's folder for the wakes after.
   */
  readonly devcontainer?: JobDevcontainer | undefined;
  /**
   * A start's, renew's or resume's whose repository has a wiki with pages: where it's cloned from, and what its
   * packs come to. githostd clones it beside the code once the session runs, and tells the agent (githost/program#477).
   */
  readonly wiki?: JobWiki | undefined;
  /** A start's, renew's or resume's that clones exactly one repository of this instance's, on githost's own machine. */
  readonly begins_in?: JobBeginsIn | undefined;
  /**
   * A start's, renew's, resume's or wake's: the machine's idle timeout as githost sets it, in minutes
   * (jobs/idle-timeout.ts), set as the job is taken and never stored: 0, never shut down for idleness;
   * absent, githostd's own default. GitHub's codespace field.
   */
  readonly idle_timeout_minutes?: number | undefined;
  /**
   * A `workflow` job's: which job, of which repository. Its `agent` is empty and its `session` is
   * `<repo_id>/<job_id>`.
   */
  readonly workflow?: WorkflowSpec | undefined;
  readonly lease_until: number;
}

/** What a job asks, before it is queued. */
type JobSpec = Omit<
  Job,
  "id" | "lease_until" | "idle_timeout_minutes" | "asked_at"
>;

/** `POST /jobs`: a job, and the ids githost keys it by. The row's owner must be `ownerId`. */
interface EnqueueBody {
  readonly spec: JobSpec;
  readonly agentId: number;
  /** The agent's owner: checked against the runner row's owner. */
  readonly ownerId: number;
  /**
   * Who asked for this start, or for a wake who the agent answers to last asked it for something, by account
   * id, and when, ms. Absent: nobody did, and githost starts or wakes it of itself (a hook's start, one
   * begun again in their name, its turn was cut off, a limit reset, news).
   */
  readonly asked?: { readonly by: number; readonly at: number } | undefined;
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
   * The base its repository's devcontainer.json asks for, which runs in place of `image`; null when it asks for none,
   * so one that an earlier file asked for goes (githost#1204). Absent, nobody read the file, and it keeps what it has.
   */
  readonly base?: AgentImage | null | undefined;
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
  | "no-plugin"
  /** A key: the machine isn't running, so its next start sets it. */
  | "not-up"
  /** A key: this is a person's own computer, where none is set. */
  | "no-keys-here";

/** 201 `{ jobId }`; a refusal is 409 with its type. */
interface EnqueueAnswer {
  readonly jobId: string;
  /** A codespace's: what holds the job, every reason that does; none, nothing does. */
  readonly waits?: readonly Wait[] | undefined;
  /** A codespace's, as it stands. */
  readonly standing?: StandingBy | undefined;
}

/** `POST /sessions/stop-agents`: whose sessions on it to stop, at most as many as it keeps live. */
interface StopAgentsBody {
  readonly agents: readonly number[];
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
interface KeepPushed {
  readonly id: string;
  readonly kind: "keep";
  readonly ref: string;
  readonly token: string;
  readonly author: { readonly name: string; readonly email: string };
}

/**
 * The same of a codespace that nobody has used for so long that it's deleted soon (githost#925): nothing is pushed, and
 * all that only it has goes to downloads for its person, which name it as they do (`downloads`).
 */
interface KeepDownloads {
  readonly id: string;
  readonly kind: "keep";
  readonly downloads: string;
  readonly author: { readonly name: string; readonly email: string };
}

type KeepJob = KeepPushed | KeepDownloads;

/** `PUT /codespace/keep`: auth's, for the codespace's person. */
type KeepBody = Omit<KeepPushed, "kind"> | Omit<KeepDownloads, "kind">;

interface TakeAnswer {
  readonly job: Job | KeepJob | null;
  /** A codespace's, as it stands: a press on its page reaches a githostd that's waiting for work. */
  readonly standing_by?: StandingBy | undefined;
  /** A start or a wake waits for a place, and every one is taken: an agent that has finished there may give it one. */
  readonly wants_room?: boolean | undefined;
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
  /** Why it failed, or how a stop ended it: a key of the causes table (packages/lib/src/causes.ts). */
  readonly cause?: Cause | undefined;
  readonly kept?: readonly KeptWork[] | undefined;
  readonly swept?:
    | readonly { readonly pid: number; readonly command: string }[]
    | undefined;
  readonly reclaimed?:
    | { readonly bytes: number; readonly path: string }
    | undefined;
  /** A remove's: whether its saved home was saved again without the folder; false says `why`. */
  readonly saved?: boolean | undefined;
  /** A key's: set there, or there already as its session started; not ok, why not. */
  readonly key?: "set" | "already" | Inbound.KeyNotSet | undefined;
  /** A key's, once set: the hosts it's for. */
  readonly hosts?: readonly string[] | undefined;
  /** A retire's: what became of the agent's work (Inbound.RetiredWork); absent from a githostd older than it. */
  readonly work?: Inbound.RetiredWork | undefined;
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

/** `POST /jobs/:jobId/stands`: whether a start that waited for its computer is still wanted; if not, why, after "called off: ". */
type StandsBody =
  | { readonly stands: true }
  | { readonly stands: false; readonly why: string };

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
  /** Its turn ended while its plugin couldn't ask githost about its goal: woken, the plugin asks (githost#777). */
  | "goal-unasked"
  /** Claude Code there couldn't reach githost, so its model never heard what it was told: woken, it's told again (githost#1009). */
  | "githost-away"
  /** It was waiting for a command it had left running, which was stopped for having had as long as one may. */
  | "command-stopped"
  /** Claude refused its turn for want of a sign-in. Only in a codespace, whose person signs in there again. */
  | "credential";

/** `PUT /sessions/:id/state`. */
interface StateBody {
  readonly state: "running" | "asleep";
  /** Asleep because its last turn failed for good, and how. Absent: it finished what it was doing. */
  readonly why?: string | undefined;
  /** What it sleeps for, as the causes table names it, when the runner says. */
  readonly cause?: Cause | undefined;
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
    /** The question Claude Code has open in it, or had when it went to sleep with nobody having answered. */
    readonly asking?: SessionAsking | undefined;
    /** How its machine's setup went, where there's something to say. */
    readonly setup?: SessionSetup | undefined;
    /** Running, and Claude refused its last turn: how that ended. */
    readonly failed_turn?: SessionFailedTurn | undefined;
    readonly state: "running" | "asleep" | "ended";
    readonly why?: string | undefined;
    /** Ended: what ended it, as the causes table names it. */
    readonly cause?: Cause | undefined;
  }[];
  readonly folders: readonly {
    readonly agent: string;
    readonly bytes: number;
  }[];
  readonly disk_free?: number | undefined;
  /** The filesystem's whole size, as githostd reads it; left out, the size's nominal disk. */
  readonly disk_total?: number | undefined;
  /** The largest folders in its home, as githostd counts them once while under 15% is free. */
  readonly disk_largest?: readonly DiskFolder[] | undefined;
  /** It has githost's plugin, which counts what an agent spends and stops it at its budget. */
  readonly budgets: boolean;
  /** What stands on it, a sentence each (RunnerQueueVal's `conditions`); left out, none. */
  readonly conditions?: readonly string[] | undefined;
  /**
   * What it runs (lib's runner-versions.ts), each field kept only when it's a version. Left out, as a
   * githostd older than it does, none is known.
   */
  readonly versions?: RunnerVersions | undefined;
  /** How the last update asked for on its page went, said in every report since. */
  readonly update?: RunnerUpdate | undefined;
  /** Its system and processor (githost#463). Left out, as a githostd older than it does, neither is known. */
  readonly platform?: ReportPlatform | undefined;
  /**
   * Whether it takes workflow jobs (githost#463). Left out, as a githostd older than
   * it does, it takes none (WORKFLOWS_UNSAID).
   */
  readonly workflows?: ReportWorkflows | undefined;
  /** A container's machine, as its githostd says: said with every report, and told on only when it changes. */
  readonly machine?:
    | {
        readonly state: "Starting" | "Available" | "ShuttingDown";
        /** The idle timeout it runs with: 0 never shuts for idleness. */
        readonly idle_timeout_minutes: number | null;
      }
    | undefined;
  /** Whether Claude Code is signed in there. Absent: githostd can't say. */
  readonly claude_signed_in?: boolean | undefined;
  /** What stops every agent from starting there. Absent: nothing githostd knows of. */
  readonly cannot_start?: CannotStart | undefined;
  /** A codespace's: how its setup stands. Absent: there's been no word of one. */
  readonly setup?: MachineSetup | undefined;
  /**
   * A codespace's: the work there that no remote has, found as it came to rest. Null: it's up, or what it said
   * can't be read, so nobody knows. Absent: not a codespace.
   */
  readonly unpushed?: MachineUnpushed | null | undefined;
  /**
   * What the folders agents have there hold, those that ended included (githost#778). Absent: nobody looked since it
   * last said, or it can't be read, and what it said last stands.
   */
  readonly agent_folders?: AgentFolders | undefined;
  /**
   * Who added the computer, the only one its `agent_folders` are shown to. api says it, from auth's answer to the
   * runner's credential, and drops anything the runner says here. Absent: the folders aren't kept.
   */
  readonly added_by?: number | undefined;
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
   * A person's codespace that stopped with nobody asking, and when its disk was last saved, ms (null: never): its
   * next start is from there. A stop its person asked for has none, though it may have a `cut`.
   */
  readonly crash?: { readonly savedAt: number | null } | undefined;
  /**
   * When the container started and ended, in ms: its minutes, charged once to its owner's minutes
   * (CI's), keyed by its start. Absent from an engine that doesn't say: nothing is charged.
   */
  readonly ran?: Ran | undefined;
}

/** `POST /unsaved`: whether a codespace's disk can be saved, from the engine alone. */
interface UnsavedBody {
  /** When the engine said so, ms: the newest stands. */
  readonly at: number;
  /** Null: it's saved again. */
  readonly unsaved: MachineUnsaved | null;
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
  /** The workflow jobs it said it's running for repositories it's no longer offered to: it stops them. Left out with none. */
  readonly stop_workflows?: readonly string[] | undefined;
  /** A codespace's, as it stands with this report's own choice taken or not. */
  readonly standing_by?: StandingBy | undefined;
  /** A codespace's: the logins of the agents its person's Stop holds there, until they let them go on. */
  readonly held?: readonly string[] | undefined;
  /** A start or a wake waits for a place, and every one is taken: an agent that has finished there may give it one. */
  readonly wants_room?: boolean | undefined;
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
  /** `held`: its next turn waits, since its codespace's person stopped it, until they let it go on. */
  readonly sessions: readonly (QueueSession & { readonly held: boolean })[];
  readonly folders: readonly Folder[];
  /**
   * What a person's computer last said its agents' folders hold (githost#778). Absent for anyone but the person who
   * added it, acting as themselves, an organization's other owners included; and where it hasn't said.
   */
  readonly agentFolders?: AgentFolders | undefined;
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
  /** The repositories whose workflow jobs it takes (the workflows aspect): githost-runner lists them as it starts. */
  readonly workflowRepos: readonly WorkflowRepo[];
}

/** A frame on `GET /channel`'s WebSocket: there's something to take. */
/**
 * What the queue says down a socket. `ready`: api's take channel, which then takes over HTTP. `job`: a
 * self-hosted runner's own socket (`GET /socket`), the job itself, leased to it while it's connected.
 * `report`: the same socket, asking for a report now, whose answer says what to stop. `update`: that its person
 * asked it to update itself, and no more than that (update/update-ops.ts).
 */
type ChannelFrame =
  | { readonly kind: "ready"; readonly queued: number }
  | { readonly kind: "job"; readonly job: Job }
  | { readonly kind: "report" }
  | { readonly kind: "update" }
  | { readonly kind: "door"; readonly id: string; readonly head: DoorAsked };

/**
 * `door`: a page's call into a person's own computer's machine door (link/computer-door.ts), which githost-runner
 * answers by dialing back `GET /door/:id` (crates/githostd/src/door_bridge.rs). The door's own path and query, from
 * the engine's allow-list, and the headers it passes; never the page's cookie or credential, nor any door key.
 */
interface DoorAsked {
  readonly method: string;
  readonly path: string;
  readonly headers: readonly (readonly [string, string])[];
  /** A live connection: the dial-back is passed through as it comes. */
  readonly upgrade: boolean;
  /** Whether a body follows on the dial-back, then `{"end":true}`. */
  readonly body: boolean;
}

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
  OrgRemovedAnswer,
  StandingBy,
  Wait,
  RunnerKind,
  JobKind,
  Goal,
  JobAgent,
  JobBeginsIn,
  JobKey,
  JobWiki,
  JobKit,
  KeptWork,
  Job,
  JobSpec,
  ContainerDef,
  EnqueueBody,
  EnqueueRefusal,
  EnqueueAnswer,
  StopAgentsBody,
  StopSessionsAnswer,
  TakeAnswer,
  JobResult,
  RenewedOld,
  StandsBody,
  SessionState,
  QueueSession,
  StoredJob,
  AckAnswer,
  CutCause,
  StateBody,
  SessionAgentAnswer,
  EndedBody,
  UnsavedBody,
  Ran,
  Folder,
  Report,
  ReportAnswer,
  ViewAnswer,
  ChannelFrame,
  DoorAsked,
  LeftHow,
  WorkflowOs,
  WorkflowArch,
  ReportPlatform,
  ReportWorkflows,
  WorkflowRepo,
  WorkflowOfferBody,
  WorkflowsAnswer,
  WorkflowSpec,
  WorkflowEnqueueBody,
  WorkflowEnqueued,
};
export {
  JOB_KINDS,
  MAX_WORKFLOW_REPOS,
  UPDATES_KEPT,
  UPDATE_AGAIN_MS,
  isUpdating,
  type KeptUpdate,
  NO_AGENT,
  WORKFLOW_ARCH,
  WORKFLOW_OS,
  WORKFLOWS_UNSAID,
  isWorkflowArch,
  isWorkflowOs,
  platformOf,
  reportWorkflowsOf,
  workflowKey,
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
