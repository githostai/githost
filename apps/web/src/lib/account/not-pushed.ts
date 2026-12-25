// What an agent changed and hasn't pushed, in one sentence (githost#666): how many files, never lines,
// and as of when. Its runner reports the list (GET /api/v3/users/:agent/sessions/:id/changes); the words
// change with where those files are now. The sentence comes as parts, so a page writes the moment
// as a <Time> and the saved branch as code, and a script can write the same words.

import { refusedForKey } from "./left-work.ts";

/** Where the files it didn't push are now. */
type NotPushedWhere =
  /** On its computer, which is running or asleep. */
  | { readonly kind: "computer" }
  /** It ended, and githost kept them on a branch of their own (`refs/archive/ended/...`). */
  | {
      readonly kind: "saved";
      readonly ref: string;
      /**
       * How many files and folders weren't, as one too large or one that couldn't be read. Never taken from `files`,
       * which may not have counted them. KeptWork.astro says which they are, and what became of them.
       */
      readonly leftOut: number;
    }
  /** It ended, and none of them could be saved for what they are, as one too large. */
  | { readonly kind: "left-out" }
  /** It ended and keeping them was refused, so they're only on that computer: one of githost's own goes (`githosts`). */
  | {
      readonly kind: "only-there";
      readonly githosts: boolean;
      /** githost's own machine keeps its folder for when it starts there again. */
      readonly waits: boolean;
      /** Refused for something in them that looks like a key or a secret. */
      readonly keyed: boolean;
    }
  /** It ended asleep on githost's own machine, whose folder is kept for when it starts there again (githost#1042). */
  | { readonly kind: "folder" }
  /** Its computer never came back to say. */
  | { readonly kind: "gone" };

interface NotPushedFacts {
  /** How many files aren't pushed, across its clones. */
  readonly files: number;
  /** Some may be as they were (too much to compare): `files` is then the most it can be. */
  readonly unsure: boolean;
  /** When this was so: null for now. Where it ended, when it ended. */
  readonly at: number | null;
  readonly where: NotPushedWhere;
}

/** Text, a moment to write as a <Time>, or a branch to write as code. */
type NotPushedPart =
  | string
  | { readonly at: number }
  | { readonly ref: string };

/** One clone as its runner reports it, with only what the sentence and the list need. */
interface ClonePushed {
  readonly path: string;
  readonly total: number;
  readonly unsure: boolean;
  readonly files: readonly { readonly path: string }[];
}

/** Every clone's files as one count and one list, each name from the agent's folder. */
function notPushedOf(clones: readonly ClonePushed[]): {
  files: number;
  unsure: boolean;
  names: string[];
  /** Fewer names than files: the runner cut its list. */
  cut: boolean;
} {
  const files = clones.reduce((n, c) => n + c.total, 0);
  const names = clones.flatMap((c) =>
    c.files.map((f) => (c.path === "" ? f.path : `${c.path}/${f.path}`)),
  );
  return {
    files,
    unsure: clones.some((c) => c.unsure),
    names,
    cut: names.length < files,
  };
}

/**
 * Where a session's unpushed files are: on its computer while it's live, or with nothing said of what was
 * kept; once it ended, on the one branch githost kept them on, or only there where keeping any was
 * refused. Null where there's nothing to add to the list of what was kept: it was all pushed, or it's on
 * more than one branch, each named there. `githosts`: it ran on githost's own machine. `waits`: that machine's
 * folder is kept for the agent to go on in, so with nothing said of what was kept, they're there.
 */
