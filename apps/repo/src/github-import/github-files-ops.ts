// The files of a copy's project that GitHub keeps in Git LFS (githost#1193): photos, video and data, which the code only
// points to. They come right after the code, before what hangs on it, since the project doesn't work without them.
//
// - **Those the default branch shows today come by themselves.** The ones only an older commit or another branch uses can
//   be many times as large, and each download counts against the project's owner on GitHub, so they wait until somebody
//   asks for them. git-lfs does the same in a clone.
// - **No engine is needed.** Each is streamed from GitHub straight into storage, held to the size and the SHA-256 that its
//   pointer gives: R2 checks the second.
// - **A few a step** (FILES, STEP_BYTES), since the repository's other queued work waits while one runs. A large one has
//   a step to itself.
// - **One that doesn't come never holds up or stops the rest.** It's counted, with why, and the copy goes on. Going on with
//   the copy later asks again for those that could come then.
// - **They take room as they come,** held once GitHub has said where they are. One that doesn't fit is left, and smaller
//   ones still come.
//
// What keeps the person's token safe in it is in github-lfs-read.ts. Whoever began the copy is asked about again before
// each step (GithubImportOps.step).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { LfsTold } from "@githost/engine/contract";
import { countItems } from "@githost/lib/row-meter-part";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { letGo } from "../lfs/lfs-actor.ts";
import * as LfsBorrow from "../lfs/lfs-borrow.ts";
import { expectAll } from "../lfs/lfs-expect.ts";
import * as LfsSql from "../lfs/lfs-sql.ts";
import type * as Lfs from "../lfs/lfs.ts";
import { MAX_BYTES } from "../lfs/lfs.ts";
import type * as Repo from "../repo/repo.ts";
import * as GithubCode from "./github-code.ts";
import * as GithubFiles from "./github-files.ts";
import * as GithubFilesSql from "./github-files-sql.ts";
import * as GithubImportSql from "./github-import-sql.ts";
import type * as GithubImport from "./github-import.ts";
import * as GithubLfsRead from "./github-lfs-read.ts";
import type * as GithubRead from "./github-read.ts";

/** The most files a step brings, and how many of them at once: each is a call to GitHub and one to R2. */
const FILES = 12;
const TOGETHER = 3;
/** The bytes a step stops at, once it has a file. */
const STEP_BYTES = 250_000_000;
/** One that broke off this often is left: what had come of it may count against the owner there each time. */
const MAX_TRIES = 3;
/** GitHub's trouble, this many steps in a row, leaves the rest there; and so does being asked to wait this often. */
const MAX_FAILED = 4;
const MAX_WAITED = 30;
/** Until the next step, where none of this one's came. */
const PAUSE_MS = 60_000;

type Kept = GithubFiles.Kept;
type File = GithubFilesSql.File;

/** Whether they're what the copy does next: the code is here, and they aren't yet. */
const isNext = (row: GithubImportSql.Row): boolean =>
  GithubCode.codeOf(row)?.state === "here" &&
  GithubFiles.keptOf(row)?.state === "coming";

/** The code just landed, and its pointers name these: today's are to come. In the caller's transaction, before its step. */
function begin(context: Repo.Context, run: string, lfs: LfsTold | null): void {
  const { sql } = context;
  if (lfs === null || lfs.files === 0)
    return GithubImportSql.setFiles(sql, run, null);
  countItems(lfs.named.length);
  // As a push's are: what isn't here is missing, and says so to whoever clones.
  LfsBorrow.noteOwn(sql, lfs.named);
  const shown = lfs.today ?? { files: 0, bytes: 0, paths: [] };
  const first = Math.min(shown.files, lfs.named.length);
  GithubFilesSql.putAll(sql, lfs.named, first, shown.paths);
  const todayUnnamed = shown.files - first;
  const olderUnnamed = lfs.files - lfs.named.length - todayUnnamed;
  const kept: Kept = {
    state: first > 0 ? "coming" : shown.files > 0 ? "missing" : "here",
    today: { files: shown.files, bytes: shown.bytes, came: 0, cameBytes: 0 },
    older: {
      files: lfs.files - shown.files,
      bytes: lfs.bytes - shown.bytes,
      came: 0,
      cameBytes: 0,
      wanted: false,
    },
    left:
      todayUnnamed + olderUnnamed > 0
        ? { "too-many": { today: todayUnnamed, older: olderUnnamed } }
        : {},
    names: [],
    most: FILES,
    failed: 0,
    waited: 0,
    again: false,
    begun: [],
  };
  GithubImportSql.setFiles(sql, run, kept);
}

