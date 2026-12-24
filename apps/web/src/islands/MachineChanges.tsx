// What the agent changed, on its machine now (islands/Machine.tsx): each clone's files against where its branch
// left the default one, newest first, one opened at a time to its lines, and the commits that say what they're
// for. From the machine door's `changes` and `diff` (lib/machine.ts), asked again while the page is looked at.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { parsePatch, type DiffLine } from "../lib/diff";
import { machineUrl, type Whose } from "../lib/machine-view";
import { Ago } from "./Ago.tsx";

export interface ChangedFile {
  readonly path: string;
  readonly was: string | null;
  /** Null for one that isn't text. */
  readonly added: number | null;
  readonly deleted: number | null;
  /**
   * Of those lines, the ones no commit has yet; null for none of them, and for one that isn't text. Absent from a
   * machine that doesn't say.
   */
  readonly loose?:
    | { readonly added: number; readonly deleted: number }
    | null
    | undefined;
  readonly gone: boolean;
  readonly new: boolean;
  /** A commit holds it as it is now. */
  readonly committed: boolean;
  readonly mtime: number | null;
}
interface Commit {
  readonly id: string;
  readonly at: number;
  readonly subject: string;
  /** Its author, as git has the name: whose name it goes out under. Absent from a machine that doesn't say. */
  readonly by?: string | undefined;
  readonly pushed: boolean;
}
export interface Clone {
  readonly path: string;
  readonly branch: string | null;
  readonly against: string | null;
  readonly files: readonly ChangedFile[];
  /** The newest of them. */
  readonly commits: readonly Commit[];
  /** How many commits no remote has, listed or not. Absent from a machine that doesn't say. */
  readonly unpushed?: { readonly commits: number } | undefined;
  readonly truncated: boolean;
  /** There was too much to compare, so some listed may be as they were. */
  readonly unsure: boolean;
}

const EVERY_MS = 5000;

