// The editor's own parts, apart from the page (program#489): CodeMirror set up as people expect one, in githost's
// colors, and what it shows of somebody else's changes. islands/workspace/CodeEditor.tsx holds one per open file.
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  LanguageDescription,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  highlightSelectionMatches,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  Compartment,
  EditorState,
  RangeSet,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSpec,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  drawSelection,
  dropCursor,
  EditorView,
  lineNumberMarkers,
  GutterMarker,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { Clash, TextChange } from "./merge-text.ts";

const colors = HighlightStyle.define([
  { tag: [t.comment, t.meta], color: "var(--syntax-comment)" },
  {
    tag: [t.keyword, t.operatorKeyword, t.modifier, t.self, t.null],
    color: "var(--syntax-keyword)",
  },
  {
    tag: [t.string, t.special(t.string), t.regexp, t.character],
    color: "var(--syntax-string)",
  },
  {
    tag: [
      t.number,
      t.bool,
      t.atom,
      t.unit,
      t.color,
      t.attributeName,
      t.labelName,
    ],
    color: "var(--syntax-constant)",
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName],
    color: "var(--syntax-function)",
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName)],
    color: "var(--syntax-type)",
  },
  { tag: [t.tagName, t.angleBracket], color: "var(--syntax-tag)" },
  { tag: t.invalid, color: "var(--syntax-deleted)" },
  { tag: t.heading, fontWeight: "600" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--fg-accent)" },
]);

const look = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--fg-default)",
    backgroundColor: "var(--bg-canvas)",
    fontSize: "0.8125rem",
  },
  "&.cm-focused": { outline: "none" },
  // As code reads everywhere else in githost (base.css): `>=` stays two characters, not ⩾.
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    fontVariantLigatures: "none",
    lineHeight: "1.6",
  },
  ".cm-content": { caretColor: "var(--fg-default)", paddingBlock: "0.5rem" },
  ".cm-cursor": {
    borderLeftColor: "var(--fg-default)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "color-mix(in oklab, var(--fg-accent) 24%, transparent)",
    },
  ".cm-gutters": {
    backgroundColor: "var(--bg-canvas)",
    color: "var(--fg-subtle)",
    border: "0",
  },
  ".cm-lineNumbers .cm-gutterElement": { paddingInline: "0.75rem 0.5rem" },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in oklab, var(--fg-default) 4%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--fg-default)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in oklab, var(--fg-default) 9%, transparent)",
  },
  "&.cm-focused .cm-matchingBracket": {
    backgroundColor: "color-mix(in oklab, var(--fg-accent) 20%, transparent)",
    outline: "1px solid color-mix(in oklab, var(--fg-accent) 50%, transparent)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--bg-neutral)",
    border: "0",
    color: "var(--fg-muted)",
    paddingInline: "0.4em",
  },
  ".cm-searchMatch": {
    backgroundColor:
      "color-mix(in oklab, var(--fg-attention) 25%, transparent)",
  },
  ".cm-searchMatch-selected": {
    backgroundColor:
      "color-mix(in oklab, var(--fg-attention) 50%, transparent)",
  },
});

// ---- what somebody else changed, marked where it is until it's been seen ----

const cameIn = StateEffect.define<readonly { from: number; to: number }[]>({
  map: (at, m) =>
    at.map((r) => ({ from: m.mapPos(r.from, -1), to: m.mapPos(r.to, 1) })),
});
const seen = StateEffect.define<null>();
const reveal = StateEffect.define<{ from: number; to: number } | null>();

const theirLine = Decoration.line({ class: "cm-theirs" });
const shownLine = Decoration.line({ class: "cm-shown" });
class TheirGutter extends GutterMarker {
  override elementClass = "cm-theirs-gutter";
}
const theirGutter = new TheirGutter();

/** The start of every line that `[from, to)` touches; an empty range is the line it's in. */
function linesAt(doc: Text, from: number, to: number): number[] {
  const starts: number[] = [];
  let line = doc.lineAt(Math.min(from, doc.length));
  for (;;) {
    starts.push(line.from);
    if (line.to + 1 >= to || line.number === doc.lines) return starts;
    line = doc.line(line.number + 1);
  }
}

