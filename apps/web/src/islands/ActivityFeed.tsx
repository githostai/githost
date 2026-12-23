// The activity feed: what agents and people did, newest first, one sheet. Every feed renders
// through it (Activity, a profile, Repositories); `live` makes it an island that long-polls
// GET /api/events?after=<cursor>&wait=25 (same origin, session cookie) and prepends what's new,
// without it the server renders it once and ships no script.
//
// A row reads like the Overview's "Agent activity": the mark in the gutter, the name and whom
// it acts for, what it did in a sentence, then what someone wrote (as words, at reading color) and
// the commit and session behind it. Bookkeeping (a pull request's own ref, a branch moved by a
// merge) folds into the act it belongs to (lib/feedrows.ts).
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { critter } from "../lib/critters";
import type { EventPage, GitEvent } from "../lib/api";
import {
  accountPath,
  agentNamed,
  commitPath,
  currentZone,
  dayHeading,
  dayOf,
  describeUpdate,
  isZero,
  issuePath,
  longDate,
  middleRef,
  moment,
  orgPath,
  pullPath,
  repoActivityPath,
  repoPath,
  short,
  timeOfDay,
} from "../lib/format";
import { shown } from "../lib/feed";
import {
  byDay,
  excerpt,
  feedRows,
  ownersIn,
  refWords,
  sessionOf,
} from "../lib/feedrows";

interface Props {
  initial: GitEvent[];
  cursor: string;
  /** A repository's own feed: rows don't name it. */
  repo?: string | undefined;
  /** An identity's own feed (its profile): rows don't repeat its name. */
  agent?: string | undefined;
  /** Poll `src` for new events, with the live line and Pause in the sheet's head. */
  live?: boolean | undefined;
  /** The page's own route to poll, for a live feed (Activity: /-/read/events; a profile: /-/read/activity/<login>). */
  src?: string | undefined;
  /** The feed's accessible name. */
  label?: string | undefined;
  /** What an empty feed says. */
  empty?: string | undefined;
  /** The zone the server wrote the page in, whose days its rows are under until the browser's own are known. */
  zone: string | undefined;
  /** Who's reading: whom their own agents act for goes unsaid (lib/format.ts agentNamed). */
  viewer?: { readonly name: string; readonly kind: string } | null | undefined;
}

type RefUpdate = Extract<GitEvent, { type: "ref.updated" }>;

const when = (at: number) => (
  // Rendered on the server in the reader's zone, perhaps a guessed one, and written again in the
  // browser's (lib/local-times.ts), so its title may differ at hydration: the browser's stands.
  <time
    dateTime={new Date(at).toISOString()}
    title={moment(at)}
    data-f="time"
    suppressHydrationWarning
  >
    {timeOfDay(at)}
  </time>
);
/** A phrase with its names in backticks (repo's bypassParts), each name set as code, as the pull request's page sets it. */
const Quoted = ({ text }: { text: string }) =>
  text.split("`").map((t, i) => (i % 2 === 1 ? <code key={i}>{t}</code> : t));
const Oid = ({ repo, oid }: { repo: string; oid: string }) => (
  <a className="mono fe-oid" href={commitPath(repo, oid)} title={oid}>
    {short(oid)}
  </a>
);

