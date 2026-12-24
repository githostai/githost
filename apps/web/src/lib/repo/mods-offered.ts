// The mods a repository is offered (githost#881): each a Markdown file in src/content/mods, its front matter the
// words its card and page say, then the whole file in one `ts` block. Read as text, and not as a collection:
// Astro gives a Worker every collection's store at once, the docs' too. And what a trial of one says it would
// have done, in words. Pure: the files are ./offered.ts's.
import {
  type PastTrial,
  SAW_PART,
  type TriedHook,
} from "@githost/repo/pushhooks";
import type { ModHook } from "./mods-words";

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
  /** It runs on a schedule, so a trial is of now; false: on what happens, so it's of the past month. */
  readonly scheduled: boolean;
  /** It starts an agent, whom whoever adds it picks. */
  readonly starts: boolean;
  /** It answers a push before it lands, and may refuse it, so a trial counts pushes. */
  readonly refuses: boolean;
  /** For one that refuses pushes: a file it refuses, made up, to try it on. Null: it judges no push. */
  readonly tries: MadeUp | null;
  /** It's about what somebody who doesn't work here does, which nobody can in a private repository. */
  readonly outside: boolean;
  /** The whole file, with whoever adds it still to be written in. */
  readonly code: string;
}

/** Where a repository keeps its mods (@githost/hooks MODS_DIR). */
export const MODS_FOLDER = ".githost/mods";
/** Whom an offered mod tells, until somebody adds it. */
const WHOEVER_ADDS = '"your-login"';
/** Which agent an offered mod starts, until somebody picks one. */
const AN_AGENT = '"your-agent"';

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
  const refuses = code.includes('on("pre-receive"');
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
    scheduled: code.includes('on("schedule"'),
    starts: code.includes(AN_AGENT),
    refuses,
    tries: !refuses
      ? null
      : code.includes("content: true")
        ? { path: field("try_path"), text: field("try_text") }
        : { path: field("try_path"), megabytes: field("try_megabytes") },
    outside: field("does").includes(
      "somebody who doesn't work in this repository",
    ),
    code,
  };
}

/** The file as `login` adds it: one that tells somebody tells them, and one that starts an agent starts `agent`. */
export const codeFor = (mod: Offered, login: string, agent?: string): string =>
  mod.code
    .replaceAll(WHOEVER_ADDS, () => JSON.stringify(login))
    .replaceAll(AN_AGENT, () =>
      agent === undefined ? AN_AGENT : JSON.stringify(agent),
    );

/** The name a trial gives the agent nobody has picked yet: any well-formed one, since a trial starts nobody. */
export const unpicked = (login: string): string =>
  `${login.split("/")[0] ?? login}/your-agent`;

/** One thing a mod would have done: what, and the words it would have written, if any. */
export interface Would {
  readonly what: string;
  readonly text: string | null;
  /** The text is Markdown, as an issue's or a comment's is. */
  readonly markdown: boolean;
  /** In a trial of the past, what had happened, and when. */
  readonly about?: { readonly title: string | null; readonly at: number };
}

export interface Tried {
  readonly did: readonly Would[];
  /** It may have gone on to do more: the trial ended at its first write. */
  readonly more: boolean;
  /** Why it failed, for whoever would mend it; null: it didn't. */
  readonly failed: string | null;
  /** What it wasn't shown of the push it let in, or of the latest such; null: it saw all of it. */
  readonly unseen: string | null;
  /** In a trial of the past: how many events it would have done something about, of how many tried, and how far
      back the trial looked, where that wasn't the whole of PAST_DAYS. Null: a trial of now. */
  readonly past: {
    readonly of: number;
    readonly times: number;
    /** Those it let in having seen only part of them. */
    readonly partly: number;
    readonly since: number | null;
  } | null;
}

/** The line githost puts over a mod's comment, naming the mod and who answers for it: here the page says both. */
const SIGNED = /^<sub>[^\n]*<\/sub>\s*/;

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

/** What a hook that let a push in wasn't shown of it, such as a photo's text; null: nothing. That's no failure of its. */
const unseenBy = (h: TriedHook): string | null =>
  h.outcome === "pass" && h.message?.startsWith(SAW_PART) === true
    ? (h.message.slice(SAW_PART.length).split("\n")[0] ?? null)
    : null;

