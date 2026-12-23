// The tool table: which tools each kind of
// credential sees, as the gateway's mcp.ts chose them. An agent's token, or a person's own token:
// the agents' tools, then a supervisor's. A person's connector: the same, as its person, and the view
// tools when its client draws views. Only tools whose clients exist are registered; the rest are added
// group by group as repo's and auth's routes land, in the gateway's order.
import {
  ackDelivery,
  recheckDeliveries,
  notifications,
  readNotification,
  receipts,
  send,
  takeDelivery,
  waitingDelivery,
  watches,
} from "./inbox-tools.ts";
import {
  comment,
  deleteComment,
  history,
  editComment,
  issue,
  issues,
  openIssue,
  updateIssue,
} from "./issue-tools.ts";
import { cancelMerge, mergePullRequest } from "./merge-tools.ts";
import {
  openPullRequest,
  pullRequest,
  reviewPullRequest,
  updatePullRequest,
} from "./pull-tools.ts";
import { recordReads } from "./record-tool.ts";
import { createRepository, repos } from "./repos-tool.ts";
import { timeline } from "./timeline-tool.ts";
import { answerGoal, goalDone, setBio, setGoal } from "./goal-tools.ts";
import { reportUsage, session, whoami } from "./session-tools.ts";
import {
  appendPicture,
  appendSubagent,
  appendTranscript,
  beginSession,
  comeBack,
  endSession,
} from "./machine-tools.ts";
import {
  agent,
  agents,
  budget,
  fund,
  setBudget,
  renewAgent,
  retireAgent,
  reassign,
  setAccess,
  removeFolder,
  startAgent,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  transcript,
} from "./supervisor-tools.ts";
import { removeStatus, status, statusSince, statuses } from "./status-tools.ts";
import { turnEnd, turnRest } from "./goal-check-tools.ts";
import { carryQuestion } from "./question-tools.ts";
import { keepTimers } from "./timer-tools.ts";
import type { Tool } from "./tool.ts";
import {
  compare,
  listTree,
  log,
  pullFiles,
  readFile,
  search,
} from "./code-tools.ts";
import { archivedRefs, removeArchived } from "./archived-tools.ts";
import { commitFiles } from "./commit-tools.ts";
import { saveWikiPage, wikiPages } from "./wiki-tools.ts";
import { askForKey } from "./key-tools.ts";
import { promote } from "./promote-tools.ts";
import { overlaps } from "./overlap-tool.ts";
import { proposeProgram } from "./program-tools.ts";
import { showOpen } from "./view-tools.ts";
import { waitingForMe } from "./waiting-tools.ts";
import { unwatch, watch } from "./watch-tools.ts";
import {
  projectAddField,
  projectAddItem,
  projectArchived,
  projectChangeField,
  projectSaveStatusUpdate,
  projectSaveView,
  projectSetItem,
  projectStatusUpdates,
  projectView,
  projects,
} from "./projects-tools.ts";
import { answerQuestion, questions, questionsToRead } from "./answer-tools.ts";
import { personSend, personStart, personStop } from "./connector-tools.ts";

/** The agents' tools that are ported, in the gateway's AGENT_TOOLS order. */
const AGENT_TOOLS: readonly Tool[] = [
  status,
  removeStatus,
  issues,
  issue,
  openIssue,
  updateIssue,
  comment,
  editComment,
  deleteComment,
  history,
  repos,
  createRepository,
  readFile,
  listTree,
  log,
  compare,
  search,
  commitFiles,
  saveWikiPage,
  wikiPages,
  archivedRefs,
  removeArchived,
  askForKey,
  promote,
  projects,
  projectView,
  projectArchived,
  projectAddField,
  projectChangeField,
  projectAddItem,
  projectSetItem,
  projectSaveView,
  projectStatusUpdates,
  projectSaveStatusUpdate,
  overlaps,
  pullRequest,
  pullFiles,
  openPullRequest,
  updatePullRequest,
  reviewPullRequest,
  mergePullRequest,
  cancelMerge,
  watch,
  unwatch,
  watches,
  notifications,
  readNotification,
  takeDelivery,
  waitingDelivery,
  ackDelivery,
  recheckDeliveries,
  send,
  receipts,
  session,
  whoami,
  setBio,
  reportUsage,
  statusSince,
  beginSession,
  comeBack,
  endSession,
  appendTranscript,
  appendPicture,
  appendSubagent,
  turnEnd,
  turnRest,
  keepTimers,
  carryQuestion,
];

