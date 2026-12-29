// Request bodies into the RunnerQueue contract's types, checked without casts: a body that doesn't
// fit is a 400 `contract`, and a report past its caps a 413. The runner's own wire (specs, results,
// reports) is checked field by field, since crates/runner and githost's callers both send it.
import { isCodespaceShut } from "@githost/lib/codespace-shut";
import * as Inbound from "@githost/lib/inbound";
import { cannotStartOf } from "@githost/lib/cannot-start";
import { diskLargestOf } from "@githost/lib/disk-largest";
import { machineSetupOf } from "@githost/lib/machine-setup";
import { machineUnsavedOf } from "@githost/lib/machine-unsaved";
import { agentFoldersOf } from "@githost/lib/agent-folders";
import { machineUnpushedOf } from "@githost/lib/machine-unpushed";
import { agentImagesSaid, isAgentImage } from "@githost/lib/agent-image";
import { isEffortName, isModelName, ranOnOf } from "@githost/lib/agent-model";
import { remoteControlLinkOf } from "@githost/lib/remote-control";
import { sessionAskingOf } from "@githost/lib/session-asking";
import { sessionFailedTurnOf } from "@githost/lib/session-failed-turn";
import { sessionSetupOf } from "@githost/lib/session-setup";
import { updateOf, versionsOf } from "@githost/lib/runner-versions";
import { agentSizesSaid, isAgentSize } from "@githost/lib/agent-size";
import {
  jobDevcontainerOf,
  type JobDevcontainer,
  type Stranger,
} from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import { causeOfWire } from "@githost/lib/causes";
import { deletedWithOf } from "@githost/lib/codespace-deleted";
import * as KeyPlace from "@githost/lib/key-place";
import { isIdleMinutes } from "@githost/lib/machine-state";
import {
  contract,
  isInt,
  isObject,
  isStr,
  type Json,
} from "../tenant/tenant-parse.ts";
import {
  JOB_KINDS,
  MAX_CAPACITY,
  MAX_KIT,
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  isRemoteControlUrl,
  NO_AGENT,
  platformOf,
  reportWorkflowsOf,
  workflowKey,
  type StandingBy,
  type CodespaceBody,
  type KeepBody,
  type ContainerDef,
  type Def,
  type EnqueueBody,
  type Goal,
  type JobKind,
  type JobKey,
  type JobBeginsIn,
  type JobWiki,
  type JobKit,
  type JobResult,
  type JobSpec,
  type KeptWork,
  type EndedBody,
  type UnsavedBody,
  type RenewedOld,
  type StandsBody,
  type Ran,
  type Report,
  type StateBody,
  type WorkflowEnqueueBody,
  type WorkflowOfferBody,
  type WorkflowSpec,
} from "./runner-queue.ts";

const isJobKind = (v: unknown): v is JobKind =>
  typeof v === "string" && (JOB_KINDS as readonly string[]).includes(v);

/**
 * Every string on the runner's wire has a cap, so no one field takes a body into a row. The fields
 * main's runner API bounded keep main's numbers (runner-api.ts's str): an identifier past its cap
 * is refused; free text the runner reports (an error, a why, a note, a command) is cut to its cap,
 * as main kept a result whose text ran long, so a long error never costs the job its answer. Fields
 * main didn't bound are at most MAX_TEXT. An id, a size or a pid is a non-negative integer.
 */
const MAX_TEXT = 4096;
/**
 * What an agent is told as it starts, or was told by the conversation it left: the goal's brief, and after it
 * what whoever starts it says. auth holds each to 10,000 characters (session.ts MAX_MESSAGE) and refuses a
 * longer one while there's somebody to hear it. A start refused here ends instead, so this has room for both
 * and what's put around them; auth's goal.test.ts holds the longest to it. The harness is given it as one
 * argument, which Linux keeps under 128 KB.
 */
const MAX_TOLD = 32_768;
/** main's default cap (str's max = 200): a native id. */
const MAX_ID = 200;
const MAX_SESSION = 64;
const MAX_AGENT = 100;
const MAX_SHA = 64;
const MAX_REPO = 300;
const MAX_PATH = 1000;
const MAX_ERROR = 2000;
const MAX_WHY = 500;
const MAX_COMMAND = 500;
const MAX_NOTE = 300;
const MAX_NOTES = 3;
const MAX_KEPT = 50;
const MAX_SWEPT = 50;
const isText = (v: unknown): v is string => isStr(v) && v.length <= MAX_TEXT;
const upTo =
  (max: number) =>
  (v: unknown): v is string =>
    isStr(v) && v.length <= max;
const isCount = (v: unknown): v is number => isInt(v) && v >= 0;

