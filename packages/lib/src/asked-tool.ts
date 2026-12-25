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
  readonly kind:
    | "command"
    | "edit"
    | "write"
    | "web"
    | "server"
    | "question"
    | "other";
  /** After "wants to": "run a command". */
  readonly wants: string;
  /** The file it changes. */
  readonly path: string | null;
  readonly shown: readonly AskedText[];
  /** What else decides what happens, each a sentence. */
  readonly also: readonly string[];
  /** The fields with no sentence of their own, as `name: value`, the value in JSON. */
  readonly rest: readonly string[];
  /**
   * The connected server whose tool it is, as its person named it, or "the server" for one that would read as githost
   * itself: what it says of its tool isn't githost's word. Null for any other tool.
   */
  readonly server: string | null;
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
  server: null,
  reason: null,
  asks: [],
};
/** A tool of an MCP server's, as Claude Code names it: `mcp__<server>__<tool>`. */
const OF_SERVER = /^mcp__(.+?)__(.+)$/;
/** What a tool was given, each field by its name. */
const fieldTexts = (fields: ReadonlyMap<string, unknown>): AskedText[] =>
  [...fields].map(([field, v]) => ({
    label: JSON.stringify(field).slice(1, -1),
    text: typeof v === "string" ? v : JSON.stringify(v),
  }));

/** A server's tool, or undefined for any other: Claude Code's own question shows its server, name and fields too. */
function serverTool(tool: string, input: string | null): AskedTool | undefined {
  const [, server, name] = OF_SERVER.exec(tool) ?? [];
  if (server === undefined || name === undefined) return undefined;
  // A connector of the person's own claude.ai, as Claude Code writes it.
  const on = server.replace(/^claude_ai_/, "claude.ai ");
  const base = {
    ...NONE,
    kind: "server",
    wants: `use ${name} on ${on}`,
    server: /git[\W_]*host/i.test(on) ? "the server" : on,
    // Two servers can read alike: one named to look like a connector, or with the name's own `__` in it.
    also: [`Claude Code calls it ${tool}.`],
  } as const;
  if (input === null) return base;
  const fields = fieldsOf(input);
  if (fields === undefined) return { ...base, kind: "other" };
  return fields.size === 0
    ? { ...base, also: ["It's given nothing.", ...base.also] }
    : { ...base, shown: fieldTexts(fields) };
}

/** One no yes is taken to on githost: what it was given is all shown. */
function other(
  tool: string,
  fields: ReadonlyMap<string, unknown> = new Map(),
): AskedTool {
  return {
    kind: "other",
    ...NONE,
    wants: tool === "ExitPlanMode" ? "go ahead with its plan" : `use ${tool}`,
    shown: fieldTexts(fields),
  };
}

/** What Claude Code fetches or searches for itself: `field` is what it must be given, and `label` says what that is. */
const WEB = {
  WebFetch: { wants: "fetch a web page", field: "url", label: "The address" },
  WebSearch: { wants: "search the web", field: "query", label: "The search" },
} as const;
const isWeb = (tool: string): tool is keyof typeof WEB =>
  Object.hasOwn(WEB, tool);

/** The site an address goes to, as its network name; undefined for what isn't the address of a page. */
function siteOf(address: string): string | undefined {
  try {
    const { protocol, host } = new URL(address);
    return /^https?:$/.test(protocol) && host !== "" ? host : undefined;
  } catch {
    return undefined;
  }
}

/** A page to fetch or a search, whole. */
function webOf(tool: keyof typeof WEB, input: string | null): AskedTool {
  const { wants, field, label } = WEB[tool];
  const base = { ...NONE, kind: "web", wants } as const;
  if (input === null) return base;
  const fields = fieldsOf(input);
  const what = fields?.get(field);
  if (fields === undefined || typeof what !== "string")
    return other(tool, fields);
  // An address can name one site and go to another: `https://docs.example@evil.example/`, or a letter of another script.
  const site = tool === "WebFetch" ? siteOf(what) : undefined;
  if (tool === "WebFetch" && site === undefined) return other(tool, fields);
  const prompt = tool === "WebFetch" ? fields.get("prompt") : undefined;
  const asksOfIt = typeof prompt === "string";
  return {
    ...base,
    shown: [
      { label, text: what },
      ...(asksOfIt
        ? [{ label: "What it asks of the page", text: prompt }]
        : []),
    ],
    also: site === undefined ? [] : [`It goes to ${site}.`],
    rest: restOf(
      [...fields].filter(
        ([name]) => name !== field && !(asksOfIt && name === "prompt"),
      ),
    ),
  };
}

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

