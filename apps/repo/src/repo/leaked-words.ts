// A key in what somebody writes on an issue, a pull request or a release (githost#1168): a title, a description, a
// comment, a review, a release's notes, a label, a milestone.
// It's looked for once, here, by each route that stores such words, so a page, REST, GraphQL and the tools all meet it, and
// the text is refused before it's stored: once posted, anybody who can read it has the key, and mail and webhooks carry it
// further. A commit is refused the same way (leaked.ts), with the same bypass for a key that isn't real.
//
// Only a key that's new to the text is refused. An old one, from an import or from before this, would otherwise stop
// every later edit, by somebody who didn't write it too, and an edit that takes a key out has to go in.
import { MAX_LEAKS } from "@githost/lib/leaked";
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

/**
 * Every key in the texts, githost's own and other services'. All of them, where a commit's scan stops at MAX_LEAKS: past
 * so many old ones, a new one would go in unseen. A text's own length bounds it.
 */
async function keysIn(
  files: readonly { readonly path: string; readonly content: Uint8Array }[],
) {
  const [own, outside] = await Promise.all([
    Leaked.inFiles("", files, Infinity),
    Leaked.outsideInFiles("", files, Infinity),
  ]);
  return { own: own?.tokens ?? [], outside: outside.found };
}

/**
 * Refuses a write whose words hold a key they didn't hold before: githost's own tokens, which are ended, and another
 * service's unless its writer took the bypass or push protection is off. `what` is the write, to whoever made it:
 * "this comment". Awaits, so it goes before the write's own transaction. No call unless it refuses, and then 2 at most.
 */
async function refuseInWords(
  access: Repo.ContextAccess,
  acting: { readonly actor: Pick<Repo.Actor, "accountId"> },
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
  const written = await keysIn(files);
  if (written.own.length === 0 && written.outside.length === 0) return;
  // What the texts said before is read only here, since nearly none holds a key.
  const before = new Set<string>();
  for (const t of texts)
    if (typeof t.was === "string") {
      const held = await keysIn([{ path: "", content: utf8.encode(t.was) }]);
      for (const k of [...held.own, ...held.outside]) before.add(k.hash);
    }
  const own = written.own.filter((t) => !before.has(t.hash));
  if (own.length > 0)
    throw await Leaked.refusal(
      access,
      { tokens: own.slice(0, MAX_LEAKS), more: own.length > MAX_LEAKS },
      what,
    );
  const outside = written.outside.filter((k) => !before.has(k.hash));
  const { accountId } = acting.actor;
  const refusal = await Leaked.outsideRefusal(
    access,
    {
      found: outside.slice(0, MAX_LEAKS),
      more: outside.length > MAX_LEAKS,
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
