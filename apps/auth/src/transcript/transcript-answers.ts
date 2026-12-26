// What an agent answered to a message a person sent it (githost/githost#874). It answers where it was spoken to,
// in its session, so the page the message was written on finds the answer here.
//
// As a part of the conversation is stored, the messages it gave the agent are noted, with where the agent's
// words after each are: the first it said before using a tool, and the last of that turn. Only places are kept.
// The words are read from the transcript when they're asked for, so what may be read, what was written over and
// what's gone are the transcript's own to say.
import type { R2Bucket, SqlStorage } from "@cloudflare/workers-types";
import type * as Session from "../session/session.ts";
import type * as Transcript from "./transcript.ts";
import { GOAL_REMINDER, REMINDER } from "./reminders.ts";
import * as AnswersSql from "./transcript-answers-sql.ts";
import * as TranscriptSql from "./transcript-sql.ts";

const NEWLINE = 0x0a;
/** Most messages one append notes: a turn is given a few, and what's past this keeps only its link. */
const MAX_GIVEN = 20;
/** The longest line an answer is read back from. An agent's words are a few KB. */
const MAX_LINE = 256 << 10;
/** An answer's words as they're given, in characters: the rest is in the session. */
const MAX_WORDS = 1200;

/** What githost's plugin puts at the start of a delivery: the ids it carries, 12 digits a line of it. */
const DELIVERY =
  /(?:^|\n)githost delivery ([0-9a-f]{12,}(?: \(with [0-9a-f]{12,}(?:, [0-9a-f]{12,})*\))?)/g;
const LINE_DIGITS = 12;
/** The digits that name a line's ring; the others say what it said. The Inbox keeps the same with the message. */
const RING_DIGITS = 8;
/** Claude Code's word that something in the background is over, as githost keeps it: nothing the agent was given. */
const OVER = "<task-notification><tool-use-id>";
/** A person's message in a delivery. Every line of anybody's words is quoted, so none can start like this. */
const FROM_PERSON =
  /(?:^|\n)- Message from [^\n]+ \((?:your person|a person, not yours)\)/;
/** Claude Code's own line where it goes on with a conversation cut off mid-turn, and not the agent's. */
const NOTHING_ASKED = "No response requested.";

/**
 * What a call of the agent's comes back with where its person answered it on githost: their no (githost's plugin,
 * register.ts `saidNo` and `ownDecision`), and Claude Code's own words with answers to its question. Whatever else
 * begins so is noted for nothing: only an answer kept as a message is ever asked about, by its own call.
 */
const ANSWERED = [
  "Your person said no to this on githost",
  "Your person closed this question on githost",
  "Your questions have been answered",
  // One with words of the person's own.
  "The user answered: ",
];

/**
 * An answer that came as a call's own result has no delivery, so this stands for one, made from the call's id: the
 * message it's kept as says the same (question-reply-ops.ts). FNV-1a, in a ring's 8 digits.
 */
function deliveryOfCall(call: string): string {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(call))
    h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h.toString(16).padStart(RING_DIGITS, "0");
}

/** A tool's answer in words, by its start. */
const beginningOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? textIn(content.filter(isObj))
      : "";

/** Of the pictures its tools gave it after a message, how many are kept with its answer: the last. */
const PICTURES_KEPT = 3;

const PICTURE_ID = /^[0-9a-f]{64}$/;

/** The pictures in what a tool came back with, as conversation.ts keeps them. */
const picturesIn = (content: unknown): readonly AnswersSql.Picture[] =>
  (Array.isArray(content) ? content.filter(isObj) : []).flatMap((p) => {
    const { type, picture: id, width, height } = p;
    if (type !== "image" || typeof id !== "string" || !PICTURE_ID.test(id))
      return [];
    return [
      typeof width === "number" && typeof height === "number"
        ? { id, width, height }
        : { id },
    ];
  });

