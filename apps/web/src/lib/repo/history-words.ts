// A kept version as a person reads it: the repository keeps each as JSON (a text as a string, anything
// else as its fields), and nobody should have to read that. Ids are left out: they name nobody here.
import { dayOf, dueDay } from "../format.ts";

export type Kept =
  | {
      readonly kind: "text";
      readonly text: string;
      /** A discarded review's comments on lines: where each was, and what it said. */
      readonly lines: readonly {
        readonly where: string;
        readonly text: string;
      }[];
    }
  | {
      readonly kind: "label";
      readonly label: { readonly name: string; readonly color: string | null };
      readonly description: string | null;
    }
  | {
      readonly kind: "facts";
      readonly facts: readonly {
        readonly name: string;
        readonly value: string;
      }[];
    };

const fieldOf = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const textOf = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;

/** `stateReason` as "State reason". */
const words = (key: string): string => {
  const spaced = key.replace(/([A-Z])/g, (c) => " " + c.toLowerCase());
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** The kept fields that read differently from their names. */
const NAMES: Readonly<Record<string, string>> = {
  dueOn: "Due",
  closedAt: "Closed",
};

function valueOf(key: string, v: unknown): string | null {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number")
    return key === "dueOn"
      ? dueDay(v)
      : key in NAMES
        ? dayOf(v)
        : /Id$/.test(key)
          ? null
          : String(v);
  return textOf(v)?.replaceAll("_", " ") ?? null;
}

/** What `prior`, a version of `thing` (`label/4`), held. */
export function keptOf(thing: string, prior: string): Kept {
  const v: unknown = JSON.parse(prior);
  if (typeof v === "string") return { kind: "text", text: v, lines: [] };
  const name = textOf(fieldOf(v, "name"));
  if (thing.startsWith("label/") && name !== null)
    return {
      kind: "label",
      label: { name, color: textOf(fieldOf(v, "color")) },
      description: textOf(fieldOf(v, "description")),
    };
  const body = fieldOf(v, "body");
  if (typeof body === "string") {
    const comments = fieldOf(v, "comments");
    return {
      kind: "text",
      text: body,
      lines: (Array.isArray(comments) ? comments : []).map((c: unknown) => {
        const line = fieldOf(c, "line");
        return {
          where:
            (textOf(fieldOf(c, "path")) ?? "") +
            (typeof line === "number" ? ":" + String(line) : ""),
          text: textOf(fieldOf(c, "body")) ?? "",
        };
      }),
    };
  }
  // An issue's labels and assignees are kept as ids, and its milestone as a number.
  const part = words(thing.split("/")[2] ?? "value");
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    const value = Array.isArray(v)
      ? v.length === 0
        ? "None"
        : String(v.length)
      : typeof v === "number"
        ? "#" + String(v)
        : "None";
    return { kind: "facts", facts: [{ name: part, value }] };
  }
  return {
    kind: "facts",
    facts: Object.entries(v).flatMap(([key, x]) => {
      const value = valueOf(key, x);
      return value === null ? [] : [{ name: NAMES[key] ?? words(key), value }];
    }),
  };
}

const PARTS: Readonly<Record<string, string>> = {
  title: "an earlier title",
  body: "an earlier description",
  labels: "the labels it had",
  assignees: "who it was assigned to",
  milestone: "the milestone it had",
  state: "whether it was open or closed",
  lock: "whether it was locked",
  type: "the type it had",
  base: "the base branch it had",
  draft: "whether it was a draft",
  reviewers: "who was asked to review it",
};
const KINDS: Readonly<Record<string, string>> = {
  comment: "a comment from its history",
  review: "a review from its history",
  "review-comment": "a comment on a line from its history",
  thread: "a conversation from its history",
};

/** What a `restored` event brought back, after "restored". */
export function restoredWords(thing: string): string {
  const [kind = "", , part = ""] = thing.split("/");
  return PARTS[part] ?? KINDS[kind] ?? "an earlier version";
}
