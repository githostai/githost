// The addresses of this githost's own pages in words githost wrote as plain text, such as why a job never started. Any
// other address stays text: the words may name something a person chose, and a link there would look like githost's.

/** A stretch of the words: plain, or an address on this githost, with the path it leads to. */
export interface LinkedPart {
  readonly text: string;
  readonly href: string | undefined;
}

/** `text` split at each address of `origin`'s own. Punctuation that ends a sentence isn't part of one. */
export function ownLinks(text: string, origin: string): LinkedPart[] {
  const out: LinkedPart[] = [];
  let from = 0;
  for (const { 0: found, index } of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const address = found.replace(/[.,;:!?)]+$/, "");
    if (!URL.canParse(address)) continue;
    const url = new URL(address);
    if (url.origin !== origin) continue;
    if (index > from)
      out.push({ text: text.slice(from, index), href: undefined });
    out.push({ text: address, href: url.pathname + url.search + url.hash });
    from = index + address.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), href: undefined });
  return out;
}