/** With `more` after them. One looked at again is only the newer. */
function withPictures(
  before: AnswersSql.Pictures | null,
  more: readonly AnswersSql.Picture[],
): AnswersSql.Pictures {
  let { count, newest } = before ?? { count: 0, newest: [] };
  for (const p of more) {
    const others = newest.filter((o) => o.id !== p.id);
    if (others.length === newest.length) count++;
    newest = [...others, p].slice(-PICTURES_KEPT);
  }
  return { count, newest };
}

/** What a line of the conversation means for what's waiting for an answer. */
type Step =
  | {
      readonly kind: "given";
      /** The rings of every delivery in it. */
      readonly rings: readonly string[];
      readonly byPerson: boolean;
      /** It began a turn; else it came in the middle of one. */
      readonly turn: boolean;
      readonly at: number | null;
    }
  | { readonly kind: "said"; readonly place: AnswersSql.Place }
  | { readonly kind: "worked" }
  | {
      readonly kind: "looked";
      readonly pictures: readonly AnswersSql.Picture[];
    }
  /** From here it stays on its computer (githost/githost#987). */
  | { readonly kind: "kept-back" };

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

/** A message's parts, its words alone counted as one. */
function partsOf(
  message: unknown,
): readonly Readonly<Record<string, unknown>>[] {
  const content = isObj(message) ? message["content"] : undefined;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter(isObj) : [];
}

const textIn = (parts: readonly Readonly<Record<string, unknown>>[]): string =>
  parts
    .flatMap((p) =>
      p["type"] === "text" && typeof p["text"] === "string" ? [p["text"]] : [],
    )
    .join("\n\n")
    .trim();

/**
 * githost-runner's own line where the conversation stays on its computer, for a data rule or for not knowing of
 * one (crates/githostd/src/said.rs). The plugin's, from before somebody said yes, is of what was said before.
 */
const keepsBack = (line: Readonly<Record<string, unknown>>): boolean =>
  line["type"] === "githost" &&
  (line["kept"] === "data-rule" || line["kept"] === "rules-unknown");

