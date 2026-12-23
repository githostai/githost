// The Project Domain's typed client (backend-client): one function per route in projects-routes.ts,
// each one call to the Project's object `p<id>`, on the seal the caller passes (none for a stranger).
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import { gridParams, roadmapParams } from "./projects-params.ts";
import * as Projects from "./projects.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function callProject(
  access: Projects.ProjectAccess,
  projectId: number,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.ProjectDomain.getByName(Projects.projectName(projectId));
  const response = await fetchDomain(stub, "https://project.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(access.zone === undefined
        ? {}
        : { [Projects.ZONE_HEADER]: access.zone }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/**
 * An item write's answer: what it changed, or, when githost's web's `expect` found the item changed
 * meanwhile, the item as it is now (the Domain's 409 `conflict`). Without `expect` it's always `changed`.
 */
type ItemWrite =
  | { readonly changed: Projects.ChangedItem }
  | { readonly conflict: Projects.FramedItem };

async function writeItem(
  access: Projects.ProjectAccess,
  projectId: number,
  method: Method,
  path: string,
  body: Projects.ItemPatch | Projects.ItemMove,
): Promise<ItemWrite> {
  const stub = access.ProjectDomain.getByName(Projects.projectName(projectId));
  const response = await fetchDomain(stub, "https://project.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(access.zone === undefined
        ? {}
        : { [Projects.ZONE_HEADER]: access.zone }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (response.status === 409)
    return { conflict: await response.json<Projects.FramedItem>() };
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return { changed: await response.json<Projects.ChangedItem>() };
}

/** A write sent without `expect` (GitHub's shapes): always changed; a conflict is a bug. */
function changed(w: ItemWrite): Projects.ChangedItem {
  if ("changed" in w) return w.changed;
  throw new Error("projects: a conflict on a write without expect");
}

/** `POST /` (the owner's Tenant, under repo's `projects` seal). */
async function createProject(
  access: Projects.ProjectAccess,
  c: Projects.ProjectCreate,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, c.id, "POST", "/", c)
  ).json<Projects.ProjectVal>();
}

async function getProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectView> {
  return (
    await callProject(access, projectId, "GET", "/")
  ).json<Projects.ProjectView>();
}

async function patchProject(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ProjectPatch,
): Promise<Projects.ProjectSaved> {
  return (
    await callProject(access, projectId, "PATCH", "/", p)
  ).json<Projects.ProjectSaved>();
}

/**
 * Refuses a delete while the Project's object still runs release 57's code, which deletes for good what this
 * code says can be restored (githost#885). That code has no GET /fields/deleted: a 404 there, from a Project
 * that's there, is that code's. An object only moves on to newer code, so one that can restore when it's asked
 * still can when the delete comes. One call, or two when the first is a 404. Not knowing, it deletes nothing.
 * It goes once no object can be running that code.
 */
