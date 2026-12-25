// How many of one repository's code reads are worked out at once for readers who aren't signed in.
//
// A repository has one engine, with a core or less, which its pushes, its fetches and everybody signed in
// share. Any number of visitors may read a public repository at the same moment, so they share a few places
// in it: a few of their reads are worked on at once, a few more wait their turn, and one past those is told
// to try again, before the Container hears of it. Nobody signed in is counted here or waits here, nor is a
// job, a push, a fetch or githost's own work.
//
// Reads that go through history or whole changes (a comparison, a commit, blame) have places apart from
// those that open a folder or a file, so that many of the first don't cost a visitor the second.
//
// In EngineDomain's memory: it holds every call to its repository's engine, so counting costs no call and
// no write. An answer that's kept (repo's code-cache.ts, code-front.ts) never comes this far.
import { HttpError } from "@githost/lib/http-error";
import { Admission } from "./reader-admission.ts";
import { VISITORS_BUSY_TYPE, type CodeAction } from "./engine.ts";

/** Places for one kind of read: worked on at once, and waiting. */
interface Places {
  readonly working: number;
  readonly waiting: number;
}
const CHANGES: Places = { working: 2, waiting: 16 };
const FILES: Places = { working: 4, waiting: 64 };

/** How long a visitor's read waits for a place. */
const WAIT_MS = 5_000;
/** What one that's turned away is told to wait, in seconds. */
const VISITORS_RETRY_S = 15;

/** The reads that open a folder or a file as it is at one commit, its latest commits (`log`) beside it. Any other goes through changes or history. */
const OF_FILES: ReadonlySet<string> = new Set<CodeAction>([
  "tree",
  "blob",
  "contents",
  "blobs",
  "object",
  "highlight",
  "markdown",
  "readme",
  "branches",
  "tags",
  "dirs",
  "prefix",
  "tree-commits",
  "log",
]);

/** Whether a read is part of opening a folder or a file: one of those, or a file's latest commit, which its page shows. */
const opensFile = (action: string, limit: unknown): boolean =>
  OF_FILES.has(action) || (action === "history" && limit === 1);

/** Where a pull request's threads are after a push: its page has seconds to answer in all, and shows them as outdated without it. */
const waitsNever = (action: string): boolean => action === "lines";

class Line {
  private readonly room: Admission;
  private readonly most: number;

  constructor(places: Places) {
    this.room = new Admission(places.working);
    this.most = places.waiting;
  }

  /** A place, to give back when the work is done; undefined when the line is full or the wait is over. */
  async enter(waitMs: number): Promise<(() => void) | undefined> {
    return await this.room.enter(
      1,
      this.room.queued() < this.most ? waitMs : 0,
    );
  }
}

/** How often the log says that visitors are turned away, at most. */
const SAYS_MS = 60_000;

/** The visitors turned away in one place (`where`), for the log: one line a minute at most, with how many since the last. */
class TurnedAway {
  private readonly where: string;
  private count = 0;
  private saidAt = -SAYS_MS;

  constructor(where: string) {
    this.where = where;
  }

  add(): void {
    this.count++;
  }

  /** Asked at every read, let in or not, so the last of a crowd are said by the next reader who comes. */
  say(repo: string, now: number): void {
    if (this.count === 0 || now - this.saidAt < SAYS_MS) return;
    console.info(
      `${this.where}: ${repo} has more visitors' reads than places: ${String(this.count)} turned away since the last such line`,
    );
    this.count = 0;
    this.saidAt = now;
  }
}

class VisitorLine {
  private readonly changes = new Line(CHANGES);
  private readonly files = new Line(FILES);
  private readonly turnedAway = new TurnedAway("engine");

  /**
   * `work` in its turn, its place held until it answers: a body it streams is written from what's been read
   * by then. `limit` is the read's own, how many commits. A 503 with Retry-After when there's no place for it.
   * `repo` is for the log.
   */
  async take(
    repo: string,
    action: string,
    limit: unknown,
    work: () => Promise<Response>,
    waitMs: number = WAIT_MS,
  ): Promise<Response> {
    const line = opensFile(action, limit) ? this.files : this.changes;
    const release = await line.enter(waitsNever(action) ? 0 : waitMs);
    if (release === undefined) this.turnedAway.add();
    this.turnedAway.say(repo, Date.now());
    if (release === undefined) throw visitorsBusy();
    try {
      return await work();
    } finally {
      release();
    }
  }
}

/** The refusal of a visitor's read there's no place for. */
function visitorsBusy(): HttpError {
  return new HttpError({
    status: 503,
    type: VISITORS_BUSY_TYPE,
    message:
      "Many people are reading this repository right now. Try again in a moment.",
    retryAfter: VISITORS_RETRY_S,
  });
}

export {
  CHANGES,
  FILES,
  SAYS_MS,
  TurnedAway,
  VISITORS_RETRY_S,
  VisitorLine,
  opensFile,
  visitorsBusy,
};