/** When a line was written, by the clock where it was; undefined where it doesn't say. */
function writtenAt(
  line: Readonly<Record<string, unknown>>,
): number | undefined {
  const { timestamp } = line;
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** The agent's words in a line; "" for none. */
function wordsIn(line: Readonly<Record<string, unknown>>): string {
  if (line["type"] !== "assistant") return "";
  const text = textIn(partsOf(line["message"]));
  return text === NOTHING_ASKED ? "" : text;
}

const ringsIn = (text: string): string[] => [
  ...new Set(
    [...text.matchAll(DELIVERY)].flatMap((m) =>
      (m[1] ?? "")
        .split(/[^0-9a-f]+/)
        .flatMap((id) =>
          Array.from({ length: Math.floor(id.length / LINE_DIGITS) }, (_, i) =>
            id.slice(i * LINE_DIGITS, i * LINE_DIGITS + RING_DIGITS),
          ),
        ),
    ),
  ),
];

/**
 * What a line means here. githost's own words from a hook, as when it asks the agent to go on, begin a turn as a
 * prompt does: Claude Code's goes on after them, but what the agent said before them is what it answered.
 */
function stepsOf(
  line: Readonly<Record<string, unknown>>,
  start: number,
  length: number,
): readonly Step[] {
  if (keepsBack(line)) return [{ kind: "kept-back" }];
  const { type } = line;
  const at = writtenAt(line) ?? null;
  if (type === "assistant") {
    const said: Step[] =
      wordsIn(line) === ""
        ? []
        : [{ kind: "said", place: { at, start, length } }];
    return partsOf(line["message"]).some((p) => p["type"] === "tool_use")
      ? [...said, { kind: "worked" }]
      : said;
  }
  const { attachment } = line;
  const inTurn = type === "attachment" && isObj(attachment);
  if (type !== "user" && !inTurn) return [];
  // Its context was summarized, and the turn goes on.
  if (line["isCompactSummary"] === true) return [];
  const parts = partsOf(line["message"]);
  // A tool's answer goes on with the turn, and may quote anything. A person's answer comes the same way.
  const results = parts.filter((p) => p["type"] === "tool_result");
  if (results.length > 0) {
    const rings = results.flatMap(({ tool_use_id: call, content }) => {
      const text = beginningOf(content);
      return typeof call === "string" &&
        ANSWERED.some((words) => text.startsWith(words))
        ? [deliveryOfCall(call)]
        : [];
    });
    const pictures = results.flatMap((r) => picturesIn(r["content"]));
    return [
      ...(pictures.length === 0 ? [] : [{ kind: "looked", pictures } as const]),
      ...(rings.length === 0
        ? []
        : [{ kind: "given", rings, byPerson: true, turn: false, at } as const]),
    ];
  }
  const prompt = inTurn ? attachment["prompt"] : undefined;
  const text = typeof prompt === "string" ? prompt : textIn(parts);
  if (text.startsWith(OVER)) return [];
  return [
    {
      kind: "given",
      rings: ringsIn(text),
      byPerson: FROM_PERSON.test(text),
      turn: !inTurn,
      at,
    },
  ];
}

/**
 * Note what `stored`, just appended at `start`, says of the messages the agent was given and what it answered.
 * Call it in the append's transaction. Whole lines only: one cut across two appends holds nothing (transcript-leaks.ts).
 */
function note(
  sql: SqlStorage,
  ref: Transcript.Ref,
  start: number,
  stored: Uint8Array,
): void {
  const text = new TextDecoder().decode(stored);
  const before = AnswersSql.selectOpen(sql, ref);
  // Most appends are of a turn no person's message is in.
  if (
    before.length === 0 &&
    !["githost delivery ", ...ANSWERED].some((words) => text.includes(words))
  )
    return;
  const open = new Map(before.map((a) => [a.delivery, a]));
  const changed = new Map<string, AnswersSql.Answer>();
  const put = (a: AnswersSql.Answer): void => {
    changed.set(a.delivery, a);
    if (a.open) open.set(a.delivery, a);
    else open.delete(a.delivery);
  };
  /** Rings met: a delivery that came mid-turn may be logged again once it's taken, which begins no turn. */
  const met = new Set(open.keys());
  let noted = 0;
  const take = (step: Step): void => {
    if (step.kind === "worked") {
      for (const a of open.values()) if (!a.worked) put({ ...a, worked: true });
      return;
    }
    if (step.kind === "looked") {
      for (const a of open.values())
        put({ ...a, pictures: withPictures(a.pictures, step.pictures) });
      return;
    }
    if (step.kind === "kept-back") {
      for (const a of open.values())
        if (!a.keptBack) put({ ...a, keptBack: true });
      return;
    }
    if (step.kind === "said") {
      for (const a of open.values())
        put({
          ...a,
          first: a.first ?? (a.worked ? null : step.place),
          last: step.place,
        });
      return;
    }
    const fresh = step.rings.filter((r) => !met.has(r));
    for (const r of fresh) met.add(r);
    if (step.rings.length > 0 && fresh.length === 0) return;
    if (step.turn) for (const a of open.values()) put({ ...a, open: false });
    if (!step.byPerson) return;
    for (const delivery of fresh) {
      if (noted === MAX_GIVEN) return;
      noted++;
      put({
        delivery,
        givenAt: step.at,
        first: null,
        last: null,
        worked: false,
        open: true,
        keptBack: false,
        pictures: null,
      });
    }
  };
  let from = 0;
  for (;;) {
    const end = stored.indexOf(NEWLINE, from);
    if (end === -1) break;
    const line = parsed(new TextDecoder().decode(stored.subarray(from, end)));
    if (line !== undefined)
      for (const step of stepsOf(line, start + from, end - from)) take(step);
    from = end + 1;
  }
  for (const a of changed.values()) AnswersSql.put(sql, ref, a);
}

/**
 * What Claude Code writes as the agent's words where Claude refused its turn, or githost did for its budget. The
 * senders leave out what marks them, so they're known by how they begin.
 */
const REFUSED =
  /^(?:API Error: |You've hit your [\w .-]*limit|This agent's budget is spent|(?:Login expired|Not logged in) · Please run \/login)/;

const STAMPED = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]{1,20})"/;

