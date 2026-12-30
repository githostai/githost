// Copying a GitHub repository's issues, pull requests and releases here (githost#605). `start` looks at the newest issue there, in the
// request, so whoever asked hears at once of a wrong name or token. Then one queued message reads a page
// and writes it, and queues itself for the next (github-import/step): five calls a step at
// most, however large the repository is.
//
// - **Numbers stay the same,** so it begins only where nothing has one. From then on whatever is opened
//   here is numbered after GitHub's newest, and its pull requests' numbers are kept for them.
// - **Quiet:** issues-copied.ts writes the rows, and records no event. The owner's lists and search are told
//   as it ends or stops (ReplicationOps.retell), which nobody is notified of. Only whoever began it hears that it
//   ended, in one line (tellEnded).
// - **A page is written with the place it leads to, in one transaction,** and only from the place it was read
//   at. So a step that dies, or runs twice, brings nothing twice and counts nothing twice.
// - **It answers to someone:** each step asks whether whoever began it may still (permissionToCopy). If
//   they mayn't, or it's another owner's now, it stops.
// - **A public repository needs no token.** GitHub is asked as githost's own app then, by auth (as-the-app.ts),
//   and all copies share what it's allowed.
// - **Their token** is sealed for this run, opened only to ask GitHub, and gone as the run ends or stops. To go
//   on takes it again.
//
// Interleaving: a step awaits the token's opening, can() and GitHub. Meanwhile somebody may stop it, start it
// again (another run) or open an issue here. Every write names the run and the place, and each number is
// looked at as it's written.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as IssuesCopied from "../issues/issues-copied.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MirrorSql from "../mirror/mirror-sql.ts";
import * as AccountNotice from "../notify/account-notice.ts";
import * as Notify from "../notify/notify.ts";
import * as PullsCopied from "../pulls/pulls-copied.ts";
import * as ReleasesCopied from "../releases/releases-copied.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { canStill, type Answer as CanAnswer } from "../repo/can.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { openSecret, sealSecret } from "../webhooks/webhooks-seal.ts";
import * as AsTheApp from "./as-the-app.ts";
import * as GithubCode from "./github-code.ts";
import * as GithubCodeOps from "./github-code-ops.ts";
import * as GithubCommits from "./github-commits.ts";
import * as GithubCommitsOps from "./github-commits-ops.ts";
import * as GithubFiles from "./github-files.ts";
import * as GithubFilesOps from "./github-files-ops.ts";
import type * as GithubImport from "./github-import.ts";
import { countsOf, listAfter, MAX_ELSEWHERE } from "./github-import.ts";
import * as GithubImportSql from "./github-import-sql.ts";
import type * as GithubLfsRead from "./github-lfs-read.ts";
import * as GithubRead from "./github-read.ts";
import * as GithubThreadsOps from "./github-threads-ops.ts";

const TOKEN_USE = "githost github import token v1";
/** GitHub's own trouble, this many pages in a row, stops it: the waits come to about four hours. */
const MAX_FAILED = 9;
/** As large as a copy may bring a repository's own database, which holds 10 GB at most: past it, it stops. */
const MAX_BYTES = 1 << 30;
const FIRST: GithubRead.List = "labels";
/** A token's most characters. GitHub's longest are under 300. */
const MAX_TOKEN = 1000;

/** What the token is sealed to: this repository, and this run alone. */
const holder = (repoId: number, run: string): string =>
  `r${String(repoId)}/${run}`;

/** How GitHub is asked: with somebody's token straight from here, on their own allowance, and without one as githost's app. */
const sendFor = (
  context: Repo.Context,
  token: string | null,
): GithubRead.Send =>
  token === null
    ? AsTheApp.sender(context.env, context.entity.ownerId)
    : (url, init) => fetch(url, init);

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

const WHY: Readonly<Record<GithubRead.Refusal, string>> = {
  token: "GitHub doesn't accept that token. It may have ended or been revoked.",
  // Said with a token and without: GitHub refuses some addresses that send none.
  forbidden:
    "GitHub refused to show githost that repository. Give a token that may read its contents, issues and pull requests.",
  "not-found":
    "GitHub shows no such repository. If it's private, the token has to be one that may read it.",
  gone: "That repository has its issues turned off on GitHub.",
  "too-large": "GitHub's newest issue is larger than githost reads at once.",
  unreadable:
    "GitHub gave an answer that githost couldn't read. If the repository was renamed there, use its new name.",
};

