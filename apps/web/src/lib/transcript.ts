// A session's transcript (the harness's own log: Claude Code's .jsonl, one JSON object a line)
// read into rows a person can follow: what the session was told, what it said, and each tool it
// used, with the tool's answer folded under it. Pure: the session page renders it on the server and
// the Transcript island goes on from where that stopped.
import { asWritten } from "./as-written.ts";
import { bytes as bytesSaid } from "./format.ts";

type Json = Record<string, unknown>;

/** One part of a delivery: a message someone sent, or a subject githost says is the agent's. */
export type DeliveryPart =
  | {
      kind: "message";
      from: string;
      who: string;
      text: string;
      html?: string | undefined;
    }
  | {
      kind: "subject";
      text: string;
      href: string | null;
      /** What was said there, when the delivery quotes it. */
      quote?: string | undefined;
      html?: string | undefined;
    };

export type Row =
  /**
   * Who started the session, its goal, and what they said to it (the runner's own instructions left
   * out). Where a prompt saved before githostd quoted others' words can't say who wrote which, `by` is
   * null and `text` is the whole of it.
   */
  | {
      kind: "brief";
      n: number;
      at: number | null;
      by: string | null;
      again: boolean;
      /** What it was to do, and the words it was set with: null where it had none. */
      goal: string | null;
      text: string;
      html?: string | undefined;
      goalHtml?: string | undefined;
    }
  /** What githost delivered to it: messages from others, and subjects that became its business. */
  | {
      kind: "delivery";
      n: number;
      at: number | null;
      id: string;
      parts: DeliveryPart[];
    }
  /**
   * What githost said to it through a hook of githost's plugin, such as a Stop hook's answer that its goal isn't
   * called done. Claude Code's other hook output, like the rest of its bookkeeping, isn't shown.
   */
  | {
      kind: "githost";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** Its goal, set again while it ran. */
  | {
      kind: "goal";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** Words to the session from its person at its terminal (Remote Control), or anything else. */
  | {
      kind: "told";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** What the session said. */
  | {
      kind: "said";
      n: number;
      at: number | null;
      text: string;
      html?: string | undefined;
    }
  /** A tool it used: its name, one line saying what with, the input, and its answer when it came. */
  | {
      kind: "tool";
      n: number;
      at: number | null;
      id: string;
      name: string;
      what: string;
      input: string;
      result: string | null;
      /** The pictures in its answer: what it looked at. */
      pictures: readonly Picture[];
      error: boolean;
      resultAt: number | null;
    }
  /** Its thinking, folded. */
  | { kind: "thought"; n: number; at: number | null; text: string }
  /**
   * Anything else the harness logged worth a line (its context summarized, a line it couldn't read).
   * `kept`: where in githost's copy the marker of a span kept on the computer is, which a later page
   * may say was sent after all (`sentLater`). `held`: from here on nothing is sent, for a data rule's sake.
   */
  | {
      kind: "note";
      n: number;
      at: number | null;
      text: string;
      kept?: number | undefined;
      held?: true | undefined;
    }
  /**
   * Its machine stopped here, and came back with an older copy of the conversation: what's above may be
   * more than the agent remembers. `to`: when the last thing in that copy was said; null for not known.
   */
  | { kind: "back"; n: number; at: number | null; to: number | null };

/**
 * A picture the agent looked at, as its line names it (githost#764): the bytes are kept beside the conversation, and
 * may be gone, or never have come. `id` null: the line only says there was one. `size`: how large it is
 * drawn at its own size, where the line says, so the page holds its place.
 */
export interface Picture {
  id: string | null;
  size: { readonly width: number; readonly height: number } | null;
}

/** A tool's answer that came on a later page than the tool: the page that has the tool fills it. */
export interface Answer {
  id: string;
  result: string;
  pictures: readonly Picture[];
  error: boolean;
  at: number | null;
}

export interface Parsed {
  rows: Row[];
  /** A trailing partial line, to prefix to the next page. */
  rest: string;
  /** The number of the next line. */
  next: number;
  /** Answers to tools this page doesn't have (they were on an earlier page). */
  answers: Answer[];
  /** Spans kept on the computer and sent later, by where their marker is: its note says so. */
  sentLater: number[];
}

/**
 * What the page says where a span was kept on the computer: whether, and where, it went after all. Not
 * why: under a no, or on a plugin too old to send it, though they'd said yes (githost/githost#752).
 */
function keptText(first: boolean, sent: boolean): string {
  const where = sent
    ? "was sent later, and is at the end."
    : "was kept on the computer.";
  return first
    ? "This conversation began earlier. What was said before this " + where
    : "What was said here " + where;
}

/** What the page says where some of a conversation stayed on the computer for a data rule's sake. */
function heldText(whole: boolean, applies: boolean): string {
  // What still shows, so an empty page doesn't read as an agent that did nothing.
  const still = " The agent's comments, commits and spend still show.";
  if (applies)
    return (
      (whole ? "This conversation" : "The rest of this conversation") +
      " was kept on the computer, because the Claude account it ran on has a data rule, such as zero data retention." +
      still
    );
  // Said later, it's for what comes from then on.
  return (
    "What was said here was kept on the computer, because Claude Code there didn't say whether its Claude sign-in has a data rule, such as zero data retention. " +
    "It usually says when it's signed in with a Claude account. With an API key or a gateway, it may never say." +
    still
  );
}

/** `rows` with the notes of spans in `sent` saying they were sent later. */
export function sentOut(rows: Row[], sent: readonly number[]): Row[] {
  if (sent.length === 0) return rows;
  const later = new Set(sent);
  return rows.map((r) =>
    r.kind === "note" && r.kept !== undefined && later.has(r.kept)
      ? { ...r, text: keptText(r.kept === 0, true) }
      : r,
  );
}

const s = (v: unknown) => (typeof v === "string" ? v : "");
const t = (v: unknown) => {
  const n = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(n) ? null : n;
};

/** Text out of a message's content: a string, or blocks of which the text ones count. */
function textOf(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) =>
      typeof b === "object" && b !== null && (b as Json).type === "text"
        ? s((b as Json).text)
        : "",
    )
    .filter((x) => x !== "")
    .join("\n\n");
}

/** A path shown from the session's folder down. */
function rel(p: string, cwd: string): string {
  if (cwd !== "" && p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
  return p;
}

/** One line saying what a tool was used on. */
export function toolWhat(name: string, input: Json, cwd = ""): string {
  const first = (v: string) => v.split("\n")[0] ?? "";
  switch (name) {
    case "Bash":
      return first(s(input.command));
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return rel(
        s(input.file_path) !== "" ? s(input.file_path) : s(input.notebook_path),
        cwd,
      );
    case "Grep":
    case "Glob":
      return (
        s(input.pattern) +
        (s(input.path) !== "" ? ` in ${rel(s(input.path), cwd)}` : "")
      );
    case "WebFetch":
      return s(input.url);
    case "WebSearch":
      return s(input.query);
    case "Task":
    case "Agent":
      return s(input.description) !== ""
        ? s(input.description)
        : first(s(input.prompt));
    // Whom it's to is an id only Claude Code knows.
    case "SendMessage":
      return s(input.summary) !== ""
        ? s(input.summary)
        : first(s(input.message));
    case "AskUserQuestion": {
      const asked: unknown = Array.isArray(input.questions)
        ? input.questions[0]
        : undefined;
      return typeof asked === "object" && asked !== null
        ? first(s((asked as Json).question))
        : "";
    }
    case "TodoWrite":
      return Array.isArray(input.todos) ? `${input.todos.length} to-dos` : "";
  }
  for (const v of Object.values(input))
    if (typeof v === "string" && v !== "") return first(v);
  return "";
}

/**
 * The tool's name as a person reads it: Claude Code's own as it is, and an MCP tool as its server and
 * its name, "githost · send", so it reads as a tool of that server's. A plugin's server is named for
 * itself ("plugin_githost_githost" is githost), and claude.ai's connectors without the prefix.
 */
export function toolName(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m === null) return name;
  const server = m[1] ?? "";
  const shown = server.startsWith("plugin_")
    ? (server.split("_").at(-1) ?? server)
    : server.startsWith("claude_ai_")
      ? server.slice("claude_ai_".length)
      : server;
  return `${shown} · ${m[2] ?? ""}`;
}

/** A tool's own name, without its server: "send" for "githost · send". */
export function toolBase(shown: string): string {
  const at = shown.lastIndexOf(" · ");
  return at === -1 ? shown : shown.slice(at + 3);
}

/** How a call that came back as an error ended: Claude Code marks a person's no as an error too, and it isn't one. */
export type Ended = "failed" | "refused" | "unanswered";

/** What a person's no begins with: githost's plugin (register.ts `saidNo`), and Claude Code's own at the terminal. */
const NO = [
  "Your person said no to this on githost",
  "The user doesn't want to proceed with this tool use.",
];
/** What the plugin answers the agent's own question with, closed without an answer (register.ts `ownDecision`). */
const CLOSED = "Your person closed this question on githost";

/** How the call ended, where not well; null where it did, or hasn't yet. Only the start is read: a command prints anything. */
export function endedAs(
  call: Pick<Extract<Row, { kind: "tool" }>, "name" | "error" | "result">,
): Ended | null {
  if (!call.error) return null;
  const said = call.result ?? "";
  const no = NO.some((words) => said.startsWith(words));
  if (said.startsWith(CLOSED) || (no && call.name === "AskUserQuestion"))
    return "unanswered";
  return no ? "refused" : "failed";
}

/** A tool's answer in words. Its pictures are `picturesOf`. */
function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return (c as unknown[])
    .flatMap((b) => {
      const text =
        typeof b === "object" && b !== null ? s((b as Json).text) : "";
      return text === "" ? [] : [text];
    })
    .join("\n");
}

