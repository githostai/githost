// Writing to an agent (components/agents/WriteBox.astro): a message, to it directly, which only the
// two ends and the chain above it read; or a comment that @-mentions it, which delivery carries into
// its session, on the issue or pull request where its work is; or, with nowhere named, a new issue
// assigned to it, which is giving it work. Neither is preferred. The Inbox decides who may message
// it; Repo decides who may write where.

import * as AgentsClient from "@githost/auth/agents-client";
import { agentsByLogins, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { openIssue, repoIssueWrites } from "../repo/collab-writes";
import { goalRepo } from "./transcript-view";
import * as Inbox from "../inbox/read";
import { ApiError } from "../api-error";
import { sendIdOf } from "../sent";
import { sameReaders } from "./readers";
import { onAccount } from "./sessions";

/**
 * Where words to an agent go: the thread its work is on (its newest status's issue or pull request,
 * or a session's goal), or, naming none, a new issue for it in one of the repositories offered.
 * `public` says anyone can read what's written there; null where the page doesn't know, and the box
 * says who can by the repository instead.
 */
export type WriteTo =
  | {
      readonly kind: "thread";
      readonly repo: string;
      readonly number: number;
      readonly public: boolean | null;
    }
  | {
      readonly kind: "open";
      /** Newest worked in first; none when the viewer reads none of them. */
      readonly repos: readonly {
        readonly name: string;
        readonly public: boolean | null;
      }[];
    };

/** What came of a write: a flash for the page's `done` or `failed`. It says what was done: when the agent reads it is OnCard's to say, from its state. */
export type Written =
  | { readonly done: string }
  | {
      readonly failed: string;
      /** Everyone above it now, where that had changed since the box was drawn. */
      readonly readers?: readonly string[] | undefined;
    };

/** The box's `readers` field: the chain its line was drawn from, which a send checks again. */
export const readersField = (chain: readonly string[]): string =>
  chain.join(" ");

/** Said when who can read it has changed since the box was drawn: nothing went. */
const READERS_CHANGED =
  "Not sent: who can read it has changed. Look at the names under your words, then send it again.";

/**
 * Everyone above agent `login` as auth has its chain now, by login, nearest first; null where there's no
 * such agent. 3 calls: the directory by login, the agent's tree, the names.
 */
export async function readersNow(
  s: Services,
  login: string,
): Promise<readonly string[] | null> {
  const dir = await s.directory();
  s.budget.spend("directory agents by login");
  const id = (await agentsByLogins(dir, [login], "retired-too")).get(
    login.toLowerCase(),
  )?.id;
  if (id === undefined) return null;
  const { chain } = await onAccount(s, "auth tree", (a) =>
    AgentsClient.getTree(a, { accountId: id }),
  );
  s.budget.spend("directory names");
  const names = await namedByIds(dir, chain);
  return chain.map(
    (x) =>
      names.agents.get(x)?.login ?? names.accounts.get(x)?.login ?? String(x),
  );
}

/** Whether `text` already @-mentions `login` (`owner/name`), as a whole name. */
export function mentions(text: string, login: string): boolean {
  const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w@/])@${escaped}(?![\\w/-])`, "i").test(text);
}

/**
 * Write to the agent `login` from the box's form: `action` message (`text`: 2 calls), comment (`repo`, `number`, `text`) or
 * open-issue (`repo`, `title`, `text`). It hears what mentions it, so a text that doesn't is
 * prefixed with `@login`. A message from a box that named its readers (`readers`) goes only if they're still who
 * reads it (3 calls more): someone who wrote for three shouldn't reach a fourth unawares. 3 calls: the repository by name, the mentioned's and assignee's ids, the
 * write. Null for another action. A refusal is a `failed`; a server's failure throws.
 */
export async function writeToAgent(
  s: Services,
  login: string,
  form: FormData,
): Promise<Written | null> {
  const field = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const action = field("action");
  if (action !== "message" && action !== "comment" && action !== "open-issue")
    return null;
  const short = login.slice(login.indexOf("/") + 1);
  const text = field("text");
  if (text === "") return { failed: "Write something first." };
  const named = form.get("readers");
  if (action === "message" && typeof named === "string") {
    const now = await readersNow(s, login);
    if (now !== null && !sameReaders(named.split(" ").filter(Boolean), now))
      return { failed: READERS_CHANGED, readers: now };
  }
  if (action === "message")
    try {
      // Written on its own page: what it had sent the writer by then was before them. On its row in a
      // list, only the one question the row shows was (githost#730).
      const shownAt = Number(field("shown"));
      const answers = field("answers");
      const waits = await Inbox.message(
        s,
        { login },
        text,
        {
          ...(Number.isSafeInteger(shownAt) && shownAt > 0 ? { shownAt } : {}),
          ...(/^[\w-]{1,64}$/.test(answers) ? { answers } : {}),
        },
        sendIdOf(form),
      );
      return {
        done:
          waits === undefined
            ? `Sent to ${short}.`
            : `Sent to ${short}, who ${waits}.`,
      };
    } catch (e) {
      if (e instanceof ApiError) return { failed: e.message };
      if (!(e instanceof HttpError) || e.status >= 500) throw e;
      return {
        failed:
          e.status === 404
            ? `${short} can't be reached by you.`
            : `Not sent: ${e.message}.`,
      };
    }
  const body = mentions(text, login) ? text : `@${login} ${text}`;
  const repo = await goalRepo(s, field("repo") === "" ? null : field("repo"));
  if (repo === null) return { failed: "That repository isn't there." };
  try {
    if (action === "comment") {
      const n = Number(field("number"));
      if (!Number.isSafeInteger(n) || n < 1)
        return { failed: "That issue isn't there." };
      await repoIssueWrites(s, repo, n).comment(body, sendIdOf(form));
      return {
        done: `Commented on ${repo.full}#${String(n)}.`,
      };
    }
    const title = field("title");
    if (title === "") return { failed: "Give the issue a title." };
    const n = await openIssue(s, repo, {
      title,
      body,
      assignees: [login],
      labels: [],
      milestone: undefined,
      type: undefined,
      sendId: sendIdOf(form),
    });
    return { done: `Opened ${repo.full}#${String(n)}, assigned to ${short}.` };
  } catch (e) {
    // Its id had posted something before, or can't anymore (lib/repo/send-once.ts): said in full there.
    if (e instanceof ApiError) return { failed: e.message };
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return {
      failed:
        e.status === 404
          ? `You can't write in ${repo.full}.`
          : `Not sent: ${e.message}.`,
    };
  }
}
