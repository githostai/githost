// What somebody wrote to an agent, as they wrote it (program#489): Claude Code keeps what's pasted between tags of
// its own, `<pasted_content id="…">`, which a person never typed and a page doesn't show.

/** What somebody wrote, as they wrote it: Claude Code wraps what's pasted in tags of its own, which go. */
export function asWritten(said: string): string {
  return said
    .replaceAll(/<pasted_content id="[^"]*">\n?/g, "")
    .replaceAll(/\n?<\/pasted_content id="[^"]*">/g, "")
    .trim();
}