/** The identity's critter (lib/critters), as IdentityMark draws it: the same bytes on the server and here. */
function Mark({ name, kind }: { name: string; kind?: string | undefined }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const person = kind === "user";
  const c = critter(name, person, 24, `cr${id}`);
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

/** A ref as a chip, middle-shortened, full in its title; `href`: what else happened to it. */
const Chip = ({
  name,
  full,
  href,
}: {
  name: string;
  full: string;
  href?: string | undefined;
}) => {
  const words = <span className="ref-t">{middleRef(name)}</span>;
  return href === undefined ? (
    <span className="ref" title={full}>
      {words}
    </span>
  ) : (
    <a className="ref" title={full} href={href}>
      {words}
    </a>
  );
};

/**
 * An oid change: "at <new>", "was <old>", or "<old> → <new>". An id is null where the repository
 * took the commit back and the reader can't write there: the change says what's left of it, which
 * may be nothing.
 */
function Change({
  repo,
  old,
  now,
}: {
  repo: string;
  old: string | null;
  now: string | null;
}) {
  const how = describeUpdate(old, now);
  if (now === null || (old === null && isZero(now))) return null;
  if (old === null || how === "created")
    return (
      <span>
        at <Oid repo={repo} oid={now} />
      </span>
    );
  if (how === "deleted")
    return (
      <span>
        {"was "}
        <span className="mono" title={old}>
          {short(old)}
        </span>
      </span>
    );
  return (
    <span>
      <span className="mono" title={old}>
        {short(old)}
      </span>
      {" → "}
      <Oid repo={repo} oid={now} />
    </span>
  );
}

/** What a ref update did, as a verb and the ref. */
function refAct(e: RefUpdate, times?: number): React.ReactNode {
  const r = refWords(e.ref);
  const how = describeUpdate(e.old, e.new);
  const chip = (
    <Chip name={r.name} full={e.ref} href={repoActivityPath(e.repo, e.ref)} />
  );
  const n = times !== undefined && times !== 0 ? ` ${times} times` : "";
  const past =
    e.bypassed === true ? (
      <>
        , <strong>bypassing the branch&apos;s rule</strong>
      </>
    ) : null;
  if (r.kind === "pull")
    return (
      <>
        {how === "deleted" ? "removed the head of" : "moved the head of"}{" "}
        <a href={pullPath(e.repo, r.name)}>pull request #{r.name}</a>
        {n}
      </>
    );
  if (r.kind === "tag")
    return how === "deleted" ? (
      <>deleted tag {chip}</>
    ) : (e.reason as string) === "release" ? (
      <>released {chip}</>
    ) : how === "created" ? (
      <>tagged {chip}</>
    ) : (
      <>
        moved tag {chip}
        {n}
      </>
    );
  if (how === "created")
    return (
      <>
        created {r.kind === "branch" ? "branch " : ""}
        {chip}
        {past}
      </>
    );
  if (how === "deleted")
    return (
      <>
        deleted {r.kind === "branch" ? "branch " : ""}
        {chip}
      </>
    );
  if (e.reason === "merge")
    return (
      <>
        merged into {chip}
        {n}
      </>
    );
  // A kept tip put back (restore, or a bypasser's), and a push that rewrote history.
  if (e.reason === "restore" || e.reason === "bypass")
    return (
      <>
        restored {chip}
        {n}
      </>
    );
  if (e.forced === true)
    return (
      <>
        force-pushed to {chip}
        {n}
        {past}
      </>
    );
  return (
    <>
      pushed to {chip}
      {n}
      {past}
    </>
  );
}

const pr = (e: { repo: string; number: number }) => (
  <a href={pullPath(e.repo, e.number)}>pull request #{e.number}</a>
);

interface RowProps {
  e: GitEvent;
  run?: RefUpdate[] | undefined;
  at?: string | undefined;
  fresh: boolean;
  showWho: boolean;
  showRepo: boolean;
  owner?: string | undefined;
  viewer: { readonly name: string; readonly kind: string } | null;
}

function Row({
  e,
  run,
  at,
  fresh,
  showWho,
  showRepo,
  owner,
  viewer,
}: RowProps) {
  const named = agentNamed(
    e.agent,
    owner === "" ? undefined : owner,
    undefined,
    viewer,
  );
  // Words that run into an element are written as strings ({"opened "}): a formatter that wraps
  // the line keeps them one text node, so the server's markup stays as it was.
  const inRepo = showRepo ? (
    <>
      {" in "}
      <a href={repoPath(e.repo)}>{e.repo}</a>
    </>
  ) : null;
  let what: React.ReactNode;
  let quote: React.ReactNode = null;
  let meta: React.ReactNode[] = [];
  switch (e.type) {
    case "ref.updated": {
      const oldest = run !== undefined ? run.at(-1)! : e;
      what = (
        <>
          {refAct(e, run?.length)}
          {inRepo}
        </>
      );
      if (
        run !== undefined &&
        oldest.old !== null &&
        e.new !== null &&
        isZero(oldest.old) &&
        isZero(e.new)
      ) {
        // Made and gone again within the run (a merge queue's temporary branch): say both.
        meta.push(
          <span key="c">
            {oldest.new === null ? (
              "created"
            ) : (
              <>
                created at <Oid repo={e.repo} oid={oldest.new} />
              </>
            )}
            , then deleted
          </span>,
        );
      } else if (
        e.new !== null &&
        !(oldest.old === null && isZero(e.new)) &&
        (refWords(e.ref).kind !== "pull" || !isZero(e.new))
      )
        meta.push(
          <Change key="c" repo={e.repo} old={oldest.old} now={e.new} />,
        );
      if (e.title !== null)
        meta.unshift(
          <span key="t" className="fe-did">
            {e.title}
          </span>,
        );
      break;
    }
    case "pull_request": {
      if (e.action === "opened") {
        what = (
          <>
            {"opened "}
            <a className="fe-title" href={pullPath(e.repo, e.number)}>
              {e.title}
            </a>{" "}
            <span className="fe-num">#{e.number}</span>
            {inRepo}
          </>
        );
        const base = e.pull_request?.base?.ref;
        const hasBase = base !== undefined && base !== "";
        const hasAt = at !== undefined && at !== "";
        if (hasBase || hasAt)
          meta.push(
            <span key="t">
              {hasBase && (
                <>
                  into <Chip name={refWords(base).name} full={base} />
                </>
              )}
              {hasAt && (
                <>
                  {hasBase ? " " : ""}at <Oid repo={e.repo} oid={at} />
                </>
              )}
            </span>,
          );
      } else if (e.action === "synchronize") {
        what = (
          <>
            {e.revision !== undefined && e.revision !== 0
              ? `pushed revision ${e.revision} to`
              : "pushed to"}{" "}
            {pr(e)}
            {inRepo}
          </>
        );
        if (at !== undefined && at !== "")
          meta.push(
            <span key="a">
              at <Oid repo={e.repo} oid={at} />
            </span>,
          );
      } else if (e.action === "closed" && e.merged === true) {
        const base = e.pull_request?.base?.ref;
        // Its commits reached the base by a push: nobody merged it here.
        const pushed = e.merge_method === "push";
        what = (
          <>
            {pushed ? "pushed the commits of" : "merged"} {pr(e)}
            {base !== undefined && base !== "" && (
              <>
                {pushed ? " to " : " into "}
                <Chip name={refWords(base).name} full={base} />
              </>
            )}
            {inRepo}
            {e.bypassed !== undefined && (
              <>
                , <strong>bypassing the branch&apos;s rule</strong>:{" "}
                {e.bypassed.map((part, i) => (
                  <Fragment key={i}>
                    {i > 0 && ", "}
                    <Quoted text={part} />
                  </Fragment>
                ))}
              </>
            )}
          </>
        );
        if (e.merge_commit_sha !== undefined && e.merge_commit_sha !== "")
          meta.push(
            <span key="m">
              {pushed
                ? "at"
                : e.merge_method === "fast-forward"
                  ? "fast-forward to"
                  : `${e.merge_method ?? "merge"} as`}{" "}
              <Oid repo={e.repo} oid={e.merge_commit_sha} />
            </span>,
          );
      } else
        what = (
          <>
            {e.action} {pr(e)}
            {inRepo}
          </>
        );
      break;
    }
    case "pull_request_review":
      what = (
        <>
          {e.state === "APPROVED"
            ? "approved"
            : e.state === "CHANGES_REQUESTED"
              ? "requested changes on"
              : "reviewed"}{" "}
          {pr(e)}
          {inRepo}
        </>
      );
      if (e.body !== null && e.body !== "") quote = excerpt(e.body);
      break;
    case "pull_request_review_comment":
      what = (
        <>
          commented on {pr(e)}
          {inRepo}
        </>
      );
      if (e.body !== null && e.body !== "")
        quote = (
          <>
            {e.path !== null && e.path !== "" && (
              <span className="mono fe-path">
                {e.path}
                {e.line !== null && e.line !== 0 ? `:${e.line}` : ""}
              </span>
            )}
            {excerpt(e.body)}
          </>
        );
      break;
    case "issues":
      // Named by its title where the event carries it, so what it's about is read without opening it.
      what = (
        <>
          {`${e.action} `}
          {e.title === "" ? (
            <a href={issuePath(e.repo, e.number)}>issue #{e.number}</a>
          ) : (
            <>
              <a className="fe-title" href={issuePath(e.repo, e.number)}>
                {e.title}
              </a>{" "}
              <span className="fe-num">#{e.number}</span>
            </>
          )}
          {inRepo}
        </>
      );
      break;
    case "issue_comment":
      what = (
        <>
          {"commented on "}
          {e.pull ? (
            pr(e)
          ) : (
            <a href={issuePath(e.repo, e.number)}>issue #{e.number}</a>
          )}
          {inRepo}
        </>
      );
      if (e.body !== null && e.body !== "") quote = excerpt(e.body);
      break;
    default:
      what = <>did something{inRepo}</>;
  }
  const session = sessionOf(e);
  if (session !== undefined && session !== "") {
    let host = "";
    try {
      host = new URL(session).host.replace(/^www\./, "");
    } catch {
      /* not a URL: not shown */
    }
    if (host !== "")
      meta.push(
        <a
          key="s"
          className="fe-session"
          href={session}
          rel="nofollow noopener noreferrer external"
          title={session}
        >
          session <span aria-hidden="true">·</span>{" "}
          <span className="fe-host">{host}</span>
        </a>,
      );
  }
  return (
    <li
      className={fresh ? "fe fresh" : "fe"}
      data-who={showWho ? undefined : "self"}
    >
      {showWho && (
        <span className="fe-mark">
          <Mark name={e.agent} kind={e.kind} />
        </span>
      )}
      <div className="fe-main">
        <p className="fe-line">
          {/* First, so it floats to the end of the first line: one column to look down, on a phone too. */}
          <span className="fe-when">{when(e.at)}</span>{" "}
          {showWho && (
            <>
              {/* Named the same on every row (format.ts agentNamed): the page's reader decides, never the row. */}
              <a
                className="fe-name"
                href={accountPath(e.agent, e.kind)}
                title={named.shown !== e.agent ? e.agent : undefined}
              >
                {named.shown}
              </a>
              {e.kind === "agent" && <span className="sr-only"> (agent)</span>}
              {named.forWhom !== undefined && (
                <span className="fe-for">
                  {" for "}
                  <a href={orgPath(named.forWhom)}>{named.forWhom}</a>
                </span>
              )}{" "}
            </>
          )}
          {what}
        </p>
        {quote !== null && quote !== "" && <p className="fe-quote">{quote}</p>}
        {meta.length > 0 && <p className="fe-meta">{meta}</p>}
        {run !== undefined && (
          <details className="fe-run">
            <summary>
              Each of the {run.length} updates, the first at{" "}
              {when(run.at(-1)?.at ?? e.at)}
            </summary>
            <ol className="run-list">
              {run.map((u) => (
                <li key={key(u)}>
                  {u.title !== null && (
                    <span className="fe-did">{u.title}</span>
                  )}
                  <Change repo={u.repo} old={u.old} now={u.new} />
                  <span className="fe-when">{when(u.at)}</span>
                </li>
              ))}
            </ol>
          </details>
        )}
      </div>
    </li>
  );
}

const MAX = 200;
/** Failed polls in a row before the feed pauses (with backoff, about five minutes of trying). */
const MAX_FAILURES = 12;
/**
 * The least time between one answer and the next ask. Each ask comes out of what the viewer's open
 * pages may ask for by themselves (20,000 an hour, docs/api/rate-limits.md), and a busy program
 * answers a long poll at once, so asking again at once could spend that on one open page. At this gap
 * an open, visible feed costs at most 360 an hour, and its events still arrive within ten seconds.
 */
const MIN_GAP_MS = 10_000;

/** Wait `ms`, then until the page is visible: a feed in a background tab doesn't ask. */
async function gap(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), r()), {
      once: true,
    });
  });
  while (document.hidden && !signal.aborted)
    await new Promise<void>((r) => {
      const go = () => {
        document.removeEventListener("visibilitychange", go);
        r();
      };
      document.addEventListener("visibilitychange", go);
      signal.addEventListener("abort", go, { once: true });
    });
}
// Event ids are per repository; the feed merges repositories.
const key = (e: GitEvent) => `${e.repo}:${e.id}`;

