// What a repository's Project items need outside it (project-items-ops.ts): the call that tells a
// Project an issue or pull request it holds as an item changed. The Worker's own (ports.ts), or a
// test's fake.
import type * as Projects from "../projects/projects.ts";

/** An issue or pull request as a Project's item copies it (projects.ts FactsTold). */
type ProjectFactsTold = Projects.FactsTold;

interface ProjectFactsPort {
  /**
   * Tell Project `projectId` its item for this issue changed: one call (PUT /items/facts, S(repo,
   * project-facts)): the item's id there, and its Status. "gone": the Project, or its item for the issue, is no more.
   */
  tell(
    projectId: number,
    told: ProjectFactsTold,
  ): Promise<Projects.FactsAnswer | "gone">;
  /**
   * Tell Project `projectId` its item's issue was deleted (PUT /items/deleted, the same claim): one
   * call. The item is kept out of sight there until it's restored (`tell`) or purged. "gone": the
   * Project is no more.
   */
  deleted(
    projectId: number,
    told: Projects.DeletedTold,
  ): Promise<"told" | "gone">;
  /**
   * Offer Project `projectId` an issue it hasn't, as it adds from here by itself: one call (PUT
   * /items/offer, S(repo, project-facts)): its item, or null where no filter takes it. "gone": the
   * Project is no more.
   */
  offer(
    projectId: number,
    told: ProjectFactsTold,
  ): Promise<Projects.OfferAnswer | "gone">;
  /**
   * After a recovery to an earlier moment, ask Project `projectId` what it holds from here, a page, and
   * name what isn't here any more: one call (PUT /items/held, the same claim). "gone": the Project is no more.
   */
  held(
    projectId: number,
    ask: Projects.HeldAsk,
  ): Promise<Projects.HeldAnswer | "gone">;
}

export type { ProjectFactsPort as Port, ProjectFactsTold as Told };
