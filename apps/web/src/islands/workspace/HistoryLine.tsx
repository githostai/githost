// A codespace opens on its repository's files before the rest of its history has come (program#489). Until it's there,
// git answers short without saying why, so the page says it, and says it too if the history couldn't be brought, or came
// after the codespace's setup had run without it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  machineUrl,
  type History,
  type MachineListing,
  type Whose,
} from "../../lib/machine-view";

const ASK_MS = 10_000;

/** Whether somebody is writing on the page now, in a file or a terminal: what they write in shouldn't move. */
function writing(): boolean {
  const on = document.activeElement;
  return (
    on instanceof HTMLTextAreaElement ||
    on instanceof HTMLInputElement ||
    (on instanceof HTMLElement && on.isContentEditable)
  );
}

export function HistoryLine({
  whose,
  first,
}: {
  whose: Whose;
  /** As the page's first listing had it. */
  first: History | undefined;
}): ReactNode {
  const [history, setHistory] = useState(first);
  /** It came while somebody was writing: the line keeps this height until they leave what they write in. */
  const [held, setHeld] = useState<number>();
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (history === undefined) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetch(machineUrl(whose, "ls"), { credentials: "same-origin" })
        .then(async (res) => {
          if (!res.ok) return;
          const now = ((await res.json()) as MachineListing).history;
          if (now === undefined && writing())
            setHeld(line.current?.offsetHeight);
          setHistory(now);
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    }, ASK_MS);
    return () => window.clearInterval(t);
  }, [whose, history]);
  useEffect(() => {
    if (held === undefined) return;
    const left = () => setHeld(undefined);
    document.addEventListener("focusout", left, { once: true });
    return () => document.removeEventListener("focusout", left);
  }, [held]);
  return (
    <div
      role="status"
      ref={line}
      style={held === undefined ? undefined : { minHeight: held }}
    >
      {held !== undefined && (
        <p className="mc-note">
          <b>All its history is here now.</b>
        </p>
      )}
      {history === "coming" && (
        <p className="mc-note">
          <b>You can work and commit now.</b> Until its older history is here,
          agents wait, git log and merges stop short, and only the newest commit
          is safe to revert.
        </p>
      )}
      {history === "missing" && (
        <p className="mc-note">
          <b>Only its newest commits are here.</b> The rest of its history
          couldn't be brought. Before you merge, read git log or revert an older
          commit, run <code>git fetch --unshallow</code> in a terminal.
        </p>
      )}
      {history === "late" && (
        <p className="mc-note">
          <b>All its history is here now, but its setup ran without it.</b> If
          the setup reads the history, to work out a version for instance, run{" "}
          <code>githost-runner retry-setup</code> in a terminal.
        </p>
      )}
    </div>
  );
}
