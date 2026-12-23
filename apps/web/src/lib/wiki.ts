// A repository's wiki, as its pages read it (program#395; how it works: docs/contributing/wikis.md).
// The wiki of `owner/x` is the repository `owner/x.wiki`, and its pages are GitHub's:
// a page is a Markdown file on the default branch, addressed by its name, the
// file's name without its ending (`/owner/x/wiki/Product-Status`), unique across the folders that may
// hold the files. Its title is that name with hyphens read as spaces. `Home` is the front page;
// `_Sidebar.md` and `_Footer.md` are the wiki's own. Pure functions over what the pages already
// read (the page's rendered HTML, the sidebar's source, the wiki's file list), so they cost no call
// of their own.
import {
  bareName,
  endingOf,
  FOOTER,
  HOME,
  isPageFile,
  nameOfFile,
  nameOfTitle,
  type Resolved,
  resolveLink,
  SIDEBAR,
  titleOf,
  WikiIndex,
} from "@githost/repo/wiki-links";
import { repoPath } from "./format.ts";

// The name rules are the Repo object's (apps/repo/src/wiki/wiki-links.ts), so the pages, saves and
// MCP read a name alike; re-exported for the pages that import them from here.
export {
  bareName,
  endingOf,
  FOOTER,
  HOME,
  isPageFile,
  nameOfFile,
  nameOfTitle,
  resolveLink,
  SIDEBAR,
  titleOf,
  WikiIndex,
};
export type { Resolved };

/** Whether a page's name can be a file's: with `.md`, at most 255 bytes, or the wiki can't be cloned. */
export const fits = (name: string): boolean =>
  new TextEncoder().encode(`${name}.md`).length <= 255;

/** Why a new page's name can't be used, or undefined when it can (GitHub's rule: no slash in a title). */
export function nameProblem(title: string): string | undefined {
  const t = title.trim();
  if (t.includes("/"))
    return "A page's title can't have a slash. Pages are organized in the sidebar.";
  // `.md` alone too: the name is what's before it, and a file called `.md` is no page.
  if (nameOfTitle(t) === "") return "Give the page a title.";
  if (t.startsWith("_"))
    return "A title starting with _ is the wiki's own (_Sidebar, _Footer).";
  if (!fits(nameOfTitle(t))) return "That title is too long.";
  return undefined;
}

/** Whether an edit's form gives the page another name: its title typed differently. */
export const renames = (from: string, typed: string): boolean =>
  nameOfTitle(typed) !== nameOfTitle(titleOf(from));

/** The repository that holds `repo`'s wiki. */
export const wikiRepo = (repo: string): string => `${repo}.wiki`;

/** Whether `owner/name` is a wiki's own repository: no other can be named so (lib/repo/settings.ts). */
export const isWikiRepo = (repo: string): boolean => /\.wiki$/i.test(repo);

/** How to publish a branch of a wiki, such as what an agent left there. */
export const PUBLISH_GUIDE = "/docs/using/wikis#publish-what-an-agent-left";

const seg = (name: string) => encodeURIComponent(name === "" ? HOME : name);
/** Whether a name is the wiki's own sidebar or footer: written like a page, and shown on every one. */
export const isOwn = (name: string): boolean =>
  name === SIDEBAR || name === FOOTER;
/** The URL of a page: `/owner/x/wiki/Product-Status`; Home is the wiki's own root, where its sidebar and footer read too. */
export function wikiPath(repo: string, name = HOME): string {
  const base = `${repoPath(repo)}/wiki`;
  return name === HOME || name === "" || isOwn(name)
    ? base
    : `${base}/${seg(name)}`;
}
/** A page's own views: its history and its edit form, as GitHub's `/wiki/<Name>/_history`. */
export const wikiView = (
  repo: string,
  name: string,
  view: "_history" | "_edit",
): string => `${repoPath(repo)}/wiki/${seg(name)}/${view}`;
/** One edit to a page, read as what it changed. */
export const wikiEditPath = (repo: string, name: string, sha: string): string =>
  `${repoPath(repo)}/wiki/${seg(name)}/_compare/${encodeURIComponent(sha)}`;