/** Our own JSON, written by add: read back as written. */
/** What puts its website online on GitHub's side. Not said where it's private there and anybody may read it here. */
function siteOf(
  context: Repo.Context,
  row: GithubImportSql.Row,
  byAdmin: boolean,
): GithubImport.Site | undefined {
  if (row.site === null) return undefined;
  const isPrivate =
    row.therePrivate === null ? undefined : row.therePrivate === 1;
  if (isPrivate !== false && context.entity.visibility === "public")
    return undefined;
  return {
    ...(JSON.parse(row.site) as GithubRead.Site),
    private: isPrivate,
    ...(byAdmin ? { mirrored: mirroredTo(context, row.repository) } : {}),
  };
}

/** Whether a mirror here pushes to `repository` on GitHub. */
function mirroredTo(context: Repo.Context, repository: string): boolean {
  const remote = MirrorSql.select(context.sql)?.remote;
  return (
    remote?.host === "github.com" &&
    remote.path.toLowerCase() === repository.toLowerCase()
  );
}

const elsewhereOf = (text: string): readonly GithubImport.Elsewhere[] =>
  JSON.parse(text) as readonly GithubImport.Elsewhere[];

function add<K extends string>(
  had: string,
  more: GithubImport.Counts<K>,
): string {
  const sum: Partial<Record<string, number>> = { ...countsOf<K>(had) };
  for (const [kind, n] of Object.entries<number | undefined>(more))
    if (n !== undefined && n > 0) sum[kind] = (sum[kind] ?? 0) + n;
  return JSON.stringify(sum);
}

/** Our own JSON, read back as written. Why the code was refused may name a file nobody here has seen, so it's not for everybody. */
function codeOf(
  text: string | null,
  whole: boolean,
): GithubImport.Code | undefined {
  if (text === null) return undefined;
  const code = JSON.parse(text) as GithubImport.Code;
  if (whole) return code;
  const { refused: _, ...rest } = code;
  return rest;
}

function standingOf(
  context: Repo.Context,
  row: GithubImportSql.Row,
  byAdmin = false,
  /** For somebody who may know all of it: an administrator, or whoever began it. */
  whole = byAdmin,
): GithubImport.Standing {
  // What's only on GitHub may say what a private project there has to everybody who may read this one.
  const mayTellThere =
    whole || context.entity.visibility !== "public" || row.therePrivate === 0;
  return {
    repository: row.repository,
    state: row.state,
    by: ActsSql.select(context.sql, row.act).accountId,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    list: row.list,
    waitUntil: row.waitUntil,
    stopped: row.stopped,
    came: countsOf(row.came),
    missed: countsOf(row.missed),
    pulls: row.pulls === 1,
    releases: row.releases === 1,
    reviewed: row.reviewed,
    site: siteOf(context, row, byAdmin),
    private:
      !whole || row.therePrivate === null ? undefined : row.therePrivate === 1,
    code: codeOf(row.code, whole),
    commits: GithubCommits.shownOf(row),
    // A path is the code's, which whoever may read the issues of a private repository may not read.
    files: GithubFiles.shownOf(
      row,
      whole || context.entity.visibility === "public",
    ),
    onlyThere:
      row.onlyThere === null || !mayTellThere
        ? undefined
        : (JSON.parse(row.onlyThere) as GithubImport.OnlyThere),
  };
}

/** How it stands, without the titles that `view` has. `byAdmin`: for whoever administers the repository. */
function standing(
  context: Repo.Context,
  byAdmin: boolean,
): GithubImport.Standing | null {
  const row = GithubImportSql.select(context.sql);
  return row === undefined ? null : standingOf(context, row, byAdmin);
}

/** How it stands, to `reader`: whoever began it is told all of it. Undefined: whoever asks may know all of it. */
function view(
  context: Repo.Context,
  reader?: number | null,
): GithubImport.View | null {
  const row = GithubImportSql.select(context.sql);
  return row === undefined
    ? null
    : {
        ...standingOf(
          context,
          row,
          false,
          reader === undefined ||
            (reader !== null &&
              reader === ActsSql.select(context.sql, row.act).accountId),
        ),
        elsewhere: elsewhereOf(row.elsewhere),
      };
}

/**
 * What `accountId` needs to have a copy made here, and to have it go on: to administer the repository. An agent that
 * made it for the purpose needs only to write there, since it may push the same code and open the same issues itself.
 */
const permissionToCopy = (
  { madeBy }: Pick<Repo.Val, "madeBy">,
  accountId: number | null,
): "members:admin" | "contents:write" =>
  madeBy !== null && madeBy === accountId ? "contents:write" : "members:admin";

/** The error for a GitHub that can't be asked just now, which says what helps: waiting, a token, or both. */
const waitType = ({
  limited,
  alone,
}: Extract<GithubRead.Page<never>, { readonly kind: "wait" }>):
  | "github-alone"
  | "github-down"
  | "github-limit" =>
  !limited ? "github-down" : alone === true ? "github-alone" : "github-limit";

