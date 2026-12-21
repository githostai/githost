// One line for a codespace that isn't running on what its repository's devcontainer.json asks for (program#491):
// it runs on githost's standard image, and somebody whose tools are missing should know why. Put away, it stays
// away in this browser for that codespace, until it's a different image that's missing.
import { useState, type ReactNode } from "react";
import type { ImageMissing } from "../../lib/machine-view";
import { Ico } from "./Ico.tsx";

const keyOf = (codespace: string): string =>
  `githost:image-missing:${codespace}`;
const saidOf = (missing: ImageMissing): string =>
  missing.by === "image" ? missing.image : missing.by;

/** Whether this browser was told, and put it away. A browser that keeps nothing shows it again. */
function putAway(codespace: string, missing: ImageMissing): boolean {
  try {
    return localStorage.getItem(keyOf(codespace)) === saidOf(missing);
  } catch {
    return false;
  }
}

export function ImageLine(props: {
  codespace: string;
  missing: ImageMissing;
}): ReactNode {
  const { codespace, missing } = props;
  // Drawn only once the machine has answered, so always in a browser (islands/Machine.tsx `Open`).
  const [away, setAway] = useState(() => putAway(codespace, missing));
  if (away) return null;
  return (
    <div className="mc-note mc-image">
      <p>
        {missing.by === "image" ? (
          <>
            This repository asks for the image <code>{missing.image}</code>,
            which githost didn't have.
          </>
        ) : missing.by === "build" ? (
          "This repository builds its own image from a Dockerfile, which githost doesn't do yet."
        ) : (
          "This repository starts with Docker Compose, which githost doesn't do yet."
        )}{" "}
        This codespace runs on githost's standard image, so some tools may be
        missing.{" "}
        <a href="/docs/using/codespaces#images-githost-has">
          Images githost has
        </a>
      </p>
      <button
        type="button"
        className="mc-x"
        aria-label="Put this away"
        onClick={() => {
          try {
            localStorage.setItem(keyOf(codespace), saidOf(missing));
          } catch {
            // Nothing kept: it's away until the page is opened again.
          }
          setAway(true);
        }}
      >
        <Ico name="x" />
      </button>
    </div>
  );
}
