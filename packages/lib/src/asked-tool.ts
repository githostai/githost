// What an agent asks to do, drawn whole from what Claude Code gave the tool (githost/githost#841). One place for the page
// that shows it and the write that takes the answer: a yes is taken only to a tool named here, given what that tool
// needs. A field nobody here knows is shown by its name and value, so whoever answers has read it all the same.

/** One text to read before answering; `label` says what it is where there's more than the command. */
interface AskedText {
  readonly label: string | null;
  readonly text: string;
}
/** One of the choices an agent gives with a question. */
interface AskedChoice {
  /** As it's shown. What the agent is told is the label it gave, by the choice's place: this one may be shorter. */
  readonly label: string;
  readonly explains: string | null;
  /** What it would look like: a sketch or a piece of code, whose line breaks count. */
  readonly preview: string | null;
  /** The one the agent would take, by its own word. */
  readonly suggested: boolean;
}
/** A question of the agent's own, in its words (githost/githost#948). */
interface AskedQuestion {
  readonly question: string;
  /** A word or two for what it's about. */
  readonly topic: string | null;
  readonly choices: readonly AskedChoice[];
  /** More than one may be picked. */
  readonly several: boolean;
}
interface AskedTool {
  readonly kind: "command" | "edit" | "write" | "question" | "other";
  /** After "wants to": "run a command". */
  readonly wants: string;
  /** The file it changes. */
  readonly path: string | null;
  readonly shown: readonly AskedText[];
  /** What else decides what happens, each a sentence. */
  readonly also: readonly string[];
  /** The fields with no sentence of their own, as `name: value`, the value in JSON. */
  readonly rest: readonly string[];
  /** Claude's own line on what a command is for. */
  readonly reason: string | null;
  /** What it asks its person, in order: only for a question. */
  readonly asks: readonly AskedQuestion[];
}

const WANTS = {
  Bash: { kind: "command", wants: "run a command" },
  Edit: { kind: "edit", wants: "change a file" },
  Write: { kind: "write", wants: "write a file" },
} as const;
type Known = keyof typeof WANTS;
const isKnown = (tool: string): tool is Known => Object.hasOwn(WANTS, tool);

const NONE = {
  path: null,
  shown: [],
  also: [],
  rest: [],
  reason: null,
  asks: [],
};
const other = (tool: string): AskedTool => ({
  kind: "other",
  wants: `use ${tool}`,
  ...NONE,
});

/** A setting that changes what a yes does, said in a sentence where it's on. */
const SAYS: Readonly<Record<Known, Readonly<Record<string, string>>>> = {
  Bash: {
    dangerouslyDisableSandbox: "It runs outside Claude Code's sandbox.",
    run_in_background: "It runs in the background, while the agent goes on.",
  },
  Edit: { replace_all: "It changes every place in the file that matches." },
  Write: {},
};

function fieldsOf(input: string): ReadonlyMap<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(input);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? new Map(Object.entries(value))
      : undefined;
  } catch {
    return undefined;
  }
}

/** Claude Code's tool for asking its person something. */
const QUESTION = "AskUserQuestion";
/** How Claude Code tells a model to mark the choice it would take, at the end of its label (read in 2.1.354). */
const SUGGESTED = /\s*\(recommended\)\s*$/i;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const textOr = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v : null;

function choiceOf(v: unknown): AskedChoice | undefined {
  if (!isRecord(v) || typeof v.label !== "string") return undefined;
  const label = v.label.replace(SUGGESTED, "").trim();
  if (label === "") return undefined;
  return {
    label,
    explains: textOr(v.description),
    preview: textOr(v.preview),
    suggested: SUGGESTED.test(v.label),
  };
}

function questionOf(v: unknown): AskedQuestion | undefined {
  if (!isRecord(v) || !Array.isArray(v.options)) return undefined;
  const question = textOr(v.question);
  const choices = v.options
    .map(choiceOf)
    .filter((c): c is AskedChoice => c !== undefined);
  // One that can't be read is left out nowhere: a choice is answered by its place.
  // Two that read alike can't be told apart, by whoever picks or by the agent that's told.
  const labels = new Set(choices.map((c) => c.label));
  if (question === null || labels.size !== v.options.length) return undefined;
  return {
    question,
    topic: textOr(v.header),
    choices,
    several: v.multiSelect === true,
  };
}

/** The most questions read as asked at once, and so the most a reply may answer. Claude Code asks four at most. */
const MAX_ASKS = 20;

