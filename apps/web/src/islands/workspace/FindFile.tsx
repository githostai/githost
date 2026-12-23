// Finding a file by its name (⌘P): the names come once from the machine and are looked through here at every key
// (lib/workspace/find.ts), so it answers as fast as you type.
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { splitPath } from "../../lib/machine-view";
import { findFiles, type Found } from "../../lib/workspace/find";
import { Ico } from "./Ico.tsx";

interface Props {
  /** Undefined while they're being fetched. */
  names: readonly string[] | undefined;
  /** They couldn't be, after a few tries. */
  failed: boolean;
  onAgain: () => void;
  recent: readonly string[];
  onOpen: (path: string) => void;
  onClose: () => void;
}

/** A path with what was typed marked in it, its name first. */
function Marked({ path, at }: Found): ReactNode {
  const { dir, name } = splitPath(path);
  const hit = new Set(at);
  const run = (text: string, from: number): ReactNode[] =>
    Array.from(text).map((c, i) =>
      hit.has(from + i) ? <mark key={i}>{c}</mark> : c,
    );
  return (
    <>
      <span className="ws-find-n">{run(name, path.length - name.length)}</span>
      {dir !== "" && <span className="ws-find-d">{run(dir, 0)}</span>}
    </>
  );
}

export function FindFile({
  names,
  failed,
  onAgain,
  recent,
  onOpen,
  onClose,
}: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const [asked, setAsked] = useState("");
  const [on, setOn] = useState(0);
  const found = useMemo(
    () => findFiles(names ?? recent, asked, recent),
    [names, recent, asked],
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    list.current?.children[on]?.scrollIntoView({ block: "nearest" });
  }, [on]);
  const open = (path: string): void => {
    dialog.current?.close();
    onOpen(path);
  };
  /** Enter came before the names had: the file is opened once they're here, unless more is typed first. */
  const [early, setEarly] = useState(false);
  const best = found[on]?.path;
  const go = useRef(open);
  go.current = open;
  useEffect(() => {
    if (!early || names === undefined) return;
    setEarly(false);
    if (best !== undefined) go.current(best);
  }, [early, names, best]);
  const move = (by: number): void =>
    setOn((n) =>
      found.length === 0 ? 0 : (n + by + found.length) % found.length,
    );
  return (
    <dialog
      ref={dialog}
      className="ws-find"
      aria-label="Find a file"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) dialog.current?.close();
      }}
    >
      <input
        className="ws-find-in"
        role="combobox"
        aria-expanded="true"
        aria-controls={`${id}-l`}
        aria-activedescendant={
          found.length > 0 ? `${id}-${String(on)}` : undefined
        }
        aria-label="Part of a file's name"
        placeholder="Part of a file's name"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={asked}
        onChange={(e) => {
          setAsked(e.currentTarget.value);
          setOn(0);
          setEarly(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") move(1);
          else if (e.key === "ArrowUp") move(-1);
          else if (e.key === "Enter") {
            if (best !== undefined) open(best);
            else if (names === undefined && asked !== "") setEarly(true);
          } else return;
          e.preventDefault();
        }}
      />
      <ul ref={list} role="listbox" id={`${id}-l`} aria-label="Files">
        {found.map((f, i) => (
          <li
            key={f.path}
            id={`${id}-${String(i)}`}
            role="option"
            aria-selected={i === on}
            onPointerMove={() => setOn(i)}
            onClick={() => open(f.path)}
          >
            <Ico name="file" />
            <Marked {...f} />
          </li>
        ))}
      </ul>
      <p className="ws-find-none" role="status">
        {found.length > 0
          ? ""
          : names !== undefined
            ? `No file's name has “${asked}” in it.`
            : failed
              ? "The files' names couldn't be read."
              : "Reading the files' names…"}
      </p>
      {names === undefined && failed && (
        <button type="button" className="btn btn-sm" onClick={onAgain}>
          Try again
        </button>
      )}
    </dialog>
  );
}