/** An edit from a list of the whole wiki's, which doesn't say which page it changed. */
export const wikiChangePath = (repo: string, sha: string): string =>
  `${repoPath(repo)}/wiki/_compare/${encodeURIComponent(sha)}`;
/** A page's file as its record's links carry it once the page is gone, when no list says where it was. */
export const withFile = (path: string, file: string | undefined): string =>
  file === undefined
    ? path
    : `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams({ file }).toString()}`;
/** Two versions of a page, older first, as GitHub's `/wiki/<Name>/_compare/<a>...<b>`. */
export const wikiComparePath = (
  repo: string,
  name: string,
  from: string,
  to: string,
): string => `${repoPath(repo)}/wiki/${seg(name)}/_compare/${from}...${to}`;
/** A page as it was at a commit, as GitHub's `/wiki/<Name>/<sha>`. */
export const wikiVersionPath = (
  repo: string,
  name: string,
  sha: string,
): string => `${repoPath(repo)}/wiki/${seg(name)}/${sha}`;
export const wikiNewPath = (repo: string, name?: string): string =>
  `${repoPath(repo)}/wiki/_new${name === undefined ? "" : `?${new URLSearchParams({ name }).toString()}`}`;
/** Where a link to a page nobody has written goes: to start it, or to say so to a reader. */
const unwrittenPath = (
  o: { repo: string; canWrite: boolean },
  name: string,
): string => (o.canWrite ? wikiNewPath : wikiPath)(o.repo, name);
export const wikiPagesPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_pages`;
export const wikiRecentPath = (repo: string): string =>
  `${repoPath(repo)}/wiki/_history`;

export type WikiView =
  | "read"
  | "edit"
  | "history"
  | "compare"
  | "version"
  | "new"
  | "recent"
  | "change"
  | "pages";
/** The wiki's own views, and a page's, from a URL's segments; null for an address that's none of them. */
export interface WikiRoute {
  name: string;
  view: WikiView;
  arg: string | undefined;
  /** A link written as a file's path (`product/Product-Plan.md`, as a page's relative links render): read at the page's own address. */
  moved?: true;
}
export function routeOf(param: string | undefined): WikiRoute | null {
  const parts = (param ?? "").split("/").filter((p) => p !== "");
  const [first, second, third] = parts;
  if (first === undefined) return { name: HOME, view: "read", arg: undefined };
  const last = parts.at(-1) ?? first;
  if (
    parts.length === 2 &&
    !first.startsWith("_") &&
    second !== undefined &&
    /^[0-9a-f]{40}$/.test(second)
  )
    return {
      name: bareName(first),
      view: "version",
      arg: second,
    };
  if (
    parts.length > 1 &&
    parts.every((p) => !p.startsWith("_") && p !== "." && p !== "..")
  )
    return {
      name: bareName(last),
      view: "read",
      arg: undefined,
      moved: true,
    };
  if (parts.length === 1 && first === "_new")
    return { name: HOME, view: "new", arg: undefined };
  if (parts.length === 1 && first === "_history")
    return { name: HOME, view: "recent", arg: undefined };
  // An edit by its commit alone: the page finds which of the wiki's pages it's of.
  if (parts.length === 2 && first === "_compare" && /^[0-9a-f]{40}$/.test(last))
    return { name: HOME, view: "change", arg: last };
  if (parts.length === 1 && first === "_pages")
    return { name: HOME, view: "pages", arg: undefined };
  if (first.startsWith("_") && !(isOwn(first) && second !== undefined))
    return null;
  const name = bareName(first);
  if (second === undefined)
    return isPageFile(first)
      ? { name, view: "read", arg: undefined, moved: true }
      : { name, view: "read", arg: undefined };
  if (parts.length === 2 && second === "_edit")
    return { name, view: "edit", arg: undefined };
  if (parts.length === 2 && second === "_history")
    return { name, view: "history", arg: undefined };
  // Without versions it's where a page's history sends the two it chose.
  if (parts.length <= 3 && second === "_compare")
    return { name, view: "compare", arg: third };
  return null;
}

const escape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** What `[[link]]` shows rather than links to: GitHub's PNG, JPEG and GIF, and the other images raw serves as images. */
const IMAGE = /\.(?:png|jpe?g|gif|svg|webp|avif)$/i;
/** An address with a scheme (`https:`, `data:`), or one from the site's root or another host. */
const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** `rel` from the folder `dir`, with `.` and `..` read; undefined for one that climbs out of the wiki. */
function joinPath(dir: string, rel: string): string | undefined {
  const out = dir === "" ? [] : dir.split("/");
  for (const s of rel.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (out.pop() === undefined) return undefined;
    } else out.push(s);
  }
  return out.join("/");
}

/** The folder a wiki file is in: "" for the root, and for none. */
const dirOf = (file: string | undefined): string =>
  file === undefined || !file.includes("/")
    ? ""
    : file.slice(0, file.lastIndexOf("/"));

/**
 * The wiki's file a page's image names. A path is read from the page's own folder first, then from
 * the wiki's root, where GitHub reads it (a page's address there has no folder, so every page's
 * relative images are the root's). One starting with `/` is the root's only. Where neither is a
 * file, the first, so the image is missing as written.
 */
export function imageFile(
  src: string,
  file: string | undefined,
  paths: ReadonlySet<string>,
): string | undefined {
  const path = src.replace(/[?#].*$/, "");
  const tries = path.startsWith("/")
    ? [joinPath("", path)]
    : [joinPath(dirOf(file), path), joinPath("", path)];
  const found = tries.filter((t): t is string => t !== undefined && t !== "");
  return found.find((t) => paths.has(t)) ?? found[0];
}

/** Where a page's images come from: the raw file's address, with `{path}` in it, and the page's own file. */
export interface ImagesAt {
  raw: string;
  file: string | undefined;
}

const rawOf = (raw: string, path: string): string =>
  raw.replace("{path}", path.split("/").map(encodeURIComponent).join("/"));

/**
 * The `<img>`s of a page's rendered HTML, each sent to the wiki's file it names ({@link imageFile}).
 * The engine sends a relative image to the raw file beside the page; one that isn't there but is at
 * the root goes there instead. A preview arrives unresolved, so a relative address is read here.
 */
function wikiImages(
  html: string,
  o: { index: WikiIndex; images: ImagesAt },
): string {
  const [prefix = "", suffix = ""] = o.images.raw.split("{path}");
  return html.replace(
    /(<img\b[^>]*?\bsrc=")([^"]*)(")/gi,
    (all, pre: string, src: string, post: string) => {
      const url = src.replace(/&amp;/g, "&");
      let rel: string;
      if (prefix !== "" && url.startsWith(prefix) && url.endsWith(suffix)) {
        const at = decodeURIComponent(
          url.slice(prefix.length, url.length - suffix.length),
        );
        if (o.index.paths.has(at)) return all;
        const dir = dirOf(o.images.file);
        if (dir === "" || !at.startsWith(`${dir}/`)) return all;
        rel = at.slice(dir.length + 1);
      } else if (
        ABSOLUTE.test(url) ||
        url.startsWith("/") ||
        url.startsWith("#") ||
        url === ""
      ) {
        return all;
      } else rel = url;
      const file = imageFile(rel, o.images.file, o.index.paths);
      return file === undefined
        ? all
        : `${pre}${escape(rawOf(o.images.raw, file))}${post}`;
    },
  );
}

/**
 * `[[image.png]]` and `[[image.png|alt=words]]`, GitHub's image link: the image, from the wiki's
 * file ({@link imageFile}) or an `http(s)` address as written. Its other options (`frame`,
 * `width=`) are left out.
 */
function imageLink(
  target: string,
  words: string | undefined,
  o: { index: WikiIndex; images: ImagesAt },
): string | undefined {
  const t = target.trim();
  if (!IMAGE.test(t.replace(/[?#].*$/, ""))) return undefined;
  let src: string;
  if (/^https?:\/\//i.test(t)) src = t;
  else if (ABSOLUTE.test(t)) return undefined;
  else {
    const file = imageFile(t, o.images.file, o.index.paths);
    if (file === undefined) return undefined;
    src = rawOf(o.images.raw, file);
  }
  const alt = (words ?? "")
    .split(",")
    .map((w) => w.trim())
    .find((w) => w.startsWith("alt="))
    ?.slice(4);
  // Already HTML text: only a quote could end the attribute.
  return `<img src="${escape(src)}" alt="${(alt ?? "").replace(/"/g, "&quot;")}">`;
}

