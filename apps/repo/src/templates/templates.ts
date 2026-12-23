// The templates aspect's types. A template is a repository marked as one (the setting `isTemplate`);
// a repository started from it gets its files and none of its history (templates-ops.ts).
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";

/**
 * The most branches a repository starts with. Each is a ref, its log and its commit's writer, written
 * in one transaction (templates-actor.ts `rows`); a template with more is copied by its default branch.
 */
const MAX_BRANCHES = 250;

/** One of the template's branches, at the tip it's copied from. */
interface TemplateHead {
  /** Without refs/heads/. */
  readonly name: string;
  readonly oid: Repo.Oid;
}

/** What a create says of its template. */
interface TemplateAsk {
  readonly id: number;
  /** "owner/name", as its caller found it: what the new repository says it starts from. */
  readonly name: string;
  /** Every branch, or the default one alone. */
  readonly everyBranch: boolean;
}

/** POST /template/lend's body: who reads the template, and what of it. */
interface TemplateLoan {
  readonly everyBranch: boolean;
  /**
   * The caller's own claims, when they ask now: the template decides as them. Null when the copy
   * runs later: then `reader`, as their account stands, within what they asked with.
   */
  readonly caller: ClaimsPrincipal | null;
  readonly reader: Acts.Def | null;
  /** The commits to copy, as an earlier loan answered them: each still the template's to give. */
  readonly heads: readonly TemplateHead[] | null;
}

/** Its answer. */
interface TemplateLent {
  readonly defaultBranch: string;
  readonly heads: readonly TemplateHead[];
  /** Whom it was read for, and what let them: what a later loan is judged by. */
  readonly reader: Acts.Def;
  /** Its live packs' keys, and their size in all. */
  readonly keys: readonly string[];
  readonly objects: number;
  readonly bytes: number;
}

/** POST /template/files's body: files in Git LFS, by their SHA-256s, and whom they're for. */
interface TemplateFiles {
  readonly reader: Acts.Def;
  readonly named: readonly string[];
}

/** What construction takes: the template as it was lent for the create, and who makes the repository. */
interface TemplateInit {
  readonly source: number;
  /** "owner/name", as the create named it. */
  readonly name: string;
  readonly everyBranch: boolean;
  readonly heads: readonly TemplateHead[];
  readonly reader: Acts.Def;
}

/** What GET / says of it, to whoever can write here: the template may be one others can't read. */
interface TemplateStarting {
  readonly from: { readonly id: number; readonly name: string };
  readonly everyBranch: boolean;
  readonly state: "copying" | "failed";
  /** Why it failed, in a sentence; null while it's copying. */
  readonly why: string | null;
}

export type {
  TemplateAsk as Ask,
  TemplateFiles as Files,
  TemplateHead as Head,
  TemplateInit as Init,
  TemplateLent as Lent,
  TemplateLoan as Loan,
  TemplateStarting as Starting,
};
export { MAX_BRANCHES };