const theirs = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    let next = marks.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(seen)) next = Decoration.none;
      if (e.is(cameIn)) {
        const had = new Set<number>();
        next.between(0, tr.state.doc.length, (from) => void had.add(from));
        const add = new Set(
          e.value.flatMap((r) => linesAt(tr.state.doc, r.from, r.to)),
        );
        next = next.update({
          add: [...add]
            .filter((from) => !had.has(from))
            .sort((a, b) => a - b)
            .map((from) => theirLine.range(from)),
        });
      }
    }
    return next;
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    lineNumberMarkers.compute([f], (state) => {
      const at: number[] = [];
      state.field(f).between(0, state.doc.length, (from) => void at.push(from));
      return RangeSet.of(
        [...new Set(at)].map((from) => theirGutter.range(from)),
      );
    }),
  ],
});

/** The lines that landed last, so a page following somebody can show them arrive (workspace.css, `.ws-follows`). */
const landedLine = Decoration.line({ class: "cm-landed" });
const landed = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects) {
      if (e.is(seen)) return Decoration.none;
      if (e.is(cameIn))
        return Decoration.set(
          [
            ...new Set(
              e.value.flatMap((r) => linesAt(tr.state.doc, r.from, r.to)),
            ),
          ]
            .sort((a, b) => a - b)
            .map((from) => landedLine.range(from)),
        );
    }
    return marks.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Lines somebody was sent to: a search's result, a diff's line, a step being followed. */
const shown = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const e of tr.effects)
      if (e.is(reveal))
        return e.value === null
          ? Decoration.none
          : Decoration.set(
              linesAt(tr.state.doc, e.value.from, e.value.to).map((from) =>
                shownLine.range(from),
              ),
            );
    return marks.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ---- the same lines, changed by both: theirs under yours, to choose between ----

export type Choice = "mine" | "theirs" | "both";

const clashed = StateEffect.define<readonly Clash[]>();
const chose = StateEffect.define<number>();
let clashIds = 0;

class ClashWidget extends WidgetType {
  readonly id: number;
  readonly clash: Clash;
  constructor(id: number, clash: Clash) {
    super();
    this.id = id;
    this.clash = clash;
  }
  override eq(other: ClashWidget): boolean {
    return other.id === this.id;
  }
  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-clash";
    box.setAttribute("role", "group");
    const gone = this.clash.theirs === "";
    const cut = this.clash.mine === "";
    const words = document.createElement("p");
    // One line is "this line": most clashes are one, and the plural reads as more than happened.
    const lines = (text: string): number =>
      text.replace(/\n$/, "").split("\n").length;
    const one = lines(cut ? this.clash.theirs : this.clash.mine) === 1;
    words.textContent = gone
      ? one
        ? "This line was taken out of the file while you were changing it."
        : "These lines were taken out of the file while you were changing them."
      : cut
        ? one
          ? "A line you took out here changed in the file. It now says:"
          : "Lines you took out here changed in the file. They now say:"
        : one
          ? "This line changed in the file too. It now says:"
          : "These lines changed in the file too. They now say:";
    box.setAttribute("aria-label", words.textContent);
    box.append(words);
    if (!gone) {
      const pre = document.createElement("pre");
      pre.textContent = this.clash.theirs.replace(/\n$/, "");
      box.append(pre);
    }
    const acts = document.createElement("div");
    acts.className = "cm-clash-acts";
    const offer = (words_: string, choice: Choice): void => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-sm";
      b.textContent = words_;
      b.addEventListener("click", () => {
        settle(view, this.id, choice);
        view.focus();
      });
      acts.append(b);
    };
    offer(cut ? "Leave them out" : "Keep yours", "mine");
    offer(
      gone ? "Take them out" : cut ? "Put them back in" : "Use the file's",
      "theirs",
    );
    if (!gone && !cut) offer("Keep both", "both");
    box.append(acts);
    return box;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

