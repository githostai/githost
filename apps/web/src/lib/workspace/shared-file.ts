// A file somebody has open while others may be writing it (program#489): what's in the file, what of it is this
// person's, and what to do when it changes under them. No page here and no calls: islands/workspace/CodeEditor.tsx
// draws it and lib/workspace/files.ts reads and saves.
//
// Three texts are kept, all with "\n" for a line's end:
// - `inFile`: the file as last read or saved. What's typed and isn't in it yet is the difference to this.
// - `withoutMine`: the file as it would be had this person saved nothing. The difference between the two is what
//   they've put in the file, which is how a change that takes it out again is noticed. That happens when an agent
//   writes back a copy it read before they saved, and it looks just like an agent that meant to: so the page says
//   what's true of both, that it was taken out, and offers it back.
import {
  applyChanges,
  mergeText,
  type Clash,
  type TextChange,
} from "./merge-text.ts";

export interface SharedFile {
  readonly inFile: string;
  readonly withoutMine: string;
  /** The machine's name for what's in the file, sent with a save so that it's made only if that's still there. */
  readonly etag: string;
}

/** Somebody else's change, as it reaches the text on the page. */
export interface Arrival {
  readonly file: SharedFile;
  /** What to change in the text on the page, by its positions now. */
  readonly changes: readonly TextChange[];
  /** Lines both changed, by positions once `changes` are made. */
  readonly clashes: readonly Clash[];
  /** What this person had put in the file and the new one hasn't got; undefined where it's all still there. */
  readonly takenOut: TakenOut | undefined;
}

/** Enough to say what was taken out, and to put it back later into whatever the text is by then. */
export interface TakenOut {
  readonly before: string;
  readonly mine: string;
  /** The lines of theirs that aren't there any more; none where what they'd done was to take lines out. */
  readonly lost: readonly string[];
}

export const opened = (text: string, etag: string): SharedFile => ({
  inFile: text,
  withoutMine: text,
  etag,
});

/** What was sent is in the file now. */
export const saved = (
  file: SharedFile,
  text: string,
  etag: string,
): SharedFile => ({ ...file, inFile: text, etag });

/** `text` with the changes made, and their version wherever both had changed the same lines. */
function withTheirs(base: string, text: string, theirs: string): string {
  const m = mergeText(base, text, theirs);
  return applyChanges(
    applyChanges(text, m.changes),
    m.clashes.map((c) => ({ from: c.from, to: c.to, insert: c.theirs })),
  );
}

/** The file changed to `theirs` while the page shows `text`. */
export function arrived(
  file: SharedFile,
  text: string,
  theirs: string,
  etag: string,
): Arrival {
  const { changes, clashes } = mergeText(file.inFile, text, theirs);
  const missing = mergeText(file.withoutMine, theirs, file.inFile);
  // Only a line this person wrote counts, not one beside it that somebody took out. And not one they've gone on typing
  // in since: that's still on the page, in a clash that asks about the same thing.
  const known = new Set(
    [file.withoutMine, theirs, ...clashes.map((c) => c.was)].flatMap((t) =>
      t.split("\n"),
    ),
  );
  const lost = file.inFile
    .split("\n")
    .filter((l) => l.trim() !== "" && !known.has(l));
  const out =
    lost.length > 0
      ? missing.changes.length + missing.clashes.length > 0
      : missing.changes.length > 0 && clashes.length === 0;
  return {
    file: {
      inFile: theirs,
      withoutMine: withTheirs(file.inFile, file.withoutMine, theirs),
      etag,
    },
    changes,
    clashes,
    takenOut: out
      ? { before: file.withoutMine, mine: file.inFile, lost }
      : undefined,
  };
}

/** What putting it back would change in `text`: nothing of anybody else's, unless they changed the same lines. */
export function puttingBack(
  out: Pick<TakenOut, "before" | "mine">,
  text: string,
): {
  readonly changes: readonly TextChange[];
  readonly clashes: readonly Clash[];
} {
  return mergeText(out.before, text, out.mine);
}

/** How a file's lines end, kept so that it's saved as it was found: CRLF only where every line has it. */
export interface Ends {
  readonly crlf: boolean;
}

/**
 * A file's bytes as text to edit, or undefined where they aren't text: not UTF-8, or with a NUL in them. Editing those
 * would change bytes nobody touched. A byte-order mark stays, as the text's first character.
 */
export function readText(
  bytes: ArrayBuffer,
): { readonly text: string; readonly ends: Ends } | undefined {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return undefined;
  }
  if (raw.includes("\0")) return undefined;
  // One stray CR elsewhere, and the file is left with its CRs as characters, so nothing is rewritten unasked.
  const crlf = raw.includes("\r\n") && !/(^|[^\r])\n|\r(?!\n)/.test(raw);
  return { text: crlf ? raw.replaceAll("\r\n", "\n") : raw, ends: { crlf } };
}

/** The text as the file's bytes, with its own line endings back. */
export const toBytes = (text: string, ends: Ends): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(ends.crlf ? text.replaceAll("\n", "\r\n") : text);
