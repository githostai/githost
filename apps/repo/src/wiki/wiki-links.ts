// A wiki's pages by name, as GitHub addresses them: a page is a Markdown
// file (PAGE_FILE), named by the file's name without its ending (`product/Product-Status.md` is `Product-Status`),
// wherever its folder. Its title is the name with hyphens read as spaces. `Home` is the front page;
// `_Sidebar.md` and `_Footer.md` are the wiki's own, never listed as pages.
//
// The one statement of those rules, shared by the Repo object's page index and saves, MCP's
// save_wiki_page and the web's pages (githost/wiki wrote them, apps/web's lib/wiki.ts; lifted here so
// each reads names alike). Pure functions over a file list the caller already holds: no call of their own.

/** Files the wiki keeps for itself: read, never listed as pages. */
const SIDEBAR = "_Sidebar";
const FOOTER = "_Footer";
const HOME = "Home";

/** How a Markdown file's name ends, as GitHub's wikis read them. A new page's is `.md`. */
const PAGE_FILE = /\.(?:md|markdown|mdown|mkdn?)$/i;

/** Whether a file is Markdown by its name: a page, or one of the wiki's own files. */
const isPageFile = (path: string): boolean => PAGE_FILE.test(path);

/** A Markdown file's name without its folder and ending; any other name without its folder. */
const bareName = (path: string): string =>
  (path.split("/").at(-1) ?? path).replace(PAGE_FILE, "");

/** A Markdown file's ending as written (`.md`, `.markdown`), or "" for a name without one. */
const endingOf = (path: string): string => PAGE_FILE.exec(path)?.[0] ?? "";

/** The page a file is (its name), or undefined for a file that isn't a page (an image, `_Sidebar.md`). */
function nameOfFile(path: string): string | undefined {
  if (!isPageFile(path)) return undefined;
  const name = bareName(path);
  return name === "" || name.startsWith("_") ? undefined : name;
}

/** A page's title as people read it: its name, with GitHub's hyphens read as spaces. */
const titleOf = (name: string): string => name.replace(/-/g, " ");

/** The name a title or a link's target is written as: spaces become hyphens, a folder and a file's ending drop. */
const nameOfTitle = (title: string): string =>
  bareName(title.trim()).trim().replace(/\s+/g, "-");

const fold = (name: string): string => name.toLowerCase();

/**
 * The wiki's pages by name, each to its file: one walk of a file list. A name is unique across
 * folders (#395); where two files share one anyway, the one nearer the root wins, then a `.md`, then
 * the first by path, so the answer doesn't change from read to read.
 */
class WikiIndex {
  readonly files: ReadonlyMap<string, string>;
  /** `_Sidebar.md` and `_Footer.md`, wherever they are (the root's first). */
  readonly own: ReadonlyMap<string, string>;
  /** Every file in the wiki, pages or not: where an image a page shows is. */
  readonly paths: ReadonlySet<string>;
  private readonly folded: ReadonlyMap<string, string>;

  constructor(paths: readonly string[]) {
    this.paths = new Set(paths);
    const files = new Map<string, string>();
    const own = new Map<string, string>();
    // Nearer the root first, then a `.md` before another ending.
    const rank = (p: string): number =>
      p.split("/").length * 2 + (/\.md$/i.test(p) ? 0 : 1);
    const order = paths
      .filter(isPageFile)
      .sort((a, b) =>
        rank(a) !== rank(b) ? rank(a) - rank(b) : a < b ? -1 : a > b ? 1 : 0,
      );
    for (const p of order) {
      const base = bareName(p);
      if (base === SIDEBAR || base === FOOTER) {
        if (!own.has(base)) own.set(base, p);
        continue;
      }
      const name = nameOfFile(p);
      if (name !== undefined && !files.has(name)) files.set(name, p);
    }
    const folded = new Map<string, string>();
    for (const n of files.keys()) {
      const k = fold(n);
      if (!folded.has(k)) folded.set(k, n);
    }
    this.files = files;
    this.own = own;
    this.folded = folded;
  }

  /** Every page's name. */
  get names(): string[] {
    return [...this.files.keys()];
  }

  /** The page a name or title means: exactly, else as GitHub reads it (spaces as hyphens, any case). */
  find(target: string): string | undefined {
    const want = nameOfTitle(target);
    if (this.files.has(want)) return want;
    return this.folded.get(fold(want));
  }

  /** The file holding a page; a page not written yet would be `<Name>.md` at the root. */
  fileOf(name: string): string {
    return this.files.get(name) ?? `${name}.md`;
  }
}

/** Where `[[target]]` goes: the page it names, by name as GitHub resolves it, or one not written yet. */
type Resolved = { readonly name: string } | { readonly missing: string };

function resolveLink(target: string, index: WikiIndex): Resolved {
  const want = nameOfTitle(target);
  if (want === "" || want === HOME) return { name: HOME };
  const found = index.find(want);
  return found !== undefined ? { name: found } : { missing: want };
}

export type { Resolved };
export {
  FOOTER,
  HOME,
  SIDEBAR,
  WikiIndex,
  bareName,
  endingOf,
  isPageFile,
  nameOfFile,
  nameOfTitle,
  resolveLink,
  titleOf,
};
