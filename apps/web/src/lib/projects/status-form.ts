// A status update's form, as the updates page posts it (lib/projects/status-updates.ts writes it):
// `op` status-post, status-edit (with `id`) or status-delete (with `id`); `status` (empty for none),
// `startDate` and `targetDate` (YYYY-MM-DD, empty for none) and `body`. Types only, so a test reads it.

import type {
  StatusUpdateSave,
  StatusUpdateStatus,
} from "@githost/repo/projects";

export type StatusForm =
  | { readonly op: "status-post"; readonly save: StatusUpdateSave }
  | {
      readonly op: "status-edit";
      readonly id: number;
      readonly save: StatusUpdateSave;
    }
  | { readonly op: "status-delete"; readonly id: number };

/** The statuses a form offers, in GitHub's order (projects.ts STATUS_UPDATE_STATUSES). */
export const STATUSES: readonly StatusUpdateStatus[] = [
  "ON_TRACK",
  "AT_RISK",
  "OFF_TRACK",
  "INACTIVE",
  "COMPLETE",
];

/** The longest note a form takes (projects.ts MAX_STATUS_UPDATE_BODY). */
export const MAX_BODY = 65_536;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const realDay = (s: string): boolean =>
  DAY.test(s) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;

/** The form's write, or why it can't be one. */
export function statusFormOf(
  form: FormData,
): StatusForm | { readonly bad: string } {
  const get = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const op = get("op");
  if (op !== "status-post" && op !== "status-edit" && op !== "status-delete")
    return { bad: "the form names no write" };
  const idText = get("id");
  const id = /^[1-9]\d{0,15}$/.test(idText) ? Number(idText) : undefined;
  if (op !== "status-post" && id === undefined)
    return { bad: "the form names no status update" };
  if (op === "status-delete" && id !== undefined) return { op, id };
  const statusText = get("status");
  const status = STATUSES.find((s) => s === statusText) ?? null;
  if (statusText !== "" && status === null)
    return { bad: "choose one of the statuses" };
  const day = (k: string): string | null | undefined => {
    const v = get(k).trim();
    return v === "" ? null : realDay(v) ? v : undefined;
  };
  const startDate = day("startDate");
  const targetDate = day("targetDate");
  if (startDate === undefined || targetDate === undefined)
    return { bad: "a date is a day of the calendar" };
  if (startDate !== null && targetDate !== null && startDate > targetDate)
    return { bad: "the start date is on or before the target date" };
  const body = get("body").replace(/\r\n/g, "\n").trim();
  if (body.length > MAX_BODY)
    return {
      bad: `a note is at most ${MAX_BODY.toLocaleString("en-US")} characters`,
    };
  if (
    status === null &&
    startDate === null &&
    targetDate === null &&
    body === ""
  )
    return {
      bad: "a status update says something: a status, a date or a note",
    };
  const save: StatusUpdateSave = { status, startDate, targetDate, body };
  return op === "status-edit" && id !== undefined
    ? { op, id, save }
    : { op: "status-post", save };
}
