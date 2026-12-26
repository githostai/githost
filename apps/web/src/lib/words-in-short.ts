// What one page's changes come to, in a line: "1 sentence gone, 30 changed, 2 new" (githost#1095, #1103). Pure.
import { counted } from "./format.ts";
import type { ChangedWords } from "./changed-words.ts";

export function inShort(
  { gone, changed, fresh, alike }: ChangedWords,
  byLine: boolean,
): string {
  const noun = byLine ? "line" : "sentence";
  const n = (many: number): string => many.toLocaleString("en-US");
  const parts = [
    ...(gone.length > 0 ? [`${counted(gone.length, noun)} gone`] : []),
    ...(changed.length > 0
      ? [
          gone.length > 0
            ? `${n(changed.length)} changed`
            : `${counted(changed.length, noun)} changed`,
        ]
      : []),
  ];
  const said =
    parts.length > 0
      ? [...parts, fresh.length === 0 ? "none new" : `${n(fresh.length)} new`]
      : [
          `every ${noun} still there`,
          fresh.length === 0 ? "none new" : `${n(fresh.length)} new`,
        ];
  const more =
    alike === 0
      ? ""
      : `. ${n(alike)} more ${alike === 1 ? "differs" : "differ"} only in punctuation or capitals`;
  return said.join(", ") + more;
}
