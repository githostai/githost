// What an agent asks to do, drawn whole from what Claude Code gave the tool (githost/githost#841). An answer may be
// given on githost only where everything that decides what happens is on the page: a tool this doesn't know, or an
// input with a field it doesn't know, is `other`, and is answered at its computer.
import { visibleTextParts } from "../visible-name.ts";
import type { NamePart } from "../visible-name.ts";

/** One text to read before answering; `label` says what it is where there's more than the command. */
interface Shown {
  readonly label: string | null;
  readonly text: string;
}
interface WhatRuns {
  readonly kind: "command" | "edit" | "write" | "other";
  /** After "wants to": "run a command". */
  readonly wants: string;
  /** The file it changes. */
  readonly path: string | null;
  readonly shown: readonly Shown[];
  /** What else decides what happens, each a sentence. */
  readonly also: readonly string[];
}

const WANTS = {
  Bash: { kind: "command", wants: "run a command" },
  Edit: { kind: "edit", wants: "change a file" },
  Write: { kind: "write", wants: "write a file" },
} as const;

const other = (tool: string): WhatRuns => ({
  kind: "other",
  wants: `use ${tool}`,
  path: null,
  shown: [],
  also: [],
});

type Fields = Readonly<Record<string, unknown>>;
function fieldsOf(input: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(input);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value))
      : undefined;
  } catch {
    return undefined;
  }
}
const only = (f: Fields, known: readonly string[]): boolean =>
  Object.keys(f).every((k) => known.includes(k));
/** Absent or a boolean: anything else isn't understood. */
const flag = (v: unknown): v is boolean | undefined =>
  v === undefined || typeof v === "boolean";

/** `input` is null where it was too long to carry, or its words are gone: then only what kind of thing it is. */
function whatRuns(tool: string, input: string | null): WhatRuns {
  if (tool !== "Bash" && tool !== "Edit" && tool !== "Write")
    return other(tool);
  const base = { ...WANTS[tool], path: null, shown: [], also: [] };
  if (input === null) return base;
  const f = fieldsOf(input);
  if (f === undefined) return other(tool);
  if (tool === "Bash") {
    const {
      command,
      timeout,
      run_in_background: apart,
      dangerouslyDisableSandbox: unboxed,
    } = f;
    if (
      typeof command !== "string" ||
      !flag(apart) ||
      !flag(unboxed) ||
      (timeout !== undefined && typeof timeout !== "number") ||
      !only(f, [
        "command",
        "description",
        "timeout",
        "run_in_background",
        "dangerouslyDisableSandbox",
      ])
    )
      return other(tool);
    return {
      ...base,
      shown: [{ label: null, text: command }],
      also: [
        ...(unboxed === true ? ["It runs outside Claude Code's sandbox."] : []),
        ...(apart === true
          ? ["It runs in the background, while the agent goes on."]
          : []),
      ],
    };
  }
  const path = f["file_path"];
  if (typeof path !== "string") return other(tool);
  if (tool === "Write") {
    const content = f["content"];
    if (typeof content !== "string" || !only(f, ["file_path", "content"]))
      return other(tool);
    return {
      ...base,
      path,
      shown: [{ label: "All the file will hold", text: content }],
    };
  }
  const { old_string: before, new_string: after, replace_all: all } = f;
  if (
    typeof before !== "string" ||
    typeof after !== "string" ||
    !flag(all) ||
    !only(f, ["file_path", "old_string", "new_string", "replace_all"])
  )
    return other(tool);
  return {
    ...base,
    path,
    shown: [
      { label: "Takes out", text: before },
      { label: "Puts in", text: after },
    ],
    also:
      all === true ? ["It changes every place in the file that matches."] : [],
  };
}

/** Kept on one line where there's room, so a wrap never makes `--out` look like a command named `out`. */
type Piece =
  | { readonly together: readonly NamePart[] }
  | { readonly apart: readonly NamePart[] };

/** A text's own lines, each in pieces: a word that could break in its middle is `together`, the rest `apart`. */
function shownLines(text: string): Piece[][] {
  return text.split("\n").map((line) => {
    const pieces: Piece[] = [];
    let plain = "";
    for (const word of line.split(/([ \t]+)/)) {
      if (/^[\p{L}\p{N}\s]*$/u.test(word)) {
        plain += word;
        continue;
      }
      if (plain !== "") pieces.push({ apart: visibleTextParts(plain) });
      plain = "";
      pieces.push({ together: visibleTextParts(word) });
    }
    if (plain !== "") pieces.push({ apart: visibleTextParts(plain) });
    return pieces;
  });
}

/** How far a line starts from the edge, in characters, so what wraps goes further in than the line itself. */
function startsAt(line: readonly Piece[]): number {
  let at = 0;
  for (const piece of line)
    for (const p of "together" in piece ? piece.together : piece.apart)
      for (const ch of "text" in p ? p.text : p.code) {
        if (ch !== " " && ch !== "\t") return at;
        at += ch === "\t" ? 4 - (at % 4) : 1;
        if (at >= 16) return 16;
      }
  return at;
}

export { shownLines, startsAt, whatRuns };
export type { Piece, Shown, WhatRuns };
