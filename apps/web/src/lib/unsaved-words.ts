import type { MachineUnsaved } from "@githost/lib/machine-unsaved";

/**
 * A codespace whose disk can't be saved, in words: what they'd do differently for knowing it. Asked to stop, why it
 * hasn't; otherwise, to push. `when`: how the page says a time.
 */
export function unsavedWords(
  { savedAt, stopping }: Pick<MachineUnsaved, "savedAt" | "stopping">,
  short: string,
  when: (at: number) => string,
): { readonly title: string; readonly then: string } {
  if (stopping)
    return {
      title: `${short} goes to sleep once its files are saved.`,
      then: "The last save failed, and githost is trying again.",
    };
  return {
    title:
      savedAt === null
        ? `${short}'s files haven't been saved yet.`
        : `${short}'s files were last saved at ${when(savedAt)}.`,
    then: "Saving them failed, and githost is trying again. Push any work you'd want back.",
  };
}