export default function ActivityFeed({
  initial,
  cursor: start,
  repo,
  agent,
  live = false,
  src,
  label = "Events, newest first",
  empty = "No activity yet.",
  zone: written,
  viewer,
}: Props) {
  const [events, setEvents] = useState<GitEvent[]>(() =>
    [...initial].reverse().filter(shown),
  );
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState<"live" | "paused" | "retrying">("live");
  const [announce, setAnnounce] = useState("");
  const cursor = useRef(start);
  const [, tick] = useState(0);

  // The server's zone until the browser's own is known, so both draw the same days first.
  const [zone, setZone] = useState(written);
  useEffect(() => setZone(currentZone()), []);

  // Drawn again once a minute: "Today" ends at midnight.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, [live]);

  useEffect(() => {
    if (!live || src === undefined) return;
    if (paused) {
      setStatus("paused");
      return;
    }
    const ctl = new AbortController();
    // Read through a call: the abort lands while the loop awaits, which narrowing can't see.
    const stopped = () => ctl.signal.aborted;
    let delay = 1000;
    // Failures in a row: past MAX_FAILURES the feed pauses and says so, rather than retry forever.
    let failures = 0;
    void (async () => {
      while (!stopped()) {
        const q = new URLSearchParams({ wait: "25" });
        if (cursor.current !== "") q.set("after", cursor.current);
        try {
          const res = await fetch(`${src}?${q}`, {
            signal: ctl.signal,
            credentials: "same-origin",
            headers: { accept: "application/json" },
          });
          if (res.status === 401) {
            window.location.href = `/signin?next=${encodeURIComponent(location.pathname)}`;
            return;
          }
          // No such account (any more): nothing will come, so stop asking.
          if (res.status === 404) {
            setPaused(true);
            return;
          }
          if (res.status === 410) {
            // The cursor is from another feed, or past the 90-day window: resume from the head it names.
            const gone = (await res.json().catch(() => null)) as {
              cursor?: string | undefined;
            } | null;
            // A head that's refused again counts as a failure, so even that can't loop unbounded.
            if (
              gone?.cursor !== undefined &&
              gone.cursor !== "" &&
              gone.cursor !== cursor.current
            ) {
              cursor.current = gone.cursor;
              continue;
            }
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const page = (await res.json()) as EventPage;
          cursor.current = page.cursor !== "" ? page.cursor : cursor.current;
          setStatus("live");
          delay = 1000;
          failures = 0;
          // Labels, assignments and the like arrive too (same types): the feed leaves them out.
          const added = [...page.events].reverse().filter(shown);
          if (added.length > 0) {
            setEvents((prev) => [...added, ...prev].slice(0, MAX));
            setFresh(new Set(added.map(key)));
            setAnnounce(
              `${added.length} new ${added.length === 1 ? "event" : "events"}`,
            );
          }
          await gap(MIN_GAP_MS, ctl.signal);
        } catch {
          if (stopped()) return;
          failures++;
          if (failures > MAX_FAILURES) {
            setPaused(true);
            setAnnounce(
              "Updates paused: the feed isn't answering. Resume to try again.",
            );
            return;
          }
          setStatus("retrying");
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 30_000);
        }
      }
    })();
    return () => ctl.abort();
  }, [live, paused, src]);

  const owners = ownersIn(events);
  const showWho = agent === undefined || agent === "";
  const showRepo = repo === undefined || repo === "";
  const dayIn = (at: number) => dayOf(at, zone);
  return (
    <div className="feed">
      {live && (
        <div className="feed-head">
          <span className="feed-status">
            <span className={`dot ${status}`} aria-hidden="true" />
            {status === "live"
              ? "Live: new events appear at the top"
              : status === "paused"
                ? "Paused"
                : "Connection lost, retrying…"}
          </span>
          <button
            type="button"
            className="btn btn-sm btn-invisible"
            aria-pressed={paused}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? "Resume updates" : "Pause updates"}
          </button>
        </div>
      )}
      {live && (
        <p className="sr-only" role="status" aria-live="polite">
          {announce}
        </p>
      )}
      {events.length === 0 ? (
        <p className="feed-empty">{empty}</p>
      ) : (
        byDay(feedRows(events, dayIn), dayIn).map(({ day, at, rows }) => (
          // Its heading finds it. A named section would be a landmark a day, and the same one in each feed on a page.
          <div key={day} className="fe-day">
            <h3 className="fe-day-h">
              <time
                dateTime={new Date(at).toISOString()}
                title={longDate(at)}
                data-f="day"
                suppressHydrationWarning
              >
                {dayHeading(at)}
              </time>
            </h3>
            <ol className="feed-list" aria-label={label}>
              {rows.map((r) =>
                "one" in r ? (
                  <Row
                    key={key(r.one)}
                    e={r.one}
                    at={r.at}
                    fresh={fresh.has(key(r.one))}
                    showWho={showWho}
                    showRepo={showRepo}
                    owner={owners.get(r.one.agent)}
                    viewer={viewer ?? null}
                  />
                ) : (
                  <Row
                    key={key(r.run.at(-1)!)}
                    e={r.run[0]!}
                    run={r.run}
                    fresh={r.run.some((e) => fresh.has(key(e)))}
                    showWho={showWho}
                    showRepo={showRepo}
                    owner={owners.get(r.run[0]!.agent)}
                    viewer={viewer ?? null}
                  />
                ),
              )}
            </ol>
          </div>
        ))
      )}
    </div>
  );
}