/** A runner's Remote Control link, or undefined for none or for anything that isn't one. */
const linkOf = (value: unknown): string | undefined =>
  isRemoteControlUrl(value) ? value : undefined;

function optStr(body: Json, field: string, max = MAX_TEXT): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  return isStr(v) && v.length <= max
    ? v
    : contract(
        field + " must be a string of at most " + String(max) + " characters",
      );
}

/** Free text the runner reports: a string cut to `max`, else absent. */
function cutStr(body: Json, field: string, max: number): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (!isStr(v)) return contract(field + " must be a string");
  return v.slice(0, max);
}

function capacityOf(v: unknown): number {
  return isInt(v) && v >= 1 && v <= MAX_CAPACITY
    ? v
    : contract("capacity must be 1 to " + String(MAX_CAPACITY));
}

/** `PUT /codespace`: auth's alone, from its person's record. */
function parseCodespace(body: Json): CodespaceBody {
  if (!isText(body.runnerId) || body.runnerId === "")
    return contract("runnerId must be a string");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  if (!isText(body.name) || body.name === "" || body.name.length > 100)
    return contract("name must be 1 to 100 characters");
  if (
    !isText(body.displayName) ||
    body.displayName === "" ||
    body.displayName.length > 100
  )
    return contract("displayName must be 1 to 100 characters");
  if (!isAgentSize(body.size)) return contract("size must be an agent size");
  if (body.image !== undefined && !isAgentImage(body.image))
    return contract("image must be an agent image, or left out");
  if (!isIdleMinutes(body.idleMinutes) || body.idleMinutes === 0)
    return contract("idleMinutes must be whole minutes, 1 or more");
  if (typeof body.start !== "boolean") return contract("start must be said");
  if (typeof body.locked !== "boolean") return contract("locked must be said");
  if (body.shut !== undefined && !(body.locked && isCodespaceShut(body.shut)))
    return contract("shut must be why it's locked, or left out");
  return {
    runnerId: body.runnerId,
    ownerId: body.ownerId,
    name: body.name,
    displayName: body.displayName,
    capacity: capacityOf(body.capacity),
    size: body.size,
    ...(body.image === undefined ? {} : { image: body.image }),
    idleMinutes: body.idleMinutes,
    start: body.start,
    letGo: optBool(body.letGo, "letGo"),
    locked: body.locked,
    ...(body.shut === undefined ? {} : { shut: body.shut }),
    standing: standingOf(body.standing),
    press: optBool(body.press, "press"),
  };
}

/** `PUT /codespace/keep`: auth's alone, for the codespace's person. Its ref is always under ended/. */
function parseKeep(body: Json): KeepBody {
  if (!upTo(MAX_ID)(body.id) || body.id === "")
    return contract("id must be a string");
  const author = body.author;
  if (
    !isObject(author) ||
    !upTo(MAX_ID)(author.name) ||
    !upTo(MAX_ID)(author.email)
  )
    return contract("author must be {name, email}");
  if (body.downloads !== undefined) {
    if (!upTo(MAX_PATH)(body.downloads) || body.downloads === "")
      return contract("downloads must be what its person calls it");
    return {
      id: body.id,
      downloads: body.downloads,
      author: { name: author.name, email: author.email },
    };
  }
  if (!upTo(MAX_PATH)(body.ref) || !body.ref.startsWith("refs/heads/ended/"))
    return contract("ref must be a ref under refs/heads/ended/");
  if (!upTo(MAX_ID)(body.token) || body.token === "")
    return contract("token must be a string");
  return {
    id: body.id,
    ref: body.ref,
    token: body.token,
    author: { name: author.name, email: author.email },
  };
}

/** A codespace's choice, as its person's record has it. */
function standingOf(value: unknown): StandingBy {
  if (
    !isObject(value) ||
    typeof value.on !== "boolean" ||
    !isCount(value.choice)
  )
    return contract("standing must be {on, choice}");
  return { on: value.on, choice: value.choice };
}

function optBool(value: unknown, name: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean")
    return contract(name + " must be true or false");
  return value;
}

/** A report's choice: what its person chose there, and the number it saw. */
function choiceSaid(value: unknown): Report["standing_by"] {
  if (value === undefined) return undefined;
  if (!isObject(value) || typeof value.on !== "boolean" || !isCount(value.saw))
    return contract("standing_by must be {on, saw}");
  return { on: value.on, saw: value.saw };
}

/** `POST /`: the runner as its owner registers it. */
/** PUT /name's body: what a computer is called, as it's registered with one. */
function parseName(body: Json): string {
  if (!isText(body.name) || body.name.trim() === "" || body.name.length > 100)
    return contract("name must be 1 to 100 characters");
  return body.name;
}