/**
 * Whether nothing narrows what a caller may do here: a token with limits of its own, or a role held to some branches or
 * folders. A copy writes every branch, workflow files, issues, pull requests and releases, so it takes all of them.
 */
const isUnlimited = ({
  act,
  refs,
  paths,
}: Pick<CanAnswer, "act" | "refs" | "paths">): boolean =>
  act.credential.limited !== true && refs.length === 0 && !paths.limited;

/** What stands in the way of a copy here, as a refusal; the row to go on from, if one stopped. */
function mustBeFree(
  context: Repo.Context,
  asked: string,
  older: boolean,
): GithubImportSql.Row | undefined {
  const row = GithubImportSql.select(context.sql);
  if (row === undefined) {
    if (IssuesCopied.hasNumbers(context.sql))
      throw new HttpError({
        status: 409,
        type: "has-issues",
        message:
          "This repository already has issues, pull requests or milestones of its own, and they'd share numbers with GitHub's. Import into a repository that has none yet.",
      });
    return undefined;
  }
  if (row.state === "running")
    throw new HttpError({
      status: 409,
      type: "running",
      message: `An import from ${row.repository} is running here already.`,
    });
  const files = GithubFiles.keptOf(row);
  // One made before pull requests or releases came goes on for them, and one that files in Git LFS stayed out of for those.
  if (
    row.state === "done" &&
    row.pulls === 1 &&
    row.releases === 1 &&
    (files === undefined || !GithubFiles.canGoOn(files, older))
  )
    throw new HttpError({
      status: 409,
      type: "done",
      message: `This repository's issues, pull requests and releases were already copied from ${row.repository}. A copy is made once.`,
    });
  if (row.repository.toLowerCase() !== asked.toLowerCase())
    throw new HttpError({
      status: 409,
      type: "other-repository",
      message: `An import from ${row.repository} stopped halfway here, and can only go on from there.`,
    });
  return row;
}

/** "about 25 minutes", until `at`. */
function howLong(at: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  return minutes === 1 ? "a minute" : `about ${String(minutes)} minutes`;
}

/** The repository and the token somebody typed, or 422. */
function requestOf(body: {
  readonly repository: unknown;
  readonly token: unknown;
  readonly older?: unknown;
}): {
  readonly repository: GithubRead.Repository;
  readonly token: string | null;
  readonly older: boolean;
} {
  const repository =
    typeof body.repository === "string"
      ? GithubRead.repositoryOf(body.repository)
      : undefined;
  if (repository === undefined)
    return invalid("repository: owner/name on github.com");
  if (body.token !== undefined && typeof body.token !== "string")
    return invalid("token: a GitHub token, as text");
  const typed = body.token?.trim() ?? "";
  if (typed.length > MAX_TOKEN || !/^[\x21-\x7e]*$/.test(typed))
    return invalid("token: that isn't a GitHub token");
  if (body.older !== undefined && typeof body.older !== "boolean")
    return invalid("older: true or false");
  return {
    repository,
    token: typed === "" ? null : typed,
    older: body.older === true,
  };
}

