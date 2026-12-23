// The mods a repository is offered (githost#881): each a Markdown file in src/content/mods, its front matter the
// words its card and page say, then the whole file in one `ts` block. Read as text, and not as a collection:
// Astro gives a Worker every collection's store at once, the docs' too. And what a trial of one says it would
// have done, in words. Pure: the files are ./offered.ts's.
import type { Trial } from "@githost/repo/pushhooks";

export interface Offered {
  /** `unanswered-issues`: its page's address, and its file's name without `.ts`. */
  readonly id: string;
  /** `unanswered-issues.ts`, in .githost/mods. */
  readonly file: string;
  readonly title: string;
  /** What it does, in a sentence. */
  readonly does: string;
  /** What it writes, starts or refuses, and how often. */
  readonly writes: string;
  /** When not to add it. */
  readonly skip: string;
  /** What it would write, made up: shown where a trial finds nothing, so that somebody sees what they'd get. */
  readonly example: Would;
  readonly order: number;
  /** The whole file, with whoever adds it still to be written in. */
  readonly code: string;
}

/** Where a repository keeps its mods (@githost/hooks MODS_DIR). */
export const MODS_FOLDER = ".githost/mods";
/** Whom an offered mod tells, until somebody adds it. */
const WHOEVER_ADDS = '"your-login"';

/** The offered mod in `raw`, the file `<id>.md`. */
export function readOffered(id: string, raw: string): Offered {
  const [, head = "", code] =
    /^---\n([\s\S]*?)\n---\n[\s\S]*?```ts\n([\s\S]*?)```/.exec(raw) ?? [];
  const field = (name: string): string => {
    const at = new RegExp(`^${name}: (.+)$`, "m").exec(head)?.[1];
    if (at === undefined) throw new Error(`content/mods/${id}.md: no ${name}`);
    return at.startsWith('"') ? String(JSON.parse(at)) : at;
  };
  if (code === undefined) throw new Error(`content/mods/${id}.md: no ts block`);
  return {
    id,
    file: `${id}.ts`,
    title: field("title"),
    does: field("does"),
    writes: field("writes"),
    skip: field("skip"),
    example: {
      what: field("example_what"),
      text: field("example"),
      markdown: false,
    },
    order: Number(field("order")),
    code,
  };
}

/** The file as `login` adds it: one that tells somebody tells them. */
export const codeFor = (mod: Offered, login: string): string =>
  mod.code.replaceAll(WHOEVER_ADDS, JSON.stringify(login));

/** One thing a mod would have done: what, and the words it would have written, if any. */
export interface Would {
  readonly what: string;
  readonly text: string | null;
  /** The text is Markdown, as an issue's or a comment's is. */
  readonly markdown: boolean;
}

export interface Tried {
  readonly did: readonly Would[];
  /** It may have gone on to do more: the trial ended at its first write. */
  readonly more: boolean;
  /** Why it failed, for whoever would mend it; null: it didn't. */
  readonly failed: string | null;
}

/** A title and a body in a call's JSON, where it has them. */
function written(body: string | null): {
  readonly title: string | null;
  readonly body: string | null;
} {
  let read: unknown = null;
  try {
    read = JSON.parse(body ?? "null");
  } catch {
    // Not JSON: its method and address say what there is to say.
  }
  const of = (key: string): string | null => {
    const v: unknown =
      typeof read === "object" && read !== null
        ? Object.getOwnPropertyDescriptor(read, key)?.value
        : null;
    return typeof v === "string" ? v : null;
  };
  return { title: of("title"), body: of("body") };
}

/** Why a hook that failed did: what it threw, and what githost had said of its last call. */
function failedAs(h: Trial["hooks"][number]): string {
  const last = h.calls.at(-1);
  const said = (h.message ?? "").replace(/^threw: /, "").replace(/\.$/, "");
  return last === undefined || last.message === null
    ? `${said}.`
    : `${said}, to ${last.method} ${last.url}: ${last.message}`;
}

/**
 * What a trial says its mod would have done now, for `viewer`; empty: nothing. A trial stops at a mod's first call
 * that isn't a read, so what it would have written after that isn't known (`more`).
 */
export function wouldHave(trial: Trial, viewer: string): Tried {
  const did = trial.hooks.flatMap((h): Would[] => {
    if (!h.ran) return [];
    const stop = h.calls.find((c) => c.stopped);
    const said = written(stop?.body ?? null);
    return [
      ...h.notices.map((n) => ({
        what: `Notifies ${n.to.map((t) => (t === viewer ? "you" : t)).join(", ")}`,
        text: n.text,
        markdown: false,
      })),
      ...h.comments.map((c) => ({
        what: `Comments on #${String("pull" in c.on ? c.on.pull : c.on.issue)}`,
        text: c.body,
        markdown: true,
      })),
      ...(h.start === null
        ? []
        : [
            {
              what: `Starts ${h.start.agent ?? "an agent"}`,
              text: h.start.message,
              markdown: false,
            },
          ]),
      ...(stop === undefined
        ? []
        : stop.method === "POST" && /\/issues$/.test(stop.url)
          ? [
              {
                what: `Opens the issue “${said.title ?? ""}”`,
                text: said.body,
                markdown: true,
              },
            ]
          : [
              {
                what: `Calls ${stop.method} ${stop.url}`,
                text: said.body,
                markdown: false,
              },
            ]),
    ];
  });
  const broke = trial.hooks.find(
    (h) => h.message !== null && !h.calls.some((c) => c.stopped),
  );
  return {
    failed: broke === undefined ? null : failedAs(broke),
    did,
    more: trial.hooks.some((h) => h.calls.some((c) => c.stopped)),
  };
}