async function requireRestores(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<void> {
  try {
    await (
      await callProject(access, projectId, "GET", "/fields/deleted")
    ).text();
    return;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // Any other refusal is of who's asking, and the delete says its own.
    if (e.status !== 404) return;
  }
  // A Project that isn't there for the caller is its own 404, here as at the delete.
  await (await callProject(access, projectId, "GET", "/")).text();
  // 422 for its words: a page takes a 409 for somebody else's change.
  throw new HttpError({
    status: 422,
    type: "not-restorable-yet",
    message:
      "githost is being updated, and what's deleted here couldn't be restored yet. Nothing was deleted: try again in a few minutes",
  });
}

/** DELETE /: kept to be restored, so first requireRestores: 2 calls, 3 at most. */
async function deleteProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectRemoved> {
  await requireRestores(access, projectId);
  return (
    await callProject(access, projectId, "DELETE", "/")
  ).json<Projects.ProjectRemoved>();
}

/** GET /deleted: a deleted Project, to its admins; 404 for anybody else. */
async function getDeleted(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.DeletedProjectVal> {
  return (
    await callProject(access, projectId, "GET", "/deleted")
  ).json<Projects.DeletedProjectVal>();
}

/** POST /restore: a deleted Project back as it was. */
async function restoreProject(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.ProjectSaved> {
  return (
    await callProject(access, projectId, "POST", "/restore")
  ).json<Projects.ProjectSaved>();
}

/** DELETE /deleted: a deleted Project gone for good, by a person who is its admin. */
async function endDeleted(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<void> {
  await callProject(access, projectId, "DELETE", "/deleted");
}

/**
 * `POST /org-removed` (S(auth, org-removed)): the organization that owns it is removed for good, so it goes too,
 * once its Tenant says so. One subrequest.
 */
async function goWithOrg(
  access: Pick<Projects.ProjectAccess, "ProjectDomain" | "token">,
  projectId: number,
  told: { readonly org: number; readonly at: number },
): Promise<Projects.OrgRemovedAnswer> {
  return (
    await callProject(access, projectId, "POST", "/org-removed", {
      id: projectId,
      ...told,
    })
  ).json<Projects.OrgRemovedAnswer>();
}

async function linkRepo(
  access: Projects.ProjectAccess,
  projectId: number,
  repoId: number,
  linked: boolean,
): Promise<void> {
  await (
    await callProject(
      access,
      projectId,
      linked ? "PUT" : "DELETE",
      "/links/" + seg(repoId),
      linked ? {} : undefined,
    )
  ).text();
}

async function listFields(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.Framed> {
  return (
    await callProject(access, projectId, "GET", "/fields")
  ).json<Projects.Framed>();
}

async function getField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "GET", "/fields/" + seg(fieldId))
  ).json<Projects.FramedField>();
}

/** The field, and how many items have each of its values: a writer's. */
async function fieldUse(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FramedFieldUse> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/fields/" + seg(fieldId) + "/use",
    )
  ).json<Projects.FramedFieldUse>();
}

async function createField(
  access: Projects.ProjectAccess,
  projectId: number,
  f: Projects.FieldCreate,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "POST", "/fields", f)
  ).json<Projects.FramedField>();
}

async function patchField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
  p: Projects.FieldPatch,
): Promise<Projects.FramedField> {
  return (
    await callProject(access, projectId, "PATCH", "/fields/" + seg(fieldId), p)
  ).json<Projects.FramedField>();
}

/** One option of a single select, the others left as they are. */
async function patchOption(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
  o: Projects.OptionPatch,
): Promise<Projects.FramedField> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/fields/" + seg(fieldId) + "/option",
      o,
    )
  ).json<Projects.FramedField>();
}

/** DELETE /fields/:fieldId: kept to be restored, so first requireRestores: 2 calls, 3 at most. */
async function deleteField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FieldRemoved> {
  await requireRestores(access, projectId);
  return (
    await callProject(access, projectId, "DELETE", "/fields/" + seg(fieldId))
  ).json<Projects.FieldRemoved>();
}