function notPushedWhere(
  live: boolean,
  kept:
    | readonly {
        readonly ref: string | null;
        readonly result: "nothing" | "skipped" | "failed" | null;
        readonly leftOut: number;
        readonly notes: readonly string[];
      }[]
    | null,
  githosts = false,
  waits = false,
): NotPushedWhere | null {
  if (!live && kept === null && githosts && waits) return { kind: "folder" };
  if (live || kept === null || kept.length === 0) return { kind: "computer" };
  const leftOut = kept.reduce((n, k) => n + k.leftOut, 0);
  if (kept.every((k) => k.result === "nothing"))
    return leftOut === 0 ? null : { kind: "left-out" };
  if (kept.some((k) => k.result === "failed" || k.result === "skipped"))
    return {
      kind: "only-there",
      githosts,
      waits,
      keyed: kept.some(refusedForKey),
    };
  const refs = [
    ...new Set(
      kept.flatMap((k) => (k.result === null && k.ref !== null ? [k.ref] : [])),
    ),
  ];
  const [ref] = refs;
  if (ref === undefined) return { kind: "computer" };
  return refs.length === 1 ? { kind: "saved", ref, leftOut } : null;
}

const counted = (n: number, unsure: boolean): string =>
  `${unsure ? "up to " : ""}${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"}`;

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The sentence, as parts. */
function notPushedWords(f: NotPushedFacts): NotPushedPart[] {
  const n = counted(f.files, f.unsure);
  const none = f.files === 0;
  if (f.where.kind === "computer" || f.where.kind === "gone") {
    const gone = f.where.kind === "gone";
    if (f.at === null)
      return [
        none
          ? "Everything it changed is pushed."
          : `${capital(n)} on its computer ${f.files === 1 && !f.unsure ? "isn't" : "aren't"} pushed.`,
      ];
    const tail = gone ? ", and its computer hasn't come back since." : ".";
    return [
      "As of ",
      { at: f.at },
      none
        ? `, everything it changed was pushed${tail}`
        : `, ${n} on its computer ${f.files === 1 && !f.unsure ? "wasn't" : "weren't"} pushed${tail}`,
    ];
  }
  const when: NotPushedPart[] =
    f.at === null
      ? ["When it ended, "]
      : ["When it ended ", { at: f.at }, ", "];
  if (none) return [...when, "everything it changed was pushed."];
  if (f.where.kind === "folder") {
    const one = f.files === 1 && !f.unsure;
    const was = `${n} ${one ? "wasn't" : "weren't"} pushed. ${one ? "It's" : "They're"} still in its folder on githost's own machine, for when it starts there again. If it's retired, ${one ? "that's" : "they're"} saved to githost.`;
    return f.at === null
      ? [capital(was)]
      : ["As of ", { at: f.at }, `, ${was}`];
  }
  const was = `${n} ${f.files === 1 && !f.unsure ? "wasn't" : "weren't"} pushed`;
  if (f.where.kind === "left-out")
    return [...when, `${was}, and couldn't be saved.`];
  if (f.where.kind === "saved")
    return [
      ...when,
      `${was}. githost kept ${f.where.leftOut > 0 ? "what it could" : f.files === 1 && !f.unsure ? "it" : "them"} on `,
      { ref: f.where.ref },
      ".",
    ];
  const one = f.files === 1 && !f.unsure;
  const because = f.where.keyed
    ? ", because something there looks like a key or a secret"
    : "";
  if (f.where.githosts)
    return [
      ...when,
      `${was}, and couldn't be saved to githost${because}.${f.where.waits ? ` ${one ? "It's" : "They're"} still in its folder on githost's own machine, for when it starts there again.` : ""}`,
    ];
  return [
    ...when,
    `${was}, and keeping ${f.files === 1 && !f.unsure ? "it" : "them"} was refused${because}: ${one ? "it's" : "they're"} only on its computer.`,
  ];
}

/** The sentence as plain text, the moment written by `time`. */
function notPushedText(
  parts: readonly NotPushedPart[],
  time: (at: number) => string,
): string {
  return parts
    .map((p) => (typeof p === "string" ? p : "at" in p ? time(p.at) : p.ref))
    .join("");
}

export { notPushedOf, notPushedText, notPushedWhere, notPushedWords };
export type { ClonePushed, NotPushedFacts, NotPushedPart, NotPushedWhere };
