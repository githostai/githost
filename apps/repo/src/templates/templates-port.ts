// What the templates aspect reaches outside its own object, as one interface so tests fake it: the
// template's loan and its files in Git LFS, one subrequest each, under repo's own seal S(repo, "fork").
import type * as Lfs from "../lfs/lfs.ts";
import type * as Templates from "./templates.ts";

interface TemplatesPort {
  /**
   * Read repository `source` as a template (its POST /template/lend). A refusal is thrown as the
   * HttpError it carries: 404 for whoever can't read it, 422 when it isn't a template.
   */
  lend(source: number, loan: Templates.Loan): Promise<Templates.Lent>;
  /** Which files in Git LFS repository `source` has (its POST /template/files), its refusal thrown the same way. */
  files(source: number, asked: Templates.Files): Promise<readonly Lfs.Lent[]>;
}

export type { TemplatesPort as Port };