function parseDef(body: Json): Def {
  if (!isText(body.runnerId) || body.runnerId === "")
    return contract("runnerId must be a string");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  if (body.ownerType !== "User" && body.ownerType !== "Organization")
    return contract("ownerType must be User or Organization");
  const name = parseName(body);
  // A `container` runner is nobody's to register: githost makes one with its first job.
  if (body.kind !== "local") return contract("kind must be local");
  return {
    runnerId: body.runnerId,
    ownerId: body.ownerId,
    ownerType: body.ownerType,
    name,
    kind: body.kind,
    capacity: capacityOf(body.capacity),
  };
}

function goalOf(v: unknown): Goal | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) return contract("goal must be an object");
  if (v.text !== undefined && !isText(v.text))
    return contract("goal's text must be text");
  const words = isText(v.text) ? { text: v.text } : {};
  if (v.repo === undefined && isText(v.text)) return { text: v.text };
  if (!isText(v.repo)) return contract("goal must name a repo, or say words");
  if (isInt(v.number)) return { repo: v.repo, number: v.number, ...words };
  return contract("goal must carry a number");
}

function movedFromOf(v: unknown): JobSpec["moved_from"] {
  if (v === undefined) return undefined;
  if (!isObject(v) || !isText(v.session))
    return contract("moved_from must name a session");
  return {
    session: v.session,
    computer: optStr(v, "computer"),
    transcript: v.transcript === true ? true : undefined,
    message: optStr(v, "message", MAX_TOLD),
    saves: v.saves === "now" || v.saves === "next-start" ? v.saves : undefined,
    saved: savedOf(v.saved),
    unsaved: v.unsaved === true ? true : undefined,
    deleted: deletedWithOf(v.deleted),
  };
}

function savedOf(
  v: unknown,
): readonly { readonly repo: string; readonly ref: string }[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 10)
    return contract("saved must be at most 10");
  return v.map((s: unknown) => {
    if (!isObject(s) || !isText(s.repo) || !isText(s.ref))
      return contract("each saved must have a repo and a ref");
    return { repo: s.repo, ref: s.ref };
  });
}

function takenOverOf(v: unknown): JobSpec["taken_over"] {
  if (v === undefined) return undefined;
  if (!isObject(v) || !isText(v.by) || !isText(v.at))
    return contract("taken_over must say by whom and when");
  return { by: v.by, at: v.at };
}

function reposOf(
  v: unknown,
):
  | readonly { readonly url: string; readonly dir?: string | undefined }[]
  | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 50)
    return contract("repos must be at most 50");
  return v.map((r: unknown) => {
    if (!isObject(r) || !isText(r.url))
      return contract("each repo must have a url");
    return { url: r.url, dir: optStr(r, "dir") };
  });
}

/** A start's devcontainer, as lib's devcontainer.ts made it. */
function devcontainerOf(v: unknown): JobDevcontainer | undefined {
  if (v === undefined) return undefined;
  const d = jobDevcontainerOf(v);
  return typeof d === "string" ? contract("spec." + d) : d;
}

const isStranger = (v: unknown): v is Stranger =>
  v === "other" || v === "agent" || v === "fork";

/** The one repository a start clones, which its session begins in. */
function beginsInOf(v: unknown): JobBeginsIn | undefined {
  if (v === undefined) return undefined;
  if (
    !isObject(v) ||
    !isText(v.url) ||
    (v.stranger !== undefined && !isStranger(v.stranger))
  )
    return contract("spec.begins_in must be {url, stranger?}");
  return { url: v.url, stranger: v.stranger };
}

/** A repository's wiki, beside its code. */
function wikiOf(v: unknown): JobWiki | undefined {
  if (v === undefined) return undefined;
  if (
    !isObject(v) ||
    !isText(v.url) ||
    typeof v.bytes !== "number" ||
    !isCount(v.bytes)
  )
    return contract("spec.wiki must be {url, bytes}");
  return { url: v.url, bytes: v.bytes };
}

function kitOf(v: unknown): JobKit | undefined {
  if (v === undefined) return undefined;
  if (
    !isObject(v) ||
    (v.settings !== undefined && !isObject(v.settings)) ||
    (v.mcpServers !== undefined && !isObject(v.mcpServers))
  )
    return contract(
      "spec.kit must be {settings?, mcpServers?}, each an object",
    );
  if (new TextEncoder().encode(JSON.stringify(v)).length > MAX_KIT)
    return contract("spec.kit must be at most " + String(MAX_KIT) + " bytes");
  return { settings: v.settings, mcpServers: v.mcpServers };
}

/** The most characters of a remove's path. */
const MAX_REMOVE_PATH = 1024;

