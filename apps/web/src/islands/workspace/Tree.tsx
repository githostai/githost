import {
  useMemo,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { IconName } from "../../components/icons";
import {
  joinPath,
  lookOf,
  type MachineEntry,
  type MachineListing,
  type Whose,
} from "../../lib/machine-view";
import { Ico } from "./Ico.tsx";
import type { Beside } from "./Workspace.tsx";
import type { MenuAt } from "./RowMenu.tsx";

/**
 * The arrow keys in the tree, as in any editor: up and down through what shows, right opens a folder or goes into it,
 * left closes it or goes to the one it's in. Tab still reaches every row, so nothing depends on knowing this.
 */
export function treeKeys(e: KeyboardEvent<HTMLElement>): void {
  if (e.metaKey || e.ctrlKey || e.altKey || !(e.target instanceof HTMLElement))
    return;
  const row = e.target.closest<HTMLElement>(".mc-row-open");
  if (row === null) return;
  const rows = [
    ...e.currentTarget.querySelectorAll<HTMLElement>(".mc-row-open"),
  ];
  const i = rows.indexOf(row);
  const open = row.getAttribute("aria-expanded");
  let to: HTMLElement | null | undefined;
  if (e.key === "ArrowDown") to = rows[i + 1];
  else if (e.key === "ArrowUp") to = rows[i - 1];
  else if (e.key === "Home") to = rows[0];
  else if (e.key === "End") to = rows.at(-1);
  else if (e.key === "ArrowRight" && open === "false") row.click();
  else if (e.key === "ArrowRight" && open === "true") to = rows[i + 1];
  else if (e.key === "ArrowLeft" && open === "true") row.click();
  else if (e.key === "ArrowLeft")
    to = row
      .closest("ul")
      ?.closest("li")
      ?.querySelector<HTMLElement>(".mc-row-open");
  else return;
  e.preventDefault();
  to?.focus();
}

const HIDDEN: ReadonlySet<string> = new Set([".git", ".xdg"]);

interface TreeProps {
  whose: Whose;
  dir: string;
  level: number;
  listings: ReadonlyMap<string, MachineListing>;
  open: ReadonlySet<string>;
  fresh: ReadonlySet<string>;
  current: string;
  /** Somebody else at work here: their face goes on the file they're in, or on the closed folder that holds it. */
  beside: Beside | undefined;
  /** Files that aren't as they were last committed, and whether each is new. */
  changed: ReadonlyMap<string, boolean>;
  drop: string | null;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onMenu: (at: MenuAt) => void;
  onDragOver: (e: DragEvent, dir: string) => void;
  onDrop: (e: DragEvent, dir: string) => void;
}

/**
 * One folder's entries, folders first, then files, each by name: a nested list of buttons, a folder's
 * saying whether it's open. The arrow keys move through them (`treeKeys`).
 */
export function Tree(p: TreeProps): ReactNode {
  const listing = p.listings.get(p.dir);
  const entries = useMemo(
    () =>
      // Git's own folder and githost's own settings aren't anybody's work; the terminal has them for whoever wants them.
      (listing?.entries ?? [])
        .filter((e) => !HIDDEN.has(e.name))
        .sort((x, y) =>
          (x.type === "dir") === (y.type === "dir")
            ? x.name.localeCompare(y.name)
            : x.type === "dir"
              ? -1
              : 1,
        ),
    [listing],
  );
  return (
    <ul className="mc-tl" aria-label={p.level === 1 ? "Its folder" : undefined}>
      {entries.map((e) => (
        <TreeItem key={e.name} {...p} entry={e} />
      ))}
    </ul>
  );
}

function TreeItem(p: TreeProps & { entry: MachineEntry }): ReactNode {
  const { entry } = p;
  const path = joinPath(p.dir, entry.name);
  const dir = entry.type === "dir";
  const isOpen = dir && p.open.has(path);
  const isNew = p.changed.get(path);
  // A closed folder says that something in it has changed, as its files would.
  const holds =
    dir &&
    !isOpen &&
    p.changed.size > 0 &&
    [...p.changed.keys()].some((c) => c.startsWith(`${path}/`));
  const icon: IconName = dir
    ? "file-directory"
    : lookOf(path) === "log"
      ? "list-unordered"
      : "file";
  return (
    <li
      className={p.drop === path ? "mc-ti drop" : "mc-ti"}
      onDragOver={dir ? (e) => p.onDragOver(e, path) : undefined}
      onDrop={dir ? (e) => p.onDrop(e, path) : undefined}
    >
      <div
        className={`mc-row${p.current === path ? " cur" : ""}${isNew !== undefined || holds ? " ws-ch" : ""}`}
        style={{ "--l": p.level } as React.CSSProperties}
        onContextMenu={(e) => {
          e.preventDefault();
          p.onMenu({ path, folder: dir, x: e.clientX, y: e.clientY });
        }}
      >
        <button
          type="button"
          className="mc-row-open"
          data-path={path}
          aria-expanded={dir ? isOpen : undefined}
          aria-current={p.current === path ? "true" : undefined}
          onClick={() => (dir ? p.onToggle(path) : p.onOpen(path))}
        >
          <span className="mc-tw" aria-hidden="true">
            {dir ? (isOpen ? "▾" : "▸") : ""}
          </span>
          <Ico name={icon} />
          <span className="mc-tn">{entry.name}</span>
          {p.beside !== undefined &&
            (p.beside.path === path ||
              (dir && !isOpen && p.beside.path.startsWith(`${path}/`))) && (
              <span className="ws-face" title={p.beside.words}>
                {p.beside.face}
                <span className="sr-only">, {p.beside.words}</span>
              </span>
            )}
          {entry.branch !== undefined && (
            <span className="mc-tbranch mono">
              <span className="sr-only"> on branch {entry.branch}</span>
              <span aria-hidden="true">{entry.branch}</span>
            </span>
          )}
          {isNew !== undefined && (
            <span className="ws-mark" title={isNew ? "New" : "Changed"}>
              <span aria-hidden="true">{isNew ? "N" : "M"}</span>
              <span className="sr-only">
                {isNew ? ", new" : ", changed"}, not committed
              </span>
            </span>
          )}
          {holds && (
            <span className="ws-mark" title="Something in it has changed">
              <span aria-hidden="true">•</span>
              <span className="sr-only">, something in it has changed</span>
            </span>
          )}
          {p.fresh.has(path) && (
            <span className="mc-tfresh">just now, from you</span>
          )}
        </button>
        <button
          type="button"
          className="mc-take"
          aria-label={`What to do with ${entry.name}`}
          aria-haspopup="menu"
          onClick={(e) => {
            const { left, bottom } = e.currentTarget.getBoundingClientRect();
            p.onMenu({ path, folder: dir, x: left, y: bottom });
          }}
        >
          <Ico name="kebab-horizontal" />
        </button>
      </div>
      {isOpen && (
        <Tree
          whose={p.whose}
          dir={path}
          level={p.level + 1}
          listings={p.listings}
          open={p.open}
          fresh={p.fresh}
          current={p.current}
          beside={p.beside}
          changed={p.changed}
          drop={p.drop}
          onToggle={p.onToggle}
          onOpen={p.onOpen}
          onMenu={p.onMenu}
          onDragOver={p.onDragOver}
          onDrop={p.onDrop}
        />
      )}
    </li>
  );
}