/** A picture's name: its bytes' SHA-256, in hex. */
export const PICTURE_ID = /^[0-9a-f]{64}$/;

const side = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** The pictures in a tool's answer. */
export function picturesOf(c: unknown): readonly Picture[] {
  if (!Array.isArray(c)) return [];
  return (c as unknown[]).flatMap((b) => {
    if (typeof b !== "object" || b === null || (b as Json).type !== "image")
      return [];
    const { picture, width: w, height: h } = b as Json;
    const width = side(w);
    const height = side(h);
    return [
      {
        id: PICTURE_ID.test(s(picture)) ? s(picture) : null,
        size:
          width === undefined || height === undefined
            ? null
            : { width, height },
      },
    ];
  });
}

// ---- what the session was told: the brief, deliveries, a goal, and the machinery around them ----

/** The runner's first words (crates/githostd runner.rs `prompt`): its own instructions, then the brief. */
const BEGIN =
  /^(?:Begin\. You are |You were stopped, and you're started again)/;
/** githost's plugin (plugins/githost/hooks/register.ts `renderPile`, `renderGoal`). A pile names its others after the first. */
const DELIVERY =
  /^githost delivery ([0-9a-zA-Z_-]+)(?: \(with [^)\n]*\))?:[^\n]*/;
const GOAL = /^githost goal \S+: /;
/** Claude Code's wrappers: slash commands, what they print, and its caveats. */
const MACHINE =
  /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>/;
