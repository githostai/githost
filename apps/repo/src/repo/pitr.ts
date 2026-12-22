// What a point-in-time recovery answers and is told (pitr-ops.ts), apart from the code that does it, so a
// client in another Worker takes the types alone.
import type { Counters } from "@githost/lib/counters-sql";
import type { PitrAnswer } from "@githost/lib/pitr";
import type * as Forks from "../forks/forks.ts";
import type * as Repo from "./repo.ts";

/** What the repository was just before a recovery, which the recovered one can't know. */
interface Was {
  readonly visibility: Repo.Visibility;
  readonly epoch: number;
  readonly version: number;
  /** How far each of its counters had got (pitr-numbers.ts). */
  readonly counters: Counters;
  readonly forks: Forks.Known;
  readonly projects: ProjectsStanding;
}

/** The Projects a repository's issues and pull requests are in (project-items-ops.ts). */
interface ProjectsStanding {
  readonly projects: readonly number[];
  /** Those that add from it by themselves. */
  readonly autoAdds: readonly number[];
  /** There were more than are carried. */
  readonly cut: boolean;
}

/** What `POST /pitr` answers: the recovery that the next session starts with. */
interface Set extends PitrAnswer {
  readonly was: Was | null;
}

/** `POST /pitr/ended`, on the recovered repository. */
interface Ended {
  /** When the recovery was made, in ms: the same each time it's asked. */
  readonly at: number;
  /** Whose it is now, and by what name, as the directory says. */
  readonly ownerId: Repo.AccountId;
  readonly name: string;
  /** Null where its storage couldn't say. */
  readonly was: Was | null;
}

interface EndedAnswer {
  /** More people could read it at that moment than may now: it stays as narrow as it is now. */
  readonly keptNarrower: boolean;
}

export type { Ended, EndedAnswer, ProjectsStanding, Set, Was };