/**
 * A remove's path: relative to the agent's folder and strictly inside it. Refused here so whoever
 * asked hears it now; githostd checks again with links resolved (disk::remove).
 */
function removePathOf(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_REMOVE_PATH)
    return contract(
      "spec.path must be a path inside the agent's folder, at most " +
        String(MAX_REMOVE_PATH) +
        " characters",
    );
  const parts = v.split("/").filter((p) => p !== "" && p !== ".");
  if (
    v.startsWith("/") ||
    v.includes("\0") ||
    parts.length === 0 ||
    parts.includes("..")
  )
    return contract(
      "spec.path must be relative and inside the agent's folder: not absolute, no .., and not the folder itself",
    );
  return parts.join("/");
}

/** A key job's: a saved key's id, and a variable's name. */
function jobKeyOf(v: unknown): JobKey {
  if (
    !isObject(v) ||
    !isText(v.id) ||
    KeyPlace.parseKeyId(v.id) === undefined ||
    !isText(v.name) ||
    !/^[A-Z_][A-Z0-9_]{0,127}$/.test(v.name) ||
    typeof v.asked !== "boolean"
  )
    return contract("spec.key must be {id, name, asked}: a saved key's");
  return { id: v.id, name: v.name, asked: v.asked };
}

function specOf(v: unknown): JobSpec {
  if (!isObject(v)) return contract("spec must be an object");
  if (!isJobKind(v.kind))
    return contract("spec.kind must be one of " + JOB_KINDS.join(", "));
  const a = v.agent;
  if (!isObject(a) || !isText(a.login) || !isText(a.name) || !isText(a.email))
    return contract("spec.agent must be {login, name, email}");
  if (!isText(v.session) || v.session === "")
    return contract("spec.session must be a string");
  if (v.transcripts !== undefined && v.transcripts !== false)
    return contract("spec.transcripts may only be false");
  return {
    kind: v.kind,
    agent: {
      login: a.login,
      name: a.name,
      email: a.email,
      // A job kept without it is taken as an agent with one, rather than not read at all: a job
      // that can't be read would hold up those behind it.
      budget: a.budget !== false,
      // Only true turns it on: anything else is a job that runs as any other.
      ...(a.remote_control === true ? { remote_control: true as const } : {}),
      // Arguments to the harness, so only what can't be read as a flag.
      ...(isModelName(a.model) ? { model: a.model } : {}),
      ...(isEffortName(a.effort) ? { effort: a.effort } : {}),
      // Set in the harness's environment, so only a model's name.
      ...(isModelName(a.small_model) ? { small_model: a.small_model } : {}),
      ...(isModelName(a.fallback_model)
        ? { fallback_model: a.fallback_model }
        : {}),
    },
    session: v.session,
    ends: optStr(v, "ends"),
    ends_asleep: v.ends_asleep === true ? true : undefined,
    resumes: optStr(v, "resumes"),
    native_id: optStr(v, "native_id"),
    goal: goalOf(v.goal),
    message: optStr(v, "message", MAX_TOLD),
    lasts: v.lasts === true ? true : undefined,
    moved_from: movedFromOf(v.moved_from),
    stopped_on: movedFromOf(v.stopped_on),
    taken_over: takenOverOf(v.taken_over),
    worked_before: v.worked_before === true ? true : undefined,
    repos: reposOf(v.repos),
    by: optStr(v, "by"),
    moved: v.kind === "stop" && v.moved === true ? true : undefined,
    transcripts: v.transcripts === false ? false : undefined,
    cut: optStr(v, "cut"),
    pressed: v.kind === "wake" && v.pressed === true ? true : undefined,
    kit: kitOf(v.kit),
    devcontainer: devcontainerOf(v.devcontainer),
    wiki: wikiOf(v.wiki),
    begins_in: beginsInOf(v.begins_in),
    path: v.kind === "remove" ? removePathOf(v.path) : undefined,
    key: v.kind === "key" ? jobKeyOf(v.key) : undefined,
    by_id:
      v.kind === "remove" && typeof v.by_id === "number" && isCount(v.by_id)
        ? v.by_id
        : undefined,
    // A workflow job's own part: only on one, which comes only from repo's dispatch (parseWorkflowEnqueue).
    workflow: v.kind === "workflow" ? workflowSpecOf(v.workflow) : undefined,
  };
}

