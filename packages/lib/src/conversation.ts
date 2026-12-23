// What githost keeps of a session's transcript: the conversation as the session page shows it, and
// nothing else in the harness's file. `conversation` is the rule githost's plugin sends by
// (plugins/githost/hooks/register.ts, which keeps its own copy, as it imports nothing), held to it by
// plugins/githost/test/transcript.test.ts. Here it's applied to bytes in place (`keepConversation`), so every
// offset in a transcript stays what its sender says it is.

import { isImageType } from "./image-type.ts";

const isObj = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Claude Code's own wrappers, as the page knows them (its MACHINE): a slash command and what it
 * printed, which was for the person (/status has their account), and a background task's return.
 */
const MACHINERY =
  /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>/;
/** What this plugin itself wrote (renderPile, renderGoal, renderNudge): others' words, quoted line by line. */
const DELIVERED = /^githost(?::| (?:delivery|goal|role|budget) )/;
/** What says, in the page's row, that something was kept here. */
const KEPT_REMINDER = "<system-reminder></system-reminder>";
const KEPT_OUTPUT = "<bash-stdout></bash-stdout>";

/** Claude Code's word that something it ran in the background is over: which call started that, and how it ended. */
const OVER =
  /^<task-notification>[\s\S]*?<tool-use-id>([\w-]+)<\/tool-use-id>[\s\S]*?<status>(\w+)<\/status>/;

/** What's kept of Claude Code's own words: only that something it ran is over, for the agent's page (#884). */
function overIn(words: string): string {
  const [, call, status] = OVER.exec(words) ?? [];
  return call === undefined || status === undefined
    ? ""
    : `<task-notification><tool-use-id>${call}</tool-use-id><status>${status}</status></task-notification>`;
}

/**
 * Words the agent was given, without Claude Code's own; empty where they're all its own. The reminders
 * before them go unsaid, as on the page. Further on, a tag is Claude Code's or in somebody's words:
 * - in what this plugin wrote, every line of theirs starts with a quote's mark or a dash, so only one
 *   that starts a line is Claude Code's, and their words go whole;
 * - anywhere else it can't be told, so it's kept here, and the row says so.
 * What a command typed with `!` printed stays too, from where it starts: people sign in to things that
 * way, and an output can hold any text, these tags as well, or be cut short.
 */
function toldIn(text: string): string {
  const reminder = /\s*<system-reminder>[\s\S]*?<\/system-reminder>/y;
  let at = 0;
  while (reminder.test(text)) at = reminder.lastIndex;
  const words = text.slice(at).trim();
  if (MACHINERY.test(words)) return overIn(words);
  const tags = DELIVERED.test(words)
    ? /(?<=\n)<(?:system-reminder|bash-stdout|bash-stderr)>/g
    : /<(?:system-reminder|bash-stdout|bash-stderr)>/g;
  const close = "</system-reminder>";
  let out = "";
  at = 0;
  for (const m of words.matchAll(tags)) {
    if (m.index < at) continue;
    out += words.slice(at, m.index);
    if (m[0] !== "<system-reminder>") return out + KEPT_OUTPUT;
    out += KEPT_REMINDER;
    const end = words.indexOf(close, m.index);
    if (end < 0) return out;
    at = end + close.length;
  }
  return out + words.slice(at);
}

/**
 * An image in a tool's answer: which picture it was (githost/githost#764), by the SHA-256 of its bytes, which
 * are never in the line. Where a line says none, or anything that isn't one, only that an image was there.
 */
function pictureOf(b: Readonly<Record<string, unknown>>): object {
  const { type, picture, media_type, bytes, width, height } = b;
  const isSize = (n: unknown): boolean =>
    Number.isSafeInteger(n) && Number(n) > 0;
  if (
    typeof picture !== "string" ||
    !/^[0-9a-f]{64}$/.test(picture) ||
    typeof media_type !== "string" ||
    !isImageType(media_type) ||
    !isSize(bytes)
  )
    return { type };
  return {
    type,
    picture,
    media_type,
    bytes,
    ...(isSize(width) && isSize(height) ? { width, height } : {}),
  };
}

/** A tool's answer as the page shows it: its text, and which picture was where. */
function answerOf(content: unknown): unknown {
  if (!Array.isArray(content))
    return typeof content === "string" ? content : "";
  return content.flatMap((b: unknown) =>
    !isObj(b)
      ? []
      : b.type === "image"
        ? [pictureOf(b)]
        : typeof b.text === "string"
          ? [{ type: "text", text: b.text }]
          : [],
  );
}

/** One part of a message, with only the fields the page shows; undefined for a part it doesn't. */
function partOf(b: unknown): object | undefined {
  if (!isObj(b)) return undefined;
  const { type } = b;
  if (type === "text" && typeof b.text === "string")
    return { type, text: b.text };
  if (type === "thinking" && typeof b.thinking === "string")
    return { type, thinking: b.thinking };
  if (type === "tool_use")
    return { type, id: b.id, name: b.name, input: b.input };
  if (type === "tool_result")
    return {
      type,
      tool_use_id: b.tool_use_id,
      ...("is_error" in b ? { is_error: b.is_error === true } : {}),
      content: answerOf(b.content),
    };
  return undefined;
}

/**
 * The plugin's own line, where part of a conversation stayed on the computer or was sent later; or
 * githost-runner's: where the machine came back on an older save (`back`), or how much of a subagent's long
 * conversation is left out there (`left_out`, bytes).
 */