/** The deleted fields that can be restored, to whoever can edit the Project. */
async function deletedFields(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.DeletedFields> {
  return (
    await callProject(access, projectId, "GET", "/fields/deleted")
  ).json<Projects.DeletedFields>();
}

async function restoreField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<Projects.FieldRestored> {
  return (
    await callProject(
      access,
      projectId,
      "POST",
      "/fields/" + seg(fieldId) + "/restore",
    )
  ).json<Projects.FieldRestored>();
}

/** A deleted field gone for good: a person's, who can edit the Project. */
async function endField(
  access: Projects.ProjectAccess,
  projectId: number,
  fieldId: number,
): Promise<void> {
  await callProject(
    access,
    projectId,
    "DELETE",
    "/fields/" + seg(fieldId) + "/deleted",
  );
}

async function listItems(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.ItemsQuery,
): Promise<Projects.FramedItems> {
  const params = new URLSearchParams({
    archived: q.archived,
    first: String(q.first),
  });
  if (q.after !== undefined) params.set("after", q.after);
  if (q.texts) params.set("texts", "1");
  if (q.whole) params.set("whole", "1");
  if (q.query !== "") params.set("query", q.query);
  return (
    await callProject(access, projectId, "GET", "/items?" + params.toString())
  ).json<Projects.FramedItems>();
}

/**
 * What these items' issues and pull requests say now, by item (GET /items/texts, 1; none for drafts
 * alone): a page asked with `texts`, or one item. One the caller can't read isn't there.
 */
async function itemTexts(
  access: Projects.ProjectAccess,
  projectId: number,
  items: readonly Projects.ItemVal[],
): Promise<ReadonlyMap<number, string>> {
  const ids = items
    .filter((i) => Projects.contentFacts(i.content) !== undefined)
    .map((i) => i.itemId);
  if (ids.length === 0) return new Map();
  const got = await (
    await callProject(
      access,
      projectId,
      "GET",
      "/items/texts?items=" + ids.join(","),
    )
  ).json<Projects.ItemTexts>();
  return new Map(got.texts.map((t) => [t.itemId, t.body]));
}

/**
 * Which of one repository's issue and pull request numbers are items in the Project, archived ones
 * included (GET /items/contains, 1): at most MAX_BATCH_ADD. None for a repository the caller can't read.
 */
async function contains(
  access: Projects.ProjectAccess,
  projectId: number,
  repoId: number,
  numbers: readonly number[],
): Promise<readonly number[]> {
  if (numbers.length === 0) return [];
  const got = await (
    await callProject(
      access,
      projectId,
      "GET",
      "/items/contains?repoId=" +
        String(repoId) +
        "&numbers=" +
        numbers.join(","),
    )
  ).json<Projects.Contains>();
  return got.numbers;
}

/** GET /archive: the archived items, the latest archived first, by words of their titles. */
function listArchive(
  access: Projects.ProjectAccess,
  projectId: number,
  q: {
    readonly query: string;
    readonly first: number;
    readonly after: string | undefined;
    readonly whole: boolean;
  },
): Promise<Projects.FramedArchive> {
  return q.whole
    ? checking(q.after ?? null, (after) =>
        archivePage(access, projectId, { ...q, after: after ?? undefined }),
      )
    : archivePage(access, projectId, q);
}

/** The most calls one `checking` read makes. */
const CHECKING_CALLS = 3;

/**
 * A `whole` read that may answer it's still checking the items' owners (FramedItems.unasked): asked
 * on from its cursor, CHECKING_CALLS at most, so a Project of ten owners or fewer answers at once.
 */
async function checking<T extends Projects.FramedItems>(
  after: string | null,
  read: (after: string | null) => Promise<T>,
): Promise<T> {
  let got = await read(after);
  for (
    let calls = 1;
    calls < CHECKING_CALLS && got.unasked && got.page.after !== null;
    calls++
  )
    got = await read(got.page.after);
  return got;
}

async function archivePage(
  access: Projects.ProjectAccess,
  projectId: number,
  q: {
    readonly query: string;
    readonly first: number;
    readonly after: string | undefined;
    readonly whole: boolean;
  },
): Promise<Projects.FramedArchive> {
  const params = new URLSearchParams({
    query: q.query,
    first: String(q.first),
  });
  if (q.after !== undefined) params.set("after", q.after);
  if (q.whole) params.set("whole", "1");
  return (
    await callProject(access, projectId, "GET", "/archive?" + params.toString())
  ).json<Projects.FramedArchive>();
}

/** POST /archive: items archived, or brought back; the answer holds the ones it changed. */
async function setArchived(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ArchiveSet,
): Promise<Projects.FramedArchived> {
  return (
    await callProject(access, projectId, "POST", "/archive", p)
  ).json<Projects.FramedArchived>();
}

/** POST /items/values: one field's value on many items in one write; the answer holds the ones it set. */
async function setValues(
  access: Projects.ProjectAccess,
  projectId: number,
  p: Projects.ValuesSet,
): Promise<Projects.FramedValuesSet> {
  return (
    await callProject(access, projectId, "POST", "/items/values", p)
  ).json<Projects.FramedValuesSet>();
}

/** Check the next owners of the Project's items for the caller (POST /owners/check). */
async function checkOwners(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.OwnersChecked> {
  return (
    await callProject(access, projectId, "POST", "/owners/check", {})
  ).json<Projects.OwnersChecked>();
}

async function getItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "GET", "/items/" + seg(itemId))
  ).json<Projects.FramedItem>();
}