const restOf = (fields: Iterable<readonly [string, unknown]>): string[] =>
  [...fields].map(
    ([name, v]) => `${JSON.stringify(name).slice(1, -1)}: ${JSON.stringify(v)}`,
  );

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
  if (isWeb(tool)) return webOf(tool, input);
  const ofServer = serverTool(tool, input);
  if (ofServer !== undefined) return ofServer;
  if (!isKnown(tool))
    return other(tool, input === null ? undefined : fieldsOf(input));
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
  const rest = (): string[] => restOf(left);
  if (tool === "Bash") {
    const command = text("command");
    if (command === undefined) return other(tool, fields);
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
  if (path === undefined) return other(tool, fields);
  if (tool === "Write") {
    const content = text("content");
    if (content === undefined) return other(tool, fields);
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
  if (before === undefined || after === undefined) return other(tool, fields);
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
 * apart rather than let through. A setting given as off is one left out, as the page shows it: a small model asking again
 * wrote `dangerouslyDisableSandbox: false` where it had written nothing (githost/githost#1004). Undefined for what can't
 * be read, which is the same as nothing.
 */
function sameStep(tool: string, input: string): string | undefined {
  const fields = fieldsOf(input);
  if (fields === undefined) return undefined;
  const said = Object.hasOwn(SAYS_ONLY, tool) ? SAYS_ONLY[tool] : undefined;
  const settings = isKnown(tool) ? SAYS[tool] : {};
  const does = [...fields].filter(
    ([name, v]) =>
      said?.includes(name) !== true &&
      !(v === false && Object.hasOwn(settings, name)),
  );
  return sorted([tool, Object.fromEntries(does)]);
}

/** What a step was given besides its command, each as `name: value`, where it changes what the step does. */
function settingsOf(tool: string, input: string): readonly string[] {
  const settings = isKnown(tool) ? SAYS[tool] : {};
  return restOf(
    [...(fieldsOf(input) ?? [])].filter(
      ([name, v]) =>
        name !== "command" &&
        SAYS_ONLY[tool]?.includes(name) !== true &&
        !(v === false && Object.hasOwn(settings, name)),
    ),
  );
}

/** A step as it was asked: Claude Code's name for the tool, and what it was given, in JSON. */
interface Asking {
  readonly tool: string;
  readonly input: string | null;
}

/** A step, and the folder it was asked for in. */
interface Placed extends Asking {
  readonly folder: string | null;
}

/** What a Bash step runs; undefined where there's nothing to read. */
function commandOf(input: string | null): string | undefined {
  const command = input === null ? undefined : fieldsOf(input)?.get("command");
  return typeof command === "string" && command.trim() !== ""
    ? command.trim()
    : undefined;
}

/** Where one command of a line ends and the next begins. What's inside quotes counts too: `partOf` only closes questions. */
const AHEAD = ";&|(\n";
const AFTER = /^[ \t]*(?:$|[;&|)\n]|\d*>)/;

/**
 * Whether a command of `line` begins at `at`. It walks back over the spaces alone: a pattern would read everything ahead
 * each time, which takes seconds where a short word stands thousands of times in a long line.
 */
function beginsAt(line: string, at: number): boolean {
  let i = at - 1;
  while (line[i] === " " || line[i] === "\t") i--;
  const before = line[i];
  return before === undefined || AHEAD.includes(before);
}

/**
 * Whether `part` is a command that `whole` runs among others, word for word: told to ask for a push by itself, an agent
 * does (githost/githost#1004). It may close a question, and never allows a step. A command that only begins alike, as
 * `git push` does `git push --force`, is another one.
 */
function partOf(
  part: Pick<Asking, "tool" | "input">,
  whole: Pick<Asking, "tool" | "input">,
): boolean {
  if (part.tool !== "Bash" || whole.tool !== "Bash") return false;
  const short = commandOf(part.input);
  const long = commandOf(whole.input);
  if (short === undefined || long === undefined || short === long) return false;
  for (
    let at = long.indexOf(short);
    at !== -1;
    at = long.indexOf(short, at + 1)
  )
    if (beginsAt(long, at) && AFTER.test(long.slice(at + short.length)))
      return true;
  return false;
}

/** A line that goes to a folder first, whole or from where it stands. */
const GOES_FIRST =
  /^[ \t]*cd[ \t]+(?:"([^"$`\\!\n-][^"$`\\!\n]*)"|'([^'\n-][^'\n]*)'|([\w@%+=:,./][\w@%+=:,./-]*))[ \t]*(?:&&|;|\n)/;

/** The folder a step has gone to by its second command; undefined where it doesn't go first, or that can't be read. */
function goesTo({ tool, input, folder }: Placed): string | undefined {
  const command = tool === "Bash" ? commandOf(input) : undefined;
  if (command === undefined || folder === null) return undefined;
  const [, double, single, plain] = GOES_FIRST.exec(command) ?? [];
  const to = double ?? single ?? plain;
  if (to === undefined) return undefined;
  const at: string[] = [];
  for (const name of (to.startsWith("/") ? to : `${folder}/${to}`).split("/"))
    if (name === "..") at.pop();
    else if (name !== "" && name !== ".") at.push(name);
  return "/" + at.join("/");
}

/**
 * Whether a person who is asked about `part` needn't be asked about `whole`, which runs it among others: asked for in the
 * same folder, or in the one `whole` goes to first. An agent whose line `cd harbor && npm run tides; …` was refused goes
 * there and asks for the one command. Its person answered one, the work was done, and the other still asked for them
 * (githost/githost#1004).
 */
const takesPlaceOf = (part: Placed, whole: Placed): boolean =>
  (part.folder === whole.folder ||
    (part.folder !== null && part.folder === goesTo(whole))) &&
  partOf(part, whole);

/**
 * `cd` to a whole path and then something else, the path plain or in quotes that change nothing in it. Between them only
 * what a shell takes for a space: to it a no-break space, which `\s` takes too, is part of the word it stands beside.
 */
const FROM_THERE =
  /^[ \t]*cd[ \t]+(?:"(\/[^"$`\\!\n]*)"|'(\/[^'\n]*)'|(\/[\w@%+=:,./-]*))[ \t]*&&[ \t\n]*(\S[^]*)$/;
/** What would run even where the `cd` ahead of it failed: after a `;`, an `||`, a lone `&` or a new line. */
const RUNS_ANYWAY = /[;\n\r]|\|\||(?<![&>])&(?![&>])/;
/** What a `cd` leaves behind it for a command to read: the folder before, and its own last word. */
const LEFT_BY_CD = /OLDPWD|\$\{?_|~-|(?:cd|pushd)\s+["']?-/;

/**
 * A step and the folder it runs in, said one way. An agent that wakes is back where its session began, and goes to the
 * folder it was in as it asks again: `cd /srv/harbor && make deploy` from anywhere is `make deploy` in /srv/harbor
 * (githost/githost#1004). Only where nothing of it would run if the folder were gone, since that would run somewhere
 * else, and where it reads nothing the `cd` left. One match too many only asks again.
 */
function stepIn(
  tool: string,
  input: string,
  folder: string | null,
): { readonly input: string; readonly folder: string | null } {
  const fields = tool === "Bash" ? fieldsOf(input) : undefined;
  const command = fields?.get("command");
  const [, double, single, plain, rest] =
    typeof command === "string" ? (FROM_THERE.exec(command) ?? []) : [];
  const there = double ?? single ?? plain;
  if (
    fields === undefined ||
    there === undefined ||
    rest === undefined ||
    RUNS_ANYWAY.test(rest) ||
    LEFT_BY_CD.test(rest)
  )
    return { input, folder };
  return {
    input: JSON.stringify(
      Object.fromEntries([...fields, ["command", rest] as const]),
    ),
    folder: there.length > 1 ? there.replace(/\/$/, "") : there,
  };
}

/** Whether a yes may be given on githost to this: all of it has been shown, `input` being what was given, uncut and unmasked.
 * A question of the agent's own has nothing to allow: it's answered. */
const mayAllow = (tool: string, input: string | null): boolean =>
  input !== null &&
  !["other", "question"].includes(askedTool(tool, input).kind);

/**
 * `input`'s command, going to `folder` first: what an agent that wakes somewhere else can run as it stands, and what
 * stepIn reads as that command there. Undefined where one line can't say it, and for a command with git in it: Claude
 * Code holds a `cd` and a git together for a person's approval, whatever they've allowed.
 */
function fromElsewhere(
  tool: string,
  input: string,
  folder: string,
): string | undefined {
  const command = tool === "Bash" ? fieldsOf(input)?.get("command") : undefined;
  if (typeof command !== "string" || /\bgit\b/.test(command)) return undefined;
  for (const quote of ["", "'", '"']) {
    const whole = `cd ${quote}${folder}${quote} && ${command}`;
    const there = stepIn(tool, JSON.stringify({ command: whole }), null);
    if (there.folder === folder && there.input === JSON.stringify({ command }))
      return whole;
  }
  return undefined;
}
export {
  askedTool,
  commandOf,
  fromElsewhere,
  MAX_ASKS,
  mayAllow,
  partOf,
  sameStep,
  settingsOf,
  stepIn,
  takesPlaceOf,
};
export type { AskedChoice, AskedQuestion, AskedText, AskedTool };
