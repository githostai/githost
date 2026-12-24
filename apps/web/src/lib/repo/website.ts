// A repository's website: what a person may type for it, and what its page links.

/**
 * The website a person typed, as it's kept: null for none, `https://` put before one that leaves it out, and
 * undefined for what isn't a page's address.
 */
export function websiteOf(typed: string): string | null | undefined {
  const text = typed.trim();
  if (text === "") return null;
  const full = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)
    ? text
    : "https://" + text;
  return !/\s/.test(full) && websiteLink(full) !== undefined ? full : undefined;
}

/** A repository's website as its page links it: undefined where there's none, or it isn't a page's address. */
export function websiteLink(
  homepage: string | null | undefined,
): { readonly href: string; readonly text: string } | undefined {
  if (homepage === null || homepage === undefined || !URL.canParse(homepage))
    return undefined;
  const { protocol, href } = new URL(homepage);
  return protocol === "https:" || protocol === "http:"
    ? { href, text: href.replace(/^https?:\/\//, "").replace(/\/$/, "") }
    : undefined;
}
