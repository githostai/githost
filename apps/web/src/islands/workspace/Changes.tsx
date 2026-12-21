// What's changed in the folder, at the side: each clone's files that aren't in a commit yet, which is what somebody
// about to commit wants first, then its commits that aren't pushed, then what else its branch holds. Pressing a file
// opens it on what changed in it.
import type { ReactNode } from "react";
import { joinPath, splitPath } from "../../lib/machine-view";
import type { ChangedFile, Clone } from "../MachineChanges.tsx";

const many = (n: number, one: string): string =>
  `${String(n)} ${one}${n === 1 ? "" : "s"}`;

function Files({
  clone,
  files,
  current,
  onOpen,
}: {
  clone: Clone;
  files: readonly ChangedFile[];
  current: string | undefined;
  onOpen: (path: string) => void;
}): ReactNode {
  return (
    <ul>
      {files.map((f) => {
        const path = joinPath(clone.path, f.path);
        const { dir, name } = splitPath(f.path);
        return (
          <li key={f.path}>
            <button
              type="button"
              aria-current={current === path ? "true" : undefined}
              title={f.path}
              onClick={() => onOpen(path)}
            >
              <span className="ws-ch-n">
                {name} {dir !== "" && <span>{dir}</span>}
              </span>
              <span className="ws-ch-c">
                {f.gone ? (
                  "deleted"
                ) : f.added === null || f.deleted === null ? (
                  "not text"
                ) : (
                  <>
                    {f.new && <span className="sr-only">new, </span>}
                    {f.added > 0 && <span className="ch-add">+{f.added}</span>}
                    {f.deleted > 0 && (
                      <span className="ch-del">−{f.deleted}</span>
                    )}
                  </>
                )}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function Changes({
  clones,
  failed,
  shown,
  current,
  onOpen,
}: {
  /** Undefined until they've been read once. */
  clones: readonly Clone[] | undefined;
  failed: boolean;
  shown: boolean;
  current: string | undefined;
  onOpen: (path: string) => void;
}): ReactNode {
  const some = (clones ?? []).filter(
    (c) => c.files.length > 0 || c.commits.length > 0,
  );
  return (
    <section className="ws-changes" aria-label="Changes" hidden={!shown}>
      {clones === undefined ? (
        <p role="status">
          {failed
            ? "What's changed couldn't be read."
            : "Reading what's changed…"}
        </p>
      ) : some.length === 0 ? (
        <p>Nothing has changed here since the default branch.</p>
      ) : null}
      {some.map((c) => {
        const loose = c.files.filter((f) => !f.committed);
        const held = c.files.filter((f) => f.committed);
        const waiting = c.commits.filter((x) => !x.pushed);
        return (
          <section
            key={c.path}
            aria-label={c.path === "" ? "This folder" : c.path}
          >
            <p className="ws-ch-where">
              {c.path !== "" && <b>{c.path}</b>} on{" "}
              <code>{c.branch ?? "no branch"}</code>
            </p>
            <h2>
              {loose.length === 0 ? "Everything is committed" : "Not committed"}
            </h2>
            <Files clone={c} files={loose} current={current} onOpen={onOpen} />
            {waiting.length > 0 && (
              <>
                <h2>{many(waiting.length, "commit")} not pushed</h2>
                <ul className="ws-ch-commits">
                  {waiting.map((x) => (
                    <li key={x.id}>{x.subject}</li>
                  ))}
                </ul>
              </>
            )}
            {held.length > 0 && (
              <>
                <h2>
                  In its {many(c.commits.length, "commit")}
                  {c.against !== null && <> since {c.against}</>}
                </h2>
                <Files
                  clone={c}
                  files={held}
                  current={current}
                  onOpen={onOpen}
                />
              </>
            )}
            {c.truncated && (
              <p>
                More has changed than this shows. The terminal lists the rest.
              </p>
            )}
          </section>
        );
      })}
    </section>
  );
}