/** A command its person typed there with `!`, and where what it printed starts. */
const TYPED = /^\s*<bash-(?:input|stdout|stderr)>/;
const PRINTED = /<bash-(?:stdout|stderr)>[\s\S]*$/;

/**
 * Text the session was given, without the reminders Claude Code puts before it. Only those: anywhere
 * else the same tag may be in somebody's words, and the agent read them, so they're shown.
 */
function unreminded(text: string): string {
  const reminder = /\s*<system-reminder>[\s\S]*?<\/system-reminder>/y;
  let at = 0;
  while (reminder.test(text)) at = reminder.lastIndex;
  return text.slice(at).trim();
}

/** What githost's plugin kept on a person's machine, said where it was (its `toldIn`). */
const keptBack = (text: string): string =>
  text
    .replaceAll(
      "<system-reminder></system-reminder>",
      "(Claude Code's own words here were kept on the machine.)",
    )
    .replace(
      "<bash-stdout></bash-stdout>",
      "(What a command printed here was kept on the machine.)",
    );

/** How its first line ends: what others wrote is quoted (runner.rs `QUOTED`). */
const QUOTED =
  "What others wrote for you is quoted below, each line after a >.";
const FROM = /^From (.+?), who started you( again)?:$/;

type Brief = {
  by: string | null;
  again: boolean;
  goal: string | null;
  text: string;
};

