// What's changed in the folder, at the side: each clone's files that aren't in a commit yet, which is what somebody
// about to commit wants first, then its commits that aren't pushed, then what else its branch holds. Pressing a file
// opens it on what changed in it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  isLeft,
  isOwn,
  isPersons,
  joinPath,
  splitPath,
  type Whose,
} from "../../lib/machine-view";
import type { ChangedFile, Clone } from "../MachineChanges.tsx";
import { commitPath } from "../../lib/format";
import { whoseCommits } from "../../lib/workspace/commit";
import { Commit, type Went } from "./Commit.tsx";

const many = (n: number, one: string): string =>
  `${String(n)} ${one}${n === 1 ? "" : "s"}`;

function Files({
  clone,
  files,
  current,
  ticked,
  onTick,
  yours,
  onOpen,
}: {
  clone: Clone;
  files: readonly ChangedFile[];
  current: string | undefined;
  /** Which are to be committed; left out where they are already. */
  ticked?: ((path: string) => boolean) | undefined;
  onTick?: ((path: string, on: boolean) => void) | undefined;
  /** Whether this person typed in it here. Nothing is said of the rest, since whose they are isn't known. */
  yours?: ((path: string) => boolean) | undefined;
  onOpen: (path: string) => void;
}): ReactNode {
  return (
    <ul>
      {files.map((f) => {
        const path = joinPath(clone.path, f.path);
        const { dir, name } = splitPath(f.path);
        // Among what isn't committed, only the lines that aren't: the rest are in a commit already.
        const lines = ticked === undefined ? f : (f.loose ?? f);
        return (
          <li key={f.path}>
            {ticked !== undefined && (
              <input
                type="checkbox"
                aria-label={`Commit ${f.path}`}
                checked={ticked(path)}
                onChange={(e) => onTick?.(path, e.currentTarget.checked)}
              />
            )}
            <button
              type="button"
              aria-current={current === path ? "true" : undefined}
              title={f.path}
              onClick={() => onOpen(path)}
            >
              <span className="ws-ch-n">
                {name} {dir !== "" && <span>{dir}</span>}
              </span>
              {yours?.(path) === true && (
                <span className="ws-ch-you" title="You typed in this here">
                  yours
                </span>
              )}
              <span className="ws-ch-c">
                {f.gone ? (
                  "deleted"
                ) : lines.added === null || lines.deleted === null ? (
                  "not text"
                ) : (
                  <>
                    {f.new && <span className="sr-only">new, </span>}
                    {lines.added > 0 && (
                      <span className="ch-add">+{lines.added}</span>
                    )}
                    {lines.deleted > 0 && (
                      <span className="ch-del">−{lines.deleted}</span>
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

/** Asking the agent whose folder it is to push, by putting the words in the box that writes to it. */
export interface AskToPush {
  /** The agent, as the page says it. */
  readonly short: string;
  readonly ask: (words: string) => void;
}

export function Changes({
  whose,
  short,
  mine,
  pushes,
  pushesAs,
  login,
  askToPush,
  repo,
  before,
  onCommitted,
  clones,
  failed,
  shown,
  current,
  onOpen,
}: {
  whose: Whose;
  /** The agent's name, or the codespace's. */
  short: string;
  /** The files this person typed in here. */
  mine: ReadonlySet<string>;
  /** Whether a commit can go out from here as this person. */
  pushes: boolean;
  /** In an agent's folder, whether what's committed there can go out as this person when they press for it. */
  pushesAs: boolean;
  login: string;
  /** Where it can't, or was refused: who can. */
  askToPush: AskToPush | undefined;
  /** One's own codespace: its repository, `owner/name`, cloned at the folder's top. */
  repo: string | undefined;
  before: (paths: readonly string[]) => Promise<string | undefined>;
  onCommitted: () => void;
  /** Undefined until they've been read once. */
  clones: readonly Clone[] | undefined;
  failed: boolean;
  shown: boolean;
  current: string | undefined;
  onOpen: (path: string) => void;
}): ReactNode {
  /** Ticked or unticked by hand. */
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  /** The last commit or push made here, until the next. */
  const [went, setWent] = useState<Went | undefined>();
  const good = useRef<HTMLParagraphElement>(null);
  // The box the message was written in goes with the commit, so the keyboard is on what came of it, unless it's been
  // taken somewhere else since.
  useEffect(() => {
    const at = document.activeElement;
    if (
      went !== undefined &&
      (at === document.body || at?.closest(".ws-commit") != null)
    )
      good.current?.focus();
  }, [went]);
  const some = (clones ?? []).filter(
    (c) => c.files.length > 0 || c.commits.length > 0,
  );
  return (
    <section className="ws-changes" aria-label="Changes" hidden={!shown}>
      <div role="status">
        {went !== undefined && (
          <p ref={good} className="ws-good" tabIndex={-1}>
            {went.text}{" "}
            {went.commit !== null &&
              (went.pushed && repo !== undefined && went.clone === "" ? (
                <a
                  className="link"
                  href={commitPath(repo, went.commit)}
                  target="_blank"
                  rel="noopener"
                  title="Opens in a new tab"
                >
                  See commit {went.commit.slice(0, 7)}
                </a>
              ) : (
                <code>{went.commit.slice(0, 7)}</code>
              ))}
          </p>
        )}
      </div>
      {clones === undefined ? (
        <p role="status">
          {failed
            ? "What's changed couldn't be read."
            : "Reading what's changed…"}
        </p>
      ) : clones.length === 0 ? (
        // Files in no repository are compared with nothing, however new they are.
        <p>
          There's no repository in this folder, so there's nothing to compare it
          with. Files lists what's here.
        </p>
      ) : some.length === 0 ? (
        <p>
          {went === undefined
            ? "Nothing has changed here since the default branch."
            : "Nothing else has changed here."}
        </p>
      ) : isLeft(whose) ? (
        <p>
          These are the files {short} left. What you commit here is under your
          name.
        </p>
      ) : !isOwn(whose) ? (
        // An agent's place doesn't push from the page; a person's own codespace does (pages/codespaces).
        <p>
          These are {short}'s files. A commit you make here is under your name,
          and goes out when{" "}
          {pushesAs ? `you or ${short} push` : `${short} pushes`}.
        </p>
      ) : null}
      {some.map((c) => {
        const loose = c.files.filter((f) => !f.committed);
        const held = c.files.filter((f) => f.committed);
        // Somebody else may be halfway through theirs: what you changed on this page is ticked, and everything only
        // when you've changed nothing here, as after a change made in the terminal. Once yours are committed, theirs stay out.
        // In an agent's place what you didn't change is the agent's, and goes in only by a tick.
        const at = (f: ChangedFile): string => joinPath(c.path, f.path);
        const ticked = (path: string): boolean =>
          picked.get(path) ??
          (mine.has(path) || (mine.size === 0 && isPersons(whose)));
        const going = loose.filter((f) => ticked(at(f)));
        const waiting = c.commits.filter((x) => !x.pushed);
        /** More than the list has, where there are many. */
        const count = Math.max(waiting.length, c.unpushed?.commits ?? 0);
        /** In an agent's folder, theirs to send with their own, in a press of its own that says whose they are. */
        const together =
          pushes || !pushesAs || waiting[0] === undefined || c.branch === null
            ? undefined
            : {
                shown: { branch: c.branch, tip: waiting[0].id },
                whose:
                  count > waiting.length
                    ? undefined
                    : whoseCommits(waiting, login, short),
              };
        const ask = askToPush !== undefined && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              askToPush.ask(
                `Please push ${count === 1 ? "the commit" : `the ${String(count)} commits`} on ${c.branch ?? "your branch"}${c.path === "" ? "" : ` in ${c.path}`}.`,
              )
            }
          >
            Ask {askToPush.short} to push {count === 1 ? "it" : "them"}
          </button>
        );
        return (
          <section
            key={c.path}
            aria-label={c.path === "" ? "This folder" : c.path}
          >
            <p className="ws-ch-where">
              {c.path !== "" && <b>{c.path}</b>} on{" "}
              <code>{c.branch ?? "no branch"}</code>
            </p>
            <Commit
              whose={whose}
              clone={c.path}
              branch={c.branch}
              files={going.map((f) => f.path)}
              waiting={count}
              pushes={pushes}
              together={together}
              instead={pushes ? undefined : ask}
              before={() => before(going.map(at))}
              onWent={setWent}
              onDone={onCommitted}
            />
            <h2>
              {loose.length === 0 ? "Everything is committed" : "Not committed"}
            </h2>
            <Files
              clone={c}
              files={loose}
              current={current}
              ticked={ticked}
              // Said only where some aren't: with nobody else's there, it says nothing.
              yours={(path) =>
                mine.has(path) && !loose.every((f) => mine.has(at(f)))
              }
              onTick={(path, on) =>
                setPicked((had) => new Map(had).set(path, on))
              }
              onOpen={onOpen}
            />
            {waiting.length > 0 && (
              <>
                <h2>{many(count, "commit")} not pushed</h2>
                {count > waiting.length && (
                  <p>These are the newest {String(waiting.length)}.</p>
                )}
                <ul className="ws-ch-commits">
                  {waiting.map((x) => (
                    <li key={x.id}>
                      <span>
                        {x.subject}
                        {x.by !== undefined && (
                          <span className="ws-ch-by"> by {x.by}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
                {!pushes && together === undefined && ask}
              </>
            )}
            {held.length > 0 && (
              <>
                <h2>
                  {waiting.length === c.commits.length
                    ? "Changed in those commits"
                    : `Changed in its ${many(c.commits.length, "commit")}`}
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