/** A supervisor's tools, in the gateway's SUPERVISOR_TOOLS order (supervise.ts). */
const SUPERVISOR_TOOLS: readonly Tool[] = [
  startAgent,
  agents,
  agent,
  statuses,
  timeline,
  setGoal,
  goalDone,
  answerGoal,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  removeFolder,
  setAccess,
  renewAgent,
  retireAgent,
  reassign,
  transcript,
  budget,
  fund,
  setBudget,
];

/**
 * What only an agent's own session does: what it says it's on, its session's bookkeeping, its usage,
 * its deliveries (the plugin takes a person's, PLUGIN_TOOLS), saying its own goal is done, asking its
 * person for a key.
 */
const AGENT_ONLY: ReadonlySet<Tool> = new Set([
  status,
  removeStatus,
  session,
  reportUsage,
  statusSince,
  beginSession,
  comeBack,
  endSession,
  appendTranscript,
  appendPicture,
  appendSubagent,
  turnEnd,
  turnRest,
  keepTimers,
  carryQuestion,
  takeDelivery,
  waitingDelivery,
  ackDelivery,
  recheckDeliveries,
  goalDone,
  askForKey,
]);

/** A repository's reads, one tool for a chat (record-tool.ts): the agents' four, grouped. */
const GROUPED_READS: ReadonlySet<Tool> = new Set([
  readFile,
  listTree,
  log,
  compare,
]);

/** Where an agent's tool has a person's version, said to them: the connection gets that. */
const PERSON_VERSION: ReadonlyMap<Tool, Tool> = new Map([
  [send, personSend],
  [startAgent, personStart],
  [suspendAgent, personStop],
]);

/** What's written for a person already, and listed to a chat as it is. */
const WRITTEN_FOR_A_PERSON: ReadonlySet<Tool> = new Set([personSend]);

/** A tool's own words cut to what a chat needs: its first sentence, within `most` characters. */
function firstSentence(said: string, most: number): string {
  const end = said.search(/[.!?](\s|$)/);
  const one = end === -1 ? said : said.slice(0, end + 1);
  return one.length <= most ? one : one.slice(0, most - 1).trimEnd() + "…";
}

/**
 * Parameters many tools share, said once in the chat's instructions (transport.ts), not in each
 * tool: their names say what they are.
 */
const SHARED_PARAMETERS: ReadonlySet<string> = new Set([
  "repo",
  "number",
  "ref",
  "path",
  "limit",
  "cursor",
  "after",
  "before",
  "page",
  "per_page",
  "org",
  "agent",
]);

/** An object's own entries, each value as what it is: unknown. */
const entriesOf = (value: object): [string, unknown][] => Object.entries(value);

/**
 * A schema with each description cut to its first sentence, all the way down, and none for a
 * shared parameter.
 */
function briefSchema(value: unknown, shared = false): unknown {
  if (Array.isArray(value)) return value.map((v) => briefSchema(v));
  if (typeof value !== "object" || value === null) return value;
  const entries = entriesOf(value);
  return Object.fromEntries(
    entries.flatMap(([k, v]): [string, unknown][] =>
      k === "description" && typeof v === "string"
        ? shared
          ? []
          : [[k, firstSentence(v, 80)]]
        : k === "properties" && typeof v === "object" && v !== null
          ? [
              [
                k,
                Object.fromEntries(
                  entriesOf(v).map(([name, p]) => [
                    name,
                    briefSchema(p, SHARED_PARAMETERS.has(name)),
                  ]),
                ),
              ],
            ]
          : [[k, briefSchema(v)]],
    ),
  );
}

/**
 * An agent's tool as a chat lists it (githost#583): what it does and what it takes, without the
 * guidance written for an agent at work, which costs a chat its context before a word is said.
 */
function briefly(t: Tool): Tool {
  const schema = briefSchema(t.inputSchema);
  return {
    ...t,
    description: firstSentence(t.description, 200),
    inputSchema:
      typeof schema === "object" && schema !== null && !Array.isArray(schema)
        ? Object.fromEntries(entriesOf(schema))
        : t.inputSchema,
  };
}

/**
 * What a person's own connection sees: it is its person (githost#583), so what lets them do their
 * work signed in, as them: the agents' tools and a supervisor's for their own agents, in a person's
 * words where those differ, the reads grouped as one; then what they need from a chat (what's
 * waiting for them, writing down a program to start).
 */
