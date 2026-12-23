// A person's codespace is almost out of memory (githost/githost#947): when it runs out, its terminals stop for seconds
// at a time, and nothing else would say why. It names what uses the most, since with several agents at work nobody
// could guess, and goes by itself once there's room.
import type { ReactNode } from "react";
import type { MachineMemory } from "../../lib/machine-view";
import { hasLargerSize, mostWords } from "../../lib/memory-words";

export function MemoryLine({
  codespace,
  short,
  memory,
}: {
  codespace: string;
  /** What the page calls the codespace. */
  short: string;
  /** Null while there's room. */
  memory: MachineMemory | null;
}): ReactNode {
  const most = memory?.most ?? null;
  const words = most === null ? undefined : mostWords(most);
  return (
    <>
      {/* Heard once: what follows changes as programs come and go. */}
      <p className="sr-only" role="status">
        {memory === null ? "" : `${short} is almost out of memory.`}
      </p>
      {memory !== null && (
        <div className="mc-note mc-image">
          <p>
            <b>
              {short} is almost out of memory, so typing here may stop for
              seconds at a time.
            </b>{" "}
            {most !== null && words !== undefined && (
              <>
                {words.before}
                <code>{most.program}</code>
                {words.after}{" "}
              </>
            )}
            {hasLargerSize(memory) ? (
              <>
                Stop something that's running, or{" "}
                <a
                  href={`/codespaces/${encodeURIComponent(codespace)}/settings#cst-size`}
                >
                  choose a larger size
                </a>
                , which it takes the next time it starts.
              </>
            ) : (
              "Stop something that's running."
            )}
          </p>
        </div>
      )}
    </>
  );
}
