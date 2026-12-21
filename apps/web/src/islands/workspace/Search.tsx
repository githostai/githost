// Searching all the files (⌘⇧F), beside the editor: results come as they're found, and pressing one opens the file at
// that line. A search still running stops when what's asked changes, or when this closes.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { splitPath, type Whose } from "../../lib/machine-view";
import {
  searchFiles,
  type Asked,
  type Done,
  type FoundIn,
  type FoundLine,
} from "../../lib/workspace/search";

interface Props {
  whose: Whose;
  /** Raised to put the cursor in the box. */
  focus: number;
  shown: boolean;
  onOpen: (path: string, line: number) => void;
}

const PAUSE_MS = 250;

function Hit({ text, hits }: FoundLine): ReactNode {
  const parts: ReactNode[] = [];
  let at = 0;
  // Its indent says nothing in a list this narrow.
  const cut = /^\s*/.exec(text)?.[0].length ?? 0;
  const first = hits[0]?.[0] ?? cut;
  at = Math.min(cut, first);
  // A long way in, it starts a little before, so that what was looked for is in sight.
  if (first - at > 24) {
    at = text.lastIndexOf(" ", first - 12) + 1;
    if (at < first - 24) at = first - 12;
    parts.push("…");
  }
  for (const [from, to] of hits) {
    parts.push(
      text.slice(at, from),
      <mark key={from}>{text.slice(from, to)}</mark>,
    );
    at = to;
  }
  return (
    <>
      {parts}
      {text.slice(at)}
    </>
  );
}

export function Search({ whose, focus, shown, onOpen }: Props): ReactNode {
  const page = useId();
  const input = useRef<HTMLInputElement>(null);
  const [asked, setAsked] = useState<Asked>({
    q: "",
    case: false,
    word: false,
    regex: false,
    include: "",
  });
  const [found, setFound] = useState<readonly FoundIn[]>([]);
  const [end, setEnd] = useState<
    Done | string | { readonly looking: boolean } | undefined
  >();
  useEffect(() => {
    if (focus > 0) {
      input.current?.focus();
      input.current?.select();
    }
  }, [focus]);
  useEffect(() => {
    if (asked.q.trim() === "") {
      setFound([]);
      setEnd(undefined);
      return;
    }
    const stop = new AbortController();
    const t = window.setTimeout(() => {
      // `looking` turns true once something new is found: until then the list is the last search's.
      setEnd({ looking: false });
      let first = true;
      void searchFiles(
        whose,
        asked,
        page,
        (f) => {
          // The last results stay until the first new one, so the list doesn't blink at each key.
          setFound((had) => (first ? [f] : [...had, f]));
          if (first) setEnd({ looking: true });
          first = false;
        },
        stop.signal,
      ).then(
        (e) => {
          if (first) setFound([]);
          setEnd(e);
        },
        () => {
          if (!stop.signal.aborted) setEnd("githost couldn't be reached.");
        },
      );
    }, PAUSE_MS);
    return () => {
      window.clearTimeout(t);
      stop.abort();
    };
  }, [whose, asked, page]);
  const option = (
    k: "case" | "word" | "regex",
    sign: string,
    name: string,
  ): ReactNode => (
    <button
      type="button"
      aria-pressed={asked[k]}
      title={name}
      onClick={() => setAsked((a) => ({ ...a, [k]: !a[k] }))}
    >
      <span aria-hidden="true">{sign}</span>
    </button>
  );
  const lines = found.reduce((n, f) => n + f.lines.length, 0);
  return (
    <section
      className="ws-search"
      aria-label="Search the files"
      hidden={!shown}
    >
      <div className="ws-search-box">
        <input
          ref={input}
          type="search"
          aria-label="Search the files"
          placeholder="Search the files"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          value={asked.q}
          onChange={(e) => setAsked({ ...asked, q: e.currentTarget.value })}
        />
        <div role="group" aria-label="How to match">
          {option("case", "Aa", "Match case")}
          {option("word", "W", "Whole word")}
          {option("regex", ".*", "Regular expression")}
        </div>
      </div>
      <input
        className="ws-search-in"
        aria-label="Which files, such as *.ts, or !test to leave out"
        placeholder="Which files, such as *.ts"
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        value={asked.include}
        onChange={(e) => setAsked({ ...asked, include: e.currentTarget.value })}
      />
      <p className="ws-search-end" role="status">
        {end === undefined
          ? ""
          : typeof end === "string"
            ? end
            : "looking" in end
              ? !end.looking
                ? "Looking…"
                : `Looking… ${String(lines)} ${lines === 1 ? "line" : "lines"} so far`
              : lines === 0
                ? "Nothing found."
                : `${String(lines)} ${lines === 1 ? "line" : "lines"} in ${String(found.length)} ${found.length === 1 ? "file" : "files"}${end.stopped === null ? "" : ". There are more, so narrow it down"}.`}
      </p>
      <ol className="ws-search-l">
        {found.map((f) => {
          const { dir, name } = splitPath(f.path);
          return (
            <li key={f.path}>
              <p title={f.path}>
                <b>{name}</b> {dir}
              </p>
              <ol>
                {f.lines.map((l) => (
                  <li key={l.line}>
                    <button
                      type="button"
                      onClick={() => onOpen(f.path, l.line)}
                    >
                      <span className="ws-search-n">{l.line}</span>
                      <code>
                        <Hit {...l} />
                      </code>
                    </button>
                  </li>
                ))}
              </ol>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