const CONNECTOR_TOOLS: readonly Tool[] = [
  recordReads,
  ...[...AGENT_TOOLS, ...SUPERVISOR_TOOLS]
    .filter((t) => !AGENT_ONLY.has(t) && !GROUPED_READS.has(t))
    .map((t) => PERSON_VERSION.get(t) ?? t)
    .map((t) => (WRITTEN_FOR_A_PERSON.has(t) ? t : briefly(t))),
  waitingForMe,
  proposeProgram,
];

/**
 * Reading and answering what an agent asks to do, for a person's connection anywhere but in Claude Code, which is
 * listed the reading alone, with the page to answer on: one of their agents
 * may be what runs there, with the person's connectors, and what it reads this with is no person's word
 * (githost#841). The client says its own name, so this keeps the tool from an agent's sight, not from a liar.
 */
const ANSWER_TOOLS: readonly Tool[] = [questions, answerQuestion];
/** The same reading as `questions` to a chat, so ALL_TOOLS has it once. */
const READ_QUESTIONS: readonly Tool[] = [questionsToRead];

/** The views' tool: listed only to a person's connection whose client draws views. */
const VIEW_TOOLS: readonly Tool[] = [showOpen];

/**
 * What githost's Claude Code plugin calls on a person's connection (githost#287): `session`, which says
 * it's a person's, and taking what their own agents said to them. Listed to Claude Code alone, which
 * refuses a plugin's call to a tool the server didn't list, before githost hears of it; the plugin
 * hides them from the model. A chat app pays nothing for them. Any connection may call them, as it
 * would only read the person's own deliveries, so a client whose name githost doesn't know still can.
 */
const PLUGIN_TOOLS: readonly Tool[] = [
  session,
  takeDelivery,
  waitingDelivery,
  ackDelivery,
].map(briefly);

/**
 * Every registered tool, once each: what the table's own test walks. `send` and
 * `start_agent` are each two tools of one name (and `suspend_agent`), an agent's and a connection's: no caller is listed
 * both.
 */
const ALL_TOOLS: readonly Tool[] = [
  ...new Set([
    ...AGENT_TOOLS,
    ...SUPERVISOR_TOOLS,
    ...CONNECTOR_TOOLS,
    ...ANSWER_TOOLS,
    ...VIEW_TOOLS,
    ...PLUGIN_TOOLS,
  ]),
];

/** What a person's connection's client does with tools, which says which it's listed. */
interface ClientKind {
  /** It draws views. */
  readonly views: boolean;
  /** It's Claude Code, which githost's plugin runs in. */
  readonly plugin: boolean;
}

/** Every kind of client, as a list's hash covers what each is listed (listing.ts). */
const CLIENT_KINDS: readonly ClientKind[] = [
  { views: false, plugin: false },
  { views: true, plugin: false },
  { views: false, plugin: true },
  { views: true, plugin: true },
];

/** The tools a person's connection sees, by what its client is; or, with no `client`, an agent's. */
function toolsFor(client: ClientKind | undefined): readonly Tool[] {
  if (client === undefined) return [...AGENT_TOOLS, ...SUPERVISOR_TOOLS];
  return [
    ...CONNECTOR_TOOLS,
    ...(client.views ? VIEW_TOOLS : []),
    ...(client.plugin ? [...READ_QUESTIONS, ...PLUGIN_TOOLS] : ANSWER_TOOLS),
  ];
}

/** The tools a caller may call: what it sees, and any person's connection the plugin's. */
function callableBy(client: ClientKind | undefined): readonly Tool[] {
  const seen = toolsFor(client);
  return client === undefined || client.plugin
    ? seen
    : [...seen, ...PLUGIN_TOOLS];
}

/** A tool as tools/list describes it. */
interface ToolDescription {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<Record<string, boolean | string>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

function describe(t: Tool, views: boolean): ToolDescription {
  // To a client that draws views, a view's tool names its page under both keys (hosts read one or the other); an app-only one
  // is hidden from the model.
  const page = views ? t.resource : undefined;
  const meta =
    page === undefined
      ? undefined
      : t.view === "show"
        ? { ui: { resourceUri: page }, "ui/resourceUri": page }
        : t.view === "app"
          ? { ui: { resourceUri: page, visibility: ["app"] } }
          : undefined;
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    ...(meta === undefined ? {} : { _meta: meta }),
  };
}

export type { ClientKind, ToolDescription };
export {
  ANSWER_TOOLS,
  AGENT_TOOLS,
  ALL_TOOLS,
  CLIENT_KINDS,
  CONNECTOR_TOOLS,
  SUPERVISOR_TOOLS,
  PLUGIN_TOOLS,
  VIEW_TOOLS,
  callableBy,
  describe,
  toolsFor,
};
