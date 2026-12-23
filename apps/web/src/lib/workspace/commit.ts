// Committing from the page (program#489): `PUT /-/machine/commit`, which answers a JSON object a line as git and the
// repository's own checks go (lib/machine.ts). A check can take minutes, so what's said is shown as it comes.
import { machineUrl, type Whose } from "../machine-view.ts";

export interface Asking {
  /** The clone's path in the folder. */
  readonly clone: string;
  /** Paths in the clone. None commits nothing, and only pushes. */
  readonly files: readonly string[];
  readonly message: string;
  /** A branch to make first. */
  readonly branch: string | undefined;
  readonly push: boolean;
  /** Where the person saw the clone, where an agent works too: nothing is done if it's anywhere else by now. */
  readonly shown?: Shown | undefined;
}

/** A branch and its newest commit. */
export interface Shown {
  readonly branch: string;
  readonly tip: string;
}

export interface Done {
  readonly commit: string | null;
  readonly pushed: boolean;
  /** What stopped it (crates/githostd/src/commit.rs), or `unheard` when the answer never came whole. */
  readonly why: string | null;
}

/** Each whole line of an answer as it arrives, and what's left at its end. */
export async function* lines(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<string> {
  let rest = "";
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const parts = (rest + value).split("\n");
    rest = parts.pop() ?? "";
    yield* parts.filter((l) => l !== "");
  }
  if (rest !== "") yield rest;
}

const UNHEARD: Done = { commit: null, pushed: false, why: "unheard" };

export async function commit(
  whose: Whose,
  a: Asking,
  onSaid: (text: string) => void,
): Promise<Done> {
  const res = await fetch(machineUrl(whose, "commit", { path: a.clone }), {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      files: a.files,
      message: a.message,
      push: a.push,
      ...(a.branch === undefined ? {} : { branch: a.branch }),
      ...(a.shown === undefined ? {} : { shown: a.shown }),
    }),
  }).catch(() => null);
  if (res === null) return UNHEARD;
  if (!res.ok || res.body === null) {
    const said = (await res.json().catch(() => ({}))) as {
      readonly message?: string;
    };
    onSaid(said.message ?? "");
    return { commit: null, pushed: false, why: "refused-here" };
  }
  try {
    for await (const line of lines(res.body)) {
      const o = JSON.parse(line) as {
        readonly said?: string;
        readonly done?: Done;
      };
      if (o.said !== undefined) onSaid(o.said);
      if (o.done !== undefined) return o.done;
    }
  } catch {
    // The connection went, and the commit goes on without it.
  }
  return UNHEARD;
}

/** Whose commits a push sends, where an agent works too: "1 of yours, 2 of harbor's". Undefined where nobody's name differs. */
export function whoseCommits(
  waiting: readonly { readonly by?: string | undefined }[],
  you: string,
  agent: string,
): string | undefined {
  if (waiting.some((c) => c.by === undefined)) return undefined;
  const yours = waiting.filter((c) => c.by === you).length;
  const its = waiting.filter(
    (c) => c.by !== you && c.by?.split("/").at(-1) === agent,
  ).length;
  const rest = waiting.length - yours - its;
  return [
    [yours, "of yours"],
    [its, `of ${agent}'s`],
    [rest, rest === 1 ? "of somebody else's" : "of other people's"],
  ]
    .flatMap(([n, whose]) => (n === 0 ? [] : [`${String(n)} ${String(whose)}`]))
    .join(", ");
}

/** What came of it, in words. `printed` says that git's own words, shown under it, have the reason. */
export function outcome(
  d: Done,
  branch: string,
): {
  readonly text: string;
  readonly good: boolean;
  readonly printed: boolean;
} {
  const no = (text: string, printed = false) => ({
    text,
    good: false,
    printed,
  });
  if (d.why === "unheard")
    return no(
      "The connection dropped before this was done. It goes on there, and the list shows it once it's in.",
    );
  if (d.pushed)
    return {
      text:
        d.commit === null
          ? `Pushed to ${branch}.`
          : `Committed and pushed to ${branch}.`,
      good: true,
      printed: false,
    };
  // What stopped the push, whether or not a commit was made with it.
  const made = d.commit === null ? "Not pushed" : "Committed, but not pushed";
  switch (d.why) {
    case null:
      return { text: `Committed on ${branch}.`, good: true, printed: false };
    case "nothing":
      return no("Those files are as they were in the last commit already.");
    case "merging":
      return no(
        "A merge or a rebase is halfway through here. Finish it in the terminal, then commit.",
      );
    case "branch":
      return no("A branch of that name can't be made.", true);
    case "hook":
      return no(
        "Not committed: a check this repository runs first refused it.",
        true,
      );
    case "git":
      return no("Not committed. Git said why:", true);
    case "refused-here":
      return no("Not committed.", true);
    case "agents-machine":
      return d.commit === null
        ? no("Nothing is pushed from an agent's machine.")
        : { text: `Committed on ${branch}.`, good: true, printed: false };
    case "detached":
      return no(
        `${made}: this isn't on a branch. Make one, and push it from there.`,
      );
    case "no-remote":
      return no(`${made}: this repository has nowhere to push to yet.`);
    case "moved":
      return no(
        "Not pushed: this folder has changed since. Look at the list again, then push.",
      );
    case "behind":
      return no(
        `${made}: somebody pushed to ${branch} first. Bring theirs in with git pull in the terminal, then push.`,
      );
    case "upstream":
      return no(
        `${made}: ${branch} follows a branch of another name, so it isn't pushed from here. Push it from the terminal, or commit on a new branch.`,
      );
    case "refused":
      return no(`${made}: ${branch} wouldn't take it.`, true);
    default:
      return no(`${made}. Git said why:`, true);
  }
}
