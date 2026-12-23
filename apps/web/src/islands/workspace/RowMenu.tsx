// What can be done with one file or folder in the tree: the row's "…", or a right press on it.
import { useEffect, useRef, type ReactNode } from "react";
import { splitPath, type Whose } from "../../lib/machine-view";
import { takeHref } from "./machine-calls.ts";

/** The row it's for, and where on the page it opens. */
export interface MenuAt {
  readonly path: string;
  readonly folder: boolean;
  readonly x: number;
  readonly y: number;
}

export type RowAct = "new-file" | "new-folder" | "move" | "remove";

export function RowMenu({
  whose,
  at,
  onAct,
  onClose,
}: {
  whose: Whose;
  at: MenuAt;
  onAct: (what: RowAct, path: string, folder: boolean) => void;
  onClose: () => void;
}): ReactNode {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const m = menu.current;
    if (m === null) return;
    const from = document.activeElement;
    m.showPopover();
    // Kept on the page, whichever row it's for.
    const { width, height } = m.getBoundingClientRect();
    m.style.left = `${String(Math.max(8, Math.min(at.x, window.innerWidth - width - 8)))}px`;
    m.style.top = `${String(Math.max(8, Math.min(at.y, window.innerHeight - height - 8)))}px`;
    m.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => {
      // Back to its row, unless what was chosen has put the keyboard somewhere already.
      if (
        from instanceof HTMLElement &&
        (document.activeElement === document.body ||
          m.contains(document.activeElement))
      ) {
        // A row's "…" shows only while the keyboard or the pointer is in the row, and can't take focus until then.
        from
          .closest(".mc-row")
          ?.querySelector<HTMLElement>(".mc-row-open")
          ?.focus();
        from.focus();
      }
    };
  }, [at]);
  const act = (what: RowAct, words: string): ReactNode => (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      onClick={() => {
        onClose();
        onAct(what, at.path, at.folder);
      }}
    >
      {words}
    </button>
  );
  return (
    <div
      ref={menu}
      popover="auto"
      role="menu"
      aria-label={splitPath(at.path).name}
      className="ws-menu"
      onToggle={(e) => {
        if (e.newState === "closed") onClose();
      }}
      onKeyDown={(e) => {
        const all = [
          ...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]"),
        ];
        const i = all.findIndex((x) => x === document.activeElement);
        if (e.key === "ArrowDown") all[(i + 1) % all.length]?.focus();
        else if (e.key === "ArrowUp") all.at(i - 1)?.focus();
        else if (e.key === "Home") all[0]?.focus();
        else if (e.key === "End") all.at(-1)?.focus();
        else if (e.key === "Tab") onClose();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {act("new-file", at.folder ? "New file in it" : "New file beside it")}
      {act(
        "new-folder",
        at.folder ? "New folder in it" : "New folder beside it",
      )}
      {act("move", "Rename or move…")}
      <a
        role="menuitem"
        tabIndex={-1}
        href={takeHref(whose, at.path, at.folder)}
        download
        onClick={onClose}
      >
        {at.folder ? "Take out, as a .tar.gz" : "Take out"}
      </a>
      {act("remove", "Delete…")}
    </div>
  );
}