export default function MachineChanges({
  whose,
  short,
  shown,
}: {
  whose: Whose;
  short: string;
  /** Looked at now: only then does it ask. */
  shown: boolean;
}): ReactNode {
  const [clones, setClones] = useState<readonly Clone[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** The file open: the clone's path and the file's; undefined until something was, null once closed. */
  const [open, setOpen] = useState<string | null | undefined>(undefined);

  const look = useCallback(async () => {
    const res = await fetch(machineUrl(whose, "changes"), {
      credentials: "same-origin",
    }).catch(() => null);
    setFailed(res?.ok !== true);
    if (res?.ok !== true) return;
    const got = ((await res.json()) as { clones: Clone[] }).clones;
    setClones(got);
    // Its newest change is open on arriving, once: after that, what's open is the reader's.
    const first = got.find((c) => c.files.length > 0);
    if (first?.files[0] !== undefined) {
      const key = `${first.path}\n${first.files[0].path}`;
      setOpen((o) => (o === undefined ? key : o));
    }
  }, [whose]);

  useEffect(() => {
    if (!shown) return;
    // The next look waits for this one's answer, so slow ones don't pile up on the agent's machine.
    let t = 0;
    let over = false;
    const again = async (): Promise<void> => {
      if (document.visibilityState === "visible") await look();
      if (!over) t = window.setTimeout(() => void again(), EVERY_MS);
    };
    void again();
    return () => {
      over = true;
      window.clearTimeout(t);
    };
  }, [look, shown]);

  if (clones === null)
    return (
      <p className="mc-loading" role="status">
        {failed
          ? "What it changed couldn't be read."
          : "Reading what it changed…"}
      </p>
    );
  const some = clones.filter((c) => c.files.length > 0 || c.commits.length > 0);
  if (some.length === 0)
    return (
      <p className="ch-none">
        {short} has no changes in its clones that aren't on the default branch.
      </p>
    );
  return (
    <div className="ch">
      {some.map((c) => {
        const loose = c.files.filter((f) => !f.committed).length;
        const waiting = c.commits.filter((x) => !x.pushed).length;
        const added = c.files.reduce((n, f) => n + (f.added ?? 0), 0);
        const deleted = c.files.reduce((n, f) => n + (f.deleted ?? 0), 0);
        return (
          <section key={c.path} className="ch-clone">
            <h2 className="ch-h">
              {c.files.length === 1
                ? "1 file"
                : `${String(c.files.length)} files`}{" "}
              changed <Count added={added} deleted={deleted} />
            </h2>
            <p className="ch-where">
              On <code>{c.branch ?? "no branch"}</code> in{" "}
              <code>{c.path === "" ? "its folder" : c.path}</code>.{" "}
              {[
                loose === 0
                  ? "Everything is committed"
                  : `${String(loose)} not committed`,
                c.commits.length === 0
                  ? null
                  : waiting === 0
                    ? "all pushed"
                    : `${String(waiting)} ${waiting === 1 ? "commit" : "commits"} not pushed`,
              ]
                .filter((x) => x !== null)
                .join(", ")}
              .
            </p>
            {c.commits.length > 0 && (
              <ol className="ch-commits" aria-label="Its commits">
                {c.commits.map((x) => (
                  <li key={x.id}>
                    <span className="ch-subject">{x.subject}</span>
                    <span className="ch-when">
                      {!x.pushed && "Not pushed, "}
                      <Ago at={x.at} />
                    </span>
                  </li>
                ))}
              </ol>
            )}
            <ul className="ch-files" aria-label="Files changed">
              {c.files.map((f) => {
                const key = `${c.path}\n${f.path}`;
                const isOpen = open === key;
                const cut = f.path.lastIndexOf("/") + 1;
                return (
                  <li
                    key={f.path}
                    className={isOpen ? "ch-file open" : "ch-file"}
                  >
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => setOpen(isOpen ? null : key)}
                    >
                      <span className="ch-name">
                        <span className="ch-dir">{f.path.slice(0, cut)}</span>
                        {f.path.slice(cut)}
                      </span>
                      {!f.committed && (
                        <span className="ch-loose">not committed</span>
                      )}
                      {f.gone ? (
                        <span className="ch-gone">deleted</span>
                      ) : (
                        <Count added={f.added} deleted={f.deleted} />
                      )}
                      <span className="ch-when">
                        {f.mtime !== null && <Ago at={f.mtime} />}
                      </span>
                    </button>
                    {isOpen && <Lines whose={whose} clone={c.path} file={f} />}
                  </li>
                );
              })}
            </ul>
            {c.unsure && (
              <p className="mc-cut">
                Some of these may not have changed: there was too much to
                compare.
              </p>
            )}
            {c.truncated && (
              <p className="mc-cut">
                It changed more files than this shows. The terminal lists the
                rest.
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Count({
  added,
  deleted,
}: {
  added: number | null;
  deleted: number | null;
}): ReactNode {
  if (added === null || deleted === null)
    return <span className="ch-n">not text</span>;
  return (
    <span className="ch-n">
      {(added > 0 || deleted === 0) && <span className="ch-add">+{added}</span>}
      {added > 0 && deleted > 0 && " "}
      {deleted > 0 && <span className="ch-del">−{deleted}</span>}
    </span>
  );
}

/** Its commits changed this file as well as what isn't committed: the two together are more than either. */
const inBoth = ({ loose, added, deleted }: ChangedFile): boolean =>
  loose != null && (loose.added !== added || loose.deleted !== deleted);

/** One file's changed lines, first those no commit has yet where it has both: read again when the file changes, the old ones staying until the new are here. */
export function Lines({
  whose,
  clone,
  file,
  onLine,
}: {
  whose: Whose;
  clone: string;
  file: ChangedFile;
  /** Pressing a line's number, which goes to it in the file. */
  onLine?: ((line: number) => void) | undefined;
}): ReactNode {
  const [lines, setLines] = useState<readonly DiffLine[] | null>(null);
  const [cut, setCut] = useState(false);
  const [all, setAll] = useState(false);
  /** The lines here are only what isn't committed, which a machine from before it could tell them apart doesn't say. */
  const [part, setPart] = useState(false);
  const both = inBoth(file);
  const loose = both && !all;
  const [failed, setFailed] = useState(false);
  const asked = useRef(0);
  useEffect(() => {
    const mine = ++asked.current;
    void (async () => {
      const res = await fetch(
        machineUrl(whose, "diff", {
          path: clone,
          file: file.path,
          ...(loose && { loose: "1" }),
        }),
        { credentials: "same-origin" },
      ).catch(() => null);
      if (mine !== asked.current) return;
      setFailed(res?.ok !== true);
      if (res?.ok !== true) return;
      const said = (await res.json()) as {
        diff: string;
        truncated: boolean;
        loose?: boolean | undefined;
      };
      const { diff, truncated } = said;
      const at = diff.startsWith("@@") ? 0 : diff.indexOf("\n@@") + 1;
      setLines(
        at === 0 && !diff.startsWith("@@") ? [] : parsePatch(diff.slice(at)),
      );
      setCut(truncated);
      setPart(said.loose === true);
    })();
  }, [whose, clone, file.path, file.mtime, file.added, file.deleted, loose]);
  if (failed && lines === null)
    return <p className="mc-failed">Its lines couldn't be read.</p>;
  if (lines === null) return <p className="mc-loading">Reading…</p>;
  if (lines.length === 0)
    return (
      <p className="mc-loading">
        No lines to show: it isn't text, or only its name changed.
      </p>
    );
  const table = (
    <div
      className="ch-lines"
      tabIndex={0}
      role="region"
      aria-label={`Changes to ${file.path}`}
    >
      <table>
        <tbody>
          {lines.map((l, i) =>
            l.t === "hunk" || l.t === "meta" ? (
              <tr key={i} className="ch-hunk">
                <td colSpan={2}>{l.text}</td>
              </tr>
            ) : (
              <tr key={i} className={`ch-${l.t}`}>
                <td className="ch-ln">
                  {onLine === undefined || l.t === "del" || l.new === null ? (
                    (l.new ?? l.old)
                  ) : (
                    <button
                      type="button"
                      aria-label={`Edit line ${String(l.new)}`}
                      onClick={() => onLine(l.new ?? 1)}
                    >
                      {l.new}
                    </button>
                  )}
                </td>
                <td>
                  <span className="ch-mk">
                    {l.t === "add" ? "+" : l.t === "del" ? "−" : " "}
                  </span>
                  {l.text}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
      {cut && <p className="mc-cut">Only its first 512 KB show here.</p>}
    </div>
  );
  if (!both || (!part && !all)) return table;
  return (
    <>
      <p className="ch-part">
        {part
          ? "Only what isn't committed yet."
          : "With what its commits changed."}{" "}
        <button type="button" className="btn-link" onClick={() => setAll(!all)}>
          {all
            ? "Show only what isn't committed"
            : "Show what its commits changed too"}
        </button>
      </p>
      {table}
    </>
  );
}
