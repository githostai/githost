// What deleting a file takes, as the patch its commit will have: every line removed, the first of
// them shown (pages/[owner]/[repo]/delete.astro).

/** The most lines shown: enough to know the file by, on a page whose press is above them. */
export const DELETED_SHOWN = 400;

export interface DeletedPatch {
  readonly patch: string;
  /** All the file's lines. */
  readonly lines: number;
  /** How many of them aren't shown. */
  readonly more: number;
}

export function deletedPatch(text: string): DeletedPatch {
  if (text === "") return { patch: "", lines: 0, more: 0 };
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const first = lines.slice(0, DELETED_SHOWN);
  return {
    patch: [
      `@@ -1,${first.length} +0,0 @@`,
      ...first.map((l) => `-${l}`),
      "",
    ].join("\n"),
    lines: lines.length,
    more: lines.length - first.length,
  };
}