/**
 * `[[Page]]` and `[[Page|words]]` in a page's rendered HTML, made links: to the page when it's
 * written, and a quiet link that starts it when it isn't (`wk-new`). Someone who can't write it gets
 * the page's own address instead, which says it isn't written. A folder in the link is left out: a
 * page is found by its name, wherever its file is. `[[image.png]]` shows the image, and every
 * image is sent to the wiki's file it names. Text inside code, a pre or a link is left alone. The
 * engine renders the page as a README (sanitized), so the brackets arrive as text, with `|` as
 * written.
 */
export function wikiLinks(
  html: string,
  o: { repo: string; index: WikiIndex; canWrite: boolean; images: ImagesAt },
): string {
  let depth = 0; // inside <code>, <pre> or <a>
  return wikiImages(html, o).replace(
    /(<\/?(?:code|pre|a)\b[^>]*>)|([^<]+)/gi,
    (all, tag: string | undefined, text: string | undefined) => {
      if (tag !== undefined) {
        depth += tag.startsWith("</") ? -1 : 1;
        return tag;
      }
      if (depth > 0 || text === undefined || !text.includes("[[")) return all;
      return text.replace(
        /\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g,
        (_, target: string, words: string | undefined) => {
          const plain = target.replace(/&amp;/g, "&");
          const image = imageLink(plain, words, o);
          if (image !== undefined) return image;
          const shown = words ?? plain.trim();
          const r = resolveLink(plain, o.index);
          if ("name" in r)
            return `<a class="wk-link" href="${escape(wikiPath(o.repo, r.name))}">${shown}</a>`;
          return `<a class="wk-link wk-new" href="${escape(unwrittenPath(o, r.missing))}" title="Not written yet${o.canWrite ? ": create it" : ""}">${shown}</a>`;
        },
      );
    },
  );
}