async function addItem(
  access: Projects.ProjectAccess,
  projectId: number,
  add: Projects.ItemAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/items", add)
  ).json<Projects.FramedItem>();
}

/** POST /items/batch: up to MAX_BATCH_ADD of one repository's issues and pull requests at once. */
async function addItems(
  access: Projects.ProjectAccess,
  projectId: number,
  add: Projects.ItemsAdd,
): Promise<Projects.FramedItemsAdded> {
  return (
    await callProject(access, projectId, "POST", "/items/batch", add)
  ).json<Projects.FramedItemsAdded>();
}

async function addDraft(
  access: Projects.ProjectAccess,
  projectId: number,
  d: Projects.DraftAdd,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "POST", "/drafts", d)
  ).json<Projects.FramedItem>();
}

/** POST /copy (copyProjectV2): the copy, made by its owner's Tenant as the caller. */
async function copyProject(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ProjectCopy,
): Promise<Projects.ProjectVal> {
  return (
    await callProject(access, projectId, "POST", "/copy", c)
  ).json<Projects.ProjectVal>();
}

/** GET /workflows: GitHub's built-in workflows as the Project runs them. */
async function listWorkflows(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "GET", "/workflows")
  ).json<Projects.FramedWorkflows>();
}

/** PATCH /workflows/:number: one turned on or off, or set to another Status option. */
async function patchWorkflow(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.WorkflowPatch,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/workflows/" + seg(number),
      p,
    )
  ).json<Projects.FramedWorkflows>();
}

/** POST /workflows/:number/duplicate: another of its kind, off, to filter and set apart. */
async function duplicateWorkflow(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "POST",
      "/workflows/" + seg(number) + "/duplicate",
    )
  ).json<Projects.FramedWorkflows>();
}

/** DELETE /workflows/:number: a duplicate. */
async function deleteWorkflow(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "DELETE", "/workflows/" + seg(number))
  ).json<Projects.FramedWorkflows>();
}

/** GET /insights's query, as projects-parse.ts parseInsightsQuery reads it. */
function insightsParams(q: Projects.InsightsQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.chart !== null) p.set("chart", String(q.chart));
  if (q.layout !== null) p.set("layout", q.layout);
  if (q.xField !== null) p.set("xField", String(q.xField));
  if (q.groupField !== null)
    p.set(
      "groupField",
      q.groupField.field === null ? "" : String(q.groupField.field),
    );
  if (q.sumField !== null)
    p.set(
      "sumField",
      q.sumField.field === null ? "" : String(q.sumField.field),
    );
  if (q.measure !== null) p.set("measure", q.measure);
  if (q.filter !== null) p.set("filter", q.filter);
  if (q.zone !== null) p.set("zone", q.zone);
  return p;
}

/** GET /insights: one chart drawn (a saved one over time as a Burnup), and the saved charts. */
async function insights(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.InsightsQuery,
): Promise<Projects.Insights | Projects.Burnup> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/insights?" + insightsParams(q).toString(),
    )
  ).json<Projects.Insights | Projects.Burnup>();
}

/** GET /insights/burnup: GitHub's burn-up, or a saved chart over time, with unsaved changes. */
async function burnup(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.BurnupQuery,
): Promise<Projects.Burnup> {
  const p = new URLSearchParams();
  if (q.chart !== null) p.set("chart", String(q.chart));
  if (q.range !== null) p.set("range", q.range);
  if (q.sumField !== null)
    p.set(
      "sumField",
      q.sumField.field === null ? "" : String(q.sumField.field),
    );
  if (q.from !== null) p.set("from", String(q.from));
  if (q.to !== null) p.set("to", String(q.to));
  if (q.filter !== null) p.set("filter", q.filter);
  if (q.zone !== null) p.set("zone", q.zone);
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/insights/burnup?" + p.toString(),
    )
  ).json<Projects.Burnup>();
}