/** A copy that goes on asks again for those that could come now, and with `older` for those nobody had asked for. */
function goOnWith(sql: SqlStorage, run: string, older: boolean): void {
  const row = GithubImportSql.select(sql);
  const kept = row === undefined ? undefined : GithubFiles.keptOf(row);
  if (kept === undefined) return;
  const left = { ...kept.left };
  for (const why of GithubFiles.RETRIED) delete left[why];
  GithubImportSql.setFiles(sql, run, {
    ...kept,
    state: "coming",
    older: { ...kept.older, wanted: kept.older.wanted || older },
    left,
    names: [],
    most: FILES,
    failed: 0,
    waited: 0,
    again: true,
    begun: [],
  } satisfies Kept);
}

/** One more left for `why`, in what's told. */
function leftFor(
  left: GithubImport.Files["left"],
  why: GithubImport.FilesLeft,
  more: { readonly today: number; readonly older: number },
): GithubImport.Files["left"] {
  if (more.today + more.older === 0) return left;
  const had = left[why] ?? { today: 0, older: 0 };
  return {
    ...left,
    [why]: { today: had.today + more.today, older: had.older + more.older },
  };
}

/** `file` is left on GitHub for `why`, and what was held for it here goes. In the caller's transaction. */
function leave(
  context: Repo.Context,
  kept: Kept,
  file: File,
  why: GithubImport.FilesLeft,
  now: number,
): Kept {
  const { sql } = context;
  GithubFilesSql.leave(sql, file.oid, why);
  dropExpected(context, [file.oid], now);
  return {
    ...kept,
    left: leftFor(kept.left, why, {
      today: file.today ? 1 : 0,
      older: file.today ? 0 : 1,
    }),
  };
}

/** Room held for files that aren't coming, let go. In the caller's transaction. */
function dropExpected(
  context: Repo.Context,
  oids: readonly string[],
  now: number,
): void {
  const held = oids
    .map((oid) => LfsSql.select(context.sql, oid))
    .filter((f): f is Lfs.Val => f?.state === "expected");
  if (held.length > 0) letGo(context, held, now);
}

/** `file` is here. In the caller's transaction. */
function came(sql: SqlStorage, kept: Kept, file: File): Kept {
  GithubFilesSql.remove(sql, file.oid);
  const which = file.today ? "today" : "older";
  return {
    ...kept,
    [which]: {
      ...kept[which],
      came: kept[which].came + 1,
      cameBytes: kept[which].cameBytes + file.bytes,
    },
  };
}

/** What the copy's row says of them now; undefined once it was stopped, or went on with another run. */
function going(context: Repo.Context, run: string): Kept | undefined {
  const row = GithubImportSql.select(context.sql);
  return row?.run === run && row.state === "running" && isNext(row)
    ? GithubFiles.keptOf(row)
    : undefined;
}

/** `change` to what's kept, unless the copy was stopped or went on meanwhile; `then` is when the next step is, if there's one. */
function write(
  context: Repo.Context,
  run: string,
  change: (kept: Kept) => Kept,
  then?: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const kept = going(context, run);
    if (kept === undefined) return;
    const changed = change(kept);
    GithubImportSql.setFiles(sql, run, {
      ...changed,
      names: GithubFilesSql.names(sql),
      stepAt: then === undefined ? changed.stepAt : undefined,
    } satisfies Kept);
    if (then !== undefined) GithubCode.queueFiles(sql, run, then);
  });
}

/** All that are still to come, or those of at least `bytes`, are left for `why`. In write's transaction. */
function leaveRest(
  context: Repo.Context,
  kept: Kept,
  why: GithubImport.FilesLeft,
  bytes = 0,
): Kept {
  const rest = GithubFilesSql.leaveRest(
    context.sql,
    why,
    kept.older.wanted,
    bytes,
  );
  countItems(rest.today + rest.older);
  return { ...kept, left: leftFor(kept.left, why, rest) };
}

/** As many of `files` as one step brings: at least one, whatever its size. */
function stepOf(files: readonly File[]): readonly File[] {
  let bytes = 0;
  const past = files.findIndex((file, i) => {
    bytes += file.bytes;
    return i > 0 && bytes > STEP_BYTES;
  });
  return past === -1 ? files : files.slice(0, past);
}