/** One entry of the wiki's navigation: a page (or a link out), with the pages nested under it. */
export interface NavItem {
  label: string;
  /** Empty for a label that groups without linking. */
  href: string;
  /** The page it is, when it's a page of this wiki. */
  name: string | undefined;
  kids: NavItem[];
}
export interface NavGroup {
  /** The group's heading; undefined for the items before any heading. */
  label: string | undefined;
  items: NavItem[];
}

/**
 * `_Sidebar.md` read as navigation: a heading is a group, a list item that's a link
 * is an entry (`[[Page]]`, `[[Page|words]]` or `[words](Page-Name)`), and a nested list is the
 * pages under it, a section that opens: the sidebar is how a wiki is organized, as on GitHub.
 * Lines that are neither are left out. Undefined when it has no entries at all, so the page lists
 * the wiki's pages instead.
 */
export function sidebarNav(
  src: string,
  o: { repo: string; index: WikiIndex; canWrite: boolean },
): NavGroup[] | undefined {
  const groups: NavGroup[] = [{ label: undefined, items: [] }];
  const stack: { indent: number; item: NavItem }[] = [];
  let entries = 0;
  for (const line of src.split(/\r?\n/)) {
    const head =
      /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line) ?? /^\*\*(.+)\*\*\s*$/.exec(line);
    if (head !== null) {
      groups.push({ label: (head[1] ?? "").replace(/[*_`]/g, ""), items: [] });
      stack.length = 0;
      continue;
    }
    const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (li === null) continue;
    const indent = (li[1] ?? "").replace(/\t/g, "    ").length;
    const body = (li[2] ?? "").trim();
    const wiki = /^\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/.exec(body);
    const md = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(body);
    let item: NavItem | undefined;
    if (wiki !== null) {
      const target = wiki[1] ?? "";
      const r = resolveLink(target, o.index);
      const name = "name" in r ? r.name : r.missing;
      item = {
        label: wiki[2] ?? target.trim(),
        href: "name" in r ? wikiPath(o.repo, name) : unwrittenPath(o, name),
        name,
        kids: [],
      };
    } else if (md !== null) {
      const url = md[2] ?? "";
      const local = !/^[a-z]+:|^\/|^#/i.test(url);
      const name = local
        ? (o.index.find(decodeURIComponent(url)) ??
          nameOfTitle(decodeURIComponent(url)))
        : undefined;
      item = {
        label: md[1] ?? url,
        href: name !== undefined ? wikiPath(o.repo, name) : url,
        name,
        kids: [],
      };
    } else if (body !== "") {
      // A plain item with a list under it is a section's label: it groups, it doesn't link.
      item = {
        label: body.replace(/[*_`]/g, ""),
        href: "",
        name: undefined,
        kids: [],
      };
    }
    if (item === undefined) continue;
    entries += item.href === "" ? 0 : 1;
    while (stack.length > 0 && (stack.at(-1)?.indent ?? -1) >= indent)
      stack.pop();
    const parent = stack.at(-1)?.item;
    if (parent !== undefined) parent.kids.push(item);
    else groups.at(-1)?.items.push(item);
    stack.push({ indent, item });
  }
  if (entries === 0) return undefined;
  return groups.filter((g) => g.items.length > 0);
}

