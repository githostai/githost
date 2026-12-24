// A session's transcript, read as a conversation (the session page; docs/api/runners.md,
// "Transcripts"). Who spoke leads each entry: whoever started the session and what they asked, the
// messages githost delivered to it, and the agent's own words, each drawn as the Markdown it is
// (on the server: lib/account/transcript-view.ts). What the
// agent did between its words (its tools, its thinking) is one quiet, folded line, opened when
// someone wants it; what came of it on githost (a push, a comment, a review) sits after the words
// it followed, by githost's clock, and links to what it made.
//
// The page renders the first chunk on the server (all of it works without JavaScript); hydrated,
// this reads the rest a chunk at a time, then, while the session is live, asks again from where it
// got to every few seconds, as a job's log tails a running job. Each poll is one request. It holds
// HOLD_BYTES from where the page starts (`?offset=`, or `?latest=1` for the newest words), then stops
// and links what comes after, so a page never grows with its session. `?before=` is the part that ends
// where another starts, opened at its end: reading back, a page takes up where the last one began.
import { LIVE_MS, notLive, paceMs, refusedMs, update } from "../lib/live-page";
import { localizeAll } from "../lib/local-times";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ICONS } from "../components/icons";
import { lookOf } from "../components/states";
import type { SessionTick } from "../lib/account/sessions";
import type { SubagentSaid } from "../pages/-/read/subagent";
import type { TranscriptRows } from "../lib/account/transcript-view";
import { critter } from "../lib/critters";
import {
  type Act,
  type Answer,
  type DeliveryPart,
  type Ended,
  type Picture,
  HOLD_BYTES,
  holds,
  placeActs,
  sentOut,
  toolBase,
  type Row,
  endedAs,
  endedWords,
} from "../lib/transcript";
import { folds, heardPieces, heardRuns, isLong, isPerson } from "../lib/heard";
import { sessionActs } from "../lib/acts";
import {
  agentNamed,
  agentPath,
  between,
  dayAndTime,
  moment,
  momentQuery,
  profilePath,
  timeOfDay,
} from "../lib/format";
import { PictureOver } from "./PictureOver.tsx";

type ActRow = Act & { key: string };
type Tool = Extract<Row, { kind: "tool" }>;
type Step = Tool | Extract<Row, { kind: "thought" }>;

interface Props {
  agent: string;
  /** The page's owner and reader, so names read as they do in the rest of the page. */
  naming: NamingAt;
  /** The session's id, and its page's path (what its pushes name as their Agent-Session). */
  session: string;
  page: string;
  /** The tail's read, `/-/read/transcript?agent=…&session=…[&repo=…]` (pages/-/read/transcript.ts). */
  api: string;
  /** Where its pictures are, each at this and its name: `/-/read/picture?agent=…&session=…&picture=`. */
  pictures: string;
  /** Where what its subagents did is, each at this and its call: `/-/read/subagent?agent=…&session=…&call=`. */
  subagents: string;
  /** On a person's own computer: its page, where they choose what's sent; null elsewhere. */
  computer: string | null;
  /** When the session started and ended. */
  start: number;
  end: number | null;
  state: string;
  /** A wake was asked for and not yet taken: stored as asleep until its runner starts it, it's said as
   *  starting (lib/account/woken-from.ts wokenWhen), and a poll's "asleep" doesn't undo that. */
  waking?: boolean;
  /** It's up and between turns (lib/account/agent-state.ts restingSince). */
  resting: boolean;
  /** Opened for its latest words (`?latest=1`): it goes to its end. */
  latest?: boolean;
  /** Opened at a moment (`?at=`), and what that is to them (lib/format.ts MomentOf); null: not. */
  moment: { at: number; of: string | null } | null;
  /** The first chunk, read and rendered on the server. */
  first: TranscriptRows;
  /** It starts past the conversation's start. */
  part: boolean;
  /** The byte it ends before, opened at its end (`?before=`); null: it reads on. */
  until: number | null;
  /** When the last row of the page before this one was, where this one goes on from it. */
  since: number | null;
  acts: ActRow[];
  /** It used Claude: with none of its transcript here, that's said plainly. */
  reported: boolean;
  /** Its computer sends no more of it, and the page above says why: no promise of new words here. */
  noMore: boolean;
}

/** Failed polls in a row after which the tail pauses (each waits twice the last, up to 16×). */
const PAUSE_AFTER = 6;
/** The session's state is asked for beside its words at most this often. */
const STATE_MS = 12_000;
/** Where a moment it was opened at is, as the link to it names it (lib/format.ts momentQuery). */
const HERE = "tx-here";
/** The end of a part read back to, as the link to it names it. */
const END = "tx-end";
/** Most of a tool's answer shown; the rest is counted. */
const RESULT_CHARS = 4000;