/** Why a hook that failed did: what it threw, and what githost had said of its last call. */
function failedAs(h: TriedHook): string {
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
export function wouldHave(
  trial: { readonly hooks: readonly TriedHook[] },
  viewer: string,
): Tried {
  const did = trial.hooks.flatMap((h): Would[] => {
    if (!h.ran) return [];
    const stop = h.calls.find((c) => c.stopped);
    const said = written(stop?.body ?? null);
    return [
      ...(h.outcome === "refuse"
        ? [{ what: "Refuses the push", text: h.message, markdown: false }]
        : []),
      ...h.notices.flatMap((n) => {
        // Whoever set a hook off isn't told of their own act, so a viewer who wouldn't hear is left out.
        const to = n.to.flatMap((t) =>
          !n.unheard.includes(t)
            ? [t === viewer ? "you" : t]
            : t === viewer
              ? []
              : [`${t} (who wouldn't hear)`],
        );
        return to.length === 0
          ? []
          : [
              {
                what: `Notifies ${to.join(", ")}`,
                text: n.text,
                markdown: false,
              },
            ];
      }),
      ...h.comments.map((c) => ({
        what: `Comments on #${String("pull" in c.on ? c.on.pull : c.on.issue)}`,
        text: c.body.replace(SIGNED, ""),
        markdown: true,
      })),
      ...(h.start === null
        ? []
        : [
            {
              what: `Starts ${h.start.agent === null ? "an agent" : h.start.agent === unpicked(viewer) ? "your agent" : h.start.agent}`,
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
    (h) =>
      h.message !== null &&
      h.outcome !== "refuse" &&
      unseenBy(h) === null &&
      !h.calls.some((c) => c.stopped),
  );
  return {
    failed: broke === undefined ? null : failedAs(broke),
    unseen: trial.hooks.map(unseenBy).find((u) => u !== null) ?? null,
    did,
    more: trial.hooks.some((h) => h.calls.some((c) => c.stopped)),
    past: null,
  };
}

/** A file somebody makes up to try a mod on, as its fields hold it: its text, or for a mod that reads none, how big it is. */
export type MadeUp =
  | { readonly path: string; readonly text: string }
  | { readonly path: string; readonly megabytes: string };

/** What came of trying one: what the mod says of it, or which field githost couldn't take, and why. */
export type MadeUpTried =
  | {
      readonly kind: "refused" | "in" | "unasked" | "failed";
      readonly words: readonly string[];
    }
  | {
      readonly kind: "wrong";
      readonly field: "path" | "text" | "megabytes";
      readonly why: string;
    };

/** Up to this many bytes a trial takes a file's text, and past it only its size (apps/repo's TEXT_MAX). */
const TEXT_MOST = 512 * 1024;

/** `made` as a trial takes it, or what's wrong with it. */
export function madeUpFile(
  made: MadeUp,
):
  | { readonly path: string; readonly text: string }
  | { readonly path: string; readonly size: number }
  | (MadeUpTried & { readonly kind: "wrong" }) {
  const path = made.path.trim();
  if (path.split("/").some((s) => s === "" || s === "." || s === ".."))
    return {
      kind: "wrong",
      field: "path",
      why: "Name a file from the top of the repository, such as docs/notes.md.",
    };
  if ("text" in made) {
    const size = new TextEncoder().encode(made.text).length;
    return size > TEXT_MOST ? { path, size } : { path, text: made.text };
  }
  const typed = made.megabytes.trim().replace(",", ".");
  const size = /^\d+(?:\.\d+)?$/.test(typed)
    ? Math.round(Number(typed) * 1_000_000)
    : 0;
  if (size === 0 || !Number.isSafeInteger(size))
    return {
      kind: "wrong",
      field: "megabytes",
      why: "Say how big it is as a number of MB, such as 50 or 0.5.",
    };
  return size > TEXT_MOST ? { path, size } : { path, text: "x".repeat(size) };
}

/**
 * What a mod's hooks that judge pushes say of a push that adds one made-up file. A refusal by one is the push's. Letting
 * it in is all that's known of a pass, since a mod may skip a file in its own code: never that it looked.
 */
export function saysOfMadeUp(hooks: readonly TriedHook[]): MadeUpTried {
  const judges = hooks.filter((h) => h.event === "pre-receive");
  const refused = judges.filter((h) => h.outcome === "refuse");
  if (refused.length > 0)
    return { kind: "refused", words: refused.flatMap((h) => h.message ?? []) };
  const ran = judges.filter((h) => h.ran);
  const broke = ran.filter((h) => h.outcome !== "pass");
  if (broke.length > 0) return { kind: "failed", words: broke.map(failedAs) };
  if (ran.length > 0)
    return {
      kind: "in",
      words: ran.flatMap((h) => {
        const unseen = unseenBy(h);
        return unseen === null ? [] : [`It ${SAW_PART}${unseen}.`];
      }),
    };
  return {
    kind: "unasked",
    words: judges.flatMap((h) =>
      h.why === null
        ? []
        : [`${h.why.charAt(0).toUpperCase()}${h.why.slice(1)}.`],
    ),
  };
}

/** How far back a trial of the past looks. */
export const PAST_DAYS = 30;
/** Requests one trial of the past makes at most, one after another: a few events come back from each. */
export const PAST_ASKS = 5;
/** Of what it would have done, how many are shown. */
const PAST_SHOWN = 3;

/** How many pushes a trial of the past would have refused, before how far back it looked is said. */
export const refusedOf = (past: {
  readonly of: number;
  readonly times: number;
}): string =>
  past.of === 0
    ? "Nobody has pushed here"
    : past.of === 1
      ? `It ${past.times === 0 ? "wouldn't" : "would"} have refused the one push that went in here`
      : `It would have refused ${past.times === 0 ? "none" : String(past.times)} of the ${String(past.of)} pushes that went in here`;

/** What a trial of the past says of the pushes its mod let in having seen only part of them; "" where there were none. */
export function partlyOf({ past, unseen }: Tried): string {
  if (past === null || past.partly === 0 || unseen === null) return "";
  if (past.of === 1) return `It saw only part of that push: ${unseen}.`;
  return past.partly === 1
    ? `It saw only part of one of them: ${unseen}.`
    : `It saw only part of ${String(past.partly)} of them. In the latest, ${unseen}.`;
}

/** What a press on one of the repository's own mods tries, and what it has to leave out. */
export interface TryPlan {
  /** Some hook runs on what happens and asks for nothing as it runs, so the past month can be gone through. */
  readonly past: boolean;
  /** Those of the past all answer pushes before they land, so the trial counts pushes. */
  readonly refuses: boolean;
  /** Some hook runs on a schedule, so it's tried as if it were due now. */
  readonly schedule: boolean;
  /** The names of the hooks that aren't tried: each makes calls as it runs, and a trial makes them for one at a time. */
  readonly left: readonly string[];
}

/** How a mod with `hooks` is tried from its row. */
export function tryPlan(
  hooks: readonly Pick<ModHook, "name" | "kind" | "calls" | "outside">[],
): TryPlan {
  const calls = (h: (typeof hooks)[number]) => h.calls || h.outside;
  const scheduled = hooks.filter((h) => h.kind === "schedule");
  const happens = hooks.filter((h) => h.kind !== "schedule");
  const past = happens.filter((h) => !calls(h));
  return {
    past: past.length > 0,
    refuses: past.length > 0 && past.every((h) => h.kind === "push"),
    schedule: scheduled.length > 0,
    left: [...happens.filter(calls), ...scheduled.filter(calls).slice(1)].map(
      (h) => h.name,
    ),
  };
}

/** `pages`, a trial of the past from its newest events on, in words for `viewer`: the latest of what it would have done, each text once. */
export function wouldHavePast(
  pages: readonly PastTrial[],
  viewer: string,
): Tried {
  const all = pages
    .flatMap((p) => p.events)
    .map((e) => ({ on: e.on, tried: wouldHave(e, viewer) }));
  const acted = all.filter((e) => e.tried.did.length > 0);
  const partly = all.filter((e) => e.tried.unseen !== null);
  const shown = acted
    .slice(0, PAST_SHOWN)
    .flatMap(({ on, tried }) =>
      tried.did.map((d) => ({ ...d, about: { title: on.title, at: on.at } })),
    );
  const last = pages.at(-1);
  return {
    did: shown.map((d, i) =>
      i > 0 && shown[i - 1]?.text === d.text ? { ...d, text: null } : d,
    ),
    past: {
      of: all.length,
      times: acted.length,
      partly: partly.length,
      since: last === undefined || last.next === null ? null : last.through,
    },
    more: false,
    failed: all.find((e) => e.tried.failed !== null)?.tried.failed ?? null,
    unseen: partly[0]?.tried.unseen ?? null,
  };
}
