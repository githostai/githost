// One Project field's value on one issue or pull request, chosen from its sidebar
// (components/collab/SideProjects.astro and pages/[owner]/[repo]/issues/[n]/projects/[project]/fields):
// the field's options, which one the item has now, and the write that changes it. Only a single select
// for now, which is what Status is. A field is named by its id, or `status` for the Project's own
// Status, so the sidebar needs no read of a Project's fields to link to it.
import { HttpError } from "@githost/lib/http-error";
import type { FieldVal, ProjectVal } from "@githost/repo/projects";
import * as ProjectItemsClient from "@githost/repo/project-items-client";
import * as ProjectsClient from "@githost/repo/projects-client";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { onProject } from "./on-project";

/** The field the sidebar's Status names: the Project's single select called Status. */
export const STATUS = "status";

/** What the sidebar's menu and its page show: the Project, the field, the item and its value. */
export interface FieldChoice {
  readonly project: ProjectVal;
  readonly field: FieldVal;
  readonly itemId: number;
  /** The option it has now, where the repository's copy says (Status); undefined where it doesn't. */
  readonly current: string | null | undefined;
}

/**
 * The field `field` (an id, or `status`) of Project `projectId`, for issue `number` of the repository,
 * or undefined where the Project isn't one the viewer reads, the field isn't a single select, or the
 * issue isn't in it. Calls: the Project's fields (1) and the issue's place in it (1), together.
 */
export async function fieldChoice(
  s: Services,
  repoId: number,
  number: number,
  projectId: number,
  field: string,
): Promise<FieldChoice | undefined> {
  const [framed, page] = await Promise.all([
    onProject(s, "project fields", (a) =>
      ProjectsClient.fields(a, projectId),
    ).catch((e: unknown) => {
      // A Project the viewer can't read answers as one that isn't there.
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return undefined;
      throw e;
    }),
    onRepo(s, "repo issue projects", (a) =>
      ProjectItemsClient.list(a, repoId, number, {
        first: 1,
        after: projectId - 1,
      }),
    ),
  ]);
  const held = page.rows.find((r) => r.projectId === projectId);
  if (framed === undefined || held === undefined) return undefined;
  const isStatus = (f: FieldVal): boolean =>
    f.dataType === "SINGLE_SELECT" && f.name.toLowerCase() === STATUS;
  const found = framed.fields.find((f) =>
    field === STATUS ? isStatus(f) : String(f.fieldId) === field,
  );
  if (found === undefined || found.dataType !== "SINGLE_SELECT")
    return undefined;
  return {
    project: framed.project,
    field: found,
    itemId: held.itemId,
    current: isStatus(found) ? (held.status?.optionId ?? null) : undefined,
  };
}

/** The item's value in the field set to option `optionId`, or cleared with null. Calls: the Project (1). */
export async function setChoice(
  s: Services,
  choice: FieldChoice,
  optionId: string | null,
): Promise<void> {
  await onProject(s, "project item field", (a) =>
    ProjectsClient.patchItem(a, choice.project.id, choice.itemId, {
      values: [
        {
          fieldId: choice.field.fieldId,
          value: optionId === null ? null : { optionId },
        },
      ],
      named: [],
      archived: null,
      draft: null,
      position: null,
      expect: null,
    }),
  );
}

/** What the field says with no option chosen: the board's own word for that column. */
export const noneOf = (field: FieldVal): string => `No ${field.name}`;