/** Begin a copy, or have one that stopped go on. GitHub is asked once (as-the-app.ts: 2 calls at most). */
async function start(
  context: Repo.Context,
  act: Acts.Def,
  body: {
    readonly repository: unknown;
    readonly token: unknown;
    readonly older?: unknown;
  },
  send?: GithubRead.Send,
): Promise<GithubImport.View> {
  const { repository, token, older } = requestOf(body);
  const full = `${repository.owner}/${repository.name}`;
  mustBeFree(context, full, older);
  const asked = Date.now();
  const newest = await GithubRead.readPage(
    send ?? sendFor(context, token),
    "issues",
    GithubRead.newestPage(repository),
    token,
    asked,
  );
  if (newest.kind === "wait")
    throw new HttpError({
      status: 503,
      type: waitType(newest),
      message: newest.limited
        ? newest.alone === true
          ? "This githost isn't set up with a GitHub app, so GitHub counts what it asks together with others at the same internet address, and won't answer more of it just now. Give a GitHub token, which has an allowance of its own."
          : token === null
            ? `githost has asked GitHub for as much as it may just now. Try again in ${howLong(newest.at, asked)}, or give a GitHub token, which has an allowance of its own.`
            : `This token has used up what GitHub answers in an hour. Try again in ${howLong(newest.at, asked)}.`
        : "githost can't ask GitHub just now. Try again in a minute.",
    });
  const isComing = GithubCodeOps.brings(context);
  // A project whose issues are off on GitHub still has its code, its pull requests and its releases.
  if (newest.kind === "refused" && !(isComing && newest.why === "gone"))
    return invalid(`${full}: ${WHY[newest.why]}`);
  const run = crypto.randomUUID();
  const { entity, storage, sql } = context;
  const sealed =
    token === null
      ? null
      : await sealSecret(
          context.env.DATA_KEYS,
          holder(entity.repoId, run),
          token,
          TOKEN_USE,
        );
  return storage.transactionSync(() => {
    const now = Date.now();
    const before = mustBeFree(context, full, older);
    const [top] = newest.kind === "page" ? newest.items : [];
    if (before === undefined && top !== undefined)
      IssuesCopied.reserveThrough(sql, top.number, top.isPull, now);
    if (before?.state === "done")
      if (before.pulls !== 1) GithubImportSql.again(sql, FIRST);
      else if (before.releases !== 1) GithubImportSql.onToReleases(sql);
    GithubImportSql.putRun(
      sql,
      {
        run,
        repository: before?.repository ?? full,
        act: ActsSql.put(sql, act),
        ownerId: entity.ownerId,
        token: sealed,
      },
      FIRST,
      now,
    );
    GithubCodeOps.begin(context, run, isComing, now);
    GithubFilesOps.goOnWith(sql, run, older);
    GithubCode.queueStep(context.sql, run, now);
    AuditActs.byAct(sql, act, now, (repoId) => {
      AuditSql.entry(sql, {
        what: "github-import",
        who: null,
        on: { kind: "repository", id: repoId },
        before: null,
        after: { from: before?.repository ?? full },
      });
    });
    const made = view(context);
    if (made === null) throw new Error("the import's row is missing");
    return made;
  });
}

function end(
  context: Repo.Context,
  run: string,
  why: GithubImport.Stopped | null,
  /** What the page says of the code, where it's what stopped the copy. */
  how: Partial<GithubImport.Code> = {},
): void {
  const now = Date.now();
  const row = GithubImportSql.select(context.sql);
  if (!GithubImportSql.end(context.sql, run, why, now)) return;
  if (row !== undefined) {
    GithubCodeOps.drop(context, row, how, now);
    GithubCommitsOps.drop(context, row, now);
    GithubFilesOps.drop(context, row, now);
  }
  ReplicationOps.retell(context);
  if (why !== "asked") tellEnded(context, why, now);
}

/** Why it stopped, to end a notice's line; its page says it whole, and what to do. */
const BRIEFLY: Readonly<
  Record<Exclude<GithubImport.Stopped, "asked">, string>
> = {
  token: "GitHub stopped accepting the token",
  forbidden: "GitHub refused to show it",
  "not-found": "GitHub no longer shows it",
  gone: "its issues were turned off on GitHub",
  "too-large": "a page of it is larger than githost reads at once",
  unreadable: "GitHub gave an answer that githost couldn't read",
  trouble: "GitHub had trouble answering for several hours",
  access: "you no longer administer the repository here",
  full: "it takes all the room a copy may use",
  "code-too-large": "its code is larger than githost can open",
  "no-room": "there's no storage left for it",
  "too-long": "its code took longer to arrive than githost waits",
  "code-refused": "something in its code can't be taken here",
  "too-many-refs": "it has more branches and tags than githost takes",
};

/**
 * Whoever began it, or last had it go on, hears that it ended: they may have closed its page long ago. One line a
 * copy, which its latest end replaces. It leads to the page that says what came and what didn't. In end's transaction.
 */
function tellEnded(
  context: Repo.Context,
  why: Exclude<GithubImport.Stopped, "asked"> | null,
  now: number,
): void {
  const { sql, entity } = context;
  const row = GithubImportSql.select(sql);
  const by = row === undefined ? null : ActsSql.select(sql, row.act).accountId;
  if (row === undefined || by === null) return;
  const repoId = String(entity.repoId);
  const delivery = AccountNotice.delivery(
    {
      event: `github-import-ended:r${repoId}.${row.run}`,
      id: `github-import:r${repoId}`,
      title:
        why === null
          ? `The copy of ${row.repository} from GitHub is done. See what came, and what's only on GitHub`
          : `The copy of ${row.repository} from GitHub stopped partway: ${BRIEFLY[why]}`,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        visibility: entity.visibility,
      },
      url: `/repos/${repoId}/import`,
    },
    now,
  );
  ReplicationOps.inboxOutbox(context, entity, now).put(Notify.inboxDest(by), {
    type: "inbox/delivery",
    at: now,
    delivery,
  });
}

