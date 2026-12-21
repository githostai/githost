// Searching what's in the files (`/-/machine/search`, lib/machine.ts): a file a line, as the machine finds them.
import { machineUrl, type Whose } from "../machine-view.ts";

export interface FoundLine {
  readonly line: number;
  /** The line, or the part of a long one around what matched. */
  readonly text: string;
  readonly hits: readonly (readonly [number, number])[];
}

export interface FoundIn {
  readonly path: string;
  readonly lines: readonly FoundLine[];
  readonly more?: boolean | undefined;
}

export interface Done {
  readonly files: number;
  readonly lines: number;
  /** Why it stopped before the end, if it did: too many lines, or too long. */
  readonly stopped: string | null;
}

export interface Asked {
  readonly q: string;
  readonly case: boolean;
  readonly word: boolean;
  readonly regex: boolean;
  readonly include: string;
}

/** Search, telling each file as it's found; answers how it ended, or the machine's reason for refusing. */
export async function searchFiles(
  whose: Whose,
  asked: Asked,
  page: string,
  onFile: (found: FoundIn) => void,
  signal: AbortSignal,
): Promise<Done | string> {
  const on = (k: "case" | "word" | "regex"): Record<string, string> =>
    asked[k] ? { [k]: "1" } : {};
  const res = await fetch(
    machineUrl(whose, "search", {
      page,
      asked: "1",
      ...on("case"),
      ...on("word"),
      ...on("regex"),
      ...(asked.include === "" ? {} : { include: asked.include }),
    }),
    {
      credentials: "same-origin",
      // In a header, so that what somebody looks for isn't in an address, where logs would keep it.
      headers: { "x-githost-find": encodeURIComponent(asked.q) },
      signal,
    },
  );
  if (!res.ok || res.body === null) {
    const body: unknown = await res.json().catch(() => null);
    const said: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "message")
        : undefined;
    return typeof said === "string" ? said : "The machine didn't answer.";
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return "The search was cut short. Try it again.";
    const lines = (rest + value).split("\n");
    rest = lines.pop() ?? "";
    for (const l of lines) {
      if (l === "") continue;
      const said = JSON.parse(l) as FoundIn | (Done & { readonly done: true });
      if ("done" in said) return said;
      onFile(said);
    }
  }
}
