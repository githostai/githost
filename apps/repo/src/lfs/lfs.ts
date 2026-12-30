// The lfs aspect (githost/githost#601): the contents of files kept in Git LFS. Git holds a pointer to each
// (@githost/lib/lfs); the contents live in R2 at `lfs/r<repoId>/<random id>/<n>`, a row naming each by
// its SHA-256. git-lfs asks for a batch of them, and is answered with an address to send each to, or
// read it from: signed for R2 itself where this instance can sign one, else githost's own.
//
// A signed address isn't a stored file: a row is `expected` until R2 is seen to hold the file, and only
// one that's `here` is ever read, or taken as sent already.
import type { Refused } from "../packs/packs.ts";
import type * as Forks from "../forks/forks.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_BATCH, MAX_NAMED, MAX_LENT } from "./lfs-routes.ts";

type LfsState = "expected" | "here";

/** Whose a file is, for the storage it counts in: only its `own` count here (0002-forks.sql). */
type LfsStanding = "own" | "above" | "pull";

interface LfsVal {
  readonly oid: string;
  readonly bytes: number;
  readonly state: LfsState;
  readonly key: string;
  readonly uploader: Repo.Actor;
  readonly at: number;
  readonly standing: LfsStanding;
}

/** One file git-lfs names in a batch. */
interface LfsAsked {
  readonly oid: string;
  readonly bytes: number;
}

interface LfsBatch {
  readonly operation: "upload" | "download";
  readonly files: readonly LfsAsked[];
  /** The ref being pushed, as git-lfs names it: what a pull request's maintainer is let push to. */
  readonly ref?: string | undefined;
}

/** The files a push's pointers name that aren't here. */
interface LfsMissing {
  readonly files: number;
  readonly bytes: number;
  /** There are others past the most that are counted. */
  readonly more: boolean;
}

/** What a batch says of one file. */
type LfsAnswer = LfsAsked &
  (
    | { readonly is: "here"; readonly key: string }
    /** To be sent to `key`. `removed`: when an administrator removed it, if one did. */
    | {
        readonly is: "wanted";
        readonly key: string;
        readonly removed?: number | undefined;
      }
    /**
     * `removed`: when an administrator removed it, if one did. `coming`: a copy from GitHub that's running is to
     * bring it.
     */
    | {
        readonly is: "missing";
        readonly removed?: number | undefined;
        readonly coming?: true | undefined;
      }
    /** Over the most one file may be here (LfsBatched.most). */
    | { readonly is: "too-large" }
    /** Here with another size, `held`: the pointer that names this one is wrong. */
    | { readonly is: "other-size"; readonly held: number }
  );

/** Where the default branch uses a file, asked before the file is removed for good (lfs-use.ts). */
interface LfsUse {
  /** The branch's name; undefined in a repository with no commits. */
  readonly branch: string | undefined;
  /** How many of its files this one is; undefined when githost couldn't tell. */
  readonly files: number | undefined;
  /** The first of their paths. */
  readonly paths: readonly string[];
}

/** When an administrator removed a file, and who. */
interface LfsRemoved {
  readonly at: Repo.Millis;
  readonly by: Repo.Actor;
}

/** `GET /lfs/files/:oid`: how one file stands, for somebody who may write. */
type LfsStand =
  | { readonly here: true; readonly use: LfsUse }
  | { readonly here: false; readonly removed: LfsRemoved | undefined };

/** A place in the order a repository's files came in: after the file `oid`, which came at `at`. */
interface LfsSince {
  readonly at: Repo.Millis;
  readonly oid: string;
}

/**
 * POST /lfs/lent, asked of one repository in a fork network by another, `borrower`: either the files it
 * names, or everything that came after `since`.
 */
interface LfsLoan {
  readonly networkId: number;
  readonly borrower: Forks.Borrower;
  readonly ask:
    | { readonly named: readonly string[] }
    | { readonly since: LfsSince };
}