/** How it stands for `reader`, its code as far as the engine has it this moment. One call at most. */
async function viewNow(
  context: Repo.Context,
  reader: number | null = null,
): Promise<GithubImport.View | null> {
  const far = await GithubCodeOps.live(context);
  const made = view(context, reader);
  // It may have moved on while the engine answered.
  return far === undefined || made?.code?.state !== "coming"
    ? made
    : { ...made, code: { ...made.code, ...far } };
}

/** Someone stops it. What came stays, and it can go on later. One call at most: the engine told to stop. */
async function stop(context: Repo.Context): Promise<GithubImport.View> {
  const before = GithubImportSql.select(context.sql);
  const left = stopped(context);
  if (before?.state === "running")
    await GithubCodeOps.tellEngine(context, before);
  return left;
}

function stopped(context: Repo.Context): GithubImport.View {
  return context.storage.transactionSync(() => {
    const row = GithubImportSql.select(context.sql);
    if (row !== undefined) end(context, row.run, "asked");
    const left = view(context);
    if (left === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Nothing was imported here from GitHub",
      });
    return left;
  });
}

/** The labels a page's issues or pull requests carry, a row each. */
const labelsIn = (
  items: readonly GithubRead.Items[GithubRead.List][],
): number =>
  countOf(items, (item) =>
    "issue" in item
      ? item.issue.labels.length
      : "labels" in item
        ? item.labels.length
        : 0,
  );

type Tally = {
  readonly came: number;
  readonly missed: GithubImport.Counts<GithubImport.Missed>;
  /** Those of a page still open on GitHub that didn't come. */
  readonly elsewhere?: readonly GithubImport.Elsewhere[];
};

const countOf = <T>(items: readonly T[], n: (item: T) => number): number =>
  items.reduce((sum, item) => sum + n(item), 0);

function writeIssues(
  context: Repo.Context,
  issues: readonly GithubRead.Issue[],
  now: number,
): Tally {
  const known = new Map<string, number>();
  // This copy's, now or already: what didn't come of them is counted each time it's all read again.
  const copied: GithubRead.Issue[] = [];
  const pulls = PullsCopied.here(
    context.sql,
    issues.filter((i) => i.isPull).map((i) => i.number),
  );
  let came = 0;
  let taken = 0;
  for (const issue of issues) {
    if (issue.isPull) {
      // It came with the pull requests, or is one of those that didn't: its number is kept either way.
      IssuesCopied.reserveThrough(
        context.sql,
        issue.number,
        true,
        issue.createdAt,
      );
      PullsCopied.setCloser(context.sql, issue);
      continue;
    }
    const put = IssuesCopied.putIssue(context.sql, issue, known, now);
    if (put === "taken") {
      taken += 1;
      continue;
    }
    copied.push(issue);
    if (put === "came") came += 1;
  }
  return {
    came,
    missed: {
      taken,
      assignees: countOf(copied, (i) => i.assignees.length),
      // The list of pull requests doesn't say theirs.
      reactions: countOf(
        [...copied, ...issues.filter((i) => pulls.has(i.number))],
        (i) => i.reactions,
      ),
    },
  };
}

function writePulls(
  context: Repo.Context,
  pulls: readonly GithubRead.Pull[],
  now: number,
): Tally {
  const known = new Map<string, number>();
  const put = pulls.map((pull) => ({
    issue: pull.issue,
    base: pull.base.ref,
    went: PullsCopied.putPull(
      context.sql,
      context.entity.repoId,
      pull,
      known,
      now,
    ),
  }));
  // Listed under its base and checked for conflicts, as one opened here is.
  const access = { context, claims: undefined, iss: undefined };
  for (const { issue, went, base } of put)
    if (issue.state === "open" && (went === "came" || went === "moved"))
      MergeOps.opened(access, issue.number, base, now);
  const of = (went: PullsCopied.Put): GithubRead.Issue[] =>
    put.filter((p) => p.went === went).map((p) => p.issue);
  const moved = of("moved");
  const came = [...of("came"), ...moved];
  const elsewhere = of("elsewhere");
  return {
    came: came.length,
    missed: {
      "open-pull-requests": elsewhere.length,
      "other-commits": moved.length,
      taken: of("taken").length,
      assignees: countOf([...came, ...of("had")], (i) => i.assignees.length),
    },
    elsewhere: elsewhere.map(({ number, title }) => ({ number, title })),
  };
}

function writeLineComments(
  context: Repo.Context,
  comments: readonly GithubRead.LineComment[],
): Tally {
  const pulls = PullsCopied.here(
    context.sql,
    comments.map((c) => c.number),
  );
  const here = comments.filter((c) => pulls.has(c.number));
  return {
    came: here.filter((c) => PullsCopied.putLineComment(context.sql, c)).length,
    missed: {
      "pull-request-comments": comments.length - here.length,
      reactions: countOf(here, (c) => c.reactions),
    },
  };
}