/**
 * The runner's first prompt: who started it, its goal, and their words; null when it isn't one. Without
 * the line that says others' words are quoted, nothing tells whose are whose: it's whole, naming nobody.
 */
export function briefOf(text: string): Brief | null {
  if (!BEGIN.test(text)) return null;
  const again = text.startsWith("You were stopped");
  const lines = text.split("\n");
  return (lines[0] ?? "").endsWith(QUOTED)
    ? quotedBrief(lines, again)
    : { by: null, again, goal: null, text: text.trim() };
}

/**
 * A prompt whose others' words are each line after a `>`: what isn't quoted is the runner's own, so a
 * goal or a brief is the quote after the runner's line that says whose it is.
 */
function quotedBrief(lines: readonly string[], again: boolean): Brief {
  const quote = (at: number): string => {
    const out: string[] = [];
    for (let i = at; i < lines.length && /^>( |$)/.test(lines[i] ?? ""); i++)
      out.push((lines[i] ?? "").replace(/^> ?/, ""));
    return out.join("\n").trim();
  };
  let goal: string | null = null;
  let brief: { by: string; again: boolean; text: string } | null = null;
  for (const [i, line] of lines.entries()) {
    if (goal === null && line.startsWith("Your goal")) {
      const head = line.replace(/^Your goal[:,] ?/, "").replace(/[.:]$/, "");
      goal = line.endsWith(":") ? `${head}:\n\n${quote(i + 1)}` : head;
    }
    const m = FROM.exec(line);
    if (brief === null && m !== null && lines[i - 1] === "")
      brief = { by: m[1] ?? "", again: m[2] !== undefined, text: quote(i + 1) };
  }
  return {
    by: brief?.by ?? null,
    again: brief?.again ?? again,
    goal,
    text: brief?.text ?? "",
  };
}

/** A line of githost's own words, with control characters made spaces: "> " quoting removed. */
const unquote = (line: string): string => line.replace(/^\s*>\s?/, "");

/** A delivery's parts: each message whole, and each subject as githost said it, with its link. */
export function deliveryOf(
  text: string,
): { id: string; parts: DeliveryPart[] } | null {
  const head = DELIVERY.exec(text);
  if (head === null) return null;
  const parts: DeliveryPart[] = [];
  let msg: Extract<DeliveryPart, { kind: "message" }> | null = null;
  let subject: Extract<DeliveryPart, { kind: "subject" }> | null = null;
  let quoted: string[] = [];
  const close = () => {
    if (msg !== null) parts.push({ ...msg, text: quoted.join("\n").trim() });
    const quote = quoted.join("\n").trim();
    if (subject !== null && quote !== "") subject.quote = quote;
    msg = null;
    subject = null;
    quoted = [];
  };
  for (const line of text.slice(head[0].length).split("\n")) {
    const from =
      /^- Message from (.+?) \(([^)]*)\)(?: \(meant for [^)]*\))?(?:, sent (.+))?:\s*$/.exec(
        line,
      );
    if (from !== null) {
      close();
      msg = {
        kind: "message",
        from: from[1] ?? "",
        who: from[2] ?? "",
        text: "",
      };
      continue;
    }
    if ((msg !== null || subject !== null) && /^\s+>/.test(line)) {
      quoted.push(unquote(line));
      continue;
    }
    if (line.startsWith("- ")) {
      close();
      const read = / Read: (https?:\/\/\S+)\s*$/.exec(line);
      subject = {
        kind: "subject",
        text: (read !== null ? line.slice(0, read.index) : line)
          .slice(2)
          .trim(),
        href: read?.[1] ?? null,
      };
      parts.push(subject);
      continue;
    }
    if ((msg !== null || subject !== null) && line.trim() === "")
      quoted.push("");
  }
  close();
  return { id: head[1] ?? "", parts };
}

