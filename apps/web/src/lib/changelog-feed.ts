// The changelog as an Atom feed (RFC 4287), for people who'd rather hear what's new than come back to
// look: every entry whole, newest first, built with the page (pages/changelog/feed.atom.ts).
import { newestFirst } from "./changelog.ts";

/** What the feed says of an entry. */
export interface FeedEntry {
  /** The entry's file name, its anchor on the page: what never changes about it. */
  readonly id: string;
  readonly title: string;
  /** yyyy-mm-dd */
  readonly date: string;
  /** Its place within its day, 1 the newest. */
  readonly order: number;
  /** When it was written, UTC. */
  readonly added: string;
  /** Its text as the page renders it. */
  readonly html: string;
  readonly docs?: { readonly href: string; readonly label: string } | undefined;
}

/**
 * Where the feed's links lead. The page is prerendered, so it can't know the address of the githost
 * that serves it, and many readers don't resolve a relative link. Another githost's entries are
 * githost's own, so they're on githost.ai too.
 */
const SITE = "https://githost.ai";

const escaped = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Links and pictures in an entry's text, from the site's root to whole addresses. */
const absolute = (html: string): string =>
  html.replace(/ (href|src)="\/(?!\/)/g, ` $1="${SITE}/`);

const entryXml = (e: FeedEntry): string => {
  const docs =
    e.docs === undefined
      ? ""
      : `<p><a href="${escaped(e.docs.href)}">${escaped(e.docs.label)}</a></p>`;
  return `  <entry>
    <id>tag:githost.ai,2026:changelog/${escaped(e.id)}</id>
    <title>${escaped(e.title.replaceAll("`", ""))}</title>
    <link href="${SITE}/changelog#${escaped(e.id)}"/>
    <updated>${e.added}</updated>
    <content type="html">${escaped(absolute(e.html + docs))}</content>
  </entry>`;
};

/** The feed's XML, of at least one entry (Atom wants to know when a feed last changed). */
export function feedXml(entries: readonly FeedEntry[]): string {
  // One written later can sit below others, on an earlier day, so the feed changed when any last joined it.
  const changed = entries
    .map((e) => e.added)
    .sort()
    .at(-1);
  if (changed === undefined) throw new Error("the changelog has no entries");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:githost.ai,2026:changelog</id>
  <title>githost changelog</title>
  <subtitle>New in githost, newest first.</subtitle>
  <link href="${SITE}/changelog"/>
  <link rel="self" type="application/atom+xml" href="${SITE}/changelog/feed.atom"/>
  <updated>${changed}</updated>
  <author><name>githost</name></author>
${[...entries].sort(newestFirst).map(entryXml).join("\n")}
</feed>
`;
}