function writeComments(
  context: Repo.Context,
  comments: readonly GithubRead.Comment[],
): Tally {
  const kinds = IssuesCopied.kindsOf(context.sql, [
    ...new Set(comments.map((c) => c.number)),
  ]);
  const of = (kind: "issue" | "pull" | undefined): GithubRead.Comment[] =>
    comments.filter((c) => kinds.get(c.number) === kind);
  const pulls = PullsCopied.here(
    context.sql,
    of("pull").map((c) => c.number),
  );
  const onPulls = of("pull").filter((c) => pulls.has(c.number));
  const here = [...of("issue"), ...onPulls];
  return {
    came: IssuesCopied.putComments(context.sql, here),
    missed: {
      "pull-request-comments": of("pull").length - onPulls.length,
      "no-issue": of(undefined).length,
      reactions: countOf(here, (c) => c.reactions),
    },
  };
}

function writeReleases(
  context: Repo.Context,
  releases: readonly GithubRead.Release[],
): Tally {
  const published = releases.filter((r) => r.publishedAt !== null);
  // Newest first there. Of two made at once, the one GitHub lists first is newer here too.
  const put = published.toReversed().map((release) => ({
    release,
    ...ReleasesCopied.putRelease(context.sql, context.entity.repoId, release),
  }));
  const copied = put.filter((p) => p.put !== "taken");
  return {
    came: put.filter((p) => p.put === "came").length,
    missed: {
      "draft-releases": releases.length - published.length,
      "release-files": countOf(copied, (p) => p.release.files),
      tags: copied.filter((p) => !p.tagged).length,
      taken: put.length - copied.length,
      reactions: countOf(copied, (p) => p.release.reactions),
    },
  };
}

/** Each list's page written. In the caller's transaction. */
const WRITE: {
  readonly [L in GithubRead.List]: (
    context: Repo.Context,
    items: readonly GithubRead.Items[L][],
    now: number,
    /** The pull request whose page it is; 0 for a page of the repository's. */
    pull: number,
  ) => Tally;
} = {
  labels: (context, labels, now) => {
    for (const label of labels) IssuesCopied.putLabel(context.sql, label, now);
    return { came: labels.length, missed: {} };
  },
  milestones: (context, milestones) => {
    const came = milestones.filter((m) =>
      IssuesCopied.putMilestone(context.sql, m),
    ).length;
    return { came, missed: { taken: milestones.length - came } };
  },
  issues: writeIssues,
  comments: writeComments,
  pulls: writePulls,
  "line-comments": writeLineComments,
  releases: writeReleases,
  reviews: (context, reviews, _now, pull) => ({
    came: reviews.filter((r) => PullsCopied.putReview(context.sql, pull, r))
      .length,
    missed: {},
  }),
};

/** What the repository there says it is, where this one says nothing yet. In the caller's transaction; the owner's lists hear as the copy ends. */
function describe(
  context: Repo.Context,
  about: GithubRead.About,
  now: Repo.Millis,
): void {
  const { entity, sql } = context;
  const edit = {
    ...((entity.description ?? "") === "" && about.description !== ""
      ? { description: about.description }
      : {}),
    ...((entity.homepage ?? "") === "" && about.homepage !== ""
      ? { homepage: about.homepage }
      : {}),
    ...(entity.topics.length === 0 && about.topics.length > 0
      ? { topics: about.topics }
      : {}),
  };
  if (Object.keys(edit).length > 0)
    context.entity = RepoSql.update(sql, entity, edit, now);
}

/**
 * What the project has on GitHub that no copy brings, as far as the first page of `list` finds out: whether it has
 * discussions and a wiki with labels, its protected branches with issues, and the wiki's pages with comments. One
 * call at most, on lists that ask nothing else beside their first page.
 */
async function findOnlyThere(
  list: GithubRead.List,
  asking: {
    readonly row: GithubImportSql.Row;
    readonly repository: GithubRead.Repository;
    readonly token: string | null;
    readonly send: GithubRead.Send;
    readonly probe: GithubRead.Send;
    readonly about: GithubRead.About | undefined;
  },
): Promise<GithubImport.OnlyThere | undefined> {
  const { row, repository, token, send, probe, about } = asking;
  if (list === "labels")
    return {
      discussions: about?.hasDiscussions,
      wiki: about?.hasWiki === true ? "unsure" : about?.hasWiki,
    };
  if (list === "issues")
    return {
      protectedBranches: await GithubRead.readProtected(
        send,
        repository,
        token,
        Date.now(),
      ),
    };
  const known =
    row.onlyThere === null
      ? undefined
      : (JSON.parse(row.onlyThere) as GithubImport.OnlyThere);
  // A private one's would take the token to github.com: it stays unsure.
  if (list !== "comments" || known?.wiki !== "unsure" || row.therePrivate !== 0)
    return undefined;
  return { wiki: await GithubRead.readWiki(probe, repository) };
}