/** `POST /jobs`. */
/** What a `container` runner's queue is made from, with its first job. */
function containerOf(v: unknown): ContainerDef | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v) || !isText(v.runnerId) || v.runnerId === "")
    return contract("container must name its runnerId");
  if (v.ownerType !== "User" && v.ownerType !== "Organization")
    return contract("container.ownerType must be User or Organization");
  if (!isText(v.name) || v.name.trim() === "")
    return contract("container.name must be a string");
  if (v.size !== undefined && !isAgentSize(v.size))
    return contract("container.size must be one of " + agentSizesSaid());
  if (v.image !== undefined && !isAgentImage(v.image))
    return contract("container.image must be one of " + agentImagesSaid());
  if (v.base !== undefined && v.base !== null && !isAgentImage(v.base))
    return contract(
      "container.base must be null or one of " + agentImagesSaid(),
    );
  if (v.sizeAtLeast !== undefined && !isAgentSize(v.sizeAtLeast))
    return contract("container.sizeAtLeast must be one of " + agentSizesSaid());
  return {
    runnerId: v.runnerId,
    ownerType: v.ownerType,
    name: v.name,
    ...(v.size === undefined ? {} : { size: v.size }),
    ...(v.image === undefined ? {} : { image: v.image }),
    ...(v.base === undefined ? {} : { base: v.base }),
    ...(v.sizeAtLeast === undefined ? {} : { sizeAtLeast: v.sizeAtLeast }),
  };
}

/**
 * A workflow job's own part (githost#463): the repository's id (digits), the job's number in it, and its
 * `owner/name`. Its `read` is the computer's, filled as it's handed, so one sent is refused.
 */
function workflowSpecOf(v: unknown): WorkflowSpec {
  if (
    !isObject(v) ||
    typeof v.repo_id !== "string" ||
    !/^[1-9][0-9]{0,15}$/.test(v.repo_id) ||
    !isCount(v.job_id) ||
    !isText(v.repo) ||
    !isRepositoryName(v.repo) ||
    v.read !== undefined
  )
    return contract(
      "spec.workflow must be {repo_id, job_id, repo}: the repository's id, the job's number and its owner/name",
    );
  return { repo_id: v.repo_id, job_id: v.job_id, repo: v.repo };
}

/** Whether `POST /jobs`'s body asks for a workflow job: then it's read by parseWorkflowEnqueue. */
function isWorkflowEnqueue(body: Json): boolean {
  return isObject(body.spec) && body.spec.kind === "workflow";
}

/** `POST /jobs` for a workflow job: `{spec: {kind: "workflow", workflow}}`, and nothing of an agent's. */
function parseWorkflowEnqueue(body: Json): WorkflowEnqueueBody {
  const spec = body.spec;
  if (!isObject(spec) || spec.kind !== "workflow")
    return contract('spec.kind must be "workflow"');
  return {
    spec: { kind: "workflow", workflow: workflowSpecOf(spec.workflow) },
  };
}

/** A workflow job as it's stored: its agent empty, its session its key (runner-queue.ts NO_AGENT). */
function workflowJobSpec(body: WorkflowEnqueueBody): JobSpec {
  const workflow = body.spec.workflow;
  return {
    kind: "workflow",
    agent: NO_AGENT,
    session: workflowKey(workflow),
    workflow,
  };
}

/** `PUT /workflows/repos/:repoId`'s id, from the path: a positive integer, or 404 as any path that isn't. */
function parseRepoId(v: string): number {
  const n = Number(v);
  if (!/^[1-9][0-9]{0,15}$/.test(v) || !Number.isSafeInteger(n))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

/** The most agents one stop names: as many as a computer keeps live (SessionsSql's MAX_LIVE_SESSIONS). */
const MAX_STOP_AGENTS = 200;

/** `POST /sessions/stop-agents`: the agents, by id. */
function parseStopAgents(body: Json): ReadonlySet<number> {
  const { agents } = body;
  if (!Array.isArray(agents) || agents.length > MAX_STOP_AGENTS)
    return contract("agents must be a list of agents' ids");
  const ids = new Set<number>();
  for (const id of agents) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
      return contract("agents must be a list of agents' ids");
    ids.add(id);
  }
  return ids;
}

/** `PUT /workflows/repos/:repoId`. */
function parseWorkflowOffer(body: Json): WorkflowOfferBody {
  if (!isText(body.fullName) || !isRepositoryName(body.fullName))
    return contract("fullName must be the repository's owner/name");
  return { fullName: body.fullName };
}

/** Who asked for a wake, and when; undefined for anything else. */
const askedOf = (v: unknown): EnqueueBody["asked"] =>
  isObject(v) && isInt(v.by) && isInt(v.at)
    ? { by: v.by, at: v.at }
    : undefined;

function parseEnqueue(body: Json): EnqueueBody {
  if (!isInt(body.agentId)) return contract("agentId must be an id");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  const spec = specOf(body.spec);
  const agent = isObject(body.spec) ? body.spec.agent : undefined;
  if (!isObject(agent) || typeof agent.budget !== "boolean")
    return contract("spec.agent.budget must say whether it has one");
  return {
    spec,
    agentId: body.agentId,
    ownerId: body.ownerId,
    asked: askedOf(body.asked),
    container: containerOf(body.container),
  };
}