const clashes = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    let next = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(chose))
        next = next.update({
          filter: (_from, _to, d) => clashOf(d)?.id !== e.value,
        });
      if (e.is(clashed))
        next = next.update({
          add: e.value.flatMap((c) => {
            const id = ++clashIds;
            const mine = Decoration.mark({
              class: "cm-clash-mine",
              clash: { id, clash: c },
              inclusive: true,
            });
            const under = Decoration.widget({
              widget: new ClashWidget(id, c),
              clash: { id, clash: c },
              block: true,
              side: c.mine === "" ? -1 : 1,
            });
            // Under its last line: a block sits at a line's end, and `to` is the start of the line after. Where you
            // took the lines out there's no line of yours, so it goes over the one that follows.
            const doc = tr.state.doc;
            if (c.mine === "") return [under.range(doc.lineAt(c.from).from)];
            const end =
              c.to > c.from && doc.lineAt(c.to).from === c.to ? c.to - 1 : c.to;
            return [
              ...(end > c.from ? [mine.range(c.from, end)] : []),
              under.range(doc.lineAt(end).to),
            ];
          }),
          sort: true,
        });
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function clashOf(
  d: Decoration,
): { readonly id: number; readonly clash: Clash } | undefined {
  const spec: unknown = d.spec;
  if (typeof spec !== "object" || spec === null) return undefined;
  const c: unknown = Reflect.get(spec, "clash");
  return c as { readonly id: number; readonly clash: Clash } | undefined;
}

/** How many choices are still open: the file isn't saved while there are any. */
export function openClashes(state: EditorState): number {
  let n = 0;
  state.field(clashes).between(0, state.doc.length, (_f, _t, d) => {
    const spec: unknown = d.spec;
    if (
      typeof spec === "object" &&
      spec !== null &&
      Reflect.get(spec, "block") === true
    )
      n += 1;
  });
  return n;
}

/** Where the first one is, to be taken to it. */
export function firstClash(state: EditorState): number | undefined {
  let at: number | undefined;
  state.field(clashes).between(0, state.doc.length, (from) => {
    at ??= from;
  });
  return at;
}

function settle(view: EditorView, id: number, choice: Choice): void {
  const found: { from: number; to: number; clash: Clash }[] = [];
  view.state.field(clashes).between(0, view.state.doc.length, (f, end, d) => {
    const c = clashOf(d);
    if (c?.id !== id) return;
    found.push({ from: f, to: end, clash: c.clash });
  });
  const [first] = found;
  if (first === undefined) return;
  const from = Math.min(...found.map((x) => x.from));
  const to = Math.max(...found.map((x) => x.to));
  const theirs_ = first.clash.theirs;
  const cut = first.clash.mine === "";
  const doc = view.state.doc;
  const line = theirs_.replace(/\n$/, "");
  let changes: ChangeSpec | undefined;
  if (cut)
    changes = choice === "mine" ? undefined : { from, insert: `${line}\n` };
  else if (choice === "both") changes = { from: to, insert: `\n${line}` };
  else if (choice === "theirs")
    changes =
      theirs_ === ""
        ? {
            from: doc.lineAt(from).from,
            to: Math.min(doc.lineAt(to).to + 1, doc.length),
          }
        : { from: doc.lineAt(from).from, to, insert: line };
  view.dispatch({
    ...(changes === undefined ? {} : { changes }),
    effects: chose.of(id),
    userEvent: "input.choose",
  });
}

// ---- putting changes in ----

/** Somebody else's change, put in around the cursor. It isn't in the undo history, so undoing takes back only yours. */
export function putIn(
  view: EditorView,
  changes: readonly TextChange[],
  found: readonly Clash[],
): void {
  const set = view.state.changes([...changes]);
  const at: { from: number; to: number }[] = [];
  set.iterChangedRanges((_a, _b, from, to) => void at.push({ from, to }));
  view.dispatch({
    changes: set,
    effects: [cameIn.of(at), clashed.of(found)],
    annotations: [
      Transaction.addToHistory.of(false),
      Transaction.remote.of(true),
    ],
  });
}

/** This person's own words, put back: an edit of theirs, which undo takes out again. */
export function putBack(
  view: EditorView,
  changes: readonly TextChange[],
  found: readonly Clash[],
): void {
  view.dispatch({
    changes: [...changes],
    effects: clashed.of(found),
    userEvent: "input.putback",
  });
}

/** Whether a change was somebody else's. */
export const isTheirs = (tr: Transaction): boolean =>
  tr.annotation(Transaction.remote) === true;