/** One list's page, asked for and written with the place it leads to. */
async function page<L extends GithubRead.List>(
  context: Repo.Context,
  row: GithubImportSql.Row,
  list: L,
  token: string | null,
  send: GithubRead.Send,
  probe: GithubRead.Send,
): Promise<void> {
  const repository = GithubRead.repositoryOf(row.repository);
  if (repository === undefined) throw new Error("not a repository's name");
  const { sql, storage } = context;
  const reviewsAfter = (number: number): string | null => {
    const next = PullsCopied.nextAfter(sql, number);
    return next === undefined ? null : GithubRead.reviewsPage(repository, next);
  };
  const url =
    row.next ??
    (list === "reviews"
      ? // Read already, in a copy that went on for its releases alone.
        row.reviewed > 0
        ? null
        : reviewsAfter(0)
      : GithubRead.firstPage(repository, list));
  // Reviews are the last list, and there are none to read.
  if (url === null)
    return storage.transactionSync(() => {
      end(context, row.run, null);
    });
  const read = await GithubRead.readPage(send, list, url, token, Date.now());
  // Which is the latest isn't said in the list. Asked once they're all here.
  const latest =
    list === "releases" && read.kind === "page" && read.next === null
      ? await GithubRead.readLatest(send, repository, token, Date.now())
      : undefined;
  const got =
    latest?.kind === "wait"
      ? latest
      : read.kind === "refused" && read.why === "gone" && row.code !== null
        ? // Its issues are off there, and its milestones with them: the rest still comes.
          { kind: "page" as const, items: [], next: null, unread: 0 }
        : read;
  const about =
    list === "labels" && row.next === null && read.kind === "page"
      ? await GithubRead.readAbout(send, repository, token, Date.now())
      : undefined;
  // With the next list's first page, so that no step asks GitHub more than twice.
  const isFirst = row.next === null && read.kind === "page";
  const seesSite = list === "milestones" && isFirst;
  const site = seesSite
    ? await GithubRead.readSite(send, repository, token, Date.now())
    : undefined;
  // What a copy never brings, found out the same way: a question beside a list's first page.
  const onlyThere = isFirst
    ? await findOnlyThere(list, { row, repository, token, send, probe, about })
    : undefined;
  storage.transactionSync(() => {
    const now = Date.now();
    if (got.kind === "refused") return end(context, row.run, got.why);
    if (got.kind === "wait") {
      const failed = got.limited ? 0 : row.failed + 1;
      if (failed > MAX_FAILED) return end(context, row.run, "trouble");
      const until = got.limited ? got.at : now + 30_000 * 2 ** failed;
      if (GithubImportSql.wait(sql, row.run, until, failed))
        GithubCode.queueStep(context.sql, row.run, until);
      return;
    }
    // Looked at again: it may have been stopped, or gone on, while GitHub answered.
    const at = GithubImportSql.select(sql);
    if (
      at === undefined ||
      at.run !== row.run ||
      at.state !== "running" ||
      at.list !== row.list ||
      at.next !== row.next
    )
      return;
    countItems(got.items.length + labelsIn(got.items));
    const pull = GithubRead.reviewedAt(url);
    const { came, missed, elsewhere } = WRITE[list](
      context,
      got.items,
      now,
      pull,
    );
    if (about !== undefined) {
      describe(context, about, now);
      GithubImportSql.setPrivate(sql, about.private);
    }
    if (seesSite) GithubImportSql.setSite(sql, site);
    if (onlyThere !== undefined)
      GithubImportSql.addOnlyThere(sql, row.run, onlyThere);
    if (latest?.kind === "latest" && latest.tag !== undefined)
      ReleasesCopied.markLatest(sql, latest.tag);
    // A pull request's reviews are read; the next one's follow.
    const reviewed = list === "reviews" && got.next === null;
    const next = reviewed ? reviewsAfter(pull) : got.next;
    const after = listAfter(list, row.token !== null);
    GithubImportSql.advance(sql, row.run, row, {
      list: next === null ? (after ?? list) : list,
      next,
      came: add(at.came, { [list]: came }),
      missed: add(at.missed, { ...missed, unread: got.unread }),
      pulls: at.pulls === 1 || (list === "pulls" && next === null) ? 1 : 0,
      releases:
        at.releases === 1 || (list === "releases" && next === null) ? 1 : 0,
      reviewed: at.reviewed + (reviewed ? 1 : 0),
      elsewhere: JSON.stringify(
        [...elsewhereOf(at.elsewhere), ...(elsewhere ?? [])].slice(
          0,
          MAX_ELSEWHERE,
        ),
      ),
    });
    if (next === null && after === undefined) end(context, row.run, null);
    else GithubCode.queueStep(context.sql, row.run, now);
  });
}