/**
 * A repository's name as a kept entry carries it, `owner/name` (an agent's owner has a slash of its
 * own): only a link on the session's record, so a shape check is enough.
 */
function isRepositoryName(v: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+){1,2}$/.test(v) &&
    !v.split("/").some((p) => p === "." || p === "..")
  );
}

function keptOf(v: unknown): readonly KeptWork[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_KEPT)
    return contract("kept must be at most " + String(MAX_KEPT));
  return v.map((k: unknown) => {
    if (!isObject(k) || !upTo(MAX_REPO)(k.repo))
      return contract("each kept entry must name its repo");
    const result = k.result;
    if (
      result !== undefined &&
      result !== "nothing" &&
      result !== "skipped" &&
      result !== "failed"
    )
      return contract("kept.result must be nothing, skipped or failed");
    const notes = k.notes;
    if (
      notes !== undefined &&
      (!Array.isArray(notes) || notes.length > 20 || !notes.every(isStr))
    )
      return contract("kept.notes must be at most 20 strings");
    const repository = optStr(k, "repository", MAX_REPO);
    const download = Inbound.leftDownloadOf(k.download);
    const leftOut = Inbound.leftOutCountOf(k.left_out);
    return {
      repo: k.repo,
      ...(repository !== undefined && isRepositoryName(repository)
        ? { repository }
        : {}),
      ref: optStr(k, "ref", MAX_REPO),
      sha: optStr(k, "sha", MAX_SHA),
      result,
      // main kept the first MAX_NOTES, each cut to MAX_NOTE.
      notes:
        notes === undefined
          ? undefined
          : notes.slice(0, MAX_NOTES).map((n: string) => n.slice(0, MAX_NOTE)),
      ...(download === undefined ? {} : { download }),
      ...(leftOut === undefined ? {} : { left_out: leftOut }),
      ...(k.again === true ? { again: true } : {}),
    };
  });
}

/** `POST /jobs/:id/stands`: the agent's Account's answer. */
function parseStands(body: Json): StandsBody {
  if (body.stands === true) return { stands: true };
  if (body.stands !== false || !isText(body.why) || body.why === "")
    return contract("stands must be true, or false with why");
  return { stands: false, why: body.why };
}

/** `POST /jobs/:id/ack`: the runner's answer. */
function parseResult(body: Json): JobResult {
  if (typeof body.ok !== "boolean") return contract("ok must be a boolean");
  if (body.resumed !== undefined && typeof body.resumed !== "boolean")
    return contract("resumed must be a boolean");
  const swept = body.swept;
  if (
    swept !== undefined &&
    (!Array.isArray(swept) ||
      swept.length > MAX_SWEPT ||
      !swept.every(
        (s: unknown) => isObject(s) && isCount(s.pid) && isStr(s.command),
      ))
  )
    return contract(
      "swept must be at most " + String(MAX_SWEPT) + " {pid, command}",
    );
  const reclaimed = body.reclaimed;
  if (
    reclaimed !== undefined &&
    !(
      isObject(reclaimed) &&
      isCount(reclaimed.bytes) &&
      upTo(MAX_PATH)(reclaimed.path)
    )
  )
    return contract("reclaimed must be {bytes, path}");
  return {
    ok: body.ok,
    native_id: optStr(body, "native_id", MAX_ID),
    workdir: optStr(body, "workdir", MAX_PATH),
    remote_control_url: linkOf(body.remote_control_url),
    error: cutStr(body, "error", MAX_ERROR),
    resumed: body.resumed === undefined ? undefined : body.resumed === true,
    why: cutStr(body, "why", MAX_WHY),
    cause: causeOfWire(body.cause) ?? undefined,
    kept: keptOf(body.kept),
    swept:
      swept === undefined
        ? undefined
        : swept.flatMap((s: unknown) =>
            isObject(s) && isCount(s.pid) && isStr(s.command)
              ? [{ pid: s.pid, command: s.command.slice(0, MAX_COMMAND) }]
              : [],
          ),
    reclaimed:
      reclaimed !== undefined &&
      isObject(reclaimed) &&
      isCount(reclaimed.bytes) &&
      upTo(MAX_PATH)(reclaimed.path)
        ? { bytes: reclaimed.bytes, path: reclaimed.path }
        : undefined,
    saved: typeof body.saved === "boolean" ? body.saved : undefined,
    key:
      body.key === "set" || body.key === "already"
        ? body.key
        : Inbound.keyNotSetOf(body.key),
    hosts:
      body.key === "set" || body.key === "already"
        ? Inbound.keyHostsOf(body.hosts)
        : undefined,
    work: Inbound.retiredWorkOf(body.work),
    save_failed: cutStr(body, "save_failed", MAX_WHY),
    ended: renewedOf(body.ended),
  };
}

