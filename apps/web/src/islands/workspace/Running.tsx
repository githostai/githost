// What's listening in the machine, beside its terminals (program#489, #474): each app a command started, named as
// people know it (`node vite`, lib/machine.ts portsCall). Where this githost serves apps, it opens in a tab of its own
// at its private address. Where it doesn't, pressing it says how to forward it with `gh`, with the command to copy.
// On a person's own computer it says where it's running: whoever looks may be there, or on their phone.
// It asks `/-/machine/ports` by itself (`auto=1`, nobody in it) every few seconds, and only while the page is in
// front: a page left in a tab behind others asks nothing. An agent's app in a walled session isn't seen by the
// machine, so it isn't here, and nothing says so (program#474, 1407 to 1411).
import { type ReactNode, useEffect, useState } from "react";
import {
  machineUrl,
  type MachinePort,
  type MachinePorts,
  type Whose,
} from "../../lib/machine-view";

const EVERY_MS = 5_000;

/** The door's answer, read once at this boundary: anything not shaped as `MachinePorts` is nothing listening. */
function portsOf(v: unknown): MachinePorts {
  const field = (o: unknown, k: string): unknown =>
    typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined;
  const list = field(v, "ports");
  const codespace = field(v, "codespace");
  const ports = (Array.isArray(list) ? list : []).flatMap(
    (p: unknown): MachinePort[] => {
      const port = field(p, "port");
      const program = field(p, "program");
      const since = field(p, "since");
      const address = field(p, "address");
      return typeof port === "number"
        ? [
            {
              port,
              program: typeof program === "string" ? program : null,
              since: typeof since === "number" ? since : null,
              address: typeof address === "string" ? address : null,
            },
          ]
        : [];
    },
  );
  const computer = field(v, "computer");
  return {
    ports,
    codespace: typeof codespace === "string" ? codespace : "",
    computer: typeof computer === "string" ? computer : null,
  };
}

/** The same answer as last time, so nothing redraws: it's small, and asked every few seconds. */
const same = (a: MachinePorts, b: MachinePorts): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export function Running({ whose }: { whose: Whose }): ReactNode {
  const [seen, setSeen] = useState<MachinePorts>({
    ports: [],
    codespace: "",
    computer: null,
  });
  /** The port whose way to forward is open. */
  const [open, setOpen] = useState<number>();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const stop = new AbortController();
    const look = async (): Promise<void> => {
      if (document.visibilityState === "visible") {
        try {
          const res = await fetch(machineUrl(whose, "ports", { auto: "1" }), {
            signal: stop.signal,
          });
          if (res.ok) {
            const next = portsOf(await res.json());
            setSeen((had) => (same(had, next) ? had : next));
          }
        } catch {
          // Asked again shortly; a machine waking or a dropped connection says so elsewhere.
        }
      }
      if (!stop.signal.aborted)
        timer = window.setTimeout(() => void look(), EVERY_MS);
    };
    const back = (): void => {
      if (document.visibilityState !== "visible") return;
      window.clearTimeout(timer);
      void look();
    };
    void look();
    document.addEventListener("visibilitychange", back);
    return () => {
      stop.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
  }, [whose]);

  // Only what the machine can name: an app somebody started here runs as them, so its program is known. A port with
  // none is the machine's own (its ssh, githostd), or on a walk's host, the host's; listed, it read as "an app 22".
  const apps = seen.ports.flatMap((p) =>
    p.program === null ? [] : [{ ...p, program: p.program }],
  );
  const forwarding = apps.find((p) => p.port === open && p.address === null);
  const command =
    forwarding === undefined
      ? ""
      : `gh codespace ports forward ${String(forwarding.port)}:${String(forwarding.port)} -c ${seen.codespace}`;
  return (
    <div
      className="ws-running"
      role="status"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open !== undefined) {
          e.stopPropagation();
          setOpen(undefined);
        }
      }}
    >
      {apps.map((p) => {
        const what = p.program;
        const words = (
          <>
            <span className="ws-app-what">{what}</span>
            <span className="ws-app-port">{String(p.port)}</span>
          </>
        );
        return p.address === null ? (
          <button
            key={p.port}
            type="button"
            className="ws-app"
            aria-expanded={open === p.port}
            title={`How to open port ${String(p.port)} in your browser`}
            onClick={() => {
              setCopied(false);
              setOpen((was) => (was === p.port ? undefined : p.port));
            }}
          >
            {words}
          </button>
        ) : (
          <a
            key={p.port}
            className="ws-app"
            href={p.address}
            target="_blank"
            rel="noopener noreferrer"
            title={`Open ${what} on port ${String(p.port)}, in a new tab`}
          >
            <span className="sr-only">Open </span>
            {words}
            <span aria-hidden="true"> ↗</span>
          </a>
        );
      })}
      {forwarding !== undefined && seen.computer !== null && (
        <div className="ws-fwd">
          <p>
            Running on{" "}
            {seen.computer === "" ? "your own computer" : seen.computer}, at{" "}
            <span className="mono">localhost:{String(forwarding.port)}</span>.
          </p>
        </div>
      )}
      {forwarding !== undefined && seen.computer === null && (
        <div className="ws-fwd">
          <p>
            To see it in your browser, forward it to your own computer with{" "}
            <code>gh</code>, then open{" "}
            <span className="mono">localhost:{String(forwarding.port)}</span>.
          </p>
          <div className="ws-fwd-cmd">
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
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
