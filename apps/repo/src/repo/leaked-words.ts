// A key in what somebody writes on an issue or a pull request (githost#1168): a title, a description, a comment, a review.
// It's looked for once, here, by each route that stores such words, so a page, REST, GraphQL and the tools all meet it, and
// the text is refused before it's stored: once posted, anybody who can read it has the key, and mail and webhooks carry it
// further. A commit is refused the same way (leaked.ts), with the same bypass for a key that isn't real.
//
// Only a key that's new to the text is refused. An old one, from an import or from before this, would otherwise stop
// every later edit, by somebody who didn't write it too, and an edit that takes a key out has to go in.
import type * as Issues from "../issues/issues.ts";
import * as Leaked from "./leaked.ts";
import { JOB_ID, MODS_ID } from "@githost/directory/read";
import type * as Repo from "./repo.ts";

/** One text of a write: where a refusal says the key is ("its title"), what's written now, and what it said before. */
interface Written {
  readonly where: string;
  readonly now: string | null | undefined;
  readonly was?: string | null | undefined;
}

const utf8 = new TextEncoder();

/** The hashes of every key in `text`, githost's own and other services', and whether it holds more than are told apart. */
async function hashesIn(
  text: string,
): Promise<{ hashes: readonly string[]; more: boolean }> {
  const files = [{ path: "", content: utf8.encode(text) }];
  const [own, outside] = await Promise.all([
    Leaked.inFiles("", files),
    Leaked.outsideInFiles("", files),
  ]);
  return {
    hashes: [
      ...(own?.tokens ?? []).map((t) => t.hash),
      ...outside.found.map((k) => k.hash),
    ],
    more: own?.more === true || outside.more,
  };
}

/**
 * Refuses a write whose words hold a key they didn't hold before: githost's own tokens, which are ended, and another
 * service's unless its writer took the bypass or push protection is off. `what` is the write, to whoever made it:
 * "this comment". Awaits, so it goes before the write's own transaction. No call unless it refuses, and then 2 at most.
 */
async function refuseInWords(
  access: Repo.ContextAccess,
  acting: Pick<Issues.Acting, "actor">,
  what: string,
  texts: readonly Written[],
  now: number,
): Promise<void> {
  const files = texts.flatMap((t) =>
    t.now === undefined || t.now === null || t.now === "" || t.now === t.was
      ? []
      : [{ path: t.where, content: utf8.encode(t.now) }],
  );
  if (files.length === 0) return;
  const [own, outside] = await Promise.all([
    Leaked.inFiles("", files),
    Leaked.outsideInFiles("", files),
  ]);
  if (own === null && outside.found.length === 0) return;
  // What the texts said before is read only here, since nearly none holds a key.
  const before = new Set<string>();
  // One with too many to tell apart can still be edited, or nobody could take them out.
  let many = false;
  for (const t of texts)
    if (typeof t.was === "string") {
      const held = await hashesIn(t.was);
      for (const hash of held.hashes) before.add(hash);
      many ||= held.more;
    }
  const tokens = (own?.tokens ?? []).filter((t) => !before.has(t.hash));
  if (own !== null && (tokens.length > 0 || (own.more && !many)))
    throw await Leaked.refusal(
      access,
      { tokens, more: own.more && !many },
      what,
    );
  const { accountId } = acting.actor;
  const refusal = await Leaked.outsideRefusal(
    access,
    {
      found: outside.found.filter((k) => !before.has(k.hash)),
      more: outside.more && !many,
    },
    // A job and a mod have no account to take a bypass with.
    accountId === JOB_ID || accountId === MODS_ID ? null : accountId,
    now,
    what,
  );
  if (refusal !== null) throw refusal;
}

export type { Written };
export { refuseInWords };