/** A goal set while it ran, as the plugin said it, its quoting taken off. */
function goalOf(text: string): string | null {
  if (!GOAL.test(text)) return null;
  const said = text.replace(GOAL, "");
  return said
    .split("\n")
    .map((l) => unquote(l))
    .join("\n")
    .replace(/^your goal is now /, "")
    .trim();
}

/**
 * What a plugin's prompt said, out of the words Claude Code puts around it. That's how a delivery that wakes
 * an idle session, or reaches one between its steps, arrives. Null for anything else, the same words partly
 * there included: somebody may have written them.
 */
const PLUGIN =
  /^The [\w.-]+ plugin sent a message[^\n]*:\s*\n([\s\S]*?)\n\s*This is how Claude Code surfaces [\s\S]*$/;

/**
 * A hook's feedback as Claude Code logs it ("Stop hook feedback:\n…"); githost's own starts "githost:". Claude
 * Code's line doesn't name the plugin whose hook it was, so any hook's words starting "githost:" show as
 * githost's. That's deliberate: nothing in the line tells them apart, and it's the agent's own page.
 */
const HOOK_FEEDBACK = /^[A-Za-z]+ hook feedback:\n/;
const GITHOST_SAID = /^githost:\s*/;

/** githost's words in a hook's feedback, without either prefix and starting as a sentence; null for anyone else's. */
function githostSaid(text: string): string | null {
  const body = text.replace(HOOK_FEEDBACK, "");
  if (!GITHOST_SAID.test(body)) return null;
  const words = body.replace(GITHOST_SAID, "").trim();
  return words === "" ? null : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * What somebody wrote to an agent, out of how it reached it: githost's plugin and Claude Code each put words around a
 * message. Null where nobody wrote any of it: a reminder of githost's own, or news of an issue.
 */
export function wordsTold(text: string): string | null {
  const row = toldRow(text, 0, null);
  if (row === null) return null;
  if (row.kind !== "delivery") return "text" in row ? row.text : null;
  const said = row.parts.flatMap((p) => (p.kind === "message" ? [p.text] : []));
  return said.length === 0 ? null : said.join("\n\n");
}

/** A row for words the session was given at line `n`, or null for machinery. */
function toldRow(text: string, n: number, at: number | null): Row | null {
  const given = asWritten(unreminded(text));
  const plugin = PLUGIN.exec(given)?.[1]?.trim();
  const words = plugin ?? given;
  if (words === "" || MACHINE.test(words)) return null;
  // The plugin asking what it's on, or saying its role: between the two of them, and its answer shows.
  if (plugin?.startsWith("githost: ") === true) return null;
  // What it printed is its person's: the command is shown.
  if (TYPED.test(words))
    return {
      kind: "told",
      n,
      at,
      text: words
        .replace(
          PRINTED,
          "\n(What it printed isn't shown. Claude's answer may repeat it.)",
        )
        .replace(
          /<bash-input>([\s\S]*)<\/bash-input>/,
          (_m, c: string) => `! ${c.trim()}`,
        )
        .trim(),
    };
  const d = deliveryOf(words);
  if (d !== null) return { kind: "delivery", n, at, id: d.id, parts: d.parts };
  const g = goalOf(words);
  if (g !== null) return { kind: "goal", n, at, text: g };
  const b = briefOf(words);
  if (b !== null) return { kind: "brief", n, at, ...b };
  return { kind: "told", n, at, text: keptBack(words) };
}

/**
 * Read `text` (whole lines, plus a partial one kept for later) into rows, numbering lines from
 * `from`. `open` holds tool rows still waiting for their answer, by tool id, across pages: an answer
 * on a later page fills its row in place; one whose tool this reader never saw is in `answers`.
 * `start` is where `text` is in githost's copy, in bytes.
 */
export function parse(
  text: string,
  from = 1,
  open: Map<string, Extract<Row, { kind: "tool" }>> = new Map(),
  start = 0,
): Parsed {
  const parts = text.split("\n");
  const rest = parts.pop() ?? "";
  const rows: Row[] = [];
  const answers: Answer[] = [];
  const sentLater: number[] = [];
  const bytes = new TextEncoder();
  let offset = start;
  /** Deliveries shown: one that entered a running turn is logged again when it's taken. */
  const delivered = new Set<string>();
  let n = from;
  for (const line of parts) {
    const here = n++;
    const lineAt = offset;
    offset += bytes.encode(line).byteLength + 1;
    if (line.trim() === "") continue;
    let o: Json;
    try {
      o = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const at = t(o.timestamp);
    const cwd = s(o.cwd);
    const msg = (
      typeof o.message === "object" && o.message !== null ? o.message : {}
    ) as Json;
    const type = s(o.type);
    const push = (r: Row | null) => {
      if (r === null) return;
      if (r.kind === "delivery") {
        if (delivered.has(r.id)) return;
        delivered.add(r.id);
      }
      rows.push(r);
    };
    if (type === "user") {
      const c = msg.content;
      if (
        Array.isArray(c) &&
        c.some(
          (b) =>
            typeof b === "object" &&
            b !== null &&
            (b as Json).type === "tool_result",
        )
      ) {
        for (const b of c as Json[]) {
          if (b.type !== "tool_result") continue;
          const id = s(b.tool_use_id);
          const row = open.get(id);
          const result = resultText(b.content);
          const pictures = picturesOf(b.content);
          const error = b.is_error === true;
          if (row !== undefined) {
            row.result = result;
            row.pictures = pictures;
            row.error = error;
            row.resultAt = at;
            open.delete(id);
          } else answers.push({ id, result, pictures, error, at });
        }
        continue;
      }
      if (o.isMeta === true) {
        const said = o.hookText === true ? githostSaid(textOf(c)) : null;
        if (said !== null) push({ kind: "githost", n: here, at, text: said });
        continue;
      }
      if (o.isCompactSummary === true) {
        rows.push({
          kind: "note",
          n: here,
          at,
          text: "Its context was full, so it was summarized, and the session went on.",
        });
        continue;
      }
      push(toldRow(textOf(c), here, at));
      continue;
    }
    if (type === "attachment") {
      // A delivery that came while it worked: Claude Code puts it in the running turn.
      const a = (
        typeof o.attachment === "object" && o.attachment !== null
          ? o.attachment
          : {}
      ) as Json;
      if (a.type === "queued_command" && typeof a.prompt === "string")
        push(toldRow(a.prompt, here, at));
      continue;
    }
    if (type === "assistant") {
      const c = Array.isArray(msg.content) ? (msg.content as Json[]) : [];
      for (const b of c) {
        // Claude Code's own line, not the agent's, when it opens a conversation cut off mid-turn (githost#742).
        if (
          b.type === "text" &&
          msg.model === "<synthetic>" &&
          s(b.text).trim() === "No response requested."
        )
          continue;
        if (b.type === "text" && s(b.text).trim() !== "")
          rows.push({ kind: "said", n: here, at, text: s(b.text) });
        else if (b.type === "thinking" && s(b.thinking).trim() !== "")
          rows.push({ kind: "thought", n: here, at, text: s(b.thinking) });
        else if (b.type === "tool_use") {
          const input = (
            typeof b.input === "object" && b.input !== null ? b.input : {}
          ) as Json;
          const name = s(b.name);
          // A subagent's answer to whoever started it, which it gives with a call: its last words.
          if (name === "SubagentHandback" && s(input.message).trim() !== "") {
            rows.push({ kind: "said", n: here, at, text: s(input.message) });
            continue;
          }
          const row: Extract<Row, { kind: "tool" }> = {
            kind: "tool",
            n: here,
            at,
            id: s(b.id),
            name: toolName(name),
            what: toolWhat(name, input, cwd),
            input: JSON.stringify(input, null, 2),
            result: null,
            pictures: [],
            error: false,
            resultAt: null,
          };
          rows.push(row);
          open.set(row.id, row);
        }
      }
      continue;
    }
    if (type === "githost") {
      // githost's plugin, where it kept part of a conversation on the person's computer
      // (plugins/githost/hooks/register.ts KEPT_BEFORE, LATE_FROM, NOTE_TOO_LONG). Said in githost's own words,
      // never the line's.
      if (o.kept === "before-yes")
        rows.push({
          kind: "note",
          n: here,
          at,
          text: keptText(lineAt === 0, false),
          kept: lineAt,
        });
      // githost-runner, where a rule on the person's Claude account keeps what's said there
      // (crates/githostd/src/runner.rs say_held).
      else if (o.kept === "data-rule" || o.kept === "rules-unknown")
        rows.push({
          kind: "note",
          n: here,
          at,
          text: heldText(lineAt === 0, o.kept === "data-rule"),
          held: true,
        });
      // What was kept, sent after all once earlier conversations were chosen too (lateFrom,
      // lateNext, LATE_TO), each naming the marker whose span follows.
      else if (o.late === "from" || o.late === "next") {
        if (typeof o.kept === "number") sentLater.push(o.kept);
        if (o.late === "from")
          rows.push({
            kind: "note",
            n: here,
            at,
            text: "Sent later: what follows was said earlier.",
          });
      } else if (o.late === "to")
        rows.push({
          kind: "note",
          n: here,
          at,
          text: "That's the end of what was sent later.",
        });
      // githost-runner's own (crates/githostd runner.rs went_back_line).
      else if (typeof o.left_out === "number")
        rows.push({
          kind: "note",
          n: here,
          at,
          text: `This is too long to keep whole: ${bytesSaid(o.left_out)} is left out here.`,
        });
      else if (typeof o.back === "string")
        rows.push({ kind: "back", n: here, at, to: t(o.back) });
      else if (typeof o.note === "string")
        rows.push({
          kind: "note",
          n: here,
          at,
          text: "A line too long to send stayed on the computer.",
        });
      continue;
    }
    if (type === "summary") continue;
    if (type === "system" && s(o.subtype) === "compact_boundary")
      rows.push({
        kind: "note",
        n: here,
        at,
        text: "Its context was full, so it was summarized, and the session went on.",
      });
    // Other bookkeeping (file snapshots, queue operations, the harness's own notes) isn't shown.
  }
  return { rows: sentOut(rows, sentLater), rest, next: n, answers, sentLater };
}

/** The words in a row that are Markdown, in order, and where to put each one's HTML. */
export function markdownOf(
  rows: readonly Row[],
): { text: string; set: (html: string | undefined) => void }[] {
  const out: { text: string; set: (html: string | undefined) => void }[] = [];
  for (const r of rows) {
    if (
      r.kind === "said" ||
      r.kind === "told" ||
      r.kind === "brief" ||
      r.kind === "goal" ||
      r.kind === "githost"
    ) {
      if (r.text.trim() !== "")
        out.push({
          text: r.text,
          set: (h) => {
            r.html = h;
          },
        });
      if (r.kind === "brief" && r.goal !== null && r.goal.trim() !== "") {
        const b = r;
        out.push({
          text: r.goal,
          set: (h) => {
            b.goalHtml = h;
          },
        });
      }
    } else if (r.kind === "delivery")
      for (const p of r.parts)
        if (p.kind === "message" ? p.text.trim() !== "" : p.quote !== undefined)
          out.push({
            text: p.kind === "message" ? p.text : (p.quote ?? ""),
            set: (h) => {
              p.html = h;
            },
          });
  }
  return out;
}

/** "0:42", "12:05", "1:02:05": how far into the session `at` is. */
export function into(at: number | null, start: number): string {
  if (at === null) return "";
  const d = Math.max(0, Math.round((at - start) / 1000));
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  const sec = d % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** An act of the session's, placed on the transcript after the row it follows (placeActs). */
export interface Act {
  at: number;
  /** "pushed", "commented on", … */
  verb: string;
  /** What it acted on, in words, and where it is. */
  what: string;
  href: string;
  /** A short commit id or a ref, shown in mono after it. */
  code?: string | undefined;
  /** What it said there, in a few words: a comment's or a review's opening, as plain text. */
  said?: string | undefined;
  icon:
    | "git-commit"
    | "comment"
    | "git-pull-request"
    | "issue-closed"
    | "issue-opened"
    | "check-circle"
    | "git-merge";
}

/**
 * Whether an act at `at` is this session's. A push made with a session token records its session
 * page as its provenance (docs/api/provenance.md "Provenance"), and that decides, whenever it came.
 * Anything else (a comment, a push naming no session or another kind of session) counts if it
 * happened while this session ran, by githost's clock.
 */
export function ownAct(
  at: number,
  session: string | null,
  s: { start: number; end: number | null; url: string },
): boolean {
  if (session !== null && SESSION_PAGE.test(pathOf(session)))
    return sameSession(session, s.url);
  return at >= s.start && (s.end === null || at <= s.end);
}

// A session's page, its agent's login either encoded (`ada%2Fada-runs`, as githost's web links it) or
// with its slash as is (`ada/ada-runs`, as provenance writes it): compared decoded.
const SESSION_PAGE = /^\/agents\/.+\/sessions\/[0-9a-f]{20}\/?$/;
const pathOf = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url, "http://x").pathname).replace(
      /\/$/,
      "",
    );
  } catch {
    return "";
  }
};

