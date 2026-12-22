// The wiki-text aspect's types: the Tenant's repositories' wiki pages, as their streams send them, for
// searches across wikis (program#442).

import type { WikiWeights } from "@githost/directory/wiki-pages";
import type * as Directory from "../directory/directory.ts";

/** One page as its repository's stream carries it. */
interface Page {
  readonly repoId: number;
  /** Its file in the wiki's repository, ending .md. */
  readonly path: string;
  readonly title: string;
  /** At most WIKI_PAGE_TEXT characters, its Markdown's words. */
  readonly text: string;
  /** The commit that last changed it, where that's known exactly; null otherwise. */
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
}

/** What narrows a search across wikis. */
interface Narrow {
  /** Only the pages' titles, or only their text. */
  readonly in?: "title" | "text" | undefined;
  /** Only this owner's wikis: a login, any case. */
  readonly owner?: string | undefined;
}

/** A page that matches a search across wikis, and what it's scored from beside the public ones. */
interface Found extends WikiWeights {
  readonly repoId: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly visibility: Directory.Visibility;
  readonly path: string;
  /** Its matches marked (wiki-pages.ts OPEN and CLOSE). */
  readonly title: string;
  /** Its best passage, marked too, with CUT where it stops short of the text. */
  readonly passage: string;
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
}

export type { Found, Narrow, Page };