/** What the agent asks, or undefined where any of it can't be read: it's then answered where the agent runs. */
function questionsOf(
  fields: ReadonlyMap<string, unknown>,
): readonly AskedQuestion[] | undefined {
  const given = fields.get("questions");
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_ASKS)
    return undefined;
  const asks = given
    .map(questionOf)
    .filter((q): q is AskedQuestion => q !== undefined);
  // Claude Code keeps an answer by its question's words, so two alike couldn't both be answered.
  const words = new Set(asks.map((q) => q.question));
  return asks.length === given.length && words.size === given.length
    ? asks
    : undefined;
}

/** `input` is null where it was too long to carry, or its words are gone: then only what kind of thing it is. */
function askedTool(tool: string, input: string | null): AskedTool {
  if (tool === QUESTION) {
    const base = {
      ...NONE,
      kind: "question",
      wants: "ask you something",
    } as const;
    if (input === null) return base;
    const asks = questionsOf(fieldsOf(input) ?? new Map());
    return asks === undefined ? other(tool) : { ...base, asks };
  }
  if (!isKnown(tool)) return other(tool);
  const base = { ...WANTS[tool], ...NONE };
  if (input === null) return base;
  const fields = fieldsOf(input);
  if (fields === undefined) return other(tool);
  const left = new Map(fields);
  /** A field that's text, taken off what's left to say. */
  const text = (name: string): string | undefined => {
    const v = left.get(name);
    if (typeof v !== "string") return undefined;
    left.delete(name);
    return v;
  };
  const also = Object.entries(SAYS[tool]).flatMap(([name, says]) => {
    const v = left.get(name);
    if (typeof v !== "boolean") return [];
    left.delete(name);
    return v ? [says] : [];
  });
  const rest = (): string[] =>
    [...left].map(
      ([name, v]) =>
        `${JSON.stringify(name).slice(1, -1)}: ${JSON.stringify(v)}`,
    );
  if (tool === "Bash") {
    const command = text("command");
    if (command === undefined) return other(tool);
    const reason = text("description") ?? null;
    return {
      ...base,
      shown: [{ label: null, text: command }],
      also,
      rest: rest(),
      reason,
    };
  }
  const path = text("file_path");
  if (path === undefined) return other(tool);
  if (tool === "Write") {
    const content = text("content");
    if (content === undefined) return other(tool);
    return {
      ...base,
      path,
      shown: [{ label: "All the file will hold", text: content }],
      also,
      rest: rest(),
    };
  }
  const before = text("old_string");
  const after = text("new_string");
  if (before === undefined || after === undefined) return other(tool);
  return {
    ...base,
    path,
    shown: [
      { label: "Takes out", text: before },
      { label: "Puts in", text: after },
    ],
    also,
    rest: rest(),
  };
}

/** Fields that say something about a step and change nothing it does. */
const SAYS_ONLY: Readonly<Record<string, readonly string[]>> = {
  Bash: ["description"],
};

/** A value as one string, the same whatever order its fields come in. */
function sorted(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(sorted).join(",")}]`;
  if (!isRecord(v)) return JSON.stringify(v);
  const parts = Object.keys(v)
    .toSorted()
    .map((name) => `${JSON.stringify(name)}:${sorted(v[name])}`);
  return `{${parts.join(",")}}`;
}

/**
 * What a step does, as one string: two that do the same give the same, however the agent describes them. A yes that's
 * kept until the agent asks again is for this (githost/githost#918). A field nobody here knows counts, so it's told
 * apart rather than let through. Undefined for what can't be read, which is the same as nothing.
 */
function sameStep(tool: string, input: string): string | undefined {
  const fields = fieldsOf(input);
  if (fields === undefined) return undefined;
  const said = Object.hasOwn(SAYS_ONLY, tool) ? SAYS_ONLY[tool] : undefined;
  const does = [...fields].filter(([name]) => said?.includes(name) !== true);
  return sorted([tool, Object.fromEntries(does)]);
}

/** Whether a yes may be given on githost to this: all of it has been shown, `input` being what was given, uncut and unmasked.
 * A question of the agent's own has nothing to allow: it's answered. */
const mayAllow = (tool: string, input: string | null): boolean =>
  input !== null &&
  !["other", "question"].includes(askedTool(tool, input).kind);

export { askedTool, MAX_ASKS, mayAllow, sameStep };
export type { AskedChoice, AskedQuestion, AskedText, AskedTool };