/** The places somebody else changed and nobody has said they've seen, as line starts. */
export function unseen(state: EditorState): readonly number[] {
  const at: number[] = [];
  let last = -2;
  state.field(theirs).between(0, state.doc.length, (from) => {
    const n = state.doc.lineAt(from).number;
    if (n !== last && n !== last + 1) at.push(from);
    last = n;
  });
  return at;
}

export const sawThem = (view: EditorView): void =>
  view.dispatch({ effects: seen.of(null) });

/** Take the person to these lines (from 1), and mark them. */
export function goTo(view: EditorView, line: number, end = line): void {
  const { doc } = view.state;
  const first = doc.line(Math.max(1, Math.min(line, doc.lines)));
  const last = doc.line(Math.max(first.number, Math.min(end, doc.lines)));
  view.dispatch({
    selection: { anchor: first.from },
    effects: [
      reveal.of({ from: first.from, to: last.to }),
      EditorView.scrollIntoView(first.from, { y: "center" }),
    ],
  });
}

/** What a file indents with, by its own lines; two spaces where it doesn't say. */
export function indentOf(text: string): string {
  let tabs = 0;
  const widths = new Map<number, number>();
  let before = 0;
  for (const l of text.split("\n", 2000)) {
    if (l.trim() === "") continue;
    if (l.startsWith("\t")) tabs += 1;
    const n = /^ */.exec(l)?.[0].length ?? 0;
    const step = Math.abs(n - before);
    if (step > 1 && step <= 8) widths.set(step, (widths.get(step) ?? 0) + 1);
    before = n;
  }
  const [most] = [...widths].sort((a, b) => b[1] - a[1]);
  if (tabs > (most?.[1] ?? 0)) return "\t";
  return " ".repeat(most?.[0] ?? 2);
}

/** Its language, fetched when it's wanted; none where nothing knows the name. */
export async function languageOf(path: string): Promise<Extension> {
  const { languages } = await import("@codemirror/language-data");
  const found = LanguageDescription.matchFilename(
    languages,
    path.slice(path.lastIndexOf("/") + 1),
  );
  return found === null ? [] : await found.load();
}

export interface Setup {
  readonly path: string;
  readonly text: string;
  readonly wrap: boolean;
  readonly onSave: () => void;
  readonly onUpdate: (state: EditorState, typed: boolean) => void;
}

/** Long lines wrap while there's less room than this, about 80 letters: scrolled sideways to one, the rest look empty. */
const WRAPS_UNDER = 704;
const wrapping = new Compartment();
const NO_WRAP: Extension = [];

/** Wraps, or stops, as the room it has changes. A file that's always wrapped isn't given to this. */
export function wrapsIn(v: EditorView, width: number): void {
  if (width === 0) return;
  const wraps = width < WRAPS_UNDER;
  if (wraps === (wrapping.get(v.state) !== NO_WRAP)) return;
  v.dispatch({
    effects: wrapping.reconfigure(wraps ? EditorView.lineWrapping : NO_WRAP),
  });
}
export function editorState(s: Setup, language: Extension): EditorState {
  return EditorState.create({
    doc: s.text,
    extensions: [
      // The text keeps "\n" for itself: a stray CR stays a character, and is saved as it was.
      EditorState.lineSeparator.of("\n"),
      EditorView.clipboardInputFilter.of((pasted) =>
        pasted.replaceAll("\r\n", "\n"),
      ),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentUnit.of(indentOf(s.text)),
      EditorState.tabSize.of(4),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      syntaxHighlighting(colors),
      look,
      theirs,
      landed,
      shown,
      clashes,
      language,
      wrapping.of(s.wrap ? EditorView.lineWrapping : NO_WRAP),
      EditorView.contentAttributes.of({
        "aria-label": `${s.path}. Tab indents; press Escape, then Tab, to leave.`,
        spellcheck: "false",
        autocapitalize: "off",
        autocorrect: "off",
      }),
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            s.onSave();
            return true;
          },
        },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((u) => {
        s.onUpdate(
          u.state,
          u.docChanged && !u.transactions.every((tr) => isTheirs(tr)),
        );
      }),
    ],
  });
}
