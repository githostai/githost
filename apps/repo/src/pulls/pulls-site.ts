// Whether a pull request changes a website, and whether nothing on githost puts that online (githost#1111).
// The first alone asks its agent what it guessed, since people will see that (githost#1166).
// The second is for somebody whose agent made them a page: they can take a merged one for a page that others can see, and
// small agents never say that it isn't. So whoever opens the pull request hears it in the answer (mcp's open_pull_request),
// while they can still tell their person.
//
// It's said only where it's true as far as githost can see. Each of these keeps it quiet: a deployment, whatever became
// of it; a mirror, whose other side may have a host watching; a host that a copy from GitHub found there; and a workflow
// that has run on an event a site is put online by, or that this pull request changes, since a workflow can deploy
// without saying so. A host that watches from outside can't be seen from here, so what's asked of the agent is a question.
//
// Rows: one by key or index for each.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import * as GithubImportSql from "../github-import/github-import-sql.ts";
import * as MirrorSql from "../mirror/mirror-sql.ts";
import * as OverlapsSql from "../overlaps/overlaps-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Pulls from "./pulls.ts";

/** What a site's pages, their templates and their looks are written in, and little else is. */
const PAGE =
  /\.(?:html?|css|s[ac]ss|less|astro|svelte|vue|mdx|njk|liquid|hbs|handlebars|mustache|ejs|pug|twig|erb|haml|gohtml|jinja)$/i;

/**
 * What a page may use, and much else does too: its script, its data, its pictures, or the text it's built from. A
 * calendar's whole page can be one script, so changing it changes the site, where the repository has a page.
 */
const USED = /\.(?:md|m?js|[jt]sx|ts|json|csv|svg|png|jpe?g|gif|webp|avif)$/i;
/** Of those, what no page shows: a package's own files, settings, types, tests, and what a README or its like says. */
const UNSEEN =
  /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|[A-Z_-]+\.md)$|\.(?:config|test|spec|d)\.[^./]+$/;

/** The events a workflow puts a site online by. */
const DEPLOYS_ON = ["push", "release", "schedule", "workflow_dispatch"];

/** Whether anything here may put a site online. */
const mayBeOnline = (sql: SqlStorage): boolean =>
  DeploymentsSql.any(sql) ||
  MirrorSql.select(sql) !== undefined ||
  (GithubImportSql.select(sql)?.site ?? null) !== null ||
  CiRunsSql.ranOn(sql, DEPLOYS_ON);

/** A pull whose changes githost can't tell, or that aren't to the site as it is. */
const NO_SITE: Pulls.Site = { changes: "no", offline: false };

/**
 * Whether `pull`, just opened, changes a website into the default branch, and whether nothing here puts that online.
 * `changes` is "if-a-page" where that hangs on whether the repository has a page that may use what it changes, which
 * whoever asks looks up. The paths are those its branch's push measured, so for a fork's, or a branch whose measure isn't
 * in yet, it's always "no".
 */
export function siteOf(
  context: Repo.Context,
  pull: { readonly head: Pulls.Branch; readonly base: Pulls.Branch },
): Pulls.Site {
  const { sql, entity } = context;
  if (
    pull.head.repoId !== entity.repoId ||
    pull.base.ref !== entity.defaultBranch
  )
    return NO_SITE;
  const row = OverlapsSql.selectBranch(sql, "refs/heads/" + pull.head.ref);
  if (row === undefined || row.headOid !== pull.head.oid) return NO_SITE;
  const changes = row.paths.some((p) => PAGE.test(p))
    ? "yes"
    : row.paths.some((p) => USED.test(p) && !UNSEEN.test(p))
      ? "if-a-page"
      : "no";
  if (changes === "no") return NO_SITE;
  return {
    changes,
    offline:
      !row.paths.some((p) => /^\.git(?:hub|host)\/workflows\//.test(p)) &&
      !mayBeOnline(sql),
  };
}