/** `run` for each of `items`, a few at a time. */
async function fewAtOnce<T>(
  items: readonly T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  const waiting = [...items];
  await Promise.all(
    Array.from({ length: TOGETHER }, async () => {
      for (;;) {
        const item = waiting.shift();
        if (item === undefined) return;
        await run(item);
      }
    }),
  );
}

/** One file from `url` to storage. Whether it came: anything else is said by its kind alone, since `url` is a key to it. */
async function bring(
  context: Repo.Context,
  send: GithubLfsRead.Send,
  url: string,
  to: { readonly key: string; readonly oid: string; readonly bytes: number },
): Promise<boolean> {
  try {
    const body = await GithubLfsRead.readFile(send, url, to.bytes);
    if (body === undefined) return false;
    // It ends at the pointer's size, or the write fails; and R2 checks it against the file's own SHA-256.
    await context.env.packs.put(
      to.key,
      body.pipeThrough(new FixedLengthStream(to.bytes)),
      { sha256: to.oid },
    );
    return true;
  } catch {
    return false;
  }
}

/** The next few files: GitHub's word on where they are (1), room held for them (1), and each brought and stored (2). */
async function step(
  context: Repo.Context,
  row: GithubImportSql.Row,
  repository: GithubRead.Repository,
  token: string | null,
  send: GithubLfsRead.Send,
): Promise<void> {
  const { sql, entity } = context;
  const { run } = row;
  const kept = GithubFiles.keptOf(row);
  if (kept === undefined) return;
  if (kept.again) {
    write(context, run, (k) => {
      countItems(GithubFilesSql.askAgain(sql, GithubFiles.RETRIED));
      return { ...k, again: false };
    });
  }
  const files = stepOf(
    GithubFilesSql.next(sql, kept.older.wanted, Math.min(FILES, kept.most)),
  );
  countItems(files.length);
  if (files.length === 0) return ends(context, run);
  const spent = files.filter((f) => f.tries >= MAX_TRIES);
  if (spent.length > 0)
    // Its last try ended with its alarm, and nobody was left to say so.
    return write(
      context,
      run,
      (k) =>
        spent.reduce(
          (at, file) => leave(context, at, file, "trouble", Date.now()),
          k,
        ),
      Date.now(),
    );
  write(context, run, (k) => {
    // Named still where the last step ended with its alarm: this one may take others.
    dropExpected(context, k.begun, Date.now());
    return { ...k, begun: [], stepAt: Date.now() };
  });
  const batch = await GithubLfsRead.readBatch(
    send,
    repository,
    token,
    files,
    Date.now(),
  );
  if (batch.kind === "refused")
    return write(
      context,
      run,
      (k) => leaveRest(context, k, batch.why),
      Date.now(),
    );
  if (batch.kind === "wait") {
    const failed = batch.limited ? kept.failed : kept.failed + 1;
    const waited = batch.limited ? kept.waited + 1 : kept.waited;
    return failed >= MAX_FAILED || waited >= MAX_WAITED
      ? write(context, run, (k) => leaveRest(context, k, "trouble"), Date.now())
      : write(context, run, (k) => ({ ...k, failed, waited }), batch.at);
  }
  const there = new Map<string, string>();
  const elsewhere: { file: File; why: GithubImport.FilesLeft }[] = [];
  for (const file of files) {
    // Nothing brings back what an administrator removed here but somebody sending it (lfs-borrow.ts).
    const found =
      LfsSql.selectRemoved(sql, file.oid) === undefined
        ? (batch.files.get(file.oid) ?? { why: "gone" as const })
        : { why: "gone" as const };
    if ("at" in found) there.set(file.oid, found.at);
    else elsewhere.push({ file, why: found.why });
  }
  const asked = files.filter((f) => there.has(f.oid));
  const by = Acts.actorOf(ActsSql.select(sql, row.act)) ?? {
    accountId: entity.ownerId,
    ownerId: null,
  };
  const leaveThose = (k: Kept): Kept =>
    elsewhere.reduce(
      (at, { file, why }) => leave(context, at, file, why, Date.now()),
      k,
    );
  if (going(context, run) === undefined) return;
  const room = await expectAll(context, by, asked, MAX_BYTES, Date.now());
  if ("overLimit" in room) {
    const [smallest] = asked.toSorted((a, b) => a.bytes - b.bytes);
    return write(
      context,
      run,
      (k) => {
        const rest = leaveThose(k);
        // Not even the one: nor would any as large. Several may fit one by one.
        return asked.length === 1 && smallest !== undefined
          ? leaveRest(context, rest, "no-room", smallest.bytes)
          : { ...rest, most: Math.max(1, Math.floor(asked.length / 2)) };
      },
      Date.now(),
    );
  }
  const answers = new Map(room.files.map((f) => [f.oid, f]));
  // Stopped while room was being held: what's held goes, as `drop` would have had it.
  if (going(context, run) === undefined)
    return context.storage.transactionSync(() => {
      dropExpected(
        context,
        asked.map((f) => f.oid),
        Date.now(),
      );
    });
  const wanted = asked.filter((f) => answers.get(f.oid)?.is === "wanted");
  // Counted before they begin: one that ends with its alarm, or in a deploy, was downloaded too.
  write(context, run, (k) => {
    for (const { oid } of wanted) GithubFilesSql.begun(sql, oid);
    return { ...k, begun: wanted.map((f) => f.oid) };
  });
  const from = Date.now();
  let arrived = 0;
  let bytes = 0;
  await fewAtOnce(asked, async (file) => {
    const answer = answers.get(file.oid);
    const url = there.get(file.oid);
    if (answer?.is !== "wanted" || url === undefined) return;
    const isStored = await bring(context, send, url, {
      key: answer.key,
      oid: file.oid,
      bytes: file.bytes,
    });
    write(context, run, (k) => {
      if (isStored)
        LfsSql.markHere(
          sql,
          { oid: file.oid, key: answer.key, bytes: file.bytes },
          Date.now(),
        );
      // Somebody may have sent the same file here meanwhile.
      if (LfsSql.select(sql, file.oid)?.state === "here") {
        arrived += 1;
        bytes += file.bytes;
        return came(sql, k, file);
      }
      if (file.tries + 1 >= MAX_TRIES)
        return leave(context, k, file, "trouble", Date.now());
      // Its room goes until it's tried again, so that none is held for a file nobody is bringing.
      dropExpected(context, [file.oid], Date.now());
      return k;
    });
  });
  // How long the repository's other queued work waited, for how much: what FILES and STEP_BYTES are chosen by.
  console.log(
    JSON.stringify({
      githubFiles: arrived,
      of: asked.length,
      bytes,
      ms: Date.now() - from,
      repo: `r${String(entity.repoId)}`,
    }),
  );
  write(
    context,
    run,
    (k) => {
      let to = leaveThose(k);
      for (const file of asked) {
        const answer = answers.get(file.oid);
        if (answer?.is === "here") {
          arrived += 1;
          to = came(sql, to, file);
        } else if (answer?.is !== "wanted")
          to = leave(
            context,
            to,
            file,
            answer?.is === "too-large" ? "too-large" : "refused",
            Date.now(),
          );
      }
      return {
        ...to,
        begun: [],
        failed: 0,
        waited: 0,
        most: Math.min(FILES, Math.max(1, to.most * 2)),
      };
    },
    arrived + elsewhere.length > 0 ? Date.now() : Date.now() + PAUSE_MS,
  );
}

/** None is left to ask for: the copy goes on to what hangs on the code. */
function ends(context: Repo.Context, run: string): void {
  context.storage.transactionSync(() => {
    const kept = going(context, run);
    if (kept === undefined) return;
    const { sql } = context;
    const isWhole = Object.values(kept.left).every(
      (n) => n.today === 0 && (n.older === 0 || !kept.older.wanted),
    );
    GithubImportSql.setFiles(sql, run, {
      ...kept,
      state: isWhole ? "here" : "missing",
      stepAt: undefined,
    } satisfies Kept);
    GithubCode.queueStep(sql, run, Date.now());
  });
}

/** The copy ends while they come: the room held for those that were coming goes. In the caller's transaction. */
function drop(
  context: Repo.Context,
  row: GithubImportSql.Row,
  at: number,
): void {
  const kept = GithubFiles.keptOf(row);
  if (kept?.state !== "coming") return;
  countItems(kept.begun.length);
  dropExpected(context, kept.begun, at);
  GithubImportSql.setFiles(context.sql, row.run, {
    ...kept,
    stepAt: undefined,
    begun: [],
  } satisfies Kept);
}

export { begin, drop, FILES, goOnWith, isNext, step, STEP_BYTES };