/** A file that's here, for another repository in the network to borrow. */
type LfsLent = Pick<LfsVal, "oid" | "bytes" | "key" | "uploader" | "at">;

type LfsBatched =
  | { readonly files: readonly LfsAnswer[]; readonly most: number }
  /** The owner's storage has no room for what's new: nothing of the batch is expected. */
  | { readonly overLimit: string };

/** POST /lfs/verify: git-lfs says it sent a file. */
interface LfsVerify extends LfsAsked {
  readonly ref?: string | undefined;
}

type LfsVerified =
  | { readonly here: true }
  /** R2 doesn't hold it, or holds something else. */
  | { readonly here: false; readonly message: string };

/** POST /lfs/read and /lfs/write: a file whose bytes pass through githost. */
interface LfsThrough {
  readonly oid: string;
  readonly ref?: string | undefined;
}

/** Where such a file is, or goes. */
interface LfsPlace {
  readonly key: string;
  readonly bytes: number;
}

/** Where a client sends a file, or reads it from: an address in R2 with what to send along, or githost's own. */
type LfsAddress =
  | {
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly seconds: number;
    }
  | "through";

/** What RepoService tells git-lfs of one file. */
type LfsTold = LfsAsked &
  (
    | { readonly is: "here"; readonly from: LfsAddress }
    | {
        readonly is: "wanted";
        readonly to: LfsAddress;
        readonly removed?: number | undefined;
      }
    | {
        readonly is: "missing";
        readonly removed?: number | undefined;
        readonly coming?: true | undefined;
      }
    | { readonly is: "too-large" }
    | { readonly is: "other-size"; readonly held: number }
  );

type LfsBatchTold =
  | { readonly files: readonly LfsTold[]; readonly most: number }
  | { readonly overLimit: string }
  | Refused;

/** The most one file may be, sent straight to R2: what R2 takes in one request, rounded down. */
const MAX_BYTES = 5_000_000_000;
/** The most one may be where it passes through githost: what Cloudflare takes in one request's body. */
const MAX_THROUGH_BYTES = 100_000_000;

/** How long an address to send a file to works, in seconds: git-lfs asks again once it has run out. */
const UPLOAD_SECONDS = 3600;
/**
 * How long an address to read a file from works, in seconds. Whoever holds it can read the file from
 * it, as often as they like, so it's short.
 */
const DOWNLOAD_SECONDS = 15 * 60;

/**
 * How long after its upload was last signed a file is still waited for: a day, which an upload begun
 * as its address ran out has ended by.
 */
const EXPECTED_MS = 24 * 3600_000;

/** What every key of one repository's own files begins with. */
const ownPrefix = (repoId: number): string => "lfs/r" + String(repoId) + "/";

/** The part of a key its batch's files share: R2 lists them together. */
const batchPrefix = (key: string): string =>
  key.slice(0, key.lastIndexOf("/") + 1);

export type {
  LfsAddress as Address,
  LfsAnswer as Answer,
  LfsAsked as Asked,
  LfsBatch as Batch,
  LfsBatchTold as BatchTold,
  LfsBatched as Batched,
  LfsLent as Lent,
  LfsLoan as Loan,
  LfsMissing as Missing,
  LfsPlace as Place,
  LfsRemoved as Removed,
  LfsSince as Since,
  LfsStand as Stand,
  LfsStanding as Standing,
  LfsState as State,
  LfsThrough as Through,
  LfsTold as Told,
  LfsUse as Use,
  LfsVal as Val,
  LfsVerified as Verified,
  LfsVerify as Verify,
};
export {
  DOWNLOAD_SECONDS,
  EXPECTED_MS,
  MAX_BATCH,
  MAX_BYTES,
  MAX_LENT,
  MAX_NAMED,
  MAX_THROUGH_BYTES,
  UPLOAD_SECONDS,
  batchPrefix,
  ownPrefix,
};
