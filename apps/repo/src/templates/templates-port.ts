// What the templates aspect reaches outside its own object, as one interface so tests fake it: the
// template's loan, one subrequest, under repo's own seal S(repo, "fork").
import type * as Templates from "./templates.ts";

interface TemplatesPort {
  /**
   * Read repository `source` as a template (its POST /template/lend). A refusal is thrown as the
   * HttpError it carries: 404 for whoever can't read it, 422 when it isn't a template.
   */
  lend(source: number, loan: Templates.Loan): Promise<Templates.Lent>;
}

export type { TemplatesPort as Port };