/** POST /charts: a chart saved; its number. */
async function createChart(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ChartSave,
): Promise<number> {
  return (
    await (
      await callProject(access, projectId, "POST", "/charts", c)
    ).json<{ number: number }>()
  ).number;
}

/** PATCH /charts/:n: a chart renamed, or what it draws changed. */
async function patchChart(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.ChartPatch,
): Promise<number> {
  return (
    await (
      await callProject(access, projectId, "PATCH", "/charts/" + seg(number), {
        ...(p.name === null ? {} : { name: p.name }),
        ...p.drawn,
      })
    ).json<{ number: number }>()
  ).number;
}

/** DELETE /charts/:n. */
async function deleteChart(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<void> {
  await callProject(access, projectId, "DELETE", "/charts/" + seg(number));
}

/** PUT /workflows/auto-archive: on or off, with its filter. */
async function setAutoArchive(
  access: Projects.ProjectAccess,
  projectId: number,
  a: Projects.AutoArchiveSave,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "PUT", "/workflows/auto-archive", a)
  ).json<Projects.FramedWorkflows>();
}

/** POST /workflows/auto-add: one made. */
async function createAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  a: Projects.AutoAddSave,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(access, projectId, "POST", "/workflows/auto-add", a)
  ).json<Projects.FramedWorkflows>();
}

/** PATCH /workflows/auto-add/:n: its filter, or on or off. */
async function patchAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.AutoAddPatch,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/workflows/auto-add/" + seg(number),
      p,
    )
  ).json<Projects.FramedWorkflows>();
}

/** DELETE /workflows/auto-add/:n. */
async function deleteAutoAdd(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedWorkflows> {
  return (
    await callProject(
      access,
      projectId,
      "DELETE",
      "/workflows/auto-add/" + seg(number),
    )
  ).json<Projects.FramedWorkflows>();
}

/** POST /items/:id/convert: a draft becomes an issue in the repository (convertProjectV2DraftIssueItemToIssue). */
async function convertDraft(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  to: Projects.ItemConvert,
): Promise<Projects.FramedItem> {
  return (
    await callProject(
      access,
      projectId,
      "POST",
      "/items/" + seg(itemId) + "/convert",
      to,
    )
  ).json<Projects.FramedItem>();
}

async function patchItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  p: Projects.ItemPatch,
): Promise<ItemWrite> {
  return await writeItem(
    access,
    projectId,
    "PATCH",
    "/items/" + seg(itemId),
    p,
  );
}

async function moveItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
  move: Projects.ItemMove,
): Promise<ItemWrite> {
  return await writeItem(
    access,
    projectId,
    "PUT",
    "/items/" + seg(itemId) + "/position",
    move,
  );
}

/** Deletes an item, answering it as it was (as the caller may see it). */
async function deleteItem(
  access: Projects.ProjectAccess,
  projectId: number,
  itemId: number,
): Promise<Projects.FramedItem> {
  return (
    await callProject(access, projectId, "DELETE", "/items/" + seg(itemId))
  ).json<Projects.FramedItem>();
}

async function listViews(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedViews> {
  return (
    await callProject(access, projectId, "GET", "/views")
  ).json<Projects.FramedViews>();
}

async function getView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "GET", "/views/" + seg(number))
  ).json<Projects.FramedView>();
}

async function createView(
  access: Projects.ProjectAccess,
  projectId: number,
  c: Projects.ViewCreate,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "POST", "/views", c)
  ).json<Projects.FramedView>();
}

async function patchView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  p: Projects.ViewPatch,
): Promise<Projects.FramedView> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/views/" + seg(number),
      viewPatchBody(p),
    )
  ).json<Projects.FramedView>();
}

