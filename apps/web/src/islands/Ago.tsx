// How long ago, kept true while the page stays open: the exact time, in the reader's zone, on its title.
import { useEffect, useState, type ReactNode } from "react";
import { relative } from "../lib/format";

export function Ago({ at }: { at: number }): ReactNode {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(t);
  }, []);
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={now === null ? undefined : new Date(at).toLocaleString()}
      suppressHydrationWarning
    >
      {relative(at, now ?? undefined)}
    </time>
  );
}
