import { useEffect, useState, type ReactNode } from "react";
import { bytes, relative } from "../../lib/format";
import {
  live,
  lookOf,
  splitPath,
  type MachineChange,
  type MachinePorts,
  type Whose,
} from "../../lib/machine-view";
import { Ico } from "./Ico.tsx";
import { takeHref } from "./machine-calls.ts";

/** What changed in its folder in the last hour, whoever changed it, newest first: nearly always why someone came. */
export function Lately(p: {
  whose: Whose;
  short: string;
  changes: readonly MachineChange[];
  ports: MachinePorts | null;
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
          Nothing in {p.short}'s folder changed in the last hour. The whole
          folder is in the tree.
        </p>
      ) : (
        <>
          <p className="mc-lede">
            What changed in {p.short}'s folder in the last hour, newest first.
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
      {p.ports !== null && <Ports short={p.short} ports={p.ports} at={at} />}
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
    </section>
  );
}

/**
 * What listens in the machine (docs/contributing/ports.md): each port opens at its own address where this
 * githost serves apps, and otherwise `gh` forwards it to the person's own computer.
 */
function Ports({
  short,
  ports: { ports, codespace },
  at,
}: {
  short: string;
  ports: MachinePorts;
  at: number;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const forwarded = ports.find((x) => x.address === null);
  const command =
    forwarded === undefined
      ? ""
      : `gh codespace ports forward ${String(forwarded.port)}:${String(forwarded.port)} -c ${codespace}`;
  return (
    <>
      <h2 className="mc-h2">Running in its machine</h2>
      {ports.length === 0 ? (
        <p className="mc-lede">
          Nothing in {short}'s machine is listening on a port. An app it starts
          shows here.
        </p>
      ) : (
        <>
          <ul className="mc-sheet mc-ports">
            {ports.map((x) => (
              <li key={x.port}>
                <Ico name="globe" />
                <span className="mc-port mono">{x.port}</span>
                <span className="mc-prog">
                  {x.program ?? "another user's program"}
                </span>
                <span className="mc-when">
                  {x.since === null ? "" : `started ${relative(x.since, at)}`}
                </span>
                {x.address === null ? (
                  <span />
                ) : (
                  <a
                    className="btn btn-sm"
                    href={x.address}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open port ${String(x.port)}`}
                  >
                    <Ico name="link-external" />
                    Open
                  </a>
                )}
              </li>
            ))}
          </ul>
          {forwarded !== undefined && (
            <>
              <p className="mc-lede">
                To see it in your browser, forward it to your own computer with{" "}
                <code>gh</code>, then open{" "}
                <span className="mono">localhost:{String(forwarded.port)}</span>
                .
              </p>
              <div className="mc-cmd">
                <code>{command}</code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(command).then(
                      () => setCopied(true),
                      () => setCopied(false),
                    );
                  }}
                >
                  <Ico name={copied ? "check" : "copy"} />
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