/** One column of a board: its limit, and whether the view hides it. */
async function patchColumn(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  c: Projects.ColumnPatch,
): Promise<Projects.FramedView> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/views/" + seg(number) + "/column",
      c,
    )
  ).json<Projects.FramedView>();
}

/**
 * A ViewPatch on the wire (projects-parse.ts parseViewPatch): what it leaves (null) is absent, and
 * the slice and the place are bare, so a null there is "clear it" and "first", never "leave it".
 */
function viewPatchBody(p: Projects.ViewPatch): Record<string, unknown> {
  const { sliceBy, after, ...rest } = p;
  return {
    ...Object.fromEntries<unknown>(
      Object.entries(rest).filter(([, v]) => v !== null),
    ),
    ...(sliceBy === null ? {} : { sliceBy: sliceBy.field }),
    ...(after === null ? {} : { after: after.viewNumber }),
  };
}

async function deleteView(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
): Promise<Projects.FramedView> {
  return (
    await callProject(access, projectId, "DELETE", "/views/" + seg(number))
  ).json<Projects.FramedView>();
}

/** A view's grid (GET /views/:n/grid). */
async function gridOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.GridQuery,
): Promise<Projects.Grid> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/grid?" + gridParams(q).toString(),
    )
  ).json<Projects.Grid>();
}

/** GET /access: every collaborator, and the base role on the Project. */
async function accessOf(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.FramedAccess> {
  return (
    await callProject(access, projectId, "GET", "/access")
  ).json<Projects.FramedAccess>();
}

/** GET /assignable: whom a draft may be assigned to, by id (a writer's). */
async function assignableOf(
  access: Projects.ProjectAccess,
  projectId: number,
): Promise<Projects.AssignableAnswer> {
  return (
    await callProject(access, projectId, "GET", "/assignable")
  ).json<Projects.AssignableAnswer>();
}

/** PUT /base-role: what every member of the organization may do here. */
async function setBaseRole(
  access: Projects.ProjectAccess,
  projectId: number,
  role: Projects.ProjectRole | "none",
): Promise<Projects.FramedAccess> {
  return (
    await callProject(access, projectId, "PUT", "/base-role", { role })
  ).json<Projects.FramedAccess>();
}

/** updateProjectV2Collaborators (PUT /collaborators): every collaborator after it. */
async function updateCollaborators(
  access: Projects.ProjectAccess,
  projectId: number,
  sets: readonly Projects.CollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  return (
    await callProject(access, projectId, "PUT", "/collaborators", {
      collaborators: sets.map((s) => ({ ...s.person, role: s.role })),
    })
  ).json<Projects.FramedCollaborators>();
}

/** PUT /collaborators/teams: give the organization's teams a role here, or take it away ("none"). */
async function updateTeamCollaborators(
  access: Projects.ProjectAccess,
  projectId: number,
  sets: readonly Projects.TeamCollaboratorSet[],
): Promise<Projects.FramedCollaborators> {
  return (
    await callProject(access, projectId, "PUT", "/collaborators/teams", {
      teams: sets,
    })
  ).json<Projects.FramedCollaborators>();
}

/** A page of status updates, newest first (GET /status-updates). */
async function listStatusUpdates(
  access: Projects.ProjectAccess,
  projectId: number,
  q: Projects.StatusUpdatesQuery,
): Promise<Projects.FramedStatusUpdates> {
  const p = new URLSearchParams({ first: String(q.first) });
  if (q.after !== null) p.set("after", q.after);
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/status-updates?" + p.toString(),
    )
  ).json<Projects.FramedStatusUpdates>();
}

/** A status update posted as the caller (POST /status-updates). */
async function createStatusUpdate(
  access: Projects.ProjectAccess,
  projectId: number,
  s: Projects.StatusUpdateSave,
): Promise<Projects.StatusUpdateVal> {
  return (
    await callProject(access, projectId, "POST", "/status-updates", s)
  ).json<Projects.StatusUpdateVal>();
}

