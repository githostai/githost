// The documentation's folders, in the order the nav shows them (githost-product's order: a reader
// starts, then runs a program, then uses githost day to day; the reference and operators follow).
// Shared by the pages (prerendered) and search (on demand); no astro:content here, so importing it
// from a server route doesn't bundle the docs into the Worker.

export interface Section {
  /** The folder under docs/, and the first segment of the page's URL. */
  key: string;
  label: string;
}

export const SECTIONS: readonly Section[] = [
  { key: "start", label: "Quickstarts" },
  { key: "program", label: "Programs" },
  { key: "using", label: "Using githost" },
  { key: "api", label: "API" },
  { key: "selfhost", label: "Self-hosting" },
  { key: "contributing", label: "Contributing" },
];

/**
 * Where a /docs path that names a page's file goes, or undefined: `/docs/using/mods.md` goes to the
 * page, since it's what the page's footer names and what people coming from GitHub write (`index.md`
 * is its folder's page).
 */
export function pageOfFile(path: string): string | undefined {
  const bare = path.replace(/^\/docs\/?/, "").replace(/(?:\.html|\/)$/, "");
  if (!/\.md$/i.test(bare)) return undefined;
  const id = bare.replace(/\.md$/i, "").replace(/(?:^|\/)index$/i, "");
  return docsHref(id === "" ? "index" : id);
}

/** A page id's section: its folder, or undefined for docs/index.md and pages at the root. */
export function sectionOf(id: string): Section | undefined {
  const key = id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
  return SECTIONS.find((s) => s.key === key);
}

/** A page's URL from its id (`index` → /docs, `selfhost` → /docs/selfhost). */
export const docsHref = (id: string): string =>
  id === "index" ? "/docs" : `/docs/${id}`;

/** githost's upstream repository: the source link's default. */
export const UPSTREAM_REPO = "https://github.com/githostai/githost";

/**
 * Where this instance's source is browsed (the source and "Suggest a change" links on every docs
 * page). The docs are prerendered, so it's fixed at build: `pnpm selfhost` builds the web UI with
 * PUBLIC_SOURCE_REPO from githost.config.jsonc's `sourceRepo`, and upstream's otherwise.
 */
// Vite replaces import.meta.env at build. When node runs this module directly (apps/web's tests)
// there is none, so it's read as possibly absent.
const buildEnv = (): Partial<ImportMetaEnv> | undefined => import.meta.env;
const fromBuild: string | undefined = buildEnv()?.PUBLIC_SOURCE_REPO;
export const SOURCE_REPO =
  fromBuild !== undefined && fromBuild !== ""
    ? fromBuild.replace(/\/+$/, "")
    : UPSTREAM_REPO;
