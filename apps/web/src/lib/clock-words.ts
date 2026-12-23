/** A time as its reader says it, in their own zone: the hour, and the day too unless it's today. */
export function clockWords(at: number, now: Date): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString()
    ? time
    : `${time} on ${d.toLocaleDateString([], { month: "long", day: "numeric" })}`;
}