function noteOf(line: Readonly<Record<string, unknown>>): object | undefined {
  const { type, late, kept, note, back, left_out } = line;
  if (typeof late === "string")
    return typeof kept === "number" ? { type, late, kept } : { type, late };
  if (typeof kept === "string") return { type, kept };
  if (typeof back === "string") return { type, back };
  if (typeof left_out === "number") return { type, left_out };
  return typeof note === "string" ? { type, note } : undefined;
}

/** Whether a hook's words to the agent are githost's, as the page tells them (its `githostSaid`). */
const saidByGithost = (parts: readonly object[]): boolean =>
  parts.length > 0 &&
  parts.every(
    (p) =>
      "text" in p &&
      typeof p.text === "string" &&
      /^(?:[A-Za-z]+ hook feedback:\n)?githost:/.test(p.text),
  );

/**
 * What's kept of a line of Claude Code's file: what githost's session page shows of it, and nothing
 * else (apps/web/src/lib/transcript.ts). Undefined for a line it shows nothing of. What's kept is built
 * from the fields named here, so a type or field a later Claude Code adds isn't kept until it's named.
 */
function conversation(line: unknown): object | undefined {
  if (!isObj(line)) return undefined;
  const { type, timestamp, cwd } = line;
  const when = { type, timestamp, cwd };
  if (type === "githost") return noteOf(line);
  if (type === "system")
    return line.subtype === "compact_boundary"
      ? { ...when, subtype: line.subtype }
      : undefined;
  if (type === "attachment") {
    const a = line.attachment;
    if (
      !isObj(a) ||
      a.type !== "queued_command" ||
      typeof a.prompt !== "string"
    )
      return undefined;
    const prompt = toldIn(a.prompt);
    return prompt === ""
      ? undefined
      : { ...when, attachment: { type: a.type, prompt } };
  }
  if ((type !== "user" && type !== "assistant") || !isObj(line.message))
    return undefined;
  const said = line.message.content;
  // A person's words as a string stay one: as a list of parts they could be longer than their line.
  if (type === "user" && typeof said === "string") {
    if (line.isMeta === true)
      return line.hookText === true &&
        saidByGithost([{ type: "text", text: said }])
        ? { ...when, isMeta: true, hookText: true, message: { content: said } }
        : undefined;
    if (line.isCompactSummary === true)
      return { ...when, isCompactSummary: true, message: { content: "" } };
    const text = toldIn(said);
    return text === "" ? undefined : { ...when, message: { content: text } };
  }
  const parts = (
    Array.isArray(said) ? said : [{ type: "text", text: said }]
  ).flatMap((b: unknown) => partOf(b) ?? []);
  const answers = parts.filter((p) => isObj(p) && p.type === "tool_result");
  let content: object[] = parts;
  if (type === "user") {
    if (answers.length > 0) content = answers;
    // Claude Code's own words to the model, but for githost's, which its hooks say through it.
    else if (line.isMeta === true)
      return line.hookText === true && saidByGithost(parts)
        ? { ...when, isMeta: true, hookText: true, message: { content } }
        : undefined;
    else if (line.isCompactSummary === true)
      return { ...when, isCompactSummary: true, message: { content: "" } };
    else
      content = parts.flatMap((p) => {
        const text =
          "text" in p && typeof p.text === "string" ? toldIn(p.text) : "";
        return text === "" ? [] : [{ type: "text", text }];
      });
  }
  return content.length === 0 ? undefined : { ...when, message: { content } };
}

/** A letter or digit of any script, with what a name in an address may hold beside them. */
const NAME = "(?:[\\p{L}\\p{N}\\p{M}_.+-]|%(?!40)[0-9a-f]{2})";
const LABEL = "(?:[\\p{L}\\p{N}\\p{M}-]|%(?!40)[0-9a-f]{2})";
/**
 * An email address, anyone's: nobody reading what an agent did needs one.
 * `git@host` is how a repository is named, and no one's address.
 */
const EMAIL = new RegExp(
  "(?:(?<=\\\\[bfnrt])|(?<![\\p{L}\\p{N}\\p{M}_.%+\\\\-]))(?!git(?:@|%40))" +
    `${NAME}+(?:'${NAME}+)?(?:@|%40|\\\\+u0040)(?:${LABEL}+\\.)+\\p{L}[\\p{L}\\p{N}\\p{M}-]+`,
  "giu",
);

const LINE_END = 0x0a;
const SPACE = 0x20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `text` as JSON, or undefined. */
function parsed(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** What's kept of one whole line, as bytes no longer than it was; undefined for nothing. */
function keptOf(line: Uint8Array): Uint8Array | undefined {
  const kept = conversation(parsed(decoder.decode(line)));
  if (kept === undefined) return undefined;
  const bytes = encoder.encode(
    JSON.stringify(kept).replace(EMAIL, (m) =>
      "*".repeat(encoder.encode(m).length),
    ),
  );
  // Written out again it can be longer, as where a tag cut short is closed: then none of it is kept.
  return bytes.length <= line.length ? bytes : undefined;
}

/**
 * The conversation in `bytes`, lines of a transcript, at the same length: each line holds what's kept of it,
 * then spaces, and one with nothing to keep is all spaces. A line is judged whole, so one cut by either
 * end of `bytes` keeps nothing: `midLine` says they begin inside one.
 */
function keepConversation(bytes: Uint8Array, midLine: boolean): Uint8Array {
  const out = new Uint8Array(bytes.length).fill(SPACE);
  let from = 0;
  if (midLine) from = bytes.indexOf(LINE_END);
  if (from < 0) return out;
  for (;;) {
    const end = bytes.indexOf(LINE_END, from);
    if (end < 0) return out;
    out[end] = LINE_END;
    const kept = keptOf(bytes.subarray(from, end));
    if (kept !== undefined) out.set(kept, from);
    from = end + 1;
  }
}

export { conversation, keepConversation };
