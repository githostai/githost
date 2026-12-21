// What woke a session, on its page: "from a comment on ‹title›", "from your message", or several, "from
// an assignment to ‹title›, a review request on ada/notes#14 and 2 more", each said and linked only for
// a viewer who reads it. Apart from sessions.ts so its tests need none of the page's reads.
import type * as Session from "@githost/auth/session";
import { issuePath, messagesPath, pullPath } from "../format.ts";
import type { WokenCause, WokenFrom } from "../sessions.ts";

type From = NonNullable<Session.Detail["wokenFrom"]>;
type Also = NonNullable<Session.Detail["wokenAlso"]>;
/** A cause on an issue or pull request: all but a message. */
type OnIssue = Exclude<From, { readonly what: "message" }>;

/** The issue or pull request the first cause was on, as the viewer reads it. */
export interface WrittenOn {
  readonly title: string;
  readonly isPull: boolean;
}

/** What each cause is, said before what it was on. */
const WORDS = {
  comment: "a comment on",
  review: "a review on",
  review_comment: "a line comment on",
  assignment: "an assignment to",
  review_request: "a review request on",
} as const;

/** Where on its page something written is: none for an assignment or review request, the page itself. */
const ANCHORS: Partial<Record<OnIssue["what"], string>> = {
  comment: "issuecomment-",
  review: "pullrequestreview-",
  review_comment: "discussion_r",
};

/** Whether a cause is surely on a pull request; anything else links as an issue, which redirects for one. */
const ON_PULLS: ReadonlySet<OnIssue["what"]> = new Set([
  "review",
  "review_comment",
  "review_request",
]);

/**
 * The issue or pull request the first cause was on, by `read`, the viewer's own read of it. Null for a
 * message (nothing to read), when nothing woke the agent that it names, when that was its own, and
 * whenever the read fails: the viewer may not see it, or its repository is away, and the page is worth
 * more than this line.
 */
export async function wokenOn(
  from: From | null,
  agentId: number,
  read: (from: OnIssue) => Promise<WrittenOn>,
): Promise<WrittenOn | null> {
  if (from === null || from.by === agentId || from.what === "message")
    return null;
  return read(from).catch(() => null);
}

/** One cause, said and linked for `viewer`; null when they can't read it. */
function causeOf(
  c: From,
  viewer: number | null,
  agentLogin: string,
  repo: string | undefined,
  on: WrittenOn | undefined,
): WokenCause | null {
  // A message is its sender's and the agent's: the sender reads it among their messages with it.
  if (c.what === "message")
    return viewer === c.by
      ? {
          words: "your message",
          title: null,
          quoted: false,
          href: `${messagesPath(agentLogin)}#${c.id}`,
        }
      : null;
  if (repo === undefined) return null;
  const at = (on?.isPull ?? ON_PULLS.has(c.what)) ? pullPath : issuePath;
  const anchor = ANCHORS[c.what];
  return {
    words: WORDS[c.what],
    title: on?.title ?? `${repo}#${String(c.number)}`,
    quoted: on !== undefined,
    href:
      at(repo, c.number) +
      ("id" in c && anchor !== undefined ? `#${anchor}${String(c.id)}` : ""),
  };
}

/**
 * What woke it, for `viewer`: each cause they read, said and linked, the first with its title (`on`, by
 * wokenOn, in `repo`), the others by the names `readable` holds of the repositories they read; and how
 * many there were. Null when nothing it names woke it, or its own act alone did.
 */
export function wokenFromOf(w: {
  readonly from: From | null;
  readonly on: WrittenOn | null;
  readonly repo: { readonly owner: string; readonly name: string } | undefined;
  readonly also: Also | null;
  readonly readable: ReadonlyMap<number, string>;
  readonly viewer: number | null;
  readonly agent: { readonly id: number; readonly login: string };
}): WokenFrom | null {
  const others = (w.also?.also ?? []).filter((c) => c.by !== w.agent.id);
  const first =
    w.from === null || w.from.by === w.agent.id
      ? null
      : w.from.what === "message"
        ? causeOf(w.from, w.viewer, w.agent.login, undefined, undefined)
        : w.on === null || w.repo === undefined
          ? null
          : causeOf(
              w.from,
              w.viewer,
              w.agent.login,
              `${w.repo.owner}/${w.repo.name}`,
              w.on,
            );
  const causes = [
    ...(first === null ? [] : [first]),
    ...others.flatMap((c) => {
      const said = causeOf(
        c,
        w.viewer,
        w.agent.login,
        c.what === "message" ? undefined : w.readable.get(c.repoId),
        undefined,
      );
      return said === null ? [] : [said];
    }),
  ];
  const count = Math.max(w.also?.count ?? 1, causes.length);
  return causes.length === 0 && count < 2 ? null : { causes, count };
}

/** The repositories of what else woke it, for the one read that says which the viewer reads. */
export const alsoRepos = (also: Also | null, agentId: number): number[] => [
  ...new Set(
    (also?.also ?? []).flatMap((c) =>
      c.what === "message" || c.by === agentId ? [] : [c.repoId],
    ),
  ),
];

/** A piece of the "from …" that follows "Woken by …": a cause, linked, or the words between. */
export type WokenPart =
  | { readonly kind: "cause"; readonly cause: WokenCause }
  | { readonly kind: "text"; readonly text: string };

/**
 * What woke it, as the words after "from": its causes, then how many more it doesn't name, joined as
 * a sentence ("a comment on ‹A›, your message and 2 more"), or the count alone ("3 notifications").
 */
export function wokenParts(w: WokenFrom): WokenPart[] {
  const more = w.count - w.causes.length;
  const items: WokenPart[] = [
    ...w.causes.map((cause): WokenPart => ({ kind: "cause", cause })),
    ...(more <= 0
      ? []
      : [
          {
            kind: "text",
            text:
              w.causes.length === 0
                ? `${String(more)} notifications`
                : `${String(more)} more`,
          } as const,
        ]),
  ];
  return items.flatMap((item, i): WokenPart[] =>
    i === 0
      ? [item]
      : [{ kind: "text", text: i === items.length - 1 ? " and " : ", " }, item],
  );
}

/**
 * How the woken line agrees with the state beside it. Asleep with a wake asked for since it fell
 * asleep, the wake hasn't been taken yet; starting, its runner is taking it: either way it's waking.
 * Running, it's running because of it. Asleep again, or ended, it was last woken then. Null: nothing
 * woke it.
 */
export type WokenWhen = "waking" | "woken" | "last";
export function wokenWhen(s: {
  readonly state: string;
  readonly since: number;
  readonly wokenAt: number | null;
}): WokenWhen | null {
  if (s.wokenAt === null) return null;
  if (s.state === "starting") return "waking";
  if (s.state === "asleep") return s.wokenAt >= s.since ? "waking" : "last";
  return s.state === "running" ? "woken" : "last";
}