function Svg({ name, size = 16 }: { name: keyof typeof ICONS; size?: number }) {
  return (
    <svg
      className="octicon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

/** The identity's critter (lib/critters), as IdentityMark draws it: the same bytes on the server and here. */
function Mark({ name, person }: { name: string; person: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const c = critter(name, person, 24, `tx${id}`);
  const letter = name.slice(0, 1).replace(/[&<>"]/g, "");
  return (
    <span
      className={`mark critter ${person ? "round" : "square"}`}
      style={{ ["--size" as string]: "24px" }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{
        __html: `${c.day}${c.night}<span class="critter-l">${letter}</span>`,
      }}
    />
  );
}

/** Whether a session in this state is over: one that couldn't start is as ended as any. */
const isOver = (state: string): boolean =>
  state === "ended" || state === "failed";

const STATE_WORDS: Record<string, string> = {
  starting: "Starting: its words appear here once it has started.",
  // Waiting for a place: the page above says why, and there's nothing of its own yet to say.
  queued: "",
  running: "Live: new words appear as it works.",
  unheard: "Live, but unreachable: nothing has taken its messages lately.",
  // Out of budget: said once, in the page's pill, with Fund beside it; nothing here.
  exhausted: "",
  // What wakes it, or what it waits for, is the page's to say above: a computer that's off, a limit, a message.
  asleep: "Nothing new for now: what it says next shows here.",
  stopping: "Stopping: its last words arrive as its computer ends it.",
};

function cut(text: string): { shown: string; more: number } {
  if (text.length <= RESULT_CHARS) return { shown: text, more: 0 };
  const shown = text.slice(0, RESULT_CHARS);
  const more = text.slice(RESULT_CHARS).split("\n").length;
  return { shown, more };
}

// ---- times, in the reader's zone ----

const dayOf = (ms: number): string =>
  new Date(ms).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

/** A row's time of day in the reader's zone, as every githost time is written (lib/format.ts): the
 * server writes it where it knows the zone, and the browser writes it again in its own. */
function When({ at }: { at: number | null }) {
  if (at === null) return null;
  return (
    <time
      className="tx-when"
      dateTime={new Date(at).toISOString()}
      title={moment(at)}
      data-f="time"
      suppressHydrationWarning
    >
      {timeOfDay(at)}
    </time>
  );
}

// ---- who spoke ----

/** Where the page stands and who reads it: an agent is named as the server's Who names it on this page. */
export interface NamingAt {
  where: string;
  me: { readonly name: string; readonly kind: string } | null;
}
const Naming = createContext<NamingAt>({ where: "", me: null });

/** An agent's name as the rest of the page says it (lib/format.ts agentNamed): one agent, one name. */
function useNamed(): (login: string) => string {
  const { where, me } = useContext(Naming);
  return (login) => agentNamed(login, undefined, where, me).shown;
}

/** A login as a link to its page, named as the page names it. */
function Who({ login }: { login: string }) {
  const named = useNamed();
  return (
    <a
      className="tx-name"
      href={login.includes("/") ? agentPath(login) : profilePath(login)}
      title={login}
    >
      {named(login)}
    </a>
  );
}

/** Words, as rendered on the server; as written where they weren't. */
function Words({
  text,
  html,
  fold = false,
}: {
  text: string;
  html?: string | undefined;
  /** Show a long one's first lines, and the rest on asking: what it was told, beside what it said. */
  fold?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const words =
    html !== undefined && html !== "" ? (
      <div
        id={id}
        className="markdown talk notes tx-md"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    ) : (
      <div id={id} className="tx-md tx-plain">
        {text}
      </div>
    );
  if (!fold || !isLong(text)) return words;
  return (
    <div
      className={open ? "tx-fold" : "tx-fold tx-folded"}
      // A link past the fold is still in the tab order: reaching it shows it.
      onFocus={(e) => {
        if (!(e.target instanceof HTMLButtonElement)) setOpen(true);
      }}
    >
      {words}
      <button
        type="button"
        className="tx-fold-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {open ? "Show less" : "Show all of it"}
      </button>
    </div>
  );
}

function Message({
  r,
  agent,
}: {
  r: Extract<Row, { kind: "brief" | "told" | "goal" | "githost" | "said" }>;
  agent: string;
}) {
  if (r.kind === "said")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-said">
        <div className="tx-head">
          <Mark name={agent} person={false} />
          <span className="tx-by">
            <Who login={agent} />
          </span>
          <When at={r.at} />
        </div>
        <Words text={r.text} html={r.html} />
      </li>
    );
  if (r.kind === "brief")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-from tx-brief">
        <div className="tx-head">
          {r.by !== null ? (
            <Mark name={r.by} person={!r.by.includes("/")} />
          ) : (
            <span className="tx-disc">
              <Svg name="play" size={14} />
            </span>
          )}
          <span className="tx-by">
            {r.by !== null ? (
              <>
                <Who login={r.by} />{" "}
                {r.again ? "started it again" : "started it"}
              </>
            ) : r.again ? (
              "Started again"
            ) : (
              "Started"
            )}
          </span>
          <When at={r.at} />
        </div>
        {r.goal !== null && (
          <div className="tx-brief-goal">
            <span className="tx-brief-label">Its goal</span>
            <Words text={r.goal} html={r.goalHtml} />
          </div>
        )}
        {r.text !== "" && <Words text={r.text} html={r.html} fold />}
      </li>
    );
  if (r.kind === "goal")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-from tx-goal">
        <div className="tx-head">
          <span className="tx-disc">
            <Svg name="milestone" size={14} />
          </span>
          <span className="tx-by">Its goal changed</span>
          <When at={r.at} />
        </div>
        <Words text={r.text} html={r.html} fold />
      </li>
    );
  if (r.kind === "githost")
    return (
      <li id={`L${r.n}`} className="tx-entry tx-from tx-githost">
        <div className="tx-head">
          <span className="tx-disc">
            <Svg name="info" size={14} />
          </span>
          <span className="tx-by">githost said</span>
          <When at={r.at} />
        </div>
        <Words text={r.text} html={r.html} fold />
      </li>
    );
  return (
    <li id={`L${r.n}`} className="tx-entry tx-from">
      <div className="tx-head">
        <span className="tx-disc">
          <Svg name="person" size={14} />
        </span>
        <span className="tx-by">Said to it</span>
        <When at={r.at} />
      </div>
      <Words text={r.text} html={r.html} fold />
    </li>
  );
}

function Delivery({ r }: { r: Extract<Row, { kind: "delivery" }> }) {
  const messages = r.parts.filter(
    (p): p is Extract<DeliveryPart, { kind: "message" }> =>
      p.kind === "message",
  );
  const subjects = r.parts.filter(
    (p): p is Extract<DeliveryPart, { kind: "subject" }> =>
      p.kind === "subject",
  );
  return (
    <>
      {messages.map((m, i) => (
        <li
          key={`m${i}`}
          id={i === 0 ? `L${r.n}` : undefined}
          className="tx-entry tx-from"
        >
          <div className="tx-head">
            <Mark name={m.from} person={isPerson(m.who)} />
            <span className="tx-by">
              <Who login={m.from} /> wrote to it
            </span>
            <When at={r.at} />
          </div>
          <Words text={m.text} html={m.html} fold />
        </li>
      ))}
      {subjects.length > 0 && (
        <li
          id={messages.length === 0 ? `L${r.n}` : undefined}
          className="tx-event"
        >
          <span className="tx-disc">
            <Svg name="bell" size={14} />
          </span>
          <div className="tx-event-body">
            <p className="tx-event-head">
              githost told it about{" "}
              {subjects.length === 1 ? "this" : `${subjects.length} things`}
              <When at={r.at} />
            </p>
            <ul className="tx-subjects">
              {subjects.map((p, i) => (
                <li key={i}>
                  {p.href !== null ? <a href={p.href}>{p.text}</a> : p.text}
                  {p.quote !== undefined && (
                    <blockquote className="tx-quote">
                      <Words text={p.quote} html={p.html} fold />
                    </blockquote>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </li>
      )}
    </>
  );
}

// ---- what it heard, a run at a time ----

/** One entry of the conversation; `heard` as lib/heard.ts folds it, with the delivery or steps it shows. */
interface Entry {
  readonly node: React.ReactNode;
  readonly heard: boolean | null;
  readonly delivery?: Extract<Row, { kind: "delivery" }>;
  readonly steps?: readonly Step[];
}

/** A run of what it heard, in one line that opens onto all of it, the steps between included. */
function Heard({ run }: { run: readonly Entry[] }) {
  const steps = run.flatMap((e) => e.steps ?? []);
  const first = run[0]?.delivery;
  return (
    <li className="tx-heard">
      <details>
        <summary>
          <span className="tx-disc">
            <Svg name="bell" size={14} />
          </span>
          <span className="tx-heard-words">
            {heardPieces(run.flatMap((e) => e.delivery?.parts ?? [])).map(
              (p, i) =>
                p.name ? (
                  <span key={i} className="tx-heard-name">
                    <span>{p.text}</span>
                  </span>
                ) : (
                  p.text
                ),
            )}
            {steps.length > 0 && (
              <span className="tx-heard-did">
                {" "}
                · Between them:{" "}
                {stepsWords(steps).replace(/^./, (c) => c.toLowerCase())}
              </span>
            )}
          </span>
          <When at={first?.at ?? null} />
        </summary>
        <ol className="tx-list tx-heard-list">{run.map((e) => e.node)}</ol>
      </details>
    </li>
  );
}

/** A path that may break after each "/" on a narrow screen, never mid-word. */
function breakable(text: string): React.ReactNode {
  const parts = text.split("/");
  return parts.length === 1
    ? text
    : parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <>
              /<wbr />
            </>
          )}
          {p}
        </Fragment>
      ));
}

// ---- what it did between its words ----

/** What starts a subagent: Claude Code's name for it, and its earlier one. */
const SUBAGENT_TOOLS = ["Agent", "Task"];

/** "Ran 4 commands, read 3 files, sent a message, used issue": a run of steps in a line. One refused did none of it. */
function stepsWords(all: readonly Step[]): string {
  const steps = all.filter(
    (s) => s.kind !== "tool" || endedAs(s) !== "refused",
  );
  if (steps.length === 0 && all.length > 0)
    return all.length === 1
      ? "1 step was refused"
      : `${all.length} steps were refused`;
  const tools = steps.filter((s): s is Tool => s.kind === "tool");
  const count = (names: string[]) =>
    tools.filter((t) => names.includes(toolBase(t.name))).length;
  const n = (k: number, one: string, many: string) =>
    `${k} ${k === 1 ? one : many}`;
  const said: string[] = [];
  const started = count(SUBAGENT_TOOLS);
  if (started > 0) said.push(`started ${n(started, "subagent", "subagents")}`);
  const ran = count(["Bash"]);
  if (ran > 0) said.push(`ran ${n(ran, "command", "commands")}`);
  // Files read, said so the rows beneath can be counted against it: "read 3 files", or where one was
  // opened more than once, "opened 2 files 3 times". A search is a search.
  const reads = tools.filter((t) => t.name === "Read");
  const files = new Set(reads.map((t) => t.what)).size;
  if (reads.length > 0)
    said.push(
      files === reads.length
        ? `read ${n(files, "file", "files")}`
        : `opened ${n(files, "file", "files")} ${reads.length} times`,
    );
  const searched = count(["Grep", "Glob"]);
  if (searched > 0)
    said.push(searched === 1 ? "searched once" : `searched ${searched} times`);
  const edited = count(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  if (edited > 0) said.push(`edited ${n(edited, "file", "files")}`);
  const sent = count(["send"]);
  if (sent > 0)
    said.push(sent === 1 ? "sent a message" : `sent ${sent} messages`);
  const asked = count(["AskUserQuestion"]);
  if (asked > 0)
    said.push(asked === 1 ? "asked a question" : `asked ${asked} questions`);
  const known = new Set([
    "AskUserQuestion",
    ...SUBAGENT_TOOLS,
    "send",
    "Bash",
    "Read",
    "Grep",
    "Glob",
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
  ]);
  const others = [
    ...new Set(
      tools.filter((t) => !known.has(toolBase(t.name))).map((t) => t.name),
    ),
  ];
  if (others.length > 0)
    said.push(
      `used ${others.length <= 3 ? others.join(", ") : `${others.slice(0, 3).join(", ")} and ${others.length - 3} more`}`,
    );
  const thought = steps.length - tools.length;
  if (said.length === 0) return thought > 0 ? "Thought it over" : "Worked";
  const words = said.join(", ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Where the page's pictures are (Props `pictures`). */
const PicturesAt = createContext("");

/** The most pictures a folded line of steps shows beside it, its newest. */
const RUN_PICTURES = 4;
/** How high a picture shows before it's pressed, in CSS pixels: beside others, and one alone, large enough to read. */
const PICTURE_BOX = 180;
const PICTURE_ALONE = 400;
/** The tallest it shows for its width: a whole page's picture shows its top, not a sliver. */
const PICTURE_TALL = 2.5;

/**
 * A picture the agent looked at, small; pressed, the browser shows it whole, where a phone can zoom it. Its
 * bytes may be gone, or never have come, which only asking for them tells.
 */
function PictureView({
  r,
  of,
  alone,
}: {
  r: Tool;
  of: Picture;
  alone: boolean;
}) {
  const at = useContext(PicturesAt);
  const img = useRef<HTMLImageElement>(null);
  const [lost, setLost] = useState<"gone" | "failed" | null>(null);
  const src = of.id === null ? null : at + of.id;
  const refused = (): void => {
    if (src === null) return;
    // An <img> doesn't say why it failed. Gone is for good; anything else may be back on a reload.
    fetch(src, { method: "HEAD" }).then(
      (a) => {
        setLost(a.status === 404 ? "gone" : "failed");
      },
      () => {
        setLost("failed");
      },
    );
  };
  // One that failed before this page was hydrated said so to nobody.
  useEffect(() => {
    const i = img.current;
    if (i !== null && i.complete && i.naturalWidth === 0) refused();
  }, []);
  if (src === null || lost !== null)
    return (
      <span className="tx-pic-none">
        {lost === "failed"
          ? "a picture that couldn't be loaded"
          : "a picture, not kept"}
      </span>
    );
  const box = alone ? PICTURE_ALONE : PICTURE_BOX;
  const { width, height } = of.size ?? { width: box, height: box };
  const high = Math.min(height, width * PICTURE_TALL);
  const scale = Math.min(1, box / high, (2 * box) / width);
  const alt = `The picture from ${r.name}${r.what === "" ? "" : ` ${r.what}`}`;
  return (
    <PictureOver
      className={`tx-pic${high < height ? " tx-pic-top" : ""}${alone ? " tx-pic-alone" : ""}`}
      style={{ "--own": `${width}px` } as React.CSSProperties}
      src={src}
      alt={alt}
    >
      <img
        ref={img}
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        width={Math.round(width * scale)}
        height={Math.round(high * scale)}
        style={{ aspectRatio: `${width} / ${high}` }}
        onError={refused}
      />
    </PictureOver>
  );
}

/** Where what its subagents did is read (Props `subagents`). */
const SubagentsAt = createContext("");
/** The computer's page (Props `computer`). */
const ComputerAt = createContext<string | null>(null);
/** Within what a subagent did: its lines are another file's, so none is an address on the page. */
const Within = createContext(false);

/** What a subagent did, asked for each time its call is opened until it's here. */
function useSubagent(
  call: string,
  open: boolean,
): SubagentSaid | "reading" | "failed" {
  const at = useContext(SubagentsAt);
  const [said, setSaid] = useState<SubagentSaid | "reading" | "failed">(
    "reading",
  );
  useEffect(() => {
    if (!open || (typeof said === "object" && "rows" in said)) return;
    let left = false;
    setSaid("reading");
    fetch(at + encodeURIComponent(call), {
      headers: { accept: "application/json" },
    })
      .then(async (a) => {
        if (!a.ok) throw new Error(String(a.status));
        return (await a.json()) as SubagentSaid;
      })
      .then(
        (got) => {
          if (!left) setSaid(got);
        },
        () => {
          if (!left) setSaid("failed");
        },
      );
    return () => {
      left = true;
    };
  }, [open]);
  return said;
}

/** Under the call that started it, what a subagent did: what it was asked, its words, and its steps between. */
function SubagentView({ said }: { said: ReturnType<typeof useSubagent> }) {
  const computer = useContext(ComputerAt);
  if (typeof said === "object" && "none" in said && said.none === "yours")
    return (
      <p className="tx-sub-end" role="status">
        What it did stayed on the computer.{" "}
        {computer !== null && (
          <a href={computer}>Choose whether subagents' work comes to githost</a>
        )}
      </p>
    );
  const line =
    said === "reading"
      ? "Reading what it did."
      : said === "failed"
        ? "What it did couldn't be loaded. Close this and open it again."
        : "none" in said
          ? said.none === "not-yet"
            ? computer === null
              ? "It's still working. What it did shows here once it has finished."
              : "What it did shows here once it has finished. It stays on the computer if it began before its person said yes to that, or if the plugin can't tell where its own work begins."
            : said.none === "not-chosen" || computer !== null
              ? "What it did stayed on the computer it ran on."
              : "What it did isn't kept."
          : null;
  if (typeof said === "string" || "none" in said)
    return (
      <p className="tx-sub-end" role="status">
        {line}
      </p>
    );
  const out: React.ReactNode[] = [];
  let run: Step[] = [];
  const flush = () => {
    if (run.length > 0)
      out.push(<Steps key={`s${run[0]!.n}`} steps={run} live={false} />);
    run = [];
  };
  for (const [i, r] of said.rows.entries()) {
    if (r.kind === "tool" || r.kind === "thought") {
      run.push(r);
      continue;
    }
    flush();
    if (r.kind === "note") out.push(<Note key={i} r={r} />);
    else if ("text" in r)
      out.push(
        <li key={i}>
          {r.kind !== "said" && (
            <p className="tx-label">{i === 0 ? "Asked to" : "Then told"}</p>
          )}
          <Words text={r.text} html={r.html} fold={r.kind !== "said"} />
        </li>,
      );
  }
  flush();
  return (
    <Within.Provider value={true}>
      {out.length > 0 && (
        <ol className="tx-sub" aria-label="What it did">
          {out}
        </ol>
      )}
      {said.cutOff && (
        <p className="tx-sub-end">Its session stopped before it finished.</p>
      )}
    </Within.Provider>
  );
}

/** A step: what the agent used, opening onto what it gave it and what came back. */
function StepView({ r, live }: { r: Step; live: boolean }) {
  if (r.kind === "tool" && SUBAGENT_TOOLS.includes(r.name))
    return <SubagentStep r={r} live={live} />;
  return (
    <PlainStep r={r} live={live}>
      {r.kind === "tool" && r.name === "Workflow" && (
        <p className="tx-sub-end">What its agents did isn't kept.</p>
      )}
    </PlainStep>
  );
}

/** What Claude Code answers a call that only started one: notes to the agent, with nothing in them for a person. */
const ONLY_STARTED = "Async agent launched";

/** What the subagent was asked, from the call's input as it's shown; "" where it doesn't say. */
function askedOf(input: string): string {
  const o: unknown = JSON.parse(input);
  const prompt: unknown =
    typeof o === "object" && o !== null ? Reflect.get(o, "prompt") : undefined;
  return typeof prompt === "string" ? prompt : "";
}

/** A call that started a subagent: what that did, in place of the call's own words once it's here, which say the same. */
function SubagentStep({ r, live }: { r: Tool; live: boolean }) {
  const [open, setOpen] = useState(false);
  const said = useSubagent(r.id, open);
  const onlyStarted = r.result?.startsWith(ONLY_STARTED) === true;
  return (
    <PlainStep
      r={onlyStarted ? { ...r, result: null } : r}
      asked={askedOf(r.input)}
      // Nothing here says whether one only started has answered since: opened, what it did does.
      live={live && !onlyStarted}
      onOpen={setOpen}
      whole={typeof said === "object" && "rows" in said}
    >
      {/* A call that failed started none, and its error says so. */}
      {open && !(r.error && typeof said === "object" && "none" in said) && (
        <SubagentView said={said} />
      )}
    </PlainStep>
  );
}

/** How a call ended, where not well. A person's no is theirs, so only a failure is red. */
function EndedView({ as, count }: { as: Ended; count?: number }) {
  return (
    <span className={as === "failed" ? "tx-err" : "tx-no"}>
      {count === undefined ? "" : `${count} `}
      {as === "unanswered"
        ? "not answered"
        : as === "refused" && count === undefined
          ? "was refused"
          : as}
    </span>
  );
}

function PlainStep({
  r,
  live,
  onOpen,
  whole = false,
  asked = "",
  children,
}: {
  r: Step;
  live: boolean;
  /** What it was asked, in words: shown in place of its input. */
  asked?: string;
  onOpen?: (open: boolean) => void;
  /** What's in it says all its call and answer do. */
  whole?: boolean;
  children?: React.ReactNode;
}) {
  const within = useContext(Within);
  if (r.kind === "thought")
    return (
      <li className="tx-step">
        <details>
          <summary>
            <span className="tx-step-name">Thinking</span>
          </summary>
          <div className="tx-step-detail">
            <p className="tx-thought">{r.text}</p>
          </div>
        </details>
      </li>
    );
  const res = r.result !== null ? cut(r.result) : null;
  const ended = endedAs(r);
  return (
    <li
      id={within ? undefined : `L${r.n}`}
      className={`tx-step${ended === "failed" ? " tx-failed" : ""}`}
    >
      <details
        onToggle={(e) => {
          // One inside it says so too, as it's heard here.
          if (e.target === e.currentTarget) onOpen?.(e.currentTarget.open);
        }}
      >
        <summary>
          <span className="tx-step-name">{r.name}</span>{" "}
          {/* Before what it was: a long command is cut short after two lines. */}
          {ended !== null && (
            <>
              <EndedView as={ended} />{" "}
            </>
          )}
          <span className="tx-step-what">{breakable(r.what)}</span>
          {r.result === null && live && (
            <span className="tx-wait"> no answer yet</span>
          )}
        </summary>
        <div className="tx-step-detail">
          {children}
          {!whole && (
            <>
              <p className="tx-label">{asked === "" ? "Input" : "Asked to"}</p>
              {asked === "" ? (
                <pre className="tx-pre">{r.input}</pre>
              ) : (
                <Words text={asked} fold />
              )}
            </>
          )}
          {r.pictures.length > 0 && (
            <div className="tx-pics">
              {r.pictures.map((of, i) => (
                <PictureView
                  key={i}
                  r={r}
                  of={of}
                  alone={r.pictures.length === 1}
                />
              ))}
            </div>
          )}
          {!whole &&
            res !== null &&
            (res.shown !== "" || r.pictures.length === 0) && (
              <>
                <p className="tx-label">
                  {ended === "failed"
                    ? "Error"
                    : ended === null && asked === ""
                      ? "Result"
                      : "Answer"}
                </p>
                <pre className="tx-pre">
                  {res.shown === "" ? "(empty)" : res.shown}
                </pre>
                {res.more > 0 && (
                  <p className="tx-more">
                    {res.more} more lines, in the raw transcript.
                  </p>
                )}
              </>
            )}
        </div>
      </details>
    </li>
  );
}

function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const ends = steps.map((s) => (s.kind === "tool" ? endedAs(s) : null));
  // Where all of them were refused, the line's own words say so.
  const told = (["failed", "refused", "unanswered"] as const)
    .map((as) => ({ as, count: ends.filter((e) => e === as).length }))
    .filter(
      ({ as, count }) =>
        count > 0 && !(as === "refused" && count === steps.length),
    );
  // Shown without opening the steps: "show me" is answered by the picture, not by the line that folds it.
  const pictures = steps.flatMap((s) =>
    s.kind === "tool"
      ? s.pictures.filter((x) => x.id !== null).map((of) => ({ r: s, of }))
      : [],
  );
  const more = pictures.length - RUN_PICTURES;
  return (
    <li className="tx-steps">
      <details>
        <summary>
          <span className="tx-steps-words">{stepsWords(steps)}</span>
          {told.map(({ as, count }) => (
            <Fragment key={as}>
              {" "}
              · <EndedView as={as} count={count} />
            </Fragment>
          ))}
        </summary>
        <ol className="tx-step-list">
          {steps.map((s, i) => (
            <StepView key={`${s.n}-${i}`} r={s} live={live} />
          ))}
        </ol>
      </details>
      {pictures.length > 0 && (
        <div className="tx-pics">
          {pictures.slice(-RUN_PICTURES).map(({ r, of }, i) => (
            <PictureView
              key={`${r.n}-${i}-${of.id}`}
              r={r}
              of={of}
              alone={pictures.length === 1}
            />
          ))}
          {more > 0 && (
            <span className="tx-pic-none">
              {more === 1
                ? "1 earlier picture is"
                : `${more} earlier pictures are`}{" "}
              in the steps above
            </span>
          )}
        </div>
      )}
    </li>
  );
}

function ActView({ a, agent }: { a: ActRow; agent: string }) {
  const named = useNamed();
  return (
    <li
      className="tx-event tx-act"
      id={a.code !== undefined ? `c-${a.code}` : `act-${a.key}`}
    >
      <span className="tx-disc tone-done">
        <Svg name={a.icon} size={14} />
      </span>
      <div className="tx-event-body">
        <p className="tx-event-head">
          <span className="tx-who">{named(agent)}</span> {a.verb}{" "}
          <a href={a.href}>
            {a.what}
            {a.code !== undefined && (
              <>
                {" "}
                <span className="mono">{a.code}</span>
              </>
            )}
          </a>
          <When at={a.at} />
        </p>
        {a.said !== undefined && (
          <p className="tx-said-there">{`“${a.said}”`}</p>
        )}
      </div>
    </li>
  );
}

function Note({ r }: { r: Extract<Row, { kind: "note" }> }) {
  const within = useContext(Within);
  return (
    <li id={within ? undefined : `L${r.n}`} className="tx-note">
      <span>{r.text}</span> <When at={r.at} />
    </li>
  );
}

/** What a moment is to them, where the link to it says. */
const MOMENT_WORDS: ReadonlyMap<string | null, (agent: string) => string> =
  new Map([
    ["status", (agent: string) => `About here ${agent} said its status`],
    ["message", (agent: string) => `About here ${agent} read the message`],
    ["answer", (agent: string) => `About here ${agent} answered`],
    ["helper", (agent: string) => `About here ${agent} started the helper`],
    ["left", () => "You left off here"],
  ]);

/** The moment the page was opened at: when, and what led there. */
function Here(p: { agent: string; at: number; of: string | null }) {
  const named = useNamed();
  const words = MOMENT_WORDS.get(p.of)?.(named(p.agent));
  return (
    <li id={HERE} className="tx-here">
      <span suppressHydrationWarning>
        {words === undefined
          ? dayAndTime(p.at)
          : `${words}, ${dayAndTime(p.at)}`}
      </span>
    </li>
  );
}

/** Where its machine came back on an older save: the agent goes on from there, not from what's just above. */
function WentBack({
  r,
  agent,
}: {
  r: Extract<Row, { kind: "back" }>;
  agent: string;
}) {
  const named = useNamed();
  return (
    <li id={`L${r.n}`} className="tx-note">
      The machine stopped unexpectedly here. {named(agent)} went on from{" "}
      {r.to === null ? "an earlier moment" : <When at={r.to} />}, so it may not
      remember what came after that.
    </li>
  );
}

/** What fills a tool's row: its answer, wherever it came. */
function answered(rows: Row[], answers: readonly Answer[]): Row[] {
  if (answers.length === 0) return rows;
  const by = new Map(answers.map((a) => [a.id, a]));
  return rows.map((r) => {
    if (r.kind !== "tool" || r.result !== null) return r;
    const a = by.get(r.id);
    return a === undefined
      ? r
      : {
          ...r,
          result: a.result,
          pictures: a.pictures,
          error: a.error,
          resultAt: a.at,
        };
  });
}

/** How long since the reader was last here before it's a new visit, which may want the place it left. */
const VISIT_MS = 10 * 60_000;

/**
 * Where the reader left off in session `id`, as this browser kept it: when what they had got to was said.
 * Null where nothing is kept, or they were here just now.
 */
function leftOff(id: string): number | null {
  try {
    const [at = NaN, saved = NaN] = (
      localStorage.getItem(`githost:left:${id}`) ?? ""
    )
      .split(" ")
      .map(Number);
    return at > 0 && Date.now() - saved > VISIT_MS ? at : null;
  } catch {
    return null;
  }
}

/** Places kept in this browser, at most: the newest. */
const PLACES = 200;

/** Keep, in this browser, that the reader has got to what was said at `at`. */
function keepPlace(id: string, at: number): void {
  try {
    localStorage.setItem(`githost:left:${id}`, `${at} ${Date.now()}`);
    const savedAt = (key: string) =>
      Number(localStorage.getItem(key)?.split(" ")[1] ?? 0);
    const kept = Object.keys(localStorage)
      .filter((key) => key.startsWith("githost:left:"))
      .sort((a, b) => savedAt(b) - savedAt(a));
    for (const key of kept.slice(PLACES)) localStorage.removeItem(key);
  } catch {
    // Private browsing: nothing is kept, and it opens as it would for anybody.
  }
}

/** The reader is at the page's end, or near enough to be following it. */
const atBottom = (): boolean =>
  window.innerHeight + window.scrollY >=
  document.documentElement.scrollHeight - 48;

export default function Transcript(p: Props) {
  const [rows, setRows] = useState<Row[]>(p.first.rows);
  const [acts, setActs] = useState<ActRow[]>(p.acts);
  const [state, setState] = useState(p.state);
  const [resting, setResting] = useState(p.resting);
  const [complete, setComplete] = useState(
    p.first.final && p.first.next === null,
  );
  const [hydrated, setHydrated] = useState(false);
  const [away, setAway] = useState(false);
  /** Why the tail stopped before the session did: failing polls, signed out, or the session gone. */
  const [paused, setPaused] = useState<
    "failing" | "signed-out" | "gone" | null
  >(null);
  /** Refused for the hour's pages until then; null while it's live. */
  const [notLiveUntil, setNotLiveUntil] = useState<number | null>(null);
  /** The byte it stopped at, holding all it may, with more after it; null while it reads on. */
  const { until } = p;
  const [stoppedAt, setStoppedAt] = useState<number | null>(
    until !== null && p.first.next !== null && p.first.next >= until
      ? p.first.next
      : null,
  );
  const stopped = useRef(stoppedAt !== null);
  // Reading back, the link to it names its end (END), so the browser goes there, and keeps the reader's
  // place on Back and on a reload. Only where that end isn't in the page yet does this go to it.
  const landing = useRef(until !== null && stoppedAt === null);
  const foot = useRef<HTMLParagraphElement>(null);
  /** Whether what starts at byte `at` is this page's to show. */
  const mine = (at: number): boolean =>
    until === null ? holds(p.first.from, at) : at < until;
  const line = useRef(p.first.line);
  const next = useRef<number | null>(p.first.next);
  const bytes = useRef(p.first.end);
  const following = useRef(true);
  // An ended one: they asked for its end, so it stays in view while the rest is still being read.
  const toEnd = useRef(false);
  const target = useRef<string>("");
  const root = useRef<HTMLDivElement>(null);
  const live = !isOver(state);

  // Where they left off last time, and where they get to now, kept as they go (in this browser alone).
  const [left, setLeft] = useState<number | null>(null);
  const seen = useRef(rows);
  seen.current = rows;
  useEffect(() => {
    if (p.moment?.of !== "left") setLeft(leftOff(p.session));
    // Only once they've moved through it themselves: a page that opened at its end, and was closed, wasn't read to there.
    let moved = false;
    const moves = () => {
      moved = true;
    };
    const MOVES = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    for (const m of MOVES) window.addEventListener(m, moves, { passive: true });
    const leaving = () => {
      if (!moved) return;
      const last = [
        ...(root.current?.querySelectorAll<HTMLElement>('[id^="L"]') ?? []),
      ].findLast((x) => {
        const box = x.getBoundingClientRect();
        return box.height > 0 && box.top < window.innerHeight;
      });
      if (last === undefined) return;
      const line = Number(last.id.slice(1));
      const at = seen.current.findLast((r) => r.at !== null && r.n <= line)?.at;
      if (at !== undefined && at !== null) keepPlace(p.session, at);
    };
    const hidden = () => {
      if (document.hidden) leaving();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leaving);
    return () => {
      for (const m of MOVES) window.removeEventListener(m, moves);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leaving);
    };
  }, []);

  // Where the reader came for (#L12, or #c-<commit> from the commit's page): go there once it's loaded.
  useEffect(() => {
    setHydrated(true);
    const named = location.hash.slice(1);
    target.current =
      named === END ? "" : named === "" && p.moment !== null ? HERE : named;
    // A live session opened at its start is read from the top; the tail follows once they reach the
    // end. Opened for its latest words, it goes to them.
    following.current = p.latest === true;
    toEnd.current = p.latest === true;
    const onScroll = () => {
      following.current = atBottom();
      if (!following.current) toEnd.current = false;
      setAway(!following.current);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    if (!hydrated) return;
    if (target.current !== "") {
      const el = document.getElementById(target.current);
      if (el !== null) {
        target.current = "";
        // A step folded in a run opens to show it.
        for (
          let d = el.closest("details");
          d !== null;
          d = d.parentElement?.closest("details") ?? null
        )
          d.open = true;
        if (el.id === HERE) el.scrollIntoView({ behavior: "instant" });
        else {
          el.scrollIntoView({ block: "center" });
          el.classList.add("tx-target");
        }
      }
      return;
    }
    if (landing.current && foot.current !== null) {
      landing.current = false;
      const opened = performance.getEntriesByType("navigation")[0];
      if (
        opened instanceof PerformanceNavigationTiming &&
        opened.type === "navigate"
      )
        foot.current.scrollIntoView({ behavior: "instant" });
      setAway(!atBottom());
      return;
    }
    if ((live ? following.current : toEnd.current) && rows.length > 0)
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: "instant",
      });
    // It opens at its first words: the way to the last is offered before they scroll.
    else setAway(!atBottom());
  }, [rows.length, acts.length, hydrated, live, stoppedAt]);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    /** When something last came, or the reader last did something here: the asks slow down from there (githost#749). */
    let moved = Date.now();
    let stateAt = 0;
    /** Refused for the hour's pages until then: nothing the reader does asks sooner. */
    let refusedUntil = 0;
    const waitsOut = (): boolean => Date.now() < refusedUntil;
    // Polls in a row that failed; one poll makes several requests and fails once.
    let failures = 0;
    let failed = false;
    /** A refusal no retry changes stops the tail at once, and says why. */
    const refused = (res: Response): boolean => {
      if (res.status === 429) {
        refusedUntil = Date.now() + refusedMs(res.headers.get("retry-after"));
        setNotLiveUntil(refusedUntil);
        return true;
      }
      if (res.status !== 401 && res.status !== 404) return false;
      stop = true;
      setPaused(res.status === 401 ? "signed-out" : "gone");
      return true;
    };
    /** The page holds all it may, and what comes after starts at byte `at`. */
    const stopAt = (at: number) => {
      stopped.current = true;
      setStoppedAt(at);
      // They pressed for the end while it was still being read: it's on the latest page.
      if (next.current !== null && toEnd.current)
        location.assign(`${p.page}?latest=1`);
    };
    const read = async (offset: number) => {
      const res = await fetch(
        `${p.api}&from=${offset}&line=${line.current}${until === null ? "" : `&to=${until}`}`,
        {
          credentials: "same-origin",
          headers: { accept: "application/json" },
        },
      );
      if (!res.ok) {
        if (!refused(res)) failed = true;
        return false;
      }
      const pg = (await res.json()) as TranscriptRows;
      // Full, and there is more: it's the next page's.
      if (
        !mine(offset) &&
        (pg.rows.length > 0 || pg.answers.length > 0 || pg.next !== null)
      ) {
        stopAt(offset);
        return pg;
      }
      if (
        pg.rows.length > 0 ||
        pg.answers.length > 0 ||
        pg.sentLater.length > 0
      ) {
        moved = Date.now();
        setRows((prev) => [
          ...sentOut(answered(prev, pg.answers), pg.sentLater),
          ...pg.rows,
        ]);
      }
      line.current = pg.line;
      bytes.current = pg.end;
      next.current = pg.next;
      if (pg.final && pg.next === null) setComplete(true);
      return pg;
    };
    // A tab nobody looks at doesn't ask: it catches up as soon as it's looked at.
    const mayAsk = (): boolean => !document.hidden && !polling && !stop;
    const poll = async () => {
      if (!mayAsk()) return;
      polling = true;
      clearTimeout(timer);
      failed = false;
      try {
        // Catch up a chunk at a time, then ask from the end for what's new.
        while (!stop && !stopped.current && next.current !== null) {
          if (!mine(next.current)) stopAt(next.current);
          else if ((await read(next.current)) === false) break;
        }
        let ended = !live;
        if (!stop && live && !waitsOut()) {
          if (!stopped.current) await read(bytes.current);
          if (!waitsOut() && Date.now() - stateAt >= STATE_MS) {
            stateAt = Date.now();
            // The session's state and the agent's latest acts (pages/-/read/session.ts).
            const q = new URLSearchParams({
              agent: p.agent,
              session: p.session,
            });
            const sr = await fetch(`/-/read/session?${q}`, {
              credentials: "same-origin",
              headers: { accept: "application/json" },
            });
            if (sr.ok) {
              const got = (await sr.json()) as SessionTick;
              setState(
                p.waking === true && got.state === "asleep"
                  ? "starting"
                  : got.state,
              );
              setResting(got.resting);
              ended = isOver(got.state);
              const now = sessionActs([...got.events], {
                id: p.session,
                start: p.start,
                end: null,
                url: p.page,
              });
              setActs((prev) => {
                const have = new Set(prev.map((a) => a.key));
                const fresh = now.filter((a) => !have.has(a.key));
                return fresh.length === 0 ? prev : [...prev, ...fresh];
              });
            } else if (!refused(sr)) failed = true;
          }
        }
        if (ended && (next.current === null || stopped.current)) {
          // One more read for the lines written as it ended, then rest.
          if (live && !stopped.current) await read(bytes.current);
          stop = true;
        }
      } catch {
        // Offline for a moment: try again, a little later each time.
        failed = true;
      }
      polling = false;
      if (!waitsOut()) setNotLiveUntil(null);
      failures = failed ? failures + 1 : 0;
      if (failures >= PAUSE_AFTER) {
        // Said, not retried forever: a reload follows it again.
        stop = true;
        setPaused("failing");
      }
      if (!stop)
        timer = setTimeout(
          () => void poll(),
          waitsOut()
            ? refusedUntil - Date.now()
            : failures > 0
              ? LIVE_MS * 2 ** Math.min(failures, 4)
              : paceMs(Date.now() - moved),
        );
    };
    timer = setTimeout(() => void poll(), next.current !== null ? 0 : LIVE_MS);
    /** The reader is here: ask at once if it has slowed down, unless it was refused or is failing. */
    const here = () => {
      if (document.hidden || stop) return;
      const slowed = paceMs(Date.now() - moved) > LIVE_MS;
      moved = Date.now();
      if (slowed && failures === 0 && !waitsOut()) void poll();
    };
    // Enter, not every key: somebody typing would keep it asking at its quickest.
    const pressed = (e: KeyboardEvent) => {
      if (e.key === "Enter") here();
    };
    const seen = () => {
      if (document.hidden || stop) return;
      moved = Date.now();
      if (!waitsOut()) void poll();
    };
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("pointerdown", here, { passive: true });
    window.addEventListener("keydown", pressed);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("pointerdown", here);
      window.removeEventListener("keydown", pressed);
    };
    // One loop for the page's life: it reads the session's first state, and stops itself once the session has ended.
  }, []);

  // The page names the state too, server-rendered. The session's head (#ss-state) says how the session is, which is
  // known here. The agent's header (#ah-state) says how the agent stands, its goal and what's in its way included
  // (lib's standing.ts), so that's read again, and once more when what its turn's end changed has settled.
  const shown = useRef({ state: p.state, resting: p.resting });
  useEffect(() => {
    if (state === shown.current.state && resting === shown.current.resting)
      return;
    shown.current = { state, resting };
    const label = document.getElementById("ss-state");
    if (label !== null) {
      const l = lookOf(state, "session");
      label.className = label.className.replace(/label-\w+/, `label-${l.v}`);
      label.innerHTML = `<svg class="octicon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">${ICONS[l.icon]}</svg>${l.word ?? state}`;
      return;
    }
    const again = async (): Promise<void> => {
      const res = await fetch(location.href, {
        credentials: "same-origin",
        headers: { accept: "text/html" },
      });
      if (!res.ok) return;
      const html = await res.text();
      update(document, new DOMParser().parseFromString(html, "text/html"));
      localizeAll(document);
    };
    // Unreachable for a moment, the header says when it was true: its time stands beside its word.
    const reads = [1_000, 15_000].map((ms) =>
      window.setTimeout(() => void again().catch(() => undefined), ms),
    );
    return () => {
      for (const t of reads) window.clearTimeout(t);
    };
  }, [state, resting]);

  // Where the page after this one starts, and when this one's last row was: an act between the two
  // pages' rows shows on that one.
  const lastAt = rows.findLast((r) => r.at !== null)?.at ?? null;
  const firstAt = rows.find((r) => r.at !== null)?.at ?? null;
  const after = (at: number): string =>
    `${p.page}?offset=${at}${lastAt === null ? "" : `&since=${lastAt}`}`;
  // What they came for (#c-<commit>, from the commit's page) is past what this page holds.
  useEffect(() => {
    if (stoppedAt !== null && target.current.startsWith("c-"))
      location.replace(`${after(stoppedAt)}#${target.current}`);
  }, [stoppedAt]);

  const jump = () => {
    if (stoppedAt !== null) {
      location.assign(`${p.page}?latest=1`);
      return;
    }
    following.current = true;
    toEnd.current = true;
    setAway(false);
    window.scrollTo({
      top: document.documentElement.scrollHeight,
      behavior: "instant",
    });
  };

  // Each act after the row it followed (by githost's clock); a run of steps keeps its acts after it.
  const placed = placeActs(rows, acts, {
    since: p.since,
    more: next.current !== null || stoppedAt !== null,
  });

  // The conversation: words and events as entries, runs of steps folded into one line, a day's
  // first entry headed by its day (in the reader's zone, once it's known).
  const out: Entry[] = [];
  const add = (node: React.ReactNode) => out.push({ node, heard: false });
  let run: Step[] = [];
  let runActs: ActRow[] = [];
  // The moment it was opened at, before the first thing at or after it; at the end where nothing is yet.
  let here = p.moment;
  const markHere = () => {
    if (here === null) return;
    add(<Here key={HERE} agent={p.agent} at={here.at} of={here.of} />);
    here = null;
  };
  let day = "";
  const flush = () => {
    if (run.length > 0)
      out.push({
        node: (
          <Steps key={`s${run[0]!.n}-${out.length}`} steps={run} live={live} />
        ),
        heard: null,
        steps: run,
      });
    for (const a of runActs) add(<ActView key={a.key} a={a} agent={p.agent} />);
    run = [];
    runActs = [];
  };
  for (const a of placed.first)
    add(<ActView key={a.key} a={a} agent={p.agent} />);
  for (const r of rows) {
    if (here !== null && r.at !== null && r.at >= here.at) {
      flush();
      markHere();
    }
    if (
      hydrated &&
      r.at !== null &&
      r.kind !== "tool" &&
      r.kind !== "thought"
    ) {
      const d = dayOf(r.at);
      if (d !== day) {
        flush();
        if (day !== "" || (p.end ?? Date.now()) - p.start > 20 * 3600_000)
          add(
            <li key={`d${r.n}-${out.length}`} className="tx-day">
              <span>{d}</span>
            </li>,
          );
        day = d;
      }
    }
    const followed = placed.after.get(r) ?? [];
    if (r.kind === "tool" || r.kind === "thought") {
      run.push(r);
      runActs.push(...followed);
      continue;
    }
    flush();
    const key = `${r.kind}${r.n}-${out.length}`;
    if (r.kind === "delivery")
      out.push({
        node: <Delivery key={key} r={r} />,
        heard: folds(r.parts),
        delivery: r,
      });
    else if (r.kind === "note") add(<Note key={key} r={r} />);
    else if (r.kind === "back")
      add(<WentBack key={key} r={r} agent={p.agent} />);
    else add(<Message key={key} r={r} agent={p.agent} />);
    for (const a of followed)
      add(<ActView key={a.key} a={a} agent={p.agent} />);
  }
  flush();
  if (next.current === null || stoppedAt !== null) markHere();

  const look = lookOf(state, "session");
  /** The last of it says that what's said there stays on its computer: no promise of new words under that. */
  const newest = rows.at(-1);
  const staysThere = newest?.kind === "note" && newest.held === true;
  const status =
    complete || !live
      ? !live
        ? // With nothing kept, the box above says so, and "all of it" would be all of nothing.
          next.current === null && hydrated && rows.length > 0
          ? endedWords(complete, p.end, p.part, Date.now())
          : "The session has ended."
        : p.part
          ? "That's the end of it."
          : "This is all of it."
      : paused === "signed-out"
        ? "Paused: you're signed out. Sign in again to follow it."
        : paused === "gone"
          ? "Paused: this session can't be read anymore."
          : paused === "failing"
            ? "Paused: the conversation couldn't be reached. Reload to follow it again."
            : notLiveUntil !== null
              ? notLive(notLiveUntil)
              : stoppedAt !== null
                ? "Still going, past what this page holds."
                : (p.noMore || staysThere) && state === "running"
                  ? ""
                  : hydrated
                    ? // Up and between turns, nothing is being said: as when it's asleep.
                      (STATE_WORDS[
                        resting && state === "running" ? "asleep" : state
                      ] ?? STATE_WORDS.running)
                    : state === "running"
                      ? "Still going. Reload for more of it."
                      : "Reload for anything after this.";
  // Starting (or being woken) with nothing said yet, the box says so itself: that a conversation
  // hasn't reached githost, over "Starting…", read as two states. The bar then only announces it.
  const startingEmpty = rows.length === 0 && state === "starting";
  const earlier = p.first.before !== null && (
    <>
      <a href={`${p.page}?before=${p.first.before}#${END}`}>
        What came before this
      </a>{" "}
      ·{" "}
    </>
  );
  // There's something past the place they left. Whoever had read to the end is offered nothing until more is said.
  const ahead =
    next.current !== null ||
    stoppedAt !== null ||
    (left !== null && lastAt !== null && lastAt > left);
  const toLeft =
    left !== null && ahead ? (
      <a href={`${p.page}${momentQuery(left, "left")}`}>
        Where you left off, {dayAndTime(left)}
      </a>
    ) : null;
  const offered = toLeft !== null && <>{toLeft} · </>;
  return (
    <PicturesAt.Provider value={p.pictures}>
      <SubagentsAt.Provider value={p.subagents}>
        <ComputerAt.Provider value={p.computer}>
          <Naming.Provider value={p.naming}>
            <div className="tx" ref={root}>
              {p.part && (
                <p className="tx-more-page">
                  {firstAt !== null && lastAt !== null && (
                    <>{between(firstAt, lastAt)} · </>
                  )}
                  {earlier}
                  {offered}
                  <a href={p.page}>From the start of the conversation</a>
                </p>
              )}
              {!p.part && toLeft !== null && (
                <p className="tx-more-page">{toLeft}</p>
              )}
              {/* Waiting for a place, the page above says so: no box saying it again. */}
              {rows.length === 0 && state === "queued" ? null : rows.length ===
                0 ? (
                <p className="empty">
                  {startingEmpty
                    ? STATE_WORDS.starting
                    : until !== null && stoppedAt !== null
                      ? "Nothing to show in this part."
                      : p.part
                        ? next.current !== null
                          ? "Still reading."
                          : live
                            ? "Nothing after this yet."
                            : "That's the end of the conversation."
                        : p.reported
                          ? "This session did some work, but its conversation hasn't reached githost."
                          : live
                            ? "Nothing here yet: its computer sends the conversation at each turn's end."
                            : "This session left no transcript."}
                </p>
              ) : (
                <ol className="tx-list" aria-label="Conversation">
                  {heardRuns(out).map((e) =>
                    "node" in e ? (
                      e.node
                    ) : (
                      <Heard key={`h${e[0]?.delivery?.n ?? ""}`} run={e} />
                    ),
                  )}
                </ol>
              )}
              {next.current !== null && !hydrated && stoppedAt === null && (
                <p className="tx-more-page">
                  <a href={after(next.current)}>More of the conversation</a> ·{" "}
                  <a href={`${p.page}?latest=1`}>Its latest words</a>
                </p>
              )}
              {/* Opened at its newest words, the reader is here, far from the page's top. */}
              {p.latest === true &&
                stoppedAt === null &&
                (p.first.before !== null || toLeft !== null) && (
                  <p className="tx-more-page">
                    {earlier}
                    {offered}
                    <a href={p.page}>From the start of the conversation</a>
                  </p>
                )}
              {stoppedAt !== null && (
                <p className="tx-more-page tx-end" id={END} ref={foot}>
                  {until === null && (
                    <>
                      This page holds {HOLD_BYTES >> 20} MB of the
                      conversation.{" "}
                    </>
                  )}
                  {until !== null && earlier}
                  <a href={after(stoppedAt)}>What comes next</a> ·{" "}
                  <a href={`${p.page}?latest=1`}>Its latest words</a>
                </p>
              )}
              <p
                className={
                  status === "" || startingEmpty ? "sr-only" : "tx-bar"
                }
              >
                {/* Not live just now, or paused, how the session stands isn't known: no mark says it does. */}
                {status !== "" && paused === null && notLiveUntil === null && (
                  <span
                    className={`tx-dot tx-dot-${look.v}`}
                    aria-hidden="true"
                  >
                    <Svg name={look.icon} size={12} />
                  </span>
                )}
                <span role="status" aria-live="polite">
                  {status}
                </span>
              </p>
              {hydrated && away && rows.length > 0 && (
                <div className="jump-latest">
                  <button type="button" className="btn btn-sm" onClick={jump}>
                    {live ? "Jump to latest" : "Jump to the end"}
                  </button>
                </div>
              )}
            </div>
          </Naming.Provider>
        </ComputerAt.Provider>
      </SubagentsAt.Provider>
    </PicturesAt.Provider>
  );
}
