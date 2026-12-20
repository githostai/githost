// A Repository field that suggests the viewer's repositories as they type, from Add item's `#`
// picker's read (/-/read/pick), into the field's datalist. Without script, the datalist the page drew
// stays. Used by "Add items from a repository" and "Create new issue".

/** Suggest into `list` as `input` is typed in. */
export function suggestRepos(
  input: HTMLInputElement | null,
  list: HTMLElement | null,
): void {
  if (input === null || list === null) return;
  let asked: AbortController | null = null;
  let timer = 0;
  const look = async (): Promise<void> => {
    const typed = input.value.trim();
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(typed) || typed.split("/").length > 2)
      return;
    asked?.abort();
    const me = new AbortController();
    asked = me;
    try {
      const res = await fetch(
        `/-/read/pick?text=${encodeURIComponent("#" + typed)}`,
        {
          signal: me.signal,
          credentials: "same-origin",
          headers: { accept: "application/json" },
        },
      );
      if (!res.ok || input.value.trim() !== typed) return;
      const body = (await res.json()) as {
        picks: { kind: string; full?: string }[];
      };
      const names = body.picks.flatMap((x) =>
        x.kind === "repo" && x.full !== undefined ? [x.full] : [],
      );
      list.replaceChildren(
        ...names.map((n) =>
          Object.assign(document.createElement("option"), { value: n }),
        ),
      );
    } catch {
      // Leave the suggestions as they were; the field still takes a name typed in full.
    }
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void look(), 150);
  });
}