/**
 * A renewal's `ended`: api reads githostd's word for it into this shape, and a stored answer holds it
 * so. Anything else says nothing was ended.
 */
function renewedOf(v: unknown): RenewedOld | undefined {
  if (!isObject(v)) return undefined;
  if (v.kind === "not-here") return { kind: "not-here" };
  if (v.kind === "ended") return { kind: "ended", kept: keptOf(v.kept) };
  return undefined;
}

function parseState(body: Json): StateBody {
  return body.state === "running" || body.state === "asleep"
    ? {
        state: body.state,
        why: cutStr(body, "why", MAX_WHY),
        cause: causeOfWire(body.cause) ?? undefined,
        // Lenient: a runner's until that isn't a time is no wait, never a refused report.
        until:
          typeof body.until === "number" &&
          Number.isSafeInteger(body.until) &&
          body.until > 0
            ? body.until
            : undefined,
        cut:
          body.state === "asleep" &&
          (body.cut === "machine-stopped" ||
            body.cut === "harness-failed" ||
            body.cut === "goal-unasked" ||
            body.cut === "githost-away" ||
            body.cut === "command-stopped" ||
            body.cut === "credential")
            ? body.cut
            : undefined,
        after_turn:
          body.state === "asleep" && body.after_turn === true
            ? true
            : undefined,
      }
    : contract("state must be running or asleep");
}

/** `POST /report`: 413 past REPORT_MAX_SESSIONS or REPORT_MAX_FOLDERS. */
function parseReport(body: Json): Report {
  const { sessions, folders } = body;
  if (!Array.isArray(sessions) || !Array.isArray(folders))
    return contract("a report carries sessions and folders");
  if (
    sessions.length > REPORT_MAX_SESSIONS ||
    folders.length > REPORT_MAX_FOLDERS
  )
    throw new HttpError({
      status: 413,
      type: "too-large",
      message:
        "A report carries at most " +
        String(REPORT_MAX_SESSIONS) +
        " sessions and " +
        String(REPORT_MAX_FOLDERS) +
        " folders",
    });
  if (body.disk_free !== undefined && !isCount(body.disk_free))
    return contract("disk_free must be a non-negative integer");
  if (body.disk_total !== undefined && !isCount(body.disk_total))
    return contract("disk_total must be a non-negative integer");
  return {
    sessions: sessions.map((s: unknown) => {
      if (
        !isObject(s) ||
        !upTo(MAX_SESSION)(s.session) ||
        !upTo(MAX_AGENT)(s.agent)
      )
        return contract("each session must carry session and agent");
      if (s.state !== "running" && s.state !== "asleep" && s.state !== "ended")
        return contract("a session's state must be running, asleep or ended");
      return {
        session: s.session,
        agent: s.agent,
        native_id: optStr(s, "native_id", MAX_ID),
        remote_control_url: linkOf(s.remote_control_url),
        remote_control_link: remoteControlLinkOf(s.remote_control_link),
        ran: ranOnOf(s.ran),
        asking: sessionAskingOf(s.asking),
        setup: sessionSetupOf(s.setup),
        failed_turn: sessionFailedTurnOf(s.failed_turn),
        state: s.state,
        why: cutStr(s, "why", MAX_WHY),
        cause: causeOfWire(s.cause) ?? undefined,
      };
    }),
    folders: folders.map((f: unknown) => {
      if (!isObject(f) || !upTo(MAX_AGENT)(f.agent) || !isCount(f.bytes))
        return contract("each folder must carry agent and non-negative bytes");
      return { agent: f.agent, bytes: f.bytes };
    }),
    disk_free: isCount(body.disk_free) ? body.disk_free : undefined,
    // 0 is githostd's "couldn't read it": the size's nominal disk stands in.
    disk_total:
      isCount(body.disk_total) && body.disk_total > 0
        ? body.disk_total
        : undefined,
    disk_largest: diskLargestOf(body.disk_largest),
    // Not said is no: a budget nothing keeps is worse than a refusal.
    budgets: body.budgets === true,
    conditions: conditionsOf(body.conditions),
    // Never refused: a field that isn't a version is dropped.
    versions: versionsOf(body.versions),
    update: updateOf(body.update),
    // Never refused either: what isn't one is not said.
    platform: platformOf(body.platform),
    workflows: reportWorkflowsOf(body.workflows),
    machine: machineSaid(body.machine),
    claude_signed_in:
      typeof body.claude_signed_in === "boolean"
        ? body.claude_signed_in
        : undefined,
    cannot_start: cannotStartOf(body.cannot_start) ?? undefined,
    // Never refused, as with versions: a setup nobody can read is no word of one.
    setup: machineSetupOf(body.setup),
    // What can't be read is no longer known, and an older word mustn't stand for it.
    unpushed:
      body.unpushed === undefined
        ? undefined
        : (machineUnpushedOf(body.unpushed) ?? null),
    agent_folders: agentFoldersOf(body.agent_folders),
    added_by:
      isInt(body.added_by) && body.added_by > 0 ? body.added_by : undefined,
    standing_by: choiceSaid(body.standing_by),
    // Never refused: a number out of range leaves it as it is.
    capacity:
      isInt(body.capacity) &&
      body.capacity >= 1 &&
      body.capacity <= MAX_CAPACITY
        ? body.capacity
        : undefined,
  };
}