/**
 * The wiki without a sidebar: Home, then every page by title, as GitHub lists a wiki's pages. Not
 * by recent edits: a list that reorders itself every time someone writes can't be learned.
 */
export function pagesNav(index: WikiIndex, repo: string): NavGroup[] {
  const item = (n: string): NavItem => ({
    label: titleOf(n),
    href: wikiPath(repo, n),
    name: n,
    kids: [],
  });
  const rest = index.names
    .filter((n) => n !== HOME)
    .sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
  const items = [
    ...(index.files.has(HOME) ? [item(HOME)] : []),
    ...rest.map(item),
  ];
  return items.length === 0 ? [] : [{ label: undefined, items }];
}

/** Previous and next in the navigation's reading order, for the foot of a page. */
export function neighbors(
  groups: readonly NavGroup[],
  name: string,
): { prev: NavItem | undefined; next: NavItem | undefined } {
  const flat: NavItem[] = [];
  const walk = (items: readonly NavItem[]) => {
    for (const i of items) {
      if (
        i.name !== undefined &&
        i.href !== "" &&
        !i.href.includes("/wiki/_new")
      )
        flat.push(i);
      walk(i.kids);
    }
  };
  for (const g of groups) walk(g.items);
  const at = flat.findIndex((i) => i.name === name);
  if (at < 0) return { prev: undefined, next: undefined };
  return { prev: flat[at - 1], next: flat[at + 1] };
}

/** Whether an entry holds the current page, so its section opens. */
export const holds = (item: NavItem, name: string): boolean =>
  item.name === name || item.kids.some((k) => holds(k, name));

/** A page's Markdown with its links to `from` giving `to`: `[[From]]`, `[[From|words]]` and `[words](From)`. */
export function renameLinks(src: string, from: string, to: string): string {
  const is = (target: string) =>
    nameOfTitle(target).toLowerCase() === from.toLowerCase();
  return src
    .replace(
      /\[\[([^\]|]+?)(\|[^\]]+)?\]\]/g,
      (all, target: string, words: string | undefined) =>
        is(target) ? `[[${titleOf(to)}${words ?? ""}]]` : all,
    )
    .replace(
      /\]\(([^)\s#]+)(#[^)\s]*)?\)/g,
      (all, url: string, hash: string | undefined) => {
        if (/^[a-z]+:|^\//i.test(url) || !URL.canParse(url, "http://x/"))
          return all;
        let path: string;
        try {
          path = decodeURIComponent(url);
        } catch {
          return all;
        }
        if (!is(path)) return all;
        const folder = url.slice(0, url.lastIndexOf("/") + 1);
        return `](${folder}${encodeURIComponent(to)}${endingOf(url)}${hash ?? ""})`;
      },
    );
}

/** The files a wiki holds that were written as pages in a format githost doesn't show. */
export const otherFormats = (paths: readonly string[]): string[] =>
  paths.filter((p) =>
    /\.(?:textile|rst|rest|asciidoc|adoc|asc|mediawiki|wiki|org|creole|pod|rdoc)$/i.test(
      p,
    ),
  );