/** Whether a session URL names this session's page (on whatever host wrote it). */
export function sameSession(url: string, page: string): boolean {
  const p = pathOf(url);
  return p !== "" && p === pathOf(page);
}

/**
 * Most of a transcript one page holds, read on from where it starts: past it the island stops reading
 * and links the page that goes on from there, so no page grows with its session.
 */
export const HOLD_BYTES = 4 << 20;

/** Whether a page that starts at byte `from` takes the chunk at byte `at`. */
export const holds = (from: number, at: number): boolean =>
  at - from < HOLD_BYTES;

/**
 * Where a page shows a session's acts, oldest first: each after the last row before it, by githost's
 * clock. `first`: those before the page's first row, from `since` on (the page before this one ended
 * there; null for none, since what came earlier is that page's). `more`: there are rows past these, so
 * an act after the last one waits for them rather than gathering at the end.
 */
export function placeActs<A extends { readonly at: number }>(
  rows: readonly Row[],
  acts: readonly A[],
  { since, more }: { readonly since: number | null; readonly more: boolean },
): { readonly first: A[]; readonly after: Map<Row, A[]> } {
  const sorted = [...acts].sort((a, b) => a.at - b.at);
  const first: A[] = [];
  const after = new Map<Row, A[]>();
  let i = 0;
  let last: Row | null = null;
  const put = (act: A) => {
    if (last === null) {
      if (since !== null && act.at >= since) first.push(act);
      return;
    }
    const there = after.get(last);
    if (there === undefined) after.set(last, [act]);
    else there.push(act);
  };
  for (const r of rows) {
    if (r.at === null) continue;
    while (i < sorted.length && sorted[i]!.at < r.at) put(sorted[i++]!);
    last = r;
  }
  if (last !== null && !more) while (i < sorted.length) put(sorted[i++]!);
  return { first, after };
}

/** How long after a session ended its computer may still be sending the last of it. */
const LAST_SENT_MS = 10 * 60_000;

/**
 * What a page read to its end says of a session that's over. `complete`: its computer closed the transcript, so
 * this is all of it. Never closed, its last words may be nowhere but on that computer (githost/githost#858).
 */
export function endedWords(
  complete: boolean,
  endedAt: number | null,
  part: boolean,
  now: number,
): string {
  const over = "The session has ended.";
  if (complete)
    return `${over} ${part ? "That's the end of it." : "This is all of it."}`;
  return endedAt !== null && now - endedAt > LAST_SENT_MS
    ? `${over} The end of the conversation may not have reached githost.`
    : over;
}