/** What such a turn is for: the status, and finding the tool to say it with. Any other tool, and it's at work. */
const FOR_STATUS =
  /^(?:ToolSearch|mcp__(?:plugin_)?githost(?:_githost)?__status)$/;

/** What answers that: these, and asking somebody. */
const FOR_GOAL =
  /^(?:ToolSearch|mcp__(?:plugin_)?githost(?:_githost)?__(?:status|goal_done|watch))$/;
const ASKS = /^mcp__(?:plugin_)?githost(?:_githost)?__(?:comment|send)$/;

/** Which question of githost's own the turn it's in began with; undefined for any other turn, or once it's at work. */
type Reminder = "status" | "goal";

/** Whether a call is only what githost's question was for. */
function answersReminder(
  reminder: Reminder,
  call: Readonly<Record<string, unknown>>,
): boolean {
  const { name, input } = call;
  if (typeof name !== "string") return false;
  if (reminder === "status") return FOR_STATUS.test(name);
  return (
    FOR_GOAL.test(name) ||
    (ASKS.test(name) && isObj(input) && input["asks"] === true)
  );
}

type Said = AnswersSql.Place & { readonly at: number };

/** What the agent said last about its work, as an append leaves it. */
interface LastSaid {
  readonly words: Said | undefined;
  /** When githost first asked it something of its own since those words; undefined where it hasn't. */
  readonly remindedAt: number | undefined;
  /** In a turn that began so, with nothing done in it but that. */
  readonly inReminder: Reminder | undefined;
  /** When it was last given anything else: words from before are no answer to it. */
  readonly givenAt: number | undefined;
}

/**
 * What the agent said last once `stored` is appended at `start`, `before` being what it was. By when it was written,
 * not by where it is: what was said before somebody's yes is sent after what came since. In a turn githost began to
 * ask for its status, what it says is about that ("I've set my status"), and what it said before still stands, unless
 * it went on working there (githost#1032). So it is when githost asks about its goal: what it says is written to githost.
 */
function lastSaidIn(
  before: LastSaid,
  start: number,
  stored: Uint8Array,
  now: number,
): LastSaid {
  let { words, remindedAt, inReminder, givenAt } = before;
  const text = new TextDecoder().decode(stored);
  // Nearly every append has no such turn in it: only the lines that may be the newest words are read whole.
  if (
    inReminder === undefined &&
    !text.includes(" plugin sent a message") &&
    !text.includes("Stop hook feedback:")
  ) {
    const newest = lastWordsIn(start, stored, now);
    const given = lastGivenIn(text, now);
    if (given !== undefined) givenAt = Math.max(givenAt ?? 0, given);
    return newest === undefined || newest.at < (words?.at ?? 0)
      ? { ...before, givenAt }
      : { words: newest, remindedAt: undefined, inReminder, givenAt };
  }
  let from = 0;
  for (;;) {
    const end = stored.indexOf(NEWLINE, from);
    if (end === -1) break;
    const line = parsed(new TextDecoder().decode(stored.subarray(from, end)));
    const place = { start: start + from, length: end - from };
    from = end + 1;
    if (line === undefined) continue;
    const at = Math.min(writtenAt(line) ?? 0, now);
    if (line["type"] === "assistant") {
      const asked = inReminder;
      const works =
        asked !== undefined &&
        partsOf(line["message"]).some(
          (p) => p["type"] === "tool_use" && !answersReminder(asked, p),
        );
      if (works) inReminder = undefined;
      const said = wordsIn(line);
      if (
        inReminder !== undefined ||
        said === "" ||
        REFUSED.test(said) ||
        at === 0 ||
        at < (words?.at ?? 0)
      )
        continue;
      words = { ...place, at };
      remindedAt = undefined;
      continue;
    }
    // One sent late is from before those words.
    if (at < (words?.at ?? 0)) continue;
    // Claude Code's own lines in a turn begin none, but for githost's asking about its goal.
    if (line["isMeta"] === true) {
      if (
        line["hookText"] !== true ||
        !GOAL_REMINDER.test(textIn(partsOf(line["message"])))
      )
        continue;
      // With nothing said since it was given something, what it says next is all the answer there is.
      const answered = words !== undefined && words.at >= (givenAt ?? 0);
      inReminder = answered ? "goal" : undefined;
      if (answered) remindedAt ??= at;
      continue;
    }
    for (const step of stepsOf(line, 0, 0)) {
      if (step.kind !== "given") continue;
      if (step.turn) {
        inReminder = REMINDER.test(textIn(partsOf(line["message"])))
          ? "status"
          : undefined;
        if (inReminder === undefined) givenAt = Math.max(givenAt ?? 0, at);
        else remindedAt ??= at;
      }
      // Somebody wrote to it meanwhile: what it says then may be its answer.
      else if (step.rings.length > 0) {
        inReminder = undefined;
        givenAt = Math.max(givenAt ?? 0, at);
      }
    }
  }
  return { words, remindedAt, inReminder, givenAt };
}

