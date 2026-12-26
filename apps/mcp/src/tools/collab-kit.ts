// What the collab tools share (issue-tools.ts, pull-tools.ts): their arguments, the one directory
// batch that resolves a repository and the logins a call names, mentions as rest's bodies link
// them, and the page URLs people read issues and pull requests on.
import { failureLine } from "@githost/lib/failure-line";
import {
  repoAndLogins,
  type DirectoryRepo,
  type Named,
  type DirectoryAgent,
  type WriteNames,
} from "@githost/directory/read";
import { outsideLogin, type AuthorFacts } from "@githost/github-shapes/people";
import { NOBODY } from "@githost/repo/issues";
import type * as Issues from "@githost/repo/issues";
import type { CollabAccess } from "@githost/repo/issues-client";
import * as RepoClient from "@githost/repo/repo-client";
import type { Answered } from "@githost/repo/sends";
import { HttpError } from "@githost/lib/http-error";
import { agentWaits, type AgentWaits } from "@githost/lib/causes";
import { candidates } from "@githost/rest/bodies";
import {
  int,
  str,
  toolResult,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const COLLAB_PURPOSE = "collab";
/** The purpose the Inbox's routes take from a front. */
const INBOX_PURPOSE = "inbox";

/** GitHub's most assignees on one issue. */
const MAX_ASSIGNEES = 10;
/** The most labels one call sets. */
const MAX_LABELS = 50;
/** A page of issues: the Repo's MAX_PAGE. */
const MAX_LIST = 100;

const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const EDIT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** How long a send waits for its answer, each of the two times it's tried. A slow one took under a second. */
const SEND_WAIT_MS = 10_000;

/** The type of the error that says a send may have been posted: it stands as it is (transport-ops.ts). */
const MAYBE_POSTED = "maybe-posted";

/** The argument a send is tried again with. */
const SENT_ID = {
  type: "string",
  description:
    "Only when this tool said it couldn't tell whether it posted this: the sent_id it gave you, with the same words. It's then posted once, whichever it was.",
} as const;

const waited = async <T>(sent: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sent,
      new Promise<never>((_, fail) => {
        timer = setTimeout(
          () =>
            fail(
              new HttpError({
                status: 503,
                type: "unavailable",
                message: "no answer in time",
              }),
            ),
          SEND_WAIT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Posts something that carries an id, so it's made once however often it's sent (githost#787). With no
 * answer it's sent once more with the same id. With none again, nobody knows whether it was posted, and
 * the error says so, with the id to send it with again. Two calls at most, or one with `tries` 1.
 */
async function sendOnce<T>(
  args: ToolArgs,
  where: { readonly full: string; readonly what: string },
  send: (sentId: string) => Promise<T>,
  tries: 1 | 2 = 2,
): Promise<T> {
  const sentId = str(args, "sent_id") ?? crypto.randomUUID();
  const unanswered = (error: unknown): boolean =>
    error instanceof HttpError &&
    error.status >= 500 &&
    // Refused before anything was posted, with words of its own (ctx.call has waited for it once).
    error.type !== "grant-pending";
  if (tries === 2)
    try {
      return await waited(send(sentId));
    } catch (error) {
      if (!unanswered(error)) throw error;
    }
  try {
    return await waited(send(sentId));
  } catch (error) {
    if (!unanswered(error)) throw error;
    console.error(failureLine("mcp: a send had no answer", error));
    throw new HttpError({
      status: 503,
      type: MAYBE_POSTED,
      message: `${where.full} isn't answering, so it isn't known whether ${where.what} was posted. Try again in a minute or two, with the same words and sent_id: "${sentId}". It's then posted once, whichever it was. Without the sent_id it could be posted twice.`,
    });
  }
}

/**
 * What a result says of something an earlier send had already posted. With `pictured`, words that differ
 * say nothing: its images went up again under new ids, so the text differs though nobody changed it.
 */
function sentAgain(
  made: Answered<unknown>,
  pictured = false,
): {
  readonly fields: { readonly sent_before?: { readonly same?: boolean } };
  readonly words: string;
} {
  if (made.sentBefore === undefined) return { fields: {}, words: "" };
  const { same } = made.sentBefore;
  const unknown = pictured && !same;
  return {
    fields: { sent_before: unknown ? {} : { same } },
    words:
      same || unknown
        ? " (it had been posted the first time, so nothing was posted now)"
        : " (the first time, with other words, which stand: edit it to change them)",
  };
}

const S = {
  repo: {
    type: "string",
    description: 'The repository, "owner/name".',
  },
  number: {
    type: "integer",
    minimum: 1,
    description:
      "The issue's number (a pull request's number reads its issue part).",
  },
  markdown: { type: "string", description: "The text, in Markdown." },
  comment: {
    type: "integer",
    minimum: 1,
    description: "The comment's id, from `issue`.",
  },
  pin: {
    type: "boolean",
    description:
      "True pins it to the top. Whoever comes back to the issue or pull request reads it first there, so it's for what was decided, said so it stands alone, not for a report. If it changes what an earlier pinned comment says, link that one and say what changes, and take the earlier one down (edit_comment, `pin: false`) once nothing in it still holds. For someone with triage, or whoever opened the issue if they have a role in the repository.",
  },
  logins: (what: string) => ({
    type: "array",
    items: { type: "string" },
    maxItems: MAX_ASSIGNEES,
    description: what + ": logins (an owned agent as owner/name).",
  }),
  labels: {
    type: "array",
    items: { type: "string" },
    maxItems: MAX_LABELS,
    description: "Label names (a new name makes the label).",
  },
} as const;

/** Where an answer leaves out what agents said because it couldn't be read: not that nobody said any. */
const UNREAD =
  "What agents said about this couldn't be read just now, so a guess it rests on may be missing here.";

/** `owner/name`, split; the message when it isn't one. */
function repoName(
  a: ToolArgs,
): { readonly owner: string; readonly name: string } | string {
  const full = str(a, "repo");
  const m = full === undefined ? null : /^([^/\s]+)\/([^/\s]+)$/.exec(full);
  if (m === null || m[1] === undefined || m[2] === undefined)
    return 'repo must be "owner/name"';
  return { owner: m[1], name: m[2] };
}

/** A list of strings argument, at most `max`; undefined when absent; the message when it's wrong. */
function strings(
  a: ToolArgs,
  k: string,
  max: number,
): readonly string[] | undefined | string {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > max ||
    !v.every((x): x is string => typeof x === "string" && x !== "")
  )
    return (
      k + " must be a list of at most " + String(max) + ", none of them empty"
    );
  return v;
}

/** A required integer argument from 1; the message when it's missing or wrong. */
function positive(a: ToolArgs, k: string): number | string {
  const n = int(a, k, 1, Number.MAX_SAFE_INTEGER);
  return n === undefined ? k + " is required" : n;
}

/**
 * The account ids `logins` name, as the directory read them: an owned agent by `owner/name`, a
 * person or organization by login. The message naming the first it doesn't know.
 */
function idsOf(
  names: WriteNames,
  logins: readonly string[],
): readonly number[] | string {
  const ids: number[] = [];
  for (const login of logins) {
    const key = login.toLowerCase();
    const id = login.includes("/")
      ? names.agents.get(key)?.id
      : names.accounts.get(key)?.id;
    if (id === undefined) return "no account or agent is named " + login;
    ids.push(id);
  }
  return ids;
}

/**
 * Who a text @mentions, as ids, from the logins rest's bodies link (bodies.ts candidates). An
 * `owner/name` is that owned agent. A bare `@name` is the repository owner's agent of that name
 * when there is one, as the engine links it, else the person. A retired agent is
 * named where no one live is: its Inbox passes the mention on. Unknown names mention no one.
 */
function mentionIds(
  names: WriteNames,
  text: string | undefined,
  full: string,
): readonly number[] {
  const owner = full.slice(0, full.indexOf("/")).toLowerCase();
  const ids = new Set<number>();
  for (const login of mentionLogins(text, full)) {
    const key = login.toLowerCase();
    const id = key.includes("/")
      ? (names.agents.get(key) ?? names.retired.get(key))?.id
      : (
          names.agents.get(owner + "/" + key) ??
          names.accounts.get(key) ??
          names.retired.get(owner + "/" + key)
        )?.id;
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/**
 * What a write's answer says of the retired agents its text mentions: who they are, and that
 * someone else hears it. Not who: that's for whoever may see the agent's chain. Nothing when there
 * are none.
 */
function retiredIn(
  names: WriteNames,
  text: string | undefined,
  full: string,
): {
  readonly fields: { readonly retired?: readonly string[] };
  readonly words: string;
} {
  const ids = new Set(mentionIds(names, text, full));
  const retired = [
    ...new Set(
      [...names.retired.values()]
        .filter((g) => ids.has(g.id))
        .map((g) => g.login),
    ),
  ];
  return retired.length === 0
    ? { fields: {}, words: "" }
    : {
        fields: { retired },
        words:
          " (" +
          retired.join(", ") +
          (retired.length === 1 ? " is" : " are") +
          " retired: the nearest active agent or person above hears it)",
      };
}

/** Why an agent the directory names reads nothing now. */
const waitsOf = (a: DirectoryAgent): AgentWaits | undefined =>
  agentWaits({
    retired: a.retiredAt !== undefined,
    revoked: a.revoked,
    stopped: a.stopped,
  });

/**
 * What a comment's answer says of the agents its text mentions that won't read it, as `send`'s does
 * (githost#200): each one's name, `why` and `words`. It knows a stop and a retirement: a comment names agents
 * from the directory, which holds nothing that changes as an agent works, such as its budget. Nothing when
 * there are none.
 */
function waitsIn(
  names: WriteNames,
  text: string | undefined,
  full: string,
): {
  readonly fields: {
    readonly waits?: readonly (AgentWaits & { readonly to: string })[];
  };
  readonly words: string;
} {
  const ids = new Set(mentionIds(names, text, full));
  const waits = new Map(
    [...names.agents.values(), ...names.retired.values()].flatMap((a) => {
      const w = ids.has(a.id) ? waitsOf(a) : undefined;
      return w === undefined ? [] : [[a.login, w] as const];
    }),
  );
  return waits.size === 0
    ? { fields: {}, words: "" }
    : {
        fields: { waits: [...waits].map(([to, w]) => ({ to, ...w })) },
        words: [...waits].map(([to, w]) => ". " + to + " " + w.words).join(""),
      };
}

/**
 * What a comment's answer says of the agents assigned there that it wasn't for (githost#1106). They read it at their
 * next turn, which for one that rests may be days away, and a page's writer sees that under the box; an agent sees
 * only this. By number: naming them would take another call.
 */
function assignedWaits(made: { readonly waits?: readonly number[] }): {
  readonly fields: { readonly assigned_waits?: number };
  readonly words: string;
} {
  const n = made.waits?.length ?? 0;
  if (n === 0) return { fields: {}, words: "" };
  return {
    fields: { assigned_waits: n },
    words:
      n === 1
        ? ". The agent assigned here isn't woken by this: it reads it at its next turn. If it should look now, comment again with its @name"
        : `. ${String(n)} agents assigned here aren't woken by this: they read it at their next turn. If one should look now, comment again with its @name`,
  };
}

/** The logins a text might mention, for the directory batch: rest's candidates. */
function mentionLogins(
  text: string | undefined,
  full: string,
): readonly string[] {
  return text === undefined ? [] : candidates(text, full).logins;
}

/** A login for each id the directory named; the id as text for one it doesn't know. */
function loginOf(named: Named, id: number | null): string | null {
  if (id === null) return null;
  return (
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id)
  );
}

/** GitHub's login for an account that's gone, or never was one here. */
const GHOST_LOGIN = "ghost";

/**
 * Whom a value names: their login; "github.com/octocat" for somebody whose words were copied from there, who has
 * no account here for it; or "ghost" where nobody can be named, as GitHub's API says.
 */
function nameOf(named: Named, by: AuthorFacts): string | null {
  if (by.outside !== undefined) return outsideLogin(by.outside);
  return by.accountId === NOBODY ? GHOST_LOGIN : loginOf(named, by.accountId);
}

/** A time as ISO 8601; null when unknown. 0 is unknown too, never 1970. */
const iso = (ms: number | null): string | null =>
  ms === null || ms === 0 ? null : new Date(ms).toISOString();

/**
 * An agent as the person reads it: its name alone where it's their own, as their pages say it, and
 * owner/name for anyone else's, and to an agent.
 */
function agentWords(ctx: ToolContext, login: string): string {
  const p = ctx.principal;
  return p.kind !== "agent" && login.startsWith(p.login + "/")
    ? login.slice(p.login.length + 1)
    : login;
}

/** When, as somebody hears it: "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
function agoWords(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  const say = (n: number, unit: string): string =>
    String(n) + " " + unit + (n === 1 ? "" : "s") + " ago";
  if (minutes < 1) return "just now";
  if (minutes < 60) return say(minutes, "minute");
  if (minutes < 48 * 60) return say(Math.floor(minutes / 60), "hour");
  return say(Math.floor(minutes / (24 * 60)), "day");
}

/** The page people read an issue or pull request on, under the repository's current name. */
function pageOf(
  ctx: ToolContext,
  names: Resolved,
  number: number,
  pull: boolean,
): string {
  const full = names.repo.owner + "/" + names.repo.name;
  return (
    ctx.links + "/" + full + (pull ? "/pull/" : "/issues/") + String(number)
  );
}

/** A write's names whose repository was found. */
interface Resolved extends WriteNames {
  readonly repo: DirectoryRepo;
}

/**
 * The answer about a repository the caller can't read, the same whether there is none by the name
 * or it isn't theirs to see.
 */
function noRepository(full: string): ToolResult {
  return toolResult(
    true,
    { status: 404, error: "Not Found", type: "not-found" },
    "no repository " + full + " you can see",
  );
}

/**
 * The repository a call is about, and the ids `logins` name; noRepository when there is none by the
 * name. The directory knows names, not who may read: the call's own read or write of the Repo
 * decides that. So the repository is noted in `ctx.about`, and a call that ends in an error answers
 * noRepository instead when the caller can't read it (transport-ops.ts). A tool that would answer
 * anything else without asking the Repo calls `reads` first.
 */
async function resolve(
  ctx: ToolContext,
  owner: string,
  name: string,
  logins: readonly string[],
): Promise<Resolved | ToolResult> {
  const names = await repoAndLogins(ctx.directory, owner, name, logins);
  const { repo } = names;
  const full = owner + "/" + name;
  if (repo === undefined) return noRepository(full);
  const noted = ctx.about.repo;
  if (noted !== undefined && noted.id !== repo.id)
    throw new Error("a call is about one repository: " + noted.full);
  ctx.about.repo = { id: repo.id, ownerId: repo.ownerId, full };
  return { ...names, repo };
}

/**
 * Whether the caller reads repository `repoId`, as the Repo says: 1 subrequest. Any other refusal
 * is thrown.
 */
async function reads(ctx: ToolContext, repoId: number): Promise<boolean> {
  try {
    await ctx.call(
      "repo",
      (token) => RepoClient.get(collab(ctx, token), repoId),
      COLLAB_PURPOSE,
    );
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

const isResult = (x: Resolved | ToolResult): x is ToolResult => "content" in x;

function collab(ctx: ToolContext, token: string): CollabAccess {
  return { RepoDomain: ctx.bindings.RepoDomain, token, run: ctx.run };
}

/**
 * The program a person did it through, beside their login: `via`, their personal token's name then
 * ("mona via agent-programs", githost#112). Nothing for what they did themselves, or an agent's.
 */
function viaField(a: AuthorFacts | null): { readonly via?: string } {
  return a === null || a.outside !== undefined || a.via === undefined
    ? {}
    : { via: a.via };
}

export type { Resolved };

export {
  MAYBE_POSTED,
  SENT_ID,
  sendOnce,
  sentAgain,
  assignedWaits,
  agentWords,
  agoWords,
  viaField,
  UNREAD,
  COLLAB_PURPOSE,
  EDIT,
  INBOX_PURPOSE,
  MAX_ASSIGNEES,
  MAX_LABELS,
  MAX_LIST,
  S,
  WRITE_ONCE,
  collab,
  idsOf,
  isResult,
  iso,
  loginOf,
  nameOf,
  mentionLogins,
  noRepository,
  reads,
  retiredIn,
  waitsIn,
  waitsOf,
  pageOf,
  positive,
  repoName,
  resolve,
  strings,
};

/** Who last changed the words of a description or a comment, and when: absent while they're as first written. */
export const editedField = (
  named: Named,
  edited: Issues.LastEdit | undefined,
): { last_edited_at?: string | null; edited_by?: string | null } =>
  edited === undefined
    ? {}
    : {
        last_edited_at: iso(edited.at),
        edited_by: loginOf(named, edited.by ?? null),
      };