/** A status update changed (PATCH /status-updates/:id). */
async function patchStatusUpdate(
  access: Projects.ProjectAccess,
  projectId: number,
  id: number,
  p: Partial<Projects.StatusUpdateSave>,
): Promise<Projects.StatusUpdateVal> {
  return (
    await callProject(
      access,
      projectId,
      "PATCH",
      "/status-updates/" + seg(id),
      p,
    )
  ).json<Projects.StatusUpdateVal>();
}

/** A status update deleted (DELETE /status-updates/:id). */
async function deleteStatusUpdate(
  access: Projects.ProjectAccess,
  projectId: number,
  id: number,
): Promise<void> {
  await callProject(access, projectId, "DELETE", "/status-updates/" + seg(id));
}

/** A view's export (GET /views/:n/export): every item it shows, ungrouped, with the visible fields' values. */
async function exportOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.GridQuery,
): Promise<Projects.Grid> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/export?" + gridParams(q).toString(),
    )
  ).json<Projects.Grid>();
}

/** A view page (GET /views/:n/page): the roadmap or the grid, by the applied layout. */
async function pageOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.RoadmapQuery,
): Promise<Projects.ViewPage> {
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/page?" + roadmapParams(q).toString(),
    )
  ).json<Projects.ViewPage>();
}

/** A view's roadmap (GET /views/:n/roadmap), its query as parseRoadmapQuery reads it. */
async function roadmapOf(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.RoadmapQuery,
): Promise<Projects.Roadmap> {
  const p = roadmapParams(q);
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/roadmap?" + p.toString(),
    )
  ).json<Projects.Roadmap>();
}

/** GitHub's view items (GET /views/:n/items): a page. */
function viewItems(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.ViewItemsQuery,
): Promise<Projects.FramedViewItems> {
  return q.whole
    ? checking(q.after, (after) =>
        viewItemsPage(access, projectId, number, { ...q, after }),
      )
    : viewItemsPage(access, projectId, number, q);
}

async function viewItemsPage(
  access: Projects.ProjectAccess,
  projectId: number,
  number: number,
  q: Projects.ViewItemsQuery,
): Promise<Projects.FramedViewItems> {
  const p = new URLSearchParams({ first: String(q.first) });
  if (q.after !== null) p.set("after", q.after);
  if (q.texts) p.set("texts", "1");
  if (q.whole) p.set("whole", "1");
  return (
    await callProject(
      access,
      projectId,
      "GET",
      "/views/" + seg(number) + "/items?" + p.toString(),
    )
  ).json<Projects.FramedViewItems>();
}

export type { ItemWrite };
export {
  gridOf as grid,
  exportOf as viewExport,
  listStatusUpdates as statusUpdates,
  createStatusUpdate,
  patchStatusUpdate,
  deleteStatusUpdate,
  pageOf as page,
  accessOf as access,
  assignableOf as assignable,
  setBaseRole,
  updateCollaborators,
  updateTeamCollaborators,
  roadmapOf as roadmap,
  viewItems,
  createView,
  deleteView,
  getView as view,
  listViews as views,
  patchView,
  patchColumn,
  addDraft,
  convertDraft,
  copyProject as copy,
  listWorkflows as workflows,
  patchWorkflow,
  duplicateWorkflow,
  deleteWorkflow,
  setAutoArchive,
  createAutoAdd,
  patchAutoAdd,
  deleteAutoAdd,
  insights,
  burnup,
  createChart,
  patchChart,
  deleteChart,
  addItem,
  addItems,
  changed,
  createField,
  createProject as create,
  deleteField,
  deletedFields,
  restoreField,
  endField,
  deleteItem,
  deleteProject as remove,
  getDeleted as deleted,
  restoreProject as restore,
  endDeleted,
  goWithOrg,
  getField as field,
  getItem as item,
  getProject as get,
  linkRepo,
  listFields as fields,
  listArchive as archive,
  listItems as items,
  itemTexts as texts,
  contains,
  moveItem,
  patchField,
  fieldUse,
  patchOption,
  patchItem,
  patchProject as patch,
  setArchived,
  setValues,
  checkOwners,
};