/** Whether whoever began it may still have it go on. A Tenant that can't answer throws, and it's tried again. */
async function mayGoOn(
  access: Repo.ContextAccess,
  row: GithubImportSql.Row,
): Promise<boolean> {
  const { entity, sql } = access.context;
  if (entity.state !== "live" || entity.ownerId !== row.ownerId) return false;
  try {
    const act = ActsSql.select(sql, row.act);
    return isUnlimited(
      await canStill(access, act, permissionToCopy(entity, act.accountId), {
        arrives: true,
      }),
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    return false;
  }
}

const tokenOf = (
  context: Repo.Context,
  row: GithubImportSql.Row,
): Promise<string | null> =>
  row.token === null
    ? Promise.resolve(null)
    : openSecret(
        context.env.DATA_KEYS,
        holder(context.entity.repoId, row.run),
        row.token,
        TOKEN_USE,
      );

/** POST /github-import/door: whether the engine's fetch `jobId` may ask GitHub now (GithubCodeOps.door). One call. */
const door = (
  access: Repo.ContextAccess,
  jobId: string,
): Promise<GithubImport.Door> =>
  GithubCodeOps.door(access.context, jobId, {
    wants: (row) => GithubCodeOps.isComing(row) || GithubCommitsOps.isNext(row),
    mayGoOn: (row) => mayGoOn(access, row),
    tokenOf: (row) => tokenOf(access.context, row),
  });

/**
 * github-import/step: the code while it's coming (GithubCodeOps.step), then the next page: may they still, and GitHub,
 * asked twice (page). github-import/files: the next few files in Git LFS, which make more calls than a page.
 */
async function step(
  access: Repo.ContextAccess,
  message: GithubCode.StepMessage | GithubCode.FilesMessage,
  send?: GithubRead.Send,
  sendFiles: GithubLfsRead.Send = (url, init) => fetch(url, init),
): Promise<void> {
  const { context } = access;
  const row = GithubImportSql.select(context.sql);
  if (row === undefined || row.run !== message.run || row.state !== "running")
    return;
  if (GithubFilesOps.isNext(row) !== (message.type === "github-import/files")) {
    // Each has its own message, for the calls it makes.
    if (message.type === "github-import/step")
      GithubCode.queueFiles(context.sql, row.run, Date.now());
    return;
  }
  const stopFor = (
    why: GithubImport.Stopped,
    how?: Partial<GithubImport.Code>,
  ): void =>
    context.storage.transactionSync(() => {
      end(context, row.run, why, how);
    });
  if (context.sql.databaseSize > MAX_BYTES) return stopFor("full");
  if (!(await mayGoOn(access, row))) return stopFor("access");
  const token = await tokenOf(context, row);
  if (row.token !== null && token === null) return stopFor("token");
  if (message.type === "github-import/files") {
    const repository = GithubRead.repositoryOf(row.repository);
    if (repository === undefined) throw new Error("not a repository's name");
    return await GithubFilesOps.step(
      context,
      row,
      repository,
      token,
      sendFiles,
    );
  }
  if (GithubCodeOps.isComing(row)) {
    const over = await GithubCodeOps.step(access, row, {
      token,
      send: send ?? sendFor(context, token),
      isUnlimited,
    });
    if (over !== undefined) stopFor(over.why, over.code);
    return;
  }
  const over = GithubCommitsOps.isNext(row)
    ? await GithubCommitsOps.step(access, row)
    : row.list === "threads"
      ? await GithubThreadsOps.step(
          context,
          row,
          token,
          send ?? sendFor(context, token),
        )
      : undefined;
  if (over !== undefined) return stopFor(over);
  if (GithubCommitsOps.isNext(row) || row.list === "threads") return;
  await page(
    context,
    row,
    row.list,
    token,
    send ?? sendFor(context, token),
    send ?? ((url, init) => fetch(url, init)),
  );
}

export {
  door,
  isUnlimited,
  permissionToCopy,
  requestOf,
  standing,
  start,
  step,
  stop,
  view,
  viewNow,
  waitType,
  WHY,
};