/** At most this many conditions are kept, each cut to MAX_CONDITION characters. */
const MAX_CONDITIONS = 8;
const MAX_CONDITION = 400;

/** A report's `conditions`: strings, the first MAX_CONDITIONS, each cut; anything else is none. */
function conditionsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is string => typeof c === "string" && c.trim() !== "")
    .slice(0, MAX_CONDITIONS)
    .map((c) => c.slice(0, MAX_CONDITION));
}

/** A report's `machine`: what githostd can say from inside it. Its `since` isn't read: githost's clock is. */
function machineSaid(machine: unknown): Report["machine"] {
  if (machine === undefined) return undefined;
  if (
    !isObject(machine) ||
    (machine.state !== "Starting" &&
      machine.state !== "Available" &&
      machine.state !== "ShuttingDown")
  )
    return contract(
      "a machine's state must be Starting, Available or ShuttingDown",
    );
  const idle = machine.idle_timeout_minutes ?? null;
  if (idle !== null && !isIdleMinutes(idle))
    return contract("idle_timeout_minutes must be whole minutes, 0 for never");
  return { state: machine.state, idle_timeout_minutes: idle };
}

/** `POST /ended`. */
function parseEnded(body: Json): EndedBody {
  const cut = cutStr(body, "cut", MAX_WHY);
  const failed = body.failed ?? false;
  if (typeof failed !== "boolean")
    return contract("failed must be true or false");
  const ended = { cut, failed, crash: crashOf(body.crash) };
  return body.ran === undefined ? ended : { ...ended, ran: parseRan(body.ran) };
}

/** `POST /unsaved`. */
function parseUnsaved(body: Json): UnsavedBody {
  const at: unknown = Reflect.get(body, "at");
  const said: unknown = Reflect.get(body, "unsaved");
  const unsaved = said === null ? null : machineUnsavedOf(said);
  return isCount(at) && unsaved !== undefined
    ? { at, unsaved }
    : contract("at is a time in ms, and unsaved says how, or null");
}

function crashOf(crash: unknown): EndedBody["crash"] {
  if (crash === undefined) return undefined;
  const savedAt: unknown = Reflect.get(Object(crash), "savedAt");
  return savedAt === null || isCount(savedAt)
    ? { savedAt }
    : contract("crash must be {savedAt}: a time in ms, or null");
}

/** How far ahead of this clock the engine's may be. */
const CLOCK_MS = 5 * 60_000;

/**
 * A stretch of a container's run: `start` ≤ `from` ≤ `to`, however long, since a codespace runs for as long as it's
 * used. What it's charged comes from these alone, so a time that can't be right is refused.
 */
function parseRan(ran: unknown): Ran {
  const from: unknown = Reflect.get(Object(ran), "from");
  const to: unknown = Reflect.get(Object(ran), "to");
  const start: unknown = Reflect.get(Object(ran), "start") ?? from;
  if (
    !isCount(start) ||
    !isCount(from) ||
    !isCount(to) ||
    start === 0 ||
    from < start ||
    to < from ||
    to > Date.now() + CLOCK_MS
  )
    return contract(
      "ran must be {start?, from, to}: times in ms, in that order, none to come",
    );
  return { start, from, to };
}

export {
  MAX_KEPT,
  isWorkflowEnqueue,
  parseRepoId,
  parseStopAgents,
  parseWorkflowEnqueue,
  parseWorkflowOffer,
  workflowJobSpec,
  parseRan,
  keptOf,
  parseCodespace,
  parseDef,
  parseName,
  parseEnded,
  parseUnsaved,
  parseEnqueue,
  parseKeep,
  parseReport,
  parseResult,
  parseStands,
  parseState,
  specOf,
};
