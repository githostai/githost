// The starts aspect's types: what a session's start reads from the repository it works toward, at
// the default branch's tip when it asks. A role's guide, devcontainer.json and the transcript setting
// in `.githost/config`. Nothing is kept: each is read from git when a start asks.
import type { ModelChoice } from "@githost/lib/agent-model";
import type { JobKit } from "../runner-queue/runner-queue.ts";

/** A file's front matter as githost reads it: top-level strings and lists. */
type Front = Readonly<Record<string, string | readonly string[]>>;

/** GET /starts/guide?role=: a role's guide, read at `commit` from `files`, in order. */
interface Guide {
  readonly role: string;
  readonly commit: string;
  readonly files: readonly string[];
  /** It was longer than the limit, and cut. */
  readonly cut: boolean;
  readonly text: string;
  /** What the program gives its agents beyond githost's own, read at the same commit; null for nothing. */
  readonly kit: JobKit | null;
  /** The `model` and `effort` the role's file names in its front matter; null where it names none. */
  readonly runsOn: ModelChoice;
}

/** GET /starts/transcripts: days kept, 0 for none, null for githost's default. */
interface Transcripts {
  /** Whether the agent asked for can read the repository now. False: nothing else is said of it. */
  readonly opens: boolean;
  readonly days: number | null;
  /** Why the config didn't parse (`line N: …`), so `days` says nothing; null when it did. */
  readonly error: string | null;
}

/** A role a start could name, and what its file gives whoever is started in it. */
interface RoleHere extends ModelChoice {
  readonly role: string;
  readonly path: string;
  /** Why a start in it would be refused; null when its file reads. */
  readonly wrong: string | null;
}

/** GET /starts/roles: the roles folder's files at `commit`; null before the first commit. */
interface Roles {
  readonly folder: string;
  readonly commit: string | null;
  readonly roles: readonly RoleHere[];
  /** There are more files than it lists. */
  readonly more: boolean;
}

/** POST /starts/pull: the pull request a program's start put its files in. */
interface PullMade {
  readonly number: number;
}

/** GET /starts/pull/:number: how it stands. `wrong`: why a start in the role would be refused, from what was merged. */
type PullStands =
  | { readonly state: "open" }
  | { readonly state: "closed"; readonly by: string | null }
  | {
      readonly state: "merged";
      readonly commit: string;
      readonly wrong: string | null;
    };

/** `GET /starts/wiki`: a wiki with pages, and what its packs come to, which is about what a clone brings. */
interface WikiThere {
  readonly bytes: number;
}

export type {
  Front,
  Guide,
  PullMade,
  PullStands,
  RoleHere,
  Roles,
  Transcripts,
  WikiThere,
};