/** When the agent was last given something in `text`, which has none of githost's own asking in it. */
function lastGivenIn(text: string, now: number): number | undefined {
  let newest: number | undefined;
  for (const l of text.split("\n")) {
    // A tool's answer is most of a conversation, and seldom somebody's: only its start tells.
    if (
      !l.includes('"user"') &&
      !(l.includes('"attachment"') && l.includes('"prompt"'))
    )
      continue;
    if (
      l.includes('"tool_result"') &&
      !ANSWERED.some((words) => l.includes(words))
    )
      continue;
    const line = parsed(l);
    if (line === undefined || line["isMeta"] === true) continue;
    const at = Math.min(writtenAt(line) ?? 0, now);
    if (
      at > (newest ?? 0) &&
      stepsOf(line, 0, 0).some(
        (s) => s.kind === "given" && (s.turn || s.rings.length > 0),
      )
    )
      newest = at;
  }
  return newest;
}

/**
 * The newest thing the agent said in `stored`, appended at `start`; undefined where it said nothing.
 */
function lastWordsIn(
  start: number,
  stored: Uint8Array,
  now: number,
): (AnswersSql.Place & { readonly at: number }) | undefined {
  let newest: (AnswersSql.Place & { readonly at: number }) | undefined;
  let end = stored.lastIndexOf(NEWLINE);
  while (end > 0) {
    const from = stored.lastIndexOf(NEWLINE, end - 1) + 1;
    const text = new TextDecoder().decode(stored.subarray(from, end));
    // From its end, so nearly every line but the first with words is older, and isn't read whole.
    const stamped = text.includes('"assistant"')
      ? Date.parse(STAMPED.exec(text)?.[1] ?? "")
      : Number.NaN;
    if (stamped > (newest?.at ?? 0)) {
      const line = parsed(text);
      const words = line === undefined ? "" : wordsIn(line);
      if (words !== "" && !REFUSED.test(words))
        newest = {
          at: (line === undefined ? undefined : writtenAt(line)) ?? stamped,
          start: start + from,
          length: end - from,
        };
    }
    end = from - 1;
  }
  // By a clock that runs ahead, it would be newer than what came after it.
  return newest === undefined
    ? undefined
    : { ...newest, at: Math.min(newest.at, now) };
}

/**
 * What of the conversation has stayed on its computer once `stored` is appended at `start`; undefined where that
 * says nothing new. Call it before the append is recorded: what stays begins after the newest line githost had.
 * The first of it to the last, whatever came between: a message read there that did come has its own row.
 */
