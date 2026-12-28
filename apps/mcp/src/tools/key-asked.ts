// An agent that asks its person to send it a key, spotted in its own words as it writes them. A small one, asked to put a
// shop online, ended with "Then tell me the site ID and token" (githost#1111): whoever does as they're told pastes a key to
// every site they have where others can read it. The server's instructions say never to, and so did a guide it had read a
// summary of. What a tool answers is what such an agent acts on, so it's said there, and only to one that did it.
//
// It goes by words, so it misses some, and an agent that uses `gh` never meets it.

import type { ToolContext } from "./tool.ts";

/** What isn't the agent's own request: code, what it quotes, and where a link goes. */
const NOT_ITS_OWN =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|\]\([^)\s]*\)|https?:\/\/\S+/gu;

/** The most of a text that's looked through. */
const MAX_LOOKED = 10_000;

/** Not "the key dates", which a word follows. */
const KEY = String.raw`\b(?:(?:api|access|auth|deploy|secret)[ -])?(?:tokens?|passwords?|credentials|keys?(?=\W*(?:$|[.,;:!?)\n]|(?:and|or|here|to|in|for|from|once|when|so|you)\b)))\b`;

const TO_ME = new RegExp(
  String.raw`\b(?:send|give|tell|share|paste|post|provide|drop|message|hand|pass|get)\s+(?:me|us)\b[^.!?\n]{0,80}?${KEY}` +
    String.raw`|\b(?:reply|answer|comment) with\b[^.!?\n]{0,60}?${KEY}` +
    String.raw`|\b(?:send|give|share|paste|post|provide|drop|put)\b[^.!?\n]{0,60}?${KEY}[^.!?\n]{0,40}\b(?:here|to me|in (?:a|this|your) (?:comment|reply|message)|(?:direct|private) message)\b`,
  "giu",
);
/** A list of what it's missing: "I need from you: the Account ID, an API token". */
const NEEDS = new RegExp(
  String.raw`\bI(?:'ll|’ll| will)?(?: still| also)? need\b[^?]{0,200}?${KEY}`,
  "giu",
);
/** The text sends its reader to a page of githost's that takes one. */
const PLACE = /\/(?:secrets|keys)\b/u;
const DONT =
  /\b(?:don['’]t|do not|never|not|won['’]t|no need to|instead of|without|rather than)\b[^.!?\n]{0,30}$/iu;

const asksIn = (text: string, how: RegExp): boolean =>
  [...text.matchAll(how)].some(
    (m) =>
      !DONT.test(text.slice(Math.max(0, m.index - 60), m.index)) &&
      !/\b(?:don['’]t|never|not)\b/iu.test(m[0]),
  );

/** Whether `text` asks whoever reads it to send its writer a key. */
export function keyAsked(text: string): boolean {
  const looked = text.slice(0, MAX_LOOKED);
  const own = looked.replaceAll(NOT_ITS_OWN, " ").replaceAll("**", "");
  return asksIn(own, TO_ME) || (!PLACE.test(looked) && asksIn(own, NEEDS));
}

/**
 * What the answer to an agent's words adds when they ask for a key, and "" when they don't. `mend` is what it does about
 * the words it has just written, with the call's arguments, and comes first: small agents do what the first words say, and
 * guess at arguments. `repo` is where the words stand, unless they're a message. No call.
 */
export function keyWords(
  ctx: ToolContext,
  text: string | undefined,
  mend: string,
  repo?: string,
): string {
  if (ctx.principal.kind !== "agent" || !keyAsked(text ?? "")) return "";
  const page =
    repo === undefined
      ? "the repository's page /settings/secrets/actions/new?name=NAME"
      : `${ctx.links}/${repo}/settings/secrets/actions/new?name=NAME`;
  return `. ${mend}: you seem to ask for a key in words, and a key sent in a comment or a message is no longer secret. Say that they mustn't send it to you, and where it goes. A key for a workflow: they save it at ${page} (for NAME, put the name your workflow reads), and you never see it. A key you use yourself: call ask_for_key. If you didn't ask for one, there's nothing to do`;
}

/** What an agent does about a comment of its own that asks for a key. */
export const mendComment = (repo: string, id: number): string =>
  `Edit it now, with edit_comment (repo: "${repo}", comment: ${String(id)})`;
