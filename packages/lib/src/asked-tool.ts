// What an agent asks to do, drawn whole from what Claude Code gave the tool (githost/githost#841). One place for the page
// that shows it and the write that takes the answer: a yes is taken only to a tool named here, given what that tool
// needs. A field nobody here knows is shown by its name and value, so whoever answers has read it all the same.

/** One text to read before answering; `label` says what it is where there's more than the command. */
interface AskedText {
  readonly label: string | null;
  readonly text: string;
}
interface AskedTool {
  readonly kind: "command" | "edit" | "write" | "other";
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
}

const WANTS = {
  Bash: { kind: "command", wants: "run a command" },
  Edit: { kind: "edit", wants: "change a file" },
  Write: { kind: "write", wants: "write a file" },
} as const;
type Known = keyof typeof WANTS;
const isKnown = (tool: string): tool is Known => Object.hasOwn(WANTS, tool);

const NONE = { path: null, shown: [], also: [], rest: [], reason: null };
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

/** `input` is null where it was too long to carry, or its words are gone: then only what kind of thing it is. */
function askedTool(tool: string, input: string | null): AskedTool {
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

/** Whether a yes may be given on githost to this: all of it has been shown, `input` being what was given, uncut and unmasked. */
const mayAllow = (tool: string, input: string | null): boolean =>
  input !== null && askedTool(tool, input).kind !== "other";

export { askedTool, mayAllow };
export type { AskedText, AskedTool };