function keptBackBy(
  sql: SqlStorage,
  ref: Transcript.Ref,
  start: number,
  stored: Uint8Array,
  now: number,
): TranscriptSql.KeptBack | undefined {
  const before = TranscriptSql.selectKeptBack(sql, ref);
  const text = new TextDecoder().decode(stored);
  if (before.keptBack?.to !== null && !text.includes('"kept"'))
    return undefined;
  let last = before.lastSaidAt;
  let kept = before.keptBack;
  for (const l of text.split("\n")) {
    const line = l === "" ? undefined : parsed(l);
    if (line === undefined) continue;
    if (keepsBack(line)) {
      kept = {
        from: kept?.from ?? last ?? (start === 0 ? 0 : now),
        to: null,
      };
      continue;
    }
    const at = writtenAt(line);
    if (at === undefined) continue;
    last = Math.min(at, now);
    if (kept?.to === null) kept = { from: kept.from, to: last };
  }
  return kept === before.keptBack ? undefined : kept;
}

/** Its first `MAX_WORDS` characters, never half of one. */
function cutTo(text: string): { readonly text: string; readonly cut: boolean } {
  if (text.length <= MAX_WORDS) return { text, cut: false };
  const cut = text.slice(0, MAX_WORDS);
  return { text: cut.replace(/[\uD800-\uDBFF]$/, ""), cut: true };
}

/** Of last words too long to give whole: how much of their beginning, and of their end, at most. */
const BEGINNING = 300;
const ENDING = MAX_WORDS - BEGINNING;

/**
 * Last words, whole where they're `MAX_WORDS` or fewer. Else how they begin and how they end, each at a line's end
 * where there's one: agents say again first what their status says, and last what's left for their person to do.
 */
function endsOf(text: string): Pick<Session.LastWords, "text" | "cut" | "end"> {
  if (text.length <= MAX_WORDS) return { text, cut: false };
  const head = text.slice(0, BEGINNING);
  const line = head.lastIndexOf("\n");
  const to = line > 0 ? line : head.lastIndexOf(" ");
  const tail = text.slice(-ENDING);
  const next = tail.indexOf("\n");
  const from =
    next >= 0 && next < ENDING / 2 ? next : Math.max(0, tail.indexOf(" "));
  return {
    text: head
      .slice(0, to > 0 ? to : BEGINNING)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd(),
    cut: true,
    end: tail
      .slice(from)
      .replace(/^[\uDC00-\uDFFF]/, "")
      .trim(),
  };
}

/** What the agent said at a place of a transcript that's kept: undefined where it isn't any more. One R2 read. */
async function saidAt(
  sql: SqlStorage,
  bucket: R2Bucket,
  t: Transcript.Val,
  place: AnswersSql.Place,
): Promise<string | undefined> {
  const { start, length } = place;
  if (start < t.keptFrom || length > MAX_LINE) return undefined;
  const part = TranscriptSql.selectPartAt(sql, t, start);
  // A line is whole in one part: it came in one append, and merging only joins parts.
  if (
    part === undefined ||
    start < part.start ||
    start + length > part.start + part.length
  )
    return undefined;
  const object = await bucket.get(part.objectKey, {
    range: { offset: start - part.start, length },
  });
  const line = object === null ? undefined : parsed(await object.text());
  const words = line === undefined ? "" : wordsIn(line);
  return words === "" ? undefined : words;
}

/** The words at a place, as an answer is given: their beginning. */
async function wordsAt(
  sql: SqlStorage,
  bucket: R2Bucket,
  t: Transcript.Val,
  place: AnswersSql.Place,
): Promise<Session.AnswerWords | undefined> {
  const said = await saidAt(sql, bucket, t, place);
  return said === undefined
    ? undefined
    : { ...cutTo(said), at: place.at, from: place.start };
}

export {
  deliveryOfCall,
  endsOf,
  saidAt,
  keptBackBy,
  lastSaidIn,
  MAX_WORDS,
  note,
  wordsAt,
};
export type { LastSaid };
