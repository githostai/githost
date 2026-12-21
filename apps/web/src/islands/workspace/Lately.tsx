import { useEffect, useState, type ReactNode } from "react";
import { bytes, relative } from "../../lib/format";
import {
  folderOf,
  live,
  lookOf,
  splitPath,
  type MachineChange,
  type Whose,
} from "../../lib/machine-view";
import { Ico } from "./Ico.tsx";
import { takeHref } from "./machine-calls.ts";

/** What changed in its folder in the last hour, whoever changed it, newest first: nearly always why someone came. */
export function Lately(p: {
  whose: Whose;
  short: string;
  changes: readonly MachineChange[];
  now: number;
  onOpen: (path: string) => void;
  onRefresh: () => Promise<void>;
}): ReactNode {
  const [at, setAt] = useState(p.now);
  const { onRefresh } = p;
  useEffect(() => {
    const t = window.setInterval(() => {
      setAt(Date.now());
      void onRefresh();
    }, 30_000);
    return () => window.clearInterval(t);
  }, [onRefresh]);
  const files = p.changes.filter((c) => c.type !== "dir");
  return (
    <section className="mc-lately" aria-labelledby="mc-lately-h">
      <h2 id="mc-lately-h">Lately</h2>
      {files.length === 0 ? (
        <p className="mc-lede">
          Nothing in {folderOf(p.whose, p.short)} changed in the last hour. The
          whole folder is in the tree.
        </p>
      ) : (
        <>
          <p className="mc-lede">
            What changed in {folderOf(p.whose, p.short)} in the last hour,
            newest first.
          </p>
          <ul className="mc-sheet mc-changes">
            {files.map((c) => {
              const { dir, name } = splitPath(c.path);
              // Only a log says it's being written: any other file just changed, perhaps by whoever is looking.
              const writing = lookOf(c.path) === "log" && live(c.mtime, at);
              return (
                <li key={c.path}>
                  <Ico
                    name={lookOf(c.path) === "log" ? "list-unordered" : "file"}
                  />
                  <button
                    type="button"
                    className="mc-cp"
                    onClick={() => p.onOpen(c.path)}
                  >
                    {dir !== "" && <span className="mc-dir">{dir}/</span>}
                    <span className="mc-fn">{name}</span>
                  </button>
                  <span className={writing ? "mc-when live" : "mc-when"}>
                    {writing ? (
                      <>
                        <span className="mc-pulse" aria-hidden="true" />
                        writing now
                      </>
                    ) : (
                      relative(c.mtime, at)
                    )}
                  </span>
                  <span className="mc-size">{bytes(c.size)}</span>
                  <a
                    className="mc-take"
                    href={takeHref(p.whose, c.path, false)}
                    download
                    aria-label={`Take out ${c.path}`}
                    title="Take out"
                  >
                    <Ico name="download" />
                  </a>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {/* An agent's machine only: one's own codespace is signed in as whoever is reading this. */}
      {p.whose.agent !== undefined && (
        <>
          <h2 className="mc-h2">About its machine</h2>
          <dl className="mc-facts">
            <div>
              <dt>Its folder</dt>
              <dd>
                <span className="mono">~</span>, githost's folder for {p.short}
              </dd>
            </div>
            <div>
              <dt>Signed in to githost</dt>
              <dd>
                as {p.short}, with its own grant. Nothing of yours is in here.
              </dd>
            </div>
          </dl>
        </>
      )}
    </section>
  );
}
