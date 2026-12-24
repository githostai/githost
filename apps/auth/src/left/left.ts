// The left aspect's types (githost#780): what a retired agent's own machine at githost couldn't save, kept at the
// agent's object until somebody deletes it or its time is up. The bytes are in the agent's saved folder, at the
// engine, one download for each row (crates/githostd/src/kept_zip.rs).
import * as Inbound from "@githost/lib/inbound";

/** How long a download stays once somebody who can open it was told. */
const KEEP_MS = 30 * 86_400_000;

/** How often the machine is asked for a download it couldn't make, a day apart. */
const MAX_TRIES = 7;

/** The rows one page reads: whether its reader may read each repository is a call. */
const SHOWN = 8;

interface LeftDownload {
  readonly name: string;
  readonly bytes: number;
  readonly files: number;
  /** What should be in it and isn't; null where its machine told of nothing. */
  readonly missing: LeftMissing | null;
}

type LeftMissing = NonNullable<Inbound.LeftDownload["missing"]>;

interface LeftVal {
  /** What a page and a request name it by. */
  readonly id: number;
  readonly folder: string;
  readonly runner: string;
  readonly repository: string | null;
  readonly why: string;
  readonly download: LeftDownload | null;
  readonly tries: number;
  /** Who could open it when its people were told; null until they were. */
  readonly openTo: readonly number[] | null;
  /** Its repository is in the account of the agent's own owner. */
  readonly ours: boolean;
  /** The one person it's passed on to, where nobody in `openTo` could; null for that, and for an organization's owners. */
  readonly passedTo: number | null;
  readonly openToLogin: string | null;
  readonly goesAt: number | null;
}

/** One as its reader sees it. */
interface LeftView {
  readonly id: number;
  readonly folder: string;
  /** Null for the files in no repository, for one with no repository here, and for one its reader can't read (`hidden`). */
  readonly repository: string | null;
  readonly hidden: boolean;
  /** Null where it would name what's hidden. */
  readonly why: string | null;
  readonly bytes: number | null;
  readonly files: number | null;
  /** What its download lacks, for whoever may download it: the names are the agent's files'. */
  readonly missing: LeftMissing | null;
  readonly goesAt: number | null;
  /** Whether its reader may download it, and delete it. */
  readonly may: boolean;
  /** Who can, by login, where its reader can't; null when githost hasn't found anyone yet. */
  readonly who: string | null;
}

interface LeftPage {
  readonly left: readonly LeftView[];
  /** The rows past SHOWN. */
  readonly more: number;
}

/** At a person's own object: what they have of each of these repositories (`reads`). */
interface LeftReadsBody {
  readonly repositories: readonly string[];
}

/** What a person has of a repository; `gone`: there's none of that name any more. */
type LeftHas = "reads" | "none" | "gone";

interface LeftReads {
  readonly login: string;
  /** In the order asked. */
  readonly reads: readonly LeftHas[];
}

/**
 * At the agent's organization: work of its isn't saved, and only the organization's owners can open it. `repository`
 * null: files in none.
 */
interface LeftNotice {
  readonly agent: string;
  readonly repository: string | null;
  readonly at: number;
}

const isLoose = (left: Pick<LeftVal, "folder">): boolean =>
  left.folder === Inbound.NO_REPOSITORY;

export type {
  LeftDownload as Download,
  LeftHas as Has,
  LeftMissing as Missing,
  LeftNotice as Notice,
  LeftPage as Page,
  LeftReads as Reads,
  LeftReadsBody as ReadsBody,
  LeftVal as Val,
  LeftView as View,
};
export { isLoose, KEEP_MS, MAX_TRIES, SHOWN };
