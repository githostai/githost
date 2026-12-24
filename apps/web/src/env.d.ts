/// <reference types="astro/client" />

interface ImportMetaEnv {
  /** This instance's source repository, set at build by `pnpm selfhost` (lib/docs/sections.ts). */
  readonly PUBLIC_SOURCE_REPO?: string;
}

declare namespace App {
  interface Locals {
    /** A /docs address with no page, for pages/-/docs-missing.astro. */
    docsMissing?: string;
    /** A save that didn't happen, with its words, for pages/-/kept.astro (lib/kept-words.ts). */
    kept?: import("./lib/kept-words").Kept;
    /** A form's post with words in it: the account they were kept for (`as`), the one that sent it, and whether those differ (middleware.ts). */
    writing?: { as: string | null; account: number | null; another: boolean };
    /** A form that's posted once (lib/sent.ts): its id, for the page that draws it again (components/SendId.astro). */
    sending?: string;
    /** One that nobody can tell was posted, for pages/-/unsure.astro. */
    unsure?: import("./lib/kept-words").Unsure;
    /** An issue an admin deleted (githost#551), for pages/-/issue-deleted.astro. */
    issueDeleted?: {
      readonly deleted: import("@githost/repo/issues").Deleted;
      /** Who deleted it, by login. */
      readonly by: import("./lib/api").User;
      /** The issue's page, which takes the restore and purge posts. */
      readonly here: string;
      /** Whether the reader may restore it (a repository admin), and purge it now (one who's a person). */
      readonly admin: boolean;
      readonly person: boolean;
      readonly repo: import("./components/RepoHeader.astro").Props;
    };
    /** A job whose run was deleted, for pages/-/run-deleted.astro. */
    runDeleted?: {
      readonly job: import("./lib/api").CiJob;
      readonly repo: import("./components/RepoHeader.astro").Props;
    };
    /** An edit refused because its text changed since, for pages/-/edit-conflict.astro. */
    editConflict?: import("./lib/edit-conflict").EditConflict & {
      /** The page the form posts to. */
      here: string;
      /** The repository it's in; none for a page of an account or the instance. */
      repo?: import("./components/RepoHeader.astro").Props;
    };
    session: string | null;
    me: import("./lib/api").Me | null;
    /** auth and repo for this request: bindings, the viewer's seal, web's claims (lib/services/request.ts). */
    services: import("./lib/services/request").Services;
    /** Unread notifications for the header's dot; null when unknown (platform's count isn't there). */
    unread: number | null;
    /** Set when auth's verify still answered a deploy's changeover after its wait (pages/500.astro's updating). */
    changeover?: boolean;
    /** Set when part of githost didn't answer this page (pages/-/unanswered.astro): what, where its reader may know, and whether it's their own account. */
    silent?: { name: string | null; account: boolean };
    /**
     * Set for a signed-out reader's request in a repository until a page that's kept for everyone is
     * passed on (lib/stranger-pages.ts): its answer says nothing of how it was made.
     */
    unsaid?: boolean;
    /** Set when a limit refused the page view (429): seconds to wait (pages/429.astro). */
    retryAfter?: number;
    /**
     * With retryAfter: which limit refused it, so the 429 page says what happened: one of the signed-in
     * account's, or the address's requests a minute (a stranger, or a sign-in).
     */
    limitedBy?: import("./lib/services/identity").LimitedBy;
    /** With retryAfter: the page that was refused, for the 429 page's "Try again". */
    retryPath?: string;
    /** Set by pages/[org].astro when it serves a user's profile at `/<login>` through
     *  pages/agents/[...name].astro: the profile's own URL, which its forms post to. */
    profileAt?: string;
  }
}

declare module "virtual:docs-search" {
  const index: import("./lib/docs/index-build").SearchIndex;
  export default index;
}

declare module "virtual:icons" {
  /** Each icon file in public/ by a hash of its bytes (astro.config.ts, icons()). */
  const versions: Record<string, string>;
  export default versions;
}
