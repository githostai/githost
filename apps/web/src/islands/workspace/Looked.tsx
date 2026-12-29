// The pictures an agent looked at, above the words it said next (githost/program#474): asked to show an app, it takes a
// picture and says "the picture above", which was only on its session's own page. They're from there too, by the same
// address and the same check of who may see them (pages/-/read/picture.ts). githost has one once the turn that looked
// at it has ended, and its machine says it here sooner, so it's asked for until it's there.
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import type { Picture } from "@githost/lib/transcript";
import { PictureOver } from "../PictureOver.tsx";

/** Between looks for one that isn't there yet, and how many: a turn can go on a while after a picture. */
const AGAIN_MS = 4_000;
const LOOKS = 45;

export function Looked({
  agent,
  session,
  pictures,
  onShown,
}: {
  /** `owner/name`. */
  agent: string;
  session: string;
  pictures: readonly Picture[];
  /** One has come, and takes room: its size is known, so before its bytes are in. */
  onShown: () => void;
}): ReactNode {
  const at = `/-/read/picture?${new URLSearchParams({ agent, session }).toString()}&picture=`;
  return pictures.map((p, i) =>
    p.id === null ? null : (
      <One
        key={`${p.id} ${String(i)}`}
        src={at + p.id}
        size={p.size}
        onShown={onShown}
      />
    ),
  );
}

function One({
  src,
  size,
  onShown,
}: {
  src: string;
  size: Picture["size"];
  onShown: () => void;
}): ReactNode {
  const [there, setThere] = useState<"looking" | "yes" | "no">("looking");
  useEffect(() => {
    if (there !== "looking") return;
    let looks = 0;
    let timer: number | undefined;
    const gone = new AbortController();
    const look = async (): Promise<void> => {
      looks += 1;
      // Asked first, since an <img> that failed doesn't say whether to try again.
      const res = await fetch(src, {
        method: "HEAD",
        signal: gone.signal,
      }).catch(() => null);
      if (gone.signal.aborted) return;
      if (res?.ok === true) setThere("yes");
      else if (looks >= LOOKS || res?.status === 403) setThere("no");
      else timer = window.setTimeout(() => void look(), AGAIN_MS);
    };
    void look();
    return () => {
      gone.abort();
      window.clearTimeout(timer);
    };
  }, [src, there]);
  useLayoutEffect(() => {
    if (there === "yes") onShown();
  }, [there, onShown]);
  if (there !== "yes")
    return (
      <p className="fw-who" role="status">
        {there === "looking"
          ? "Its picture is on the way…"
          : "Its picture isn't kept on githost."}
      </p>
    );
  return (
    <PictureOver className="fw-pic" src={src} alt="What it looked at">
      <img
        src={src}
        alt="What it looked at"
        decoding="async"
        {...(size ?? {})}
        onError={() => setThere("no")}
      />
    </PictureOver>
  );
}
