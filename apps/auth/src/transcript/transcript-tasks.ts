// What an agent's subagents are on now (githost/githost#884), for its page to say while they're at work.
//
// The conversation tells it: the call that starts one says what it's to do, and either the call's answer or, for
// one in the background, Claude Code's word that it's over (packages/lib/src/conversation.ts `overIn`) says it ended.
// What one did, sent as it ends, says so too. A turn that ends with none of its own still running
// (usage-ops.ts noteTurn) ends them all, so what any of those missed isn't said for long.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import type * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as TranscriptOps from "./transcript-ops.ts";
import { countItems } from "@githost/lib/row-meter-part";
import * as Transcript from "./transcript.ts";
import * as TasksSql from "./transcript-tasks-sql.ts";

/** The tools that start a subagent, by the names Claude Code has given them. */
const STARTS: ReadonlySet<unknown> = new Set(["Agent", "Task"]);
/** Most the page is given by name: the longest at work. */
const MAX_SHOWN = 5;
/** What one is on, in characters. Claude Code asks for a few words. */
const MAX_WORDS = 120;
/** How Claude Code answers a call whose subagent goes on in the background. */
const IN_BACKGROUND = "Async agent launched";
/** What it calls that one, further on in the answer. */
const NAMED = /\bagentId: ([\w-]+)/;
/** Its word that one in the background is over, as githost keeps it. */
const OVER = /^<task-notification><tool-use-id>([\w-]+)<\/tool-use-id>/;

const isObj = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parsed(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObj(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Words as a list of parts, however the line has them. */
function partsOf(
  content: unknown,
): readonly Readonly<Record<string, unknown>>[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter(isObj) : [];
}

const textIn = (content: unknown): string =>
  partsOf(content)
    .map((p) => (typeof p["text"] === "string" ? p["text"] : ""))
    .join("\n");

/** A line's parts: a message's, or what the agent was told in the middle of a turn. */
function saidIn(
  line: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, unknown>>[] {
  const { message, attachment } = line;
  if (isObj(message)) return partsOf(message["content"]);
  return isObj(attachment) ? partsOf(attachment["prompt"]) : [];
}

/**
 * Note what `stored`, just appended, says of the session's subagents: which began, and which ended. Call it in the
 * append's transaction. One that began and ended in the same append writes nothing.
 */
function note(
  sql: SqlStorage,
  ref: Transcript.Ref,
  stored: Uint8Array,
  now: number,
): void {
  const text = new TextDecoder().decode(stored);
  const before = TasksSql.selectAll(sql, ref);
  if (before.length === 0 && !/"name":"(?:Agent|Task)"/.test(text)) return;
  const were = new Map(before.map((t) => [t.callId, t]));
  const going = new Map(were);
  for (const raw of text.split("\n")) {
    const line = parsed(raw);
    if (line === undefined) continue;
    const { timestamp } = line;
    const written =
      typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
    const at = Number.isNaN(written) ? now : Math.min(written, now);
    for (const part of saidIn(line)) {
      const { type, id, name } = part;
      const input = isObj(part["input"]) ? part["input"] : {};
      if (type === "tool_use" && STARTS.has(name) && typeof id === "string") {
        const { description } = input;
        if (
          typeof description !== "string" ||
          going.size >= Transcript.MAX_TASKS
        )
          continue;
        const words = description.replace(/\s+/g, " ").trim();
        going.set(id, {
          callId: id,
          // Never half of a character.
          words: words.slice(0, MAX_WORDS).replace(/[\uD800-\uDBFF]$/, ""),
          at,
          task: null,
        });
      } else if (type === "tool_use" && name === "TaskStop") {
        for (const t of going.values())
          if (t.task !== null && t.task === input["task_id"])
            going.delete(t.callId);
      } else if (type === "tool_result") {
        const callId = part["tool_use_id"];
        const task = typeof callId === "string" ? going.get(callId) : undefined;
        if (task === undefined) continue;
        const answer = textIn(part["content"]);
        if (answer.startsWith(IN_BACKGROUND))
          going.set(task.callId, {
            ...task,
            task: NAMED.exec(answer)?.[1] ?? null,
          });
        else going.delete(task.callId);
      } else if (type === "text" && typeof part["text"] === "string") {
        const over = OVER.exec(part["text"])?.[1];
        if (over !== undefined) going.delete(over);
      }
    }
  }
  countItems(Math.max(before.length, going.size));
  for (const [callId, t] of going)
    if (were.get(callId) !== t) TasksSql.put(sql, ref, t);
  for (const callId of were.keys())
    if (!going.has(callId)) TasksSql.drop(sql, ref, callId);
}

/**
 * The subagents at work in `live`, for a page that says how its agent stands; null for none, and for whoever may
 * not read its conversation, which the words are from and each links to (TranscriptOps.readsFrom). None from before its
 * session last came up: those ended with the process that ran them.
 */
function tasksNow(
  access: Account.ContextAccess,
  live: Session.Val | undefined,
): Session.Tasks | null {
  if (live === undefined || live.state !== "running") return null;
  const { sql } = access.context;
  const { accountId, id } = live;
  const going = TasksSql.selectAll(sql, { accountId, session: id }).filter(
    (t) => t.at >= live.since,
  );
  if (going.length === 0) return null;
  const from = SessionSql.selectFrom(sql, { accountId, id });
  const chain = AgentsSql.selectTree(sql, accountId)?.chain ?? [];
  if (from === undefined || !TranscriptOps.readsFrom(access, chain, from))
    return null;
  return {
    count: going.length,
    longest: going
      .slice(0, MAX_SHOWN)
      .map(({ callId, words, at }) => ({ callId, words, at })),
  };
}

export { note, tasksNow as now };
