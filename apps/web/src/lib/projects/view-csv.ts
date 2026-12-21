// A view's items as CSV text (RFC 4180), as its table says them: lib/projects/view-export.ts reads
// the view and sends the file. Types only, so a test reads it without the Worker's modules.

import type { FieldVal, Grid, GridRow } from "@githost/repo/projects";

/** The file's text: a heading row, then one row per item, in the view's order. */
export function csvOf(
  grid: Pick<Grid, "fields" | "groups">,
  visible: readonly number[],
  origin: string,
): string {
  const byId = new Map(grid.fields.map((f) => [f.fieldId, f]));
  const title = grid.fields.find((f) => f.dataType === "TITLE");
  const others = visible.flatMap((id) => {
    const f = byId.get(id);
    return f === undefined || f.dataType === "TITLE" ? [] : [f];
  });
  const rows = grid.groups.flatMap((g) => g.cells.flatMap((c) => c.rows));
  const lines = [
    [title?.name ?? "Title", "URL", ...others.map((f) => f.name)],
    ...rows.map((r) => [
      r.title,
      urlOf(r, origin),
      ...others.map((f) => cellOf(r, f)),
    ]),
  ];
  // A byte-order mark, so a spreadsheet reads it as UTF-8; CRLF, as RFC 4180 has it.
  return (
    "\uFEFF" + lines.map((l) => l.map(quoted).join(",")).join("\r\n") + "\r\n"
  );
}

/** An issue's or pull request's address; a draft has none. */
function urlOf(r: GridRow, origin: string): string {
  if (r.repo === null || r.number === null) return "";
  const kind = r.type === "PullRequest" ? "pull" : "issues";
  return `${origin}/${r.repo.owner}/${r.repo.name}/${kind}/${String(r.number)}`;
}

/** One field's value on a row, in words, as its table cell says it. */
export function cellOf(r: GridRow, f: FieldVal): string {
  switch (f.dataType) {
    case "ASSIGNEES":
      return r.assignees.map((p) => p.login).join(", ");
    case "LABELS":
      return r.labels.map((l) => l.name).join(", ");
    case "REPOSITORY":
      return r.repo === null ? "" : `${r.repo.owner}/${r.repo.name}`;
    case "PARENT_ISSUE":
      return r.parent === null
        ? ""
        : (r.parent.title ?? `#${String(r.parent.number)}`);
    case "SUB_ISSUES_PROGRESS":
      return r.subIssues.total > 0
        ? `${String(r.subIssues.completed)} of ${String(r.subIssues.total)}`
        : "";
    case "LINKED_PULL_REQUESTS":
      return r.linkedPulls.map((p) => `#${String(p.number)}`).join(", ");
    case "REVIEWERS":
      return r.reviewers.map((v) => v.person.login).join(", ");
    case "ISSUE_TYPE":
      return r.issueType ?? "";
    case "MILESTONE":
      return r.milestone?.title ?? "";
    default:
      break;
  }
  const v = r.values.find((x) => x.fieldId === f.fieldId);
  if (v === undefined) return "";
  switch (v.kind) {
    case "text":
      return v.text;
    case "number":
      return String(v.number);
    case "date":
      return v.date;
    case "option":
      return f.options.find((o) => o.id === v.optionId)?.name ?? "";
    case "options":
      return f.options
        .filter((o) => v.optionIds.includes(o.id))
        .map((o) => o.name)
        .join(", ");
    case "iteration":
      return (
        f.iteration?.iterations.find((i) => i.id === v.iterationId)?.title ?? ""
      );
    default:
      return "";
  }
}

/**
 * A cell as RFC 4180 has it, quoted when it must be. A cell a spreadsheet would run as a formula
 * (=, +, @, a tab or return first, or - before something that isn't a number) starts with an
 * apostrophe, so opening the file runs nothing someone typed into a title.
 */
export function quoted(cell: string): string {
  const safe = /^[=+@\t\r]|^-(?![\d.\s]|$)/.test(cell) ? "'" + cell : cell;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A name a file system keeps: no slashes or control characters, at most 120 characters, `.csv`. */
export function fileName(s: string): string {
  const clean = s
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
  return (clean === "" ? "view" : clean) + ".csv";
}
