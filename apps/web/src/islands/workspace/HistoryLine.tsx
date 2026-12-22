// A codespace opens on its repository's files before the rest of its history has come (program#489). Until it's there,
// git answers short without saying why, so the page says it, and says it too if the history couldn't be brought.
import { useEffect, useState, type ReactNode } from "react";
import {
  machineUrl,
  type History,
  type MachineListing,
  type Whose,
} from "../../lib/machine-view";

const ASK_MS = 10_000;

export function HistoryLine({
  whose,
  first,
}: {
  whose: Whose;
  /** As the page's first listing had it. */
  first: History | undefined;
}): ReactNode {
  const [history, setHistory] = useState(first);
  useEffect(() => {
    if (history === undefined) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void fetch(machineUrl(whose, "ls"), { credentials: "same-origin" })
        .then(async (res) => {
          if (res.ok)
            setHistory(((await res.json()) as MachineListing).history);
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    }, ASK_MS);
    return () => window.clearInterval(t);
  }, [whose, history]);
  return (
    <div role="status">
      {history === "coming" && (
        <p className="mc-note">
          <b>You can work and commit now.</b> Its older history is still coming.
          Until it's here, git log and merges stop short, and reverting anything
          but the newest commit can delete files. Agents start once it's here.
        </p>
      )}
      {history === "missing" && (
        <p className="mc-note">
          <b>Only its newest commits are here.</b> The rest of its history
          couldn't be brought. Before you merge, read git log or revert an older
          commit, run <code>git fetch --unshallow</code> in a terminal.
        </p>
      )}
    </div>
  );
}
