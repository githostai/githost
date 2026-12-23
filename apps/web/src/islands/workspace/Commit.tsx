// Committing what's changed in one clone, over its list: a message, and one press. What git and the repository's own
// checks say is shown as it comes, since a check can take minutes.
import type { Whose } from "../../lib/machine-view";
import { useId, useState, type ReactNode } from "react";
import {
  commit,
  outcome,
  type Done,
  type Shown,
} from "../../lib/workspace/commit";

/** A commit or a push that went well. The clone may leave the list with it, so the list says it. */
export interface Went {
  readonly clone: string;
  readonly text: string;
  /** The commit made, where one was; and whether it's in the repository on githost. */
  readonly commit: string | null;
  readonly pushed: boolean;
}

export function Commit({
  whose,
  clone,
  branch,
  files,
  waiting,
  pushes,
  together,
  instead,
  before,
  onWent,
  onDone,
}: {
  whose: Whose;
  clone: string;
  branch: string | null;
  /** The ones ticked, by their paths in the clone. */
  files: readonly string[];
  /** How many commits aren't pushed. */
  waiting: number;
  /** Whether it can go out from here as this person: not from an agent's machine. */
  pushes: boolean;
  /** In an agent's folder: where they see it, and whose the commits are that would go. */
  together:
    | { readonly shown: Shown; readonly whose: string | undefined }
    | undefined;
  /** What to do in place of pushing: ask the agent to. */
  instead: ReactNode;
  /** Puts what's typed into the files first; what it answers is why that can't be done. */
  before: () => Promise<string | undefined>;
  /** One begins, or went well: what's said of the one before goes. */
  onWent: (went: Went | undefined) => void;
  onDone: () => void;
}): ReactNode {
  const id = useId();
  const [message, setMessage] = useState("");
  /** The new branch's name; undefined while it's to go on the one it's on. */
  const [fresh, setFresh] = useState<string | undefined>();
  const [going, setGoing] = useState<"commit" | "push" | undefined>();
  const [said, setSaid] = useState("");
  const [came, setCame] = useState<
    | {
        readonly text: string;
        readonly printed: boolean;
      }
    | undefined
  >();
  const named = fresh?.trim() ?? "";
  const on = named === "" ? (branch ?? "no branch") : named;

  const go = async (what: "commit" | "push"): Promise<void> => {
    setGoing(what);
    setSaid("");
    setCame(undefined);
    onWent(undefined);
    const stop = what === "commit" ? await before() : undefined;
    if (stop !== undefined) {
      setGoing(undefined);
      setCame({ text: stop, printed: false });
      return;
    }
    const done: Done = await commit(
      whose,
      {
        clone,
        files: what === "commit" ? files : [],
        message: message.trim(),
        branch: what === "commit" && named !== "" ? named : undefined,
        push: pushes || what === "push",
        shown: what === "push" ? together?.shown : undefined,
      },
      (t) => setSaid((had) => (had + t).slice(-20_000)),
    );
    setGoing(undefined);
    const result = outcome(done, on);
    if (result.good)
      onWent({
        clone,
        text: result.text,
        commit: done.commit,
        pushed: done.pushed,
      });
    else setCame(result);
    if (done.commit !== null) {
      setMessage("");
      setFresh(undefined);
    }
    onDone();
  };

  const writing = files.length > 0 || message !== "";
  const ready =
    going === undefined && files.length > 0 && message.trim() !== "";
  const n = `${String(files.length)} file${files.length === 1 ? "" : "s"}`;
  return (
    <div className="ws-commit">
      {writing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) void go("commit");
          }}
        >
          <label htmlFor={`${id}-m`} className="sr-only">
            What you changed, for the commit
          </label>
          <textarea
            id={`${id}-m`}
            rows={2}
            placeholder="What you changed"
            value={message}
            onChange={(e) => setMessage(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && ready) {
                e.preventDefault();
                void go("commit");
              }
            }}
          />
          {fresh === undefined ? null : (
            <>
              <label htmlFor={`${id}-b`} className="sr-only">
                The new branch's name
              </label>
              <input
                id={`${id}-b`}
                autoFocus
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                placeholder="New branch's name"
                value={fresh}
                onChange={(e) => setFresh(e.currentTarget.value)}
              />
            </>
          )}
          <button
            type="submit"
            className="btn btn-sm btn-primary"
            disabled={!ready}
          >
            {going === "commit"
              ? pushes
                ? "Committing and pushing…"
                : "Committing…"
              : `Commit ${n}${
                  !pushes
                    ? ""
                    : waiting === 0
                      ? " and push"
                      : ` and push it with ${String(waiting)} earlier commit${waiting === 1 ? "" : "s"}`
                }`}
          </button>
          <button
            type="button"
            className="btn-link"
            onClick={() => setFresh(fresh === undefined ? "" : undefined)}
          >
            {fresh === undefined
              ? "On a new branch…"
              : `Stay on ${branch ?? "this commit"}`}
          </button>
        </form>
      ) : (
        (pushes || together !== undefined) &&
        waiting > 0 && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={going !== undefined}
            onClick={() => void go("push")}
          >
            {going === "push"
              ? "Pushing…"
              : `Push ${String(waiting)} commit${waiting === 1 ? "" : "s"}${together?.whose === undefined ? "" : `: ${together.whose}`}`}
          </button>
        )
      )}
      <div role="status">
        {came !== undefined && <p className="ws-bad">{came.text}</p>}
      </div>
      {/* Wherever Push isn't: while they're writing a commit, and after one that didn't go. */}
      {together !== undefined && (writing || came !== undefined) && instead}
      {(going !== undefined || came?.printed === true) &&
        said.trim() !== "" && <pre>{said.trimEnd()}</pre>}
    </div>
  );
}
